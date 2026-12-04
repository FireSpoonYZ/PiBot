// Copyright 2019-2024 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

//! M18：Tauri 辅助 UI 进程（`:tauri_ui`）的 Rust 侧。
//!
//! 这里只做 IPC 转发。Host/Node/模型/FGS 仍在默认进程，本进程不运行 Host 循环，
//! 所以第三方 Android SDK 在 UI 进程退出时 `std::process::exit` 不会带走 Host。
//!
//! Kotlin 侧所有命令都用 `Invoke.resolve(NativeReply)` 返回：`{ok:true,result}` 或
//! `{ok:false,error:{code,message,outcome}}`。Rust 只解包结构，不重写/猜测 outcome。

#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
#[cfg(target_os = "android")]
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
#[cfg(target_os = "android")]
use serde_json::json;
use serde_json::Value;
#[cfg(target_os = "android")]
use tauri::ipc::{Channel, InvokeResponseBody};
#[cfg(target_os = "android")]
use tauri::plugin::mobile::PluginInvokeError;
#[cfg(target_os = "android")]
use tauri::plugin::{Builder as PluginBuilder, PluginHandle, TauriPlugin};
#[cfg(target_os = "android")]
use tauri::{Manager, State, Webview, Wry};

/// Rust 插件名，同时是 Kotlin `PluginManager` 的 key（`runCommand` 的 pluginId）。
#[cfg(target_os = "android")]
const PLUGIN_NAME: &str = "android-host";
#[cfg(target_os = "android")]
const PLUGIN_PACKAGE: &str = "com.example.launcherprobe";
#[cfg(target_os = "android")]
const PLUGIN_CLASS: &str = "BotHostTauriPlugin";
#[cfg(target_os = "android")]
const MAIN_WEBVIEW_LABEL: &str = "main";
const MAX_ERROR_MESSAGE_CHARS: usize = 512;
/// 普通命令并行上限：同时进入 Kotlin 侧的请求数。
const MAX_ORDINARY_IN_FLIGHT: usize = 24;
/// 普通命令有界等待队列上限：仅等待队列已满时立即以 `RPC_BUSY` 拒绝。
const MAX_ORDINARY_WAITERS: usize = 128;
/// 普通命令等待准入超时：超时前尚未派发到 Kotlin，返回 `RPC_BUSY` / `not-sent`。
const ORDINARY_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(15);
/// 客户端/观察清理（cancelObservation / clientUnobserve / updateCancel / centerFilesCancel）独立并行上限。
const MAX_CLIENT_CLEANUP_IN_FLIGHT: usize = 8;
/// 清理池等待队列上限。
const MAX_CLIENT_CLEANUP_WAITERS: usize = 64;
/// 清理池等待准入超时。
const CLIENT_CLEANUP_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(10);
/// 事件流建连（`mobile_host_listen`）专用并行上限，不与普通请求争槽。
const MAX_LISTEN_IN_FLIGHT: usize = 2;
/// 事件流建连等待队列上限。
const MAX_LISTEN_WAITERS: usize = 16;
/// 事件流建连等待准入超时。
const LISTEN_ACQUIRE_TIMEOUT: Duration = Duration::from_secs(10);
/// 单个 request 序列化负载上限（40MiB），在进入 SDK 队列前拦截。
#[cfg(target_os = "android")]
const MAX_REQUEST_BYTES: usize = 40 * 1024 * 1024;

/// 唯一允许穿过 Rust→Kotlin 边界的方法集合：Kotlin 侧 UI-local 动作 + 固定 bridge op。
/// 其他 method 一律在 Rust 拒绝，不做任何泛化转发。
const ALLOWED_METHODS: &[&str] = &[
  // Kotlin 侧 UI-local 动作（不进 bridge 服务）
  "start",
  "stop",
  "openSystemSettings",
  "openCenter",
  // 最小受限外部系统浏览器打开器（仅受信 Center HTTPS origin / Google 授权与控制台页）
  "openExternalAuth",
  "reconnect",
  "clientLaunchTarget",
  "hide",
  "haptic",
  // 系统选图/拍照：Kotlin 侧 UI-local 原生能力（返回限尺寸 base64 图片，不进 bridge 服务）
  "pickImages",
  // Bot 屏幕：Kotlin 侧 UI-local 原生覆盖层（只观看/接管已有屏幕，不进 bridge 服务）
  "screenOpen",
  "screenLayout",
  "screenStatus",
  "screenTakeover",
  "screenClose",
  "browserNativeOpen",
  "browserNativeLayout",
  "browserNativeStatus",
  "browserNativeClose",
  // C7 配对/引导：Kotlin 侧 UI-local 动作（配对内部复用既有 bridge op，不进桥白名单）
  "pairCenter",
  "pairCenterWithCode",
  // 应用内扫码（ZXing）：Kotlin 侧 UI-local 原生界面，只回传扫到的原文
  "scanPairingCode",
  "repairCenterBinding",
  "onboardingStatus",
  "onboardingAction",
  // 私有 bridge 服务的固定 op
  "snapshot",
  "status",
  "centerSettings",
  "saveCenterSettings",
  "settingsGet",
  "settingsSet",
  "saveCredentials",
  "call",
  "observe",
  "cancelObservation",
  "voiceSettings",
  "saveVoiceSettings",
  "startVoice",
  "finishVoice",
  "cancelVoice",
  "uiSettings",
  "pause",
  // M20 客户端（远端 Host）固定入口；内层 broker 操作由 Kotlin/Node 再校验 16 项白名单。
  // 客户端进程由应用级 broker 持有；UI 会话只释放自己的观察。
  "clientRequest",
  "clientObserve",
  "clientUnobserve",
  "clientChatVisibility",
  // 客户端自更新：固定方法名直达默认进程 ClientUpdater。
  "updateStatus",
  "updateCheck",
  "updateDownload",
  "updateInstall",
  "updateCancel",
  // 剪贴板同步：固定入口（sendNow 仅在 Kotlin 侧聚焦 Activity 原生读取并经私有桥送达默认进程）。
  "clipboardSync",
  // 中心文件：固定入口（流式上传/下载与凭据隔离在默认进程，绝不含内部 centerFilesUploadUris）。
  "centerFilesList",
  "centerFilesResolve",
  "centerFilesPolicy",
  "centerFilesPreview",
  "centerFilesPickAndUpload",
  "centerFilesDownload",
  "centerFilesOpenDownloaded",
  "centerFilesRename",
  "centerFilesDelete",
  "centerFilesCancel",
  "centerFilesGetViewImportEnabled",
  "centerFilesSetViewImportEnabled",
];

