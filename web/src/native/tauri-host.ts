// M18 mobile（Tauri 辅助进程）Host 传输：Tauri 命令 → android-host 插件的同进程私有 Binder 会话。
// 4 个命令：mobile_host_request(method,params) / mobile_host_listen(onEvent) /
// mobile_host_ack(deliveryId) / mobile_host_unlisten()；事件帧
// {deliveryId, event:'hostFrame'|'voiceEvent'|'clientFrame', data:<DTO>}；
// listen 结果必须为 {listening:true, streamId:'<uuid>:<generation>'}，deliveryId = streamId + ':' + sequence。
// M20 远端页（其他设备）复用同一个 mobile_host_request，method 为 clientRequest/clientObserve/
// clientUnobserve，事件为同一流上的 clientFrame（不是公开 listener 名）。
// native/index.ts 装配此 Tauri 适配器。
// 本适配器只转发 start/stop 原生动作；客户端生命周期负责自动启动 Host，snapshot 仅读状态。
import { Channel, invoke } from '@tauri-apps/api/core';
import type {
  CenterFileKind,
  CenterFileListResponse,
  CenterFilePolicy,
  CenterFileRecord,
  CenterFileResolveResponse,
} from '../../../center-contract/index.js';
import type { DesktopObservationEvent } from '../../../host-core/desktop-client.js';
import type { LiveTarget, ScopesLiveTarget } from '../../../host-core/index.js';
import {
  CENTER_FILE_RESOLVE_BATCH_LIMIT,
  resolveCenterFileBatches,
  uniqueCenterFileIds,
} from '../center-files/resolveBatches.ts';
import type { CenterFileUploadProgress, CenterFilesTransport } from '../center-files/types.ts';
import type {
  BotHostPickImagesResult, BotHostPlugin, CenterSettings, HostCallResult, HostFrameEvent,
  HostSettings, HostSettingsPayload, HostSnapshot, HostStatus, HostVoiceEvent,
  HostVoiceSaveInput, HostVoiceSettings, OnboardingActionName, OnboardingStatus,
  PairCenterResult, PluginListenerHandle,
} from './index';

// clientFrame 只给手机远端页内部使用；center-files-* 给中心文件库失效与上传进度事件使用；
// center-change 给任务/Bot目录/能力推送失效通知使用（桥接为 window CustomEvent）。
type HostEvent =
  | 'hostFrame'
  | 'voiceEvent'
  | 'clientFrame'
  | 'center-files-changed'
  | 'center-files-upload-progress'
  | 'center-change';
type EnvelopeEvent = HostEvent | 'streamError';
type Envelope = { deliveryId: string; event: EnvelopeEvent; data: unknown };
type StreamFailure = (error: MobileHostError) => void;
type ListenResult = { listening?: boolean; streamId?: string };
type Capture = { botId: string; requestId: string };
// 一条已打开的传输：epoch 与 channel 身份用于 generation fence。
type Stream = {
  epoch: number;
  channel: Channel<Envelope>;
  streamId: string;
  admitted: boolean;
  dead: boolean;
  buffer: Envelope[];
  bufferBytes: number;
};

const STREAM_CLOSED = 'EVENT_STREAM_CLOSED';
const PRE_ADMISSION_FRAMES = 32;
const PRE_ADMISSION_BYTES = 80 * 1024 * 1024;

/** JS 侧 IPC 并发信号量上限与 P0 交互/写操作预留槽位（P1..P3 最多占用 9 槽，P0 可用全部 12 槽）。 */
export const MAX_CONCURRENT_IPC = 12;
export const P0_RESERVED = 3;
export type IpcPriorityLane = 0 | 1 | 2 | 3;

const MAX_BUSY_RETRIES = 2;

const BYPASS_SCHEDULER_METHODS = new Set<string>([
  'haptic',
  'hide',
  'reconnect',
  'pause',
  'screenLayout',
  'screenStatus',
  'screenClose',
  'browserNativeLayout',
  'browserNativeStatus',
  'browserNativeClose',
  'clientUnobserve',
  'cancelObservation',
  'updateCancel',
  'centerFilesCancel',
  'pickImages',
  'centerFilesPickAndUpload',
  'scanPairingCode',
]);

const P0_DIRECT_METHODS = new Set<string>([
  'start',
  'stop',
  'saveCenterSettings',
  'settingsSet',
  'saveCredentials',
  'saveVoiceSettings',
  'startVoice',
  'finishVoice',
  'cancelVoice',
  'pairCenter',
  'pairCenterWithCode',
  'repairCenterBinding',
  'onboardingAction',
  'openSystemSettings',
  'openCenter',
  'openExternalAuth',
  'screenOpen',
  'screenTakeover',
  'browserNativeOpen',
  'updateDownload',
  'updateInstall',
  'centerFilesDownload',
  'centerFilesOpenDownloaded',
  'centerFilesRename',
  'centerFilesDelete',
]);

const P1_DIRECT_METHODS = new Set<string>([
  'snapshot',
  'status',
  'centerSettings',
  'settingsGet',
  'onboardingStatus',
  'clientLaunchTarget',
  'clientChatVisibility',
]);

const P3_DIRECT_METHODS = new Set<string>([
  'clientChatRead',
  'uiSettings',
  'voiceSettings',
  'updateStatus',
  'updateCheck',
  'centerFilesList',
  'centerFilesResolve',
  'centerFilesPolicy',
  'centerFilesPreview',
  'centerFilesGetViewImportEnabled',
  'centerFilesSetViewImportEnabled',
]);

const P1_READ_CALL_METHODS = new Set<string>([
  'listBots',
  'getBot',
  'findByRequest',
  'getHostInfo',
  'history',
  'getHistory',
  'workHistory',
  'getSubmission',
  'contextStatus',
  'getWorkContext',
  'workContextStatus',
  'getWorkActivity',
  'getScopeState',
  'scopeHistory',
  'getScopeMessage',
  'getScopeMessageDelivery',
  'getAttachment',
]);

const P2_READ_CALL_METHODS = new Set<string>([
  'listScopeStates',
  'listScopeReplicas',
  'getBotBoard',
  'getServiceStatus',
  'getModelCatalog',
  'getBotSoul',
  'assertModelSelectionAllowed',
  'memoryStatus',
  'getMemory',
  'getMemorySource',
  'getShowerStatus',
  'getShowerFrame',
]);

const P1_CLIENT_REQUEST_OPS = new Set<string>([
  'status',
  'center_status',
  'ui_get',
  'devices',
  'pending_list',
  'pending_get',
  'settings_get',
]);

const P2_CLIENT_REQUEST_OPS = new Set<string>([
  'bot_directory',
  'bot_sync',
  'global_task_changes',
  'service_status',
  'center_owner_session',
  'center_model_picker_get',
  'center_bot_model_get',
  'center_bot_cwd_get',
  'center_bot_capabilities_get',
]);

const P3_CLIENT_REQUEST_OPS = new Set<string>([
  'center_bot_avatar_get',
  'center_bot_presets_get',
  'center_runtime_status',
]);

