//! Center Files streaming HTTP client, OS Downloads persistence, and main-window DragDrop.
use std::{
  collections::{HashMap, HashSet},
  fs::{self, File, OpenOptions},
  io::Seek,
  path::{Path, PathBuf},
  sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
  },
  time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{
  AppHandle, DragDropEvent, Emitter, Manager, PhysicalPosition, State, Webview, Window,
};
use tauri_plugin_dialog::DialogExt;
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;

use crate::{
  bridge::BridgeError,
  desktop_pet::PET_LABEL,
  ensure_main_webview,
  updates::{self, CenterAuth},
};

pub const FILES_UPLOAD_PROGRESS_EVENT: &str = "pibot:files-upload-progress";
pub const MAIN_FILE_DROP_EVENT: &str = "pibot:main-file-drop";

const METADATA_TIMEOUT: Duration = Duration::from_secs(30);
const TRANSFER_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const TRANSFER_READ_TIMEOUT: Duration = Duration::from_secs(120);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);
const HTTP_CLIENT_CACHE_CAPACITY: usize = 4;
const MAX_JSON_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
const MAX_PREVIEW_IMAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_RESOLVE_BATCH: usize = 32;
const MAX_RESOLVE_TOTAL: usize = 128;
const MAX_DROP_BATCH_FILES: usize = 32;
const MAX_MAIN_DROP_RECTS: usize = 32;
const MAX_NAME_BYTES: usize = 255;
const MAX_SAFE_DOWNLOAD_STEM_BYTES: usize = 180;
const UPLOAD_BUFFER_BYTES: usize = 64 * 1024;
const ALLOWED_KINDS: &[&str] = &["image", "text", "pdf", "media", "archive", "other"];
const WINDOWS_RESERVED_NAMES: &[&str] = &[
  "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
  "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogicalDropRect {
  pub x: f64,
  pub y: f64,
  pub width: f64,
  pub height: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MainDropTarget {
  Chat,
  #[default]
  Files,
}

#[derive(Default)]
struct MainDropZone {
  active: bool,
  target: MainDropTarget,
  rects: Vec<LogicalDropRect>,
  hovered: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FilesHttpClientKey {
  ca_pem: Option<String>,
  streaming: bool,
}

pub(crate) struct CancelFlag {
  cancelled: AtomicBool,
  notify: Notify,
}

impl CancelFlag {
  fn new() -> Self {
    Self {
      cancelled: AtomicBool::new(false),
      notify: Notify::new(),
    }
  }

  fn cancel(&self) {
    self.cancelled.store(true, Ordering::SeqCst);
    self.notify.notify_waiters();
  }

  fn is_cancelled(&self) -> bool {
    self.cancelled.load(Ordering::SeqCst)
  }

  async fn cancelled(&self) {
    let notified = self.notify.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if self.is_cancelled() {
      return;
    }
    notified.await;
  }
}

pub struct CenterFilesState {
  http_clients: Mutex<Vec<(FilesHttpClientKey, reqwest::Client)>>,
  active_tasks: Mutex<HashMap<String, Arc<CancelFlag>>>,
  main_drop_zone: Mutex<MainDropZone>,
  next_seq: AtomicU64,
}

impl Default for CenterFilesState {
  fn default() -> Self {
    Self {
      http_clients: Mutex::new(Vec::new()),
      active_tasks: Mutex::new(HashMap::new()),
      main_drop_zone: Mutex::new(MainDropZone::default()),
      next_seq: AtomicU64::new(1),
    }
  }
}

impl CenterFilesState {
  pub(crate) fn next_id(&self, prefix: &str) -> String {
    let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .map(|d| d.as_nanos())
      .unwrap_or(0);
    format!("{prefix}-{}-{nanos:x}-{seq}", std::process::id())
  }

  fn register_task(&self, task_id: &str) -> Arc<CancelFlag> {
    let flag = Arc::new(CancelFlag::new());
    let mut tasks = self.active_tasks.lock().unwrap_or_else(|e| e.into_inner());
    tasks.insert(task_id.to_string(), Arc::clone(&flag));
    flag
  }

  fn unregister_task(&self, task_id: &str) {
    let mut tasks = self.active_tasks.lock().unwrap_or_else(|e| e.into_inner());
    tasks.remove(task_id);
  }

  pub(crate) fn cancel_task(&self, task_id: &str) -> bool {
    let flag = {
      let tasks = self.active_tasks.lock().unwrap_or_else(|e| e.into_inner());
      tasks.get(task_id).cloned()
    };
    if let Some(flag) = flag {
      flag.cancel();
      true
    } else {
      false
    }
  }

  pub fn cancel_all(&self) {
    let flags: Vec<Arc<CancelFlag>> = {
      let tasks = self.active_tasks.lock().unwrap_or_else(|e| e.into_inner());
      tasks.values().cloned().collect()
    };
    for flag in flags {
      flag.cancel();
    }
  }

  pub fn clear_main_drop_zone(&self) {
    let mut dz = self.main_drop_zone.lock().unwrap_or_else(|e| e.into_inner());
    dz.active = false;
    dz.hovered = false;
    dz.rects.clear();
  }

  fn client_for(&self, auth: &CenterAuth, streaming: bool) -> Result<reqwest::Client, BridgeError> {
    let normalized_ca = auth
      .ca_pem
      .as_deref()
      .map(str::trim)
      .filter(|pem| !pem.is_empty())
      .map(str::to_string);
    let key = FilesHttpClientKey {
      ca_pem: normalized_ca.clone(),
      streaming,
    };
    {
      let mut cache = self.http_clients.lock().unwrap_or_else(|e| e.into_inner());
      if let Some(index) = cache.iter().position(|(existing, _)| existing == &key) {
        let entry = cache.remove(index);
        let client = entry.1.clone();
        cache.push(entry);
        return Ok(client);
      }
    }

    let _ = rustls::crypto::ring::default_provider().install_default();
    let certificates = updates::parse_certificates(normalized_ca.as_deref())?;
    let mut builder = reqwest::Client::builder()
      .redirect(reqwest::redirect::Policy::none())
      .connect_timeout(TRANSFER_CONNECT_TIMEOUT);
    if !certificates.is_empty() {
      builder = builder.tls_certs_merge(certificates);
    }
    if streaming {
      builder = builder.read_timeout(TRANSFER_READ_TIMEOUT);
    } else {
      builder = builder.timeout(METADATA_TIMEOUT);
    }
    let client = builder.build().map_err(|err| {
      BridgeError::new(
        "INTERNAL",
        format!("failed to initialize center files HTTP client: {err}"),
        "not-sent",
      )
    })?;

    let mut cache = self.http_clients.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(index) = cache.iter().position(|(existing, _)| existing == &key) {
      let entry = cache.remove(index);
      let existing = entry.1.clone();
      cache.push(entry);
      return Ok(existing);
    }
    if cache.len() >= HTTP_CLIENT_CACHE_CAPACITY {
      cache.remove(0);
    }
    cache.push((key, client.clone()));
    Ok(client)
  }
}

struct TaskGuard<'a> {
  state: &'a CenterFilesState,
  task_id: String,
}

impl<'a> TaskGuard<'a> {
  fn new(state: &'a CenterFilesState, task_id: String) -> (Self, Arc<CancelFlag>) {
    let flag = state.register_task(&task_id);
    (Self { state, task_id }, flag)
  }
}

impl Drop for TaskGuard<'_> {
  fn drop(&mut self) {
    self.state.unregister_task(&self.task_id);
  }
}

struct PartFileGuard {
  path: PathBuf,
  armed: bool,
}

impl PartFileGuard {
  fn new(path: PathBuf) -> Self {
    Self { path, armed: true }
  }

  fn disarm(&mut self) {
    self.armed = false;
  }
}