/// 不占普通准入槽的本地 UI 动作：普通槽满时仍可执行，不产生 bridge 请求堆积。
const CLEANUP_METHODS: &[&str] = &[
  "browserNativeLayout",
  "browserNativeStatus",
  "browserNativeClose",
  "hide",
  "haptic",
  "reconnect",
  // 屏幕布局/状态/关闭是高频本地 UI 动作，不占普通准入槽。
  "screenLayout",
  "screenStatus",
  "screenClose",
];

/// 观察取消、更新取消与中心文件取消共用独立异步额度：不占普通 24 槽，满额时在有界队列内异步等待。
const CLIENT_CLEANUP_METHODS: &[&str] = &[
  "cancelObservation",
  "clientUnobserve",
  "updateCancel",
  "centerFilesCancel",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RequestSlotKind {
  Ordinary,
  ClientCleanup,
  Exempt,
}

fn classify_request_slot(method: &str) -> RequestSlotKind {
  if CLIENT_CLEANUP_METHODS.contains(&method) {
    RequestSlotKind::ClientCleanup
  } else if CLEANUP_METHODS.contains(&method) {
    RequestSlotKind::Exempt
  } else {
    RequestSlotKind::Ordinary
  }
}

/// 归一化后的错误形状，前端按固定三态处理，不重试。
#[derive(Debug, Clone, Serialize)]
pub struct MobileHostError {
  pub code: String,
  pub message: String,
  pub outcome: String,
}

impl MobileHostError {
  fn new(code: &str, message: impl Into<String>, outcome: &str) -> Self {
    let code = code.trim();
    Self {
      code: if code.is_empty() {
        "INTERNAL".to_string()
      } else {
        code.to_string()
      },
      message: bound_message(message.into()),
      outcome: normalize_outcome(outcome).to_string(),
    }
  }

  /// 结构不合法（缺字段/无法解析）：不能证明未发送，保守按 `unconfirmed`。
  fn structural() -> Self {
    Self::new("INTERNAL", "原生 Host 响应结构无效", "unconfirmed")
  }

  /// 框架/JNI/传输层失败：同样不推断 not-sent。
  #[cfg(target_os = "android")]
  fn from_transport(error: PluginInvokeError) -> Self {
    match error {
      PluginInvokeError::InvokeRejected(rejection) => {
        let code = rejection.code.unwrap_or_default();
        Self::new(code.trim(), rejection.message.unwrap_or_default(), "unconfirmed")
      }
      PluginInvokeError::CannotDeserializeResponse(_) => Self::structural(),
      _ => Self::new("UNAVAILABLE", "原生 Host 通道不可用", "unconfirmed"),
    }
  }

  /// Kotlin 私有错误结构：code/message/outcome 原样保留（含 `EVENT_STREAM_CLOSED`），
  /// 仅缺失或非法 outcome 收敛为 `unconfirmed`，绝不改写成 Host 业务错误。
  fn from_native(error: Option<NativeFailure>) -> Self {
    match error {
      Some(failure) => Self::new(
        failure.code.unwrap_or_default().trim(),
        failure.message.unwrap_or_default(),
        failure.outcome.unwrap_or_default().as_str(),
      ),
      None => Self::structural(),
    }
  }
}

fn normalize_outcome(outcome: &str) -> &'static str {
  match outcome {
    "not-sent" => "not-sent",
    "responded" => "responded",
    _ => "unconfirmed",
  }
}

fn bound_message(message: String) -> String {
  let trimmed = message.trim();
  if trimmed.is_empty() {
    return "Host 操作失败".to_string();
  }
  trimmed.chars().take(MAX_ERROR_MESSAGE_CHARS).collect()
}

#[derive(Debug, Deserialize)]
struct NativeReply {
  ok: bool,
  #[serde(default)]
  result: Value,
  #[serde(default)]
  error: Option<NativeFailure>,
}

#[derive(Debug, Deserialize)]
struct NativeFailure {
  #[serde(default)]
  code: Option<String>,
  #[serde(default)]
  message: Option<String>,
  #[serde(default)]
  outcome: Option<String>,
}

/// 解包 Kotlin `NativeReply`，返回原有公开结果或原有错误三态。
fn decode_reply<T: DeserializeOwned>(reply: Value) -> Result<T, MobileHostError> {
  let native: NativeReply = serde_json::from_value(reply).map_err(|_| MobileHostError::structural())?;
  if native.ok {
    serde_json::from_value(native.result).map_err(|_| MobileHostError::structural())
  } else {
    Err(MobileHostError::from_native(native.error))
  }
}