const IDEMPOTENT_DIRECT_READ_METHODS = new Set<string>([
  'snapshot',
  'status',
  'centerSettings',
  'settingsGet',
  'onboardingStatus',
  'uiSettings',
  'voiceSettings',
  'updateStatus',
  'centerFilesList',
  'centerFilesResolve',
  'centerFilesPolicy',
  'centerFilesPreview',
  'centerFilesGetViewImportEnabled',
]);

const SINGLEFLIGHT_DIRECT_METHODS = new Set<string>([
  'snapshot',
  'status',
  'uiSettings',
  'centerSettings',
  'updateStatus',
]);

const CENTER_CHANGE_DOM_EVENTS: Readonly<Record<string, string>> = {
  'tasks-changed': 'pibot:tasks-changed',
  'bot-directory-changed': 'pibot:bot-directory-changed',
  capabilities: 'pibot:center-capabilities',
};

/** 原生 SDK reject 的固定错误形状；消息不含凭据或原始请求体。 */
export class MobileHostError extends Error {
  readonly code: string;
  readonly outcome: string;
  constructor(shape: { code: string; message: string; outcome: string }) {
    super(shape.message ? `${shape.code}: ${shape.message}` : shape.code);
    this.name = 'MobileHostError';
    this.code = shape.code;
    this.outcome = shape.outcome;
  }
}

function toError(error: unknown): MobileHostError {
  if (error instanceof MobileHostError) return error;
  if (typeof error === 'object' && error !== null) {
    // Capacitor reject 把固定 outcome 放在 data.outcome；Rust 已按 NativeReply 展开则直接带 outcome。
    const shape = error as { code?: unknown; message?: unknown; outcome?: unknown; data?: { outcome?: unknown } };
    const outcome = typeof shape.outcome === 'string' ? shape.outcome
      : typeof shape.data?.outcome === 'string' ? shape.data.outcome : 'unconfirmed';
    return new MobileHostError({
      code: typeof shape.code === 'string' ? shape.code : 'INTERNAL',
      message: typeof shape.message === 'string' ? shape.message : '',
      outcome,
    });
  }
  return new MobileHostError({ code: 'INTERNAL', message: typeof error === 'string' ? error : '', outcome: 'unconfirmed' });
}

const streamClosed = () => new MobileHostError({ code: STREAM_CLOSED, message: '事件流未就绪，请显式重连', outcome: 'not-sent' });

/** 准入前缓冲的字节数（UTF8 JSON），失败时按上限计算，不抛给事件线程。 */
function envelopeBytes(envelope: Envelope): number {
  try { return new TextEncoder().encode(JSON.stringify(envelope)).length; } catch { return PRE_ADMISSION_BYTES; }
}

/**
 * 私有 streamError 信封 → 可收敛的错误：固定码、有界通用消息、保守 unconfirmed。
 * 不读也不传 cause/凭据；消息只用于桌面提示。
 */
function streamErrorOf(data: unknown): MobileHostError {
  const shape = data && typeof data === 'object' ? data as { code?: unknown; message?: unknown; outcome?: unknown } : {};
  return new MobileHostError({
    code: typeof shape.code === 'string' && shape.code ? shape.code : STREAM_CLOSED,
    message: typeof shape.message === 'string' ? shape.message.slice(0, 200) : '',
    outcome: typeof shape.outcome === 'string' && shape.outcome ? shape.outcome : 'unconfirmed',
  });
}

// 流控失败通知（观察/语音错误 DTO 之外的可视化入口，供 mobile 工具栏显示）；只通知，不重连不重发。
const streamFailures = new Set<StreamFailure>();

export function onMobileStreamFailure(listener: StreamFailure): () => void {
  streamFailures.add(listener);
  return () => { streamFailures.delete(listener); };
}

let active: MobileBotHost | undefined;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReadOnlyTaskAction(params: Record<string, unknown> | undefined): boolean {
  const action = params?.action;
  return action === undefined || action === 'list' || action === 'get';
}

function isReadOnlyControlCall(method: unknown, callParams: unknown): boolean {
  if (typeof method !== 'string' || !method) return false;
  if (P1_READ_CALL_METHODS.has(method) || P2_READ_CALL_METHODS.has(method)) return true;
  if (method === 'manageTasks') {
    return isReadOnlyTaskAction(isPlainRecord(callParams) ? callParams : undefined);
  }
  return false;
}

function isReadOnlyClientRequestOp(op: unknown, opParams: unknown): boolean {
  if (typeof op !== 'string' || !op) return false;
  if (
    P1_CLIENT_REQUEST_OPS.has(op) ||
    P2_CLIENT_REQUEST_OPS.has(op) ||
    P3_CLIENT_REQUEST_OPS.has(op)
  ) {
    return true;
  }
  const inner = isPlainRecord(opParams) ? opParams : undefined;
  if (op === 'global_tasks') return isReadOnlyTaskAction(inner);
  if (op === 'call') return isReadOnlyControlCall(inner?.method, inner?.params);
  return false;
}

/**
 * 按 Mars STN 优先级通道分类 mobile_host_request：
 * - 'bypass'：本地轻量/清理与模态系统选择器，直通 invoke 不占调度槽；
 * - 0 (P0)：交互动作与一切状态变更/写操作（独享 P0_RESERVED 预留槽）；
 * - 1 (P1)：核心握手、主读与连接/会话级实时观察；
 * - 2 (P2)：群组目录观察、Bot 目录与任务同步及远程只读调用；
 * - 3 (P3)：后台维护、偏好/更新/中心文件/头像预设读取。
 */
export function classifyIpcPriority(
  method: string,
  params: Record<string, unknown> = {},
): IpcPriorityLane | 'bypass' {
  if (BYPASS_SCHEDULER_METHODS.has(method)) return 'bypass';
  if (P0_DIRECT_METHODS.has(method)) return 0;
  if (P1_DIRECT_METHODS.has(method)) return 1;
  if (P3_DIRECT_METHODS.has(method)) return 3;

  if (method === 'phoneAppSettings') return Object.keys(params).length === 0 ? 3 : 0;
  if (method === 'clipboardSync') {
    const action = params.action;
    return action === undefined || action === 'status' ? 3 : 0;
  }

  if (method === 'observe' || method === 'clientObserve') {
    const target = isPlainRecord(params.target) ? params.target : undefined;
    return target?.kind === 'scopes' ? 2 : 1;
  }

  if (method === 'call') {
    const innerMethod = typeof params.method === 'string' ? params.method : '';
    const innerParams = isPlainRecord(params.params) ? params.params : undefined;
    if (P1_READ_CALL_METHODS.has(innerMethod)) return 1;
    if (P2_READ_CALL_METHODS.has(innerMethod)) return 2;
    if (innerMethod === 'manageTasks' && isReadOnlyTaskAction(innerParams)) return 2;
    return 0;
  }

  if (method === 'clientRequest') {
    const op = typeof params.op === 'string' ? params.op : '';
    const opParams = isPlainRecord(params.params) ? params.params : undefined;
    if (P1_CLIENT_REQUEST_OPS.has(op)) return 1;
    if (P3_CLIENT_REQUEST_OPS.has(op)) return 3;
    if (P2_CLIENT_REQUEST_OPS.has(op)) return 2;
    if (op === 'global_tasks') return isReadOnlyTaskAction(opParams) ? 2 : 0;
    if (op === 'call') return isReadOnlyControlCall(opParams?.method, opParams?.params) ? 2 : 0;
    return 0;
  }

  return 0;
}

