//! Browser guests never receive application capabilities. Only the trusted main
//! document can use this bounded interface; no arbitrary JS/CDP is accepted.
use crate::BridgeError;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{
    AppHandle, Manager, Webview, WebviewBuilder, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

const LEASE: Duration = Duration::from_secs(6);
const GOOGLE_SETUP_WINDOW_PREFIX: &str = "google-setup-window-";
const MAX_GOOGLE_CLIENT_JSON_BYTES: usize = 64 * 1024;
const MAX_ACTIVE_GOOGLE_SETUP_WINDOWS: usize = 4;
const MAX_INACTIVE_GOOGLE_SETUP_ENTRIES: usize = 8;
const GOOGLE_CLIENT_DRAFT: &str = include_str!("google_client_draft.js");
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub struct BrowserGuests(
    Mutex<HashMap<String, Guest>>,
    AtomicBool,
    Mutex<HashMap<String, GoogleSetupWindowEntry>>,
);
struct GoogleSetupWindowEntry {
    active_window: bool,
    started_at: SystemTime,
    current_url: Option<String>,
    sign_in_refused: bool,
    redirect_uri: Option<String>,
    project_id: Option<String>,
    script_attached_at_build: bool,
    downloaded_client_file: Option<String>,
    pending_download_path: Option<PathBuf>,
    #[allow(dead_code)]
    download_temp_dir: Option<tempfile::TempDir>,
    claimed_downloads: HashSet<(PathBuf, u128)>,
    last_touched_seq: u64,
}
struct Guest {
    holder: String,
    title: String,
    visible_until: Option<Instant>,
    bounds: Bounds,
    document_generation: u64,
    loading: bool,
    mutations: Arc<tokio::sync::Mutex<()>>,
    capture: Arc<tokio::sync::Mutex<()>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    operation: String,
    guest_id: Option<String>,
    host_id: Option<String>,
    bot_id: Option<String>,
    holder: String,
    url: Option<String>,
    proxy_url: Option<String>,
    bounds: Option<Bounds>,
    action: Option<String>,
    #[serde(rename = "ref")]
    element_ref: Option<u32>,
    text: Option<String>,
    event: Option<Value>,
    wait: Option<WaitCondition>,
    expected_url: Option<String>,
    document_generation: Option<u64>,
    ttl_ms: Option<u64>,
    setup_run_id: Option<String>,
    redirect_uri: Option<String>,
    project_id: Option<String>,
    account: Option<String>,
    watch_downloads: Option<bool>,
}
#[derive(Clone, Copy, Deserialize)]
pub struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct WaitCondition {
    selector: Option<String>,
    state: Option<String>,
    text: Option<String>,
    url: Option<String>,
    load: Option<String>,
}
impl Bounds {
    const INITIAL: Self = Self {
        x: 0.0,
        y: 0.0,
        width: 1024.0,
        height: 768.0,
    };
    const PARKED: f64 = -20000.0;

    #[cfg(any(target_os = "linux", test))]
    fn resolved_rect(self, visible: bool) -> (i32, i32, i32, i32) {
        let (x, y) = if visible {
            (self.x.round() as i32, self.y.round() as i32)
        } else {
            (Self::PARKED as i32, Self::PARKED as i32)
        };
        let width = (self.width.round() as i32).max(1);
        let height = (self.height.round() as i32).max(1);
        (x, y, width, height)
    }

    fn apply(self, view: &Webview, visible: bool) -> tauri::Result<()> {
        #[cfg(target_os = "linux")]
        {
            apply_linux_bounds(view, self, visible)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let (x, y) = if visible {
                (self.x, self.y)
            } else {
                (Self::PARKED, Self::PARKED)
            };
            view.set_bounds(tauri::Rect {
                position: tauri::LogicalPosition::new(x, y).into(),
                size: tauri::LogicalSize::new(self.width, self.height).into(),
            })
        }
    }
}

#[cfg(target_os = "linux")]
const LINUX_OVERLAY_NAME: &str = "pibot-browser-overlay";
#[cfg(target_os = "linux")]
const LINUX_GUEST_ALLOCATION_KEY: &str = "pibot-browser-guest-allocation";

#[cfg(target_os = "linux")]
unsafe extern "C" fn linux_overlay_child_position(
    _overlay: *mut gtk::ffi::GtkOverlay,
    widget: *mut gtk::ffi::GtkWidget,
    allocation: *mut gtk::gdk::ffi::GdkRectangle,
    _user_data: gtk::glib::ffi::gpointer,
) -> gtk::glib::ffi::gboolean {
    use gtk::glib::object::ObjectExt;
    use gtk::glib::translate::from_glib_borrow;

    if widget.is_null() || allocation.is_null() {
        return gtk::glib::ffi::GFALSE;
    }
    let widget: gtk::glib::translate::Borrowed<gtk::Widget> = from_glib_borrow(widget);
    let Some(rect) = widget.data::<gtk::Allocation>(LINUX_GUEST_ALLOCATION_KEY) else {
        return gtk::glib::ffi::GFALSE;
    };
    let rect = rect.as_ref();
    (*allocation).x = rect.x();
    (*allocation).y = rect.y();
    (*allocation).width = rect.width();
    (*allocation).height = rect.height();
    gtk::glib::ffi::GTRUE
}

#[cfg(target_os = "linux")]
fn create_linux_overlay() -> gtk::Overlay {
    use gtk::glib::object::ObjectType;
    use gtk::prelude::WidgetExt;

    let overlay = gtk::Overlay::new();
    overlay.set_widget_name(LINUX_OVERLAY_NAME);
    unsafe {
        let callback: unsafe extern "C" fn() = std::mem::transmute(
            linux_overlay_child_position
                as unsafe extern "C" fn(
                    *mut gtk::ffi::GtkOverlay,
                    *mut gtk::ffi::GtkWidget,
                    *mut gtk::gdk::ffi::GdkRectangle,
                    gtk::glib::ffi::gpointer,
                ) -> gtk::glib::ffi::gboolean,
        );
        gtk::glib::gobject_ffi::g_signal_connect_data(
            overlay.as_ptr() as *mut gtk::glib::gobject_ffi::GObject,
            b"get-child-position\0".as_ptr().cast(),
            Some(callback),
            std::ptr::null_mut(),
            None,
            gtk::glib::gobject_ffi::G_CONNECT_DEFAULT,
        );
    }
    overlay
}

#[cfg(target_os = "linux")]
fn find_linux_overlay(vbox: &gtk::Box) -> Option<gtk::Overlay> {
    use gtk::prelude::{Cast, ContainerExt, WidgetExt};

    vbox.children().into_iter().find_map(|child| {
        if child.widget_name().as_str() == LINUX_OVERLAY_NAME {
            child.downcast::<gtk::Overlay>().ok()
        } else {
            None
        }
    })
}

#[cfg(target_os = "linux")]
fn ensure_linux_overlay_for_main(main_widget: &gtk::Widget) -> Result<gtk::Overlay, String> {
    use gtk::prelude::{BoxExt, Cast, ContainerExt, WidgetExt};

    let parent = main_widget
        .parent()
        .ok_or_else(|| "Main webview has no GTK parent".to_owned())?;
    if parent.widget_name().as_str() == LINUX_OVERLAY_NAME {
        if let Ok(overlay) = parent.clone().downcast::<gtk::Overlay>() {
            return Ok(overlay);
        }
    }
    let vbox = parent
        .downcast::<gtk::Box>()
        .map_err(|_| "Main webview parent is not a GTK box".to_owned())?;
    if let Some(overlay) = find_linux_overlay(&vbox) {
        return Ok(overlay);
    }
    let overlay = create_linux_overlay();
    let keep = main_widget.clone();
    vbox.remove(&keep);
    overlay.add(&keep);
    vbox.pack_start(&overlay, true, true, 0);
    overlay.show();
    keep.show();
    Ok(overlay)
}

#[cfg(target_os = "linux")]
fn apply_linux_guest_widget_bounds(widget: &gtk::Widget, bounds: Bounds, visible: bool) {
    use gtk::glib::object::ObjectExt;
    use gtk::prelude::{Cast, OverlayExt, WidgetExt};

    let (x, y, width, height) = bounds.resolved_rect(visible);
    let alloc = gtk::Allocation::new(x, y, width, height);
    unsafe {
        widget.set_data(LINUX_GUEST_ALLOCATION_KEY, alloc);
    }
    if let Some(overlay) = widget
        .parent()
        .and_then(|parent| parent.downcast::<gtk::Overlay>().ok())
    {
        overlay.set_overlay_pass_through(widget, !visible);
        if visible {
            overlay.reorder_overlay(widget, -1);
        }
        widget.set_can_focus(visible);
        widget.set_opacity(if visible { 1.0 } else { 0.0 });
        widget.show();
        overlay.queue_resize();
    }
}

#[cfg(target_os = "linux")]
fn apply_linux_bounds(view: &Webview, bounds: Bounds, visible: bool) -> tauri::Result<()> {
    view.with_webview(move |platform| {
        use gtk::prelude::Cast;

        let widget: gtk::Widget = platform.inner().upcast();
        apply_linux_guest_widget_bounds(&widget, bounds, visible);
    })
}

#[cfg(target_os = "linux")]
async fn attach_linux_guest(view: &Webview, bounds: Bounds) -> Result<(), BridgeError> {
    let (send, receive) = tokio::sync::oneshot::channel::<Result<(), String>>();
    view.with_webview(move |platform| {
        use gtk::glib::object::ObjectExt;
        use gtk::prelude::{Cast, ContainerExt, OverlayExt, WidgetExt};

        let guest_widget: gtk::Widget = platform.inner().upcast();
        let result = (|| {
            let parent = guest_widget
                .parent()
                .ok_or_else(|| "Guest webview has no GTK parent".to_owned())?;
            if parent.widget_name().as_str() == LINUX_OVERLAY_NAME {
                parent
                    .downcast::<gtk::Overlay>()
                    .map_err(|_| "Guest overlay container is invalid".to_owned())?;
            } else {
                let vbox = parent
                    .downcast::<gtk::Box>()
                    .map_err(|_| "Guest webview parent is not a GTK box".to_owned())?;
                let overlay = match find_linux_overlay(&vbox) {
                    Some(overlay) => overlay,
                    None => {
                        let main_widget = vbox
                            .children()
                            .into_iter()
                            .find(|child| {
                                child != &guest_widget && child.is::<webkit2gtk::WebView>()
                            })
                            .ok_or_else(|| "Main webview not found in GTK box".to_owned())?;
                        ensure_linux_overlay_for_main(&main_widget)?
                    }
                };
                let (x, y, width, height) = bounds.resolved_rect(false);
                unsafe {
                    guest_widget.set_data(
                        LINUX_GUEST_ALLOCATION_KEY,
                        gtk::Allocation::new(x, y, width, height),
                    );
                }
                guest_widget.set_can_focus(false);
                guest_widget.set_opacity(0.0);
                vbox.remove(&guest_widget);
                overlay.add_overlay(&guest_widget);
            }
            apply_linux_guest_widget_bounds(&guest_widget, bounds, false);
            Ok(())
        })();
        let _ = send.send(result);
    })
    .map_err(|e| error(e.to_string()))?;
    tokio::time::timeout(Duration::from_secs(5), receive)
        .await
        .map_err(|_| error("Guest initialization timed out"))?
        .map_err(|_| error("Guest closed"))?
        .map_err(error)
}

/// On Linux, Tauri packs child webviews into the window's vertical default_vbox
/// and Wry's set_bounds is a no-op inside GtkBox. Wrapping the main webview in a
/// GtkOverlay lets browser guests be positioned over the main view or parked
/// off-screen without resizing the main document.
pub fn prepare_main_window(app: &AppHandle) {
    #[cfg(target_os = "linux")]
    if let Some(main) = app.get_webview("main") {
        let _ = main.with_webview(|platform| {
            use gtk::prelude::Cast;

            let widget: gtk::Widget = platform.inner().upcast();
            let _ = ensure_linux_overlay_for_main(&widget);
        });
    }
    #[cfg(not(target_os = "linux"))]
    let _ = app;
}
fn error(message: impl Into<String>) -> BridgeError {
    BridgeError::new("BROWSER_GUEST", message, "not-sent")
}
fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.:@".contains(&c))
}
pub fn allowed_url(url: &tauri::Url) -> bool {
    (url.as_str() == "about:blank")
        || (matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && url
                .host_str()
                .is_some_and(|host| host != "tauri.localhost" && host != "asset.localhost")
            && !(matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
                && url.port() == Some(1420)))
}
fn parse_url(value: &str) -> Result<tauri::Url, BridgeError> {
    let url = tauri::Url::parse(value).map_err(|_| error("Invalid URL"))?;
    if !allowed_url(&url) || value.len() > 8192 {
        return Err(error("Unsupported browser URL"));
    }
    Ok(url)
}

