#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod host_server;
mod native_webview;

use host_server::HostState;
use rand::Rng;
use serde::Serialize;
use std::collections::HashMap;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{LogicalPosition, LogicalSize, Manager, RunEvent, WebviewUrl, WindowEvent};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineBootstrap {
    engine_port: u16,
    auth_token: String,
    platform: String,
    native_engine: String,
}

struct ManagedSidecar(Mutex<Option<Child>>);

fn pick_free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
        .unwrap_or(18931)
}

fn generate_token() -> String {
    let mut rng = rand::rng();
    let bytes: [u8; 24] = rng.random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn resolve_user_data_dir(app: &tauri::AppHandle) -> PathBuf {
    // Preserve exact legacy user data folder ("cuc robot AI版") so existing API Key, plugins, history & schedules carry over seamlessly!
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            let legacy = PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("cuc robot AI版");
            let _ = std::fs::create_dir_all(&legacy);
            return legacy;
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let legacy = PathBuf::from(appdata).join("cuc robot AI版");
            let _ = std::fs::create_dir_all(&legacy);
            return legacy;
        }
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from(".cuc-robot-data"))
}

fn spawn_engine_sidecar(
    app: &tauri::AppHandle,
    host_port: u16,
    engine_port: u16,
    auth_token: &str,
    user_data_dir: &PathBuf,
) -> Option<Child> {
    let resource_dir = app
        .path()
        .resource_dir()
        .ok()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();

    // 1. Check bundled compiled sidecar next to app executable (production bundle)
    let mut binary_candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            #[cfg(target_os = "windows")]
            binary_candidates.push(dir.join("cuc-engine.exe"));
            #[cfg(not(target_os = "windows"))]
            binary_candidates.push(dir.join("cuc-engine"));
        }
    }

    // 2. Check workspace dev compiled sidecar or live Bun runner
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let triple = if cfg!(target_os = "macos") && cfg!(target_arch = "aarch64") {
        "aarch64-apple-darwin"
    } else if cfg!(target_os = "macos") {
        "x86_64-apple-darwin"
    } else if cfg!(target_os = "windows") {
        "x86_64-pc-windows-msvc.exe"
    } else {
        "x86_64-unknown-linux-gnu"
    };
    binary_candidates.push(
        cwd.join("src-tauri")
            .join("binaries")
            .join(format!("cuc-engine-{triple}")),
    );
    binary_candidates.push(cwd.join("binaries").join(format!("cuc-engine-{triple}")));

    for bin in binary_candidates {
        if bin.exists() {
            // Skip tiny placeholder shell scripts (< 1KB)
            if std::fs::metadata(&bin).map(|m| m.len() > 4096).unwrap_or(false) {
                let mut cmd = Command::new(&bin);
                cmd.env("CUC_HOST_PORT", host_port.to_string())
                    .env("CUC_ENGINE_PORT", engine_port.to_string())
                    .env("CUC_AUTH_TOKEN", auth_token)
                    .env("CUC_USER_DATA_DIR", user_data_dir)
                    .env("CUC_RESOURCE_DIR", &resource_dir)
                    .env("CUC_PARENT_PID", std::process::id().to_string())
                    .stdin(Stdio::null());
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x0800_0000);
                }
                if let Ok(child) = cmd.spawn() {
                    return Some(child);
                }
            }
        }
    }

    // Fallback in dev mode: run engine/server.ts directly via bun
    let dev_entry = cwd.join("engine").join("server.ts");
    let dev_entry_parent = cwd.join("..").join("engine").join("server.ts");
    let entry = if dev_entry.exists() {
        Some(dev_entry)
    } else if dev_entry_parent.exists() {
        Some(dev_entry_parent)
    } else {
        None
    };

    if let Some(script) = entry {
        let bun_cmd = std::env::var("HOME")
            .ok()
            .map(|h| PathBuf::from(h).join(".bun").join("bin").join("bun"))
            .filter(|p| p.exists())
            .unwrap_or_else(|| PathBuf::from("bun"));
        let mut cmd = Command::new(bun_cmd);
        cmd.arg("run")
            .arg(&script)
            .env("CUC_HOST_PORT", host_port.to_string())
            .env("CUC_ENGINE_PORT", engine_port.to_string())
            .env("CUC_AUTH_TOKEN", auth_token)
            .env("CUC_USER_DATA_DIR", user_data_dir)
            .env("CUC_RESOURCE_DIR", &resource_dir)
            .env("CUC_PARENT_PID", std::process::id().to_string())
            .stdin(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        if let Ok(child) = cmd.spawn() {
            return Some(child);
        }
    }

    None
}

