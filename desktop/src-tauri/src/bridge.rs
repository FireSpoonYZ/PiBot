use std::{
  collections::{HashMap, VecDeque},
  fs,
  io::{BufRead, BufReader, Write},
  path::{Path, PathBuf},
  process::{Child, ChildStdin, ChildStdout, Command, Stdio},
  sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc::{self, SyncSender},
  },
  thread,
  time::{Duration, Instant},
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tauri::{AppHandle, Emitter, Manager, ipc::Channel, utils::platform};
use tokio::sync::oneshot;

const MAX_LINE_BYTES: usize = 40 * 1024 * 1024;
const MAX_OBSERVERS: usize = 8;
const MAX_SCOPE_OBSERVERS: usize = 32;
const WRITER_QUEUE_CAP: usize = 16;
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(30);
/// Nested long RPCs: Hindsight memory calls and one manual compaction wait on a model/backend request.
const MEMORY_RESPONSE_TIMEOUT: Duration = Duration::from_secs(150);
/// Exact long control methods carried inside the generic `call` broker op.
const MEMORY_METHODS: &[&str] = &[
  "memoryStatus",
  "recallMemory",
  "reflectMemory",
  "retainMemory",
  "getMemory",
  "getMemorySource",
  "correctMemory",
  "retryMemory",
  "compact",
  "vaultControl",
  "browserControl",
];
const MAX_OBSERVER_FRAME_FIFO: usize = 8;
const MAX_OBSERVER_FIFO_BYTES: usize = 80 * 1024 * 1024;
const OBSERVE_ACK_OP: &str = "observe_ack";
const CENTER_EVENT_CLIENT_RELEASE_PUBLISHED: &str = "client-release-published";
const DESKTOP_CLIENT_RELEASE_PUBLISHED_EVENT: &str = "desktop-client-release-published";
const CENTER_EVENT_FILES_CHANGED: &str = "files-changed";
const DESKTOP_FILES_CHANGED_EVENT: &str = "pibot:files-changed";
/// Payload-free Center change notifications forwarded to the main window by
/// explicit name only; anything not listed here is dropped.
const CENTER_CHANGE_EVENT_FORWARDS: &[(&str, &str)] = &[
  ("tasks-changed", "pibot:tasks-changed"),
  ("bot-directory-changed", "pibot:bot-directory-changed"),
  ("capabilities", "pibot:center-capabilities"),
];
const SIDECAR_NAME: &str = "pibot-node";
const CLIENT_SCRIPT_NAME: &str = "desktop-client.mjs";

