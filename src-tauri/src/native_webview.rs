use serde::{Deserialize, Serialize};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tauri::Webview;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeNavState {
    pub url: String,
    pub title: String,
    pub is_loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Normalize & percent-encode target navigation URLs using WHATWG URL parsing so non-ASCII/Chinese
/// query strings, spaces, and IDN hostnames never fail `NSURL::URLWithString` on macOS or `Navigate` on Windows.
pub fn normalize_navigation_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty navigation URL".to_string());
    }
    if trimmed.eq_ignore_ascii_case("about:blank") {
        return Ok("about:blank".to_string());
    }
    url::Url::parse(trimmed)
        .map(|u| u.to_string())
        .map_err(|e| format!("Invalid URL '{trimmed}': {e}"))
}

fn clean_eval_script(script: &str) -> &str {
    let trimmed = script.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() {
        "undefined"
    } else {
        trimmed
    }
}

/// Crop / downscale / encode raw PNG bytes into a compact dataUrl (`image/jpeg` or `image/png`).
pub fn process_screenshot_bytes(
    png_bytes: &[u8],
    rect: Option<&CaptureRect>,
    view_css_width: Option<f64>,
    max_width: Option<u32>,
    jpeg_quality: Option<u8>,
) -> Result<(String, u32, u32), String> {
    use base64::Engine as _;
    use image::ImageReader;
    use std::io::Cursor;

    if png_bytes.is_empty() {
        return Err("Empty screenshot image bytes".to_string());
    }

    let mut img = ImageReader::new(Cursor::new(png_bytes))
        .with_guessed_format()
        .map_err(|e| format!("decode format failed: {e}"))?
        .decode()
        .map_err(|e| format!("decode image failed: {e}"))?;

    if let Some(r) = rect {
        if r.x.is_finite() && r.y.is_finite() && r.width.is_finite() && r.height.is_finite() {
            let img_w = img.width() as f64;
            let img_h = img.height() as f64;
            let scale = match view_css_width {
                Some(cw) if cw.is_finite() && cw > 10.0 => (img_w / cw).clamp(0.5, 6.0),
                _ => 1.0,
            };
            let cx = ((r.x * scale).round().max(0.0) as u32).min(img.width().saturating_sub(1));
            let cy = ((r.y * scale).round().max(0.0) as u32).min(img.height().saturating_sub(1));
            let cw = ((r.width * scale).round().max(1.0) as u32)
                .min(img.width().saturating_sub(cx));
            let ch = ((r.height * scale).round().max(1.0) as u32)
                .min(img.height().saturating_sub(cy));
            if cw >= 4 && ch >= 4 && img_w > 0.0 && img_h > 0.0 {
                img = img.crop_imm(cx, cy, cw, ch);
            }
        }
    }

    if let Some(mw) = max_width {
        if mw > 0 && img.width() > mw {
            let new_h = ((img.height() as f64) * (mw as f64 / img.width() as f64))
                .round()
                .max(1.0) as u32;
            img = img.resize(mw, new_h, image::imageops::FilterType::Triangle);
        }
    }

    let final_w = img.width();
    let final_h = img.height();

    let mut out_buf = Vec::new();
    let mime = if let Some(q) = jpeg_quality {
        let rgb = img.to_rgb8();
        let mut enc =
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out_buf, q.clamp(40, 95));
        enc.encode_image(&rgb)
            .map_err(|e| format!("jpeg encode failed: {e}"))?;
        "image/jpeg"
    } else {
        img.write_to(&mut Cursor::new(&mut out_buf), image::ImageFormat::Png)
            .map_err(|e| format!("png encode failed: {e}"))?;
        "image/png"
    };

    let b64 = base64::engine::general_purpose::STANDARD.encode(&out_buf);
    Ok((format!("data:{mime};base64,{b64}"), final_w, final_h))
}

#[cfg(any(target_os = "macos", test))]
fn wrap_js_for_json_return(script: &str) -> String {
    // Strip trailing semicolons so IIFEs like `(() => {...})();` remain valid expressions inside `return (...)`.
    // Surround `{clean}` with newlines so a trailing `// comment` in `script` cannot comment out `);`.
    // Executed via WKWebView.callAsyncJavaScript (macOS) — 100% CSP-proof.
    let clean = clean_eval_script(script);
    format!(
        r#"const __cucSafeJson = (payload) => {{
  try {{
    return JSON.stringify(payload);
  }} catch (__serErr) {{
    return JSON.stringify({{ __ok: false, error: 'Non-serializable JS return value: ' + String(__serErr && __serErr.message ? __serErr.message : __serErr) }});
  }}
}};
try {{
  const __val = await (async () => {{
    return (
{clean}
    );
  }})();
  return __cucSafeJson({{ __ok: true, value: __val === undefined ? null : __val }});
}} catch (__err) {{
  return __cucSafeJson({{ __ok: false, error: String(__err && __err.message ? __err.message : __err) }});
}}"#
    )
}