function isRetryableReadOrObserve(method: string, params: Record<string, unknown>): boolean {
  if (method === 'observe' || method === 'clientObserve') return true;
  if (IDEMPOTENT_DIRECT_READ_METHODS.has(method)) return true;
  if (method === 'phoneAppSettings') return Object.keys(params).length === 0;
  if (method === 'clipboardSync') {
    return params.action === undefined || params.action === 'status';
  }
  if (method === 'call') {
    return isReadOnlyControlCall(params.method, params.params);
  }
  if (method === 'clientRequest') {
    return isReadOnlyClientRequestOp(params.op, params.params);
  }
  return false;
}

function stableJson(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(obj[key])}`).join(',')}}`;
}

function getSingleflightKey(method: string, params: Record<string, unknown>): string | null {
  if (SINGLEFLIGHT_DIRECT_METHODS.has(method)) {
    return `${method}:${stableJson(params)}`;
  }
  if (method === 'clientRequest') {
    const op = typeof params.op === 'string' ? params.op : '';
    const inner = isPlainRecord(params.params) ? params.params : {};
    if (op === 'status' || op === 'ui_get') {
      return `clientRequest:${stableJson({ op, params: inner })}`;
    }
    if (op === 'center_status' && inner.probe !== true) {
      return `clientRequest:${stableJson({ op, params: inner })}`;
    }
  }
  return null;
}

let ipcInFlight = 0;
const ipcWaitQueues: readonly [
  Array<() => void>,
  Array<() => void>,
  Array<() => void>,
  Array<() => void>,
] = [[], [], [], []];
const singleflightReads = new Map<string, Promise<unknown>>();

function canAcquireLaneImmediately(lane: IpcPriorityLane): boolean {
  if (lane === 0) {
    return ipcInFlight < MAX_CONCURRENT_IPC && ipcWaitQueues[0].length === 0;
  }
  const nonP0Limit = MAX_CONCURRENT_IPC - P0_RESERVED;
  if (ipcInFlight >= nonP0Limit) return false;
  for (let higher = 0; higher <= lane; higher += 1) {
    if (ipcWaitQueues[higher].length > 0) return false;
  }
  return true;
}

function acquireIpcSlot(lane: IpcPriorityLane): Promise<void> {
  if (canAcquireLaneImmediately(lane)) {
    ipcInFlight += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    ipcWaitQueues[lane].push(resolve);
  });
}

function releaseIpcSlot(): void {
  if (ipcInFlight > 0) ipcInFlight -= 1;
  pumpIpcScheduler();
}

function pumpIpcScheduler(): void {
  const nonP0Limit = MAX_CONCURRENT_IPC - P0_RESERVED;
  while (ipcWaitQueues[0].length > 0 && ipcInFlight < MAX_CONCURRENT_IPC) {
    const nextP0 = ipcWaitQueues[0].shift()!;
    ipcInFlight += 1;
    nextP0();
  }
  while (ipcInFlight < nonP0Limit) {
    const queue =
      ipcWaitQueues[1].length > 0
        ? ipcWaitQueues[1]
        : ipcWaitQueues[2].length > 0
          ? ipcWaitQueues[2]
          : ipcWaitQueues[3].length > 0
            ? ipcWaitQueues[3]
            : null;
    if (!queue) break;
    const next = queue.shift()!;
    ipcInFlight += 1;
    next();
  }
}

function sleepJitterMs(attempt: number): Promise<void> {
  const delayMs =
    attempt === 0
      ? 40 + Math.random() * 160
      : 100 + Math.random() * 300;
  return new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

async function invokeOnce<T>(
  method: string,
  params: Record<string, unknown>,
  isBridgeRequest: boolean,
): Promise<{ ok: true; value: T } | { ok: false; error: MobileHostError; epoch: number | undefined }> {
  const epoch = isBridgeRequest ? active?.currentEpoch : undefined;
  try {
    const value = (await invoke('mobile_host_request', { method, params })) as T;
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: toError(error), epoch };
  }
}

async function dispatchHostRequest<T>(
  method: string,
  params: Record<string, unknown>,
  isBridgeRequest: boolean,
  canContinueRetry?: () => MobileHostError | null,
): Promise<T> {
  const priority = classifyIpcPriority(method, params);
  if (priority === 'bypass') {
    const direct = await invokeOnce<T>(method, params, isBridgeRequest);
    if (direct.ok) return direct.value;
    if (isBridgeRequest && direct.error.code === STREAM_CLOSED) {
      active?.failStream(direct.error, direct.epoch);
    }
    throw direct.error;
  }

  const sfKey = getSingleflightKey(method, params);
  if (sfKey !== null) {
    const existing = singleflightReads.get(sfKey);
    if (existing) return existing as Promise<T>;
  }

  const retrySafe = isRetryableReadOrObserve(method, params);

  const execute = async (): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0 && canContinueRetry) {
        const abortError = canContinueRetry();
        if (abortError) throw abortError;
      }
      await acquireIpcSlot(priority);
      if (attempt > 0 && canContinueRetry) {
        const abortError = canContinueRetry();
        if (abortError) {
          releaseIpcSlot();
          throw abortError;
        }
      }
      let outcome: { ok: true; value: T } | { ok: false; error: MobileHostError; epoch: number | undefined };
      try {
        outcome = await invokeOnce<T>(method, params, isBridgeRequest);
      } finally {
        releaseIpcSlot();
      }
      if (outcome.ok) return outcome.value;

      const failure = outcome.error;
      const shouldRetry =
        retrySafe &&
        attempt < MAX_BUSY_RETRIES &&
        (failure.code === 'RPC_BUSY' || failure.code === 'BUSY') &&
        failure.outcome === 'not-sent';

      if (!shouldRetry) {
        if (isBridgeRequest && failure.code === STREAM_CLOSED) {
          active?.failStream(failure, outcome.epoch);
        }
        throw failure;
      }

      await sleepJitterMs(attempt);
    }
  };

  const promise = execute();
  if (sfKey !== null) {
    singleflightReads.set(sfKey, promise);
    const clear = () => {
      if (singleflightReads.get(sfKey) === promise) {
        singleflightReads.delete(sfKey);
      }
    };
    void promise.then(clear, clear);
  }
  return promise;
}

function dispatchCenterChangeDomEvent(data: unknown): void {
  const name = data && typeof data === 'object' ? (data as { name?: unknown }).name : undefined;
  if (typeof name !== 'string') return;
  const domEventName = Object.prototype.hasOwnProperty.call(CENTER_CHANGE_DOM_EVENTS, name)
    ? CENTER_CHANGE_DOM_EVENTS[name]
    : undefined;
  if (!domEventName) return;
  if (
    typeof window !== 'undefined' &&
    typeof window.dispatchEvent === 'function' &&
    typeof CustomEvent === 'function'
  ) {
    try {
      window.dispatchEvent(new CustomEvent(domEventName));
    } catch {
      /* DOM 监听器异常不外溢成原生传输故障 */
    }
  }
}

/**
 * UI-local 原生动作（Bot 屏幕覆盖层 screen* 等）：不经 Host 桥，也不参与事件流失败锁定；
 * 接入优先级通道与幂等读单飞去重，绝不重放写操作。
 */