fn valid_setup_run_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn google_setup_window_label(run_id: &str) -> String {
    format!("{GOOGLE_SETUP_WINDOW_PREFIX}{run_id}")
}

fn valid_google_project_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 6 || bytes.len() > 63 {
        return false;
    }
    bytes[0].is_ascii_lowercase()
        && (bytes[bytes.len() - 1].is_ascii_lowercase() || bytes[bytes.len() - 1].is_ascii_digit())
        && bytes
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

pub fn google_setup_allowed_url(url: &tauri::Url) -> bool {
    url.as_str() == "about:blank"
        || (url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && matches!(
                url.host_str(),
                Some(
                    "console.cloud.google.com" | "accounts.google.com" | "myaccount.google.com"
                )
            ))
}

fn parse_google_setup_entry_url(value: &str) -> Result<tauri::Url, BridgeError> {
    if value.len() > 8192 {
        return Err(error("Unsupported Google setup URL"));
    }
    let url = tauri::Url::parse(value).map_err(|_| error("Invalid Google setup URL"))?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !matches!(
            url.host_str(),
            Some("console.cloud.google.com" | "accounts.google.com")
        )
    {
        return Err(error("Unsupported Google setup URL"));
    }
    Ok(url)
}

fn is_forbidden_redirect_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "onorca.dev" || lower.ends_with(".onorca.dev")
}

fn validate_google_redirect_uri(value: &str) -> Result<String, BridgeError> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err(error("Invalid Google OAuth redirect URI"));
    }
    let parsed =
        tauri::Url::parse(trimmed).map_err(|_| error("Invalid Google OAuth redirect URI"))?;
    let Some(host) = parsed.host_str() else {
        return Err(error("Invalid Google OAuth redirect URI"));
    };
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || host.is_empty()
        || is_forbidden_redirect_host(host)
        || !parsed.path().ends_with("/api/oauth/google/callback")
    {
        return Err(error("Invalid Google OAuth redirect URI"));
    }
    Ok(parsed.to_string())
}

fn detect_sign_in_refused(url: &tauri::Url) -> bool {
    if url.scheme() != "https" || url.host_str() != Some("accounts.google.com") {
        return false;
    }
    if url.path().to_ascii_lowercase().contains("/signin/rejected") {
        return true;
    }
    url.query()
        .is_some_and(|q| q.to_ascii_lowercase().contains("disallowed_useragent"))
}

fn sanitize_google_setup_url(url: &tauri::Url) -> Option<String> {
    if url.scheme() != "https" || !google_setup_allowed_url(url) {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    let path = url.path();
    if url.host_str() == Some("console.cloud.google.com") {
        if let Some((_, project)) = url
            .query_pairs()
            .find(|(key, val)| key == "project" && valid_google_project_id(val))
        {
            return Some(format!("{origin}{path}?project={project}"));
        }
    }
    Some(format!("{origin}{path}"))
}

fn is_google_client_secret_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("client_secret_") && lower.ends_with(".json")
}

fn is_google_client_secret_download_url(url: &tauri::Url) -> bool {
    let raw = url.as_str();
    raw.starts_with("blob:https://console.cloud.google.com/")
        || raw.starts_with("data:application/json")
        || raw.starts_with("data:text/json")
}

fn validate_google_web_client_json(
    contents: &str,
    expected_redirect_uri: Option<&str>,
    project_filter: Option<&str>,
) -> bool {
    let Ok(parsed) = serde_json::from_str::<Value>(contents) else {
        return false;
    };
    let Some(web) = parsed.get("web").and_then(Value::as_object) else {
        return false;
    };
    let has_client_id = web
        .get("client_id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    let has_client_secret = web
        .get("client_secret")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if !has_client_id || !has_client_secret {
        return false;
    }
    if let Some(expected_project) = project_filter {
        if let Some(json_project) = web
            .get("project_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if json_project != expected_project {
                return false;
            }
        }
    }
    if let Some(expected_uri) = expected_redirect_uri {
        let matches_uri = web
            .get("redirect_uris")
            .and_then(Value::as_array)
            .is_some_and(|uris| {
                uris.iter()
                    .filter_map(Value::as_str)
                    .any(|u| u.trim() == expected_uri)
            });
        if !matches_uri {
            return false;
        }
    }
    true
}

fn read_valid_google_client_json(
    path: &Path,
    expected_redirect_uri: Option<&str>,
    project_filter: Option<&str>,
) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_GOOGLE_CLIENT_JSON_BYTES as u64 {
        return None;
    }
    let file = std::fs::File::open(path).ok()?;
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(MAX_GOOGLE_CLIENT_JSON_BYTES));
    file.take(MAX_GOOGLE_CLIENT_JSON_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > MAX_GOOGLE_CLIENT_JSON_BYTES {
        return None;
    }
    let text = String::from_utf8(bytes).ok()?;
    if !validate_google_web_client_json(&text, expected_redirect_uri, project_filter) {
        return None;
    }
    Some(text)
}