#[cfg(target_os = "macos")]
pub async fn eval_js(
    webview: &Webview,
    script: &str,
    timeout_ms: u64,
) -> Result<serde_json::Value, String> {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSError, NSString};
    use objc2_web_kit::{WKContentWorld, WKWebView};
    use std::sync::Mutex;

    let body = wrap_js_for_json_return(script);
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    let tx_shared = Arc::new(Mutex::new(Some(tx)));

    webview
        .with_webview(move |platform_wv| {
            let ptr = platform_wv.inner() as *mut WKWebView;
            if ptr.is_null() {
                if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                    let _ = tx.send(Err("WKWebView pointer is null".into()));
                }
                return;
            }
            unsafe {
                let wk: &WKWebView = &*ptr;
                let mtm = objc2::MainThreadMarker::new_unchecked();
                let ns_script = NSString::from_str(&body);
                let world = WKContentWorld::pageWorld(mtm);
                let tx_cb = tx_shared.clone();
                let block = RcBlock::new(move |res: *mut AnyObject, err: *mut NSError| {
                    let Some(tx) = tx_cb.lock().ok().and_then(|mut g| g.take()) else {
                        return;
                    };
                    if !err.is_null() {
                        let e_ref = &*err;
                        let msg = e_ref.localizedDescription().to_string();
                        let _ = tx.send(Err(msg));
                        return;
                    }
                    if res.is_null() {
                        let _ = tx.send(Ok("{\"__ok\":true,\"value\":null}".into()));
                        return;
                    }
                    // Extract NSString returned by JSON.stringify
                    let ns_str: Option<&NSString> = (&*res).downcast_ref::<NSString>();
                    if let Some(s) = ns_str {
                        let _ = tx.send(Ok(s.to_string()));
                    } else {
                        let _ = tx.send(Ok("{\"__ok\":true,\"value\":null}".into()));
                    }
                });
                wk.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
                    &ns_script,
                    None,
                    None,
                    &world,
                    Some(&block),
                );
            }
        })
        .map_err(|e| format!("with_webview failed: {e}"))?;

    let raw_json = tokio::time::timeout(std::time::Duration::from_millis(timeout_ms.max(1500)), rx)
        .await
        .map_err(|_| format!("WKWebView eval timed out after {timeout_ms}ms"))?
        .map_err(|_| "WKWebView eval channel closed".to_string())??;

    let parsed: serde_json::Value =
        serde_json::from_str(&raw_json).map_err(|e| format!("Invalid eval JSON: {e}"))?;
    if parsed.get("__ok").and_then(|v| v.as_bool()) == Some(true) {
        Ok(parsed
            .get("value")
            .cloned()
            .unwrap_or(serde_json::Value::Null))
    } else {
        Err(parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown JS error")
            .to_string())
    }
}

#[cfg(target_os = "macos")]
pub async fn capture_screenshot(
    webview: &Webview,
    rect: Option<CaptureRect>,
    max_width: Option<u32>,
    jpeg_quality: Option<u8>,
) -> Result<(String, u32, u32), String> {
    use block2::RcBlock;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError};
    use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
    use std::sync::Mutex;

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(Vec<u8>, f64), String>>();
    let tx_shared = Arc::new(Mutex::new(Some(tx)));

    webview
        .with_webview(move |platform_wv| {
            let ptr = platform_wv.inner() as *mut WKWebView;
            if ptr.is_null() {
                if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                    let _ = tx.send(Err("WKWebView pointer is null".into()));
                }
                return;
            }
            unsafe {
                let wk: &WKWebView = &*ptr;
                let mtm = objc2::MainThreadMarker::new_unchecked();
                let bounds = wk.bounds();
                if bounds.size.width < 2.0 || bounds.size.height < 2.0 {
                    if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                        let _ = tx.send(Err("WKWebView bounds are empty".into()));
                    }
                    return;
                }
                // Account for active pageZoom so CSS-pixel crop rects stay aligned even when zoomed
                let zoom = wk.pageZoom().clamp(0.25, 4.0);
                let css_viewport_w = bounds.size.width / zoom;
                let cfg = WKSnapshotConfiguration::new(mtm);
                cfg.setRect(bounds);
                // When hidden (e.g. background harvest tab or switched view), `afterScreenUpdates=true`
                // can stall waiting for a screen flush that never arrives; use `false` when hidden.
                cfg.setAfterScreenUpdates(!wk.isHidden());

                let tx_cb = tx_shared.clone();
                let block = RcBlock::new(move |img: *mut NSImage, err: *mut NSError| {
                    let Some(tx) = tx_cb.lock().ok().and_then(|mut g| g.take()) else {
                        return;
                    };
                    if !err.is_null() {
                        let _ = tx.send(Err((&*err).localizedDescription().to_string()));
                        return;
                    }
                    if img.is_null() {
                        let _ = tx.send(Err("WKWebView snapshot returned null image".into()));
                        return;
                    }
                    let ns_img = &*img;
                    let Some(tiff) = ns_img.TIFFRepresentation() else {
                        let _ = tx.send(Err("Failed to read TIFFRepresentation".into()));
                        return;
                    };
                    let Some(rep) = NSBitmapImageRep::imageRepWithData(&tiff) else {
                        let _ = tx.send(Err("Failed to build NSBitmapImageRep".into()));
                        return;
                    };
                    let empty_props = NSDictionary::new();
                    let Some(png_data) = rep.representationUsingType_properties(
                        NSBitmapImageFileType::PNG,
                        &empty_props,
                    ) else {
                        let _ = tx.send(Err("Failed to encode snapshot PNG".into()));
                        return;
                    };
                    let bytes = png_data.to_vec();
                    let _ = tx.send(Ok((bytes, css_viewport_w)));
                });
                wk.takeSnapshotWithConfiguration_completionHandler(Some(&cfg), &block);
            }
        })
        .map_err(|e| format!("with_webview snapshot failed: {e}"))?;

    let (png_bytes, css_viewport_w) =
        tokio::time::timeout(std::time::Duration::from_secs(15), rx)
            .await
            .map_err(|_| "WKWebView screenshot timed out".to_string())?
            .map_err(|_| "WKWebView screenshot channel closed".to_string())??;

    // Offload CPU-heavy image decode / crop / resize / JPEG encode off the async runtime thread
    tokio::task::spawn_blocking(move || {
        process_screenshot_bytes(
            &png_bytes,
            rect.as_ref(),
            Some(css_viewport_w),
            max_width,
            jpeg_quality,
        )
    })
    .await
    .map_err(|e| format!("screenshot worker panicked: {e}"))?
}