export async function mobileLocalRequest<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return dispatchHostRequest<T>(method, params, false);
}

/** 单条请求：params 与 BotHostPlugin 的调用参数同形；接入优先级通道与安全读退避，绝不重放 mutation。 */
async function request<T>(
  method: string,
  params: Record<string, unknown> = {},
  canContinueRetry?: () => MobileHostError | null,
): Promise<T> {
  return dispatchHostRequest<T>(method, params, true, canContinueRetry);
}

class MobileBotHost implements BotHostPlugin {
  // 监听器注册在流失败后保留，直到各自的 remove 句柄运行；显式重连只为其修复传输。
  private readonly listeners: Record<HostEvent, Set<(event: any) => void>> = {
    hostFrame: new Set(),
    voiceEvent: new Set(),
    clientFrame: new Set(),
    'center-files-changed': new Set(),
    'center-files-upload-progress': new Set(),
    'center-change': new Set(),
  };
  // 本 UI 预占/打开的观察 id：流失败时据此分发既有 hostFrame error DTO。
  private readonly observations = new Set<string>();
  private capture?: Capture;
  private stream?: Stream;
  private starting?: Promise<void>;
  // 原生槽位是否仍持有本 UI 的订阅：避免重复 unlisten 与重复代际前进。
  private attached = false;
  // 单调传输代际：每次开流/关流都前进，旧完成/旧 ACK/旧请求失败一律被 fence。
  private generation = 0;
  private failed = false;
  // last-remove/unlisten 与新的 listen 串行，避免旧完成事件踩掉新通道。
  private queue: Promise<unknown> = Promise.resolve();

  get currentEpoch(): number { return this.generation; }

  snapshot(): Promise<HostSnapshot> { return request('snapshot'); }
  status(): Promise<HostStatus> { return request('status'); }
  centerSettings(): Promise<CenterSettings> { return request('centerSettings'); }
  saveCenterSettings(options: {input: {url: string; deviceToken: string; ca: string}}): Promise<CenterSettings> {
    return request('saveCenterSettings', options);
  }
  /** UI-local：经 Service 入口请求启动，返回仅为“已请求”。 */
  start(): Promise<{ requested: boolean }> { return request('start'); }
  /** UI-local：用户显式退出客户端。 */
  stop(): Promise<{ requested: boolean }> { return request('stop'); }
  settingsGet(): Promise<HostSettingsPayload> { return request('settingsGet'); }
  settingsSet(options: { input: { expectedRevision: number; settings: HostSettings } }): Promise<HostSettingsPayload> {
    return request('settingsSet', options);
  }
  saveCredentials(options: { aliases: Record<string, unknown> }): Promise<Record<string, never>> {
    return request('saveCredentials', options);
  }
  call(options: { method: string; params: Record<string, unknown> }): Promise<HostCallResult> {
    return request('call', options);
  }
  async observe(options: {
    observationId: string;
    target: { kind: 'primary'; botId: string } | { kind: 'work'; botId: string; scopeId: string } | ScopesLiveTarget;
  }): Promise<{ observationId: string }> {
    // 显式观察要求就绪流；id 在异步请求前预占，失败/终态帧移除。
    // 失败闩锁不裸拒绝：先经单飞行重连重建传输，仍不就绪才按未就绪拒绝。
    if (!this.live && this.failed) await mobileReconnect().catch(() => {});
    if (!this.live) throw streamClosed();
    this.observations.add(options.observationId);
    try {
      return await request<{ observationId: string }>('observe', options, () => {
        if (!this.live) return streamClosed();
        if (!this.observations.has(options.observationId)) {
          return new MobileHostError({ code: 'CANCELLED', message: '观察已取消', outcome: 'not-sent' });
        }
        return null;
      });
    } catch (error) {
      this.observations.delete(options.observationId);
      throw error;
    }
  }
  async cancelObservation(options: { observationId: string }): Promise<Record<string, never>> {
    const result = await request<Record<string, never>>('cancelObservation', options);
    this.observations.delete(options.observationId);
    return result;
  }
  voiceSettings(): Promise<HostVoiceSettings> { return request('voiceSettings'); }
  saveVoiceSettings(options: { settings: HostVoiceSaveInput }): Promise<Record<string, never>> {
    return request('saveVoiceSettings', options);
  }
  async startVoice(options: { botId: string; requestId: string }): Promise<Record<string, never>> {
    // 显式录音要求就绪流；原始 botId/requestId 在请求前冻结，供流失败对账。
    if (!this.live) throw streamClosed();
    const capture: Capture = { botId: options.botId, requestId: options.requestId };
    this.capture = capture;
    try {
      return await request<Record<string, never>>('startVoice', options);
    } catch (error) {
      const failure = toError(error);
      // 只有平台明确未派发才撤销本条记录；未知结果保留原 id，不冒充 not-sent。
      if (this.capture === capture && failure.outcome === 'not-sent') this.capture = undefined;
      throw failure;
    }
  }
  finishVoice(): Promise<Record<string, never>> { return request('finishVoice'); }
  /** UI-local：系统选图/拍照，原生端限为单会话、限尺寸/字节后返回 base64。 */
  pickImages(options: {source: 'photos'|'camera'}): Promise<BotHostPickImagesResult> {
    return request('pickImages', options);
  }
  async cancelVoice(): Promise<Record<string, never>> {
    // 记录本条的归属：完成回调只清自己那一次，绝不擦掉期间新建的 capture。
    const owner = this.capture;
    const result = await request<Record<string, never>>('cancelVoice');
    if (this.capture === owner) this.capture = undefined;
    return result;
  }
  addListener(event: 'hostFrame', listener: (event: HostFrameEvent) => void): Promise<PluginListenerHandle>;
  addListener(event: 'voiceEvent', listener: (event: HostVoiceEvent) => void): Promise<PluginListenerHandle>;
  /** 远端观察帧：与 hostFrame/voiceEvent 共用同一个原生事件流（内部，不扩公共插件接口）。 */
  addListener(event: 'clientFrame', listener: (event: DesktopObservationEvent) => void): Promise<PluginListenerHandle>;
  /** 中心文件失效通知：由原生经同一事件流转发，无 payload。 */
  addListener(event: 'center-files-changed', listener: (event: Record<string, never>) => void): Promise<PluginListenerHandle>;
  /** 中心文件原生上传进度：由原生经同一事件流转发。 */
  addListener(event: 'center-files-upload-progress', listener: (event: CenterFileUploadProgress) => void): Promise<PluginListenerHandle>;
  /** 中心任务/Bot目录/能力变化推送：由原生经同一事件流转发。 */
  addListener(event: 'center-change', listener: (event: { name?: string }) => void): Promise<PluginListenerHandle>;
  addListener(event: HostEvent, listener: (event: any) => void): Promise<PluginListenerHandle> {
    const set = this.listeners[event];
    set.add(listener);
    // 失败闩锁期间登记先占位，再经单飞行重连修复传输；恢复失败回滚登记并按原样拒绝。
    const ready = this.failed
      ? mobileReconnect().then(() => this.subscribe())
      : this.subscribe();
    return ready.then(() => ({
      remove: async () => {
        set.delete(listener);
        // 只有没有其它本地注册时才取消本 UI 的订阅；取消在队列内复查注册数。
        await this.unlistenIfUnused();
      },
    }), error => {
      set.delete(listener);
      throw error;
    });
  }