fn scan_downloads_for_google_client_json(
    download_dir: &Path,
    started_at: SystemTime,
    expected_redirect_uri: Option<&str>,
    project_filter: Option<&str>,
    claimed: &HashSet<(PathBuf, u128)>,
) -> Option<(String, (PathBuf, u128))> {
    let cutoff = started_at
        .checked_sub(Duration::from_secs(2))
        .unwrap_or(UNIX_EPOCH);
    let entries = std::fs::read_dir(download_dir).ok()?;
    let mut candidates: Vec<(SystemTime, u128, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_google_client_secret_filename(file_name) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.len() > MAX_GOOGLE_CLIENT_JSON_BYTES as u64 {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if modified < cutoff {
            continue;
        }
        let mtime_nanos = modified
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        if claimed.contains(&(path.clone(), mtime_nanos)) {
            continue;
        }
        candidates.push((modified, mtime_nanos, path));
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, mtime_nanos, path) in candidates {
        if let Some(json_text) =
            read_valid_google_client_json(&path, expected_redirect_uri, project_filter)
        {
            return Some((json_text, (path, mtime_nanos)));
        }
    }
    None
}

fn prune_inactive_google_setup_entries(
    entries: &mut HashMap<String, GoogleSetupWindowEntry>,
    keep_label: Option<&str>,
    max_inactive: usize,
) {
    let total_inactive = entries.values().filter(|entry| !entry.active_window).count();
    if total_inactive <= max_inactive {
        return;
    }
    let excess = total_inactive - max_inactive;
    let mut evictable: Vec<(u64, String)> = entries
        .iter()
        .filter(|(label, entry)| !entry.active_window && keep_label != Some(label.as_str()))
        .map(|(label, entry)| (entry.last_touched_seq, label.clone()))
        .collect();
    evictable.sort_by_key(|(seq, _)| *seq);
    for (_, label) in evictable.into_iter().take(excess) {
        entries.remove(&label);
    }
}

fn close_google_setup_entry_in_map(
    entries: &mut HashMap<String, GoogleSetupWindowEntry>,
    label: &str,
) {
    if let Some(entry) = entries.get_mut(label) {
        entry.active_window = false;
        entry.script_attached_at_build = false;
        entry.pending_download_path = None;
        entry.download_temp_dir = None;
        entry.downloaded_client_file = None;
        entry.last_touched_seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    }
    prune_inactive_google_setup_entries(
        entries,
        Some(label),
        MAX_INACTIVE_GOOGLE_SETUP_ENTRIES,
    );
}

fn build_google_client_draft_script(redirect_uri: &str, run_id: &str) -> String {
    let deadline_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
        .saturating_add(30 * 60 * 1000) as u64;
    let params = json!({
        "redirectUri": redirect_uri,
        "attempt": run_id,
        "deadline": deadline_ms,
    });
    let body = GOOGLE_CLIENT_DRAFT.trim().trim_end_matches(';');
    format!("({body})({params});")
}

fn open_google_setup_window(app: &AppHandle, request: Request) -> Result<Value, BridgeError> {
    let run_id = request
        .setup_run_id
        .as_deref()
        .map(str::trim)
        .filter(|id| valid_setup_run_id(id))
        .ok_or_else(|| error("Invalid Google setup run ID"))?
        .to_owned();
    if request
        .account
        .as_deref()
        .is_some_and(|account| account.len() > 320)
    {
        return Err(error("Invalid Google account"));
    }
    let url = parse_google_setup_entry_url(
        request
            .url
            .as_deref()
            .ok_or_else(|| error("Missing Google setup URL"))?,
    )?;
    let validated_redirect_uri = match request
        .redirect_uri
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(raw) => Some(validate_google_redirect_uri(raw)?),
        None => None,
    };
    let validated_project_id = request
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|id| valid_google_project_id(id))
        .map(str::to_owned);

    let label = google_setup_window_label(&run_id);
    if let Some(existing) = app.get_webview_window(&label) {
        let initial_sanitized = sanitize_google_setup_url(&url);
        let refused = detect_sign_in_refused(&url);
        let eval_redirect_uri = {
            let state = app.state::<BrowserGuests>();
            let mut entries = state
                .2
                .lock()
                .map_err(|_| error("Setup window registry unavailable"))?;
            let entry = entries
                .entry(label.clone())
                .or_insert_with(|| GoogleSetupWindowEntry {
                    active_window: true,
                    started_at: SystemTime::now(),
                    current_url: None,
                    sign_in_refused: false,
                    redirect_uri: None,
                    project_id: None,
                    script_attached_at_build: false,
                    downloaded_client_file: None,
                    pending_download_path: None,
                    download_temp_dir: None,
                    claimed_downloads: HashSet::new(),
                    last_touched_seq: NEXT_ID.fetch_add(1, Ordering::Relaxed),
                });
            entry.active_window = true;
            entry.last_touched_seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            if let Some(clean) = initial_sanitized {
                entry.current_url = Some(clean);
            }
            if refused {
                entry.sign_in_refused = true;
            }
            if let Some(ref uri) = validated_redirect_uri {
                entry.redirect_uri = Some(uri.clone());
            }
            if let Some(ref pid) = validated_project_id {
                entry.project_id = Some(pid.clone());
            }
            if !entry.script_attached_at_build {
                entry.redirect_uri.clone()
            } else {
                None
            }
        };
        existing.navigate(url).map_err(|e| error(e.to_string()))?;
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        if let Some(ref uri) = eval_redirect_uri {
            let _ = existing.eval(build_google_client_draft_script(uri, &run_id));
        }
        return Ok(json!({ "ok": true }));
    }

    let profile_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| error(e.to_string()))?
        .join("google-setup")
        .join("profile");
    std::fs::create_dir_all(&profile_dir).map_err(|e| error(e.to_string()))?;

    let temp_dir = tempfile::Builder::new()
        .prefix("pibot-google-setup-")
        .tempdir()
        .map_err(|e| error(format!("Failed to prepare setup download directory: {e}")))?;
    let temp_dir_path = temp_dir.path().to_path_buf();
    let initial_sanitized = sanitize_google_setup_url(&url);
    let initial_refused = detect_sign_in_refused(&url);

    let (had_existing_entry, effective_redirect_uri) = {
        let state = app.state::<BrowserGuests>();
        let mut entries = state
            .2
            .lock()
            .map_err(|_| error("Setup window registry unavailable"))?;
        if state.1.load(Ordering::Acquire) {
            return Err(error("Browser window is closing"));
        }
        for (existing_label, entry) in entries.iter_mut() {
            if entry.active_window && app.get_webview_window(existing_label.as_str()).is_none() {
                entry.active_window = false;
                entry.script_attached_at_build = false;
                entry.pending_download_path = None;
                entry.download_temp_dir = None;
            }
        }
        let active_count = entries
            .iter()
            .filter(|(existing_label, entry)| {
                existing_label.as_str() != label.as_str()
                    && (entry.active_window
                        || app.get_webview_window(existing_label.as_str()).is_some())
            })
            .count();
        if active_count >= MAX_ACTIVE_GOOGLE_SETUP_WINDOWS {
            return Err(error("Too many Google setup windows open"));
        }
        let existing_entry = entries.get(&label);
        let had_existing = existing_entry.is_some();
        let (existing_claimed, existing_started_at, existing_redirect_uri, existing_project_id) =
            existing_entry.map_or_else(
                || (HashSet::new(), SystemTime::now(), None, None),
                |entry| {
                    (
                        entry.claimed_downloads.clone(),
                        entry.started_at,
                        entry.redirect_uri.clone(),
                        entry.project_id.clone(),
                    )
                },
            );
        let merged_redirect_uri = validated_redirect_uri.clone().or(existing_redirect_uri);
        let merged_project_id = validated_project_id.clone().or(existing_project_id);
        let script_attached_at_build = merged_redirect_uri.is_some();
        entries.insert(
            label.clone(),
            GoogleSetupWindowEntry {
                active_window: true,
                started_at: existing_started_at,
                current_url: initial_sanitized,
                sign_in_refused: initial_refused,
                redirect_uri: merged_redirect_uri.clone(),
                project_id: merged_project_id,
                script_attached_at_build,
                downloaded_client_file: None,
                pending_download_path: None,
                download_temp_dir: Some(temp_dir),
                claimed_downloads: existing_claimed,
                last_touched_seq: NEXT_ID.fetch_add(1, Ordering::Relaxed),
            },
        );
        prune_inactive_google_setup_entries(
            &mut entries,
            Some(label.as_str()),
            MAX_INACTIVE_GOOGLE_SETUP_ENTRIES,
        );
        (had_existing, merged_redirect_uri)
    };

    let label_for_load = label.clone();
    let run_id_for_load = run_id.clone();
    let label_for_download = label.clone();
    let staging_dir = temp_dir_path.clone();

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .title("PiBot — Google Cloud Setup")
        .inner_size(1120.0, 820.0)
        .min_inner_size(760.0, 560.0)
        .center()
        .resizable(true)
        .focused(true)
        .visible(true)
        .devtools(false)
        .data_directory(profile_dir)
        .on_navigation(google_setup_allowed_url)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_page_load(move |win, payload| {
            let page_url = payload.url();
            let sanitized = sanitize_google_setup_url(page_url);
            let refused = detect_sign_in_refused(page_url);
            let finished_console = payload.event() == tauri::webview::PageLoadEvent::Finished
                && page_url.host_str() == Some("console.cloud.google.com");
            let eval_params = {
                let state = win.state::<BrowserGuests>();
                let Ok(mut entries) = state.2.lock() else {
                    return;
                };
                let Some(entry) = entries.get_mut(&label_for_load) else {
                    return;
                };
                if let Some(clean) = sanitized {
                    entry.current_url = Some(clean);
                }
                if refused {
                    entry.sign_in_refused = true;
                }
                if finished_console && !entry.script_attached_at_build {
                    entry.redirect_uri.clone()
                } else {
                    None
                }
            };
            if let Some(uri) = eval_params {
                let _ = win.eval(build_google_client_draft_script(&uri, &run_id_for_load));
            }
        })
        .on_download(move |view, event| match event {
            tauri::webview::DownloadEvent::Requested { url, destination } => {
                let file_name = destination
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("");
                if !is_google_client_secret_filename(file_name)
                    && !is_google_client_secret_download_url(&url)
                {
                    return false;
                }
                let seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
                let staged = staging_dir.join(format!("client_secret_staged_{seq}.json"));
                *destination = staged.clone();
                if let Ok(mut entries) = view.state::<BrowserGuests>().2.lock() {
                    if let Some(entry) = entries.get_mut(&label_for_download) {
                        entry.pending_download_path = Some(staged);
                    }
                }
                true
            }
            tauri::webview::DownloadEvent::Finished { path, success, .. } => {
                let staged_path = {
                    let state = view.state::<BrowserGuests>();
                    let Ok(mut entries) = state.2.lock() else {
                        return true;
                    };
                    entries
                        .get_mut(&label_for_download)
                        .and_then(|entry| entry.pending_download_path.take())
                };
                let resolved_path = staged_path.or_else(|| {
                    path.and_then(|p| if p.starts_with(&staging_dir) { Some(p) } else { None })
                });
                if let Some(file_path) = resolved_path {
                    let captured = if success {
                        read_valid_google_client_json(&file_path, None, None)
                    } else {
                        None
                    };
                    let _ = std::fs::remove_file(&file_path);
                    if let Some(json_text) = captured {
                        if let Ok(mut entries) = view.state::<BrowserGuests>().2.lock() {
                            if let Some(entry) = entries.get_mut(&label_for_download) {
                                entry.downloaded_client_file = Some(json_text);
                            }
                        }
                    }
                }
                true
            }
            _ => true,
        });

    if let Some(ref redirect_uri) = effective_redirect_uri {
        builder = builder.initialization_script(build_google_client_draft_script(
            redirect_uri,
            &run_id,
        ));
    }

    let created = builder.build();
    let window = match created {
        Ok(window) => window,
        Err(e) => {
            if let Ok(mut entries) = app.state::<BrowserGuests>().2.lock() {
                if had_existing_entry {
                    close_google_setup_entry_in_map(&mut entries, &label);
                } else {
                    entries.remove(&label);
                }
            }
            return Err(error(e.to_string()));
        }
    };

    if app.state::<BrowserGuests>().1.load(Ordering::Acquire) {
        let _ = window.close();
        if let Ok(mut entries) = app.state::<BrowserGuests>().2.lock() {
            entries.remove(&label);
        }
        return Err(error("Browser window is closing"));
    }

    let app_for_close = app.clone();
    let label_for_close = label.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            if let Ok(mut entries) = app_for_close.state::<BrowserGuests>().2.lock() {
                if let Some(entry) = entries.get_mut(&label_for_close) {
                    entry.active_window = false;
                    entry.script_attached_at_build = false;
                    entry.pending_download_path = None;
                    entry.download_temp_dir = None;
                    entry.last_touched_seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
                }
                prune_inactive_google_setup_entries(
                    &mut entries,
                    Some(label_for_close.as_str()),
                    MAX_INACTIVE_GOOGLE_SETUP_ENTRIES,
                );
            }
        }
    });

    Ok(json!({ "ok": true }))
}

fn poll_google_setup_window(app: &AppHandle, request: Request) -> Result<Value, BridgeError> {
    let run_id = request
        .setup_run_id
        .as_deref()
        .map(str::trim)
        .filter(|id| valid_setup_run_id(id))
        .ok_or_else(|| error("Invalid Google setup run ID"))?;
    let label = google_setup_window_label(run_id);
    let validated_redirect_uri = match request
        .redirect_uri
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(raw) => Some(validate_google_redirect_uri(raw)?),
        None => None,
    };
    let request_project_id = request
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|id| valid_google_project_id(id))
        .map(str::to_owned);

    let live_window = app.get_webview_window(&label);
    let open = live_window.is_some();
    let live_url_opt = live_window.as_ref().and_then(|win| win.url().ok());
    let (live_sanitized, live_refused, live_on_console) = match live_url_opt.as_ref() {
        Some(live_url) => (
            sanitize_google_setup_url(live_url),
            detect_sign_in_refused(live_url),
            live_url.host_str() == Some("console.cloud.google.com"),
        ),
        None => (None, false, false),
    };

    let watch_downloads = request.watch_downloads.unwrap_or(open);
    let (current_url, sign_in_refused, mut downloaded_client_file, scan_ctx, eval_late_redirect) = {
        let state = app.state::<BrowserGuests>();
        let mut entries = state
            .2
            .lock()
            .map_err(|_| error("Setup window registry unavailable"))?;
        if !entries.contains_key(&label) && watch_downloads {
            entries.insert(
                label.clone(),
                GoogleSetupWindowEntry {
                    active_window: open,
                    started_at: SystemTime::now(),
                    current_url: None,
                    sign_in_refused: false,
                    redirect_uri: validated_redirect_uri.clone(),
                    project_id: request_project_id.clone(),
                    script_attached_at_build: false,
                    downloaded_client_file: None,
                    pending_download_path: None,
                    download_temp_dir: None,
                    claimed_downloads: HashSet::new(),
                    last_touched_seq: NEXT_ID.fetch_add(1, Ordering::Relaxed),
                },
            );
            prune_inactive_google_setup_entries(
                &mut entries,
                Some(label.as_str()),
                MAX_INACTIVE_GOOGLE_SETUP_ENTRIES,
            );
        }
        if let Some(entry) = entries.get_mut(&label) {
            entry.active_window = open;
            entry.last_touched_seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            if let Some(clean) = live_sanitized {
                entry.current_url = Some(clean);
            }
            if live_refused {
                entry.sign_in_refused = true;
            }
            let mut redirect_uri_changed = false;
            if let Some(ref uri) = validated_redirect_uri {
                if entry.redirect_uri.as_deref() != Some(uri.as_str()) {
                    entry.redirect_uri = Some(uri.clone());
                    redirect_uri_changed = true;
                }
            }
            if let Some(ref pid) = request_project_id {
                entry.project_id = Some(pid.clone());
            }
            let late_eval =
                if redirect_uri_changed && live_on_console && !entry.script_attached_at_build {
                    entry.redirect_uri.clone()
                } else {
                    None
                };
            let downloaded = entry.downloaded_client_file.take();
            let scan = if downloaded.is_none() && watch_downloads {
                Some((
                    entry.started_at,
                    entry.redirect_uri.clone(),
                    request_project_id.clone().or_else(|| entry.project_id.clone()),
                    entry.claimed_downloads.clone(),
                ))
            } else {
                None
            };
            (
                entry.current_url.clone(),
                entry.sign_in_refused,
                downloaded,
                scan,
                late_eval,
            )
        } else {
            (live_sanitized, live_refused, None, None, None)
        }
    };

    if let (Some(win), Some(uri)) = (live_window.as_ref(), eval_late_redirect.as_deref()) {
        let _ = win.eval(build_google_client_draft_script(uri, run_id));
    }

    if downloaded_client_file.is_none() {
        if let Some((started_at, expected_redirect_uri, project_filter, claimed_snapshot)) =
            scan_ctx
        {
            if let Ok(download_dir) = app.path().download_dir() {
                if let Some((json_text, claimed_key)) = scan_downloads_for_google_client_json(
                    &download_dir,
                    started_at,
                    expected_redirect_uri.as_deref(),
                    project_filter.as_deref(),
                    &claimed_snapshot,
                ) {
                    if let Ok(mut entries) = app.state::<BrowserGuests>().2.lock() {
                        if let Some(entry) = entries.get_mut(&label) {
                            entry.claimed_downloads.insert(claimed_key);
                        }
                    }
                    downloaded_client_file = Some(json_text);
                }
            }
        }
    }

    Ok(json!({
        "open": open,
        "currentUrl": current_url,
        "signInRefused": sign_in_refused,
        "downloadedClientFile": downloaded_client_file,
    }))
}

