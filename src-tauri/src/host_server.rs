use crate::native_webview::{self, CaptureRect};
use axum::{
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, Rect, UserAttentionType, Webview, WebviewUrl,
    WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;

#[cfg(target_os = "macos")]
static MACOS_ATTENTION_REQ_ID: std::sync::atomic::AtomicIsize =
    std::sync::atomic::AtomicIsize::new(0);

#[derive(Clone)]
pub struct HostState {
    pub app: AppHandle,
    pub auth_token: String,
    pub webviews: Arc<Mutex<HashMap<String, Webview>>>,
    pub main_child_ids: Arc<Mutex<HashSet<String>>>,
    pub loading_flags: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
    pub last_bounds: Arc<Mutex<HashMap<String, Rect>>>,
    pub shared_stage_bounds: Arc<Mutex<Option<Rect>>>,
    pub ensure_lock: Arc<tokio::sync::Mutex<()>>,
}

impl HostState {
    fn check_auth(&self, headers: &HeaderMap) -> Result<(), (StatusCode, Json<Value>)> {
        let got = headers
            .get("x-cuc-token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if got != self.auth_token {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({ "ok": false, "error": "unauthorized" })),
            ));
        }
        Ok(())
    }

    fn get_webview(&self, id: &str) -> Result<Webview, (StatusCode, Json<Value>)> {
        self.webviews
            .lock()
            .ok()
            .and_then(|m| m.get(id).cloned())
            .ok_or_else(|| {
                (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "ok": false, "error": format!("webview not found: {id}") })),
                )
            })
    }

    fn get_loading_flag(&self, id: &str) -> Option<Arc<AtomicBool>> {
        self.loading_flags
            .lock()
            .ok()
            .and_then(|m| m.get(id).cloned())
    }

    fn is_main_child(&self, id: &str) -> bool {
        self.main_child_ids
            .lock()
            .ok()
            .map(|s| s.contains(id))
            .unwrap_or(false)
    }

    fn remove_webview_state(&self, id: &str) -> Option<Webview> {
        let removed = self.webviews.lock().ok().and_then(|mut map| map.remove(id));
        if let Ok(mut ids) = self.main_child_ids.lock() {
            ids.remove(id);
        }
        if let Ok(mut flags) = self.loading_flags.lock() {
            flags.remove(id);
        }
        if let Ok(mut bounds) = self.last_bounds.lock() {
            bounds.remove(id);
        }
        removed
    }

    /// Hide every other attached `main_child` browser tab so at most one in-app tab is ever visible
    /// at a time — eliminating sibling visual bleed or Z-order overlap even under concurrent RPCs.
    fn hide_other_main_children(&self, active_id: &str) {
        let others: Vec<Webview> = {
            let Ok(ids) = self.main_child_ids.lock() else {
                return;
            };
            let Ok(map) = self.webviews.lock() else {
                return;
            };
            ids.iter()
                .filter(|id| id.as_str() != active_id)
                .filter_map(|id| map.get(id).cloned())
                .collect()
        };
        for wv in others {
            let _ = wv.hide();
        }
    }

    /// Re-apply cached logical bounds to ALL attached `main_child` tabs (`main_stage` + `tab_*`)
    /// whenever the display DPI/scale factor changes.
    pub fn reapply_main_child_bounds(&self) {
        let shared_rect = self.shared_stage_bounds.lock().ok().and_then(|g| *g);
        let targets: Vec<(Webview, Rect)> = {
            let Ok(ids) = self.main_child_ids.lock() else {
                return;
            };
            let Ok(map) = self.webviews.lock() else {
                return;
            };
            let Ok(bounds_map) = self.last_bounds.lock() else {
                return;
            };
            ids.iter()
                .filter_map(|id| {
                    let wv = map.get(id)?.clone();
                    let rect = bounds_map.get(id).copied().or(shared_rect)?;
                    Some((wv, rect))
                })
                .collect()
        };
        for (wv, rect) in targets {
            let _ = wv.set_bounds(rect);
        }
    }

    /// Cleanly hide and close every attached `main_child` tab on `main` window teardown.
    pub fn close_all_main_children(&self) {
        let child_ids: Vec<String> = self
            .main_child_ids
            .lock()
            .map(|mut ids| ids.drain().collect())
            .unwrap_or_default();
        for id in child_ids {
            let removed = self.remove_webview_state(&id);
            if let Some(wv) = self.app.get_webview(&id).or(removed) {
                let _ = wv.hide();
                let _ = wv.close();
            }
        }
    }
}