#[cfg(target_os = "android")]
async fn call_native(
  plugin: &PluginHandle<Wry>,
  command: &str,
  payload: Value,
) -> Result<Value, MobileHostError> {
  plugin
    .run_mobile_plugin_async::<Value>(command, payload)
    .await
    .map_err(MobileHostError::from_transport)
}

/// 进程内共享的轻量级截止时间调度器：单后台线程按最早截止时间休眠并唤醒超时等待者。
struct TimerQueue {
  next_seq: u64,
  entries: BTreeMap<(Instant, u64), Weak<PoolInner>>,
}

struct DeadlineScheduler {
  queue: Arc<(Mutex<TimerQueue>, Condvar)>,
}

impl DeadlineScheduler {
  fn global() -> &'static Self {
    static SCHEDULER: OnceLock<DeadlineScheduler> = OnceLock::new();
    SCHEDULER.get_or_init(|| {
      let queue = Arc::new((
        Mutex::new(TimerQueue {
          next_seq: 0,
          entries: BTreeMap::new(),
        }),
        Condvar::new(),
      ));
      let bg = queue.clone();
      let _ = std::thread::Builder::new()
        .name("pibot-slot-timer".to_string())
        .spawn(move || Self::run_loop(bg));
      Self { queue }
    })
  }

  fn schedule(&self, deadline: Instant, pool: Weak<PoolInner>) -> (Instant, u64) {
    let (lock, cvar) = &*self.queue;
    let mut q = lock.lock().unwrap_or_else(|e| e.into_inner());
    let seq = q.next_seq;
    q.next_seq = q.next_seq.wrapping_add(1);
    let key = (deadline, seq);
    let should_notify = q
      .entries
      .first_key_value()
      .map(|((first_deadline, _), _)| deadline < *first_deadline)
      .unwrap_or(true);
    q.entries.insert(key, pool);
    if should_notify {
      cvar.notify_one();
    }
    key
  }

  fn cancel(&self, key: (Instant, u64)) {
    let (lock, _) = &*self.queue;
    let mut q = lock.lock().unwrap_or_else(|e| e.into_inner());
    q.entries.remove(&key);
  }

  fn run_loop(queue: Arc<(Mutex<TimerQueue>, Condvar)>) {
    let (lock, cvar) = &*queue;
    loop {
      let mut due_pools: Vec<Arc<PoolInner>> = Vec::new();
      {
        let mut q = lock.lock().unwrap_or_else(|e| e.into_inner());
        loop {
          let Some((&(next_deadline, _), _)) = q.entries.first_key_value() else {
            q = cvar.wait(q).unwrap_or_else(|e| e.into_inner());
            continue;
          };
          let now = Instant::now();
          if next_deadline <= now {
            while let Some((&(deadline, _), _)) = q.entries.first_key_value() {
              if deadline > now {
                break;
              }
              if let Some((_, weak_pool)) = q.entries.pop_first() {
                if let Some(pool) = weak_pool.upgrade() {
                  if !due_pools.iter().any(|existing| Arc::ptr_eq(existing, &pool)) {
                    due_pools.push(pool);
                  }
                }
              }
            }
            break;
          }
          let wait_dur = next_deadline.saturating_duration_since(now);
          let (guard, _) = cvar
            .wait_timeout(q, wait_dur)
            .unwrap_or_else(|e| e.into_inner());
          q = guard;
        }
      }
      let now = Instant::now();
      for pool in due_pools {
        pool.expire_due(now);
      }
    }
  }
}

struct WaiterRecord {
  id: u64,
  deadline: Instant,
  waker: Option<Waker>,
}

struct PoolState {
  in_flight: usize,
  next_waiter_id: u64,
  waiters: VecDeque<WaiterRecord>,
  granted: HashSet<u64>,
}

struct PoolInner {
  max_in_flight: usize,
  max_waiters: usize,
  queued_waiters: AtomicUsize,
  state: Mutex<PoolState>,
}

impl PoolInner {
  fn purge_expired_locked(state: &mut PoolState, now: Instant, wakers: &mut Vec<Waker>) {
    let mut idx = 0;
    while idx < state.waiters.len() {
      if state.waiters[idx].deadline <= now {
        if let Some(record) = state.waiters.remove(idx) {
          if let Some(waker) = record.waker {
            wakers.push(waker);
          }
        }
      } else {
        idx += 1;
      }
    }
  }

  fn release(&self) {
    let mut wakers_to_wake = Vec::new();
    {
      let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
      let now = Instant::now();
      let mut handed_off = false;
      while let Some(front) = state.waiters.pop_front() {
        if front.deadline <= now {
          if let Some(waker) = front.waker {
            wakers_to_wake.push(waker);
          }
          continue;
        }
        state.granted.insert(front.id);
        if let Some(waker) = front.waker {
          wakers_to_wake.push(waker);
        }
        handed_off = true;
        break;
      }
      self
        .queued_waiters
        .store(state.waiters.len(), Ordering::Release);
      if !handed_off {
        debug_assert!(state.in_flight > 0);
        state.in_flight = state.in_flight.saturating_sub(1);
      }
    }
    for waker in wakers_to_wake {
      waker.wake();
    }
  }

  fn expire_due(&self, now: Instant) {
    let mut wakers_to_wake = Vec::new();
    {
      let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
      Self::purge_expired_locked(&mut state, now, &mut wakers_to_wake);
      self
        .queued_waiters
        .store(state.waiters.len(), Ordering::Release);
    }
    for waker in wakers_to_wake {
      waker.wake();
    }
  }
}