fn close_google_setup_window(app: &AppHandle, request: Request) -> Result<Value, BridgeError> {
    let run_id = request
        .setup_run_id
        .as_deref()
        .map(str::trim)
        .filter(|id| valid_setup_run_id(id))
        .ok_or_else(|| error("Invalid Google setup run ID"))?;
    let label = google_setup_window_label(run_id);
    if let Ok(mut entries) = app.state::<BrowserGuests>().2.lock() {
        close_google_setup_entry_in_map(&mut entries, &label);
    }
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.close();
    }
    Ok(json!({ "ok": true }))
}
#[cfg(test)]
#[test]
fn resolved_bounds_parks_offscreen_and_clamps_minimum_size() {
    let bounds = Bounds {
        x: 120.4,
        y: 84.6,
        width: 800.4,
        height: 600.6,
    };
    assert_eq!(bounds.resolved_rect(true), (120, 85, 800, 601));
    assert_eq!(
        bounds.resolved_rect(false),
        (Bounds::PARKED as i32, Bounds::PARKED as i32, 800, 601)
    );
    let tiny = Bounds {
        x: 0.0,
        y: 0.0,
        width: 0.2,
        height: 0.0,
    };
    assert_eq!(tiny.resolved_rect(true), (0, 0, 1, 1));
    assert_eq!(
        tiny.resolved_rect(false),
        (Bounds::PARKED as i32, Bounds::PARKED as i32, 1, 1)
    );
}

#[cfg(test)]
mod google_setup_tests {
    use super::*;

    #[test]
    fn google_setup_url_allowlist_and_entry_validation() {
        let console = tauri::Url::parse("https://console.cloud.google.com/auth/clients/create").unwrap();
        let accounts = tauri::Url::parse("https://accounts.google.com/ServiceLogin").unwrap();
        let myaccount = tauri::Url::parse("https://myaccount.google.com/").unwrap();
        let blank = tauri::Url::parse("about:blank").unwrap();

        assert!(google_setup_allowed_url(&console));
        assert!(google_setup_allowed_url(&accounts));
        assert!(google_setup_allowed_url(&myaccount));
        assert!(google_setup_allowed_url(&blank));

        assert!(parse_google_setup_entry_url(console.as_str()).is_ok());
        assert!(parse_google_setup_entry_url(accounts.as_str()).is_ok());
        assert!(parse_google_setup_entry_url(myaccount.as_str()).is_err());
        assert!(parse_google_setup_entry_url("about:blank").is_err());

        for blocked in [
            "http://console.cloud.google.com/auth/clients",
            "https://evil.example.com/auth/clients",
            "https://console.cloud.google.com.evil.com/auth/clients",
            "https://user:pass@console.cloud.google.com/auth/clients",
            "https://console.cloud.google.com:8443/auth/clients",
            "javascript:alert(1)",
            "file:///etc/passwd",
        ] {
            let parsed = tauri::Url::parse(blocked).unwrap();
            assert!(!google_setup_allowed_url(&parsed), "should block {blocked}");
            assert!(
                parse_google_setup_entry_url(blocked).is_err(),
                "entry should block {blocked}"
            );
        }
    }

    #[test]
    fn google_setup_sign_in_refused_detection() {
        let rejected =
            tauri::Url::parse("https://accounts.google.com/v3/signin/rejected?dsh=abc").unwrap();
        let disallowed = tauri::Url::parse(
            "https://accounts.google.com/o/oauth2/auth?error=disallowed_useragent&state=xyz",
        )
        .unwrap();
        let normal = tauri::Url::parse("https://accounts.google.com/ServiceLogin").unwrap();
        let wrong_host =
            tauri::Url::parse("https://console.cloud.google.com/signin/rejected").unwrap();

        assert!(detect_sign_in_refused(&rejected));
        assert!(detect_sign_in_refused(&disallowed));
        assert!(!detect_sign_in_refused(&normal));
        assert!(!detect_sign_in_refused(&wrong_host));
    }

    #[test]
    fn google_setup_sanitized_url_strips_sensitive_params_and_preserves_valid_project() {
        let with_project = tauri::Url::parse(
            "https://console.cloud.google.com/auth/clients/create?project=my-pibot-123&code=secret&state=st&token=tok#hash",
        )
        .unwrap();
        assert_eq!(
            sanitize_google_setup_url(&with_project).as_deref(),
            Some("https://console.cloud.google.com/auth/clients/create?project=my-pibot-123")
        );

        let invalid_project = tauri::Url::parse(
            "https://console.cloud.google.com/auth/clients/create?project=BAD_PROJECT!&code=secret",
        )
        .unwrap();
        assert_eq!(
            sanitize_google_setup_url(&invalid_project).as_deref(),
            Some("https://console.cloud.google.com/auth/clients/create")
        );

        let accounts_with_secrets = tauri::Url::parse(
            "https://accounts.google.com/v3/signin/rejected?code=abc&state=def&continue=https://example.com",
        )
        .unwrap();
        assert_eq!(
            sanitize_google_setup_url(&accounts_with_secrets).as_deref(),
            Some("https://accounts.google.com/v3/signin/rejected")
        );

        let blank = tauri::Url::parse("about:blank").unwrap();
        assert_eq!(sanitize_google_setup_url(&blank), None);
    }

    #[test]
    fn google_setup_redirect_uri_validation() {
        assert_eq!(
            validate_google_redirect_uri("https://center.example.com/api/oauth/google/callback")
                .unwrap(),
            "https://center.example.com/api/oauth/google/callback"
        );
        assert_eq!(
            validate_google_redirect_uri(
                "https://center.example.com:8443/sub/api/oauth/google/callback"
            )
            .unwrap(),
            "https://center.example.com:8443/sub/api/oauth/google/callback"
        );

        for invalid in [
            "",
            "http://center.example.com/api/oauth/google/callback",
            "https://onorca.dev/api/oauth/google/callback",
            "https://app.onorca.dev/api/oauth/google/callback",
            "https://center.example.com/other/callback",
            "https://center.example.com/api/oauth/google/callback?state=1",
            "https://center.example.com/api/oauth/google/callback#frag",
            "https://user@center.example.com/api/oauth/google/callback",
        ] {
            assert!(
                validate_google_redirect_uri(invalid).is_err(),
                "redirect URI should be rejected: {invalid}"
            );
        }
    }

    #[test]
    fn google_setup_downloads_watcher_claims_valid_web_client_json_once() {
        let dir = tempfile::tempdir().unwrap();
        let started_at = SystemTime::now();
        let redirect = "https://center.example.com/api/oauth/google/callback";

        // Unrelated file name should be ignored.
        std::fs::write(
            dir.path().join("other.json"),
            r#"{"web":{"client_id":"id1","client_secret":"sec1","project_id":"my-proj-1","redirect_uris":["https://center.example.com/api/oauth/google/callback"]}}"#,
        )
        .unwrap();

        // Wrong project should be ignored when project filter is given.
        std::fs::write(
            dir.path().join("client_secret_wrong.json"),
            r#"{"web":{"client_id":"id2","client_secret":"sec2","project_id":"other-proj-9","redirect_uris":["https://center.example.com/api/oauth/google/callback"]}}"#,
        )
        .unwrap();

        // Installed (non-web) client should be ignored.
        std::fs::write(
            dir.path().join("client_secret_desktop.json"),
            r#"{"installed":{"client_id":"id3","client_secret":"sec3","project_id":"my-proj-1"}}"#,
        )
        .unwrap();

        // Wrong or missing redirect_uris should be ignored when expected_redirect_uri is set.
        std::fs::write(
            dir.path().join("client_secret_wrong_uri.json"),
            r#"{"web":{"client_id":"id4","client_secret":"sec4","project_id":"my-proj-1","redirect_uris":["https://other.example.com/api/oauth/google/callback"]}}"#,
        )
        .unwrap();
        std::fs::write(
            dir.path().join("client_secret_missing_uri.json"),
            r#"{"web":{"client_id":"id5","client_secret":"sec5","project_id":"my-proj-1"}}"#,
        )
        .unwrap();

        let valid_path = dir
            .path()
            .join("client_secret_12345.apps.googleusercontent.com.json");
        let valid_json = r#"{"web":{"client_id":"12345.apps.googleusercontent.com","client_secret":"GOCSPX-test","project_id":"my-proj-1","redirect_uris":["https://center.example.com/api/oauth/google/callback"]}}"#;
        std::fs::write(&valid_path, valid_json).unwrap();

        let mut claimed = HashSet::new();
        let first = scan_downloads_for_google_client_json(
            dir.path(),
            started_at,
            Some(redirect),
            Some("my-proj-1"),
            &claimed,
        );
        let (content, key) = first.expect("should find matching web client json");
        assert_eq!(content, valid_json);
        assert!(valid_path.exists(), "should not delete user Downloads file");
        claimed.insert(key);

        let second = scan_downloads_for_google_client_json(
            dir.path(),
            started_at,
            Some(redirect),
            Some("my-proj-1"),
            &claimed,
        );
        assert!(second.is_none(), "claimed file should not be returned twice");
    }

