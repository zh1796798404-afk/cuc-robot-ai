use crate::native_webview::{self, CaptureRect};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::post,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, UserAttentionType, Webview, WebviewUrl};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;

#[derive(Clone)]
pub struct HostState {
    pub app: AppHandle,
    pub auth_token: String,
    pub webviews: Arc<Mutex<HashMap<String, Webview>>>,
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

async fn handle_ensure(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<EnsureReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;

    if st.webviews.lock().ok().map(|m| m.contains_key(&req.id)).unwrap_or(false) {
        return Ok(Json(json!({ "ok": true, "existed": true })));
    }

    let id = req.id.clone();
    let app = st.app.clone();
    let x = req.x.unwrap_or(0.0);
    let y = req.y.unwrap_or(88.0);
    let w = req.width.unwrap_or(960.0).max(60.0);
    let h = req.height.unwrap_or(720.0).max(60.0);
    let visible = req.visible.unwrap_or(false);
    let win_title = req
        .title
        .clone()
        .unwrap_or_else(|| format!("cuc robot AI · {id}"));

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

        let mut builder = tauri::webview::WebviewBuilder::new(&id, initial_url)
            .background_color(tauri::window::Color(255, 255, 255, 255));
        if let Some(ua) = desktop_native_user_agent() {
            builder = builder.user_agent(ua);
        }
        // Intercept target="_blank" links so clicks navigate seamlessly inside the embedded stage
        let app_for_new = app.clone();
        let id_for_new = id.clone();
        builder = builder.on_new_window(move |url, _features| {
            let s = url.as_str().to_string();
            if s.starts_with("http://") || s.starts_with("https://") {
                if let Some(wv) = app_for_new.get_webview(&id_for_new) {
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
        wv
    } else {
        // Isolated native worker window for multi-tab parallel AI / plugin harvesting
        let mut builder = tauri::WebviewWindowBuilder::new(&app, &id, initial_url)
            .title(&win_title)
            .inner_size(w, h)
            .visible(visible);
        if let Some(ua) = desktop_native_user_agent() {
            builder = builder.user_agent(ua);
        }
        let app_for_new = app.clone();
        let id_for_new = id.clone();
        builder = builder.on_new_window(move |url, _features| {
            let s = url.as_str().to_string();
            if s.starts_with("http://") || s.starts_with("https://") {
                if let Some(wv) = app_for_new.get_webview(&id_for_new) {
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
        wvw.as_ref().clone()
    };

    if let Ok(mut map) = st.webviews.lock() {
        map.insert(id, created_wv);
    }

    Ok(Json(json!({ "ok": true, "existed": false })))
}

async fn handle_navigate(
    State(st): State<HostState>,
    headers: HeaderMap,
    Json(req): Json<NavigateReq>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    st.check_auth(&headers)?;
    let wv = st.get_webview(&req.id)?;
    native_webview::navigate_url(&wv, &req.url).await.map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": e })),
        )
    })?;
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
    let _ = wv.set_position(LogicalPosition::new(req.x, req.y));
    let _ = wv.set_size(LogicalSize::new(req.width.max(40.0), req.height.max(40.0)));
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
            let _ = wvw.show();
            let _ = wvw.set_focus();
        } else {
            let _ = wvw.hide();
        }
    } else if req.visible {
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
    let clamped = req.factor.clamp(0.5, 2.0);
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
    match native_webview::get_nav_state(&wv).await {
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
    if let Ok(mut map) = st.webviews.lock() {
        map.remove(&req.id);
    }
    if let Some(wvw) = st.app.get_webview_window(&req.id) {
        let _ = wvw.destroy();
    } else if let Some(wv) = st.app.get_webview(&req.id) {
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
    if let Some(title) = req.title {
        builder = builder.set_title(title);
    }
    if let Some(name) = req.default_name {
        builder = builder.set_file_name(name);
    }
    if let Some(filters) = req.filters {
        for f in filters {
            let exts: Vec<&str> = f.extensions.iter().map(|s| s.as_str()).collect();
            builder = builder.add_filter(f.name, &exts);
        }
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.save_file(move |picked| {
        let _ = tx.send(picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().to_string()));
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
    if let Some(title) = req.title {
        builder = builder.set_title(title);
    }
    if let Some(filters) = req.filters {
        for f in filters {
            let exts: Vec<&str> = f.extensions.iter().map(|s| s.as_str()).collect();
            builder = builder.add_filter(f.name, &exts);
        }
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.pick_file(move |picked| {
        let _ = tx.send(picked.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().to_string()));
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
        let _ = std::process::Command::new("/usr/bin/afplay")
            .arg("/System/Library/Sounds/Glass.aiff")
            .spawn();
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                "[System.Media.SystemSounds]::Exclamation.Play()",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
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
    }
    let plugin_res = builder.show();

    #[cfg(target_os = "macos")]
    {
        // Reliable macOS system banner fallback (safe argv passing, zero shell interpolation)
        if plugin_res.is_err() {
            let script = "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run";
            let _ = std::process::Command::new("/usr/bin/osascript")
                .args(["-e", script, "--", &req.title, &req.body])
                .spawn();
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

    // Trigger native OS attention:
    // - macOS: NSApplication.requestUserAttention(NSCriticalRequest) -> continuous Dock icon bounce!
    // - Windows: Win32 FlashWindowEx(FLASHW_ALL | FLASHW_TIMERNOFG) -> continuous Taskbar icon flash!
    if let Some(win) = st.app.get_window("main") {
        let _ = win.request_user_attention(attention_type);
    }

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
    let target = req.target;
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(&target).spawn();
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if target.starts_with("http://") || target.starts_with("https://") {
            let _ = std::process::Command::new("rundll32")
                .args(["url.dll,FileProtocolHandler", &target])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
        } else {
            let _ = std::process::Command::new("explorer")
                .arg(&target)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn();
        }
    }
    #[cfg(target_os = "linux")]
    let _ = std::process::Command::new("xdg-open").arg(&target).spawn();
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
        .with_state(state);

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    Ok(port)
}