/// Spawn a short-lived helper command and reap it in a detached background thread so Unix/macOS
/// never accumulates `<defunct>` zombie child processes.
fn spawn_and_reap(mut cmd: Command) {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok(mut child) = cmd.spawn() {
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
}

/// Open an external HTTP(S) URL or local file path safely using OS native launchers.
pub fn open_external_target(raw_target: &str) {
    let trimmed = raw_target.trim();
    if trimmed.is_empty() {
        return;
    }

    let is_http = trimmed.starts_with("http://") || trimmed.starts_with("https://");
    let target = if is_http {
        native_webview::normalize_navigation_url(trimmed).unwrap_or_else(|_| trimmed.to_string())
    } else {
        trimmed.to_string()
    };

    #[cfg(target_os = "macos")]
    {
        // Guard against leading '-' being parsed as an option flag by `/usr/bin/open`
        let safe_arg = if !is_http && target.starts_with('-') {
            format!("./{target}")
        } else {
            target
        };
        let mut cmd = Command::new("/usr/bin/open");
        cmd.arg(&safe_arg);
        spawn_and_reap(cmd);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if is_http {
            let mut cmd = Command::new("rundll32");
            cmd.args(["url.dll,FileProtocolHandler", &target])
                .creation_flags(CREATE_NO_WINDOW);
            spawn_and_reap(cmd);
        } else {
            let mut cmd = Command::new("explorer");
            cmd.arg(&target).creation_flags(CREATE_NO_WINDOW);
            spawn_and_reap(cmd);
        }
    }

    #[cfg(target_os = "linux")]
    {
        let mut cmd = Command::new("xdg-open");
        cmd.arg(&target);
        spawn_and_reap(cmd);
    }
}

/// Trigger or cancel native user attention (macOS Dock bounce / Windows Taskbar flash).
/// On macOS, `tao 0.38` ignores `request_user_attention(None)`, so we invoke `NSApplication`'s
/// `requestUserAttention:` and `cancelUserAttentionRequest:` directly on the main thread.
pub fn set_user_attention(app: &AppHandle, attention_type: Option<UserAttentionType>) {
    #[cfg(target_os = "macos")]
    {
        let _ = app.run_on_main_thread(move || {
            use objc2_app_kit::{NSApplication, NSRequestUserAttentionType};
            // Safety: `run_on_main_thread` executes directly on the macOS AppKit main thread.
            let mtm = unsafe { objc2::MainThreadMarker::new_unchecked() };
            let ns_app = NSApplication::sharedApplication(mtm);
            let prev = MACOS_ATTENTION_REQ_ID.swap(0, Ordering::AcqRel);
            if prev != 0 {
                ns_app.cancelUserAttentionRequest(prev);
            }
            if let Some(ty) = attention_type {
                let ns_ty = match ty {
                    UserAttentionType::Critical => NSRequestUserAttentionType::CriticalRequest,
                    UserAttentionType::Informational => {
                        NSRequestUserAttentionType::InformationalRequest
                    }
                };
                let req_id = ns_app.requestUserAttention(ns_ty);
                MACOS_ATTENTION_REQ_ID.store(req_id, Ordering::Release);
            }
        });
    }

    #[cfg(not(target_os = "macos"))]
    {
        if let Some(win) = app.get_window("main") {
            let _ = win.request_user_attention(attention_type);
        }
    }
}

pub fn cancel_user_attention(app: &AppHandle) {
    set_user_attention(app, None);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnsureReq {
    id: String,
    #[serde(default)]
    is_main_child: bool,
    title: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    visible: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdReq {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NavigateReq {
    id: String,
    url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalReq {
    id: String,
    script: String,
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScreenshotReq {
    id: String,
    rect: Option<CaptureRect>,
    max_width: Option<u32>,
    jpeg_quality: Option<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CookiesReq {
    id: String,
    url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BoundsReq {
    id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VisibleReq {
    id: String,
    visible: bool,
    title: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ZoomReq {
    id: String,
    factor: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NavActionReq {
    id: String,
    action: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DialogFilter {
    name: String,
    extensions: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveDialogReq {
    title: Option<String>,
    default_name: Option<String>,
    filters: Option<Vec<DialogFilter>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenDialogReq {
    title: Option<String>,
    filters: Option<Vec<DialogFilter>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotifyReq {
    title: String,
    body: String,
    #[serde(default)]
    silent: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttentionReq {
    kind: String, // "critical" | "informational" | "cancel"
    #[serde(default)]
    sound: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PathReq {
    target: String,
}

#[derive(Serialize)]
struct OkResp {
    ok: bool,
}

fn desktop_native_user_agent() -> Option<&'static str> {
    // On macOS, setting Apple's standard desktop Safari UA makes Reuters/Cloudflare/Zhihu treat WKWebView identically to Safari!
    // On Windows, Edge WebView2 already uses genuine Microsoft Edge UA + Client Hints natively.
    #[cfg(target_os = "macos")]
    {
        Some("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15")
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

fn sanitize_logical_rect(x: f64, y: f64, width: f64, height: f64, min_size: f64) -> Rect {
    let sx = if x.is_finite() { x.max(0.0) } else { 0.0 };
    let sy = if y.is_finite() { y.max(0.0) } else { 0.0 };
    let sw = if width.is_finite() {
        width.max(min_size)
    } else {
        960.0
    };
    let sh = if height.is_finite() {
        height.max(min_size)
    } else {
        720.0
    };
    Rect {
        position: LogicalPosition::new(sx, sy).into(),
        size: LogicalSize::new(sw, sh).into(),
    }
}

async fn handle_ensure(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<EnsureReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;

    // Protect core UI host webview & main window labels from being overwritten
    if req.id == "ui" || req.id == "main" {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": format!("reserved webview id: {}", req.id) })),
        ));
    }

    // Fast path: check live existence without taking the creation lock
    if st.app.get_webview(&req.id).is_some()
        && st
            .webviews
            .lock()
            .ok()
            .map(|m| m.contains_key(&req.id))
            .unwrap_or(false)
    {
        return Ok(Json(json!({ "ok": true, "existed": true })));
    }

    // Serialize webview creation so concurrent `/webview/ensure` RPCs never race on the same label
    let _ensure_guard = st.ensure_lock.lock().await;
    if let Some(existing) = st.app.get_webview(&req.id) {
        if let Ok(mut map) = st.webviews.lock() {
            map.entry(req.id.clone()).or_insert(existing);
        }
        if req.is_main_child {
            if let Ok(mut ids) = st.main_child_ids.lock() {
                ids.insert(req.id.clone());
            }
        }
        return Ok(Json(json!({ "ok": true, "existed": true })));
    }
    // Prune any stale entry whose native webview was already destroyed
    st.remove_webview_state(&req.id);

    let id = req.id.clone();
    let app = st.app.clone();
    let shared_rect = if req.is_main_child {
        st.shared_stage_bounds.lock().ok().and_then(|g| *g)
    } else {
        None
    };
    let (default_x, default_y, default_w, default_h) = match shared_rect {
        Some(r) => {
            let pos = r.position.to_logical::<f64>(1.0);
            let sz = r.size.to_logical::<f64>(1.0);
            (pos.x, pos.y, sz.width, sz.height)
        }
        None => (0.0, 88.0, 960.0, 720.0),
    };
    let x = req.x.filter(|v| v.is_finite()).unwrap_or(default_x).max(0.0);
    let y = req.y.filter(|v| v.is_finite()).unwrap_or(default_y).max(0.0);
    let w = req
        .width
        .filter(|v| v.is_finite())
        .unwrap_or(default_w)
        .max(60.0);
    let h = req
        .height
        .filter(|v| v.is_finite())
        .unwrap_or(default_h)
        .max(60.0);
    let visible = req.visible.unwrap_or(false);
    let win_title = req
        .title
        .clone()
        .unwrap_or_else(|| format!("cuc robot AI · {id}"));

    let loading_flag = Arc::new(AtomicBool::new(false));
    let initial_url = WebviewUrl::External(
        url::Url::parse("about:blank").expect("valid about:blank url"),
    );

    let created_wv = if req.is_main_child {
        let Some(main_win) = app.get_window("main") else {
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "error": "main window not ready" })),
            ));
        };

        if visible {
            st.hide_other_main_children(&id);
        }

        let mut builder = tauri::webview::WebviewBuilder::new(&id, initial_url)
            .background_color(tauri::window::Color(255, 255, 255, 255))
            // Background tabs must never steal focus from the chat input or active tab on creation
            .focused(visible)
            // Keep hidden in-app tabs actively running JS/timers/network during parallel harvests on macOS 14+
            .background_throttling(BackgroundThrottlingPolicy::Disabled);
        if let Some(ua) = desktop_native_user_agent() {
            builder = builder.user_agent(ua);
        }

        let flag_for_load = loading_flag.clone();
        builder = builder.on_page_load(move |_wv, payload| match payload.event() {
            PageLoadEvent::Started => flag_for_load.store(true, Ordering::Release),
            PageLoadEvent::Finished => flag_for_load.store(false, Ordering::Release),
        });

        // Intercept target="_blank" / window.open links so clicks navigate seamlessly inside the embedded stage
        let app_for_new = app.clone();
        let id_for_new = id.clone();
        let flag_for_new = loading_flag.clone();
        builder = builder.on_new_window(move |url, _features| {
            let s = url.as_str();
            if s.starts_with("http://") || s.starts_with("https://") {
                if let Some(wv) = app_for_new.get_webview(&id_for_new) {
                    flag_for_new.store(true, Ordering::Release);
                    let _ = wv.navigate(url);
                }
            }
            tauri::webview::NewWindowResponse::Deny
        });

        let wv = main_win
            .add_child(
                builder,
                LogicalPosition::new(x, y),
                LogicalSize::new(w, h),
            )
            .map_err(|e| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false, "error": format!("add_child failed: {e}") })),
                )
            })?;
        if !visible {
            let _ = wv.hide();
        }
        let init_rect = sanitize_logical_rect(x, y, w, h, 60.0);
        if let Ok(mut bounds_map) = st.last_bounds.lock() {
            bounds_map.insert(id.clone(), init_rect);
        }
        if let Ok(mut shared) = st.shared_stage_bounds.lock() {
            if shared.is_none() {
                *shared = Some(init_rect);
            }
        }
        if let Ok(mut ids) = st.main_child_ids.lock() {
            ids.insert(id.clone());
        }
        wv
    } else {
        // Isolated native worker window for multi-tab parallel AI / plugin harvesting
        let mut builder = tauri::WebviewWindowBuilder::new(&app, &id, initial_url)
            .title(&win_title)
            .inner_size(w, h)
            .visible(visible)
            .focused(visible)
            // Prevent macOS 14+ from throttling or suspending hidden parallel harvest worker tabs
            .background_throttling(BackgroundThrottlingPolicy::Disabled);
        if let Some(ua) = desktop_native_user_agent() {
            builder = builder.user_agent(ua);
        }

        let flag_for_load = loading_flag.clone();
        builder = builder.on_page_load(move |_wvw, payload| match payload.event() {
            PageLoadEvent::Started => flag_for_load.store(true, Ordering::Release),
            PageLoadEvent::Finished => flag_for_load.store(false, Ordering::Release),
        });

        let app_for_new = app.clone();
        let id_for_new = id.clone();
        let flag_for_new = loading_flag.clone();
        builder = builder.on_new_window(move |url, _features| {
            let s = url.as_str();
            if s.starts_with("http://") || s.starts_with("https://") {
                if let Some(wv) = app_for_new.get_webview(&id_for_new) {
                    flag_for_new.store(true, Ordering::Release);
                    let _ = wv.navigate(url);
                }
            }
            tauri::webview::NewWindowResponse::Deny
        });

        let wvw = builder.build().map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "ok": false, "error": format!("build worker webview failed: {e}") })),
            )
        })?;

        // Closing a worker preview window manually hides it instead of killing an active background harvest
        // (explicit `/webview/close` calls `wvw.destroy()`, which bypasses `CloseRequested`).
        let wvw_for_ev = wvw.clone();
        let st_for_ev = st.clone();
        let id_for_ev = id.clone();
        wvw.on_window_event(move |ev| match ev {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = wvw_for_ev.hide();
            }
            WindowEvent::Destroyed => {
                st_for_ev.remove_webview_state(&id_for_ev);
            }
            _ => {}
        });

        wvw.as_ref().clone()
    };

    if let Ok(mut flags) = st.loading_flags.lock() {
        flags.insert(id.clone(), loading_flag);
    }
    if let Ok(mut map) = st.webviews.lock() {
        map.insert(id, created_wv);
    }

    Ok(Json(json!({ "ok": true, "existed": false })))
}