    #[test]
    fn google_setup_close_preserves_watch_state_and_caps_inactive_entries() {
        let mut entries = HashMap::new();
        let started_at = SystemTime::now()
            .checked_sub(Duration::from_secs(30))
            .unwrap_or(UNIX_EPOCH);
        let mut claimed = HashSet::new();
        claimed.insert((PathBuf::from("/tmp/client_secret_old.json"), 12345u128));
        let staged_dir = tempfile::tempdir().unwrap();
        let label = google_setup_window_label("run-main");
        entries.insert(
            label.clone(),
            GoogleSetupWindowEntry {
                active_window: true,
                started_at,
                current_url: Some("https://accounts.google.com/v3/signin/rejected".to_owned()),
                sign_in_refused: true,
                redirect_uri: Some(
                    "https://center.example.com/api/oauth/google/callback".to_owned(),
                ),
                project_id: Some("my-proj-1".to_owned()),
                script_attached_at_build: true,
                downloaded_client_file: Some(r#"{"web":{}}"#.to_owned()),
                pending_download_path: Some(staged_dir.path().join("staged.json")),
                download_temp_dir: Some(staged_dir),
                claimed_downloads: claimed.clone(),
                last_touched_seq: 100,
            },
        );

        close_google_setup_entry_in_map(&mut entries, &label);
        let entry = entries
            .get(&label)
            .expect("closed entry should remain for Downloads fallback polling");
        assert!(!entry.active_window);
        assert!(!entry.script_attached_at_build);
        assert!(entry.pending_download_path.is_none());
        assert!(entry.download_temp_dir.is_none());
        assert!(entry.downloaded_client_file.is_none());
        assert_eq!(entry.started_at, started_at);
        assert_eq!(
            entry.redirect_uri.as_deref(),
            Some("https://center.example.com/api/oauth/google/callback")
        );
        assert_eq!(entry.project_id.as_deref(), Some("my-proj-1"));
        assert!(entry.sign_in_refused);
        assert_eq!(entry.claimed_downloads, claimed);

        // Active entries are never evicted, while inactive entries stay capped at MAX_INACTIVE_GOOGLE_SETUP_ENTRIES.
        entries.insert(
            google_setup_window_label("run-active"),
            GoogleSetupWindowEntry {
                active_window: true,
                started_at,
                current_url: None,
                sign_in_refused: false,
                redirect_uri: None,
                project_id: None,
                script_attached_at_build: false,
                downloaded_client_file: None,
                pending_download_path: None,
                download_temp_dir: None,
                claimed_downloads: HashSet::new(),
                last_touched_seq: 1,
            },
        );
        for i in 1..=10u64 {
            entries.insert(
                google_setup_window_label(&format!("run-old-{i}")),
                GoogleSetupWindowEntry {
                    active_window: false,
                    started_at,
                    current_url: None,
                    sign_in_refused: false,
                    redirect_uri: None,
                    project_id: None,
                    script_attached_at_build: false,
                    downloaded_client_file: None,
                    pending_download_path: None,
                    download_temp_dir: None,
                    claimed_downloads: HashSet::new(),
                    last_touched_seq: 10 + i,
                },
            );
        }
        close_google_setup_entry_in_map(&mut entries, &label);
        let inactive_count = entries.values().filter(|e| !e.active_window).count();
        assert_eq!(inactive_count, MAX_INACTIVE_GOOGLE_SETUP_ENTRIES);
        assert!(entries.contains_key(&google_setup_window_label("run-active")));
        assert!(entries.contains_key(&label));
        assert!(!entries.contains_key(&google_setup_window_label("run-old-1")));
        assert!(!entries.contains_key(&google_setup_window_label("run-old-2")));
        assert!(!entries.contains_key(&google_setup_window_label("run-old-3")));
        assert!(entries.contains_key(&google_setup_window_label("run-old-10")));
    }
}

#[cfg(windows)]
fn proxy_browser_args(proxy: &tauri::Url) -> String {
    let origin = proxy.origin().ascii_serialization();
    format!(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
         --proxy-server={origin} --proxy-bypass-list=<-loopback>"
    )
}

pub fn permits(app: &AppHandle, label: &str, url: &tauri::Url) -> bool {
    let state = app.state::<BrowserGuests>();
    if allowed_url(url)
        && state
            .0
            .lock()
            .map(|entries| entries.contains_key(label))
            .unwrap_or(false)
    {
        return true;
    }
    google_setup_allowed_url(url)
        && state
            .2
            .lock()
            .map(|entries| entries.get(label).is_some_and(|entry| entry.active_window))
            .unwrap_or(false)
}
pub(crate) fn point_hits_visible_guest(app: &AppHandle, logical_x: f64, logical_y: f64) -> bool {
    if !logical_x.is_finite() || !logical_y.is_finite() {
        return false;
    }
    let Some(guests) = app.try_state::<BrowserGuests>() else {
        return false;
    };
    let Ok(entries) = guests.0.lock() else {
        return false;
    };
    let now = Instant::now();
    entries.values().any(|guest| {
        guest.visible_until.is_some_and(|until| until > now)
            && guest.bounds.width > 0.0
            && guest.bounds.height > 0.0
            && logical_x >= guest.bounds.x
            && logical_x <= guest.bounds.x + guest.bounds.width
            && logical_y >= guest.bounds.y
            && logical_y <= guest.bounds.y + guest.bounds.height
    })
}

pub fn hide_all(app: &AppHandle) {
    if let Ok(mut entries) = app.state::<BrowserGuests>().0.lock() {
        for (id, guest) in entries.iter_mut() {
            if guest.visible_until.take().is_some() {
                if let Some(view) = app.get_webview(id) {
                    let _ = guest.bounds.apply(&view, false);
                }
            }
        }
    }
}
pub fn begin_window_close(app: &AppHandle) -> Option<Vec<String>> {
    let guests = app.state::<BrowserGuests>();
    if guests.1.swap(true, Ordering::AcqRel) {
        return None;
    }
    let mut ids: Vec<String> = guests
        .0
        .lock()
        .map(|mut entries| entries.drain().map(|(id, _)| id).collect())
        .unwrap_or_default();
    if let Ok(mut setup_entries) = guests.2.lock() {
        ids.extend(setup_entries.drain().map(|(id, _)| id));
    }
    Some(ids)
}

pub fn close_drained_guests(app: &AppHandle, ids: Vec<String>) {
    for id in ids {
        if let Some(window) = app.get_webview_window(&id) {
            let _ = window.close();
        } else if let Some(view) = app.get_webview(&id) {
            let _ = view.close();
        }
    }
}

pub fn start_watchdog(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(500));
        if let Ok(mut entries) = app.state::<BrowserGuests>().0.lock() {
            for (id, guest) in entries.iter_mut() {
                if guest
                    .visible_until
                    .is_some_and(|until| until <= Instant::now())
                {
                    guest.visible_until = None;
                    if let Some(view) = app.get_webview(id) {
                        let _ = guest.bounds.apply(&view, false);
                    }
                    if app
                        .get_window("main")
                        .is_some_and(|window| window.is_focused().unwrap_or(false))
                    {
                        if let Some(main) = app.get_webview("main") {
                            let _ = main.set_focus();
                        }
                    }
                }
            }
        }
    });
}
fn status(app: &AppHandle, id: &str) -> Result<Value, BridgeError> {
    let view = app.get_webview(id).ok_or_else(|| error("Guest closed"))?;
    let url = view.url().map_err(|e| error(e.to_string()))?;
    let entries = app.state::<BrowserGuests>();
    let entries = entries
        .0
        .lock()
        .map_err(|_| error("Guest registry unavailable"))?;
    let guest = entries.get(id).ok_or_else(|| error("Guest closed"))?;
    Ok(
        json!({"guestId":id,"url":url.as_str(),"loading":guest.loading,
    "title":guest.title,"visible":guest.visible_until.is_some_and(|until|until>Instant::now()),
    "native":true,"width":guest.bounds.width,"height":guest.bounds.height,"documentGeneration":guest.document_generation}),
    )
}