#[tauri::command]
fn get_engine_bootstrap(state: tauri::State<'_, EngineBootstrap>) -> EngineBootstrap {
    state.inner().clone()
}

fn main() {
    #[cfg(debug_assertions)]
    let auth_token = std::env::var("CUC_DEBUG_TOKEN").unwrap_or_else(|_| generate_token());
    #[cfg(not(debug_assertions))]
    let auth_token = generate_token();

    #[cfg(debug_assertions)]
    let engine_port = std::env::var("CUC_DEBUG_ENGINE_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or_else(pick_free_port);
    #[cfg(not(debug_assertions))]
    let engine_port = pick_free_port();

    let bootstrap = EngineBootstrap {
        engine_port,
        auth_token: auth_token.clone(),
        platform: std::env::consts::OS.to_string(),
        native_engine: if cfg!(target_os = "macos") {
            "WKWebView".to_string()
        } else if cfg!(target_os = "windows") {
            "Edge WebView2".to_string()
        } else {
            "WebKitGTK".to_string()
        },
    };

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(bootstrap)
        .manage(ManagedSidecar(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![get_engine_bootstrap])
        .setup(move |app| {
            let handle = app.handle().clone();
            let user_data_dir = resolve_user_data_dir(&handle);

            // 1. Start native Webview/OS host RPC server
            let host_state = HostState {
                app: handle.clone(),
                auth_token: auth_token.clone(),
                webviews: Arc::new(Mutex::new(HashMap::new())),
            };
            let host_port = tauri::async_runtime::block_on(host_server::start_host_server(host_state))
                .expect("failed to start native host server");

            // 2. Spawn bundled TS core engine sidecar
            if let Some(child) =
                spawn_engine_sidecar(&handle, host_port, engine_port, &auth_token, &user_data_dir)
            {
                if let Ok(mut guard) = app.state::<ManagedSidecar>().0.lock() {
                    *guard = Some(child);
                }
            }

            // 3. Create main window + full-bleed UI child webview (child browser stage mounts on top when visible!)
            let mut win_builder = tauri::window::WindowBuilder::new(&handle, "main")
                .title("cuc robot AI版")
                .inner_size(1360.0, 860.0)
                .min_inner_size(1024.0, 680.0);

            #[cfg(target_os = "macos")]
            {
                win_builder = win_builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true);
            }

            let main_win = win_builder.build()?;

            let ui_builder = tauri::webview::WebviewBuilder::new("ui", WebviewUrl::App("index.html".into()))
                .auto_resize();
            let ui_wv = main_win.add_child(
                ui_builder,
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(1360.0, 860.0),
            )?;
            let _ = main_win.show();
            let _ = main_win.set_focus();

            // Keep UI child webview locked to 100% of main window logical bounds on resize
            let ui_for_resize = ui_wv.clone();
            let win_for_resize = main_win.clone();
            main_win.on_window_event(move |ev| {
                if let WindowEvent::Resized(phys_size) = ev {
                    let scale = win_for_resize.scale_factor().unwrap_or(1.0);
                    let lw = (phys_size.width as f64) / scale;
                    let lh = (phys_size.height as f64) / scale;
                    let _ = ui_for_resize.set_position(LogicalPosition::new(0.0, 0.0));
                    let _ = ui_for_resize.set_size(LogicalSize::new(lw.max(100.0), lh.max(100.0)));
                } else if let WindowEvent::Focused(true) = ev {
                    // Stop Dock bounce / Taskbar flashing cleanly as soon as the user switches back to our window
                    let _ = win_for_resize.request_user_attention(None);
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building cuc robot AI");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            if let Ok(mut guard) = app_handle.state::<ManagedSidecar>().0.lock() {
                if let Some(mut child) = guard.take() {
                    let _ = child.kill();
                }
            }
        }
    });
}