/// 持住一个已占用的异步额度，析构时自动归还（并优先按 FIFO 移交给下一位有效等待者）。
struct SlotPermit {
  pool: Arc<PoolInner>,
}

impl Drop for SlotPermit {
  fn drop(&mut self) {
    self.pool.release();
  }
}

enum AcquireState {
  Ready(Option<SlotPermit>),
  Rejected,
  Waiting {
    pool: Arc<PoolInner>,
    id: u64,
    deadline: Instant,
    timer_key: Option<(Instant, u64)>,
  },
  Done,
}

struct AcquireFuture {
  state: AcquireState,
}

impl Future for AcquireFuture {
  type Output = Option<SlotPermit>;

  fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
    let this = self.get_mut();
    let mut transition_done = false;
    let result = match &mut this.state {
      AcquireState::Ready(permit) => {
        transition_done = true;
        Poll::Ready(permit.take())
      }
      AcquireState::Rejected => {
        transition_done = true;
        Poll::Ready(None)
      }
      AcquireState::Done => Poll::Ready(None),
      AcquireState::Waiting {
        pool,
        id,
        deadline,
        timer_key,
      } => {
        let waiter_id = *id;
        let waiter_deadline = *deadline;
        let pool_ref = pool.clone();

        enum PollOutcome {
          Granted,
          Expired,
          StillWaiting,
        }

        let outcome = {
          let mut state = pool_ref.state.lock().unwrap_or_else(|e| e.into_inner());
          if state.granted.remove(&waiter_id) {
            PollOutcome::Granted
          } else if let Some(pos) = state.waiters.iter().position(|w| w.id == waiter_id) {
            if Instant::now() >= waiter_deadline {
              state.waiters.remove(pos);
              pool_ref
                .queued_waiters
                .store(state.waiters.len(), Ordering::Release);
              PollOutcome::Expired
            } else {
              state.waiters[pos].waker = Some(cx.waker().clone());
              PollOutcome::StillWaiting
            }
          } else {
            PollOutcome::Expired
          }
        };

        match outcome {
          PollOutcome::Granted => {
            if let Some(key) = timer_key.take() {
              DeadlineScheduler::global().cancel(key);
            }
            transition_done = true;
            Poll::Ready(Some(SlotPermit { pool: pool_ref }))
          }
          PollOutcome::Expired => {
            if let Some(key) = timer_key.take() {
              DeadlineScheduler::global().cancel(key);
            }
            transition_done = true;
            Poll::Ready(None)
          }
          PollOutcome::StillWaiting => {
            if timer_key.is_none() {
              *timer_key = Some(
                DeadlineScheduler::global().schedule(waiter_deadline, Arc::downgrade(&pool_ref)),
              );
            }
            Poll::Pending
          }
        }
      }
    };
    if transition_done {
      this.state = AcquireState::Done;
    }
    result
  }
}

impl Drop for AcquireFuture {
  fn drop(&mut self) {
    if let AcquireState::Waiting {
      pool,
      id,
      timer_key,
      ..
    } = std::mem::replace(&mut self.state, AcquireState::Done)
    {
      if let Some(key) = timer_key {
        DeadlineScheduler::global().cancel(key);
      }
      let should_release = {
        let mut state = pool.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.granted.remove(&id) {
          true
        } else {
          if let Some(pos) = state.waiters.iter().position(|w| w.id == id) {
            state.waiters.remove(pos);
            pool
              .queued_waiters
              .store(state.waiters.len(), Ordering::Release);
          }
          false
        }
      };
      if should_release {
        pool.release();
      }
    }
  }
}

/// 有界异步信号量池：支持并发上限、有界 FIFO 等待队列（溢出立即拒绝）与等待超时。
struct BoundedAsyncPool {
  inner: Arc<PoolInner>,
  timeout: Duration,
}

impl BoundedAsyncPool {
  fn new(max_in_flight: usize, max_waiters: usize, timeout: Duration) -> Self {
    assert!(max_in_flight > 0, "max_in_flight must be > 0");
    Self {
      inner: Arc::new(PoolInner {
        max_in_flight,
        max_waiters,
        queued_waiters: AtomicUsize::new(0),
        state: Mutex::new(PoolState {
          in_flight: 0,
          next_waiter_id: 1,
          waiters: VecDeque::new(),
          granted: HashSet::new(),
        }),
      }),
      timeout,
    }
  }

  fn acquire(&self) -> AcquireFuture {
    self.acquire_with_timeout(self.timeout)
  }

  fn acquire_with_timeout(&self, timeout: Duration) -> AcquireFuture {
    let mut expired_wakers = Vec::new();
    let initial_state = {
      let mut state = self.inner.state.lock().unwrap_or_else(|e| e.into_inner());
      let now = Instant::now();
      PoolInner::purge_expired_locked(&mut state, now, &mut expired_wakers);
      self
        .inner
        .queued_waiters
        .store(state.waiters.len(), Ordering::Release);

      if state.in_flight < self.inner.max_in_flight && state.waiters.is_empty() {
        state.in_flight += 1;
        AcquireState::Ready(Some(SlotPermit {
          pool: self.inner.clone(),
        }))
      } else if state.waiters.len() >= self.inner.max_waiters {
        AcquireState::Rejected
      } else {
        let id = state.next_waiter_id;
        state.next_waiter_id = state.next_waiter_id.wrapping_add(1);
        let deadline = now + timeout;
        state.waiters.push_back(WaiterRecord {
          id,
          deadline,
          waker: None,
        });
        self
          .inner
          .queued_waiters
          .store(state.waiters.len(), Ordering::Release);
        AcquireState::Waiting {
          pool: self.inner.clone(),
          id,
          deadline,
          timer_key: None,
        }
      }
    };
    for waker in expired_wakers {
      waker.wake();
    }
    AcquireFuture {
      state: initial_state,
    }
  }