#[tauri::command]
pub async fn desktop_browser_guest(
    app: AppHandle,
    webview: Webview,
    request: Request,
) -> Result<Value, BridgeError> {
    crate::ensure_main_webview(&webview)?;
    if app.state::<BrowserGuests>().1.load(Ordering::Acquire) {
        return Err(error("Browser window is closing"));
    }
    if !valid_id(&request.holder) {
        return Err(error("Invalid holder"));
    }
    match request.operation.as_str() {
        "openGoogleSetupWindow" => return open_google_setup_window(&app, request),
        "pollGoogleSetupWindow" => return poll_google_setup_window(&app, request),
        "closeGoogleSetupWindow" => return close_google_setup_window(&app, request),
        _ => {}
    }
    if request.operation == "create" {
        let host = request
            .host_id
            .as_deref()
            .filter(|id| valid_id(id))
            .ok_or_else(|| error("Invalid host ID"))?;
        let bot = request
            .bot_id
            .as_deref()
            .filter(|id| valid_id(id))
            .ok_or_else(|| error("Invalid bot ID"))?;
        let url = parse_url(request.url.as_deref().unwrap_or("about:blank"))?;
        let proxy = request
            .proxy_url
            .as_deref()
            .map(|value| {
                let url = tauri::Url::parse(value).map_err(|_| error("Invalid proxy"))?;
                if url.scheme() != "http"
                    || url.host_str() != Some("127.0.0.1")
                    || url.port().is_none()
                    || url.port() == Some(0)
                    || !url.username().is_empty()
                    || url.password().is_some()
                    || url.path() != "/"
                    || url.query().is_some()
                    || url.fragment().is_some()
                {
                    return Err(error("Proxy must be a loopback HTTP endpoint"));
                }
                Ok(url)
            })
            .transpose()?;
        // Direct and relayed pages keep distinct cookies. All live pages in a
        // renderer share the same proxy endpoint and profile.
        let profile = format!(
            "{:x}",
            Sha256::digest(format!(
                "{host}\0{bot}\0{}",
                if proxy.is_some() { "relay" } else { "direct" }
            ))
        );
        let directory = app
            .path()
            .app_local_data_dir()
            .map_err(|e| error(e.to_string()))?
            .join("browser-guests")
            .join(&profile);
        std::fs::create_dir_all(&directory).map_err(|e| error(e.to_string()))?;
        let id = format!("browser-guest-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));
        {
            let state = app.state::<BrowserGuests>();
            let mut entries = state
                .0
                .lock()
                .map_err(|_| error("Guest registry unavailable"))?;
            if state.1.load(Ordering::Acquire) {
                return Err(error("Browser window is closing"));
            }
            if entries.len() >= 16 {
                return Err(error("Too many browser guests"));
            }
            entries.insert(
                id.clone(),
                Guest {
                    holder: request.holder,
                    title: String::new(),
                    visible_until: None,
                    bounds: Bounds::INITIAL,
                    document_generation: 0,
                    loading: true,
                    mutations: Arc::new(tokio::sync::Mutex::new(())),
                    capture: Arc::new(tokio::sync::Mutex::new(())),
                },
            );
        }
        let mut builder = WebviewBuilder::new(&id, WebviewUrl::External(parse_url("about:blank")?))
            .data_directory(directory)
            .focused(false)
            .on_navigation(allowed_url)
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .on_download(|_, _| false)
            .on_page_load(|view, payload| {
                if let Ok(mut entries) = view.state::<BrowserGuests>().0.lock() {
                    if let Some(guest) = entries.get_mut(view.label()) {
                        guest.loading = payload.event() == tauri::webview::PageLoadEvent::Started;
                        if guest.loading {
                            guest.document_generation += 1;
                        }
                    }
                }
            })
            .on_document_title_changed(|view, title| {
                if let Ok(mut entries) = view.state::<BrowserGuests>().0.lock() {
                    if let Some(guest) = entries.get_mut(view.label()) {
                        guest.title = title.chars().take(1024).collect();
                    }
                }
            });
        if let Some(proxy) = proxy {
            builder = builder.proxy_url(proxy.clone());
            // Explicit args replace Wry defaults, including its proxy-server arg.
            // Preserve Wry hardening and route loopback destinations through Center too.
            #[cfg(windows)]
            {
                builder = builder.additional_browser_args(&proxy_browser_args(&proxy));
            }
        }
        let window = app
            .get_window("main")
            .ok_or_else(|| error("Main window unavailable"))?;
        // Keep unpresented guests clipped outside the client area. A hidden
        // controller cannot paint frames for the other clients.
        let created = window.add_child(
            builder,
            tauri::LogicalPosition::new(Bounds::PARKED, Bounds::PARKED),
            tauri::LogicalSize::new(Bounds::INITIAL.width, Bounds::INITIAL.height),
        );
        let view = match created {
            Ok(view) => view,
            Err(e) => {
                if let Ok(mut entries) = app.state::<BrowserGuests>().0.lock() {
                    entries.remove(&id);
                }
                return Err(error(e.to_string()));
            }
        };
        if app.state::<BrowserGuests>().1.load(Ordering::Acquire) {
            let _ = view.close();
            return Err(error("Browser window is closing"));
        }
        #[cfg(target_os = "linux")]
        if let Err(failure) = attach_linux_guest(&view, Bounds::INITIAL).await {
            let _ = view.close();
            if let Ok(mut entries) = app.state::<BrowserGuests>().0.lock() {
                entries.remove(&id);
            }
            return Err(failure);
        }
        if let Err(failure) = view.navigate(url) {
            let _ = view.close();
            if let Ok(mut entries) = app.state::<BrowserGuests>().0.lock() {
                entries.remove(&id);
            }
            return Err(error(failure.to_string()));
        }
        return status(&app, &id);
    }
    let id = request
        .guest_id
        .as_deref()
        .ok_or_else(|| error("Missing guest ID"))?;
    let (mutations, capture) = {
        let state = app.state::<BrowserGuests>();
        let entries = state
            .0
            .lock()
            .map_err(|_| error("Guest registry unavailable"))?;
        if entries
            .get(id)
            .is_none_or(|guest| guest.holder != request.holder)
        {
            return Err(error("Guest holder mismatch"));
        }
        if request.document_generation.is_some_and(|generation| {
            entries
                .get(id)
                .is_some_and(|guest| guest.document_generation != generation)
        }) {
            return Err(error("Stale document"));
        }
        let guest = entries.get(id).ok_or_else(|| error("Guest closed"))?;
        (guest.mutations.clone(), guest.capture.clone())
    };
    // Frames and reads never hold the input/navigation queue.
    let _mutation_guard = if matches!(
        request.operation.as_str(),
        "input" | "actInput" | "act" | "navigate" | "back" | "forward" | "reload" | "close"
    ) {
        Some(mutations.lock().await)
    } else {
        None
    };
    if app.state::<BrowserGuests>().1.load(Ordering::Acquire) {
        return Err(error("Browser window is closing"));
    }
    if let Some(expected) = request.document_generation {
        let state = app.state::<BrowserGuests>();
        let entries = state
            .0
            .lock()
            .map_err(|_| error("Guest registry unavailable"))?;
        if entries
            .get(id)
            .is_none_or(|guest| guest.document_generation != expected)
        {
            return Err(error("Stale document"));
        }
    }
    let view = app.get_webview(id).ok_or_else(|| error("Guest closed"))?;
    match request.operation.as_str() {
        "status" => {
            let mut result = status(&app, id)?;
            if result["loading"] != true {
                result["domHints"] = evaluate(&view, HINTS).await?;
            }
            return Ok(result);
        }
        "layout" => {
            let b = request.bounds.ok_or_else(|| error("Missing bounds"))?;
            if ![b.x, b.y, b.width, b.height].iter().all(|v| v.is_finite())
                || b.x < 0.0
                || b.y < 0.0
                || !(1.0..=4096.0).contains(&b.width)
                || !(1.0..=4096.0).contains(&b.height)
                || b.width * b.height > 8_000_000.0
            {
                return Err(error("Invalid bounds"));
            }
            let state = app.state::<BrowserGuests>();
            let mut entries = state
                .0
                .lock()
                .map_err(|_| error("Guest registry unavailable"))?;
            let guest = entries.get_mut(id).ok_or_else(|| error("Guest closed"))?;
            let visible = guest
                .visible_until
                .is_some_and(|until| until > Instant::now());
            b.apply(&view, visible).map_err(|e| error(e.to_string()))?;
            guest.bounds = b;
        }
        "show" | "heartbeat" | "hide" => {
            let state = app.state::<BrowserGuests>();
            let mut entries = state
                .0
                .lock()
                .map_err(|_| error("Guest registry unavailable"))?;
            if request.operation == "show" {
                for (other_id, other) in entries.iter_mut() {
                    if other_id != id && other.visible_until.take().is_some() {
                        if let Some(other_view) = app.get_webview(other_id) {
                            let _ = other.bounds.apply(&other_view, false);
                        }
                    }
                }
            }
            let guest = entries.get_mut(id).ok_or_else(|| error("Guest closed"))?;
            if request.operation == "hide" {
                let visible = guest.visible_until.take().is_some();
                guest
                    .bounds
                    .apply(&view, false)
                    .map_err(|e| error(e.to_string()))?;
                drop(entries);
                if visible && view.window().is_focused().unwrap_or(false) {
                    let _ = webview.set_focus();
                }
            } else if request.operation == "show" || guest.visible_until.is_some() {
                let ttl = Duration::from_millis(
                    request
                        .ttl_ms
                        .unwrap_or(LEASE.as_millis() as u64)
                        .clamp(1, 4_000),
                );
                if request.operation == "show" {
                    guest
                        .bounds
                        .apply(&view, true)
                        .map_err(|e| error(e.to_string()))?;
                }
                guest.visible_until = Some(Instant::now() + ttl);
            }
        }
        "navigate" => view
            .navigate(parse_url(
                request.url.as_deref().ok_or_else(|| error("Missing URL"))?,
            )?)
            .map_err(|e| error(e.to_string()))?,
        "back" => {
            evaluate(&view, "history.back(); true").await?;
        }
        "forward" => {
            evaluate(&view, "history.forward(); true").await?;
        }
        "reload" => {
            evaluate(&view, "location.reload(); true").await?;
        }
        "snapshot" => {
            return evaluate(&view, &guarded(SNAPSHOT, request.expected_url.as_deref())).await
        }
        "act" => {
            let text = request.text.unwrap_or_default();
            if text.len() > 65536 {
                return Err(error("Text too long"));
            }
            let action = request.action.as_deref().unwrap_or("");
            if !matches!(
                action,
                "click" | "dblclick" | "hover" | "fill" | "focus" | "select"
            ) {
                return Err(error("Unsupported action"));
            }
            let params = json!({"action":action,"ref":request.element_ref,"text":text});
            let script = format!("({ACTION})({params})");
            return evaluate(&view, &guarded(&script, request.expected_url.as_deref())).await;
        }
        "input" | "actInput" => {
            let event = request.event.ok_or_else(|| error("Missing input event"))?;
            let guard = if request.operation == "actInput" {
                if !matches!(event["kind"].as_str(), Some("text" | "key" | "wheel")) {
                    return Err(error("Unsupported browser action input"));
                }
                FOCUSED_FIELD
            } else {
                "true"
            };
            evaluate(&view, &guarded(guard, request.expected_url.as_deref())).await?;
            if app.state::<BrowserGuests>().1.load(Ordering::Acquire) {
                return Err(error("Browser window is closing"));
            }
            return input(&view, event).await;
        }
        "waitCheck" => {
            let condition = request
                .wait
                .ok_or_else(|| error("Missing browser wait condition"))?;
            if [&condition.selector, &condition.text, &condition.url]
                .into_iter()
                .any(|value| value.as_ref().is_some_and(|text| text.len() > 512))
                || !matches!(
                    condition.state.as_deref(),
                    None | Some("visible" | "hidden")
                )
                || !matches!(
                    condition.load.as_deref(),
                    None | Some("load" | "domcontentloaded")
                )
            {
                return Err(error("Invalid browser wait condition"));
            }
            let params = serde_json::to_string(&condition).map_err(|e| error(e.to_string()))?;
            let script = format!("({WAIT_CHECK})({params})");
            return evaluate(&view, &guarded(&script, None)).await;
        }
        "frame" => {
            let _capture_guard = capture
                .try_lock()
                .map_err(|_| error("Frame capture busy; retry later"))?;
            let before = status(&app, id)?;
            evaluate(&view, &guarded("true", request.expected_url.as_deref())).await?;
            let mut result = frame(&view).await?;
            let state = status(&app, id)?;
            evaluate(&view, &guarded("true", request.expected_url.as_deref())).await?;
            if app.state::<BrowserGuests>().1.load(Ordering::Acquire) {
                return Err(error("Browser window is closing"));
            }
            if before["documentGeneration"] != state["documentGeneration"]
                || before["url"] != state["url"]
            {
                return Err(error("Document changed during capture"));
            }
            if result["data"]
                .as_str()
                .is_none_or(|data| data.len() > 720 * 1024)
            {
                return Err(error("Frame exceeds transport limit; reduce viewport"));
            }
            result["width"] = state["width"].clone();
            result["height"] = state["height"].clone();
            return Ok(result);
        }
        "close" => {
            view.close().map_err(|e| error(e.to_string()))?;
            app.state::<BrowserGuests>()
                .0
                .lock()
                .map_err(|_| error("Guest registry unavailable"))?
                .remove(id);
            return Ok(json!({"ok":true}));
        }
        _ => return Err(error("Unsupported guest operation")),
    }
    status(&app, id)
}

async fn evaluate(view: &Webview, script: &str) -> Result<Value, BridgeError> {
    let (send, receive) = tokio::sync::oneshot::channel::<Result<String, String>>();
    let script=format!("(()=>{{try{{return {{value:(()=>{{return {script}}})()}}}}catch(e){{return {{error:String(e)}}}}}})()");
    #[cfg(not(target_os = "linux"))]
    {
        let send = Mutex::new(Some(send));
        view.eval_with_callback(script, move |raw| {
            if let Ok(mut send) = send.lock() {
                if let Some(send) = send.take() {
                    let _ = send.send(Ok(raw));
                }
            }
        })
        .map_err(|e| error(e.to_string()))?;
    }
    #[cfg(target_os = "linux")]
    view.with_webview(move |platform| {
        use javascriptcore::ValueExt;
        use webkit2gtk::WebViewExt;
        // Wry queues scripts issued before the first commit and discards their
        // callbacks. Use WebKit's callback directly for request/reply operations.
        platform.inner().evaluate_javascript(
            &script,
            None,
            None,
            None::<&gtk::gio::Cancellable>,
            move |result| {
                let result = result.map_err(|e| e.to_string()).and_then(|reply| {
                    reply
                        .to_json(0)
                        .map(|json| json.to_string())
                        .ok_or_else(|| "Invalid WebKit response".to_owned())
                });
                let _ = send.send(result);
            },
        );
    })
    .map_err(|e| error(e.to_string()))?;
    let raw = tokio::time::timeout(Duration::from_secs(5), receive)
        .await
        .map_err(|_| error("Guest operation timed out"))?
        .map_err(|_| error("Guest closed"))?
        .map_err(error)?;
    let result: Value = serde_json::from_str(&raw).map_err(|_| error("Invalid guest response"))?;
    if let Some(message) = result.get("error") {
        return Err(error(message.to_string()));
    }
    Ok(result.get("value").cloned().unwrap_or(Value::Null))
}
const SNAPSHOT: &str = r#"(()=>{const nodes=[...document.querySelectorAll('a,button,input,textarea,select,[role], [contenteditable=true]')].filter(e=>e.getClientRects().length).slice(0,500);window.__pibotElements=nodes;return {url:location.href,title:document.title,text:(document.body?.innerText||'').slice(0,32000),elements:nodes.map((e,i)=>({ref:i+1,tag:e.tagName.toLowerCase(),role:e.getAttribute('role')||'',type:e.type||'',text:(e.getAttribute('aria-label')||e.innerText||e.placeholder||'').slice(0,500)}))}})()"#;
const ACTION: &str = r#"p => {
    const element = window.__pibotElements?.[p.ref - 1];
    if (!element?.isConnected) throw Error('Element expired; take a new snapshot');
    const descriptor = [element.id, element.name, element.type, element.getAttribute('aria-label'), element.textContent].join(' ');
    if (/secret|password|identifier|username|consent|agree|terms|policy|authorize|allow access/i.test(descriptor))
        throw Error('Sensitive control requires user');
    if (p.action === 'click' || p.action === 'dblclick') {
        element.click();
        if (p.action === 'dblclick' && element.isConnected) {
            element.click();
            element.dispatchEvent(new MouseEvent('dblclick', {bubbles: true, detail: 2}));
        }
    } else if (p.action === 'hover') {
        element.scrollIntoView({block: 'nearest', inline: 'nearest'});
        const rect = element.getBoundingClientRect();
        const position = {clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2};
        element.dispatchEvent(new MouseEvent('mouseover', {...position, bubbles: true}));
        element.dispatchEvent(new MouseEvent('mousemove', {...position, bubbles: true}));
    } else if (p.action === 'focus') {
        element.focus();
    } else {
        element.focus();
        if (p.action === 'select') {
            if (!(element instanceof HTMLSelectElement) || ![...element.options].some(option => option.value === p.text))
                throw Error('No matching option');
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(element, p.text);
        } else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
            const proto = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, p.text);
        } else if (element.isContentEditable) {
            element.textContent = p.text;
        } else {
            throw Error('Element is not editable');
        }
        element.dispatchEvent(new Event('input', {bubbles: true}));
        element.dispatchEvent(new Event('change', {bubbles: true}));
    }
    return {ok: true};
}"#;