fn is_same_document_hash_navigation(current_url: &str, target_url: &str) -> bool {
    let Ok(cur) = url::Url::parse(current_url) else {
        return false;
    };
    let Ok(tgt) = url::Url::parse(target_url) else {
        return false;
    };
    tgt.fragment().is_some()
        && cur.scheme() == tgt.scheme()
        && cur.host_str() == tgt.host_str()
        && cur.port() == tgt.port()
        && cur.path() == tgt.path()
        && cur.query() == tgt.query()
}

async fn handle_navigate(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<NavigateReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let wv = st.get_webview(&req.id)?;
    let normalized = native_webview::normalize_navigation_url(&req.url).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": e })),
        )
    })?;

    let flag = st.get_loading_flag(&req.id);
    let current_url = wv.url().map(|u| u.to_string()).unwrap_or_default();
    let mark_loading = !is_same_document_hash_navigation(&current_url, &normalized);
    if mark_loading {
        if let Some(ref f) = flag {
            f.store(true, Ordering::Release);
        }
    }

    if let Err(e) = native_webview::navigate_url(&wv, &normalized).await {
        if let Some(ref f) = flag {
            f.store(false, Ordering::Release);
        }
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": e })),
        ));
    }
    Ok(Json(json!({ "ok": true })))
}