const PUBLIC_OPERATIONS: &[&str] = &[
  "center_connect",
  "center_status",
  "center_disconnect",
  "center_store",
  "center_owner_session",
  "center_owner_login",
  "center_admin_request",
  "center_qr_login_approve",
  "center_reading_sync",
  "center_model_picker_get",
  "center_model_star_set",
  "center_bot_model_get",
  "center_bot_model_set",
  "center_bot_avatar_get",
  "center_bot_avatar_set",
  "center_bot_cwd_get",
  "center_bot_cwd_set",
  "center_bot_presets_get",
  "center_bot_capabilities_get",
  "center_bot_capability_set",
  "center_runtime_status",
  "connect",
  "disconnect",
  "status",
  "devices",
  "bot_directory",
  "bot_sync",
  "global_tasks",
  "global_task_changes",
  "rename_device",
  "call",
  "shower_send",
  "browser_egress_open",
  "browser_egress_close",
  "settings_get",
  "settings_set",
  "service_status",
  "pending_enqueue",
  "pending_get",
  "pending_list",
  "pending_send",
  "pending_reconcile",
  "pending_cancel",
  "ui_get",
  "ui_set",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DesktopRequestInput {
  pub op: String,
  #[serde(default = "empty_object")]
  pub params: Value,
}

fn empty_object() -> Value {
  Value::Object(Map::new())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopObserveAck {
  pub observation_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PickedFileRef {
  pub name: String,
  pub path: String,
  pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgeError {
  pub code: String,
  pub message: String,
  pub outcome: String,
}

impl BridgeError {
  pub fn new(code: &str, message: impl Into<String>, outcome: &str) -> Self {
    Self {
      code: normalize_error_code(code),
      message: message.into(),
      outcome: normalize_outcome(outcome),
    }
  }
}

fn normalize_error_code(code: &str) -> String {
  let trimmed = code.trim();
  if trimmed.is_empty() {
    "INTERNAL".to_string()
  } else {
    trimmed.to_string()
  }
}

fn normalize_outcome(outcome: &str) -> String {
  match outcome {
    "not-sent" | "unconfirmed" | "responded" => outcome.to_string(),
    _ => "unconfirmed".to_string(),
  }
}

struct PendingEntry {
  written: Arc<AtomicBool>,
  tx: Option<oneshot::Sender<Result<Value, BridgeError>>>,
}

struct WriteJob {
  id: String,
  line: Vec<u8>,
  written: Arc<AtomicBool>,
  write_ack: Option<oneshot::Sender<Result<(), BridgeError>>>,
}

struct ObserverFrame {
  frame: Value,
  bytes: usize,
  terminal: bool,
}

struct InflightObservationEvent {
  delivery_id: String,
  terminal: bool,
  bytes: usize,
}

#[derive(PartialEq)]
enum ObserverKind { Connection, Scope, Shower, Chat }

struct ObserverState {
  kind: ObserverKind,
  channel: Channel<Value>,
  fifo: VecDeque<ObserverFrame>,
  fifo_bytes: usize,
  in_flight: Option<InflightObservationEvent>,
  generation: u64,
  instance_nonce: u64,
  next_delivery_seq: u64,
}

impl ObserverState {
  fn new(
    channel: Channel<Value>,
    generation: u64,
    instance_nonce: u64,
    kind: ObserverKind,
  ) -> Self {
    Self {
      kind,
      channel,
      fifo: VecDeque::new(),
      fifo_bytes: 0,
      in_flight: None,
      generation,
      instance_nonce,
      next_delivery_seq: 1,
    }
  }

  fn enqueue(&mut self, frame: Value, terminal: bool) -> Result<(), BridgeError> {
    let in_flight_bytes = self.in_flight.as_ref().map_or(0, |inf| inf.bytes);
    // Keep dependent H.264 frames in order. A new IDR or JPEG supersedes the
    // queued pictures but not input errors or the frame awaiting a local ACK.
    let picture = |event: &Value| event["frame"]["type"] == "shower-frame";
    if picture(&frame) && frame["frame"]["frame"]["key"] == true {
      self.fifo.retain(|entry| !picture(&entry.frame));
      self.fifo_bytes = self.fifo.iter().map(|entry| entry.bytes).sum();
    }
    if !terminal {
      if let Some(tail) = self.fifo.back_mut().filter(|tail| !tail.terminal) {
        if let Some(merged_frame) = try_coalesce_primary_event(&tail.frame, &frame) {
          let merged_bytes = serde_json::to_vec(&merged_frame)
            .map_err(|_| {
              BridgeError::new(
                "INVALID_JSON",
                "failed to serialize observation frame",
                "unconfirmed",
              )
            })?
            .len();
          let next_fifo_bytes = self
            .fifo_bytes
            .checked_sub(tail.bytes)
            .and_then(|v| v.checked_add(merged_bytes))
            .unwrap_or(usize::MAX);
          if next_fifo_bytes.saturating_add(in_flight_bytes) > MAX_OBSERVER_FIFO_BYTES {
            return Err(BridgeError::new(
              "OBSERVER_OVERFLOW",
              "observation event queue bounds exceeded",
              "unconfirmed",
            ));
          }
          tail.frame = merged_frame;
          tail.bytes = merged_bytes;
          self.fifo_bytes = next_fifo_bytes;
          return Ok(());
        }
      }
    }

    let bytes = serde_json::to_vec(&frame)
      .map_err(|_| {
        BridgeError::new("INVALID_JSON", "failed to serialize observation frame", "unconfirmed")
      })?
      .len();
    let in_flight_frames = usize::from(self.in_flight.is_some());
    // A picture gap asks for a refresh instead of disconnecting the viewer.
    if picture(&frame) && self.fifo.len() + in_flight_frames >= MAX_OBSERVER_FRAME_FIFO - 1 {
      return Ok(());
    }
    if self.fifo.len() + in_flight_frames >= MAX_OBSERVER_FRAME_FIFO
      || self.fifo_bytes.saturating_add(in_flight_bytes).saturating_add(bytes)
        > MAX_OBSERVER_FIFO_BYTES
    {
      return Err(BridgeError::new(
        "OBSERVER_OVERFLOW",
        "observation event queue bounds exceeded",
        "unconfirmed",
      ));
    }
    self.fifo.push_back(ObserverFrame { frame, bytes, terminal });
    self.fifo_bytes += bytes;
    Ok(())
  }
}

enum PrimaryFrameKind<'a> {
  Snapshot,
  Update(&'a Map<String, Value>),
}

struct PrimaryEventMeta<'a> {
  observation_id: &'a str,
  bot_id: &'a str,
  conversation_id: &'a str,
  sequence: u64,
  kind: PrimaryFrameKind<'a>,
}

fn parse_primary_event(event: &Value) -> Option<PrimaryEventMeta<'_>> {
  let outer = event.as_object()?;
  if outer.get("type").and_then(Value::as_str) != Some("event") || outer.contains_key("error") {
    return None;
  }
  let observation_id = outer
    .get("observationId")
    .and_then(Value::as_str)
    .filter(|s| !s.trim().is_empty())?;
  let inner = outer.get("frame").and_then(Value::as_object)?;
  if inner.contains_key("scopeId") {
    return None;
  }
  let bot_id = inner
    .get("botId")
    .and_then(Value::as_str)
    .filter(|s| !s.trim().is_empty())?;
  let conversation_id = inner
    .get("conversationId")
    .and_then(Value::as_str)
    .filter(|s| !s.trim().is_empty())?;
  let sequence = inner.get("sequence").and_then(Value::as_u64)?;
  let kind = match inner.get("type").and_then(Value::as_str)? {
    "snapshot" => {
      inner.get("state").and_then(Value::as_object)?;
      PrimaryFrameKind::Snapshot
    }
    "update" => {
      let changes = inner.get("changes").and_then(Value::as_object)?;
      PrimaryFrameKind::Update(changes)
    }
    _ => return None,
  };
  Some(PrimaryEventMeta {
    observation_id,
    bot_id,
    conversation_id,
    sequence,
    kind,
  })
}

fn try_coalesce_primary_event(tail_event: &Value, incoming_event: &Value) -> Option<Value> {
  let tail = parse_primary_event(tail_event)?;
  let incoming = parse_primary_event(incoming_event)?;
  if tail.observation_id != incoming.observation_id
    || tail.bot_id != incoming.bot_id
    || tail.conversation_id != incoming.conversation_id
  {
    return None;
  }

  match (tail.kind, incoming.kind) {
    (PrimaryFrameKind::Snapshot | PrimaryFrameKind::Update(_), PrimaryFrameKind::Snapshot) => {
      Some(incoming_event.clone())
    }
    (PrimaryFrameKind::Snapshot, PrimaryFrameKind::Update(incoming_changes)) => {
      let mut merged = tail_event.clone();
      let merged_frame = merged.get_mut("frame").and_then(Value::as_object_mut)?;
      let merged_state = merged_frame.get_mut("state").and_then(Value::as_object_mut)?;
      for (k, v) in incoming_changes {
        merged_state.insert(k.clone(), v.clone());
      }
      merged_frame.insert("sequence".to_string(), Value::from(incoming.sequence));
      Some(merged)
    }
    (PrimaryFrameKind::Update(_), PrimaryFrameKind::Update(incoming_changes)) => {
      let mut merged = tail_event.clone();
      let merged_frame = merged.get_mut("frame").and_then(Value::as_object_mut)?;
      let merged_changes = merged_frame.get_mut("changes").and_then(Value::as_object_mut)?;
      for (k, v) in incoming_changes {
        merged_changes.insert(k.clone(), v.clone());
      }
      merged_frame.insert("sequence".to_string(), Value::from(incoming.sequence));
      Some(merged)
    }
  }
}

struct SessionState {
  generation: u64,
  ready: bool,
  closing: bool,
  failed: Option<BridgeError>,
  child: Arc<Mutex<Option<Child>>>,
  writer_tx: Option<SyncSender<WriteJob>>,
  pending: HashMap<String, PendingEntry>,
  observers: HashMap<String, ObserverState>,
}

impl SessionState {
  fn is_healthy(&self) -> bool {
    !self.closing && self.failed.is_none() && self.writer_tx.is_some()
  }

  // A spawned session only becomes ready after the init handshake; public
  // requests must not run against a session that is still initializing.
  fn is_ready(&self) -> bool {
    self.ready && self.is_healthy()
  }
}

#[derive(Clone)]
pub struct DesktopBridge {
  inner: Arc<BridgeInner>,
}

struct BridgeInner {
  next_generation: AtomicU64,
  next_request_seq: AtomicU64,
  next_observer_nonce: AtomicU64,
  shutting_down: AtomicBool,
  spawn_lock: tokio::sync::Mutex<()>,
  launch_gate: Mutex<()>,
  session: Mutex<Option<Arc<Mutex<SessionState>>>>,
}

impl Default for DesktopBridge {
  fn default() -> Self {
    Self::new()
  }
}

impl DesktopBridge {
  pub fn new() -> Self {
    Self {
      inner: Arc::new(BridgeInner {
        next_generation: AtomicU64::new(1),
        next_request_seq: AtomicU64::new(1),
        next_observer_nonce: AtomicU64::new(1),
        shutting_down: AtomicBool::new(false),
        spawn_lock: tokio::sync::Mutex::new(()),
        launch_gate: Mutex::new(()),
        session: Mutex::new(None),
      }),
    }
  }

  pub async fn request(
    &self,
    app: &AppHandle,
    op: &str,
    params: Value,
  ) -> Result<Value, BridgeError> {
    if op == OBSERVE_ACK_OP {
      // Local-only flow-control ack; never forwarded to the Node child.
      return self.handle_observe_ack(params);
    }
    if !is_public_operation(op) {
      return Err(BridgeError::new(
        "INVALID_ARGUMENT",
        "unsupported desktop broker operation",
        "not-sent",
      ));
    }
    if !params.is_object() {
      return Err(BridgeError::new(
        "INVALID_ARGUMENT",
        "request params must be a JSON object",
        "not-sent",
      ));
    }
    let session = self.ensure_session(app).await?;
    self.dispatch_request(&session, op, params).await
  }

  pub(crate) async fn request_with_session_generation(
    &self,
    app: &AppHandle,
    op: &str,
  ) -> Result<(u64, Value), BridgeError> {
    let session = self.ensure_session(app).await?;
    let generation = session.lock().unwrap().generation;
    let result = self.dispatch_request(&session, op, json!({})).await?;
    Ok((generation, result))
  }

  pub(crate) async fn register_browser_route(&self, app: &AppHandle, params: Value) -> Result<Value, BridgeError> {
    let session = self.ensure_session(app).await?;
    self.dispatch_request(&session, "browser_local_route", params).await
  }

  pub(crate) async fn notify_browser_window_close(&self) {
    if let Some(session) = self.current_healthy_session() {
      // Closing a window must neither start a broker nor wait on the network.
      let _ = tokio::time::timeout(
        Duration::from_secs(1),
        self.dispatch_request(&session, "browser_window_close", json!({})),
      ).await;
    }
  }

  pub async fn observe(
    &self,
    app: &AppHandle,
    observation_id: String,
    target_device_id: String,
    target: Value,
    on_event: Channel<Value>,
  ) -> Result<DesktopObserveAck, BridgeError> {
    validate_non_empty_id(&observation_id, "observationId")?;
    validate_non_empty_id(&target_device_id, "targetDeviceId")?;
    if !target.is_object() {
      return Err(BridgeError::new(
        "INVALID_ARGUMENT",
        "observe target must be a JSON object",
        "not-sent",
      ));
    }

    let kind = match target.get("kind").and_then(Value::as_str) {
      Some("connection") => ObserverKind::Connection,
      Some("scopes") => ObserverKind::Scope,
      Some("shower") => ObserverKind::Shower,
      _ => ObserverKind::Chat,
    };
    let session = self.ensure_session(app).await?;
    {
      let mut guard = session.lock().unwrap();
      if !guard.is_ready() {
        return Err(
          guard
            .failed
            .clone()
            .unwrap_or_else(|| BridgeError::new("DISCONNECTED", "desktop client unavailable", "not-sent")),
        );
      }
      if guard.observers.contains_key(&observation_id) {
        return Err(BridgeError::new(
          "INVALID_ARGUMENT",
          "duplicate observationId",
          "not-sent",
        ));
      }
      let count = guard.observers.values().filter(|o| o.kind == kind).count();
      let at_limit = match kind {
        ObserverKind::Connection => count != 0,
        ObserverKind::Scope => count >= MAX_SCOPE_OBSERVERS,
        ObserverKind::Chat => count >= MAX_OBSERVERS,
        ObserverKind::Shower => false,
      };
      if at_limit {
        return Err(BridgeError::new(
          "RPC_BUSY",
          "maximum active observations reached",
          "not-sent",
        ));
      }
      // Install event routing before dispatching observe so initial snapshots cannot be lost.
      // Allocate a unique observer nonce so deliveryIds stay unique across
      // observer instances and session replacements (late ack can never match
      // a different observer's in-flight frame).
      let instance_nonce = self.inner.next_observer_nonce.fetch_add(1, Ordering::SeqCst);
      // Capture generation into a local before the insert so the MutexGuard's
      // DerefMut borrow is not active while reading a field from the same guard.
      let session_generation = guard.generation;
      guard.observers.insert(
        observation_id.clone(),
        ObserverState::new(on_event, session_generation, instance_nonce, kind),
      );
    }

    let params = json!({
      "observationId": observation_id,
      "targetDeviceId": target_device_id,
      "target": target,
    });

    match self.dispatch_request(&session, "observe", params).await {
      Ok(_) => Ok(DesktopObserveAck { observation_id }),
      Err(err) => {
        let mut guard = session.lock().unwrap();
        guard.observers.remove(&observation_id);
        Err(err)
      }
    }
  }

  pub async fn unobserve(
    &self,
    _app: &AppHandle,
    observation_id: String,
  ) -> Result<(), BridgeError> {
    validate_non_empty_id(&observation_id, "observationId")?;
    let maybe_session = { self.inner.session.lock().unwrap().clone() };
    let Some(session) = maybe_session else {
      return Ok(());
    };
    {
      let mut guard = session.lock().unwrap();
      guard.observers.remove(&observation_id);
      if !guard.is_ready() {
        return Ok(());
      }
    }
    let params = json!({ "observationId": observation_id });
    match self.dispatch_request(&session, "unobserve", params).await {
      Ok(_) => Ok(()),
      Err(err) if err.code == "DISCONNECTED" || err.code == "NOT_CONNECTED" => Ok(()),
      Err(err) => Err(err),
    }
  }

  /// The main webview's document owns every observer Channel; once it is
  /// replaced they are all dead. Drop the entries so the fresh page can
  /// observe, then best-effort revoke each sidecar observation. The session
  /// and its broker/center connections stay alive.
  pub fn evict_page_observers(&self) {
    let maybe_session = { self.inner.session.lock().unwrap().clone() };
    let Some(session) = maybe_session else {
      return;
    };
    let (ids, ready) = {
      let mut guard = session.lock().unwrap();
      let stale = std::mem::take(&mut guard.observers);
      (stale.into_keys().collect::<Vec<String>>(), guard.is_ready())
    };
    if ids.is_empty() || !ready {
      return;
    }
    let bridge = self.clone();
    tauri::async_runtime::spawn(async move {
      for observation_id in ids {
        let params = json!({ "observationId": observation_id });
        match bridge.dispatch_request(&session, "unobserve", params).await {
          Ok(_) => {}
          // Session gone mid-drain: the remaining revokes are moot.
          Err(err) if err.code == "DISCONNECTED" || err.code == "NOT_CONNECTED" => break,
          Err(_) => {}
        }
      }
    });
  }

  // Local-only flow-control ack for observation delivery. Idempotent; never
  // spawns or forwards to the Node child. Returns {acknowledged:boolean}.
  fn handle_observe_ack(&self, params: Value) -> Result<Value, BridgeError> {
    let obj = params.as_object().ok_or_else(|| {
      BridgeError::new("INVALID_ARGUMENT", "observe_ack params must be a JSON object", "not-sent")
    })?;
    // Strict schema: no extra fields are accepted.
    for key in obj.keys() {
      if key != "observationId" && key != "deliveryId" {
        return Err(BridgeError::new(
          "INVALID_ARGUMENT",
          format!("observe_ack unexpected field: {}", key),
          "not-sent",
        ));
      }
    }
    let observation_id = obj.get("observationId").and_then(Value::as_str).ok_or_else(|| {
      BridgeError::new("INVALID_ARGUMENT", "observe_ack missing observationId", "not-sent")
    })?;
    let delivery_id = obj.get("deliveryId").and_then(Value::as_str).ok_or_else(|| {
      BridgeError::new("INVALID_ARGUMENT", "observe_ack missing deliveryId", "not-sent")
    })?;
    validate_non_empty_id(observation_id, "observationId")?;
    if delivery_id.trim().is_empty() || delivery_id.len() > 256 {
      return Err(BridgeError::new(
        "INVALID_ARGUMENT",
        "deliveryId must be a non-empty string of at most 256 bytes",
        "not-sent",
      ));
    }

    let maybe_session = { self.inner.session.lock().unwrap().clone() };
    let Some(session) = maybe_session else {
      return Ok(json!({ "acknowledged": false }));
    };

    let mut acknowledged = false;
    let mut terminal = false;
    {
      let mut guard = session.lock().unwrap();
      let Some(state) = guard.observers.get_mut(observation_id) else {
        return Ok(json!({ "acknowledged": false }));
      };
      match state.in_flight.as_ref() {
        Some(inf) if inf.delivery_id == delivery_id => {
          acknowledged = true;
          terminal = inf.terminal;
          state.in_flight = None;
        }
        _ => { /* stale/late/unknown deliveryId: idempotent no-op */ }
      }
      if terminal {
        guard.observers.remove(observation_id);
      }
    }
    if acknowledged && !terminal {
      // Advance the bounded FIFO now that the previous event is acked.
      if pump_observation_channel(&session, observation_id).is_err() {
        drop_failed_observer(&self.inner, &session, observation_id, None);
      }
    }
    Ok(json!({ "acknowledged": acknowledged }))
  }

  pub fn shutdown(&self) {
    // Take the launch gate so spawn/publish cannot race between the shutdown
    // check and session publication; release it before tearing down so the
    // teardown child mutex is never held while waiting on the gate.
    let _gate = self.inner.launch_gate.lock().unwrap();
    self.inner.shutting_down.store(true, Ordering::SeqCst);
    let session = { self.inner.session.lock().unwrap().take() };
    drop(_gate);
    if let Some(session) = session {
      teardown_session(
        &self.inner,
        &session,
        BridgeError::new("DISCONNECTED", "desktop application shutting down", "unconfirmed"),
      );
    }
  }

  async fn ensure_session(&self, app: &AppHandle) -> Result<Arc<Mutex<SessionState>>, BridgeError> {
    if self.inner.shutting_down.load(Ordering::SeqCst) {
      return Err(BridgeError::new(
        "DISCONNECTED",
        "desktop bridge is shutting down",
        "not-sent",
      ));
    }

    if let Some(existing) = self.current_healthy_session() {
      return Ok(existing);
    }

    let _guard = self.inner.spawn_lock.lock().await;
    if self.inner.shutting_down.load(Ordering::SeqCst) {
      return Err(BridgeError::new(
        "DISCONNECTED",
        "desktop bridge is shutting down",
        "not-sent",
      ));
    }
    if let Some(existing) = self.current_healthy_session() {
      return Ok(existing);
    }

    // The launch gate makes the shutdown check + spawn + publish atomic, so a
    // concurrent shutdown cannot observe None between spawn and publish. The
    // lock lives only inside this lexical block; init is awaited after the
    // gate is released.
    let (session, data_root_str) = {
      let _launch = self.inner.launch_gate.lock().unwrap();
      if self.inner.shutting_down.load(Ordering::SeqCst) {
        return Err(BridgeError::new(
          "DISCONNECTED",
          "desktop bridge is shutting down",
          "not-sent",
        ));
      }

      let stale = { self.inner.session.lock().unwrap().take() };
      if let Some(old) = stale {
        teardown_session(
          &self.inner,
          &old,
          BridgeError::new("DISCONNECTED", "replacing terminated client session", "unconfirmed"),
        );
      }

      let data_root_str = resolve_client_data_root(app)?;
      let generation = self.inner.next_generation.fetch_add(1, Ordering::SeqCst);
      let session = spawn_supervised_session(Arc::clone(&self.inner), app, generation, &data_root_str)?;

      {
        let mut slot = self.inner.session.lock().unwrap();
        *slot = Some(Arc::clone(&session));
      }
      (session, data_root_str)
    };

    let init_params = json!({
      "dataRoot": data_root_str,
    });

    if let Err(err) = self.dispatch_request(&session, "init", init_params).await {
      teardown_session(&self.inner, &session, err.clone());
      return Err(err);
    }

    // Post-init publication check: mark ready only if the session is still the
    // published one and the bridge is not shutting down.
    let shutting_down = self.inner.shutting_down.load(Ordering::SeqCst);
    {
      let slot = self.inner.session.lock().unwrap();
      let still_published = match slot.as_ref() {
        Some(active) => Arc::ptr_eq(active, &session),
        None => false,
      };
      if shutting_down || !still_published {
        drop(slot);
        teardown_session(
          &self.inner,
          &session,
          BridgeError::new("DISCONNECTED", "desktop bridge is shutting down", "unconfirmed"),
        );
        return Err(BridgeError::new(
          "DISCONNECTED",
          "desktop bridge is shutting down",
          "not-sent",
        ));
      }
      session.lock().unwrap().ready = true;
    }
    Ok(session)
  }

  fn current_healthy_session(&self) -> Option<Arc<Mutex<SessionState>>> {
    let slot = self.inner.session.lock().unwrap();
    let session = slot.as_ref()?;
    let guard = session.lock().unwrap();
    if guard.is_ready() {
      Some(Arc::clone(session))
    } else {
      None
    }
  }

  async fn dispatch_request(
    &self,
    session: &Arc<Mutex<SessionState>>,
    op: &str,
    params: Value,
  ) -> Result<Value, BridgeError> {
    let req_seq = self.inner.next_request_seq.fetch_add(1, Ordering::SeqCst);
    let generation = {
      let guard = session.lock().unwrap();
      guard.generation
    };
    let request_id = format!("req-{generation}-{req_seq}");
    let deadline = response_timeout(op, &params);

    let payload = json!({
      "type": "request",
      "id": request_id,
      "op": op,
      "params": params,
    });
    let mut bytes = serde_json::to_vec(&payload).map_err(|_| {
      BridgeError::new(
        "INVALID_JSON",
        "failed to serialize broker request",
        "not-sent",
      )
    })?;
    if bytes.len() > MAX_LINE_BYTES {
      return Err(BridgeError::new(
        "REQUEST_TOO_LARGE",
        "broker request exceeds 40 MiB line cap",
        "not-sent",
      ));
    }
    bytes.push(b'\n');

    let written = Arc::new(AtomicBool::new(false));
    let (resp_tx, resp_rx) = oneshot::channel();
    let (write_ack_tx, write_ack_rx) = oneshot::channel();

    let job = WriteJob {
      id: request_id.clone(),
      line: bytes,
      written: Arc::clone(&written),
      write_ack: Some(write_ack_tx),
    };

    // Publish the pending entry and enqueue the job atomically under the session
    // lock so a concurrent teardown can neither strand the job nor misreport
    // backpressure on a session that just closed.
    {
      let mut guard = session.lock().unwrap();
      if !guard.is_healthy() {
        return Err(
          guard
            .failed
            .clone()
            .unwrap_or_else(|| BridgeError::new("DISCONNECTED", "desktop client unavailable", "not-sent")),
        );
      }
      let Some(writer_tx) = guard.writer_tx.clone() else {
        return Err(BridgeError::new(
          "DISCONNECTED",
          "desktop client stdin closed",
          "not-sent",
        ));
      };
      guard.pending.insert(
        request_id.clone(),
        PendingEntry {
          written: Arc::clone(&written),
          tx: Some(resp_tx),
        },
      );
      if writer_tx.try_send(job).is_err() {
        guard.pending.remove(&request_id);
        return Err(BridgeError::new(
          "BACKPRESSURE",
          "desktop client writer queue is full",
          "not-sent",
        ));
      }
    }

    match tokio::time::timeout(WRITE_TIMEOUT, write_ack_rx).await {
      Ok(Ok(Ok(()))) => {}
      Ok(Ok(Err(err))) => {
        teardown_session(&self.inner, session, err.clone());
        return Err(err);
      }
      Ok(Err(_)) | Err(_) => {
        // Removing the pending entry and reading `written` happen under the same
        // lock as the writer's claim, so a revoked queued job that was never
        // sent cannot be reported as sent (not-sent vs unconfirmed).
        let outcome = {
          let mut guard = session.lock().unwrap();
          guard.pending.remove(&request_id);
          if written.load(Ordering::SeqCst) {
            "unconfirmed"
          } else {
            "not-sent"
          }
        };
        let err = BridgeError::new("TIMEOUT", "broker request write timed out", outcome);
        teardown_session(&self.inner, session, err.clone());
        return Err(err);
      }
    }

    match tokio::time::timeout(deadline, resp_rx).await {
      Ok(Ok(result)) => result,
      Ok(Err(_)) => {
        let outcome = if written.load(Ordering::SeqCst) {
          "unconfirmed"
        } else {
          "not-sent"
        };
        Err(BridgeError::new(
          "DISCONNECTED",
          "broker session closed before response",
          outcome,
        ))
      }
      Err(_) => {
        let err = BridgeError::new(
          "TIMEOUT",
          "broker response deadline exceeded",
          "unconfirmed",
        );
        teardown_session(&self.inner, session, err.clone());
        Err(err)
      }
    }
  }
}

fn is_public_operation(op: &str) -> bool {
  PUBLIC_OPERATIONS.contains(&op)
}

/// Only the eight Hindsight methods get the long deadline; every other op keeps
/// RESPONSE_TIMEOUT (no broad relaxation). The broker carries them as op=call
/// with params.method = control method.
fn response_timeout(op: &str, params: &Value) -> Duration {
  if op == "call" {
    if let Some(method) = params.get("method").and_then(Value::as_str) {
      if MEMORY_METHODS.contains(&method) {
        return MEMORY_RESPONSE_TIMEOUT;
      }
    }
  }
  RESPONSE_TIMEOUT
}

fn validate_non_empty_id(value: &str, name: &str) -> Result<(), BridgeError> {
  if value.trim().is_empty() || value.len() > 256 {
    return Err(BridgeError::new(
      "INVALID_ARGUMENT",
      format!("{name} must be a non-empty string of at most 256 bytes"),
      "not-sent",
    ));
  }
  Ok(())
}

pub(crate) fn resolve_client_data_root(app: &AppHandle) -> Result<String, BridgeError> {
  #[cfg(debug_assertions)]
  if let Some(override_root) = std::env::var_os("E_LAUNCHER_DESKTOP_DATA_ROOT") {
    let path = PathBuf::from(override_root);
    if !path.is_absolute() {
      return Err(BridgeError::new(
        "INVALID_ARGUMENT",
        "E_LAUNCHER_DESKTOP_DATA_ROOT must be an absolute path",
        "not-sent",
      ));
    }
    fs::create_dir_all(&path).map_err(|_| {
      BridgeError::new(
        "STORE_FAILED",
        "failed to create override desktop data root",
        "not-sent",
      )
    })?;
    return path_to_utf8_string(&dunce::simplified(&path));
  }

  let base = app.path().app_local_data_dir().map_err(|_| {
    BridgeError::new(
      "STORE_FAILED",
      "failed to resolve appLocalDataDir",
      "not-sent",
    )
  })?;
  let client_root = base.join("client");
  fs::create_dir_all(&client_root).map_err(|_| {
    BridgeError::new(
      "STORE_FAILED",
      "failed to create private client data directory",
      "not-sent",
    )
  })?;
  path_to_utf8_string(&dunce::simplified(&client_root))
}

fn resolve_sidecar_executable() -> Result<PathBuf, BridgeError> {
  let exe_path = platform::current_exe().map_err(|_| {
    BridgeError::new(
      "INTERNAL",
      "failed to resolve current executable path",
      "not-sent",
    )
  })?;
  let exe_dir = exe_path.parent().ok_or_else(|| {
    BridgeError::new(
      "INTERNAL",
      "current executable has no parent directory",
      "not-sent",
    )
  })?;
  let base_dir = if exe_dir.ends_with("deps") {
    exe_dir.parent().unwrap_or(exe_dir)
  } else {
    exe_dir
  };

  let mut sidecar = base_dir.join(SIDECAR_NAME);
  #[cfg(windows)]
  {
    if sidecar.extension().is_none_or(|ext| ext != "exe") {
      sidecar.as_mut_os_string().push(".exe");
    }
  }
  #[cfg(not(windows))]
  {
    if sidecar.extension().is_some_and(|ext| ext == "exe") {
      sidecar.set_extension("");
    }
  }

  let meta = fs::symlink_metadata(&sidecar).map_err(|_| {
    BridgeError::new(
      "INTERNAL",
      "bundled Node sidecar binary is missing",
      "not-sent",
    )
  })?;
  if !meta.file_type().is_file() {
    return Err(BridgeError::new(
      "INTERNAL",
      "bundled Node sidecar binary must be a regular file",
      "not-sent",
    ));
  }
  Ok(sidecar)
}

fn resolve_client_script(app: &AppHandle) -> Result<PathBuf, BridgeError> {
  let resource_dir = app.path().resource_dir().map_err(|_| {
    BridgeError::new(
      "INTERNAL",
      "failed to resolve resource directory",
      "not-sent",
    )
  })?;
  let script_path = resource_dir.join(CLIENT_SCRIPT_NAME);
  let meta = fs::symlink_metadata(&script_path).map_err(|_| {
    BridgeError::new(
      "INTERNAL",
      "bundled desktop-client.mjs resource is missing",
      "not-sent",
    )
  })?;
  if !meta.file_type().is_file() {
    return Err(BridgeError::new(
      "INTERNAL",
      "bundled desktop-client.mjs resource must be a regular file",
      "not-sent",
    ));
  }
  Ok(script_path)
}

fn spawn_supervised_session(
  bridge_inner: Arc<BridgeInner>,
  app: &AppHandle,
  generation: u64,
  data_root_str: &str,
) -> Result<Arc<Mutex<SessionState>>, BridgeError> {
  let node_bin = resolve_sidecar_executable()?;
  let script_path = resolve_client_script(app)?;
  let data_root_path = PathBuf::from(data_root_str);
  let private_home = data_root_path.join("home");
  let private_tmp = data_root_path.join("tmp");
  fs::create_dir_all(&private_home).map_err(|_| {
    BridgeError::new(
      "STORE_FAILED",
      "failed to create private HOME directory",
      "not-sent",
    )
  })?;
  fs::create_dir_all(&private_tmp).map_err(|_| {
    BridgeError::new(
      "STORE_FAILED",
      "failed to create private TMPDIR directory",
      "not-sent",
    )
  })?;

  let mut cmd = Command::new(&node_bin);
  cmd.arg(&script_path);
  cmd.current_dir(&data_root_path);
  cmd.env_clear();
  cmd.env("HOME", &private_home);
  cmd.env("USERPROFILE", &private_home);
  cmd.env("TMPDIR", &private_tmp);
  cmd.env("TMP", &private_tmp);
  cmd.env("TEMP", &private_tmp);

  if let Some(path_val) = std::env::var_os("PATH") {
    cmd.env("PATH", path_val);
  }
  #[cfg(windows)]
  {
    for key in ["SystemRoot", "SYSTEMROOT", "windir", "WINDIR", "ComSpec"] {
      if let Some(val) = std::env::var_os(key) {
        cmd.env(key, val);
      }
    }
    cmd.creation_flags(CREATE_NO_WINDOW);
  }

  cmd.stdin(Stdio::piped());
  cmd.stdout(Stdio::piped());
  cmd.stderr(Stdio::null());

  let mut child = cmd.spawn().map_err(|_| {
    BridgeError::new(
      "INTERNAL",
      "failed to spawn bundled Node client process",
      "not-sent",
    )
  })?;

  let stdin = child.stdin.take().ok_or_else(|| {
    let _ = child.kill();
    let _ = child.wait();
    BridgeError::new("INTERNAL", "failed to open child stdin", "not-sent")
  })?;
  let stdout = child.stdout.take().ok_or_else(|| {
    let _ = child.kill();
    let _ = child.wait();
    BridgeError::new("INTERNAL", "failed to open child stdout", "not-sent")
  })?;

  let (writer_tx, writer_rx) = mpsc::sync_channel::<WriteJob>(WRITER_QUEUE_CAP);
  let child_arc = Arc::new(Mutex::new(Some(child)));

  let session = Arc::new(Mutex::new(SessionState {
    generation,
    ready: false,
    closing: false,
    failed: None,
    child: Arc::clone(&child_arc),
    writer_tx: Some(writer_tx),
    pending: HashMap::new(),
    observers: HashMap::new(),
  }));

  spawn_writer_thread(
    Arc::clone(&bridge_inner),
    Arc::clone(&session),
    stdin,
    writer_rx,
  );
  spawn_reader_thread(
    Arc::clone(&bridge_inner),
    app.clone(),
    Arc::clone(&session),
    stdout,
  );

  Ok(session)
}

fn spawn_writer_thread(
  bridge_inner: Arc<BridgeInner>,
  session: Arc<Mutex<SessionState>>,
  mut stdin: ChildStdin,
  rx: mpsc::Receiver<WriteJob>,
) {
  thread::spawn(move || {
    while let Ok(job) = rx.recv() {
      // Claim the write under the session lock: send only while the session is
      // healthy and the job is still pending (not revoked by a write timeout).
      // Marking `written` before the actual write keeps timeout outcomes
      // conservative (unconfirmed whenever the write may have been attempted).
      let claimed = {
        let guard = session.lock().unwrap();
        if guard.is_healthy() && guard.pending.contains_key(&job.id) {
          job.written.store(true, Ordering::SeqCst);
          true
        } else {
          false
        }
      };
      if !claimed {
        // Revoked or session closed: never send. Ack so the awaiting caller
        // fails fast instead of hanging until its write timeout.
        if let Some(ack) = job.write_ack {
          let err = BridgeError::new(
            "DISCONNECTED",
            "desktop client session closed before write",
            "not-sent",
          );
          let _ = ack.send(Err(err));
        }
        continue;
      }

      let start = Instant::now();
      let write_res = stdin.write_all(&job.line).and_then(|_| stdin.flush());
      match write_res {
        Ok(()) => {
          if start.elapsed() > WRITE_TIMEOUT {
            let err = BridgeError::new("TIMEOUT", "child stdin write exceeded deadline", "unconfirmed");
            if let Some(ack) = job.write_ack {
              let _ = ack.send(Err(err.clone()));
            }
            teardown_session(&bridge_inner, &session, err);
            break;
          }
          if let Some(ack) = job.write_ack {
            let _ = ack.send(Ok(()));
          }
        }
        Err(_) => {
          let err = BridgeError::new("DISCONNECTED", "failed to write to child stdin", "unconfirmed");
          if let Some(ack) = job.write_ack {
            let _ = ack.send(Err(err.clone()));
          }
          teardown_session(&bridge_inner, &session, err);
          break;
        }
      }
    }
  });
}

fn spawn_reader_thread(
  bridge_inner: Arc<BridgeInner>,
  app: AppHandle,
  session: Arc<Mutex<SessionState>>,
  stdout: ChildStdout,
) {
  thread::spawn(move || {
    let mut reader = BufReader::new(stdout);
    loop {
      let mut line_bytes = Vec::new();
      match read_bounded_line(&mut reader, &mut line_bytes, MAX_LINE_BYTES) {
        Ok(0) => {
          teardown_session(
            &bridge_inner,
            &session,
            BridgeError::new("DISCONNECTED", "desktop client process closed stdout", "unconfirmed"),
          );
          break;
        }
        Ok(_) => {
          let Ok(line_str) = std::str::from_utf8(&line_bytes) else {
            teardown_session(
              &bridge_inner,
              &session,
              BridgeError::new("INVALID_UTF8", "child stdout emitted invalid UTF-8", "unconfirmed"),
            );
            break;
          };
          let trimmed = line_str.trim_end_matches(['\r', '\n']);
          if trimmed.is_empty() {
            teardown_session(
              &bridge_inner,
              &session,
              BridgeError::new("BAD_FRAME", "child stdout emitted empty frame", "unconfirmed"),
            );
            break;
          }
          let Ok(frame) = serde_json::from_str::<Value>(trimmed) else {
            teardown_session(
              &bridge_inner,
              &session,
              BridgeError::new("INVALID_JSON", "child stdout emitted invalid JSON", "unconfirmed"),
            );
            break;
          };
          if let Err(err) = handle_stdout_frame(&bridge_inner, &app, &session, frame) {
            teardown_session(&bridge_inner, &session, err);
            break;
          }
        }
        Err(err) => {
          teardown_session(&bridge_inner, &session, err);
          break;
        }
      }
    }
  });
}

fn read_bounded_line<R: BufRead>(
  reader: &mut R,
  out: &mut Vec<u8>,
  max_bytes: usize,
) -> Result<usize, BridgeError> {
  let mut total = 0usize;
  loop {
    let available = reader.fill_buf().map_err(|_| {
      BridgeError::new("DISCONNECTED", "failed to read child stdout", "unconfirmed")
    })?;
    if available.is_empty() {
      return Ok(total);
    }
    if let Some(newline_pos) = available.iter().position(|&b| b == b'\n') {
      let chunk_len = newline_pos + 1;
      if total + chunk_len > max_bytes {
        reader.consume(chunk_len);
        return Err(BridgeError::new(
          "RESPONSE_TOO_LARGE",
          "child stdout line exceeds 40 MiB limit",
          "unconfirmed",
        ));
      }
      out.extend_from_slice(&available[..chunk_len]);
      reader.consume(chunk_len);
      total += chunk_len;
      return Ok(total);
    } else {
      let chunk_len = available.len();
      if total + chunk_len > max_bytes {
        reader.consume(chunk_len);
        return Err(BridgeError::new(
          "RESPONSE_TOO_LARGE",
          "child stdout line exceeds 40 MiB limit",
          "unconfirmed",
        ));
      }
      out.extend_from_slice(available);
      reader.consume(chunk_len);
      total += chunk_len;
    }
  }
}

fn is_client_release_published_event(obj: &Map<String, Value>) -> bool {
  obj.get("event").and_then(Value::as_str) == Some(CENTER_EVENT_CLIENT_RELEASE_PUBLISHED)
}

fn is_files_changed_event(obj: &Map<String, Value>) -> bool {
  obj.get("event").and_then(Value::as_str) == Some(CENTER_EVENT_FILES_CHANGED)
}

fn forwarded_center_change_event(obj: &Map<String, Value>) -> Option<&'static str> {
  let event = obj.get("event").and_then(Value::as_str)?;
  CENTER_CHANGE_EVENT_FORWARDS
    .iter()
    .find(|(center, _)| *center == event)
    .map(|(_, desktop)| *desktop)
}

fn handle_stdout_frame(
  bridge_inner: &Arc<BridgeInner>,
  app: &AppHandle,
  session: &Arc<Mutex<SessionState>>,
  frame: Value,
) -> Result<(), BridgeError> {
  let Some(obj) = frame.as_object() else {
    return Err(BridgeError::new(
      "BAD_FRAME",
      "child frame must be a JSON object",
      "unconfirmed",
    ));
  };
  let Some(frame_type) = obj.get("type").and_then(Value::as_str) else {
    return Err(BridgeError::new(
      "BAD_FRAME",
      "child frame missing type",
      "unconfirmed",
    ));
  };

  // Generation fence: ignore or abort if this session is no longer active.
  if !is_session_current(bridge_inner, session) {
    return Ok(());
  }

  match frame_type {
    "response" => {
      let Some(id) = obj.get("id").and_then(Value::as_str) else {
        return Err(BridgeError::new(
          "BAD_FRAME",
          "response frame missing id",
          "unconfirmed",
        ));
      };
      let Some(ok) = obj.get("ok").and_then(Value::as_bool) else {
        return Err(BridgeError::new(
          "BAD_FRAME",
          "response frame missing boolean ok",
          "unconfirmed",
        ));
      };

      let result = if ok {
        let Some(res_val) = obj.get("result") else {
          return Err(BridgeError::new(
            "BAD_FRAME",
            "ok response missing result",
            "unconfirmed",
          ));
        };
        Ok(res_val.clone())
      } else {
        let Some(err_obj) = obj.get("error").and_then(Value::as_object) else {
          return Err(BridgeError::new(
            "BAD_FRAME",
            "error response missing error object",
            "unconfirmed",
          ));
        };
        let code = err_obj
          .get("code")
          .and_then(Value::as_str)
          .ok_or_else(|| BridgeError::new("BAD_FRAME", "error missing code", "unconfirmed"))?;
        let message = err_obj
          .get("message")
          .and_then(Value::as_str)
          .ok_or_else(|| BridgeError::new("BAD_FRAME", "error missing message", "unconfirmed"))?;
        let outcome = err_obj
          .get("outcome")
          .and_then(Value::as_str)
          .ok_or_else(|| BridgeError::new("BAD_FRAME", "error missing outcome", "unconfirmed"))?;
        Err(BridgeError::new(code, message, outcome))
      };

      let maybe_tx = {
        let mut guard = session.lock().unwrap();
        guard.pending.remove(id).and_then(|mut entry| entry.tx.take())
      };
      if let Some(tx) = maybe_tx {
        let _ = tx.send(result);
      }
      Ok(())
    }
    "event" => {
      // Copy the short id to an owned String so the borrow on `frame` ends
      // before the frame is moved into the observer FIFO below.
      let observation_id = obj
        .get("observationId")
        .and_then(Value::as_str)
        .ok_or_else(|| BridgeError::new("BAD_FRAME", "event frame missing observationId", "unconfirmed"))?
        .to_string();
      let has_frame = obj.contains_key("frame");
      let has_error = obj.contains_key("error");
      if has_frame == has_error {
        return Err(BridgeError::new(
          "BAD_FRAME",
          "event frame must carry exactly one of frame or error",
          "unconfirmed",
        ));
      }
      let is_terminal = has_error
        || obj
          .get("frame")
          .and_then(Value::as_object)
          .and_then(|f| f.get("type"))
          .and_then(Value::as_str)
          == Some("end");

      // Enqueue into the bounded per-observation FIFO (coalescing consecutive
      // queued primary chat snapshot/update frames at the tail), then pump the
      // next frame when the in-flight event has been acked. Terminal frames
      // stay ordered until they are delivered and acked.
      {
        let mut guard = session.lock().unwrap();
        let Some(state) = guard.observers.get_mut(&observation_id) else {
          return Ok(());
        };
        if let Err(err) = state.enqueue(frame, is_terminal) {
          drop(guard);
          drop_failed_observer(bridge_inner, session, &observation_id, Some(err));
          return Ok(());
        }
      }
      if pump_observation_channel(session, &observation_id).is_err() {
        drop_failed_observer(bridge_inner, session, &observation_id, None);
      }
      Ok(())
    }
    "center_event" => {
      if is_session_current(bridge_inner, session) {
        if is_client_release_published_event(obj) {
          let _ = app.emit_to("main", DESKTOP_CLIENT_RELEASE_PUBLISHED_EVENT, json!({}));
        } else if is_files_changed_event(obj) {
          let _ = app.emit_to("main", DESKTOP_FILES_CHANGED_EVENT, json!({}));
          let _ = app.emit_to(crate::desktop_pet::PET_LABEL, DESKTOP_FILES_CHANGED_EVENT, json!({}));
        } else if let Some(desktop_event) = forwarded_center_change_event(obj) {
          let _ = app.emit_to("main", desktop_event, json!({}));
        }
      }
      Ok(())
    }
    _ => Err(BridgeError::new(
      "BAD_FRAME",
      "unknown frame type from child",
      "unconfirmed",
    )),
  }
}

// A failed observer must not kill the session. When a reason is given
// (e.g. FIFO overflow on a live consumer), first report it through the same
// terminal-error envelope teardown uses — best effort, a dead Channel just
// ignores it — so the page fails the observation instead of hanging. Then
// drop the entry and best-effort revoke the sidecar observation.
fn drop_failed_observer(
  bridge_inner: &Arc<BridgeInner>,
  session: &Arc<Mutex<SessionState>>,
  observation_id: &str,
  terminal_error: Option<BridgeError>,
) {
  let (channel, ready) = {
    let mut guard = session.lock().unwrap();
    let removed = guard.observers.remove(observation_id);
    (removed.map(|state| state.channel), guard.is_ready())
  };
  if let (Some(channel), Some(err)) = (channel, terminal_error) {
    let event = json!({
      "type": "event",
      "observationId": observation_id,
      "error": {
        "code": err.code,
        "message": err.message,
        "outcome": "unconfirmed",
      }
    });
    let _ = channel.send(event);
  }
  if !ready {
    return;
  }
  let bridge = DesktopBridge { inner: Arc::clone(bridge_inner) };
  let session = Arc::clone(session);
  let params = json!({ "observationId": observation_id });
  tauri::async_runtime::spawn(async move {
    let _ = bridge.dispatch_request(&session, "unobserve", params).await;
  });
}

fn is_session_current(bridge_inner: &BridgeInner, session: &Arc<Mutex<SessionState>>) -> bool {
  // Generation fence: only a session that is still the published one may
  // deliver frames to the UI.
  let session_gen = session.lock().unwrap().generation;
  let slot = bridge_inner.session.lock().unwrap();
  match slot.as_ref() {
    Some(active) => active.lock().unwrap().generation == session_gen,
    // During initial `init` handshake before session is stored in `bridge_inner.session`,
    // generation matches the latest allocated generation.
    None => bridge_inner.next_generation.load(Ordering::SeqCst) == session_gen + 1,
  }
}

// Deliver the next FIFO frame for an observation when no event is in flight.
// The observer is removed after exactly one in-flight event; the terminal frame
// therefore stays in the FIFO until acked, then the observer entry disappears.
fn pump_observation_channel(
  session: &Arc<Mutex<SessionState>>,
  observation_id: &str,
) -> Result<(), ()> {
  let (frame, channel) = {
    let mut guard = session.lock().unwrap();
    let Some(state) = guard.observers.get_mut(observation_id) else {
      return Ok(());
    };
    if state.in_flight.is_some() {
      return Ok(());
    }
    let Some(next) = state.fifo.pop_front() else {
      return Ok(());
    };
    state.fifo_bytes -= next.bytes;
    let delivery_id = format!(
      "g{}-o{}-d{}",
      state.generation, state.instance_nonce, state.next_delivery_seq
    );
    state.next_delivery_seq += 1;
    let mut frame = next.frame;
    frame["deliveryId"] = Value::String(delivery_id.clone());
    // Mark in-flight before the actual send; delivery outcome stays unknown
    // until acked, and a failed send fails closed the client session.
    state.in_flight = Some(InflightObservationEvent {
      delivery_id,
      terminal: next.terminal,
      bytes: next.bytes,
    });
    (frame, state.channel.clone())
  };

  if channel.send(frame).is_err() {
    return Err(());
  }
  Ok(())
}

fn teardown_session(
  bridge_inner: &BridgeInner,
  session: &Arc<Mutex<SessionState>>,
  reason: BridgeError,
) {
  let (pending_map, observers_map, child_arc, session_gen, first) = {
    let mut guard = session.lock().unwrap();
    if guard.closing {
      // A concurrent teardown already closed this session; still wait for the
      // shared child reap below.
      (
        HashMap::new(),
        HashMap::new(),
        Arc::clone(&guard.child),
        guard.generation,
        false,
      )
    } else {
      guard.closing = true;
      guard.failed = Some(reason.clone());
      guard.writer_tx = None;
      let pending = std::mem::take(&mut guard.pending);
      let observers = std::mem::take(&mut guard.observers);
      (pending, observers, Arc::clone(&guard.child), guard.generation, true)
    }
  };

  if first {
    for (_, mut entry) in pending_map {
      if let Some(tx) = entry.tx.take() {
        let outcome = if entry.written.load(Ordering::SeqCst) {
          "unconfirmed"
        } else {
          "not-sent"
        };
        let _ = tx.send(Err(BridgeError::new(
          &reason.code,
          reason.message.clone(),
          outcome,
        )));
      }
    }

    for (observation_id, state) in observers_map {
      // Small terminal error; no deliveryId required.
      let event = json!({
        "type": "event",
        "observationId": observation_id,
        "error": {
          "code": reason.code,
          "message": reason.message,
          "outcome": "unconfirmed",
        }
      });
      let _ = state.channel.send(event);
    }
  }

  // Kill and reap the child under the child mutex, outside the session/global
  // locks. Holding the mutex across kill/wait makes concurrent teardown and
  // replacement startup deterministically wait for this same child's reaping
  // (the former detached thread left an exit race).
  {
    let mut child_guard = child_arc.lock().unwrap();
    if let Some(mut child) = child_guard.take() {
      let _ = child.kill();
      let _ = child.wait();
    }
  }

  // Clear the shared slot only after this child has been fully reaped, so a
  // concurrent ensure_session waiting on the child mutex cannot observe None
  // and spawn a replacement before the old child is gone. Guarded by Arc
  // identity/generation so a session published meanwhile is never cleared.
  if first {
    let mut slot = bridge_inner.session.lock().unwrap();
    if let Some(active) = slot.as_ref() {
      if Arc::ptr_eq(active, session) || active.lock().unwrap().generation == session_gen {
        *slot = None;
      }
    }
  }
}

pub fn validate_picked_regular_file(path: &Path) -> Result<PickedFileRef, BridgeError> {
  if !path.is_absolute() {
    return Err(BridgeError::new(
      "INVALID_ARGUMENT",
      "selected file path must be absolute",
      "not-sent",
    ));
  }
  let sym_meta = fs::symlink_metadata(path).map_err(|_| {
    BridgeError::new(
      "INVALID_ARGUMENT",
      "selected file does not exist or cannot be stat'd",
      "not-sent",
    )
  })?;
  if sym_meta.file_type().is_symlink() || !sym_meta.file_type().is_file() {
    return Err(BridgeError::new(
      "INVALID_ARGUMENT",
      "selected path must be a regular file",
      "not-sent",
    ));
  }
  let simplified = dunce::simplified(path);
  if !simplified.is_absolute() {
    return Err(BridgeError::new(
      "INVALID_ARGUMENT",
      "normalized file path must be absolute",
      "not-sent",
    ));
  }
  let path_str = path_to_utf8_string(simplified)?;
  let name = simplified
    .file_name()
    .and_then(|n| n.to_str())
    .filter(|n| !n.trim().is_empty())
    .ok_or_else(|| {
      BridgeError::new(
        "INVALID_ARGUMENT",
        "selected file must have a valid UTF-8 filename",
        "not-sent",
      )
    })?
    .to_string();

  Ok(PickedFileRef {
    name,
    path: path_str,
    size: sym_meta.len(),
  })
}

fn path_to_utf8_string(path: &Path) -> Result<String, BridgeError> {
  let s = path.to_str().ok_or_else(|| {
    BridgeError::new(
      "INVALID_UTF8",
      "filesystem path must be valid UTF-8",
      "not-sent",
    )
  })?;
  if s.trim().is_empty() {
    return Err(BridgeError::new(
      "INVALID_ARGUMENT",
      "filesystem path must not be empty",
      "not-sent",
    ));
  }
  Ok(s.to_string())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn dummy_session(generation: u64) -> Arc<Mutex<SessionState>> {
    Arc::new(Mutex::new(SessionState {
      generation,
      ready: true,
      closing: false,
      failed: None,
      child: Arc::new(Mutex::new(None)),
      writer_tx: None,
      pending: HashMap::new(),
      observers: HashMap::new(),
    }))
  }

  #[test]
  fn center_event_filter_matches_only_client_release_published() {
    let valid = json!({ "type": "center_event", "event": "client-release-published" });
    assert!(is_client_release_published_event(valid.as_object().unwrap()));

    for raw in [
      json!({ "type": "center_event", "event": "config-changed" }),
      json!({ "type": "center_event", "event": "CLIENT-RELEASE-PUBLISHED" }),
      json!({ "type": "center_event", "event": "" }),
      json!({ "type": "center_event", "event": 123 }),
      json!({ "type": "center_event" }),
    ] {
      assert!(!is_client_release_published_event(raw.as_object().unwrap()));
    }
  }

  #[test]
  fn center_event_forwards_only_listed_change_events() {
    let tasks = json!({ "type": "center_event", "event": "tasks-changed" });
    assert_eq!(
      forwarded_center_change_event(tasks.as_object().unwrap()),
      Some("pibot:tasks-changed")
    );
    let directory = json!({ "type": "center_event", "event": "bot-directory-changed" });
    assert_eq!(
      forwarded_center_change_event(directory.as_object().unwrap()),
      Some("pibot:bot-directory-changed")
    );
    let caps = json!({ "type": "center_event", "event": "capabilities" });
    assert_eq!(
      forwarded_center_change_event(caps.as_object().unwrap()),
      Some("pibot:center-capabilities")
    );

    for raw in [
      json!({ "type": "center_event", "event": "task-ready" }),
      json!({ "type": "center_event", "event": "config-changed" }),
      json!({ "type": "center_event", "event": "TASKS-CHANGED" }),
      json!({ "type": "center_event", "event": "BOT-DIRECTORY-CHANGED" }),
      json!({ "type": "center_event", "event": "files-changed" }),
      json!({ "type": "center_event", "event": "" }),
      json!({ "type": "center_event", "event": 123 }),
      json!({ "type": "center_event" }),
    ] {
      assert_eq!(forwarded_center_change_event(raw.as_object().unwrap()), None);
    }
  }

  #[test]
  fn center_event_filter_matches_files_changed() {
    let valid = json!({ "type": "center_event", "event": "files-changed" });
    assert!(is_files_changed_event(valid.as_object().unwrap()));

    for raw in [
      json!({ "type": "center_event", "event": "client-release-published" }),
      json!({ "type": "center_event", "event": "FILES-CHANGED" }),
      json!({ "type": "center_event", "event": "" }),
      json!({ "type": "center_event", "event": 123 }),
      json!({ "type": "center_event" }),
    ] {
      assert!(!is_files_changed_event(raw.as_object().unwrap()));
    }
  }

  #[test]
  fn is_session_current_rejects_stale_session_generations() {
    let bridge = DesktopBridge::new();
    let gen1 = bridge.inner.next_generation.fetch_add(1, Ordering::SeqCst);
    let session1 = dummy_session(gen1);
    *bridge.inner.session.lock().unwrap() = Some(Arc::clone(&session1));
    assert!(is_session_current(&bridge.inner, &session1));

    let gen2 = bridge.inner.next_generation.fetch_add(1, Ordering::SeqCst);
    let session2 = dummy_session(gen2);
    *bridge.inner.session.lock().unwrap() = Some(Arc::clone(&session2));
    assert!(!is_session_current(&bridge.inner, &session1));
    assert!(is_session_current(&bridge.inner, &session2));
  }

  fn dummy_observer() -> ObserverState {
    ObserverState::new(Channel::new(|_| Ok(())), 1, 1, ObserverKind::Chat)
  }

  fn primary_snapshot(
    obs_id: &str,
    bot_id: &str,
    conv_id: &str,
    seq: u64,
    state: Value,
  ) -> Value {
    json!({
      "type": "event",
      "observationId": obs_id,
      "frame": {
        "type": "snapshot",
        "botId": bot_id,
        "conversationId": conv_id,
        "sequence": seq,
        "state": state,
      }
    })
  }

  fn primary_update(
    obs_id: &str,
    bot_id: &str,
    conv_id: &str,
    seq: u64,
    changes: Value,
  ) -> Value {
    json!({
      "type": "event",
      "observationId": obs_id,
      "frame": {
        "type": "update",
        "botId": bot_id,
        "conversationId": conv_id,
        "sequence": seq,
        "changes": changes,
      }
    })
  }

  #[test]
  fn shower_backlog_resumes_at_key_frame_and_keeps_input_errors() {
    let mut state = dummy_observer();
    let picture = |seq: usize, key: bool| json!({
      "frame": { "type": "shower-frame", "frame": { "seq": seq, "key": key } }
    });
    let error = json!({ "frame": { "type": "shower-input-error", "code": "SHOWER_UNSUPPORTED" } });
    state.enqueue(error.clone(), false).unwrap();
    for seq in 1..=20 {
      state.enqueue(picture(seq, seq == 1), false).unwrap();
    }
    state.enqueue(picture(21, true), false).unwrap();
    state.enqueue(picture(22, false), false).unwrap();
    assert_eq!(state.fifo.len(), 3);
    assert_eq!(state.fifo[0].frame, error);
    assert_eq!(state.fifo[1].frame, picture(21, true));
    assert_eq!(state.fifo[2].frame, picture(22, false));
    assert_eq!(state.fifo_bytes, state.fifo.iter().map(|entry| entry.bytes).sum::<usize>());
  }

  #[test]
  fn primary_updates_coalesce_while_in_flight_without_overflow() {
    let mut state = dummy_observer();
    state.in_flight = Some(InflightObservationEvent {
      delivery_id: "g1-o1-d1".to_string(),
      terminal: false,
      bytes: 128,
    });

    // First queued update establishes fields including opaque tool/wait payloads.
    state
      .enqueue(
        primary_update(
          "obs-1",
          "bot-1",
          "conv-1",
          2,
          json!({
            "busy": true,
            "tools": [{"id": "t1", "status": "running"}],
            "durableWaits": [{"id": "w1", "status": "pending"}],
            "activity": {"phase": "running", "detail": "step-1"},
            "queued": ["q1"],
            "streamingText": "a",
          }),
        ),
        false,
      )
      .unwrap();

    // Enqueue > MAX_OBSERVER_FRAME_FIFO (8) consecutive updates while in_flight stays busy.
    for seq in 3..=10u64 {
      state
        .enqueue(
          primary_update(
            "obs-1",
            "bot-1",
            "conv-1",
            seq,
            json!({ "streamingText": format!("chunk-{seq}") }),
          ),
          false,
        )
        .unwrap();
    }

    // Shallow top-level overwrite: replacing `activity` must NOT deep-merge `detail`.
    state
      .enqueue(
        primary_update(
          "obs-1",
          "bot-1",
          "conv-1",
          11,
          json!({ "activity": {"phase": "settling"} }),
        ),
        false,
      )
      .unwrap();
    assert_eq!(
      state.fifo.back().unwrap().frame["frame"]["changes"]["activity"],
      json!({ "phase": "settling" })
    );

    // Explicit null, empty array, and busy: false must overwrite prior values verbatim.
    state
      .enqueue(
        primary_update(
          "obs-1",
          "bot-1",
          "conv-1",
          12,
          json!({ "activity": null, "queued": [], "busy": false, "lastEntryId": 42 }),
        ),
        false,
      )
      .unwrap();

    assert_eq!(state.fifo.len(), 1);
    let inflight = state.in_flight.as_ref().unwrap();
    assert_eq!(inflight.delivery_id, "g1-o1-d1");
    assert_eq!(inflight.bytes, 128);

    let tail_event = &state.fifo.back().unwrap().frame;
    assert!(tail_event.get("deliveryId").is_none());
    let inner = tail_event["frame"].as_object().unwrap();
    assert_eq!(inner.get("type").and_then(Value::as_str), Some("update"));
    assert_eq!(inner.get("sequence").and_then(Value::as_u64), Some(12));
    assert!(!inner.contains_key("baseSequence"));

    let changes = inner.get("changes").and_then(Value::as_object).unwrap();
    assert_eq!(changes.get("tools"), Some(&json!([{"id": "t1", "status": "running"}])));
    assert_eq!(changes.get("durableWaits"), Some(&json!([{"id": "w1", "status": "pending"}])));
    assert_eq!(changes.get("streamingText"), Some(&json!("chunk-10")));
    assert_eq!(changes.get("activity"), Some(&Value::Null));
    assert_eq!(changes.get("queued"), Some(&json!([])));
    assert_eq!(changes.get("busy"), Some(&json!(false)));
    assert_eq!(changes.get("lastEntryId"), Some(&json!(42)));
  }

  #[test]
  fn primary_snapshot_and_update_coalesce_transitions() {
    // snapshot + update -> stays snapshot with shallow-overwritten state & updated sequence
    let mut state = dummy_observer();
    state
      .enqueue(
        primary_snapshot(
          "obs-1",
          "bot-1",
          "conv-1",
          10,
          json!({
            "busy": true,
            "tools": [{"id": "t1"}],
            "durableWaits": [{"id": "w1"}],
            "activity": {"phase": "running", "step": 1},
            "keep": "unchanged",
          }),
        ),
        false,
      )
      .unwrap();
    state
      .enqueue(
        primary_update(
          "obs-1",
          "bot-1",
          "conv-1",
          11,
          json!({
            "activity": {"phase": "done"},
            "queued": [],
          }),
        ),
        false,
      )
      .unwrap();
    assert_eq!(
      state.fifo.back().unwrap().frame["frame"]["state"]["activity"],
      json!({ "phase": "done" })
    );
    state
      .enqueue(
        primary_update(
          "obs-1",
          "bot-1",
          "conv-1",
          12,
          json!({
            "activity": null,
            "busy": false,
          }),
        ),
        false,
      )
      .unwrap();

    assert_eq!(state.fifo.len(), 1);
    let merged_snap = state.fifo.back().unwrap().frame["frame"].as_object().unwrap();
    assert_eq!(merged_snap.get("type").and_then(Value::as_str), Some("snapshot"));
    assert_eq!(merged_snap.get("sequence").and_then(Value::as_u64), Some(12));
    let snap_state = merged_snap.get("state").and_then(Value::as_object).unwrap();
    assert_eq!(snap_state.get("keep"), Some(&json!("unchanged")));
    assert_eq!(snap_state.get("tools"), Some(&json!([{"id": "t1"}])));
    assert_eq!(snap_state.get("durableWaits"), Some(&json!([{"id": "w1"}])));
    assert_eq!(snap_state.get("queued"), Some(&json!([])));
    assert_eq!(snap_state.get("activity"), Some(&Value::Null));
    assert_eq!(snap_state.get("busy"), Some(&json!(false)));

    // update + snapshot -> replaced wholesale by new snapshot (old optional fields vanish)
    let mut state2 = dummy_observer();
    state2
      .enqueue(
        primary_update(
          "obs-1",
          "bot-1",
          "conv-1",
          20,
          json!({
            "busy": true,
            "obsoleteOptional": "stale",
            "tools": [{"id": "old"}],
          }),
        ),
        false,
      )
      .unwrap();
    let incoming_snap = primary_snapshot(
      "obs-1",
      "bot-1",
      "conv-1",
      21,
      json!({ "busy": false, "lastEntryId": 99 }),
    );
    state2.enqueue(incoming_snap.clone(), false).unwrap();
    assert_eq!(state2.fifo.len(), 1);
    assert_eq!(state2.fifo.back().unwrap().frame, incoming_snap);
    assert!(state2.fifo.back().unwrap().frame["frame"]["state"].get("obsoleteOptional").is_none());

    // snapshot + snapshot -> replaced wholesale by newer snapshot
    let incoming_snap2 = primary_snapshot("obs-1", "bot-1", "conv-1", 22, json!({ "busy": false }));
    state2.enqueue(incoming_snap2.clone(), false).unwrap();
    assert_eq!(state2.fifo.len(), 1);
    assert_eq!(state2.fifo.back().unwrap().frame, incoming_snap2);
    assert!(state2.fifo.back().unwrap().frame["frame"]["state"].get("lastEntryId").is_none());
  }

  #[test]
  fn primary_update_followed_by_end_preserves_order() {
    let mut state = dummy_observer();
    state.in_flight = Some(InflightObservationEvent {
      delivery_id: "g1-o1-d1".to_string(),
      terminal: false,
      bytes: 64,
    });

    state
      .enqueue(primary_update("obs-1", "bot-1", "conv-1", 1, json!({ "busy": true })), false)
      .unwrap();
    state
      .enqueue(primary_update("obs-1", "bot-1", "conv-1", 2, json!({ "busy": false })), false)
      .unwrap();
    let end_event = json!({
      "type": "event",
      "observationId": "obs-1",
      "frame": { "type": "end" }
    });
    state.enqueue(end_event.clone(), true).unwrap();

    assert_eq!(state.fifo.len(), 2);
    assert!(!state.fifo[0].terminal);
    assert_eq!(state.fifo[0].frame["frame"]["sequence"].as_u64(), Some(2));
    assert_eq!(state.fifo[0].frame["frame"]["changes"]["busy"], json!(false));
    assert!(state.fifo[1].terminal);
    assert_eq!(state.fifo[1].frame, end_event);
  }

  #[test]
  fn non_primary_or_mismatched_frames_never_coalesce() {
    let base = primary_update("obs-1", "bot-1", "conv-1", 1, json!({ "busy": true }));

    let non_coalescing_pairs: Vec<(Value, Value)> = vec![
      // Different observationId
      (base.clone(), primary_update("obs-2", "bot-1", "conv-1", 2, json!({ "busy": false }))),
      // Different botId
      (base.clone(), primary_update("obs-1", "bot-2", "conv-1", 2, json!({ "busy": false }))),
      // Different conversationId
      (base.clone(), primary_update("obs-1", "bot-1", "conv-2", 2, json!({ "busy": false }))),
      // Empty botId / conversationId
      (base.clone(), primary_update("obs-1", "", "conv-1", 2, json!({ "busy": false }))),
      (base.clone(), primary_update("obs-1", "bot-1", "", 2, json!({ "busy": false }))),
      // Work frame carrying scopeId (non-null or null)
      (
        json!({
          "type": "event",
          "observationId": "obs-1",
          "frame": {
            "type": "update",
            "botId": "bot-1",
            "conversationId": "conv-1",
            "scopeId": "work-1",
            "sequence": 1,
            "changes": { "busy": true }
          }
        }),
        json!({
          "type": "event",
          "observationId": "obs-1",
          "frame": {
            "type": "update",
            "botId": "bot-1",
            "conversationId": "conv-1",
            "scopeId": "work-1",
            "sequence": 2,
            "changes": { "busy": false }
          }
        }),
      ),
      (
        base.clone(),
        json!({
          "type": "event",
          "observationId": "obs-1",
          "frame": {
            "type": "update",
            "botId": "bot-1",
            "conversationId": "conv-1",
            "scopeId": null,
            "sequence": 2,
            "changes": { "busy": false }
          }
        }),
      ),
      // scope-snapshot + scope-update
      (
        json!({
          "type": "event",
          "observationId": "obs-1",
          "frame": {
            "type": "scope-snapshot",
            "botId": "bot-1",
            "conversationId": "conv-1",
            "sequence": 1,
            "state": {}
          }
        }),
        json!({
          "type": "event",
          "observationId": "obs-1",
          "frame": {
            "type": "scope-update",
            "botId": "bot-1",
            "conversationId": "conv-1",
            "sequence": 2,
            "changes": {}
          }
        }),
      ),
      // browser-frame
      (
        json!({
          "type": "event",
          "observationId": "obs-1",
          "frame": {
            "type": "browser-frame",
            "botId": "bot-1",
            "conversationId": "conv-1",
            "sequence": 1,
            "data": "a"
          }
        }),
        json!({
          "type": "event",
          "observationId": "obs-1",
          "frame": {
            "type": "browser-frame",
            "botId": "bot-1",
            "conversationId": "conv-1",
            "sequence": 2,
            "data": "b"
          }
        }),
      ),
      // Error envelope
      (
        base.clone(),
        json!({
          "type": "event",
          "observationId": "obs-1",
          "error": { "code": "TIMEOUT", "message": "boom", "outcome": "unconfirmed" }
        }),
      ),
      // Invalid sequence (negative) or non-object changes
      (
        base.clone(),
        json!({
          "type": "event",
          "observationId": "obs-1",
          "frame": {
            "type": "update",
            "botId": "bot-1",
            "conversationId": "conv-1",
            "sequence": -1,
            "changes": { "busy": false }
          }
        }),
      ),
      (
        base,
        json!({
          "type": "event",
          "observationId": "obs-1",
          "frame": {
            "type": "update",
            "botId": "bot-1",
            "conversationId": "conv-1",
            "sequence": 2,
            "changes": []
          }
        }),
      ),
    ];

    for (first, second) in non_coalescing_pairs {
      assert!(try_coalesce_primary_event(&first, &second).is_none());
      let mut state = dummy_observer();
      state.enqueue(first, false).unwrap();
      state.enqueue(second, false).unwrap();
      assert_eq!(state.fifo.len(), 2);
    }
  }

  #[test]
  fn fifo_bytes_accounting_across_coalesce_dequeue_and_overflow() {
    let session = dummy_session(1);
    {
      let mut guard = session.lock().unwrap();
      guard.observers.insert("obs-1".to_string(), dummy_observer());
      guard
        .observers
        .get_mut("obs-1")
        .unwrap()
        .enqueue(primary_snapshot("obs-1", "bot-1", "conv-1", 1, json!({ "busy": true })), false)
        .unwrap();
    }
    // Pump first frame into in_flight; FIFO drains to 0 bytes.
    assert!(pump_observation_channel(&session, "obs-1").is_ok());
    {
      let mut guard = session.lock().unwrap();
      let state = guard.observers.get_mut("obs-1").unwrap();
      assert!(state.fifo.is_empty());
      assert_eq!(state.fifo_bytes, 0);
      assert_eq!(state.in_flight.as_ref().unwrap().delivery_id, "g1-o1-d1");

      // Multiple in-place coalesces that grow, shrink, and switch to snapshot.
      let sequence_of_frames = [
        primary_update("obs-1", "bot-1", "conv-1", 2, json!({ "text": "short" })),
        primary_update("obs-1", "bot-1", "conv-1", 3, json!({ "text": "x".repeat(512) })),
        primary_update("obs-1", "bot-1", "conv-1", 4, json!({ "text": null })),
        primary_snapshot("obs-1", "bot-1", "conv-1", 5, json!({ "busy": false })),
      ];
      for ev in sequence_of_frames {
        state.enqueue(ev, false).unwrap();
        assert_eq!(state.fifo.len(), 1);
        let expected = serde_json::to_vec(&state.fifo[0].frame).unwrap().len();
        assert_eq!(state.fifo[0].bytes, expected);
        assert_eq!(state.fifo_bytes, expected);
      }

      let end_ev = json!({
        "type": "event",
        "observationId": "obs-1",
        "frame": { "type": "end" }
      });
      state.enqueue(end_ev, true).unwrap();
      assert_eq!(state.fifo.len(), 2);
      assert_eq!(state.fifo_bytes, state.fifo[0].bytes + state.fifo[1].bytes);

      // Ack in_flight so next pump drains the coalesced snapshot.
      state.in_flight = None;
    }
    assert!(pump_observation_channel(&session, "obs-1").is_ok());
    {
      let mut guard = session.lock().unwrap();
      let state = guard.observers.get_mut("obs-1").unwrap();
      assert_eq!(state.fifo.len(), 1);
      assert_eq!(state.fifo_bytes, state.fifo[0].bytes);
      assert_eq!(state.in_flight.as_ref().unwrap().delivery_id, "g1-o1-d2");
      assert!(!state.in_flight.as_ref().unwrap().terminal);
      state.in_flight = None;
    }
    // Pump final `end` frame and verify fifo_bytes returns to exact 0.
    assert!(pump_observation_channel(&session, "obs-1").is_ok());
    {
      let guard = session.lock().unwrap();
      let state = guard.observers.get("obs-1").unwrap();
      assert!(state.fifo.is_empty());
      assert_eq!(state.fifo_bytes, 0);
      assert_eq!(state.in_flight.as_ref().unwrap().delivery_id, "g1-o1-d3");
      assert!(state.in_flight.as_ref().unwrap().terminal);
    }

    // Overflow during coalesce must reject without corrupting tail or fifo_bytes.
    let mut bounded = dummy_observer();
    let initial = primary_update(
      "obs-1",
      "bot-1",
      "conv-1",
      1,
      json!({ "note": "a".repeat(300) }),
    );
    bounded.enqueue(initial.clone(), false).unwrap();
    let orig_bytes = bounded.fifo_bytes;
    assert_eq!(orig_bytes, serde_json::to_vec(&initial).unwrap().len());
    bounded.in_flight = Some(InflightObservationEvent {
      delivery_id: "g1-o1-d1".to_string(),
      terminal: false,
      bytes: MAX_OBSERVER_FIFO_BYTES - orig_bytes - 10,
    });

    let err = bounded
      .enqueue(
        primary_update("obs-1", "bot-1", "conv-1", 2, json!({ "extra": "b".repeat(200) })),
        false,
      )
      .unwrap_err();
    assert_eq!(err.code, "OBSERVER_OVERFLOW");
    assert_eq!(err.outcome, "unconfirmed");
    assert_eq!(bounded.fifo.len(), 1);
    assert_eq!(bounded.fifo_bytes, orig_bytes);
    assert_eq!(bounded.fifo[0].bytes, orig_bytes);
    assert_eq!(bounded.fifo[0].frame, initial);

    // A shrinking coalesce at the same byte ceiling still succeeds and reduces fifo_bytes.
    bounded
      .enqueue(primary_update("obs-1", "bot-1", "conv-1", 3, json!({ "note": null })), false)
      .unwrap();
    assert_eq!(bounded.fifo.len(), 1);
    let shrunk_bytes = serde_json::to_vec(&bounded.fifo[0].frame).unwrap().len();
    assert!(shrunk_bytes < orig_bytes);
    assert_eq!(bounded.fifo[0].bytes, shrunk_bytes);
    assert_eq!(bounded.fifo_bytes, shrunk_bytes);
  }
}