const FOCUSED_FIELD: &str = r#"(() => {
    const element = document.activeElement;
    if (element?.matches('input, textarea, button, select, [contenteditable=true]') &&
        /secret|password|identifier|username|consent|agree|terms|policy|authorize|allow access/i.test(
            [element.id, element.name, element.type, element.getAttribute('aria-label'), element.textContent].join(' ')))
        throw Error('Sensitive control requires user');
    return true;
})()"#;

const WAIT_CHECK: &str = r#"condition => {
    if (condition.load === 'load' && document.readyState !== 'complete') return {ok: false};
    if (condition.load === 'domcontentloaded' && document.readyState === 'loading') return {ok: false};
    if (condition.url && !location.href.includes(condition.url)) return {ok: false};
    if (condition.text && !(document.body?.innerText ?? '').includes(condition.text)) return {ok: false};
    if (condition.selector) {
        const visible = [...document.querySelectorAll(condition.selector)]
            .some(element => element.getClientRects().length && getComputedStyle(element).visibility === 'visible');
        if (visible === (condition.state === 'hidden')) return {ok: false};
    }
    return {ok: true};
}"#;

const HINTS: &str = r#"(()=>{const visible=e=>e.getClientRects().length>0;const fields=[...document.querySelectorAll('input,textarea,[contenteditable=true]')].filter(visible);const descriptor=e=>[e.id,e.name,e.autocomplete,e.getAttribute('aria-label')].join(' ').toLowerCase();return {hasPasswordInput:fields.some(e=>e.type==='password'),hasOtpInput:fields.some(e=>/one-time-code|otp|verification.?code|security.?code/.test(descriptor(e))),clientSecretVisible:fields.some(e=>/client.?secret|api.?key|private.?key/.test(descriptor(e))),hasPolicyCheckbox:fields.some(e=>e.type==='checkbox'&&/consent|policy|terms|agree/.test(descriptor(e))),hasIdentifierInput:fields.some(e=>e.type==='email'||/identifier|username/.test(descriptor(e)))}})()"#;
fn guarded(script: &str, expected: Option<&str>) -> String {
    let expected = serde_json::to_string(&expected).unwrap_or_else(|_| "null".into());
    format!("(()=>{{const expected={expected};if(expected!==null&&location.href!==expected)throw Error('Stale document URL');const hints={HINTS};if(Object.values(hints).some(Boolean))throw Error('Sensitive page requires user control');return ({script})}})()")
}

async fn frame(view: &Webview) -> Result<Value, BridgeError> {
    let (send, receive) = tokio::sync::oneshot::channel::<Result<Value, String>>();
    #[cfg(windows)]
    view.with_webview(move |platform| {
        use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
        use windows_core::{HSTRING, PCWSTR};
        let send = std::sync::Arc::new(Mutex::new(Some(send)));
        let reply = send.clone();
        let callback =
            CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |status, json| {
                let result = status
                    .map_err(|e| e.to_string())
                    .and_then(|_| serde_json::from_str::<Value>(&json).map_err(|e| e.to_string()))
                    .map(|v| json!({"data":v["data"],"mimeType":"image/jpeg"}));
                if let Ok(mut reply) = reply.lock() {
                    if let Some(reply) = reply.take() {
                        let _ = reply.send(result);
                    }
                }
                Ok(())
            }));
        let result = unsafe {
            platform.controller().CoreWebView2().and_then(|core| {
                core.CallDevToolsProtocolMethod(
                    PCWSTR(HSTRING::from("Page.captureScreenshot").as_ptr()),
                    PCWSTR(
                        HSTRING::from(
                            r#"{"format":"jpeg","quality":65,"captureBeyondViewport":false}"#,
                        )
                        .as_ptr(),
                    ),
                    &callback,
                )
            })
        };
        if let Err(e) = result {
            if let Ok(mut send) = send.lock() {
                if let Some(send) = send.take() {
                    let _ = send.send(Err(e.to_string()));
                }
            }
        }
    })
    .map_err(|e| error(e.to_string()))?;
    #[cfg(target_os = "linux")]
    {
        let runtime = tokio::runtime::Handle::current();
        view.with_webview(move |platform| {
        use webkit2gtk::WebViewExt;
        platform.inner().snapshot(
            webkit2gtk::SnapshotRegion::Visible,
            webkit2gtk::SnapshotOptions::NONE,
            None::<&gtk::gio::Cancellable>,
            move |surface| {
                let pixbuf = surface.map_err(|e| e.to_string()).and_then(snapshot_rgb);
                match pixbuf {
                    Ok(pixels) => {
                        runtime.spawn_blocking(move || {
                            use base64::Engine;
                            use gtk::gdk_pixbuf::{Colorspace, Pixbuf};
                            let (bytes, width, height, rowstride) = pixels;
                            let pixbuf = Pixbuf::from_bytes(&bytes, Colorspace::Rgb, false, 8, width, height, rowstride);
                            let result = pixbuf.save_to_bufferv("jpeg", &[("quality", "65")])
                                .map(|bytes| json!({"data":base64::engine::general_purpose::STANDARD.encode(bytes),"mimeType":"image/jpeg"}))
                                .map_err(|e| e.to_string());
                            let _ = send.send(result);
                        });
                    }
                    Err(e) => { let _ = send.send(Err(e)); }
                }
            }
        );
    }).map_err(|e|error(e.to_string()))?;
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = send.send(Err(
            "Native screenshot is unavailable on this platform".into()
        ));
    }
    tokio::time::timeout(Duration::from_secs(5), receive)
        .await
        .map_err(|_| error("Frame timed out"))?
        .map_err(|_| error("Guest closed"))?
        .map_err(error)
}

#[cfg(target_os = "linux")]
fn snapshot_rgb(surface: gtk::cairo::Surface) -> Result<(gtk::glib::Bytes, i32, i32, i32), String> {
    use gtk::cairo::{Context, Format, ImageSurface};
    let image = ImageSurface::try_from(surface).map_err(|e| e.to_string())?;
    let (width, height) = (image.width(), image.height());
    let opaque = ImageSurface::create(Format::Rgb24, width, height).map_err(|e| e.to_string())?;
    let context = Context::new(&opaque).map_err(|e| e.to_string())?;
    context.set_source_rgb(1.0, 1.0, 1.0);
    context.paint().map_err(|e| e.to_string())?;
    context
        .set_source_surface(&image, 0.0, 0.0)
        .map_err(|e| e.to_string())?;
    context.paint().map_err(|e| e.to_string())?;
    let pixbuf = gtk::gdk::pixbuf_get_from_surface(&opaque, 0, 0, width, height)
        .ok_or("Empty GTK snapshot")?;
    Ok((pixbuf.read_pixel_bytes(), width, height, pixbuf.rowstride()))
}