async fn handle_eval(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<EvalReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let wv = st.get_webview(&req.id)?;
    match native_webview::eval_js(&wv, &req.script, req.timeout_ms.unwrap_or(20_000)).await {
        Ok(val) => Ok(Json(json!({ "ok": true, "value": val }))),
        Err(err) => Ok(Json(json!({ "ok": false, "error": err }))),
    }
}

async fn handle_screenshot(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<ScreenshotReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let wv = st.get_webview(&req.id)?;
    match native_webview::capture_screenshot(&wv, req.rect, req.max_width, req.jpeg_quality).await {
        Ok((data_url, width, height)) => Ok(Json(json!({
            "ok": true,
            "dataUrl": data_url,
            "width": width,
            "height": height
        }))),
        Err(err) => Ok(Json(json!({ "ok": false, "error": err }))),
    }
}

async fn handle_cookies(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<CookiesReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let wv = st.get_webview(&req.id)?;
    match native_webview::get_cookies(&wv, req.url).await {
        Ok(cookies) => Ok(Json(json!({ "ok": true, "cookies": cookies }))),
        Err(err) => Ok(Json(json!({ "ok": false, "error": err, "cookies": [] }))),
    }
}

async fn handle_bounds(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<BoundsReq>,
) -> Result<Json<OkResp>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let wv = st.get_webview(&req.id)?;
    // Apply position + size atomically via `set_bounds` so macOS bottom-left Y-flip and Windows
    // physical DPI conversion happen in one single pass without visual jumping or rounding drift.
    let rect = sanitize_logical_rect(req.x, req.y, req.width, req.height, 40.0);
    let is_child = st.is_main_child(&req.id);
    if let Ok(mut bounds_map) = st.last_bounds.lock() {
        bounds_map.insert(req.id, rect);
    }
    if is_child {
        if let Ok(mut shared) = st.shared_stage_bounds.lock() {
            *shared = Some(rect);
        }
    }
    let _ = wv.set_bounds(rect);
    Ok(Json(OkResp { ok: true }))
}