  private hasAnyListeners(): boolean {
    return (
      this.listeners.hostFrame.size > 0 ||
      this.listeners.voiceEvent.size > 0 ||
      this.listeners.clientFrame.size > 0 ||
      this.listeners['center-files-changed'].size > 0 ||
      this.listeners['center-files-upload-progress'].size > 0 ||
      this.listeners['center-change'].size > 0
    );
  }

  /** 显式重连后清 latch 并只为保留的注册重建事件传输；不重发观察/提交、不重放 mutation。 */
  async resetStream(): Promise<void> {
    this.failed = false;
    // 先作废旧代身份：旧 listen 的晚完成、旧 ACK、旧请求失败都不能接管或锁死新流。
    const stale = this.stream;
    if (stale) stale.dead = true;
    this.stream = undefined;
    this.starting = undefined;
    this.generation += 1;
    this.observations.clear();
    this.capture = undefined;
    if (!this.hasAnyListeners()) return;
    // 在同一个串行转换里直接开新流：不 await 旧的 starting，也不把自己排回队列后面。
    await this.serialize(() => this.openStream());
  }

  /**
   * 流失败收敛（ack/listen/request 三处共用，只生效一次）。
   * epoch 是派发时的代际：与当前代不一致的失败不得锁死已经重建的新流。
   */
  failStream(error: MobileHostError, epoch?: number): void {
    if (epoch !== undefined && epoch !== this.generation) return;
    if (this.failed) return;
    this.failed = true;
    const stream = this.stream;
    if (stream) stream.dead = true;
    this.stream = undefined;
    const detail = { code: error.code, outcome: error.outcome, message: error.message };
    // 既有 hostFrame error DTO：让已注册观察收束并可见（不新增事件名）。
    const observations = [...this.observations];
    this.observations.clear();
    for (const observationId of observations) {
      for (const listener of this.listeners.hostFrame) {
        try { listener({ observationId, error: detail }); } catch { /* 监听器自身错误不外溢 */ }
      }
    }
    // 已开始的语音保留原始 id 与 unconfirmed，绝不编造转写文本。
    const capture = this.capture;
    this.capture = undefined;
    if (capture) {
      const voice: HostVoiceEvent = {
        type: 'error', botId: capture.botId, requestId: capture.requestId,
        code: error.code, outcome: 'unconfirmed', message: error.message,
      };
      for (const listener of this.listeners.voiceEvent) {
        try { listener(voice); } catch { /* 监听器自身错误不外溢 */ }
      }
    }
    for (const listener of streamFailures) {
      try { listener(error); } catch { /* 通知方自身错误不外溢 */ }
    }
  }

  private get live(): boolean { return !this.failed && this.stream?.admitted === true; }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private subscribe(): Promise<void> {
    if (this.starting) return this.starting;
    if (this.live) return Promise.resolve();
    const started = this.serialize(() => this.openStream());
    this.starting = started;
    const clear = () => { if (this.starting === started) this.starting = undefined; };
    void started.then(clear, clear);
    return started;
  }

  private async openStream(): Promise<void> {
    if (this.failed) throw streamClosed();
    if (this.live) return;
    const epoch = ++this.generation;
    const channel = new Channel<Envelope>(envelope => this.receive(epoch, envelope));
    const stream: Stream = { epoch, channel, streamId: '', admitted: false, dead: false, buffer: [], bufferBytes: 0 };
    const previous = this.stream;
    if (previous) previous.dead = true;
    this.stream = stream;
    // 即使 listen 回应丢失，原生槽位也可能已建立，因此先标记为需清理。
    this.attached = true;
    let result: ListenResult;
    try {
      result = await invoke('mobile_host_listen', { onEvent: channel }) as ListenResult;
    } catch (error) {
      const failure = toError(error);
      if (this.stream === stream) this.stream = undefined;
      // 只有本代仍是当前流时失败才锁死；被更新的开流取代时静默丢弃本次完成。
      this.failStream(failure, epoch);
      throw failure;
    }
    // 已被更新的 listen/unlisten 取代：本次完成只丢弃，不接管身份。
    if (this.stream !== stream || stream.dead) return;
    // 传输契约要求 listening:true 与非空 streamId；缺失按协议失败处理，不降级为弱前缀校验。
    if (result?.listening !== true || typeof result.streamId !== 'string' || result.streamId.length === 0) {
      const failure = new MobileHostError({ code: 'INTERNAL', message: 'listen 回应缺少 listening/streamId', outcome: 'unconfirmed' });
      if (this.stream === stream) this.stream = undefined;
      this.failStream(failure, epoch);
      throw failure;
    }
    stream.streamId = result.streamId;
    stream.admitted = true;
    // 准入前的帧已按帧数与字节上限缓冲，仅在身份确定后投递。
    const buffered = stream.buffer.splice(0);
    stream.bufferBytes = 0;
    for (const envelope of buffered) this.admit(stream, envelope);
  }

  /** 最后一个本地注册移除后的清理：执行时复查注册数，期间新增的注册不会被删掉。 */
  private unlistenIfUnused(): Promise<void> {
    return this.serialize(async () => {
      if (this.hasAnyListeners()) return;
      await this.closeLocked();
    });
  }

  /** 可见故障时的强制清理（例如准入前缓冲溢出）：关闭本 UI 的原生流，不清 latch。 */
  private closeOwnStream(): Promise<void> {
    return this.serialize(() => this.closeLocked());
  }

  /** 串行队列内执行：作废旧身份、关闭原生流、清本 UI 簿记；unlisten 幂等并始终 resolve。 */
  private async closeLocked(): Promise<void> {
    const stream = this.stream;
    if (!stream && !this.attached) return;
    if (stream) stream.dead = true;
    this.stream = undefined;
    this.starting = undefined;
    this.attached = false;
    this.generation += 1;
    this.observations.clear();
    this.capture = undefined;
    await invoke('mobile_host_unlisten').catch(() => undefined);
  }

  private receive(epoch: number, envelope: Envelope): void {
    const stream = this.stream;
    if (!stream || stream.epoch !== epoch || stream.dead) { void this.ack(envelope?.deliveryId, undefined); return; }
    if (!stream.admitted) {
      const bytes = envelopeBytes(envelope);
      if (stream.buffer.length >= PRE_ADMISSION_FRAMES || stream.bufferBytes + bytes > PRE_ADMISSION_BYTES) {
        // 准入前溢出：可见失败并清理本 UI 的原生流，绝不静默丢弃活帧。
        this.failStream(new MobileHostError({
          code: STREAM_CLOSED, message: '准入前事件缓冲溢出', outcome: 'unconfirmed',
        }), stream.epoch);
        void this.closeOwnStream();
        return;
      }
      stream.buffer.push(envelope);
      stream.bufferBytes += bytes;
      return;
    }
    this.admit(stream, envelope);
  }