impl Drop for PartFileGuard {
  fn drop(&mut self) {
    if self.armed {
      let _ = fs::remove_file(&self.path);
    }
  }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CenterFileUploadProgress {
  pub task_id: String,
  pub file_name: String,
  pub loaded_bytes: u64,
  pub total_bytes: Option<u64>,
  pub status: &'static str,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub file: Option<Value>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadBatchResult {
  pub batch_id: String,
  pub files: Vec<Value>,
  pub skipped: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
  pub saved_path: String,
  pub sha256: String,
  pub size_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MainFileDropPayload {
  phase: &'static str,
  #[serde(skip_serializing_if = "Option::is_none")]
  target: Option<MainDropTarget>,
  #[serde(skip_serializing_if = "Option::is_none")]
  files: Option<Vec<Value>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  skipped: Option<Vec<String>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  error: Option<String>,
}

pub(crate) struct OpenedUploadFile {
  pub(crate) file: File,
  pub(crate) name: String,
  pub(crate) size_bytes: u64,
}

pub(crate) struct UploadBatchOutcome {
  pub(crate) batch_id: String,
  pub(crate) files: Vec<Value>,
  pub(crate) skipped: Vec<String>,
  pub(crate) first_error: Option<BridgeError>,
  pub(crate) any_cancelled: bool,
}

fn invalid(message: impl Into<String>) -> BridgeError {
  BridgeError::new("INVALID_ARGUMENT", message, "not-sent")
}

pub(crate) fn is_uuid(value: &str) -> bool {
  let bytes = value.as_bytes();
  bytes.len() == 36
    && bytes.iter().enumerate().all(|(index, byte)| {
      if matches!(index, 8 | 13 | 18 | 23) {
        *byte == b'-'
      } else {
        byte.is_ascii_hexdigit()
      }
    })
}

fn is_forbidden_name_char(c: char) -> bool {
  let code = c as u32;
  matches!(c, '/' | '\\' | '\0')
    || code < 0x20
    || code == 0x7f
    || matches!(code, 0x202A..=0x202E | 0x2066..=0x2069)
}

pub(crate) fn validate_center_file_name(name: &str) -> Result<String, BridgeError> {
  let trimmed = name.trim();
  if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
    return Err(invalid("file name must not be empty or a dot segment"));
  }
  if trimmed.len() > MAX_NAME_BYTES {
    return Err(invalid("file name exceeds 255 UTF-8 bytes"));
  }
  if trimmed.chars().any(is_forbidden_name_char) {
    return Err(invalid("file name contains forbidden control, bidi, or path characters"));
  }
  Ok(trimmed.to_string())
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
  if s.len() <= max_bytes {
    return s;
  }
  let mut end = max_bytes;
  while end > 0 && !s.is_char_boundary(end) {
    end -= 1;
  }
  &s[..end]
}

pub(crate) fn safe_download_file_name(name: &str) -> String {
  let mut cleaned = String::with_capacity(name.len());
  for c in name.chars() {
    let code = c as u32;
    if is_forbidden_name_char(c)
      || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*')
      || code == 0x0085
    {
      cleaned.push('_');
    } else {
      cleaned.push(c);
    }
  }
  let trimmed = cleaned.trim().trim_end_matches(['.', ' ']).trim();
  let mut candidate = if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
    "download".to_string()
  } else {
    trimmed.to_string()
  };

  let first_segment = candidate.split('.').next().unwrap_or("");
  if WINDOWS_RESERVED_NAMES
    .iter()
    .any(|reserved| first_segment.eq_ignore_ascii_case(reserved))
  {
    candidate.insert(0, '_');
  }

  if candidate.len() > MAX_SAFE_DOWNLOAD_STEM_BYTES {
    let (stem, ext) = split_name_ext(&candidate);
    if !ext.is_empty() && ext.len() <= 32 {
      let max_stem = MAX_SAFE_DOWNLOAD_STEM_BYTES.saturating_sub(ext.len()).max(1);
      let truncated_stem = truncate_utf8_bytes(stem, max_stem).trim_end_matches(['.', ' ']);
      let final_stem = if truncated_stem.is_empty() { "download" } else { truncated_stem };
      candidate = format!("{final_stem}{ext}");
    } else {
      let truncated = truncate_utf8_bytes(&candidate, MAX_SAFE_DOWNLOAD_STEM_BYTES)
        .trim_end_matches(['.', ' ']);
      candidate = if truncated.is_empty() {
        "download".to_string()
      } else {
        truncated.to_string()
      };
    }
  }

  candidate
}

fn split_name_ext(name: &str) -> (&str, &str) {
  match name.rfind('.') {
    Some(idx) if idx > 0 && idx + 1 < name.len() => (&name[..idx], &name[idx..]),
    _ => (name, ""),
  }
}

fn dedup_candidate_name(safe_name: &str, index: u32) -> String {
  if index == 0 {
    return safe_name.to_string();
  }
  let (stem, ext) = split_name_ext(safe_name);
  format!("{stem} ({index}){ext}")
}

fn extract_etag_sha256(headers: &reqwest::header::HeaderMap) -> Option<String> {
  let raw = headers
    .get(reqwest::header::ETAG)
    .and_then(|v| v.to_str().ok())?;
  let stripped = raw.trim();
  let stripped = stripped.strip_prefix("W/").unwrap_or(stripped).trim();
  let stripped = stripped.trim_matches('"').trim();
  if stripped.len() == 64 && stripped.chars().all(|c| c.is_ascii_hexdigit()) {
    Some(stripped.to_ascii_lowercase())
  } else {
    None
  }
}

fn detect_safe_preview_image_mime(bytes: &[u8]) -> Option<&'static str> {
  if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
    return Some("image/png");
  }
  if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
    return Some("image/jpeg");
  }
  None
}

async fn require_center_auth(app: &AppHandle) -> Result<CenterAuth, BridgeError> {
  match updates::resolve_center_auth(app).await? {
    Some(auth) => Ok(auth),
    None => Err(BridgeError::new(
      "NOT_CONNECTED",
      "not connected to a Center server",
      "not-sent",
    )),
  }
}

fn build_center_url(auth: &CenterAuth, path: &str) -> Result<reqwest::Url, BridgeError> {
  if !path.starts_with("/api/host/files") {
    return Err(invalid("invalid center files route"));
  }
  let url = reqwest::Url::parse(&format!("{}{}", auth.origin, path))
    .map_err(|_| invalid("failed to build center files URL"))?;
  if url.scheme() != "https"
    || url.origin().ascii_serialization() != auth.origin
    || !url.username().is_empty()
    || url.password().is_some()
  {
    return Err(invalid("center files URL must target the connected HTTPS center"));
  }
  Ok(url)
}

fn attach_auth(req: reqwest::RequestBuilder, auth: &CenterAuth) -> reqwest::RequestBuilder {
  req
    .header("Authorization", format!("Bearer {}", auth.device_token))
    .header("X-Device-Id", &auth.device_id)
}

fn map_reqwest_error(err: reqwest::Error, outcome: &str) -> BridgeError {
  if err.is_timeout() {
    return BridgeError::new("TIMEOUT", "center file request timed out", outcome);
  }
  if err.is_redirect() {
    return BridgeError::new("BAD_RESPONSE", "unexpected redirect from center", outcome);
  }
  if err.is_connect() {
    return BridgeError::new("CENTER_OFFLINE", "could not connect to center", outcome);
  }
  let sanitized = err.without_url().to_string();
  BridgeError::new("CENTER_OFFLINE", format!("center file request failed: {sanitized}"), outcome)
}