async fn handle_visible(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<VisibleReq>,
) -> Result<Json<OkResp>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let wv = st.get_webview(&req.id)?;
    if let Some(wvw) = st.app.get_webview_window(&req.id) {
        if let Some(t) = req.title {
            let _ = wvw.set_title(&t);
        }
        if req.visible {
            let _ = wvw.unminimize();
            let _ = wvw.show();
            let _ = wvw.set_focus();
        } else {
            let _ = wvw.hide();
        }
    } else if req.visible {
        if st.is_main_child(&req.id) {
            // Enforce strict single-visible-tab invariant so sibling tabs never bleed through
            st.hide_other_main_children(&req.id);
            // Snap to the latest shared viewport bounds right before showing so tab switches have zero jump
            let latest_rect = st
                .shared_stage_bounds
                .lock()
                .ok()
                .and_then(|g| *g)
                .or_else(|| st.last_bounds.lock().ok().and_then(|m| m.get(&req.id).copied()));
            if let Some(rect) = latest_rect {
                if let Ok(mut bounds_map) = st.last_bounds.lock() {
                    bounds_map.insert(req.id.clone(), rect);
                }
                let _ = wv.set_bounds(rect);
            }
        }
        let _ = wv.show();
    } else {
        let _ = wv.hide();
    }
    Ok(Json(OkResp { ok: true }))
}