  #[cfg(test)]
  fn in_flight(&self) -> usize {
    self
      .inner
      .state
      .lock()
      .unwrap_or_else(|e| e.into_inner())
      .in_flight
  }

  #[cfg(test)]
  fn queued_waiters(&self) -> usize {
    self.inner.queued_waiters.load(Ordering::Acquire)
  }
}

/// 三类完全隔离的异步准入池：
/// - `ordinary`：普通请求（24 并行 + 128 等待队列 / 15s 超时）
/// - `client_cleanup`：观察/取消清理（8 并行 + 64 等待队列 / 10s 超时）
/// - `listen`：事件流建连（2 并行 + 16 等待队列 / 10s 超时），绝不被普通请求阻塞
struct CommandSlots {
  ordinary: BoundedAsyncPool,
  client_cleanup: BoundedAsyncPool,
  listen: BoundedAsyncPool,
}

impl Default for CommandSlots {
  fn default() -> Self {
    Self {
      ordinary: BoundedAsyncPool::new(
        MAX_ORDINARY_IN_FLIGHT,
        MAX_ORDINARY_WAITERS,
        ORDINARY_ACQUIRE_TIMEOUT,
      ),
      client_cleanup: BoundedAsyncPool::new(
        MAX_CLIENT_CLEANUP_IN_FLIGHT,
        MAX_CLIENT_CLEANUP_WAITERS,
        CLIENT_CLEANUP_ACQUIRE_TIMEOUT,
      ),
      listen: BoundedAsyncPool::new(
        MAX_LISTEN_IN_FLIGHT,
        MAX_LISTEN_WAITERS,
        LISTEN_ACQUIRE_TIMEOUT,
      ),
    }
  }
}

impl CommandSlots {
  fn acquire_ordinary(&self) -> AcquireFuture {
    self.ordinary.acquire()
  }

  fn acquire_client_cleanup(&self) -> AcquireFuture {
    self.client_cleanup.acquire()
  }

  fn acquire_listen(&self) -> AcquireFuture {
    self.listen.acquire()
  }
}

/// 当前前端监听通道；generation 用于防止旧 listen/unlisten 清理新流。
#[cfg(target_os = "android")]
struct ListenerSlot {
  generation: u64,
  channel: Channel<Value>,
  failed: AtomicBool,
}

/// 每进程唯一的原生事件代理通道 + 当前前端监听槽。
#[cfg(target_os = "android")]
#[derive(Default)]
struct EventHub {
  plugin: OnceLock<PluginHandle<Wry>>,
  current: Mutex<Option<Arc<ListenerSlot>>>,
  generations: AtomicU64,
  slots: CommandSlots,
}

#[cfg(target_os = "android")]
impl EventHub {
  fn next_generation(&self) -> u64 {
    self.generations.fetch_add(1, Ordering::AcqRel) + 1
  }

  fn install(&self, listener: Arc<ListenerSlot>) {
    *self.current.lock().unwrap() = Some(listener);
  }

  fn clear_generation(&self, generation: u64) {
    let mut guard = self.current.lock().unwrap();
    if guard.as_ref().map(|slot| slot.generation) == Some(generation) {
      *guard = None;
    }
  }

  fn current_generation(&self) -> Option<u64> {
    self.current.lock().unwrap().as_ref().map(|slot| slot.generation)
  }

  /// 原生事件代理：原样转发 envelope，发送失败时异步通知 Kotlin 只失败当前在途 id。
  fn forward(&self, body: InvokeResponseBody) -> tauri::Result<()> {
    let envelope = match body {
      InvokeResponseBody::Json(json_text) => serde_json::from_str::<Value>(&json_text).ok(),
      InvokeResponseBody::Raw(_) => None,
    };
    let Some(envelope) = envelope else {
      return Ok(());
    };
    let slot = self.current.lock().unwrap().clone();
    let Some(slot) = slot else {
      return Ok(());
    };
    if slot.failed.load(Ordering::Acquire) {
      return Ok(());
    }
    if slot.channel.send(envelope.clone()).is_ok() {
      return Ok(());
    }
    slot.failed.store(true, Ordering::Release);
    let delivery_id = envelope
      .get("deliveryId")
      .and_then(Value::as_str)
      .filter(|id| !id.is_empty());
    if let Some(delivery_id) = delivery_id {
      self.notify_event_stream_closed(delivery_id.to_string());
    }
    Ok(())
  }

  fn notify_event_stream_closed(&self, delivery_id: String) {
    let Some(plugin) = self.plugin.get().cloned() else {
      return;
    };
    // 内部 helper，不属于公开四命令，也不接收任意 JS 输入；失败不重试。
    tauri::async_runtime::spawn(async move {
      let _ = plugin
        .run_mobile_plugin_async::<Value>("eventsFailed", json!({ "deliveryId": delivery_id }))
        .await;
    });
  }
}

#[cfg(target_os = "android")]
struct HostBridge {
  plugin: PluginHandle<Wry>,
  hub: Arc<EventHub>,
  /// 交给 Kotlin 的唯一原生代理通道；前端 Channel 逐个 listen 换入槽位。
  proxy: Channel<Value>,
}