#[cfg(target_os = "macos")]
pub async fn get_cookies(
    webview: &Webview,
    filter_url: Option<String>,
) -> Result<Vec<NativeCookie>, String> {
    use block2::RcBlock;
    use objc2_foundation::{NSArray, NSHTTPCookie};
    use objc2_web_kit::WKWebView;
    use std::sync::Mutex;

    let (tx, rx) = tokio::sync::oneshot::channel::<Vec<NativeCookie>>();
    let tx_shared = Arc::new(Mutex::new(Some(tx)));

    webview
        .with_webview(move |platform_wv| {
            let ptr = platform_wv.inner() as *mut WKWebView;
            if ptr.is_null() {
                if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                    let _ = tx.send(Vec::new());
                }
                return;
            }
            unsafe {
                let wk: &WKWebView = &*ptr;
                let store = wk.configuration().websiteDataStore().httpCookieStore();
                let tx_cb = tx_shared.clone();
                let block =
                    RcBlock::new(move |cookies: std::ptr::NonNull<NSArray<NSHTTPCookie>>| {
                        let Some(tx) = tx_cb.lock().ok().and_then(|mut g| g.take()) else {
                            return;
                        };
                        let arr = cookies.as_ref();
                        let count = arr.count();
                        let mut out = Vec::with_capacity(count);
                        for i in 0..count {
                            let c = arr.objectAtIndex(i);
                            out.push(NativeCookie {
                                name: c.name().to_string(),
                                value: c.value().to_string(),
                                domain: c.domain().to_string(),
                                path: c.path().to_string(),
                                secure: c.isSecure(),
                                http_only: c.isHTTPOnly(),
                            });
                        }
                        let _ = tx.send(out);
                    });
                store.getAllCookies(&block);
            }
        })
        .map_err(|e| format!("with_webview cookies failed: {e}"))?;

    let all = tokio::time::timeout(std::time::Duration::from_secs(6), rx)
        .await
        .map_err(|_| "WKWebView getAllCookies timed out".to_string())?
        .map_err(|_| "WKWebView cookies channel closed".to_string())?;

    let Some(raw_url) = filter_url else {
        return Ok(all);
    };
    let Ok(parsed) = url::Url::parse(&raw_url) else {
        return Ok(all);
    };
    let Some(host) = parsed.host_str().map(|h| h.to_lowercase()) else {
        return Ok(all);
    };
    let req_path = parsed.path();
    let is_https = parsed.scheme() == "https";

    Ok(all
        .into_iter()
        .filter(|c| {
            if c.secure && !is_https {
                return false;
            }
            let dom = c.domain.trim_start_matches('.').to_lowercase();
            let host_ok = host == dom || host.ends_with(&format!(".{dom}"));
            let path_ok = c.path.is_empty() || c.path == "/" || req_path.starts_with(&c.path);
            host_ok && path_ok
        })
        .collect())
}