async fn handle_zoom(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<ZoomReq>,
) -> Result<Json<OkResp>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let wv = st.get_webview(&req.id)?;
    let factor = if req.factor.is_finite() {
        req.factor
    } else {
        1.0
    };
    let clamped = factor.clamp(0.5, 2.0);
    let _ = wv.set_zoom(clamped);
    Ok(Json(OkResp { ok: true }))
}

async fn handle_nav_action(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<NavActionReq>,
) -> Result<Json<OkResp>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let wv = st.get_webview(&req.id)?;
    let _ = native_webview::nav_action(&wv, &req.action).await;
    Ok(Json(OkResp { ok: true }))
}

async fn handle_state(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<IdReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let wv = st.get_webview(&req.id)?;
    let loading_flag = st.get_loading_flag(&req.id);
    match native_webview::get_nav_state(&wv, loading_flag).await {
        Ok(state) => Ok(Json(json!({ "ok": true, "state": state }))),
        Err(err) => Ok(Json(json!({ "ok": false, "error": err }))),
    }
}

async fn handle_clear_session(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<IdReq>,
) -> Result<Json<OkResp>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let wv = st.get_webview(&req.id)?;
    let _ = native_webview::clear_session(&wv).await;
    Ok(Json(OkResp { ok: true }))
}