fn map_center_http_error(status: reqwest::StatusCode, body_bytes: &[u8]) -> BridgeError {
  if let Ok(parsed) = serde_json::from_slice::<Value>(body_bytes) {
    if let Some(err_obj) = parsed.get("error").and_then(Value::as_object) {
      if let Some(code) = err_obj.get("code").and_then(Value::as_str) {
        let trimmed_code = code.trim();
        if !trimmed_code.is_empty() {
          let message = err_obj
            .get("message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .unwrap_or(trimmed_code);
          return BridgeError::new(trimmed_code, message, "responded");
        }
      }
    }
  }
  let (code, message) = match status.as_u16() {
    400 => ("INVALID_ARGUMENT", "invalid center files request"),
    401 => ("UNAUTHORIZED", "center authentication rejected"),
    403 => ("FORBIDDEN", "center files access denied"),
    404 => ("FILE_NOT_FOUND", "file not found"),
    409 => ("FILE_CONFLICT", "file operation conflict"),
    413 => ("FILE_TOO_LARGE", "file exceeds center size limit"),
    415 => ("FILE_PREVIEW_UNAVAILABLE", "preview is unavailable for this file"),
    429 => ("RATE_LIMITED", "center rate limit exceeded"),
    507 => ("FILE_QUOTA_EXCEEDED", "center file storage quota exceeded"),
    502..=504 => ("CENTER_OFFLINE", "center service unavailable"),
    _ => ("BAD_RESPONSE", "unexpected response from center"),
  };
  BridgeError::new(code, format!("{message} (HTTP {})", status.as_u16()), "responded")
}

async fn read_response_bounded(
  mut response: reqwest::Response,
  max_bytes: usize,
) -> Result<Vec<u8>, BridgeError> {
  if response
    .content_length()
    .is_some_and(|len| len > max_bytes as u64)
  {
    return Err(BridgeError::new(
      "RESPONSE_TOO_LARGE",
      "center response exceeds maximum allowed size",
      "responded",
    ));
  }
  let mut out = Vec::new();
  while let Some(chunk) = response
    .chunk()
    .await
    .map_err(|err| map_reqwest_error(err, "responded"))?
  {
    if out.len().saturating_add(chunk.len()) > max_bytes {
      return Err(BridgeError::new(
        "RESPONSE_TOO_LARGE",
        "center response exceeds maximum allowed size",
        "responded",
      ));
    }
    out.extend_from_slice(&chunk);
  }
  Ok(out)
}

async fn read_json_response(response: reqwest::Response) -> Result<Value, BridgeError> {
  let status = response.status();
  if !status.is_success() {
    let err_bytes = read_response_bounded(response, MAX_ERROR_BODY_BYTES)
      .await
      .unwrap_or_default();
    return Err(map_center_http_error(status, &err_bytes));
  }
  let bytes = read_response_bounded(response, MAX_JSON_RESPONSE_BYTES).await?;
  serde_json::from_slice::<Value>(&bytes).map_err(|_| {
    BridgeError::new(
      "BAD_RESPONSE",
      "center returned invalid JSON response",
      "responded",
    )
  })
}

fn emit_upload_progress(
  app: &AppHandle,
  task_id: &str,
  file_name: &str,
  loaded_bytes: u64,
  total_bytes: Option<u64>,
  status: &'static str,
  file: Option<Value>,
  error: Option<String>,
) {
  let payload = CenterFileUploadProgress {
    task_id: task_id.to_string(),
    file_name: file_name.to_string(),
    loaded_bytes,
    total_bytes,
    status,
    file,
    error,
  };
  let _ = app.emit_to("main", FILES_UPLOAD_PROGRESS_EVENT, &payload);
  let _ = app.emit_to(PET_LABEL, FILES_UPLOAD_PROGRESS_EVENT, &payload);
}

#[cfg(windows)]
fn has_disallowed_windows_attributes(meta: &fs::Metadata) -> bool {
  use std::os::windows::fs::MetadataExt;
  const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
  const FILE_ATTRIBUTE_DEVICE: u32 = 0x0040;
  const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
  (meta.file_attributes()
    & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_REPARSE_POINT))
    != 0
}

fn fallback_display_name(path: &Path) -> String {
  path
    .file_name()
    .and_then(|n| n.to_str())
    .map(str::trim)
    .filter(|n| !n.is_empty())
    .unwrap_or("(item)")
    .to_string()
}

pub(crate) fn open_validated_regular_file(raw_path: &Path) -> Result<OpenedUploadFile, String> {
  let display_name = fallback_display_name(raw_path);
  if !raw_path.is_absolute() {
    return Err(display_name);
  }
  let sym_meta = fs::symlink_metadata(raw_path).map_err(|_| display_name.clone())?;
  if sym_meta.file_type().is_symlink() || !sym_meta.file_type().is_file() {
    return Err(display_name);
  }
  #[cfg(windows)]
  if has_disallowed_windows_attributes(&sym_meta) {
    return Err(display_name);
  }

  let simplified = dunce::simplified(raw_path);
  let raw_name = simplified
    .file_name()
    .and_then(|n| n.to_str())
    .ok_or_else(|| display_name.clone())?;
  let validated_name = validate_center_file_name(raw_name).map_err(|_| display_name.clone())?;

  let file = File::open(raw_path).map_err(|_| display_name.clone())?;
  let opened_meta = file.metadata().map_err(|_| display_name.clone())?;
  if !opened_meta.file_type().is_file() {
    return Err(display_name);
  }
  #[cfg(windows)]
  if has_disallowed_windows_attributes(&opened_meta) {
    return Err(display_name);
  }
  #[cfg(unix)]
  {
    use std::os::unix::fs::MetadataExt;
    if sym_meta.dev() != opened_meta.dev() || sym_meta.ino() != opened_meta.ino() {
      return Err(display_name);
    }
  }

  Ok(OpenedUploadFile {
    file,
    name: validated_name,
    size_bytes: opened_meta.len(),
  })
}

pub(crate) fn open_validated_drop_files(paths: &[PathBuf]) -> (Vec<OpenedUploadFile>, Vec<String>) {
  let mut opened = Vec::new();
  let mut skipped = Vec::new();
  for path in paths {
    if opened.len() >= MAX_DROP_BATCH_FILES {
      skipped.push(fallback_display_name(path));
      continue;
    }
    match open_validated_regular_file(path) {
      Ok(file) => opened.push(file),
      Err(name) => skipped.push(name),
    }
  }
  (opened, skipped)
}

enum SingleUploadOutcome {
  Done(Value),
  Cancelled,
  Error(BridgeError),
}