#[cfg(target_os = "macos")]
pub async fn get_nav_state(
    webview: &Webview,
    _loading_flag: Option<Arc<AtomicBool>>,
) -> Result<NativeNavState, String> {
    use objc2_web_kit::WKWebView;
    use std::sync::Mutex;

    let (tx, rx) = tokio::sync::oneshot::channel::<NativeNavState>();
    let tx_shared = Arc::new(Mutex::new(Some(tx)));

    webview
        .with_webview(move |platform_wv| {
            let ptr = platform_wv.inner() as *mut WKWebView;
            let state = if ptr.is_null() {
                NativeNavState {
                    url: String::new(),
                    title: String::new(),
                    is_loading: false,
                    can_go_back: false,
                    can_go_forward: false,
                }
            } else {
                unsafe {
                    let wk: &WKWebView = &*ptr;
                    let url = wk
                        .URL()
                        .and_then(|u| u.absoluteString())
                        .map(|s| s.to_string())
                        .unwrap_or_default();
                    let title = wk.title().map(|s| s.to_string()).unwrap_or_default();
                    NativeNavState {
                        url,
                        title,
                        is_loading: wk.isLoading(),
                        can_go_back: wk.canGoBack(),
                        can_go_forward: wk.canGoForward(),
                    }
                }
            };
            if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(state);
            }
        })
        .map_err(|e| format!("with_webview state failed: {e}"))?;

    tokio::time::timeout(std::time::Duration::from_secs(5), rx)
        .await
        .map_err(|_| "WKWebView nav state timed out".to_string())?
        .map_err(|_| "nav state channel closed".to_string())
}

#[cfg(target_os = "macos")]
pub async fn nav_action(webview: &Webview, action: &str) -> Result<(), String> {
    use objc2_web_kit::WKWebView;
    let act = action.to_string();
    webview
        .with_webview(move |platform_wv| {
            let ptr = platform_wv.inner() as *mut WKWebView;
            if ptr.is_null() {
                return;
            }
            unsafe {
                let wk: &WKWebView = &*ptr;
                match act.as_str() {
                    "back" => {
                        let _ = wk.goBack();
                    }
                    "forward" => {
                        let _ = wk.goForward();
                    }
                    "reload" => {
                        let _ = wk.reload();
                    }
                    _ => {}
                }
            }
        })
        .map_err(|e| format!("nav_action failed: {e}"))
}

#[cfg(target_os = "macos")]
pub async fn navigate_url(webview: &Webview, target_url: &str) -> Result<(), String> {
    use objc2_foundation::{NSString, NSURL, NSURLRequest};
    use objc2_web_kit::WKWebView;
    use std::sync::Mutex;

    let normalized = normalize_navigation_url(target_url)?;
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let tx_shared = Arc::new(Mutex::new(Some(tx)));

    webview
        .with_webview(move |platform_wv| {
            let ptr = platform_wv.inner() as *mut WKWebView;
            let res = if ptr.is_null() {
                Err("WKWebView pointer is null".to_string())
            } else {
                unsafe {
                    let wk: &WKWebView = &*ptr;
                    let ns_str = NSString::from_str(&normalized);
                    if let Some(ns_url) = NSURL::URLWithString(&ns_str) {
                        let req = NSURLRequest::requestWithURL(&ns_url);
                        let _ = wk.loadRequest(&req);
                        Ok(())
                    } else {
                        Err(format!("NSURL::URLWithString rejected URL: {normalized}"))
                    }
                }
            };
            if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(res);
            }
        })
        .map_err(|e| format!("navigate_url failed: {e}"))?;

    tokio::time::timeout(std::time::Duration::from_secs(5), rx)
        .await
        .map_err(|_| "WKWebView navigate dispatch timed out".to_string())?
        .map_err(|_| "WKWebView navigate channel closed".to_string())?
}

#[cfg(target_os = "macos")]
pub async fn clear_session(webview: &Webview) -> Result<(), String> {
    use block2::RcBlock;
    use objc2_foundation::NSDate;
    use objc2_web_kit::{WKWebView, WKWebsiteDataStore};
    use std::sync::Mutex;

    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let tx_shared = Arc::new(Mutex::new(Some(tx)));

    webview
        .with_webview(move |platform_wv| {
            let ptr = platform_wv.inner() as *mut WKWebView;
            if ptr.is_null() {
                if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                    let _ = tx.send(());
                }
                return;
            }
            unsafe {
                let wk: &WKWebView = &*ptr;
                let mtm = objc2::MainThreadMarker::new_unchecked();
                let store = wk.configuration().websiteDataStore();
                let types = WKWebsiteDataStore::allWebsiteDataTypes(mtm);
                let epoch = NSDate::dateWithTimeIntervalSince1970(0.0);
                let tx_cb = tx_shared.clone();
                let block = RcBlock::new(move || {
                    if let Some(tx) = tx_cb.lock().ok().and_then(|mut g| g.take()) {
                        let _ = tx.send(());
                    }
                });
                store.removeDataOfTypes_modifiedSince_completionHandler(&types, &epoch, &block);
            }
        })
        .map_err(|e| format!("clear_session failed: {e}"))?;

    let _ = tokio::time::timeout(std::time::Duration::from_secs(8), rx).await;
    Ok(())
}