/// Android 上资产走 `https://tauri.localhost`；不放宽到任意来源。
#[cfg(target_os = "android")]
fn is_allowed_tauri_origin(url: &tauri::Url) -> bool {
  url.scheme() == "https" && url.host_str() == Some("tauri.localhost")
}

/// 命令信任边界：只接受主 webview 且来源必须是 `https://tauri.localhost`。
#[cfg(target_os = "android")]
fn ensure_main_origin(webview: &Webview) -> Result<(), MobileHostError> {
  if webview.label() != MAIN_WEBVIEW_LABEL {
    return Err(MobileHostError::new(
      "UNAUTHORIZED",
      "仅允许主界面调用 Host 桥",
      "not-sent",
    ));
  }
  match webview.url() {
    Ok(url) if is_allowed_tauri_origin(&url) => Ok(()),
    _ => Err(MobileHostError::new(
      "UNAUTHORIZED",
      "仅允许主界面来源调用 Host 桥",
      "not-sent",
    )),
  }
}

fn busy() -> MobileHostError {
  MobileHostError::new("RPC_BUSY", "并行 Host 请求已达上限", "not-sent")
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn mobile_host_request(
  webview: Webview,
  state: State<'_, HostBridge>,
  method: String,
  params: Value,
) -> Result<Value, MobileHostError> {
  ensure_main_origin(&webview)?;
  if !ALLOWED_METHODS.contains(&method.as_str()) {
    return Err(MobileHostError::new(
      "INVALID_ARGUMENT",
      "不支持的 Host 方法",
      "not-sent",
    ));
  }
  let params = match params {
    Value::Null => json!({}),
    Value::Object(map) => Value::Object(map),
    _ => {
      return Err(MobileHostError::new(
        "INVALID_ARGUMENT",
        "params 必须是对象",
        "not-sent",
      ))
    }
  };
  let slot_kind = classify_request_slot(method.as_str());
  let payload = json!({ "method": method, "params": params });
  let encoded_len = serde_json::to_string(&payload)
    .map_err(|_| MobileHostError::structural())?
    .len();
  if encoded_len > MAX_REQUEST_BYTES {
    return Err(MobileHostError::new(
      "REQUEST_TOO_LARGE",
      "Host 请求超过 40MiB",
      "not-sent",
    ));
  }

  let hub = state.hub.clone();
  let plugin = state.plugin.clone();
  let _slot = match slot_kind {
    RequestSlotKind::ClientCleanup => {
      Some(hub.slots.acquire_client_cleanup().await.ok_or_else(busy)?)
    }
    RequestSlotKind::Exempt => None,
    RequestSlotKind::Ordinary => Some(hub.slots.acquire_ordinary().await.ok_or_else(busy)?),
  };

  let reply = call_native(&plugin, "request", payload).await?;
  decode_reply::<Value>(reply)
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn mobile_host_listen(
  webview: Webview,
  state: State<'_, HostBridge>,
  on_event: Channel<Value>,
) -> Result<Value, MobileHostError> {
  ensure_main_origin(&webview)?;
  let hub = state.hub.clone();
  let plugin = state.plugin.clone();
  let proxy = state.proxy.clone();

  let _slot = hub.slots.acquire_listen().await.ok_or_else(busy)?;

  // 先挂槽再调用原生：listen 结果返回前的帧也能到前端（前端按 streamId 前缀缓冲）。
  let generation = hub.next_generation();
  let listener = Arc::new(ListenerSlot {
    generation,
    channel: on_event,
    failed: AtomicBool::new(false),
  });
  hub.install(listener);

  let reply = call_native(&plugin, "listen", json!({ "onEvent": proxy })).await;
  let result = reply.and_then(decode_reply::<Value>);
  match result {
    Ok(value) => {
      let stream_id = value
        .get("streamId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
      if stream_id.is_empty() {
        hub.clear_generation(generation);
        return Err(MobileHostError::structural());
      }
      Ok(value)
    }
    Err(error) => {
      hub.clear_generation(generation);
      Err(error)
    }
  }
}

#[cfg(target_os = "android")]
#[derive(Debug, Deserialize, Serialize)]
struct AckResult {
  acknowledged: bool,
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn mobile_host_ack(
  webview: Webview,
  state: State<'_, HostBridge>,
  delivery_id: String,
) -> Result<AckResult, MobileHostError> {
  ensure_main_origin(&webview)?;
  if delivery_id.trim().is_empty() {
    return Err(MobileHostError::new(
      "INVALID_ARGUMENT",
      "deliveryId 不能为空",
      "not-sent",
    ));
  }
  let plugin = state.plugin.clone();
  let reply = call_native(&plugin, "ack", json!({ "deliveryId": delivery_id })).await?;
  decode_reply::<AckResult>(reply)
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn mobile_host_unlisten(
  webview: Webview,
  state: State<'_, HostBridge>,
) -> Result<Value, MobileHostError> {
  ensure_main_origin(&webview)?;
  let hub = state.hub.clone();
  let plugin = state.plugin.clone();
  let generation = hub.current_generation();

  let reply = call_native(&plugin, "unlisten", json!({})).await;
  // 只清调用时的那一代，旧 unlisten 完成不得移除新流。
  if let Some(generation) = generation {
    hub.clear_generation(generation);
  }
  decode_reply::<Value>(reply?)
}

#[cfg(target_os = "android")]
fn navigation_guard() -> TauriPlugin<Wry> {
  PluginBuilder::<Wry, ()>::new("navigation-guard")
    .on_navigation(|webview, url| {
      webview.label() == MAIN_WEBVIEW_LABEL && is_allowed_tauri_origin(url)
    })
    .build()
}

/// 注册本进程内唯一的 Kotlin 插件；注册失败直接让 App 启动失败，不留占位实现。
#[cfg(target_os = "android")]
fn host_plugin() -> TauriPlugin<Wry> {
  let builder = PluginBuilder::<Wry, ()>::new(PLUGIN_NAME)
    .setup(|app, api| {
      let hub = Arc::new(EventHub::default());
      let proxy = {
        let hub = hub.clone();
        Channel::<Value>::new(move |body| hub.forward(body))
      };
      let plugin = api.register_android_plugin(PLUGIN_PACKAGE, PLUGIN_CLASS)?;
      let _ = hub.plugin.set(plugin.clone());
      let _ = app.manage(HostBridge {
        plugin,
        hub,
        proxy,
      });
      Ok(())
    });
  // Activity 最终销毁后由 Java 终止 UI 进程，避免 tao 的 C 全局析构与绘图线程冲突。
  let builder = builder.on_event(|_app, event| {
    if let tauri::RunEvent::ExitRequested { code: None, api, .. } = event {
      api.prevent_exit();
    }
  });
  builder.build()
}

#[cfg(target_os = "android")]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(navigation_guard())
    .plugin(host_plugin())
    .invoke_handler(tauri::generate_handler![
      mobile_host_request,
      mobile_host_listen,
      mobile_host_ack,
      mobile_host_unlisten,
    ])
    .run(tauri::generate_context!())
    .expect("failed to run the pibot mobile UI");
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn bounded_pool_queues_and_hands_off_in_fifo_order() {
    tauri::async_runtime::block_on(async {
      let pool = BoundedAsyncPool::new(2, 4, Duration::from_secs(2));
      let p1 = pool.acquire().await.expect("slot 1");
      let p2 = pool.acquire().await.expect("slot 2");
      assert_eq!(pool.in_flight(), 2);
      assert_eq!(pool.queued_waiters(), 0);

      let fut1 = pool.acquire();
      let fut2 = pool.acquire();
      assert_eq!(pool.queued_waiters(), 2);

      let order = Arc::new(Mutex::new(Vec::<usize>::new()));
      let (got1_tx, mut got1_rx) = tauri::async_runtime::channel::<()>(1);
      let (rel1_tx, mut rel1_rx) = tauri::async_runtime::channel::<()>(1);
      let (got2_tx, mut got2_rx) = tauri::async_runtime::channel::<()>(1);

      let order1 = order.clone();
      let t1 = tauri::async_runtime::spawn(async move {
        let permit = fut1.await.expect("waiter 1 should acquire");
        order1.lock().unwrap().push(1);
        got1_tx.send(()).await.unwrap();
        let _ = rel1_rx.recv().await;
        drop(permit);
      });

      let order2 = order.clone();
      let t2 = tauri::async_runtime::spawn(async move {
        let permit = fut2.await.expect("waiter 2 should acquire");
        order2.lock().unwrap().push(2);
        got2_tx.send(()).await.unwrap();
        drop(permit);
      });

      drop(p1);
      got1_rx.recv().await.expect("waiter 1 notified");
      assert_eq!(pool.in_flight(), 2);
      assert_eq!(pool.queued_waiters(), 1);

      drop(p2);
      got2_rx.recv().await.expect("waiter 2 notified");
      rel1_tx.send(()).await.unwrap();

      t1.await.unwrap();
      t2.await.unwrap();

      assert_eq!(*order.lock().unwrap(), vec![1, 2]);
      assert_eq!(pool.in_flight(), 0);
      assert_eq!(pool.queued_waiters(), 0);
    });
  }

  #[test]
  fn bounded_pool_sheds_immediately_when_waiter_cap_reached() {
    tauri::async_runtime::block_on(async {
      let pool = BoundedAsyncPool::new(2, 3, Duration::from_secs(5));
      let p1 = pool.acquire().await.expect("slot 1");
      let p2 = pool.acquire().await.expect("slot 2");

      let w1 = pool.acquire();
      let w2 = pool.acquire();
      let w3 = pool.acquire();
      assert_eq!(pool.queued_waiters(), 3);

      let start = Instant::now();
      let overflow = pool.acquire().await;
      assert!(overflow.is_none(), "overflow waiter must shed immediately");
      assert!(start.elapsed() < Duration::from_secs(1));
      assert_eq!(pool.queued_waiters(), 3);

      drop(p1);
      drop(p2);
      let g1 = w1.await.expect("waiter 1");
      let g2 = w2.await.expect("waiter 2");
      drop(g1);
      let g3 = w3.await.expect("waiter 3");
      drop(g2);
      drop(g3);

      assert_eq!(pool.in_flight(), 0);
      assert_eq!(pool.queued_waiters(), 0);
    });
  }

  #[test]
  fn bounded_pool_times_out_when_slots_stay_saturated() {
    tauri::async_runtime::block_on(async {
      let pool = BoundedAsyncPool::new(1, 4, Duration::from_millis(60));
      let p1 = pool.acquire().await.expect("slot 1");

      let start = Instant::now();
      let timed_out = pool.acquire().await;
      assert!(timed_out.is_none(), "saturated pool must time out waiter");
      let elapsed = start.elapsed();
      assert!(elapsed >= Duration::from_millis(50));
      assert!(elapsed < Duration::from_secs(3));
      assert_eq!(pool.in_flight(), 1);
      assert_eq!(pool.queued_waiters(), 0);

      drop(p1);
      assert_eq!(pool.in_flight(), 0);

      let p2 = pool.acquire().await.expect("slot available after release");
      drop(p2);
      assert_eq!(pool.in_flight(), 0);
    });
  }

  #[test]
  fn dropped_waiting_future_cleans_queue_and_passes_granted_permit() {
    tauri::async_runtime::block_on(async {
      let pool = BoundedAsyncPool::new(1, 2, Duration::from_secs(5));
      let p1 = pool.acquire().await.expect("slot 1");

      // Drop while still waiting in queue.
      let dropped_waiter = pool.acquire();
      assert_eq!(pool.queued_waiters(), 1);
      drop(dropped_waiter);
      assert_eq!(pool.queued_waiters(), 0);
      assert_eq!(pool.in_flight(), 1);

      // Drop after release() already handed a permit to w1 before w1 was polled.
      let w1 = pool.acquire();
      let w2 = pool.acquire();
      assert_eq!(pool.queued_waiters(), 2);

      drop(p1);
      assert_eq!(pool.in_flight(), 1);
      assert_eq!(pool.queued_waiters(), 1);

      drop(w1);
      assert_eq!(pool.in_flight(), 1);
      assert_eq!(pool.queued_waiters(), 0);

      let p2 = w2
        .await
        .expect("dropping granted waiter must hand off permit to next waiter");
      assert_eq!(pool.in_flight(), 1);
      drop(p2);
      assert_eq!(pool.in_flight(), 0);
      assert_eq!(pool.queued_waiters(), 0);
    });
  }

  #[test]
  fn command_slots_isolates_ordinary_cleanup_and_listen_pools() {
    tauri::async_runtime::block_on(async {
      let slots = CommandSlots::default();
      let mut ordinary_permits = Vec::with_capacity(MAX_ORDINARY_IN_FLIGHT);
      for _ in 0..MAX_ORDINARY_IN_FLIGHT {
        ordinary_permits.push(
          slots
            .acquire_ordinary()
            .await
            .expect("ordinary permit within capacity"),
        );
      }
      assert_eq!(slots.ordinary.in_flight(), MAX_ORDINARY_IN_FLIGHT);

      // 25th ordinary request queues rather than rejecting immediately.
      let queued_ordinary = slots.acquire_ordinary();
      assert_eq!(slots.ordinary.queued_waiters(), 1);

      // Dedicated listen pool (2 permits) is never starved by saturated ordinary pool.
      let mut listen_permits = Vec::with_capacity(MAX_LISTEN_IN_FLIGHT);
      for _ in 0..MAX_LISTEN_IN_FLIGHT {
        listen_permits.push(
          slots
            .acquire_listen()
            .await
            .expect("listen permit must bypass ordinary pool"),
        );
      }
      assert_eq!(slots.listen.in_flight(), MAX_LISTEN_IN_FLIGHT);

      // Dedicated client cleanup pool (8 permits) is never starved by saturated ordinary pool.
      let mut cleanup_permits = Vec::with_capacity(MAX_CLIENT_CLEANUP_IN_FLIGHT);
      for _ in 0..MAX_CLIENT_CLEANUP_IN_FLIGHT {
        cleanup_permits.push(
          slots
            .acquire_client_cleanup()
            .await
            .expect("cleanup permit must bypass ordinary pool"),
        );
      }
      assert_eq!(
        slots.client_cleanup.in_flight(),
        MAX_CLIENT_CLEANUP_IN_FLIGHT
      );

      // Releasing one ordinary permit wakes the 25th ordinary waiter.
      ordinary_permits.pop();
      let p25 = queued_ordinary
        .await
        .expect("queued 25th ordinary request should acquire after release");
      drop(p25);
      drop(ordinary_permits);
      drop(listen_permits);
      drop(cleanup_permits);

      assert_eq!(slots.ordinary.in_flight(), 0);
      assert_eq!(slots.ordinary.queued_waiters(), 0);
      assert_eq!(slots.client_cleanup.in_flight(), 0);
      assert_eq!(slots.client_cleanup.queued_waiters(), 0);
      assert_eq!(slots.listen.in_flight(), 0);
      assert_eq!(slots.listen.queued_waiters(), 0);
    });
  }

  #[test]
  fn request_slot_classification_and_busy_error_shape() {
    assert_eq!(
      classify_request_slot("cancelObservation"),
      RequestSlotKind::ClientCleanup
    );
    assert_eq!(
      classify_request_slot("clientUnobserve"),
      RequestSlotKind::ClientCleanup
    );
    assert_eq!(
      classify_request_slot("updateCancel"),
      RequestSlotKind::ClientCleanup
    );
    assert_eq!(
      classify_request_slot("centerFilesCancel"),
      RequestSlotKind::ClientCleanup
    );
    assert_eq!(classify_request_slot("hide"), RequestSlotKind::Exempt);
    assert_eq!(classify_request_slot("screenClose"), RequestSlotKind::Exempt);
    assert_eq!(classify_request_slot("call"), RequestSlotKind::Ordinary);
    assert_eq!(classify_request_slot("observe"), RequestSlotKind::Ordinary);
    assert_eq!(
      classify_request_slot("clientRequest"),
      RequestSlotKind::Ordinary
    );

    let err = busy();
    assert_eq!(err.code, "RPC_BUSY");
    assert_eq!(err.outcome, "not-sent");
  }
}