  private admit(stream: Stream, envelope: Envelope): void {
    const deliveryId = envelope?.deliveryId;
    if (this.stream !== stream || stream.dead) { void this.ack(deliveryId, undefined); return; }
    // 身份前缀（streamId:sequence）必须匹配本条流；旧代/无关帧只做无害回执后丢弃。
    if (typeof deliveryId !== 'string' || !deliveryId.startsWith(`${stream.streamId}:`)) {
      if (typeof deliveryId === 'string') void this.ack(deliveryId, undefined);
      return;
    }
    try {
      // 私有终结信封：只在当前 epoch/streamId 准入后收敛一次；不新增 JavaScript listener 名。
      if (envelope.event === 'streamError') {
        this.failStream(streamErrorOf(envelope.data), stream.epoch);
        return;
      }
      // 接下来只能是已注册的事件名：按 event 精确分发，未知事件名不落入 clientFrame。
      if (envelope.event === 'center-change') {
        dispatchCenterChangeDomEvent(envelope.data);
      }
      const set = Object.prototype.hasOwnProperty.call(this.listeners, envelope.event)
        ? this.listeners[envelope.event as HostEvent]
        : undefined;
      if (set) {
        for (const listener of set) {
          try { listener(envelope.data); } catch { /* 监听器自身错误不外溢成传输故障 */ }
        }
      }
      this.forget(envelope);
    } finally {
      // 监听器返回后立即回执（终结帧也只回执一次）；不等待监听器的异步承诺。
      void this.ack(deliveryId, stream);
    }
  }

  /** 终态帧移除观察/语音簿记，避免把已结束的 id 当作仍在途。 */
  private forget(envelope: Envelope): void {
    // 远端观察与中心文件通知不参与本机观察/语音簿记。
    if (envelope.event !== 'hostFrame' && envelope.event !== 'voiceEvent') return;
    if (envelope.event === 'hostFrame') {
      const frame = envelope.data as HostFrameEvent | undefined;
      if (typeof frame?.observationId === 'string' && (frame.error || frame.frame?.type === 'end')) {
        this.observations.delete(frame.observationId);
      }
      return;
    }
    const voice = envelope.data as HostVoiceEvent | undefined;
    if ((voice?.type === 'submitted' || voice?.type === 'error') && this.capture
      && this.capture.botId === voice.botId && this.capture.requestId === voice.requestId) {
      this.capture = undefined;
    }
  }

  private async ack(deliveryId: string | undefined, stream: Stream | undefined): Promise<void> {
    if (typeof deliveryId !== 'string') return;
    try {
      // 过期/重复/无关 deliveryId 由原生返回 {acknowledged:false}，属无害；不重试。
      await invoke('mobile_host_ack', { deliveryId });
    } catch (error) {
      // 只有当前流代的在途帧回执被拒才收束；旧代 ACK 失败不得杀死新流。
      if (!stream || this.stream !== stream || stream.dead) return;
      this.failStream(toError(error), stream.epoch);
    }
  }
}

/** 由 native/index.ts 装配 Tauri Host 适配器。 */
export function createTauriBotHost(): BotHostPlugin {
  active = new MobileBotHost();
  return active;
}

/** uiSettings 只有界面语言与外观：同一偏好键/类型，不含 Pi 配置或凭据。 */
export type MobileUiSettings = { language: 'system'|'zh'|'en'; appearance: 'system'|'light'|'dark' };

export function mobileUiSettings(): Promise<MobileUiSettings> {
  return request<MobileUiSettings>('uiSettings');
}

/** hide：只把本 UI 任务移到后台，不停止 Host。 */
export function mobileHide(): Promise<unknown> {
  return request('hide');
}

export type MobileHapticKind = 'longPress' | 'confirm' | 'reject' | 'tick';

const HAPTIC_KINDS = new Set<string>(['longPress', 'confirm', 'reject', 'tick']);
const HAPTIC_THROTTLE_MS = 80;
const hapticLastFired: Partial<Record<MobileHapticKind, number>> = {};

/**
 * 触发 Android 系统触感反馈（UI-local，经 mobile_host_request('haptic')，不占普通桥槽）。
 * 非 Tauri 环境或非 coarse 指针时直接返回；同一 kind 80ms 内节流；内部 fire-and-forget，永不抛错。
 */