// =============================================================================
// Windows Native Microsoft Edge WebView2 Implementation (ICoreWebView2)
// =============================================================================

#[cfg(any(target_os = "windows", test))]
fn wrap_js_for_windows_eval(script: &str, async_id: &str) -> String {
    let clean = clean_eval_script(script);
    format!(
        r#"(() => {{
  const __cucSafeJson = (payload) => {{
    try {{
      return JSON.stringify(payload);
    }} catch (__serErr) {{
      return JSON.stringify({{ __ok: false, error: 'Non-serializable JS return value: ' + String(__serErr && __serErr.message ? __serErr.message : __serErr) }});
    }}
  }};
  try {{
    const v = (
{clean}
    );
    if (v && typeof v.then === 'function') {{
      const store = (window.__cucAsyncRes = window.__cucAsyncRes || {{}});
      store['{async_id}'] = {{ done: false }};
      Promise.resolve(v).then(
        (res) => {{ store['{async_id}'] = {{ done: true, json: __cucSafeJson({{ __ok: true, value: res === undefined ? null : res }}) }}; }},
        (err) => {{ store['{async_id}'] = {{ done: true, json: __cucSafeJson({{ __ok: false, error: String(err && err.message ? err.message : err) }}) }}; }}
      );
      return JSON.stringify({{ __pending: '{async_id}' }});
    }}
    return __cucSafeJson({{ __ok: true, value: v === undefined ? null : v }});
  }} catch (e) {{
    return __cucSafeJson({{ __ok: false, error: String(e && e.message ? e.message : e) }});
  }}
}})()"#
    )
}

#[cfg(target_os = "windows")]
static WIN_ASYNC_EVAL_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[cfg(target_os = "windows")]
async fn eval_js_raw_win(
    webview: &Webview,
    wrapped: String,
    timeout_ms: u64,
) -> Result<String, String> {
    use webview2_com::ExecuteScriptCompletedHandler;
    use windows::core::HSTRING;

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    let tx_shared = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));

    webview
        .with_webview(move |platform_wv| unsafe {
            if let Ok(core) = platform_wv.controller().CoreWebView2() {
                let tx_cb = tx_shared.clone();
                let handler = ExecuteScriptCompletedHandler::create(Box::new(move |hr, result| {
                    if let Some(tx) = tx_cb.lock().ok().and_then(|mut g| g.take()) {
                        if hr.is_ok() {
                            let _ = tx.send(Ok(result));
                        } else {
                            let _ = tx.send(Err(format!("WebView2 ExecuteScript failed: {hr:?}")));
                        }
                    }
                    Ok(())
                }));
                if let Err(err) = core.ExecuteScript(&HSTRING::from(wrapped), &handler) {
                    if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                        let _ = tx.send(Err(format!("WebView2 ExecuteScript error: {err:?}")));
                    }
                }
            } else if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(Err("CoreWebView2 not initialized".to_string()));
            }
        })
        .map_err(|e| format!("with_webview failed: {e}"))?;

    tokio::time::timeout(std::time::Duration::from_millis(timeout_ms.max(1500)), rx)
        .await
        .map_err(|_| format!("WebView2 eval timed out after {timeout_ms}ms"))?
        .map_err(|_| "WebView2 eval channel closed".to_string())?
}

#[cfg(target_os = "windows")]
pub async fn eval_js(
    webview: &Webview,
    script: &str,
    timeout_ms: u64,
) -> Result<serde_json::Value, String> {
    use std::sync::atomic::Ordering;

    let seq = WIN_ASYNC_EVAL_SEQ.fetch_add(1, Ordering::Relaxed);
    let async_id = format!("cuc_{seq}");
    let wrapped = wrap_js_for_windows_eval(script, &async_id);

    let deadline =
        std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms.max(1500));
    let mut raw = eval_js_raw_win(webview, wrapped, timeout_ms).await?;

    loop {
        // WebView2 returns JSON-encoded string literal when script returns string
        let inner_str: String = serde_json::from_str(&raw).unwrap_or(raw);
        let parsed: serde_json::Value = serde_json::from_str(&inner_str)
            .map_err(|e| format!("Invalid WebView2 eval JSON: {e}"))?;

        if let Some(pending_id) = parsed.get("__pending").and_then(|v| v.as_str()) {
            if std::time::Instant::now() >= deadline {
                // Best-effort cleanup of timed-out async slot so page memory doesn't accumulate
                let cleanup = format!(
                    "(() => {{ if (window.__cucAsyncRes) delete window.__cucAsyncRes['{pending_id}']; }})()"
                );
                let _ = eval_js_raw_win(webview, cleanup, 1500).await;
                return Err(format!("WebView2 async eval timed out after {timeout_ms}ms"));
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            let poll_script = format!(
                r#"(() => {{
  const store = window.__cucAsyncRes;
  if (!store || !Object.prototype.hasOwnProperty.call(store, '{pending_id}')) {{
    return JSON.stringify({{ __ok: false, error: 'Page navigated during async eval' }});
  }}
  const s = store['{pending_id}'];
  if (!s || !s.done) return JSON.stringify({{ __pending: '{pending_id}' }});
  const out = s.json;
  delete store['{pending_id}'];
  return out;
}})()"#
            );
            let remaining = deadline
                .saturating_duration_since(std::time::Instant::now())
                .as_millis() as u64;
            raw = eval_js_raw_win(webview, poll_script, remaining.max(1500)).await?;
            continue;
        }

        if parsed.get("__ok").and_then(|v| v.as_bool()) == Some(true) {
            return Ok(parsed
                .get("value")
                .cloned()
                .unwrap_or(serde_json::Value::Null));
        }
        return Err(parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Unknown WebView2 JS error")
            .to_string());
    }
}