async fn upload_single_opened_file(
  app: &AppHandle,
  state: &CenterFilesState,
  auth: &CenterAuth,
  client: &reqwest::Client,
  opened: OpenedUploadFile,
) -> SingleUploadOutcome {
  let task_id = state.next_id("up");
  let (_guard, cancel) = TaskGuard::new(state, task_id.clone());
  let file_name = opened.name;
  let size_bytes = opened.size_bytes;

  emit_upload_progress(
    app,
    &task_id,
    &file_name,
    0,
    Some(size_bytes),
    "uploading",
    None,
    None,
  );

  if cancel.is_cancelled() {
    emit_upload_progress(
      app,
      &task_id,
      &file_name,
      0,
      Some(size_bytes),
      "cancelled",
      None,
      None,
    );
    return SingleUploadOutcome::Cancelled;
  }

  let mut url = match build_center_url(auth, "/api/host/files") {
    Ok(url) => url,
    Err(err) => {
      emit_upload_progress(
        app,
        &task_id,
        &file_name,
        0,
        Some(size_bytes),
        "error",
        None,
        Some(err.message.clone()),
      );
      return SingleUploadOutcome::Error(err);
    }
  };
  url.query_pairs_mut().append_pair("name", &file_name);

  let mut progress_file = if size_bytes > 0 {
    opened.file.try_clone().ok()
  } else {
    None
  };

  let part_base = if size_bytes == 0 {
    drop(opened.file);
    reqwest::multipart::Part::bytes(Vec::new())
  } else {
    let mut tokio_file = tokio::fs::File::from_std(opened.file);
    tokio_file.set_max_buf_size(UPLOAD_BUFFER_BYTES);
    reqwest::multipart::Part::stream_with_length(reqwest::Body::from(tokio_file), size_bytes)
  };
  let part = match part_base
    .file_name(file_name.clone())
    .mime_str("application/octet-stream")
  {
    Ok(part) => part,
    Err(_) => {
      let err = BridgeError::new("INTERNAL", "failed to prepare multipart upload", "not-sent");
      emit_upload_progress(
        app,
        &task_id,
        &file_name,
        0,
        Some(size_bytes),
        "error",
        None,
        Some(err.message.clone()),
      );
      return SingleUploadOutcome::Error(err);
    }
  };
  let form = reqwest::multipart::Form::new().part("file", part);
  let request = attach_auth(client.post(url), auth).multipart(form);

  let send_fut = request.send();
  tokio::pin!(send_fut);
  let cancel_fut = cancel.cancelled();
  tokio::pin!(cancel_fut);
  let mut progress_tick = tokio::time::interval_at(
    tokio::time::Instant::now() + PROGRESS_EMIT_INTERVAL,
    PROGRESS_EMIT_INTERVAL,
  );
  progress_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

  let mut last_loaded: u64 = 0;
  let response = loop {
    tokio::select! {
      biased;
      _ = &mut cancel_fut => {
        emit_upload_progress(
          app,
          &task_id,
          &file_name,
          last_loaded,
          Some(size_bytes),
          "cancelled",
          None,
          None,
        );
        return SingleUploadOutcome::Cancelled;
      }
      res = &mut send_fut => {
        match res {
          Ok(resp) => break resp,
          Err(err) => {
            let bridge_err = map_reqwest_error(err, "unconfirmed");
            emit_upload_progress(
              app,
              &task_id,
              &file_name,
              last_loaded,
              Some(size_bytes),
              "error",
              None,
              Some(bridge_err.message.clone()),
            );
            return SingleUploadOutcome::Error(bridge_err);
          }
        }
      }
      _ = progress_tick.tick() => {
        if let Some(ref mut pf) = progress_file {
          if let Ok(pos) = pf.stream_position() {
            let loaded = pos.min(size_bytes);
            if loaded > last_loaded {
              last_loaded = loaded;
              emit_upload_progress(
                app,
                &task_id,
                &file_name,
                loaded,
                Some(size_bytes),
                "uploading",
                None,
                None,
              );
            }
          }
        }
      }
    }
  };
  drop(progress_file);

  let parsed = tokio::select! {
    biased;
    _ = &mut cancel_fut => {
      emit_upload_progress(
        app,
        &task_id,
        &file_name,
        last_loaded,
        Some(size_bytes),
        "cancelled",
        None,
        None,
      );
      return SingleUploadOutcome::Cancelled;
    }
    res = read_json_response(response) => res,
  };

  match parsed {
    Ok(body) => {
      let record = body
        .get("file")
        .cloned()
        .unwrap_or(body);
      emit_upload_progress(
        app,
        &task_id,
        &file_name,
        size_bytes,
        Some(size_bytes),
        "done",
        Some(record.clone()),
        None,
      );
      SingleUploadOutcome::Done(record)
    }
    Err(err) => {
      emit_upload_progress(
        app,
        &task_id,
        &file_name,
        last_loaded,
        Some(size_bytes),
        "error",
        None,
        Some(err.message.clone()),
      );
      SingleUploadOutcome::Error(err)
    }
  }
}

pub(crate) async fn upload_opened_batch(
  app: &AppHandle,
  opened: Vec<OpenedUploadFile>,
  skipped: Vec<String>,
  batch_id: String,
) -> UploadBatchOutcome {
  let state = app.state::<CenterFilesState>();
  let auth = match require_center_auth(app).await {
    Ok(auth) => auth,
    Err(err) => {
      return UploadBatchOutcome {
        batch_id,
        files: Vec::new(),
        skipped,
        first_error: Some(err),
        any_cancelled: false,
      };
    }
  };
  let client = match state.client_for(&auth, true) {
    Ok(client) => client,
    Err(err) => {
      return UploadBatchOutcome {
        batch_id,
        files: Vec::new(),
        skipped,
        first_error: Some(err),
        any_cancelled: false,
      };
    }
  };

  let mut files = Vec::with_capacity(opened.len());
  let mut first_error: Option<BridgeError> = None;
  let mut any_cancelled = false;

  for file in opened {
    match upload_single_opened_file(app, &state, &auth, &client, file).await {
      SingleUploadOutcome::Done(record) => files.push(record),
      SingleUploadOutcome::Cancelled => any_cancelled = true,
      SingleUploadOutcome::Error(err) => {
        if first_error.is_none() {
          first_error = Some(err);
        }
      }
    }
  }

  UploadBatchOutcome {
    batch_id,
    files,
    skipped,
    first_error,
    any_cancelled,
  }
}

fn create_exclusive_part_file(
  target_dir: &Path,
  prefix: &str,
) -> Result<(PathBuf, File), BridgeError> {
  let base_nanos = SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_nanos())
    .unwrap_or(0);
  let pid = std::process::id();
  for attempt in 0..16u32 {
    let part_name = format!(".pibot-{prefix}-{pid}-{base_nanos:x}-{attempt}.part");
    let part_path = target_dir.join(part_name);
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
      use std::os::unix::fs::OpenOptionsExt;
      opts.mode(0o600);
    }
    match opts.open(&part_path) {
      Ok(file) => return Ok((part_path, file)),
      Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
      Err(_) => {
        return Err(BridgeError::new(
          "STORE_FAILED",
          "could not create temporary download file in destination directory",
          "not-sent",
        ));
      }
    }
  }
  Err(BridgeError::new(
    "STORE_FAILED",
    "could not allocate unique temporary download file",
    "not-sent",
  ))
}

fn persist_non_overwriting(
  part_path: &Path,
  target_dir: &Path,
  safe_name: &str,
) -> Result<PathBuf, BridgeError> {
  for index in 0..10_000u32 {
    let candidate = target_dir.join(dedup_candidate_name(safe_name, index));
    match fs::hard_link(part_path, &candidate) {
      Ok(()) => {
        let _ = fs::remove_file(part_path);
        return Ok(candidate);
      }
      Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
      Err(_) => {
        // Filesystems without hard-link support (e.g. FAT32/exFAT): avoid clobbering.
        if fs::symlink_metadata(&candidate).is_ok() {
          continue;
        }
        if fs::rename(part_path, &candidate).is_ok() {
          return Ok(candidate);
        }
        if fs::symlink_metadata(&candidate).is_ok() {
          continue;
        }
        return Err(BridgeError::new(
          "STORE_FAILED",
          "failed to move downloaded file into destination directory",
          "responded",
        ));
      }
    }
  }
  Err(BridgeError::new(
    "STORE_FAILED",
    "too many files with the same name in destination directory",
    "responded",
  ))
}

fn persist_replace(part_path: &Path, target_path: &Path) -> Result<PathBuf, BridgeError> {
  fs::rename(part_path, target_path).map_err(|_| {
    BridgeError::new(
      "STORE_FAILED",
      "failed to save downloaded file to chosen path",
      "responded",
    )
  })?;
  Ok(target_path.to_path_buf())
}

pub(crate) fn point_hits_drop_rects(
  logical_x: f64,
  logical_y: f64,
  rects: &[LogicalDropRect],
) -> bool {
  if !logical_x.is_finite() || !logical_y.is_finite() || rects.is_empty() {
    return false;
  }
  rects.iter().any(|r| {
    r.x.is_finite()
      && r.y.is_finite()
      && r.width.is_finite()
      && r.height.is_finite()
      && r.width > 1.0
      && r.height > 1.0
      && logical_x >= r.x
      && logical_x <= r.x + r.width
      && logical_y >= r.y
      && logical_y <= r.y + r.height
  })
}