export function mobileHaptic(kind: MobileHapticKind): void {
  try {
    if (!HAPTIC_KINDS.has(kind)) return;
    if ((globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ === undefined) return;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    if (!window.matchMedia('(pointer: coarse)').matches) return;
    const now = Date.now();
    const last = hapticLastFired[kind];
    if (last !== undefined && now >= last && now - last < HAPTIC_THROTTLE_MS) return;
    hapticLastFired[kind] = now;
    void invoke('mobile_host_request', { method: 'haptic', params: { kind } }).catch(() => undefined);
  } catch {
    // 触感反馈仅作增强，任何环境或通道异常均静默吞掉。
  }
}

/**
 * C7 首启配对：中心 URL + owner 密码由原生换取设备绑定并保存 Host/client 凭据；
 * token 不进入 JS。UI-local 前台动作；connectionRequested 非就绪，仍需 center_status 轮询。
 */
export function pairCenter(input: {
  url: string; password: string; displayName?: string; ca?: string; force?: boolean;
}): Promise<PairCenterResult> {
  const params: Record<string, unknown> = { url: input.url, password: input.password };
  if (input.displayName) params.displayName = input.displayName;
  if (input.ca) params.ca = input.ca;
  if (input.force) params.force = true;
  return mobileLocalRequest<PairCenterResult>('pairCenter', params);
}

/**
 * C7 失败恢复：原生复用已存安全凭据重试 Host saveCenterSettings + client_connect；
 * 不需要 owner 密码、不注册新设备、不回 token。UI-local 前台动作；结果同样非就绪语义。
 */
export function repairCenterBinding(): Promise<PairCenterResult> {
  return mobileLocalRequest<PairCenterResult>('repairCenterBinding');
}

/**
 * 配对码配对：整串配对码交给原生解码——中心地址、一次性密钥与私有 CA 都不经 JS 状态，
 * 这里只传用户粘贴/扫到的原文。兑换后的持久化与连接同 pairCenter；token 不回 JS。
 * UI-local 前台动作；connectionRequested 非就绪，仍需 center_status 轮询。
 */
export function pairCenterWithCode(input: {
  code: string; displayName?: string; force?: boolean;
}): Promise<PairCenterResult> {
  const params: Record<string, unknown> = { code: input.code };
  if (input.displayName) params.displayName = input.displayName;
  if (input.force) params.force = true;
  return mobileLocalRequest<PairCenterResult>('pairCenterWithCode', params);
}

type ScanQrResult = { text?: string; cancelled?: boolean };

/**
 * 应用内扫码（ZXing，不依赖 Google 服务）：返回扫到的二维码原文，用户返回/取消时 cancelled=true。
 * 相机权限被拒以 CAMERA_DENIED 拒绝，界面应退回粘贴配对码。UI-local 前台动作。
 */
export function scanPairingCode(): Promise<ScanQrResult> {
  return mobileLocalRequest('scanPairingCode');
}

export function scanClipboardGroupCode(): Promise<ScanQrResult> {
  return mobileLocalRequest('scanPairingCode', { purpose: 'clipboardGroup' });
}

export interface PhoneAppSettings {
  state: 'ready' | 'stopped' | 'permission' | 'unsupported' | 'unavailable';
  paired: boolean;
  running: boolean;
  binding: string;
  enabled: string[];
  supported: string[];
}

export function phoneAppSettings(change?: { group: string; enabled: boolean; binding: string }) {
  return request<PhoneAppSettings>('phoneAppSettings', change);
}

/** C7 权限/后台真实状态查询；不启动服务或授权流程。 */
export function onboardingStatus(): Promise<OnboardingStatus> {
  return mobileLocalRequest<OnboardingStatus>('onboardingStatus');
}

/** C7 权限动作：仅前台显式发起系统请求/页面，返回的 requested 不代表已授权。 */
export function onboardingAction(action: OnboardingActionName): Promise<{ requested: boolean }> {
  return mobileLocalRequest<{ requested: boolean }>('onboardingAction', { action });
}

// 恢复单飞行：并发触发共享同一次原生桥重建与事件传输重开；结算后下一次调用重新发起。
let reconnectFlight: Promise<{ connected: boolean }> | undefined;

/** 显式重建 IPC 会话并修复已保留监听器的事件传输；不重发观察或 mutation。 */
export function mobileReconnect(): Promise<{ connected: boolean }> {
  if (!reconnectFlight) {
    const run = (async () => {
      const result = await request<{ connected: boolean }>('reconnect');
      await active?.resetStream();
      return result;
    })();
    reconnectFlight = run;
    const clear = () => { if (reconnectFlight === run) reconnectFlight = undefined; };
    void run.then(clear, clear);
  }
  return reconnectFlight;
}

/**
 * 远端 broker 普通操作（broker 的 16 个普通 op，不含 observe/unobserve）；
 * 原生把结果包在 {value} 里（可能是 null 或数组），这里只解包。
 */
export async function mobileClientRequest<T>(op: string, params: unknown): Promise<T> {
  const reply = await request<{ value: T }>('clientRequest', { op, params });
  return reply.value;
}

/** 远端观察用专有方法；事件从同一条流上的 clientFrame 到达。 */
export function mobileClientObserve(input: {
  observationId: string;
  targetDeviceId: string;
  target: LiveTarget | { kind: 'connection' };
}): Promise<{ observationId: string }> {
  return request('clientObserve', input);
}

export function mobileClientUnobserve(observationId: string): Promise<Record<string, never>> {
  return request('clientUnobserve', { observationId });
}

/** 远端观察帧订阅：复用本 UI 唯一事件流，不另 listen 抢占本机帧；handle.remove 只减本地订阅。 */
export function listenMobileClientFrames(
  listener: (event: DesktopObservationEvent) => void,
): Promise<PluginListenerHandle> {
  if (!active) return Promise.reject(streamClosed());
  return active.addListener('clientFrame', listener);
}

/** 中心变化通知订阅（tasks-changed / bot-directory-changed / capabilities）；复用本 UI 唯一事件流。 */
export function listenCenterChange(
  listener: (event: { name?: string }) => void,
): Promise<PluginListenerHandle> {
  if (!active) return Promise.reject(streamClosed());
  return active.addListener('center-change', listener);
}

// ---------- Center Files (Section 7 Android Native Plugin Commands & Events) ----------

export interface CenterFilesListParams {
  q?: string;
  kind?: CenterFileKind | 'all';
  cursor?: string | null;
  limit?: number;
}

export type MobileCenterFilePreviewRaw =
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'image'; mime: string; dataBase64: string }
  | { kind: 'none' };

export interface MobileCenterFilesPickAndUploadResult {
  files: CenterFileRecord[];
  skipped: string[];
  cancelled: boolean;
}

export interface MobileCenterFileDownloadResult {
  contentUri: string;
  displayName: string;
  sha256: string;
  sizeBytes: number;
}

export interface MobileFilesTransportOptions {
  /** 可选探针：当明确尚未绑定中心时直接返回可读错误，不发起无效原生请求。 */
  isCenterConfigured?: () => boolean;
}

const CENTER_FILES_NOT_CONFIGURED_CODES = new Set([
  'NOT_CONFIGURED',
  'NOT_PAIRED',
  'CENTER_NOT_CONFIGURED',
  'CREDENTIALS_NOT_FOUND',
  'UNPAIRED',
]);
const DOWNLOADED_MIME_CACHE_LIMIT = 64;
const CENTER_FILE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isTauriMobileRuntime(): boolean {
  return (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== undefined;
}

function centerFilesUnavailableError(message = '当前环境不支持移动端原生中心文件服务'): MobileHostError {
  return new MobileHostError({ code: 'UNAVAILABLE', message, outcome: 'not-sent' });
}

function centerNotConfiguredError(): MobileHostError {
  return new MobileHostError({
    code: 'NOT_CONFIGURED',
    message: '尚未绑定中心，请先在设置中完成中心配对。',
    outcome: 'not-sent',
  });
}

function normalizeCenterFilesError(error: unknown): MobileHostError {
  const err = toError(error);
  if (CENTER_FILES_NOT_CONFIGURED_CODES.has(err.code) && !err.message.replace(`${err.code}:`, '').trim()) {
    return new MobileHostError({
      code: err.code,
      message: '尚未绑定中心，请先在设置中完成中心配对。',
      outcome: err.outcome,
    });
  }
  return err;
}

async function callCenterFilesCommand<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  if (!isTauriMobileRuntime()) throw centerFilesUnavailableError();
  try {
    return await mobileLocalRequest<T>(method, params);
  } catch (error) {
    throw normalizeCenterFilesError(error);
  }
}

export function centerFilesList(params?: CenterFilesListParams): Promise<CenterFileListResponse> {
  const payload: Record<string, unknown> = {};
  if (params?.q) payload.q = params.q;
  if (params?.kind && params.kind !== 'all') payload.kind = params.kind;
  if (params?.cursor) payload.cursor = params.cursor;
  if (typeof params?.limit === 'number' && Number.isFinite(params.limit)) payload.limit = params.limit;
  return callCenterFilesCommand<CenterFileListResponse>('centerFilesList', payload);
}

export function centerFilesResolve(ids: readonly string[]): Promise<CenterFileResolveResponse> {
  return callCenterFilesCommand<CenterFileResolveResponse>('centerFilesResolve', { ids: [...ids] });
}

export function centerFilesPolicy(): Promise<CenterFilePolicy> {
  return callCenterFilesCommand<CenterFilePolicy>('centerFilesPolicy', {});
}

export function centerFilesPreview(fileId: string): Promise<MobileCenterFilePreviewRaw> {
  return callCenterFilesCommand<MobileCenterFilePreviewRaw>('centerFilesPreview', { fileId });
}

export function centerFilesPickAndUpload(): Promise<MobileCenterFilesPickAndUploadResult> {
  return callCenterFilesCommand<MobileCenterFilesPickAndUploadResult>('centerFilesPickAndUpload', {});
}

export function centerFilesDownload(params: {
  fileId: string;
  name: string;
  mime?: string;
}): Promise<MobileCenterFileDownloadResult> {
  const payload: Record<string, unknown> = { fileId: params.fileId, name: params.name };
  if (params.mime) payload.mime = params.mime;
  return callCenterFilesCommand<MobileCenterFileDownloadResult>('centerFilesDownload', payload);
}