#[cfg(target_os = "windows")]
pub async fn capture_screenshot(
    webview: &Webview,
    rect: Option<CaptureRect>,
    max_width: Option<u32>,
    jpeg_quality: Option<u8>,
) -> Result<(String, u32, u32), String> {
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(Vec<u8>, f64), String>>();
    let tx_shared = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));

    webview
        .with_webview(move |platform_wv| unsafe {
            let controller = platform_wv.controller();
            let mut zoom = 1.0_f64;
            let _ = controller.ZoomFactor(&mut zoom);
            let safe_zoom = if zoom.is_finite() {
                zoom.clamp(0.25, 4.0)
            } else {
                1.0
            };

            let core = match controller.CoreWebView2() {
                Ok(c) => c,
                Err(e) => {
                    if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                        let _ = tx.send(Err(format!("CoreWebView2 not initialized: {e:?}")));
                    }
                    return;
                }
            };
            let stream = match CreateStreamOnHGlobal(HGLOBAL::default(), true) {
                Ok(s) => s,
                Err(e) => {
                    if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                        let _ = tx.send(Err(format!("CreateStreamOnHGlobal failed: {e:?}")));
                    }
                    return;
                }
            };

            let stream_clone: IStream = stream.clone();
            let tx_cb = tx_shared.clone();
            let handler = CapturePreviewCompletedHandler::create(Box::new(move |hr| {
                if let Some(tx) = tx_cb.lock().ok().and_then(|mut g| g.take()) {
                    if hr.is_err() {
                        let _ = tx.send(Err(format!("CapturePreview error: {hr:?}")));
                        return Ok(());
                    }
                    let _ = stream_clone.Seek(0, STREAM_SEEK_SET, None);
                    let mut bytes = Vec::new();
                    let mut chunk = [0u8; 16384];
                    loop {
                        let mut read = 0u32;
                        let r = stream_clone.Read(
                            chunk.as_mut_ptr() as *mut _,
                            chunk.len() as u32,
                            Some(&mut read),
                        );
                        if read == 0 {
                            break;
                        }
                        bytes.extend_from_slice(&chunk[..read as usize]);
                        if r.is_err() {
                            break;
                        }
                    }
                    let _ = tx.send(Ok((bytes, safe_zoom)));
                }
                Ok(())
            }));
            if let Err(e) = core.CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                &stream,
                &handler,
            ) {
                if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                    let _ = tx.send(Err(format!("CapturePreview invoke failed: {e:?}")));
                }
            }
        })
        .map_err(|e| format!("with_webview capture failed: {e}"))?;

    let logical_w = webview.size().ok().and_then(|phys| {
        let scale = webview.window().scale_factor().unwrap_or(1.0).max(0.5);
        let lw = (phys.width as f64) / scale;
        if lw > 10.0 {
            Some(lw)
        } else {
            None
        }
    });

    let (png_bytes, zoom) = tokio::time::timeout(std::time::Duration::from_secs(15), rx)
        .await
        .map_err(|_| "WebView2 screenshot timed out".to_string())?
        .map_err(|_| "WebView2 screenshot channel closed".to_string())??;

    let css_viewport_w = logical_w.map(|lw| lw / zoom);
    tokio::task::spawn_blocking(move || {
        process_screenshot_bytes(
            &png_bytes,
            rect.as_ref(),
            css_viewport_w,
            max_width,
            jpeg_quality,
        )
    })
    .await
    .map_err(|e| format!("screenshot worker panicked: {e}"))?
}