fn resolve_main_drop_hit(
  app: &AppHandle,
  window: &Window,
  position: PhysicalPosition<f64>,
) -> Option<MainDropTarget> {
  let scale = window
    .scale_factor()
    .ok()
    .filter(|s| s.is_finite() && *s > 0.0)
    .unwrap_or(1.0);
  let logical_x = position.x / scale;
  let logical_y = position.y / scale;
  if !logical_x.is_finite() || !logical_y.is_finite() {
    return None;
  }
  if crate::browser_guest::point_hits_visible_guest(app, logical_x, logical_y) {
    return None;
  }
  let state = app.state::<CenterFilesState>();
  let dz = state.main_drop_zone.lock().unwrap_or_else(|e| e.into_inner());
  if dz.active && point_hits_drop_rects(logical_x, logical_y, &dz.rects) {
    Some(dz.target)
  } else {
    None
  }
}

fn emit_main_file_drop(app: &AppHandle, payload: MainFileDropPayload) {
  let _ = app.emit_to("main", MAIN_FILE_DROP_EVENT, payload);
}

pub fn on_main_window_drag_drop(window: &Window, event: &DragDropEvent) {
  let app = window.app_handle();
  let state = app.state::<CenterFilesState>();
  match event {
    DragDropEvent::Enter { position, .. } | DragDropEvent::Over { position } => {
      let hit_target = resolve_main_drop_hit(app, window, *position);
      let transition = {
        let mut dz = state.main_drop_zone.lock().unwrap_or_else(|e| e.into_inner());
        match (dz.hovered, hit_target) {
          (false, Some(target)) => {
            dz.hovered = true;
            Some(("enter", target))
          }
          (true, None) => {
            dz.hovered = false;
            Some(("leave", dz.target))
          }
          _ => None,
        }
      };
      if let Some((phase, target)) = transition {
        emit_main_file_drop(
          app,
          MainFileDropPayload {
            phase,
            target: Some(target),
            files: None,
            skipped: None,
            error: None,
          },
        );
      }
    }
    DragDropEvent::Leave => {
      let leave_target = {
        let mut dz = state.main_drop_zone.lock().unwrap_or_else(|e| e.into_inner());
        if dz.hovered {
          dz.hovered = false;
          Some(dz.target)
        } else {
          None
        }
      };
      if let Some(target) = leave_target {
        emit_main_file_drop(
          app,
          MainFileDropPayload {
            phase: "leave",
            target: Some(target),
            files: None,
            skipped: None,
            error: None,
          },
        );
      }
    }
    DragDropEvent::Drop { paths, position } => {
      let hit_target = resolve_main_drop_hit(app, window, *position);
      let (was_hovered, prev_target) = {
        let mut dz = state.main_drop_zone.lock().unwrap_or_else(|e| e.into_inner());
        let prev = (dz.hovered, dz.target);
        dz.hovered = false;
        prev
      };

      let Some(target) = hit_target else {
        if was_hovered {
          emit_main_file_drop(
            app,
            MainFileDropPayload {
              phase: "leave",
              target: Some(prev_target),
              files: None,
              skipped: None,
              error: None,
            },
          );
        }
        return;
      };

      if was_hovered {
        emit_main_file_drop(
          app,
          MainFileDropPayload {
            phase: "leave",
            target: Some(target),
            files: None,
            skipped: None,
            error: None,
          },
        );
      }

      if paths.is_empty() {
        return;
      }

      let app = app.clone();
      let dropped_paths = paths.clone();
      tauri::async_runtime::spawn(async move {
        let opened_result = tauri::async_runtime::spawn_blocking(move || {
          open_validated_drop_files(&dropped_paths)
        })
        .await;

        let (opened, skipped) = match opened_result {
          Ok(res) => res,
          Err(_) => {
            emit_main_file_drop(
              &app,
              MainFileDropPayload {
                phase: "error",
                target: Some(target),
                files: Some(Vec::new()),
                skipped: Some(Vec::new()),
                error: Some("failed to validate dropped files".to_string()),
              },
            );
            return;
          }
        };

        if opened.is_empty() {
          if !skipped.is_empty() {
            emit_main_file_drop(
              &app,
              MainFileDropPayload {
                phase: "error",
                target: Some(target),
                files: Some(Vec::new()),
                skipped: Some(skipped),
                error: Some(
                  "Only regular files can be uploaded (folders and symlinks were skipped)"
                    .to_string(),
                ),
              },
            );
          }
          return;
        }

        let batch_id = app.state::<CenterFilesState>().next_id("main-drop");
        let outcome = upload_opened_batch(&app, opened, skipped, batch_id).await;
        if let Some(err) = outcome.first_error {
          emit_main_file_drop(
            &app,
            MainFileDropPayload {
              phase: "error",
              target: Some(target),
              files: Some(outcome.files),
              skipped: Some(outcome.skipped),
              error: Some(err.message),
            },
          );
        } else if outcome.any_cancelled {
          emit_main_file_drop(
            &app,
            MainFileDropPayload {
              phase: "error",
              target: Some(target),
              files: Some(outcome.files),
              skipped: Some(outcome.skipped),
              error: Some("upload cancelled".to_string()),
            },
          );
        } else {
          emit_main_file_drop(
            &app,
            MainFileDropPayload {
              phase: "done",
              target: Some(target),
              files: Some(outcome.files),
              skipped: Some(outcome.skipped),
              error: None,
            },
          );
        }
      });
    }
    _ => {}
  }
}

#[tauri::command]
pub async fn desktop_files_list(
  app: AppHandle,
  webview: Webview,
  state: State<'_, CenterFilesState>,
  q: Option<String>,
  kind: Option<String>,
  cursor: Option<String>,
  limit: Option<u32>,
) -> Result<Value, BridgeError> {
  ensure_main_webview(&webview)?;
  let auth = require_center_auth(&app).await?;
  let client = state.client_for(&auth, false)?;
  let mut url = build_center_url(&auth, "/api/host/files")?;
  {
    let mut pairs = url.query_pairs_mut();
    if let Some(q) = q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
      if q.len() > 256 {
        return Err(invalid("search query exceeds 256 bytes"));
      }
      pairs.append_pair("q", q);
    }
    if let Some(kind) = kind.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
      if kind != "all" {
        if !ALLOWED_KINDS.contains(&kind) {
          return Err(invalid("invalid file kind filter"));
        }
        pairs.append_pair("kind", kind);
      }
    }
    if let Some(cursor) = cursor.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
      if cursor.len() > 512 || cursor.chars().any(char::is_control) {
        return Err(invalid("invalid pagination cursor"));
      }
      pairs.append_pair("cursor", cursor);
    }
    if let Some(limit) = limit {
      if limit == 0 || limit > 200 {
        return Err(invalid("limit must be between 1 and 200"));
      }
      pairs.append_pair("limit", &limit.to_string());
    }
  }
  let response = attach_auth(client.get(url), &auth)
    .send()
    .await
    .map_err(|err| map_reqwest_error(err, "unconfirmed"))?;
  read_json_response(response).await
}