async fn input(view: &Webview, event: Value) -> Result<Value, BridgeError> {
    let kind = event["kind"]
        .as_str()
        .ok_or_else(|| error("Missing input kind"))?;
    if !matches!(
        kind,
        "click" | "dblclick" | "move" | "wheel" | "key" | "text"
    ) {
        return Err(error("Unsupported input kind"));
    }
    for field in ["x", "y"] {
        if let Some(value) = event.get(field) {
            if !value
                .as_f64()
                .is_some_and(|v| v.is_finite() && (0.0..=1.0).contains(&v))
            {
                return Err(error("Input coordinates must be normalized"));
            }
        }
    }
    for field in ["deltaX", "deltaY"] {
        if let Some(value) = event.get(field) {
            if !value
                .as_f64()
                .is_some_and(|v| v.is_finite() && v.abs() <= 10000.0)
            {
                return Err(error("Invalid wheel delta"));
            }
        }
    }
    if event["text"].as_str().unwrap_or("").len() > 65536
        || event["key"].as_str().unwrap_or("").len() > 64
    {
        return Err(error("Input too long"));
    }
    #[cfg(windows)]
    {
        let modifiers =
            event["modifiers"]
                .as_array()
                .into_iter()
                .flatten()
                .fold(0u8, |bits, modifier| {
                    bits | match modifier.as_str() {
                        Some("Alt") => 1,
                        Some("Control") => 2,
                        Some("Meta") => 4,
                        Some("Shift") => 8,
                        _ => 0,
                    }
                });
        if kind == "text" {
            cdp(
                view,
                "Input.insertText",
                json!({"text":event["text"].as_str().unwrap_or("")}),
            )
            .await?;
        } else if kind == "key" {
            let key = browser_key_name(event["key"].as_str().unwrap_or(""));
            let mut chars = key.chars();
            let single = chars.next().filter(|_| chars.next().is_none());
            let virtual_code = match key {
                "Enter" => 13,
                "Tab" => 9,
                "Backspace" => 8,
                "Escape" => 27,
                "Delete" => 46,
                "ArrowLeft" => 37,
                "ArrowUp" => 38,
                "ArrowRight" => 39,
                "ArrowDown" => 40,
                "Home" => 36,
                "End" => 35,
                "PageUp" => 33,
                "PageDown" => 34,
                "Insert" => 45,
                _ => function_key(key)
                    .map(|number| 111 + number)
                    .or_else(|| {
                        single
                            .filter(char::is_ascii)
                            .map(|character| character.to_ascii_uppercase() as u32)
                    })
                    .unwrap_or(0),
            };
            if virtual_code == 0 && single.is_none() {
                return Err(error("Unsupported control key; use text input"));
            }
            cdp(
                view,
                "Emulation.setFocusEmulationEnabled",
                json!({"enabled":true}),
            )
            .await?;
            let text = if modifiers & 7 != 0 {
                ""
            } else if key == "Enter" {
                "\r"
            } else if single.is_some() {
                key
            } else {
                ""
            };
            let code = match single {
                Some(c) if c.is_ascii_alphabetic() => format!("Key{}", c.to_ascii_uppercase()),
                Some(c) if c.is_ascii_digit() => format!("Digit{c}"),
                Some(' ') => "Space".into(),
                Some(_) => String::new(),
                None => key.into(),
            };
            cdp(view,"Input.dispatchKeyEvent",json!({"type":"keyDown","key":key,"code":code,"windowsVirtualKeyCode":virtual_code,"nativeVirtualKeyCode":virtual_code,"text":text,"unmodifiedText":text,"modifiers":modifiers})).await?;
            cdp(view,"Input.dispatchKeyEvent",json!({"type":"keyUp","key":key,"code":code,"windowsVirtualKeyCode":virtual_code,"nativeVirtualKeyCode":virtual_code,"modifiers":modifiers})).await?;
        } else {
            let viewport = evaluate(view, "({width:innerWidth,height:innerHeight})").await?;
            let x = event["x"].as_f64().unwrap_or(0.5) * viewport["width"].as_f64().unwrap_or(1.0);
            let y = event["y"].as_f64().unwrap_or(0.5) * viewport["height"].as_f64().unwrap_or(1.0);
            let button = match event["button"].as_str().unwrap_or("left") {
                "left" => "left",
                "right" => "right",
                "middle" => "middle",
                _ => return Err(error("Invalid mouse button")),
            };
            if kind == "wheel" {
                cdp(view,"Input.dispatchMouseEvent",json!({"type":"mouseWheel","x":x,"y":y,"deltaX":event["deltaX"].as_f64().unwrap_or(0.0),"deltaY":event["deltaY"].as_f64().unwrap_or(0.0),"modifiers":modifiers})).await?;
            } else if kind == "move" {
                cdp(
                    view,
                    "Input.dispatchMouseEvent",
                    json!({"type":"mouseMoved","x":x,"y":y}),
                )
                .await?;
            } else {
                let count = if kind == "dblclick" {
                    2
                } else {
                    event["count"].as_u64().unwrap_or(1).clamp(1, 2)
                };
                for click_count in 1..=count {
                    for phase in ["mousePressed", "mouseReleased"] {
                        cdp(view, "Input.dispatchMouseEvent",
                            json!({"type":phase,"x":x,"y":y,"button":button,"clickCount":click_count,"modifiers":modifiers}))
                            .await?;
                    }
                }
            }
        }
        return Ok(json!({"ok":true}));
    }
    #[cfg(not(windows))]
    {
        if kind == "key" {
            #[cfg(target_os = "linux")]
            return gtk_key(view, event).await;
            #[cfg(not(target_os = "linux"))]
            return Err(error(
                "Native control-key injection is unavailable on this platform",
            ));
        }
        evaluate(view, &format!("({DOM_INPUT})({event})")).await
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn browser_key_name(key: &str) -> &str {
    match key {
        "Space" => " ",
        "Left" => "ArrowLeft",
        "Right" => "ArrowRight",
        "Up" => "ArrowUp",
        "Down" => "ArrowDown",
        key => key,
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn function_key(key: &str) -> Option<u32> {
    key.strip_prefix('F')?
        .parse::<u32>()
        .ok()
        .filter(|number| (1..=12).contains(number))
}

#[cfg(target_os = "linux")]
async fn gtk_key(view: &Webview, input: Value) -> Result<Value, BridgeError> {
    use gtk::gdk::prelude::SeatExt;
    use gtk::gdk::{self, keys::constants, ModifierType};
    use gtk::glib::translate::ToGlibPtr;
    use gtk::prelude::WidgetExt;
    let name = browser_key_name(input["key"].as_str().unwrap_or(""));
    let key = match name {
        "Enter" => constants::Return,
        "Tab" => constants::Tab,
        "Backspace" => constants::BackSpace,
        "Escape" => constants::Escape,
        "Delete" => constants::Delete,
        "ArrowLeft" => constants::Left,
        "ArrowUp" => constants::Up,
        "ArrowRight" => constants::Right,
        "ArrowDown" => constants::Down,
        "Home" => constants::Home,
        "End" => constants::End,
        "PageUp" => constants::Page_Up,
        "PageDown" => constants::Page_Down,
        "Insert" => constants::Insert,
        name if function_key(name).is_some() => gdk::keys::Key::from_name(name),
        name => {
            let mut chars = name.chars();
            let point = chars
                .next()
                .filter(|c| !c.is_control() && chars.next().is_none())
                .ok_or_else(|| error("Unsupported control key; use text input"))?
                as u32;
            gdk::keys::Key::from(if point <= 0xff {
                point
            } else {
                0x0100_0000 | point
            })
        }
    };
    let modifiers = input["modifiers"].as_array().into_iter().flatten().fold(
        ModifierType::empty(),
        |bits, modifier| {
            bits | match modifier.as_str() {
                Some("Alt") => ModifierType::MOD1_MASK,
                Some("Control") => ModifierType::CONTROL_MASK,
                Some("Meta") => ModifierType::META_MASK,
                Some("Shift") => ModifierType::SHIFT_MASK,
                _ => ModifierType::empty(),
            }
        },
    );
    let (send, receive) = tokio::sync::oneshot::channel::<Result<(), String>>();
    view.with_webview(move |platform| {
        let view = platform.inner();
        let result = (|| {
            let window = view.window().ok_or("WebKit window unavailable")?;
            let display = view.display();
            let keyboard = display.default_seat().and_then(|seat| seat.keyboard());
            let keymap = gdk::Keymap::for_display(&display).ok_or("Keyboard map unavailable")?;
            let entries = keymap.entries_for_keyval(*key);
            let entry = entries.first().ok_or("Key not present in keyboard map")?;
            for kind in [gdk::EventType::KeyPress, gdk::EventType::KeyRelease] {
                let mut event = gdk::Event::new(kind);
                // Event::new owns a correctly typed union and releases the
                // window reference on drop. GTK takes a borrowed event.
                unsafe {
                    let native = &mut (*event.as_ptr()).key;
                    native.window = window.to_glib_full();
                    native.keyval = *key;
                    native.hardware_keycode = entry.keycode() as u16;
                    native.group = entry.group() as u8;
                    native.state = modifiers.bits();
                    native.send_event = 1;
                }
                event.set_device(keyboard.as_ref());
                view.event(&event);
            }
            Ok(())
        })();
        let _ = send.send(result.map_err(str::to_owned));
    })
    .map_err(|e| error(e.to_string()))?;
    tokio::time::timeout(Duration::from_secs(5), receive)
        .await
        .map_err(|_| error("Native input timed out"))?
        .map_err(|_| error("Guest closed"))?
        .map_err(error)?;
    Ok(json!({"ok":true}))
}
#[cfg(not(windows))]
const DOM_INPUT: &str = r#"p=>{const x=(p.x??0.5)*innerWidth,y=(p.y??0.5)*innerHeight;const e=p.kind==='text'?document.activeElement:document.elementFromPoint(x,y);if(!e)throw Error('No input target');if(p.kind==='text'){if(!(e instanceof HTMLInputElement||e instanceof HTMLTextAreaElement))throw Error('Target is not editable');const start=e.selectionStart??e.value.length,end=e.selectionEnd??start;e.setRangeText(p.text||'',start,end,'end');e.dispatchEvent(new Event('input',{bubbles:true}))}else if(p.kind==='wheel'){let target=e;while(target&&target!==document.documentElement&&target.scrollHeight<=target.clientHeight)target=target.parentElement;(target||document.documentElement).scrollBy(p.deltaX||0,p.deltaY||0)}else if(p.kind==='move'){e.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:x,clientY:y}))}else{e.focus();e.click();if(p.kind==='dblclick'){e.click();e.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,clientX:x,clientY:y}))}}return {ok:true}}"#;

#[cfg(windows)]
async fn cdp(view: &Webview, method: &'static str, params: Value) -> Result<Value, BridgeError> {
    let (send, receive) = tokio::sync::oneshot::channel::<Result<Value, String>>();
    view.with_webview(move |platform| {
        use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
        use windows_core::{HSTRING, PCWSTR};
        let send = std::sync::Arc::new(Mutex::new(Some(send)));
        let reply = send.clone();
        let callback =
            CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |status, json| {
                let result = status
                    .map_err(|e| e.to_string())
                    .and_then(|_| serde_json::from_str::<Value>(&json).map_err(|e| e.to_string()));
                if let Ok(mut reply) = reply.lock() {
                    if let Some(reply) = reply.take() {
                        let _ = reply.send(result);
                    }
                }
                Ok(())
            }));
        let result = unsafe {
            platform.controller().CoreWebView2().and_then(|core| {
                core.CallDevToolsProtocolMethod(
                    PCWSTR(HSTRING::from(method).as_ptr()),
                    PCWSTR(HSTRING::from(params.to_string()).as_ptr()),
                    &callback,
                )
            })
        };
        if let Err(e) = result {
            if let Ok(mut send) = send.lock() {
                if let Some(send) = send.take() {
                    let _ = send.send(Err(e.to_string()));
                }
            }
        }
    })
    .map_err(|e| error(e.to_string()))?;
    tokio::time::timeout(Duration::from_secs(5), receive)
        .await
        .map_err(|_| error("Native input timed out"))?
        .map_err(|_| error("Guest closed"))?
        .map_err(error)
}