#[cfg(target_os = "windows")]
pub async fn get_cookies(
    webview: &Webview,
    filter_url: Option<String>,
) -> Result<Vec<NativeCookie>, String> {
    use webview2_com::GetCookiesCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_2;
    use windows::core::{Interface, HSTRING, PWSTR};

    // WebView2 returns E_INVALIDARG if `uri` is non-empty and not a valid URI; normalize or fall back to empty (all cookies)
    let uri_str = filter_url
        .as_deref()
        .and_then(|u| normalize_navigation_url(u).ok())
        .unwrap_or_default();
    let (tx, rx) = tokio::sync::oneshot::channel::<Vec<NativeCookie>>();
    let tx_shared = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));

    webview
        .with_webview(move |platform_wv| unsafe {
            if let Ok(core) = platform_wv.controller().CoreWebView2() {
                if let Ok(core2) = core.cast::<ICoreWebView2_2>() {
                    if let Ok(mgr) = core2.CookieManager() {
                        let tx_cb = tx_shared.clone();
                        let handler =
                            GetCookiesCompletedHandler::create(Box::new(move |_hr, list| {
                                let mut out = Vec::new();
                                if let Some(list) = list {
                                    let mut count = 0u32;
                                    let _ = list.Count(&mut count);
                                    for i in 0..count {
                                        if let Ok(c) = list.GetValueAtIndex(i) {
                                            let mut name = PWSTR::null();
                                            let mut val = PWSTR::null();
                                            let mut dom = PWSTR::null();
                                            let mut pth = PWSTR::null();
                                            let mut sec = windows::core::BOOL(0);
                                            let mut http = windows::core::BOOL(0);
                                            let _ = c.Name(&mut name);
                                            let _ = c.Value(&mut val);
                                            let _ = c.Domain(&mut dom);
                                            let _ = c.Path(&mut pth);
                                            let _ = c.IsSecure(&mut sec);
                                            let _ = c.IsHttpOnly(&mut http);
                                            out.push(NativeCookie {
                                                name: webview2_com::take_pwstr(name),
                                                value: webview2_com::take_pwstr(val),
                                                domain: webview2_com::take_pwstr(dom),
                                                path: webview2_com::take_pwstr(pth),
                                                secure: sec.as_bool(),
                                                http_only: http.as_bool(),
                                            });
                                        }
                                    }
                                }
                                if let Some(tx) = tx_cb.lock().ok().and_then(|mut g| g.take()) {
                                    let _ = tx.send(out);
                                }
                                Ok(())
                            }));
                        if mgr.GetCookies(&HSTRING::from(uri_str), &handler).is_ok() {
                            return;
                        }
                    }
                }
            }
            if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(Vec::new());
            }
        })
        .map_err(|e| format!("WebView2 cookies failed: {e}"))?;

    tokio::time::timeout(std::time::Duration::from_secs(6), rx)
        .await
        .map_err(|_| "WebView2 GetCookies timed out".to_string())?
        .map_err(|_| "WebView2 cookies channel closed".to_string())
}

#[cfg(target_os = "windows")]
pub async fn get_nav_state(
    webview: &Webview,
    loading_flag: Option<Arc<AtomicBool>>,
) -> Result<NativeNavState, String> {
    use std::sync::atomic::Ordering;
    use windows::core::PWSTR;

    let is_loading = loading_flag
        .as_ref()
        .map(|f| f.load(Ordering::Acquire))
        .unwrap_or(false);
    let (tx, rx) = tokio::sync::oneshot::channel::<NativeNavState>();
    let tx_shared = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
    webview
        .with_webview(move |platform_wv| unsafe {
            let mut state = NativeNavState {
                url: String::new(),
                title: String::new(),
                is_loading,
                can_go_back: false,
                can_go_forward: false,
            };
            if let Ok(core) = platform_wv.controller().CoreWebView2() {
                let mut src = PWSTR::null();
                let mut title = PWSTR::null();
                let mut back = windows::core::BOOL(0);
                let mut fwd = windows::core::BOOL(0);
                let _ = core.Source(&mut src);
                let _ = core.DocumentTitle(&mut title);
                let _ = core.CanGoBack(&mut back);
                let _ = core.CanGoForward(&mut fwd);
                state.url = webview2_com::take_pwstr(src);
                state.title = webview2_com::take_pwstr(title);
                state.can_go_back = back.as_bool();
                state.can_go_forward = fwd.as_bool();
            }
            if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(state);
            }
        })
        .map_err(|e| format!("WebView2 state failed: {e}"))?;

    tokio::time::timeout(std::time::Duration::from_secs(5), rx)
        .await
        .map_err(|_| "WebView2 nav state timed out".to_string())?
        .map_err(|_| "state channel closed".to_string())
}

#[cfg(target_os = "windows")]
pub async fn nav_action(webview: &Webview, action: &str) -> Result<(), String> {
    let act = action.to_string();
    webview
        .with_webview(move |platform_wv| unsafe {
            if let Ok(core) = platform_wv.controller().CoreWebView2() {
                match act.as_str() {
                    "back" => {
                        let _ = core.GoBack();
                    }
                    "forward" => {
                        let _ = core.GoForward();
                    }
                    "reload" => {
                        let _ = core.Reload();
                    }
                    _ => {}
                }
            }
        })
        .map_err(|e| format!("WebView2 nav_action failed: {e}"))
}