#[tauri::command]
pub async fn desktop_files_resolve(
  app: AppHandle,
  webview: Webview,
  state: State<'_, CenterFilesState>,
  ids: Vec<String>,
) -> Result<Value, BridgeError> {
  ensure_main_webview(&webview)?;
  if ids.is_empty() {
    return Ok(json!({ "libraryId": "", "items": [] }));
  }
  let mut unique_ids = Vec::with_capacity(ids.len().min(MAX_RESOLVE_TOTAL));
  let mut seen = HashSet::new();
  for id in ids {
    let trimmed = id.trim();
    if !is_uuid(trimmed) {
      return Err(invalid("fileId must be a valid UUID"));
    }
    if seen.insert(trimmed.to_string()) {
      unique_ids.push(trimmed.to_string());
      if unique_ids.len() > MAX_RESOLVE_TOTAL {
        return Err(invalid("too many file IDs requested for resolution"));
      }
    }
  }

  let auth = require_center_auth(&app).await?;
  let client = state.client_for(&auth, false)?;
  let mut library_id = String::new();
  let mut merged_items: Vec<Value> = Vec::with_capacity(unique_ids.len());

  for chunk in unique_ids.chunks(MAX_RESOLVE_BATCH) {
    let mut url = build_center_url(&auth, "/api/host/files/resolve")?;
    url.query_pairs_mut().append_pair("ids", &chunk.join(","));
    let response = attach_auth(client.get(url), &auth)
      .send()
      .await
      .map_err(|err| map_reqwest_error(err, "unconfirmed"))?;
    let body = read_json_response(response).await?;
    if library_id.is_empty() {
      if let Some(lib) = body.get("libraryId").and_then(Value::as_str) {
        library_id = lib.to_string();
      }
    }
    if let Some(items) = body.get("items").and_then(Value::as_array) {
      merged_items.extend(items.iter().cloned());
    }
  }

  Ok(json!({
    "libraryId": library_id,
    "items": merged_items,
  }))
}

#[tauri::command]
pub async fn desktop_files_policy(
  app: AppHandle,
  webview: Webview,
  state: State<'_, CenterFilesState>,
) -> Result<Value, BridgeError> {
  ensure_main_webview(&webview)?;
  let auth = require_center_auth(&app).await?;
  let client = state.client_for(&auth, false)?;
  let url = build_center_url(&auth, "/api/host/files/policy")?;
  let response = attach_auth(client.get(url), &auth)
    .send()
    .await
    .map_err(|err| map_reqwest_error(err, "unconfirmed"))?;
  read_json_response(response).await
}

#[tauri::command]
pub async fn desktop_files_preview(
  app: AppHandle,
  webview: Webview,
  state: State<'_, CenterFilesState>,
  file_id: String,
) -> Result<Value, BridgeError> {
  ensure_main_webview(&webview)?;
  let file_id = file_id.trim();
  if !is_uuid(file_id) {
    return Err(invalid("fileId must be a valid UUID"));
  }
  let auth = require_center_auth(&app).await?;
  let client = state.client_for(&auth, false)?;
  let url = build_center_url(&auth, &format!("/api/host/files/{file_id}/preview"))?;
  let response = attach_auth(client.get(url), &auth)
    .send()
    .await
    .map_err(|err| map_reqwest_error(err, "unconfirmed"))?;

  let status = response.status();
  if status.as_u16() == 415 {
    return Ok(json!({ "kind": "none" }));
  }
  if !status.is_success() {
    let err_bytes = read_response_bounded(response, MAX_ERROR_BODY_BYTES)
      .await
      .unwrap_or_default();
    return Err(map_center_http_error(status, &err_bytes));
  }

  let content_type = response
    .headers()
    .get(reqwest::header::CONTENT_TYPE)
    .and_then(|v| v.to_str().ok())
    .map(|raw| raw.split(';').next().unwrap_or("").trim().to_ascii_lowercase())
    .unwrap_or_default();

  match content_type.as_str() {
    "application/json" => {
      let bytes = read_response_bounded(response, MAX_JSON_RESPONSE_BYTES).await?;
      let body: Value = serde_json::from_slice(&bytes).map_err(|_| {
        BridgeError::new(
          "BAD_RESPONSE",
          "center returned invalid JSON preview response",
          "responded",
        )
      })?;
      if body.get("previewKind").and_then(Value::as_str) == Some("text") {
        let text = body.get("text").and_then(Value::as_str).unwrap_or("");
        let truncated = body.get("truncated").and_then(Value::as_bool).unwrap_or(false);
        Ok(json!({
          "kind": "text",
          "text": text,
          "truncated": truncated,
        }))
      } else {
        Ok(json!({ "kind": "none" }))
      }
    }
    "image/jpeg" | "image/png" => {
      let bytes = read_response_bounded(response, MAX_PREVIEW_IMAGE_BYTES).await?;
      let Some(detected_mime) = detect_safe_preview_image_mime(&bytes) else {
        return Ok(json!({ "kind": "none" }));
      };
      if detected_mime != content_type {
        return Ok(json!({ "kind": "none" }));
      }
      let data_base64 = STANDARD.encode(&bytes);
      Ok(json!({
        "kind": "image",
        "mime": detected_mime,
        "dataBase64": data_base64,
      }))
    }
    _ => Ok(json!({ "kind": "none" })),
  }
}

#[tauri::command]
pub async fn desktop_files_pick_and_upload(
  app: AppHandle,
  webview: Webview,
  state: State<'_, CenterFilesState>,
) -> Result<UploadBatchResult, BridgeError> {
  ensure_main_webview(&webview)?;
  // Verify Center is connected before presenting the native file picker.
  let _ = require_center_auth(&app).await?;

  let app_for_dialog = app.clone();
  let picked = tauri::async_runtime::spawn_blocking(move || {
    let mut dialog = app_for_dialog.dialog().file();
    if let Some(window) = app_for_dialog.get_window("main") {
      dialog = dialog.set_parent(&window);
    }
    dialog.blocking_pick_files()
  })
  .await
  .map_err(|_| BridgeError::new("INTERNAL", "file dialog worker failed", "not-sent"))?;

  let batch_id = state.next_id("pick");
  let Some(file_paths) = picked else {
    return Ok(UploadBatchResult {
      batch_id,
      files: Vec::new(),
      skipped: Vec::new(),
    });
  };
  if file_paths.is_empty() {
    return Ok(UploadBatchResult {
      batch_id,
      files: Vec::new(),
      skipped: Vec::new(),
    });
  }

  let (opened, skipped) = tauri::async_runtime::spawn_blocking(move || {
    let mut local_paths = Vec::with_capacity(file_paths.len());
    let mut initial_skipped = Vec::new();
    for fp in file_paths {
      match fp.into_path() {
        Ok(p) => local_paths.push(p),
        Err(_) => initial_skipped.push("(non-local item)".to_string()),
      }
    }
    let (opened, mut more_skipped) = open_validated_drop_files(&local_paths);
    initial_skipped.append(&mut more_skipped);
    (opened, initial_skipped)
  })
  .await
  .map_err(|_| BridgeError::new("INTERNAL", "failed to inspect selected files", "not-sent"))?;

  if opened.is_empty() {
    return Ok(UploadBatchResult {
      batch_id,
      files: Vec::new(),
      skipped,
    });
  }

  let outcome = upload_opened_batch(&app, opened, skipped, batch_id).await;
  if outcome.files.is_empty() {
    if let Some(err) = outcome.first_error {
      return Err(err);
    }
  }
  Ok(UploadBatchResult {
    batch_id: outcome.batch_id,
    files: outcome.files,
    skipped: outcome.skipped,
  })
}