async fn handle_close(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<IdReq>,
) -> Result<Json<OkResp>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    if req.id == "ui" || req.id == "main" {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": format!("cannot close reserved webview: {}", req.id) })),
        ));
    }
    // Serialize with `/webview/ensure` so closing a tab can never race with concurrent creation
    let _ensure_guard = st.ensure_lock.lock().await;
    let removed = st.remove_webview_state(&req.id);
    if let Some(wvw) = st.app.get_webview_window(&req.id) {
        let _ = wvw.destroy();
    } else if let Some(wv) = st.app.get_webview(&req.id).or(removed) {
        // Hide immediately before async main-thread close/removal to avoid any 1-frame ghost
        let _ = wv.hide();
        let _ = wv.close();
    }
    Ok(Json(OkResp { ok: true }))
}

async fn handle_save_dialog(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<SaveDialogReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let mut builder = st.app.dialog().file();
    if let Some(main_win) = st.app.get_window("main") {
        builder = builder.set_parent(&main_win);
    }
    if let Some(title) = req.title.filter(|s| !s.trim().is_empty()) {
        builder = builder.set_title(title);
    }
    if let Some(name) = req.default_name.filter(|s| !s.trim().is_empty()) {
        builder = builder.set_file_name(name);
    }
    if let Some(filters) = req.filters {
        for f in filters {
            let exts: Vec<&str> = f
                .extensions
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect();
            if !exts.is_empty() {
                builder = builder.add_filter(f.name, &exts);
            }
        }
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.save_file(move |picked| {
        let _ = tx.send(
            picked
                .and_then(|p| p.into_path().ok())
                .map(|p| p.to_string_lossy().to_string()),
        );
    });
    let file_path = rx.await.ok().flatten();
    Ok(Json(json!({
        "canceled": file_path.is_none(),
        "filePath": file_path
    })))
}

async fn handle_open_dialog(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<OpenDialogReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let mut builder = st.app.dialog().file();
    if let Some(main_win) = st.app.get_window("main") {
        builder = builder.set_parent(&main_win);
    }
    if let Some(title) = req.title.filter(|s| !s.trim().is_empty()) {
        builder = builder.set_title(title);
    }
    if let Some(filters) = req.filters {
        for f in filters {
            let exts: Vec<&str> = f
                .extensions
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect();
            if !exts.is_empty() {
                builder = builder.add_filter(f.name, &exts);
            }
        }
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.pick_file(move |picked| {
        let _ = tx.send(
            picked
                .and_then(|p| p.into_path().ok())
                .map(|p| p.to_string_lossy().to_string()),
        );
    });
    let file_path = rx.await.ok().flatten();
    Ok(Json(json!({
        "canceled": file_path.is_none(),
        "filePaths": file_path.into_iter().collect::<Vec<_>>()
    })))
}

fn play_attention_sound() {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/bin/afplay");
        cmd.arg("/System/Library/Sounds/Glass.aiff");
        spawn_and_reap(cmd);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = Command::new("powershell");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            "[System.Media.SystemSounds]::Exclamation.Play()",
        ])
        .creation_flags(CREATE_NO_WINDOW);
        spawn_and_reap(cmd);
    }
}

async fn handle_notify(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<NotifyReq>,
) -> Result<Json<OkResp>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    #[allow(unused_mut)]
    let mut builder = st
        .app
        .notification()
        .builder()
        .title(&req.title)
        .body(&req.body);
    if !req.silent {
        #[cfg(target_os = "windows")]
        {
            builder = builder.sound("Default");
        }
        #[cfg(target_os = "macos")]
        {
            builder = builder.sound("default");
        }
    }
    let plugin_res = builder.show();

    #[cfg(target_os = "macos")]
    {
        // Reliable macOS system banner fallback if plugin build fails (safe argv passing, zero shell interpolation)
        if plugin_res.is_err() {
            let script = "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run";
            let mut cmd = Command::new("/usr/bin/osascript");
            cmd.args(["-e", script, "--", &req.title, &req.body]);
            spawn_and_reap(cmd);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = plugin_res;
    }

    Ok(Json(OkResp { ok: true }))
}