#[cfg(target_os = "windows")]
pub async fn navigate_url(webview: &Webview, target_url: &str) -> Result<(), String> {
    use windows::core::HSTRING;

    let normalized = normalize_navigation_url(target_url)?;
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let tx_shared = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));

    webview
        .with_webview(move |platform_wv| unsafe {
            let res = match platform_wv.controller().CoreWebView2() {
                Ok(core) => core
                    .Navigate(&HSTRING::from(normalized))
                    .map_err(|e| format!("WebView2 Navigate failed: {e:?}")),
                Err(e) => Err(format!("CoreWebView2 not initialized: {e:?}")),
            };
            if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(res);
            }
        })
        .map_err(|e| format!("WebView2 navigate failed: {e}"))?;

    tokio::time::timeout(std::time::Duration::from_secs(5), rx)
        .await
        .map_err(|_| "WebView2 navigate dispatch timed out".to_string())?
        .map_err(|_| "WebView2 navigate channel closed".to_string())?
}

#[cfg(target_os = "windows")]
pub async fn clear_session(webview: &Webview) -> Result<(), String> {
    use webview2_com::ClearBrowsingDataCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Profile2, ICoreWebView2_13, ICoreWebView2_2,
    };
    use windows::core::Interface;

    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let tx_shared = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));

    webview
        .with_webview(move |platform_wv| unsafe {
            if let Ok(core) = platform_wv.controller().CoreWebView2() {
                // Prefer full profile browsing-data wipe (cookies + localStorage + IndexedDB + cache)
                if let Ok(core13) = core.cast::<ICoreWebView2_13>() {
                    if let Ok(profile) = core13.Profile() {
                        if let Ok(profile2) = profile.cast::<ICoreWebView2Profile2>() {
                            let tx_cb = tx_shared.clone();
                            let handler = ClearBrowsingDataCompletedHandler::create(Box::new(
                                move |_hr| {
                                    if let Some(tx) = tx_cb.lock().ok().and_then(|mut g| g.take()) {
                                        let _ = tx.send(());
                                    }
                                    Ok(())
                                },
                            ));
                            if profile2.ClearBrowsingDataAll(&handler).is_ok() {
                                return;
                            }
                        }
                    }
                }
                // Fallback for older WebView2 runtimes without ICoreWebView2Profile2
                if let Ok(core2) = core.cast::<ICoreWebView2_2>() {
                    if let Ok(mgr) = core2.CookieManager() {
                        let _ = mgr.DeleteAllCookies();
                    }
                }
            }
            if let Some(tx) = tx_shared.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(());
            }
        })
        .map_err(|e| format!("WebView2 clear_session failed: {e}"))?;

    let _ = tokio::time::timeout(std::time::Duration::from_secs(8), rx).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_chinese_and_space_urls() {
        let out = normalize_navigation_url("https://s.weibo.com/weibo?q=联合早报 2026").unwrap();
        assert!(out.starts_with("https://s.weibo.com/weibo?q="));
        assert!(!out.contains(' '));
        assert!(out.contains("%E8%81%94%E5%90%88%E6%97%A9%E6%8A%A5"));
        assert_eq!(normalize_navigation_url("about:blank").unwrap(), "about:blank");
        assert!(normalize_navigation_url("   ").is_err());
    }

    #[test]
    fn js_wrappers_handle_trailing_comments_and_empty_scripts() {
        let mac = wrap_js_for_json_return("(() => 42)() // trailing comment");
        assert!(mac.contains("return (\n(() => 42)() // trailing comment\n    );"));
        let mac_semi = wrap_js_for_json_return("(() => 42)();");
        assert!(mac_semi.contains("return (\n(() => 42)()\n    );"));
        let mac_empty = wrap_js_for_json_return("  ;  ");
        assert!(mac_empty.contains("return (\nundefined\n    );"));

        let win = wrap_js_for_windows_eval("(() => 42)() // trailing comment", "cuc_1");
        assert!(win.contains("const v = (\n(() => 42)() // trailing comment\n    );"));
        assert!(win.contains("__cucSafeJson"));
    }

    #[test]
    fn screenshot_crop_respects_retina_and_zoom_scale() {
        use std::io::Cursor;
        // 400x200 PNG simulating 2x Retina capture of a 200pt viewport (scale = 2.0)
        let img = image::RgbaImage::from_pixel(400, 200, image::Rgba([12, 34, 56, 255]));
        let mut png = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();

        let rect = CaptureRect {
            x: 50.0,
            y: 25.0,
            width: 100.0,
            height: 50.0,
        };
        let (data_url, w, h) =
            process_screenshot_bytes(&png, Some(&rect), Some(200.0), Some(1280), Some(80)).unwrap();
        assert!(data_url.starts_with("data:image/jpeg;base64,"));
        // 100 CSS px * 2.0 Retina scale = 200px wide, 50 CSS px * 2.0 = 100px tall
        assert_eq!((w, h), (200, 100));
    }
}