#[tauri::command]
pub async fn desktop_files_download(
  app: AppHandle,
  webview: Webview,
  state: State<'_, CenterFilesState>,
  file_id: String,
  name: String,
  save_as: Option<bool>,
) -> Result<DownloadResult, BridgeError> {
  ensure_main_webview(&webview)?;
  let file_id = file_id.trim().to_string();
  if !is_uuid(&file_id) {
    return Err(invalid("fileId must be a valid UUID"));
  }
  let safe_name = safe_download_file_name(&name);
  let auth = require_center_auth(&app).await?;
  let client = state.client_for(&auth, true)?;

  let default_downloads_dir = app.path().download_dir().ok();
  let (target_dir, explicit_target): (PathBuf, Option<PathBuf>) = if save_as.unwrap_or(false) {
    let app_for_dialog = app.clone();
    let dialog_name = safe_name.clone();
    let start_dir = default_downloads_dir.clone();
    let chosen = tauri::async_runtime::spawn_blocking(move || {
      let mut dialog = app_for_dialog.dialog().file().set_file_name(&dialog_name);
      if let Some(dir) = start_dir {
        dialog = dialog.set_directory(dir);
      }
      if let Some(window) = app_for_dialog.get_window("main") {
        dialog = dialog.set_parent(&window);
      }
      dialog.blocking_save_file()
    })
    .await
    .map_err(|_| BridgeError::new("INTERNAL", "save dialog worker failed", "not-sent"))?;

    let Some(file_path) = chosen else {
      return Err(BridgeError::new("CANCELLED", "download cancelled", "not-sent"));
    };
    let raw_target = file_path.into_path().map_err(|_| {
      invalid("selected save destination is not a local filesystem path")
    })?;
    if !raw_target.is_absolute() {
      return Err(invalid("selected save path must be absolute"));
    }
    if let Ok(meta) = fs::symlink_metadata(&raw_target) {
      if meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Err(invalid("selected save destination cannot be a directory or symlink"));
      }
      #[cfg(windows)]
      if has_disallowed_windows_attributes(&meta) {
        return Err(invalid("selected save destination is not a regular file path"));
      }
    }
    let parent = raw_target
      .parent()
      .ok_or_else(|| invalid("selected save destination has no parent directory"))?
      .to_path_buf();
    fs::create_dir_all(&parent).map_err(|_| {
      BridgeError::new("STORE_FAILED", "could not prepare save directory", "not-sent")
    })?;
    (parent, Some(raw_target))
  } else {
    let dir = default_downloads_dir.ok_or_else(|| {
      BridgeError::new("STORE_FAILED", "could not resolve OS Downloads directory", "not-sent")
    })?;
    fs::create_dir_all(&dir).map_err(|_| {
      BridgeError::new("STORE_FAILED", "could not prepare Downloads directory", "not-sent")
    })?;
    (dir, None)
  };

  let task_id = state.next_id("dl");
  let (_guard, cancel) = TaskGuard::new(&state, task_id);
  let cancel_fut = cancel.cancelled();
  tokio::pin!(cancel_fut);

  let url = build_center_url(&auth, &format!("/api/host/files/{file_id}/content"))?;
  let send_fut = attach_auth(client.get(url), &auth).send();
  let mut response = tokio::select! {
    biased;
    _ = &mut cancel_fut => {
      return Err(BridgeError::new("CANCELLED", "download cancelled", "not-sent"));
    }
    res = send_fut => res.map_err(|err| map_reqwest_error(err, "unconfirmed"))?,
  };

  let status = response.status();
  if !status.is_success() {
    let err_bytes = read_response_bounded(response, MAX_ERROR_BODY_BYTES)
      .await
      .unwrap_or_default();
    return Err(map_center_http_error(status, &err_bytes));
  }

  let expected_len = response.content_length();
  let expected_sha256 = extract_etag_sha256(response.headers());

  let dir_for_part = target_dir.clone();
  let (part_path, std_part_file) = tauri::async_runtime::spawn_blocking(move || {
    create_exclusive_part_file(&dir_for_part, "dl")
  })
  .await
  .map_err(|_| BridgeError::new("STORE_FAILED", "download file creation failed", "not-sent"))??;

  let mut part_guard = PartFileGuard::new(part_path.clone());
  let mut part_file = tokio::fs::File::from_std(std_part_file);
  let mut hasher = Sha256::new();
  let mut written_bytes: u64 = 0;

  loop {
    let maybe_chunk = tokio::select! {
      biased;
      _ = &mut cancel_fut => {
        drop(part_file);
        return Err(BridgeError::new("CANCELLED", "download cancelled", "unconfirmed"));
      }
      res = response.chunk() => res.map_err(|err| map_reqwest_error(err, "unconfirmed"))?,
    };
    let Some(chunk) = maybe_chunk else {
      break;
    };
    if let Some(expected) = expected_len {
      if written_bytes.saturating_add(chunk.len() as u64) > expected {
        drop(part_file);
        return Err(BridgeError::new(
          "BAD_RESPONSE",
          "downloaded file exceeded Content-Length",
          "responded",
        ));
      }
    }
    hasher.update(&chunk);
    part_file.write_all(&chunk).await.map_err(|_| {
      BridgeError::new("STORE_FAILED", "failed writing downloaded file to disk", "responded")
    })?;
    written_bytes = written_bytes.saturating_add(chunk.len() as u64);
  }

  part_file.flush().await.map_err(|_| {
    BridgeError::new("STORE_FAILED", "failed flushing downloaded file", "responded")
  })?;
  // Close handle completely before hard_link / rename (required on Windows).
  drop(part_file);

  if let Some(expected) = expected_len {
    if written_bytes != expected {
      return Err(BridgeError::new(
        "BAD_RESPONSE",
        "downloaded file size does not match Content-Length",
        "responded",
      ));
    }
  }

  let actual_sha256 = format!("{:x}", hasher.finalize());
  if let Some(expected_sha) = expected_sha256.as_deref() {
    if !actual_sha256.eq_ignore_ascii_case(expected_sha) {
      return Err(BridgeError::new(
        "BAD_RESPONSE",
        "downloaded file checksum does not match center ETag",
        "responded",
      ));
    }
  }

  let part_for_persist = part_path.clone();
  let persisted = tauri::async_runtime::spawn_blocking(move || match explicit_target {
    Some(target_path) => persist_replace(&part_for_persist, &target_path),
    None => persist_non_overwriting(&part_for_persist, &target_dir, &safe_name),
  })
  .await
  .map_err(|_| BridgeError::new("STORE_FAILED", "download persist worker failed", "responded"))??;

  part_guard.disarm();
  let simplified = dunce::simplified(&persisted);
  Ok(DownloadResult {
    saved_path: simplified.to_string_lossy().into_owned(),
    sha256: actual_sha256,
    size_bytes: written_bytes,
  })
}

#[tauri::command]
pub async fn desktop_files_rename(
  app: AppHandle,
  webview: Webview,
  state: State<'_, CenterFilesState>,
  file_id: String,
  name: String,
) -> Result<Value, BridgeError> {
  ensure_main_webview(&webview)?;
  let file_id = file_id.trim();
  if !is_uuid(file_id) {
    return Err(invalid("fileId must be a valid UUID"));
  }
  let validated_name = validate_center_file_name(&name)?;
  let auth = require_center_auth(&app).await?;
  let client = state.client_for(&auth, false)?;
  let url = build_center_url(&auth, &format!("/api/host/files/{file_id}"))?;
  let response = attach_auth(client.patch(url), &auth)
    .json(&json!({ "name": validated_name }))
    .send()
    .await
    .map_err(|err| map_reqwest_error(err, "unconfirmed"))?;
  let body = read_json_response(response).await?;
  Ok(body.get("file").cloned().unwrap_or(body))
}

#[tauri::command]
pub async fn desktop_files_delete(
  app: AppHandle,
  webview: Webview,
  state: State<'_, CenterFilesState>,
  file_id: String,
) -> Result<Value, BridgeError> {
  ensure_main_webview(&webview)?;
  let file_id = file_id.trim();
  if !is_uuid(file_id) {
    return Err(invalid("fileId must be a valid UUID"));
  }
  let auth = require_center_auth(&app).await?;
  let client = state.client_for(&auth, false)?;
  let url = build_center_url(&auth, &format!("/api/host/files/{file_id}"))?;
  let response = attach_auth(client.delete(url), &auth)
    .send()
    .await
    .map_err(|err| map_reqwest_error(err, "unconfirmed"))?;
  read_json_response(response).await
}

#[tauri::command]
pub fn desktop_files_cancel(
  webview: Webview,
  state: State<'_, CenterFilesState>,
  task_id: String,
) -> Result<Value, BridgeError> {
  ensure_main_webview(&webview)?;
  let trimmed = task_id.trim();
  if trimmed.is_empty() || trimmed.len() > 256 {
    return Err(invalid("taskId must be a non-empty string"));
  }
  let cancelled = state.cancel_task(trimmed);
  Ok(json!({ "cancelled": cancelled }))
}