export function centerFilesOpenDownloaded(params: {
  contentUri: string;
  mime?: string;
}): Promise<{ opened: boolean }> {
  const payload: Record<string, unknown> = { contentUri: params.contentUri };
  if (params.mime) payload.mime = params.mime;
  return callCenterFilesCommand<{ opened: boolean }>('centerFilesOpenDownloaded', payload);
}

export function centerFilesRename(params: {
  fileId: string;
  name: string;
}): Promise<{ libraryId: string; file: CenterFileRecord }> {
  return callCenterFilesCommand<{ libraryId: string; file: CenterFileRecord }>('centerFilesRename', {
    fileId: params.fileId,
    name: params.name,
  });
}

export function centerFilesDelete(fileId: string): Promise<{ libraryId: string; fileId: string; deleted: boolean }> {
  return callCenterFilesCommand<{ libraryId: string; fileId: string; deleted: boolean }>('centerFilesDelete', {
    fileId,
  });
}

export function centerFilesCancel(taskId: string): Promise<{ cancelled: boolean }> {
  return callCenterFilesCommand<{ cancelled: boolean }>('centerFilesCancel', { taskId });
}

export function centerFilesGetViewImportEnabled(): Promise<{ enabled: boolean }> {
  return callCenterFilesCommand<{ enabled: boolean }>('centerFilesGetViewImportEnabled', {});
}

export function centerFilesSetViewImportEnabled(enabled: boolean): Promise<{ enabled: boolean }> {
  return callCenterFilesCommand<{ enabled: boolean }>('centerFilesSetViewImportEnabled', { enabled });
}

/** 订阅原生转发的中心文件失效事件（`center-files-changed`）；复用本 UI 唯一事件流。 */
export function listenCenterFilesChanged(listener: () => void): Promise<PluginListenerHandle> {
  if (!isTauriMobileRuntime()) return Promise.reject(centerFilesUnavailableError());
  if (!active) return Promise.reject(streamClosed());
  return active.addListener('center-files-changed', () => listener());
}

/** 订阅原生上传进度事件（`center-files-upload-progress`）；复用本 UI 唯一事件流。 */
export function listenCenterFilesUploadProgress(
  listener: (progress: CenterFileUploadProgress) => void,
): Promise<PluginListenerHandle> {
  if (!isTauriMobileRuntime()) return Promise.reject(centerFilesUnavailableError());
  if (!active) return Promise.reject(streamClosed());
  return active.addListener('center-files-upload-progress', listener);
}

/** 构造 Android 端 `CenterFilesTransport`：文件原件完全经原生流式传输，不经 WebView/Binder。 */
export function createMobileFilesTransport(options?: MobileFilesTransportOptions): CenterFilesTransport {
  const downloadedMimeByUri = new Map<string, string>();

  const rememberDownloadedMime = (contentUri: string, mime: string | undefined) => {
    if (!contentUri || !mime) return;
    if (downloadedMimeByUri.has(contentUri)) {
      downloadedMimeByUri.delete(contentUri);
    } else if (downloadedMimeByUri.size >= DOWNLOADED_MIME_CACHE_LIMIT) {
      const oldest = downloadedMimeByUri.keys().next().value;
      if (oldest !== undefined) downloadedMimeByUri.delete(oldest);
    }
    downloadedMimeByUri.set(contentUri, mime);
  };

  const assertReady = () => {
    if (!isTauriMobileRuntime()) throw centerFilesUnavailableError();
    if (options?.isCenterConfigured && !options.isCenterConfigured()) {
      throw centerNotConfiguredError();
    }
  };

  return {
    async list(params) {
      assertReady();
      return centerFilesList(params);
    },

    async resolve(ids) {
      assertReady();
      const uniqueIds = uniqueCenterFileIds(
        ids.filter(id => typeof id === 'string' && CENTER_FILE_UUID_RE.test(id)),
      );
      // 单批原生回执原样透传，不裁掉扩展字段或归一化 items。
      if (uniqueIds.length > 0 && uniqueIds.length <= CENTER_FILE_RESOLVE_BATCH_LIMIT) {
        return centerFilesResolve(uniqueIds);
      }
      return resolveCenterFileBatches(uniqueIds, centerFilesResolve);
    },

    async getPolicy() {
      assertReady();
      return centerFilesPolicy();
    },

    async preview(fileId) {
      assertReady();
      const raw = await centerFilesPreview(fileId);
      if (raw.kind === 'text') {
        return { kind: 'text', text: raw.text, truncated: Boolean(raw.truncated) };
      }
      if (raw.kind === 'image' && typeof raw.dataBase64 === 'string' && raw.dataBase64.length > 0) {
        const safeMime = raw.mime === 'image/png' ? 'image/png' : 'image/jpeg';
        return { kind: 'image', dataUrl: `data:${safeMime};base64,${raw.dataBase64}` };
      }
      return { kind: 'none' };
    },

    async pickAndUpload(onProgress) {
      assertReady();
      let progressHandle: PluginListenerHandle | null = null;
      if (onProgress) {
        try {
          progressHandle = await listenCenterFilesUploadProgress(onProgress);
        } catch {
          // 事件流尚未打开时仍允许执行上传，完成后返回正式文件列表。
        }
      }
      try {
        const result = await centerFilesPickAndUpload();
        if (result.cancelled) return [];
        return Array.isArray(result.files) ? result.files : [];
      } finally {
        if (progressHandle) {
          void progressHandle.remove().catch(() => {});
        }
      }
    },

    async cancelUpload(taskId) {
      assertReady();
      await centerFilesCancel(taskId);
    },

    async download(file) {
      assertReady();
      const result = await centerFilesDownload({
        fileId: file.fileId,
        name: file.name,
        ...(file.mime ? { mime: file.mime } : {}),
      });
      rememberDownloadedMime(result.contentUri, file.mime);
      return { savedPath: result.contentUri, opened: false };
    },

    async openDownloaded(savedPath) {
      assertReady();
      const mime = downloadedMimeByUri.get(savedPath);
      await centerFilesOpenDownloaded({
        contentUri: savedPath,
        ...(mime ? { mime } : {}),
      });
    },

    async rename(fileId, name) {
      assertReady();
      const result = await centerFilesRename({ fileId, name });
      return result.file;
    },

    async remove(fileId) {
      assertReady();
      await centerFilesDelete(fileId);
    },

    subscribeInvalidation(cb) {
      if (!isTauriMobileRuntime()) return () => {};
      let disposed = false;
      let handle: PluginListenerHandle | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const trigger = () => {
        if (disposed || timer !== null) return;
        timer = setTimeout(() => {
          timer = null;
          if (!disposed) cb();
        }, 50);
      };
      const onWindowEvent = () => trigger();
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('center-files-changed', onWindowEvent);
      }
      void listenCenterFilesChanged(trigger).then(
        listenerHandle => {
          if (disposed) {
            void listenerHandle.remove().catch(() => {});
          } else {
            handle = listenerHandle;
          }
        },
        () => {
          // 流未就绪或非 Tauri 环境时静默跳过；DOM 广播与页面切回前台仍会触发拉取。
        },
      );
      return () => {
        disposed = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('center-files-changed', onWindowEvent);
        }
        if (handle) {
          const toRemove = handle;
          handle = null;
          void toRemove.remove().catch(() => {});
        }
      };
    },
  };
}
