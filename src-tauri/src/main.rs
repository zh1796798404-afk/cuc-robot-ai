#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod host_server;
mod native_webview;

use host_server::HostState;
use rand::Rng;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::{LogicalPosition, LogicalSize, Manager, Rect, RunEvent, WebviewUrl, WindowEvent};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineBootstrap {
    engine_port: u16,
    auth_token: String,
    platform: String,
    native_engine: String,
}

struct ManagedSidecar(Mutex<Option<Child>>);

impl ManagedSidecar {
    fn terminate(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

impl Drop for ManagedSidecar {
    fn drop(&mut self) {
        self.terminate();
    }
}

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

/// Ensure loopback RPC between `cuc-engine` and Rust host server never gets routed through
/// an inherited `HTTP_PROXY` / `ALL_PROXY` environment variable.
fn merge_loopback_no_proxy(existing: Option<&str>) -> String {
    let mut entries: Vec<String> = existing
        .unwrap_or("")
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    for host in ["127.0.0.1", "localhost", "::1"] {
        if !entries.iter().any(|e| e.eq_ignore_ascii_case(host)) {
            entries.push(host.to_string());
        }
    }
    entries.join(",")
}

fn resolve_user_data_dir(app: &tauri::AppHandle) -> PathBuf {
    // Allow explicit override via CUC_USER_DATA_DIR (e.g. isolated onboarding QA / enterprise profiles)
    if let Ok(custom) = std::env::var("CUC_USER_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            let _ = std::fs::create_dir_all(&p);
            return p;
        }
    }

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

fn configure_sidecar_command(
    cmd: &mut Command,
    host_port: u16,
    engine_port: u16,
    auth_token: &str,
    user_data_dir: &PathBuf,
    resource_dir: &str,
    no_proxy: &str,
) {
    cmd.env("CUC_HOST_PORT", host_port.to_string())
        .env("CUC_ENGINE_PORT", engine_port.to_string())
        .env("CUC_AUTH_TOKEN", auth_token)
        .env("CUC_USER_DATA_DIR", user_data_dir)
        .env("CUC_RESOURCE_DIR", resource_dir)
        .env("CUC_PARENT_PID", std::process::id().to_string())
        .env("NO_PROXY", no_proxy)
        .env("no_proxy", no_proxy)
        .stdin(Stdio::null());

    // In release builds, discard child stdout/stderr so captured pipes can never block or deadlock
    // (cuc-engine already persists structured diagnostics to `<user_data_dir>/engine.log`).
    #[cfg(not(debug_assertions))]
    {
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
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

    let existing_no_proxy = std::env::var("NO_PROXY")
        .ok()
        .or_else(|| std::env::var("no_proxy").ok());
    let no_proxy = merge_loopback_no_proxy(existing_no_proxy.as_deref());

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
    } else if cfg!(target_os = "windows") && cfg!(target_arch = "aarch64") {
        "aarch64-pc-windows-msvc.exe"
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
            // Skip tiny placeholder shell scripts (< 4KB)
            if std::fs::metadata(&bin).map(|m| m.len() > 4096).unwrap_or(false) {
                let mut cmd = Command::new(&bin);
                configure_sidecar_command(
                    &mut cmd,
                    host_port,
                    engine_port,
                    auth_token,
                    user_data_dir,
                    &resource_dir,
                    &no_proxy,
                );
                match cmd.spawn() {
                    Ok(child) => return Some(child),
                    Err(e) => {
                        eprintln!("[cuc-host] failed to spawn sidecar {}: {e}", bin.display());
                    }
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
        let mut cmd = Command::new(&bun_cmd);
        cmd.arg("run").arg(&script);
        configure_sidecar_command(
            &mut cmd,
            host_port,
            engine_port,
            auth_token,
            user_data_dir,
            &resource_dir,
            &no_proxy,
        );
        match cmd.spawn() {
            Ok(child) => return Some(child),
            Err(e) => {
                eprintln!(
                    "[cuc-host] failed to spawn bun fallback ({}): {e}",
                    bun_cmd.display()
                );
            }
        }
    }

    eprintln!("[cuc-host] warning: unable to start cuc-engine sidecar");
    None
}

#[cfg(target_os = "macos")]
fn build_macos_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, PredefinedMenuItem, Submenu};

    // Explicit native macOS App & Edit menu guarantees Cmd+C/V/X/A/Z/Shift+Cmd+Z/Cmd+Q/Cmd+W/Cmd+M/Cmd+H
    // dispatch reliably to both `ui` and `main_stage` WKWebViews in Release `.app` bundles.
    // Intentionally omit Cmd+R / Cmd+= / Cmd+- / Cmd+0 so React's browser reload/zoom shortcuts pass through.
    let app_submenu = Submenu::with_items(
        app,
        "cuc robot AI版",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("关于 cuc robot AI版"), None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, Some("服务"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some("隐藏 cuc robot AI版"))?,
            &PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?,
            &PredefinedMenuItem::show_all(app, Some("显示全部"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some("退出 cuc robot AI版"))?,
        ],
    )?;

    let edit_submenu = Submenu::with_items(
        app,
        "编辑",
        true,
        &[
            &PredefinedMenuItem::undo(app, Some("撤销"))?,
            &PredefinedMenuItem::redo(app, Some("重做"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some("剪切"))?,
            &PredefinedMenuItem::copy(app, Some("拷贝"))?,
            &PredefinedMenuItem::paste(app, Some("粘贴"))?,
            &PredefinedMenuItem::select_all(app, Some("全选"))?,
        ],
    )?;

    let view_submenu = Submenu::with_items(
        app,
        "显示",
        true,
        &[&PredefinedMenuItem::fullscreen(app, Some("进入全屏幕"))?],
    )?;

    let window_submenu = Submenu::with_items(
        app,
        "窗口",
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some("最小化"))?,
            &PredefinedMenuItem::maximize(app, Some("缩放"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, Some("关闭窗口"))?,
        ],
    )?;

    Menu::with_items(app, &[&app_submenu, &edit_submenu, &view_submenu, &window_submenu])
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

            // Install explicit native macOS App/Edit/View/Window menu (Windows stays clean without Win32 menu bar)
            #[cfg(target_os = "macos")]
            {
                if let Ok(menu) = build_macos_menu(&handle) {
                    let _ = app.set_menu(menu);
                }
            }

            // 1. Start native Webview/OS host RPC server
            let host_state = HostState {
                app: handle.clone(),
                auth_token: auth_token.clone(),
                webviews: Arc::new(Mutex::new(HashMap::new())),
                main_child_ids: Arc::new(Mutex::new(HashSet::new())),
                loading_flags: Arc::new(Mutex::new(HashMap::new())),
                last_bounds: Arc::new(Mutex::new(HashMap::new())),
                shared_stage_bounds: Arc::new(Mutex::new(None)),
                ensure_lock: Arc::new(tokio::sync::Mutex::new(())),
            };
            let host_state_for_events = host_state.clone();
            let host_port =
                tauri::async_runtime::block_on(host_server::start_host_server(host_state))
                    .expect("failed to start native host server");

            // 2. Create main window + full-bleed UI child webview BEFORE spawning sidecar so:
            //    - `main` window is guaranteed ready before the first `/webview/ensure` RPC arrives
            //    - `ui` webview is always Z-order index 0 (strictly beneath all `main_stage` / `tab_*` children)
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

            let ui_builder = tauri::webview::WebviewBuilder::new(
                "ui",
                WebviewUrl::App("index.html".into()),
            )
            .auto_resize()
            .background_throttling(BackgroundThrottlingPolicy::Disabled)
            .on_new_window(|url, _features| {
                let s = url.as_str();
                if s.starts_with("http://") || s.starts_with("https://") {
                    host_server::open_external_target(s);
                }
                tauri::webview::NewWindowResponse::Deny
            });

            let ui_wv = main_win.add_child(
                ui_builder,
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(1360.0, 860.0),
            )?;
            let _ = main_win.show();
            let _ = main_win.set_focus();

            // 3. Spawn bundled TS core engine sidecar now that `main` + `ui` are live
            if let Some(child) =
                spawn_engine_sidecar(&handle, host_port, engine_port, &auth_token, &user_data_dir)
            {
                if let Ok(mut guard) = app.state::<ManagedSidecar>().0.lock() {
                    *guard = Some(child);
                }
            }

            // Keep UI child webview locked to 100% of main window logical bounds on resize & DPI change,
            // cancel attention bounce/flash on focus, and tear down hidden worker windows + sidecar on close.
            let ui_for_events = ui_wv.clone();
            let win_for_events = main_win.clone();
            let app_for_events = handle.clone();
            main_win.on_window_event(move |ev| match ev {
                WindowEvent::Resized(phys_size) => {
                    // Guard against Windows minimize emitting 0x0, which would corrupt auto_resize ratios (div by 0 -> inf/NaN)
                    if phys_size.width == 0 || phys_size.height == 0 {
                        return;
                    }
                    let scale = win_for_events.scale_factor().unwrap_or(1.0).max(0.5);
                    let lw = ((phys_size.width as f64) / scale).max(100.0);
                    let lh = ((phys_size.height as f64) / scale).max(100.0);
                    let _ = ui_for_events.set_bounds(Rect {
                        position: LogicalPosition::new(0.0, 0.0).into(),
                        size: LogicalSize::new(lw, lh).into(),
                    });
                }
                WindowEvent::ScaleFactorChanged {
                    scale_factor,
                    new_inner_size,
                    ..
                } => {
                    if new_inner_size.width > 0 && new_inner_size.height > 0 && *scale_factor > 0.0
                    {
                        let lw = ((new_inner_size.width as f64) / *scale_factor).max(100.0);
                        let lh = ((new_inner_size.height as f64) / *scale_factor).max(100.0);
                        let _ = ui_for_events.set_bounds(Rect {
                            position: LogicalPosition::new(0.0, 0.0).into(),
                            size: LogicalSize::new(lw, lh).into(),
                        });
                    }
                    // Re-apply cached logical bounds to ALL attached main-child tabs so Windows WebView2
                    // and macOS WKWebView recompute physical coordinates cleanly on DPI change.
                    host_state_for_events.reapply_main_child_bounds();
                }
                WindowEvent::Focused(true) => {
                    // Stop Dock bounce (macOS) / Taskbar flash (Windows) cleanly as soon as user switches back
                    host_server::cancel_user_attention(&app_for_events);
                }
                WindowEvent::Destroyed => {
                    // Clean up all attached in-app child tabs, any standalone worker windows, and sidecar
                    // so closing `main` never leaves an invisible ghost app or orphan `cuc-engine`!
                    host_state_for_events.close_all_main_children();
                    for (label, wvw) in app_for_events.webview_windows() {
                        if label != "main" {
                            let _ = wvw.destroy();
                        }
                    }
                    app_for_events.state::<ManagedSidecar>().terminate();
                    app_for_events.exit(0);
                }
                _ => {}
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building cuc robot AI");

    app.run(|app_handle, event| match event {
        RunEvent::Exit | RunEvent::ExitRequested { .. } => {
            app_handle.state::<ManagedSidecar>().terminate();
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => {
            if let Some(win) = app_handle.get_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::merge_loopback_no_proxy;

    #[test]
    fn merges_loopback_hosts_into_empty_no_proxy() {
        assert_eq!(merge_loopback_no_proxy(None), "127.0.0.1,localhost,::1");
        assert_eq!(merge_loopback_no_proxy(Some("")), "127.0.0.1,localhost,::1");
    }

    #[test]
    fn preserves_existing_no_proxy_without_duplicates() {
        assert_eq!(
            merge_loopback_no_proxy(Some("*.internal, LOCALHOST , 10.0.0.0/8")),
            "*.internal,LOCALHOST,10.0.0.0/8,127.0.0.1,::1"
        );
    }
}