#[tauri::command]
pub fn desktop_files_set_main_drop_zone(
  webview: Webview,
  state: State<'_, CenterFilesState>,
  active: bool,
  target: Option<MainDropTarget>,
  rects: Option<Vec<LogicalDropRect>>,
) -> Result<(), BridgeError> {
  ensure_main_webview(&webview)?;
  let valid_rects: Vec<LogicalDropRect> = rects
    .unwrap_or_default()
    .into_iter()
    .filter(|r| {
      r.x.is_finite()
        && r.y.is_finite()
        && r.width.is_finite()
        && r.height.is_finite()
        && r.width > 1.0
        && r.height > 1.0
    })
    .take(MAX_MAIN_DROP_RECTS)
    .collect();

  let effective_active = active && !valid_rects.is_empty();
  let mut dz = state.main_drop_zone.lock().unwrap_or_else(|e| e.into_inner());
  let next_target = target.unwrap_or(MainDropTarget::Files);
  if !effective_active || dz.target != next_target {
    dz.hovered = false;
  }
  dz.active = effective_active;
  dz.target = next_target;
  dz.rects = if effective_active { valid_rects } else { Vec::new() };
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;
  use reqwest::header::{HeaderMap, HeaderValue, ETAG};

  #[test]
  fn uuid_validation_accepts_standard_and_rejects_malformed() {
    assert!(is_uuid("123e4567-e89b-12d3-a456-426614174000"));
    assert!(is_uuid("ABCDEF01-2345-6789-abcd-ef0123456789"));
    assert!(!is_uuid(""));
    assert!(!is_uuid("123e4567e89b12d3a456426614174000"));
    assert!(!is_uuid("123e4567-e89b-12d3-a456-42661417400z"));
    assert!(!is_uuid("../etc/passwd"));
  }

  #[test]
  fn validate_center_file_name_enforces_safety_rules() {
    assert_eq!(validate_center_file_name("季度报告 Q3.pdf").unwrap(), "季度报告 Q3.pdf");
    assert!(validate_center_file_name("").is_err());
    assert!(validate_center_file_name("   ").is_err());
    assert!(validate_center_file_name(".").is_err());
    assert!(validate_center_file_name("..").is_err());
    assert!(validate_center_file_name("a/b.txt").is_err());
    assert!(validate_center_file_name("a\\b.txt").is_err());
    assert!(validate_center_file_name("bad\x00name.txt").is_err());
    assert!(validate_center_file_name("bad\nname.txt").is_err());
    assert!(validate_center_file_name("evil\u{202E}fdp.exe").is_err());
    assert!(validate_center_file_name("evil\u{2066}name.txt").is_err());
    assert!(validate_center_file_name(&"a".repeat(256)).is_err());
    assert!(validate_center_file_name(&"a".repeat(255)).is_ok());
  }

  #[test]
  fn safe_download_file_name_sanitizes_reserved_and_unsafe_names() {
    assert_eq!(safe_download_file_name("CON"), "_CON");
    assert_eq!(safe_download_file_name("nul.txt"), "_nul.txt");
    assert_eq!(safe_download_file_name("COM1.pdf"), "_COM1.pdf");
    assert_eq!(safe_download_file_name("report.pdf... "), "report.pdf");
    assert_eq!(safe_download_file_name("a/b:c*d?e.txt"), "a_b_c_d_e.txt");
    assert_eq!(safe_download_file_name("..."), "download");
    assert_eq!(safe_download_file_name(".."), "download");
  }

  #[test]
  fn dedup_candidate_name_inserts_counter_before_extension() {
    assert_eq!(dedup_candidate_name("foo.pdf", 0), "foo.pdf");
    assert_eq!(dedup_candidate_name("foo.pdf", 1), "foo (1).pdf");
    assert_eq!(dedup_candidate_name("foo.pdf", 2), "foo (2).pdf");
    assert_eq!(dedup_candidate_name("README", 1), "README (1)");
    assert_eq!(dedup_candidate_name(".env", 1), ".env (1)");
  }

  #[test]
  fn extract_etag_sha256_parses_quoted_and_weak_etags() {
    let sha = "a".repeat(64);
    let mut headers = HeaderMap::new();
    headers.insert(ETAG, HeaderValue::from_str(&format!("\"{sha}\"")).unwrap());
    assert_eq!(extract_etag_sha256(&headers).as_deref(), Some(sha.as_str()));

    headers.insert(ETAG, HeaderValue::from_str(&format!("W/\"{}\"", "B".repeat(64))).unwrap());
    assert_eq!(
      extract_etag_sha256(&headers).as_deref(),
      Some("b".repeat(64).as_str())
    );

    headers.insert(ETAG, HeaderValue::from_static("\"not-a-sha\""));
    assert_eq!(extract_etag_sha256(&headers), None);
  }

  #[test]
  fn point_hits_drop_rects_rejects_empty_outside_and_non_finite() {
    assert!(!point_hits_drop_rects(10.0, 10.0, &[]));
    let rects = vec![
      LogicalDropRect { x: 100.0, y: 200.0, width: 300.0, height: 150.0 },
      LogicalDropRect { x: 0.0, y: 0.0, width: 0.5, height: 100.0 },
    ];
    assert!(point_hits_drop_rects(150.0, 250.0, &rects));
    assert!(!point_hits_drop_rects(50.0, 250.0, &rects));
    assert!(!point_hits_drop_rects(0.2, 50.0, &rects));
    assert!(!point_hits_drop_rects(f64::NAN, 250.0, &rects));
  }

  #[test]
  fn open_validated_drop_files_skips_directories_and_opens_regular_files() {
    let dir = tempfile::tempdir().unwrap();
    let sub = dir.path().join("folder");
    fs::create_dir(&sub).unwrap();
    let file_path = dir.path().join("hello.txt");
    fs::write(&file_path, b"hello world").unwrap();

    let (opened, skipped) = open_validated_drop_files(&[sub, file_path]);
    assert_eq!(opened.len(), 1);
    assert_eq!(opened[0].name, "hello.txt");
    assert_eq!(opened[0].size_bytes, 11);
    assert_eq!(skipped, vec!["folder".to_string()]);
  }

  #[test]
  fn persist_non_overwriting_deduplicates_without_clobbering() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("report.pdf"), b"existing-0").unwrap();
    fs::write(dir.path().join("report (1).pdf"), b"existing-1").unwrap();

    let part = dir.path().join(".pibot-test.part");
    fs::write(&part, b"fresh-download").unwrap();

    let saved = persist_non_overwriting(&part, dir.path(), "report.pdf").unwrap();
    assert_eq!(saved.file_name().and_then(|n| n.to_str()), Some("report (2).pdf"));
    assert_eq!(fs::read(&saved).unwrap(), b"fresh-download");
    assert_eq!(fs::read(dir.path().join("report.pdf")).unwrap(), b"existing-0");
    assert_eq!(fs::read(dir.path().join("report (1).pdf")).unwrap(), b"existing-1");
    assert!(!part.exists());
  }

  #[test]
  fn map_center_http_error_preserves_domain_error_codes() {
    let body = br#"{"error":{"code":"FILE_QUOTA_EXCEEDED","message":"quota full"}}"#;
    let err = map_center_http_error(reqwest::StatusCode::INSUFFICIENT_STORAGE, body);
    assert_eq!(err.code, "FILE_QUOTA_EXCEEDED");
    assert_eq!(err.message, "quota full");
    assert_eq!(err.outcome, "responded");

    let fallback = map_center_http_error(reqwest::StatusCode::PAYLOAD_TOO_LARGE, b"");
    assert_eq!(fallback.code, "FILE_TOO_LARGE");
    assert_eq!(fallback.outcome, "responded");
  }
}