async fn handle_attention(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<AttentionReq>,
) -> Result<Json<OkResp>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let attention_type = match req.kind.as_str() {
        "cancel" | "none" => None,
        "informational" => Some(UserAttentionType::Informational),
        _ => Some(UserAttentionType::Critical),
    };

    // Trigger or cancel native OS attention:
    // - macOS: NSApplication.requestUserAttention / cancelUserAttentionRequest
    // - Windows: Win32 FlashWindowEx(FLASHW_ALL | FLASHW_TIMERNOFG / FLASHW_STOP)
    set_user_attention(&st.app, attention_type);

    if req.sound && attention_type.is_some() {
        play_attention_sound();
    }

    Ok(Json(OkResp { ok: true }))
}

async fn handle_open_external(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<PathReq>,
) -> Result<Json<OkResp>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    open_external_target(&req.target);
    Ok(Json(OkResp { ok: true }))
}

async fn handle_focus_main(
    State(st): State<HostState>,
    headers: HeaderMap,
) -> Result<Json<OkResp>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    if let Some(win) = st.app.get_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    Ok(Json(OkResp { ok: true }))
}

pub async fn start_host_server(state: HostState) -> Result<u16, String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("bind host server failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?
        .port();

    let app = Router::new()
        .route("/webview/ensure", post(handle_ensure))
        .route("/webview/navigate", post(handle_navigate))
        .route("/webview/eval", post(handle_eval))
        .route("/webview/screenshot", post(handle_screenshot))
        .route("/webview/cookies", post(handle_cookies))
        .route("/webview/bounds", post(handle_bounds))
        .route("/webview/visible", post(handle_visible))
        .route("/webview/zoom", post(handle_zoom))
        .route("/webview/nav-action", post(handle_nav_action))
        .route("/webview/state", post(handle_state))
        .route("/webview/clear-session", post(handle_clear_session))
        .route("/webview/close", post(handle_close))
        .route("/os/save-dialog", post(handle_save_dialog))
        .route("/os/open-dialog", post(handle_open_dialog))
        .route("/os/notify", post(handle_notify))
        .route("/os/attention", post(handle_attention))
        .route("/os/open-external", post(handle_open_external))
        .route("/os/open-path", post(handle_open_external))
        .route("/os/focus-main", post(handle_focus_main))
        // Allow large injected JS payloads over loopback without hitting Axum's 2 MiB default limit
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        .with_state(state);

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::{is_same_document_hash_navigation, sanitize_logical_rect};

    #[test]
    fn sanitizes_non_finite_and_negative_bounds() {
        let r = sanitize_logical_rect(-12.0, f64::NAN, 10.0, f64::INFINITY, 40.0);
        let pos = r.position.to_logical::<f64>(1.0);
        let sz = r.size.to_logical::<f64>(1.0);
        assert_eq!((pos.x, pos.y), (0.0, 0.0));
        assert_eq!((sz.width, sz.height), (40.0, 720.0));
    }

    #[test]
    fn detects_same_document_hash_navigation() {
        assert!(is_same_document_hash_navigation(
            "https://example.com/news?p=1",
            "https://example.com/news?p=1#comments"
        ));
        assert!(!is_same_document_hash_navigation(
            "https://example.com/news?p=1",
            "https://example.com/news?p=2#comments"
        ));
        assert!(!is_same_document_hash_navigation(
            "https://example.com/news",
            "https://other.com/news#top"
        ));
    }
}
