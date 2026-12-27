import type { Models, ModelCost, ModelInputLimits, ModelThinkingLevel, ThinkingLevelMap } from '@earendil-works/pi-ai';
import type { EntryRecord } from '@earendil-works/pi-durable';
import type { TurnNotice } from './turn-notices.js';
export type { TurnNotice, TurnNoticeCode, TurnNoticeImpact } from './turn-notices.js';
import type {
  ActionRequest,
  ActionResult,
  BodyPart,
  BotAvatar,
  BotLastReply,
  BotLearningSettingsPatch,
  CenterConnectionStatus,
  CenterFilePublishedPresentation,
  DiscoveryResult,
  ExternalVaultCheckResult,
  ExternalVaultGrant,
  ExternalVaultListResult,
  ExternalVaultSource,
  ExternalVaultStatus,
  Model as CenterModel,
  ModelCatalogItem,
  Provider,
  ProviderCheckResult,
  ResolvedModelSummary,
} from '../center-contract/index.js';
export type {
  BodyPart,
  BotLastReply,
  CenterFilePublishedPresentation,
  ExternalVaultGrant,
  ExternalVaultItemMeta,
  ExternalVaultSource,
  ExternalVaultStatus,
  ModelCatalogItem as ModelCatalogEntry,
  ResolvedModelSummary,
} from '../center-contract/index.js';
import type {
  ShowerCreateOptions,
  ShowerFrame,
  ShowerFrameLimits,
  ShowerInput,
  ShowerSession,
  ShowerTarget,
} from './shower-protocol.js';

export type ComputerUseMode = 'shower' | 'native';

export interface SetBotComputerUseModeInput {
  botId: string;
  mode: ComputerUseMode;
}

export interface BotRecord {
  botId: string;
  deviceId: string;
  role: string;
  description: string;
  cwd: string;
  /** Absent on older Hosts and directory summaries. */
  computerUseMode?: ComputerUseMode;
  modelRef: string | null;
  primaryConversationId: string;
  createdAt: string;
  isPrimary: boolean;
  lastActivityAt: string | null;
  lastPreview: string | null;
  lastReply?: BotLastReply;
  archivedAt: string | null;
}

export interface CreateBotInput {
  requestId: string;
  role: string;
  description?: string;
  cwd?: string;
  modelRef?: string | null;
  makePrimary?: boolean;
}

export interface UpdateBotProfileInput {
  botId: string;
  name?: string;
  description?: string;
}

export interface HostProfile {
  deviceId: string;
  primaryBotId: string | null;
  updatedAt: string;
}

export interface DeleteBotResult {
  botId: string;
  deleted: true;
}

export interface BotActivityInput {
  lastActivityAt?: string;
  lastPreview?: string | null;
  lastReply?: BotLastReply;
}

export interface Host {
  readonly deviceId: string;
  readonly dataRoot: string;
  readonly defaultWorkspace: string;
  createBot(input: CreateBotInput): BotRecord;
  updateBotProfile(input: UpdateBotProfileInput): BotRecord;
  setBotComputerUseMode(input: SetBotComputerUseModeInput): BotRecord;
  getHostProfile(): HostProfile;
  setPrimaryBot(input: { botId: string }): BotRecord;
  archiveBot(input: { botId: string }): BotRecord;
  unarchiveBot(input: { botId: string }): BotRecord;
  deleteBot(input: { botId: string }): DeleteBotResult;
  recordBotActivity(botId: string, activity?: BotActivityInput): BotRecord | null;
  clearBotReply(botId: string): void;
  listExpiredArchivedBots(cutoffIso: string): BotRecord[];
  getBot(botId: string): BotRecord | null;
  /** Validates an absolute, existing directory path on this Host; returns the normalized path. */
  assertBotCwd(input: { cwd: string }): string;
  /**
   * Internal center-driven cwd switch; only the runtime apply boundary calls this.
   * Not a remote method — the center remains the only write path for cwd.
   */
  setBotCwd(botId: string, input: { cwd: string }): BotRecord;
  findByRequest(requestId: string): BotRecord | null;
  listBots(): BotRecord[];
  /** Internal row snapshot; null when not initialized (callers distinguish unknown Bots via getBot). */
  getBotExtensions(botId: string): BotExtensionState | null;
  /** Create SOUL.md once from the persisted role; existing content is never overwritten. */
  ensureBotSoul(botId: string): BotSoul;
  /** Reading also idempotently bootstraps a missing legacy document. */
  getBotSoul(botId: string): BotSoul;
  /** CAS on the file SHA-256; a stale revision rejects without overwriting. */
  setBotSoul(botId: string, input: BotSoulUpdate): BotSoul;
  close(): void;
}

export function openHost(options: { dataRoot: string; expectedDeviceId?: string }): Host;

export interface PrimarySubmission {
  botId: string;
  /** null when the turn is queued Host-side and no conversation/submission exists yet. */
  conversationId: string | null;
  requestId: string;
  /** null while the turn waits on Center admission; the queued receipt is acceptance, not model execution. */
  submissionId: number | null;
  answerEntryId?: number;
  historyLineage?: string;
  status: 'queued' | 'placed' | 'done' | 'unanswered';
  /** Present on a Host-queued receipt while the turn is being admitted; absent after native submission. */
  admission?: TurnAdmissionStatus | null;
  /** Metadata only (no base64) echoing the submitted image attachments; lets UI render attachment-only pending turns. */
  attachments?: ImageAttachment[];
  /** Normalized structured body parts when submitted with Center file references. */
  bodyParts?: BodyPart[];
  answerText: string | null;
  reason: string | null;
}

export type TurnDeliveryMode = 'followUp' | 'steer';

export interface SubmissionInput {
  requestId: string;
  /** With attachments or Center file refs in bodyParts this may be blank/mention-only; text-only submits require non-empty text. */
  text: string;
  /** Ordered previously-uploaded image attachment IDs (lowercase hex SHA-256), at most 16. */
  attachments?: string[];
  /** Queue delivery mode when Bot is busy; defaults to 'followUp'. 'steer' injects at the active turn's postTools boundary. */
  delivery?: TurnDeliveryMode;
  /** Optional structured body parts carrying inline Center file references; flattened text must match `text`. */
  bodyParts?: BodyPart[];
}

export interface TaskDispatchContext {
  taskId: string;
  stepId: string | null;
  executionRevision: number;
}

export interface TaskDispatchSubmissionInput extends SubmissionInput {
  dispatchContext?: TaskDispatchContext;
}

export interface QueuedTurnItem {
  requestId: string;
  delivery: TurnDeliveryMode;
  preview: string;
  attachmentCount: number;
}

export interface WithdrawnTurnItem {
  requestId: string;
  delivery: TurnDeliveryMode;
  text: string;
  attachments?: string[];
  bodyParts?: BodyPart[];
}

export interface AbortBotResult {
  botId: string;
  withdrawn?: WithdrawnTurnItem[];
}

export interface WithdrawQueuedInput {
  requestId?: string;
}

export interface WithdrawQueuedResult {
  botId: string;
  withdrawn: WithdrawnTurnItem[];
}

export interface SteerQueuedInput {
  requestId: string;
}

export interface SteerQueuedResult {
  botId: string;
  requestId: string;
  status: 'steered' | 'already_placed';
}

export interface EditMessageInput {
  entryId: number;
  requestId: string;
  text: string;
  attachments?: string[];
  bodyParts?: BodyPart[];
}

/** Uploaded image attachment record; `id` is the decoded bytes' lowercase hex SHA-256. */
export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: 'image/jpeg' | 'image/png';
  size: number;
  width: number;
  height: number;
}

export interface AttachmentUploadInput {
  name: string;
  mimeType: 'image/jpeg' | 'image/png';
  /** Canonical base64 of one image <= 16 MiB decoded, max edge 16384px. */
  data: string;
}

/** A content-addressed file transferred to a Bot in chunks. */
export interface BotFileChunkInput {
  id: string;
  name: string;
  size: number;
  offset: number;
  /** Canonical base64, at most 256 KiB decoded; no whole-file size cap. */
  data: string;
}
export interface BotFileReceipt {
  id: string;
  name: string;
  size: number;
  received: number;
  complete: boolean;
  /** Recipient-local path, present only after complete SHA-256 verification. */
  path?: string;
}

/** Attachment metadata plus the canonical base64 payload. */
export interface ImageAttachmentData extends ImageAttachment {
  data: string;
}

/** Model tool arguments, not a new Runtime/control endpoint. Cursor is runtime-local and opaque. */
export type SessionSearchInput = {
  conversationId?: string;
  limit?: number;
  cursor?: string | null;
} & ({
  action: 'search';
  /** Literal case-sensitive substring, 1..256 characters; no regex or FTS. */
  query: string;
} | {
  action: 'read';
  conversationId: string;
  entryId: number;
  before?: number;
  after?: number;
});

export interface SessionSearchItem {
  conversationId: string;
  scopeId: string | null;
  entryId: number;
  /** Model carrier role; scope messages may actually have a Bot author. */
  role: 'user' | 'assistant';
  source: 'model' | 'scope';
  authorKind?: 'user' | 'bot';
  messageIndex: number;
  blockIndex: number;
  /** UTF-16 offset in this original text block (scope source: message.text). */
  offset: number;
  text: string;
  matchOffset?: number;
  truncated: boolean;
}

export interface SessionSearchPage {
  action: 'search' | 'read';
  botId: string;
  items: SessionSearchItem[];
  nextCursor: string | null;
  /** Includes repeated entry reads when processing a large text block in chunks. */
  scannedEntryReads: number;
  scannedTextUnits: number;
  /** Exhausted the frozen snapshot, not a claim about messages arriving later. */
  complete: boolean;
}

export interface HistoryOptions {
  limit?: number;
  cursor?: Record<string, unknown> | null;
  /** Wire-safe pages and lossless JSON fragments for entries larger than one frame. */
  chunked?: boolean;
  /** Include settled Google approval cards for clients that support them. */
  googleApproval?: boolean;
}

export interface HistoryEntryChunk {
  entryId: number;
  /** UTF-16 offset within the serialized entry, not a byte offset. */
  offset: number;
  json: string;
  complete: boolean;
}

export interface HistoryPage {
  botId: string;
  conversationId: string;
  items: readonly EntryRecord[];
  nextCursor: Record<string, unknown> | null;
  entryChunk?: HistoryEntryChunk;
  /** Latest pi.reset entry id on primary history replies (0 = no known reset on a new Host; absent on old Hosts). */
  clearedThroughEntryId?: number;
  /** Opaque primary-conversation fork-lineage fingerprint; changes on edit fork even though conversationId stays fixed. */
  historyLineage?: string;
  /** Opaque tail continuation cursor emitted on the terminal page (nextCursor === null) of primary history. */
  tailCursor?: Record<string, unknown> | null;
}

/** /clear 结果：SDK 用 pi.reset 开新上下文，conversationId 不变。 */
export interface ClearHistoryResult {
  botId: string;
  conversationId: string;
  /** reset 条目 id；无会话时为 0。所有客户端据此隐藏更早的可见历史。 */
  clearedThroughEntryId: number;
}

/** /compact 结果：只等待一次手动压缩任务终态并确认摘要 write 已落地；无可压内容时 compacted 为 false。 */
export interface CompactResult {
  botId: string;
  conversationId: string;
  compacted: boolean;
}

/** Billion Context plugin status, returned only when the capability is enabled. */
interface CompressionBlock {
  blockId: string;
  runId: string;
  tier: 1 | 2 | 3;
  topic?: string;
  summary: string;
  directMessageIds: string[];
  effectiveMessageIds: string[];
  directBlockIds: string[];
  compressedTokens: number;
  createdAt: number;
  survivedCount: number;
  generation: 'young' | 'old';
  active: boolean;
  expanded?: boolean;
  restoredInline?: boolean;
  durationMs?: number;
  compressCallId?: string;
  startRef?: string;
  endRef?: string;
}

interface StatusReport {
  contextUsage: number;
  tokenCount: number;
  modelContextLimit: number;
  activeBlocks: number;
  totalBlocks: number;
  tokensCompressed: number;
  breakdown: Record<string, number>;
}

export interface ContextStatus {
  botId: string;
  conversationId: string;
  kernelVersion: string;
  status: StatusReport | null;
  blocks: readonly CompressionBlock[];
  messageRefs: {
    byRaw: Record<string, string>;
    byRef: Record<string, string>;
  };
  prepared: {
    key: string;
    taskId: string;
    cutoff: number;
    contextWindow: number;
    tokenCount: number;
  } | null;
}

/** Module 10: passive, isolated room/DM contexts; importing never starts inference. */
export interface WorkContextRecord {
  deviceId: string;
  botId: string;
  scopeId: string;
  kind: 'room' | 'dm';
  /** Public UUID, distinct from the Bot's primary conversation and SDK numeric ID. */
  conversationId: string;
  createdAt: string;
  lastImportedLocalId: number;
  importedCount: number;
}

export interface WorkSyncOptions {
  /** One page per explicit sync; default 50, maximum 200, positive safe integer. */
  limit?: number;
}

export interface WorkSyncResult {
  context: WorkContextRecord;
  imported: number;
  hasMore: boolean;
}

/** Exact wrapper bound to one public work-context UUID; never a raw/primary cursor. */
export interface WorkHistoryCursor {
  conversationId: string;
  position: Record<string, unknown>;
}

export interface WorkHistoryPage {
  botId: string;
  scopeId: string;
  conversationId: string | null;
  items: readonly EntryRecord[];
  nextCursor: WorkHistoryCursor | null;
}

export interface WorkContextStatus extends Omit<ContextStatus, 'conversationId'> {
  scopeId: string;
  conversationId: string | null;
}

/** Module 11: passive activity DTO for one local Bot/scope; no native task IDs. */
export interface WorkActivity {
  botId: string;
  scopeId: string;
  /** Public work-context UUID; null when authorized but not yet bound. */
  conversationId: string | null;
  isMember: boolean;
  /** Priority: unbound, stopped, error, inactive (nonmember), thinking, idle. */
  status: 'unbound' | 'idle' | 'thinking' | 'stopped' | 'inactive' | 'error';
  /** Owner stop persists across restart; only explicit resumeWork clears it. */
  stopped: boolean;
  lastImportedLocalId: number;
  /** Policy-consumed source watermark, including ignored echoes/notices/replies; not an ACK. */
  handledLocalId: number;
  pending: {
    requestId: string;
    submissionId: number | null;
    startedAt: string;
    /** Source watermark in the actual frozen model request, not the latest imported watermark. */
    preparedThroughLocalId: number | null;
  } | null;
  /** Model-decision outcome, not delivery confirmation or proof of no earlier side effects. */
  lastDecision: {
    requestId: string;
    outcome: 'silent' | 'published' | 'replan' | 'aborted' | 'failed';
    throughLocalId: number | null;
    completedAt: string;
  } | null;
  error: { code: string; message: string } | null;
  /**
   * Request-local failure diagnostic (work lane, contract C): the latest
   * request's bounded safe failure, kept visible after settle without gating
   * new requests — unlike `error`, which remains the legacy scope gate.
   */
  lastError: { code: string; message: string } | null;
}

/**
 * Module 13: Hindsight long-term memory (Pi Durable adapter). Fact storage,
 * extraction, recall and curation live on the configured Hindsight service;
 * the local adapter only tracks inputs, outbox, recall cache, provenance and
 * correction audit. Automatic extraction follows completed inference only;
 * explicit tool/control notes are durable tool history and never auto-source.
 */

/** Selected memory bank target; scope requires read authorization via work context. */
export type MemoryTarget =
  | { kind: 'primary' }
  | { kind: 'scope'; scopeId: string }
  | { kind: 'shared' };

/** Host config; apiKeyEnv names an environment variable, never an inline value. */
export interface HindsightOptions {
  baseUrl: string;
  apiKeyEnv?: string;
  /** Opt-in shared bank; accepts explicit notes only, never automatic transcripts. */
  sharedMemory?: boolean;
  /** Ordinary operation deadline in ms (default 30000, max 120000). */
  timeoutMs?: number;
  /** Reflect deadline in ms (default 120000, max 120000). */
  reflectTimeoutMs?: number;
}

export type MemoryJobState = 'pending' | 'accepted' | 'completed' | 'failed';

/** Job receipt; never exposes token or raw backend error bodies. */
export interface MemoryReceipt {
  operationId: string;
  documentId: string;
  botId: string;
  target: MemoryTarget;
  bankId: string;
  state: MemoryJobState;
  createdAt: string;
  updatedAt: string;
  lastErrorCode: string | null;
}

export interface MemoryRetainReceipt {
  botId: string;
  target: MemoryTarget;
  bankId: string;
  jobs: MemoryReceipt[];
}

export type MemoryCorrectionState = 'pending' | 'applied' | 'rejected' | 'unconfirmed';
export type MemoryCorrectionOutcome = 'not-sent' | 'responded' | 'unconfirmed';

export interface MemoryCorrectionReceipt {
  requestId: string;
  botId: string;
  target: MemoryTarget;
  bankId: string;
  memoryId: string;
  state: MemoryCorrectionState;
  outcome: MemoryCorrectionOutcome;
  createdAt: string;
  updatedAt: string;
  errorCode: string | null;
}

export type MemoryRecallOutcome = 'injected' | 'empty' | 'budget' | 'unavailable';

export interface MemoryLastRecall {
  at: string;
  outcome: MemoryRecallOutcome;
}

/** Paged job-list continuation; bound to the derived bank/filter, never selects a target. */
export interface MemoryCursor {
  bankId: string;
  state: MemoryJobState | null;
  afterOperationId: string;
}

export interface MemoryStatusInput {
  target?: MemoryTarget;
  state?: MemoryJobState;
  /** 1..200, default 20. */
  limit?: number;
  cursor?: MemoryCursor | null;
}

/**
 * Memory status. Counts always cover the whole context; only jobs obey the
 * state filter. jobs/nextCursor are null when disabled (unknown); a configured
 * empty store returns [] with nextCursor null.
 */
export interface MemoryStatus {
  botId: string;
  target: MemoryTarget;
  enabled: boolean;
  sharedMemory: boolean;
  bankId: string | null;
  pending: number | null;
  accepted: number | null;
  completed: number | null;
  failed: number | null;
  lastErrorCode: string | null;
  lastRecall: MemoryLastRecall | null;
  jobs: MemoryReceipt[] | null;
  nextCursor: MemoryCursor | null;
}

export interface MemoryQueryInput {
  target?: MemoryTarget;
  query: string;
  maxTokens?: number;
}

export interface MemoryRetainInput {
  requestId: string;
  target?: MemoryTarget;
  text: string;
}

export interface MemoryLookupInput {
  target?: MemoryTarget;
  memoryId: string;
}

export interface MemorySourceInput {
  target?: MemoryTarget;
  documentId: string;
}

export interface MemoryCorrectionInput {
  requestId: string;
  target?: MemoryTarget;
  memoryId: string;
  text?: string;
  state?: 'valid' | 'invalidated';
  reason?: string;
}

export interface MemoryRetryInput {
  target?: MemoryTarget;
  operationId: string;
}

/** Backend recall/reflect/get result; opaque unknown shape, no invented DTO. */
export interface MemoryBankResult {
  botId: string;
  target: MemoryTarget;
  bankId: string;
  result: Record<string, unknown>;
}

export type MemoryRecallResult = MemoryBankResult;
export type MemoryReflectResult = MemoryBankResult;
export type MemoryGetResult = MemoryBankResult;

/** Source fetch result; externally created documents may have no local provenance/receipt. */
export interface MemorySourceResult {
  botId: string;
  target: MemoryTarget;
  bankId: string;
  document: Record<string, unknown>;
  source: Record<string, unknown> | null;
  receipt: MemoryReceipt | null;
}

/** Raw runtime JSON configuration (module 14); strict fields, credentials only as env names. */
export interface ModelConfig {
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  /** Optional input modalities; omitted stays text-only, explicit arrays require text and may add image. */
  input?: ('text' | 'image')[];
  /** Pi 计费费率；四档必填于 SDK，缺省补 0，可选按输入量分档。 */
  cost?: ModelCost;
  /** Pi 按 api 读取的兼容开关；只校验对象边界，原样交给 SDK。 */
  compat?: Record<string, unknown>;
  /** pi 思考档位到 provider 原生档位的映射；null 表示该档不受支持。 */
  thinkingLevelMap?: ThinkingLevelMap;
  /** 图像/请求输入上限与缓存安全预处理；原样交给 SDK 与原生工具。 */
  inputLimits?: ModelInputLimits;
}

export interface ProviderConfig {
  id: string;
  name?: string;
  baseUrl: string;
  /** 该 provider 全部模型共用的 API；缺省 openai-completions，其他值显式拒绝。 */
  api?: 'openai-completions' | 'openai-responses' | 'pi-messages' | 'anthropic-messages' | 'google-generative-ai';
  apiKeyEnv?: string;
  models: ModelConfig[];
}

/** Host 思考档位选择值：在固定 Pi SDK ModelThinkingLevel 之外包含独立 persistent 档位。 */
export type ThinkingLevelSelection = ModelThinkingLevel | 'persistent';

export interface RuntimeConfig {
  providers: ProviderConfig[];
  defaultModel?: string | null;
  /** 默认思考档位；缺省/null 交给 SDK 默认值。 */
  thinkingLevel?: ThinkingLevelSelection | null;
  hindsight?: HindsightOptions;
  /** Canonical Host extension config; ambiguous with legacy hindsight, never both. */
  extensions?: RuntimeExtensionsConfig;
  bashPath?: string;
  toolPaths?: { rg?: string; fd?: string };
}

/**
 * Module 15: trusted local Android native-bridge callback. Installed only as
 * an in-process JS function on runtime/control/host-service options; never
 * persisted or accepted as a JSON settings field.
 */
export interface NativeBridgeActorPrimary {
  deviceId: string;
  botId: string;
  /** Host-public conversation UUID, distinct from SDK numeric IDs. */
  conversationId: string;
  scopeId: null;
  kind: 'primary';
}

export interface NativeBridgeActorScope {
  deviceId: string;
  botId: string;
  /** Host-public conversation UUID, distinct from SDK numeric IDs. */
  conversationId: string;
  scopeId: string;
  kind: 'room' | 'dm';
}

/** Actor discriminates primary (scopeId null) vs room/DM scope (scopeId string). */
export type NativeBridgeActor = NativeBridgeActorPrimary | NativeBridgeActorScope;

/**
 * Trusted native tools. schedule_task manages only the current Bot's primary
 * private-chat tasks and runs only while the user has explicitly started this
 * Host; it never trusts model-declared ownership fields.
 */
export type NativeBridgeTool = 'android_apps' | 'android_shower' | 'android_speak' | 'schedule_task';

export interface NativeBridgeRequest {
  tool: NativeBridgeTool;
  actor: NativeBridgeActor;
  /** Durable numeric task id of the active primary/work generation. */
  taskId: number;
  arguments: Record<string, unknown>;
}

/** Trusted JS bridge; resolves to a plain JSON object or array. */
export type NativeBridge = (
  request: NativeBridgeRequest,
  options?: { signal?: AbortSignal },
) => Promise<Record<string, unknown> | unknown[]>;

export interface OpenRuntimeOptions {
  dataRoot: string;
  models?: Models;
  defaultModel?: string | null;
  /** 默认思考档位，与 runtime 配置同义；缺省/null 交给 SDK 默认值。 */
  thinkingLevel?: ThinkingLevelSelection | null;
  /** Optional explicit bash (Git Bash on Windows) executable; when omitted, HostEnv probes fixed Git install directories (Windows) or /bin/bash and /usr/bin/bash (Linux), never PATH. */
  bashPath?: string;
  /** Optional explicit search binaries for grep (rg) and find (fd); existence is checked at use. */
  toolPaths?: { rg?: string; fd?: string };
  /** Optional Hindsight memory config; absent leaves memory disabled. */
  hindsight?: HindsightOptions;
  /** Effective managed-extension config forwarded from parseRuntimeConfig; absent means legacy/unconfigured. */
  extensions?: RuntimeExtensionsConfig;
  /** Optional trusted JS native bridge for Android tools; never persisted as a settings field. */
  nativeBridge?: NativeBridge;
  /** Optional callback invoked when the Bot inventory structurally changes (create/delete/purge). */
  onBotsChanged?: () => void | Promise<void>;
  /** Optional callback invoked on lightweight Bot metadata updates (primary, archive, profile, activity). */
  onBotsSync?: () => void | Promise<void>;
  /** Optional idle settle delay (ms) before background automatic learning starts; defaults to 15000. */
  learningIdleSettleMs?: number;
  /** Optional trusted in-process factory override for host-core/bot-browser/service.js. */
  createBotBrowserService?: (options: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Optional trusted in-process browser provider factory override (for headless testing). */
  createBrowserProvider?: (options: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  onBrowserEvent?: (event: Record<string, unknown>) => void;
}

export interface Runtime {
  prepareUpdate(options?: { stopActive?: boolean }): Promise<{ ready: boolean; activeCount: number; maintenance: boolean }>;
  cancelUpdate(): Promise<{ maintenance: boolean }>;
  getUpdateState(): { maintenance: boolean };
  getCurrentDevice(): Promise<{ deviceId: string; displayName: string; platform: string; arch: string }>;
  createBot(input: CreateBotInput): Promise<BotRecord>;
  setBotComputerUseMode(input: SetBotComputerUseModeInput): Promise<BotRecord>;
  setPrimaryBot(botId: string): Promise<BotRecord>;
  archiveBot(botId: string): Promise<BotRecord>;
  unarchiveBot(botId: string): Promise<BotRecord>;
  deleteBot(botId: string): Promise<DeleteBotResult>;
  submit(botId: string, input: SubmissionInput): Promise<PrimarySubmission>;
  submitTaskDispatch(botId: string, input: TaskDispatchSubmissionInput, stopEpoch?: number): Promise<PrimarySubmission | null>;
  cancelTaskDispatch(botId: string, requestId: string): Promise<{ botId: string; requestId: string }>;
  manageTasks(input: TaskActionInput): Promise<Record<string, unknown>>;
  wait(botId: string, requestId: string): Promise<PrimarySubmission>;
  getSubmission(botId: string, requestId: string): Promise<PrimarySubmission | null>;
  /** Persist one validated image into the Bot's private attachment dir; resolves the content-addressed record. */
  uploadAttachment(botId: string, input: AttachmentUploadInput): Promise<ImageAttachment>;
  /** Rejects ATTACHMENT_NOT_FOUND when the ID is unknown to this Bot. */
  getAttachment(botId: string, attachmentId: string): Promise<ImageAttachmentData>;
  putBotFileChunk(botId: string, input: BotFileChunkInput): Promise<BotFileReceipt>;
  history(botId: string, options?: HistoryOptions): Promise<HistoryPage>;
  /** Passive batch snapshot; no conversation creation or scheduler resume. */
  getBotBoard(params: BotBoardParams): Promise<BotBoardSnapshot>;
  /** /clear：清空主私聊可见历史并重置模型上下文（pi.reset，不新建 conversationId）。 */
  clearHistory(botId: string): Promise<ClearHistoryResult>;
  /** /compact：跑一次手动压缩并等待任务终态；失败抛 COMPACTION_FAILED。 */
  compact(botId: string): Promise<CompactResult>;
  assertModelSelectionAllowed(botId: string, modelRef: string | null): Promise<{ botId: string; allowed: true }>;
  /** Stop this Bot's accepted primary, room and DM work, preserving history and cancellation receipts. */
  abort(botId: string): Promise<AbortBotResult>;
  /** Recall single (by requestId) or all unplaced user primary queued messages without stopping active work. */
  withdrawQueued(botId: string, input?: WithdrawQueuedInput): Promise<WithdrawQueuedResult>;
  /** Promote one unplaced user primary queued message to steer delivery. */
  steerQueued(botId: string, input: SteerQueuedInput): Promise<SteerQueuedResult>;
  /** Edit a historical primary user message when Bot is strictly idle, rewinding context before that entry and re-running. */
  editMessage(botId: string, input: EditMessageInput): Promise<PrimarySubmission>;
  contextStatus(botId: string): Promise<ContextStatus>;
  getWorkContext(botId: string, scopeId: string): Promise<WorkContextRecord | null>;
  syncWorkContext(botId: string, scopeId: string, options?: WorkSyncOptions): Promise<WorkSyncResult>;
  workHistory(botId: string, scopeId: string, options?: { limit?: number; cursor?: WorkHistoryCursor | null; googleApproval?: boolean }): Promise<WorkHistoryPage>;
  workContextStatus(botId: string, scopeId: string): Promise<WorkContextStatus>;
  /** Passive, authorized query; creates neither a binding nor model work. */
  getWorkActivity(botId: string, scopeId: string): Promise<WorkActivity>;
  /** Persist stop, abort only this work conversation and await quiescence; committed effects remain. */
  stopWork(botId: string, scopeId: string): Promise<WorkActivity>;
  /** Current member only; clear stop/error without consuming input. Does not activate a passive Runtime's scheduler. */
  resumeWork(botId: string, scopeId: string): Promise<WorkActivity>;
  /** Module 12: six managed-scope methods; exposed locally and via the module 14 remote v2 table. */
  createScope(input: ScopeCreateInput): Promise<ScopeInfo>;
  updateScope(scopeId: string, input: ScopeUpdateInput): Promise<ScopeInfo>;
  /** Authority-only dissolve; resolves the deletedAt tombstone ScopeInfo. */
  deleteScope(scopeId: string, input: ScopeDeleteInput): Promise<ScopeInfo>;
  /** Latest state; rejects SCOPE_NOT_FOUND when the scope is missing, never resolves null. */
  getScopeState(scopeId: string): Promise<ScopeInfo>;
  listScopeStates(options?: ScopeListOptions): Promise<ScopeListPage>;
  /** Room-public user message; returns the stored ledger receipt, not a delivery/inference completion. */
  publishUserMessage(scopeId: string, input: UserMessageInput): Promise<StoredMessage>;
  listScopeReplicas(scopeId: string, options?: ReplicaListOptions): Promise<ReplicaListPage>;
  /** Module 13: eight Hindsight memory methods; exposed locally and via the module 14 remote v2 table. */
  memoryStatus(botId: string, input?: MemoryStatusInput): Promise<MemoryStatus>;
  recallMemory(botId: string, input: MemoryQueryInput): Promise<MemoryRecallResult>;
  reflectMemory(botId: string, input: MemoryQueryInput): Promise<MemoryReflectResult>;
  retainMemory(botId: string, input: MemoryRetainInput): Promise<MemoryRetainReceipt>;
  getMemory(botId: string, input: MemoryLookupInput): Promise<MemoryGetResult>;
  getMemorySource(botId: string, input: MemorySourceInput): Promise<MemorySourceResult>;
  correctMemory(botId: string, input: MemoryCorrectionInput): Promise<MemoryCorrectionReceipt>;
  retryMemory(botId: string, input: MemoryRetryInput): Promise<MemoryReceipt>;
  watch(botId: string, options?: { signal?: AbortSignal; googleApproval?: boolean }): Promise<BotWatch>;
  /** Module 14: work-context live preview; same handle shape as primary watch, full snapshots only. */
  watchWork(botId: string, scopeId: string, options?: { signal?: AbortSignal; googleApproval?: boolean }): Promise<WorkWatch>;
  /** Scope directory live watch; bounded summaries & tombstones filtered by scopeKind or scopeId. */
  watchScopes(options?: { scopeKind?: ScopeKind; scopeId?: string; signal?: AbortSignal }): Promise<ScopeDirectoryWatch>;
  /**
   * Publish the next waiting primary-turn admission on every live watch for the Bot.
   * status null clears it (nothing Host-queued/waiting/failed). queuedCount counts only
   * Host-side queued primary inputs not yet submitted to the SDK — pi.inbox items are
   * added by the projection, so the two never double count.
   */
  setTurnAdmission(botId: string, status: TurnAdmissionStatus | null, queuedCount?: number): void;
  /**
   * Cold-start recovery: re-register pinned old bindings/profile for admitted turns
   * before global resume. Missing or unrestorable pins leave the scheduler paused with
   * a bounded error instead of resuming on undefined code.
   */
  restoreTurns(): Promise<void>;
  /** Passive, authorized scope history; strict paging with the shared message cursor. */
  scopeHistory(scopeId: string, options?: ScopeHistoryOptions): Promise<MessageHistoryPage>;
  /** Exact stored message; foreign-scope IDs reject MESSAGE_NOT_FOUND. */
  getScopeMessage(scopeId: string, messageId: string): Promise<StoredMessage>;
  getScopeMessageDelivery(scopeId: string, messageId: string): Promise<MessageDeliveryStatus>;
  /** Read-only chat model whitelist; no credentials/base URLs/env names. */
  getModelCatalog(): Promise<ModelCatalog>;
  /** Idempotent Bot initialization (SOUL.md); retried by create/startup. */
  initializeBot(botId: string): Promise<void>;
  getBotSoul(botId: string): Promise<BotSoul>;
  /** CAS on the file SHA-256; conflict rejects REQUEST_CONFLICT without overwriting. */
  setBotSoul(botId: string, input: BotSoulUpdate): Promise<BotSoul>;
  /**
   * Bot skill-learning management driven by this Host. status/configure are
   * forwarded to the Center learning service; learn/review/curate start a job
   * and schedule its driver, returning the honest job receipt (never a claim
   * that the review already ran); cancel stops it.
   */
  manageBotLearning(botId: string, input: BotLearningInput): Promise<Record<string, unknown>>;
  reviewBotSkills(botId: string, input: BotSkillReviewInput): Promise<Record<string, unknown>>;
  scheduleTask(botId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  /* Unified Shower environment (host.shower): the same six methods on every platform. */
  vaultControl(input: VaultControlInput): Promise<VaultControlResult>;
  browserControl(input: BrowserControlInput): Promise<BrowserControlResult>;
  googleSetupControl(botId: string, input: GoogleSetupControlPayload, callerContext?: Record<string, unknown>): Promise<GoogleSetupControlResult>;
  googleSetupControl(input: GoogleSetupControlInput, callerContext?: Record<string, unknown>): Promise<GoogleSetupControlResult>;
  respondGoogleApproval(input: GoogleApprovalResponseInput): Promise<GoogleApprovalResponseReceipt>;
  getShowerStatus(target: ShowerTarget): Promise<ShowerSession>;
  createShowerSession(target: ShowerTarget, input?: ShowerCreateOptions): Promise<ShowerSession>;
  getShowerFrame(target: ShowerTarget, sessionId: string, limits?: ShowerFrameLimits): Promise<ShowerFrame>;
  /** Never retried automatically; the receipt reports the real outcome. */
  sendShowerInput(target: ShowerTarget, sessionId: string, input: ShowerInput): Promise<Record<string, unknown>>;
  /** Aborts the matching conversation, then returns the current session status. */
  takeoverShower(target: ShowerTarget, sessionId: string): Promise<ShowerSession>;
  releaseShowerSession(target: ShowerTarget, sessionId: string): Promise<Record<string, unknown>>;
  /** Internal Center notification; wakes webhook delivery without accepting public input. */
  notifyWebhookReady(): void;
  /** Internal Center notification; wakes global task dispatch delivery without accepting public input. */
  notifyTaskReady(): void;
  /** Internal Center `tasks-changed` notification (opaque `{ epoch, seq }` hint); refreshes the task cache by delta. */
  notifyTasksChanged?(hint?: { epoch: string; seq: number } | null): void;
  /** Internal Center `bot-directory-changed` notification; refreshes the Host bot directory cache incrementally. */
  notifyBotDirectoryChanged?(): void;
  /** Internal: the current Center connection sent its capabilities handshake. */
  notifyCenterCapabilities?(): void;
  /** Idempotently resume native tasks AND activate automatic room/DM/webhook processing; may submit new work. */
  resume(): void;
  close(): Promise<void>;
}

/** Opens passively; automatic room/DM processing starts only through Runtime.resume(). */
export function openRuntime(options: OpenRuntimeOptions): Promise<Runtime>;

/**
 * Unified Shower public data (identical on Android/Windows/Linux). The shapes
 * and normalizers live in shower-protocol so UI/tool/backend code imports them
 * once instead of copying the protocol.
 */
export type {
  ShowerActor,
  ShowerCapabilities,
  ShowerCreateOptions,
  ShowerErrorCode,
  ShowerFrame,
  ShowerFrameLimits,
  ShowerInput,
  ShowerLaunch,
  ShowerPlatform,
  ShowerPhase,
  ShowerSession,
  ShowerTarget,
} from './shower-protocol.js';

/**
 * Tool presentation contract shared by the tool-result UI lane: the only
 * structure a tool may publish via result.details.presentation. Runtime and
 * the remote wire normalize against these shapes (tool-presentation.js);
 * LiveTool/LiveMessage carry them read-only for UI rendering.
 */
export interface TodoTaskPresentation {
  id: number;
  subject: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface TodoPresentation {
  kind: 'todo';
  version: 1;
  installationId: string;
  tasks: TodoTaskPresentation[];
}

export interface QuestionnaireOptionPresentation {
  label: string;
  description?: string;
  preview?: string;
}

export interface QuestionnaireQuestionPresentation {
  question: string;
  header: string;
  multiSelect?: boolean;
  options: QuestionnaireOptionPresentation[];
}

export interface QuestionnaireAnswerPresentation {
  questionIndex: number;
  question: string;
  kind: 'option' | 'custom' | 'multi';
  answer: string | null;
  selected?: string[];
  notes?: string;
  preview?: string;
}

export interface QuestionnaireResultPresentation {
  answers: QuestionnaireAnswerPresentation[];
  cancelled: boolean;
  globalNote?: string;
  unanswered?: number[];
}

export interface QuestionnairePresentation {
  kind: 'questionnaire';
  version: 1;
  installationId: string;
  conversationId: number;
  requestId: string;
  status: 'pending' | 'answered' | 'cancelled';
  questions: QuestionnaireQuestionPresentation[];
  result?: QuestionnaireResultPresentation;
}

export interface VaultUnlockPresentation {
  kind: 'vault-unlock';
  version: 1;
  installationId: string;
  conversationId: number;
  requestId: string;
  mode: 'initialize' | 'unlock';
  status: 'pending' | 'unlocked' | 'cancelled' | 'interrupted';
  /** Present only for external-source cards (never 'initialize' there). */
  source?: ExternalVaultSource;
  serverUrl?: string;
}

export type TaskStatus = 'triaging' | 'working' | 'waiting' | 'done' | 'cancelled';

export type TaskStepStatus =
  | 'unassigned'
  | 'todo'
  | 'working'
  | 'waiting'
  | 'blocked'
  | 'done'
  | 'cancelled';

export interface TaskOrigin {
  kind: 'ui' | 'chat' | 'voice';
  deviceId?: string | null;
  botId?: string | null;
  botName?: string | null;
  conversationId?: string | null;
  label: string;
}

export interface TaskBotRef {
  deviceId: string;
  botId: string;
  botName?: string;
}

export interface TaskPendingPrompt {
  kind: 'plan' | 'question';
  deviceId: string;
  botId: string;
  botName?: string;
  text: string;
  options?: string[];
  createdAt: number;
}

export interface TaskAdoption {
  phase: 'recorded' | 'adjusting' | 'needs_scope' | 'adopted';
  shortReceipt: string;
  changeText: string;
  scopeDesc?: string;
  updatedAt: number;
}

export interface TaskStep {
  id: string;
  parentStepId: string | null;
  text: string;
  status: TaskStepStatus;
  deviceId: string | null;
  botId: string | null;
  botName?: string | null;
  dependsOnStepIds?: string[];
  preserved?: boolean;
  relationNote?: string;
  resultSummary?: string;
  previousResultSummary?: string;
  executionRevision?: number;
  claimedExecutionRevision?: number | null;
  updatedAt: number;
}

export interface TaskLogEntry {
  id: string;
  time: number;
  text: string;
}

export interface GlobalTask {
  id: string;
  title: string;
  requirement: string;
  status: TaskStatus;
  summary: string;
  origin: TaskOrigin;
  coordinatorDeviceId: string | null;
  coordinatorBotId: string | null;
  botRefs: TaskBotRef[];
  pendingPrompt: TaskPendingPrompt | null;
  adoption: TaskAdoption | null;
  steps: TaskStep[];
  logs: TaskLogEntry[];
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export type TaskActionInput =
  | {
      action: 'list';
      status?: 'all' | 'active' | 'waiting' | 'done';
      botDeviceId?: string;
      botId?: string;
      limit?: number;
      cursor?: { updatedAt: number; id: string } | null;
    }
  | {
      action: 'get';
      taskId: string;
    }
  | {
      action: 'create';
      text?: string;
      title?: string;
      requirement?: string;
      origin?: Partial<TaskOrigin>;
      coordinatorDeviceId?: string | null;
      coordinatorBotId?: string | null;
      actorBotId?: string;
      directStart?: boolean;
      pendingPrompt?: { kind: 'plan' | 'question'; text: string; options?: string[] } | null;
      steps?: Array<{
        id?: string;
        parentStepId?: string | null;
        text: string;
        status?: TaskStepStatus;
        deviceId?: string | null;
        botId?: string | null;
        dependsOnStepIds?: string[];
        relationNote?: string;
        resultSummary?: string;
      }>;
    }
  | {
      action: 'update';
      taskId: string;
      expectedRevision?: number;
      actorBotId?: string;
      fromChatBotId?: string;
      fromChatDeviceId?: string;
      title?: string;
      requirement?: string;
      status?: TaskStatus;
      summary?: string;
      coordinatorDeviceId?: string | null;
      coordinatorBotId?: string | null;
      steps?: Array<{
        id?: string;
        parentStepId?: string | null;
        text: string;
        status?: TaskStepStatus;
        deviceId?: string | null;
        botId?: string | null;
        dependsOnStepIds?: string[];
        preserved?: boolean;
        relationNote?: string;
        resultSummary?: string;
      }>;
      stepPatches?: Array<{
        stepId: string;
        expectedExecutionRevision?: number;
        parentStepId?: string | null;
        text?: string;
        status?: TaskStepStatus;
        deviceId?: string | null;
        botId?: string | null;
        dependsOnStepIds?: string[];
        preserved?: boolean;
        relationNote?: string;
        resultSummary?: string;
      }>;
      addSteps?: Array<{
        id?: string;
        parentStepId?: string | null;
        afterStepId?: string | null;
        text: string;
        status?: TaskStepStatus;
        deviceId?: string | null;
        botId?: string | null;
        dependsOnStepIds?: string[];
        relationNote?: string;
      }>;
      pendingPrompt?: {
        kind: 'plan' | 'question';
        deviceId?: string;
        botId?: string;
        text: string;
        options?: string[];
      } | null;
      adoption?: Partial<TaskAdoption> | null;
      logText?: string;
    }
  | {
      action: 'assign';
      taskId: string;
      expectedRevision?: number;
      coordinatorDeviceId?: string | null;
      coordinatorBotId?: string | null;
    }
  | {
      action: 'confirm_plan';
      taskId: string;
      expectedRevision?: number;
    }
  | {
      action: 'answer_prompt';
      taskId: string;
      expectedRevision?: number;
      answer: string;
    }
  | {
      action: 'resolve_adoption_scope';
      taskId: string;
      expectedRevision?: number;
      scope: 'keep' | 'redo';
    }
  | {
      action: 'dismiss_adoption';
      taskId: string;
      expectedRevision?: number;
    }
  | {
      action: 'delete';
      taskId: string;
      expectedRevision?: number;
    };

export interface TaskStepPreviewPresentation {
  id: string;
  text: string;
  status: TaskStepStatus;
  botName?: string;
}

export interface TaskPendingPromptPresentation {
  kind: 'plan' | 'question';
  botId: string;
  text: string;
  options?: string[];
}

export interface TaskPresentation {
  kind: 'task';
  version: 1;
  installationId: string;
  taskId: string;
  title: string;
  status: TaskStatus;
  cardLabel: string;
  summary?: string;
  stepCount: { done: number; total: number };
  pendingPrompt?: TaskPendingPromptPresentation | null;
  stepsPreview?: TaskStepPreviewPresentation[];
}

export interface GoogleApprovalPresentation {
  kind: 'google-approval';
  version: 1;
  challengeId: string;
  status: 'pending' | 'submitting' | 'approved' | 'denied' | 'cancelled' | 'expired' | 'error';
  account: string;
  product: 'gmail' | 'calendar' | 'drive' | 'docs' | 'sheets' | 'contacts';
  toolName: string;
  /** Form fields are present only while the tool is pending. */
  title?: string;
  message?: string;
  choices?: Array<{ value: string; label: string }>;
  expiresAt?: string;
  selectedChoice?: string;
}

export type GoogleSetupStep = 'project' | 'apis' | 'auth_platform' | 'client' | 'connect';
export type GoogleSetupStepStatus = 'pending' | 'done' | 'skipped';
export type GoogleSetupRunState = 'running' | 'done' | 'cancelled' | 'failed';
export type GoogleSetupServiceChoice = 'gmail' | 'calendar' | 'files' | 'contacts';

export interface GoogleSetupPresentation {
  kind: 'google-setup';
  version: 1;
  installationId: string;
  botId?: string;
  runId?: string;
  state?: GoogleSetupRunState;
  step?: GoogleSetupStep;
  projectId?: string;
  services?: GoogleSetupServiceChoice[];
  replaceClient?: boolean;
}

export type ToolPresentation =
  | TodoPresentation
  | QuestionnairePresentation
  | VaultUnlockPresentation
  | GoogleApprovalPresentation
  | GoogleSetupPresentation
  | TaskPresentation
  | CenterFilePublishedPresentation;

/**
 * Live preview types (module 6): bounded, non-durable projection frames for a
 * Bot's primary conversation over authenticated local SSE. Previews are
 * transient progress; the raw history API remains the full source of truth.
 */

export interface LiveMessageToolCall {
  callId: string;
  name: string;
}

/** Bounded codemode child summary, not a separate model-issued tool call. */
export interface NestedToolCallSummary {
  callId: string;
  parentCallId: string;
  name: string;
  argsPreview?: string;
  status: 'running' | 'ok' | 'error' | 'cancelled' | 'interrupted';
  durationMs?: number;
  error?: string;
  /** Whitelist projection of the nested call's result.details.presentation; absent on older Hosts. */
  presentation?: ToolPresentation;
}

/**
 * Ordered content block of an assistant message/generation: the original
 * interleaved sequence of text and toolCall units, carrying only the same safe
 * fields as text/toolCalls (never args, thinking or internal blocks).
 * Optional on the wire: older Hosts omit it and the client falls back to
 * message-level text→toolCalls order.
 */
export type LiveContentBlock =
  | { type: 'text'; text: string }
  | { type: 'toolCall'; callId: string; name: string };

/**
 * Safe UI attribution for a history/live item: frozen turn origin and message
 * identity only. Never carries native control IDs, tool parameters, unrelated
 * documents or credentials; names are display only.
 */
export interface Attribution {
  kind: 'user' | 'bot' | 'host';
  botId?: string;
  deviceId?: string;
  /** Display-only sender name; never an identity or routing key. */
  name?: string;
  /** Trusted Host entry source only; never accepted from a user sender. */
  sourceType?: 'webhook' | 'google-workspace-rule' | 'google-workspace-assistant' | 'schedule' | 'task_dispatch';
  channel: 'primary' | 'dm' | 'room';
  scopeId?: string;
  messageId?: string;
  replyTo?: string;
  rootId?: string;
  category?: 'public' | 'notice' | 'request' | 'reply';
  direction?: 'incoming' | 'outgoing';
  createdAt?: string;
}

export interface LiveMessage {
  role: 'user' | 'assistant' | 'toolResult';
  text: string;
  truncated: boolean;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  timestamp?: number;
  durationMs?: number;
  toolCalls?: LiveMessageToolCall[];
  /** Codemode result.details.calls only; absent on older Hosts. */
  nestedCalls?: NestedToolCallSummary[];
  /** True when child summaries are missing, invalid or cut by projection budgets. */
  nestedCallsTruncated?: boolean;
  /** Original text/toolCall interleave for assistant messages; absent on older Hosts. */
  blocks?: LiveContentBlock[];
  /** Whitelist projection of the toolResult details.presentation; read-only. */
  presentation?: ToolPresentation;
  /** Verified session-owned pending questionnaire, independent of SDK task liveness. */
  durableWait?: boolean;
  /** Metadata only (no base64) on user messages carrying image attachments. */
  attachments?: ImageAttachment[];
  /** Structured body parts on user messages carrying Center file references (requires center-files-v1). */
  bodyParts?: BodyPart[];
}

export interface LiveHistoryItem {
  id: number;
  kind: string;
  messages: LiveMessage[];
  /** Frozen turn origin of the entry; absent on older Hosts and unattributed host entries. */
  attribution?: Attribution;
  /** Non-blocking per-turn notices on assistant entries (requires turn-notices-v1). */
  turnNotices?: TurnNotice[];
}

export interface LiveTool {
  callId: string;
  name: string;
  status: 'pending' | 'running' | 'done';
  output: string;
  truncated: boolean;
  droppedBytes: number;
  droppedLines: number;
  entryId?: number;
  parentCallId?: string;
  /** Bounded preview of nested slot.arguments; never the raw arguments object. */
  argsPreview?: string;
  /** Derived only from an available nested slot summary, never from status=done. */
  outcome?: 'ok' | 'error' | 'cancelled' | 'interrupted';
  durationMs?: number;
  error?: string;
  /** Whitelist projection of the running tool's slot.details.presentation; read-only. */
  presentation?: ToolPresentation;
  /** Verified session-owned pending questionnaire, independent of SDK task liveness. */
  durableWait?: boolean;
}

export interface LiveGeneration {
  text: string;
  truncated: boolean;
  /** Frozen origin of the running generation; absent on older Hosts. */
  attribution?: Attribution;
  /** Original text/toolCall interleave of the in-flight generation; absent on older Hosts. */
  blocks?: LiveContentBlock[];
}

/**
 * Admission phase of the next Host-queued primary turn awaiting Center sync.
 * Carries no message text or credentials; null when nothing is queued/waiting/failed.
 */
export interface TurnAdmissionStatus {
  requestId: string;
  phase: 'queued' | 'checking' | 'synchronizing' | 'failed';
  source?: 'primary' | 'background';
  error?: { code: string; message: string };
}

/**
 * Unified Bot work activity for live watches. Metadata only (phase/source enums,
 * bounded IDs, ISO startedAt); never message text, credentials or tool args.
 * phase 'stopped' is the explicit manual-stop settlement, not idle; 'failed' is a
 * failed admission pending cancellation, not a history error; 'compacting' is a
 * blocking or idle/manual context compaction — it counts active/busy like
 * 'running', while a nonblocking background compaction keeps phase 'running'.
 * Optional on the wire: older Hosts omit it and clients fall back to
 * busy/queuedCount; a host emitting 'compacting' requires a client that
 * recognizes the value (strict wire validation rejects unknown phases).
 */
export interface BotActivity {
  phase: 'idle' | 'queued' | 'preparing' | 'running' | 'compacting' | 'interrupting' | 'stopping' | 'stopped' | 'failed';
  /** 'primary' | 'room' | 'dm' are real sources; 'background' marks a primary-kind background work continuation. */
  source: 'primary' | 'room' | 'dm' | 'background' | null;
  scopeId: string | null;
  requestId: string | null;
  /** Center stop confirmation is pending; independent of the current local phase. */
  webhookStopPending?: boolean;
  /** ISO 8601 timestamp of the current activity start; null when unknown. */
  startedAt: string | null;
  /**
   * Bounded safe diagnostic of the failed phase only — the Host-authored
   * generation-failure family record or a fixed safe fallback, never a raw
   * provider error body. Absent on every other phase; wire validation rejects
   * it elsewhere.
   */
  error?: { code: string; message: string };
}

/** At most 64 IDs (256 UTF-8 bytes each); duplicates are returned once in input order. */
export interface BotBoardParams {
  botIds: string[];
}

export interface BotBoardResult {
  id: string;
  completedAt: string;
  summary: string;
  kind?: 'proactive-google';
}

export interface BotBoardItem {
  botId: string;
  /** Public primary conversation UUID, even before a native conversation exists. */
  conversationId: string;
  historyLineage?: string;
  activity: BotActivity;
  queuedCount: number;
  attention: null | { kind: 'questionnaire'; requestId: string; summary: string; count: number };
  progress: null | { completed: number; total: number; current: string | null };
  /** Committed success only, hidden while non-idle; summary <=500, attention/current <=200 characters. */
  lastResult: null | BotBoardResult;
  taskId?: string | null;
  taskTitle?: string | null;
  taskStatusLine?: string | null;
}

export interface BotBoardSnapshot {
  updatedAt: string;
  items: BotBoardItem[];
  errors: { botId: string; code: 'BOT_NOT_FOUND' | 'BOARD_UNAVAILABLE'; message: string }[];
}

export interface BotLiveState {
  history: LiveHistoryItem[];
  historyTruncated: boolean;
  lastEntryId: number | null;
  generation: LiveGeneration | null;
  tools: LiveTool[];
  toolsTruncated: boolean;
  busy: boolean;
  /** pi.inbox items plus Host-side queued primary inputs (disjoint sets, never double counted). */
  queuedCount: number;
  /** Bounded summaries of unplaced user primary queued inputs; optional — frames from older Hosts omit it. */
  queuedItems?: QueuedTurnItem[];
  /** Next waiting admission; optional — frames from older Hosts omit it. Never present on work watches. */
  turnAdmission?: TurnAdmissionStatus | null;
  /** Unified work activity; optional — frames from older Hosts omit it. The single UI authority for working status. */
  activity?: BotActivity;
  /** Idle background reflection / skill learning state; optional — omitted on work watches and older Hosts. */
  learning?: BotLearningLiveState | null;
  /** Complete active questionnaire identity set (max 64); removes stale cached history authority. */
  durableWaits?: Array<{ installationId: string; conversationId: number; requestId: string }>;
}

export interface BotLearningOutcomeSummary {
  seq: number;
  jobId: string;
  mode: 'review' | 'learn' | 'curate';
  status: 'completed' | 'failed' | 'cancelled' | 'interrupted';
  finishedAt: string;
  updatedSkills: string[];
  archivedSkills: string[];
  memoryUpdated: boolean;
  summary: string | null;
}

export interface BotLearningLiveState {
  active: boolean;
  jobId: string | null;
  mode: 'review' | 'learn' | 'curate' | null;
  automatic: boolean;
  phase: 'idle' | 'reviewing' | 'writing';
  toolName: string | null;
  startedAt: string | null;
  lastOutcome: BotLearningOutcomeSummary | null;
}

/** Whole-field replacement of selected BotLiveState fields; never append/delta. */
export type BotLiveChanges = Partial<BotLiveState>;

export interface BotLiveSnapshot {
  type: 'snapshot';
  botId: string;
  conversationId: string;
  sequence: number;
  state: BotLiveState;
}

export interface BotLiveUpdate {
  type: 'update';
  botId: string;
  conversationId: string;
  sequence: number;
  changes: BotLiveChanges;
}

type BotWatchEndReason =
  | 'stopped'
  | 'cancelled'
  | 'session_closed'
  | 'retired'
  | 'listener_error'
  | 'session_failed';

export interface BotLiveEnd {
  type: 'end';
  botId: string;
  conversationId: string;
  sequence: number;
  reason: BotWatchEndReason;
}

/** Frames delivered to Runtime.watch listeners (snapshot first, then updates). */
export type BotLiveDataFrame = BotLiveSnapshot | BotLiveUpdate;

/** All wire frames including the transport-only end frame. */
export type BotLiveFrame = BotLiveDataFrame | BotLiveEnd;

export interface BotWatchEnd {
  reason: BotWatchEndReason;
}

export interface BotWatch {
  readonly value: BotLiveSnapshot;
  start(listener: (frame: BotLiveDataFrame) => void | Promise<void>): void;
  stop(): Promise<BotWatchEnd>;
  readonly closed: Promise<BotWatchEnd>;
}

/** Module 14: work-context live preview; full snapshots only, never deltas. */
export interface WorkLiveSnapshot {
  type: 'snapshot';
  botId: string;
  scopeId: string;
  conversationId: string | null;
  sequence: number;
  state: BotLiveState;
}

/** Transport-only end frame carried on the work live SSE stream. */
export interface WorkLiveEnd {
  type: 'end';
  botId: string;
  scopeId: string;
  conversationId: string | null;
  sequence: number;
  reason: BotWatchEndReason;
}

export type WorkLiveFrame = WorkLiveSnapshot | WorkLiveEnd;

export interface WorkWatch {
  readonly value: WorkLiveSnapshot;
  start(listener: (frame: WorkLiveSnapshot) => void | Promise<void>): void;
  stop(): Promise<BotWatchEnd>;
  readonly closed: Promise<BotWatchEnd>;
}

/** Bounded message summary attached to ScopeInfo and scope-directory live entries. */
export interface ScopeMessageSummary {
  /** Monotonic local message watermark (0 when no messages exist in this scope). */
  lastLocalId: number;
  lastMessageId: string | null;
  lastActivityAt: string | null;
  /** Single-line preview bounded to <= 160 UTF-16 code units and <= 640 UTF-8 bytes. */
  lastPreview: string;
  previewTruncated: boolean;
}

export interface ScopeDirectoryEntry {
  scope: MessageScope;
  authorityDeviceId: string | null;
  isAuthority: boolean;
  summary: ScopeMessageSummary;
}

export interface ScopeDirectorySnapshotFrame {
  type: 'scope-snapshot';
  deviceId: string;
  sequence: number;
  scopeKind?: ScopeKind;
  scopeId?: string;
  items: ScopeDirectoryEntry[];
  deletedScopeIds: string[];
  truncated: boolean;
}

export interface ScopeDirectoryUpdateFrame {
  type: 'scope-update';
  deviceId: string;
  sequence: number;
  baseSequence: number;
  scopeKind?: ScopeKind;
  scopeId?: string;
  upsert: ScopeDirectoryEntry[];
  removedScopeIds: string[];
  deletedScopeIds: string[];
  truncated?: boolean;
}

export interface ScopeDirectoryEndFrame {
  type: 'end';
  deviceId: string;
  sequence: number;
  scopeKind?: ScopeKind;
  scopeId?: string;
  reason: BotWatchEndReason;
}

export type ScopeDirectoryLiveFrame =
  | ScopeDirectorySnapshotFrame
  | ScopeDirectoryUpdateFrame
  | ScopeDirectoryEndFrame;

export interface ScopeDirectoryWatch {
  readonly value: {
    deviceId: string;
    sequence: number;
    scopeKind: ScopeKind | null;
    scopeId: string | null;
    items: ScopeDirectoryEntry[];
    deletedScopeIds: string[];
    truncated: boolean;
  };
  snapshotFrame(): ScopeDirectorySnapshotFrame;
  start(listener: (frame: ScopeDirectorySnapshotFrame | ScopeDirectoryUpdateFrame) => void | Promise<void>): void;
  stop(): Promise<void>;
  readonly closed: Promise<{ reason: BotWatchEndReason }>;
}

/** Chat model catalog projection; ordered by modelRef UTF-8 bytes. */
export interface ModelCatalog {
  defaultModel: string | null;
  models: ModelCatalogItem[];
}

export interface ControlHostInfo {
  displayName: string;
  protocolVersion: 1;
  deviceId: string;
  defaultWorkspace: string;
  platform: string;
  arch: string;
}

export interface OpenControlServerOptions extends OpenRuntimeOptions {
  token: string;
  port?: number;
  /** Optional local settings store backing /v1/settings; when absent those routes return CONTROL_UNAVAILABLE. */
  settings?: { store: HostSettingsStore; activeRevision: number };
  getServiceStatus?: () => HostServiceStatus;
  /** In-process notice after POST /v1/service/update prepare/cancel; HostService drops its config reuse baseline. */
  onUpdateStateChanged?: (action: 'prepare' | 'cancel') => void;
}

export interface ControlServer {
  deviceId: string;
  url: string;
  close(): Promise<void>;
  /** Internal Center SSE wakeup; not exposed as an HTTP/control operation. */
  notifyWebhookReady(): void;
  /** Internal Center SSE wakeup; wakes global task dispatch delivery. */
  notifyTaskReady(): void;
  /** Internal Center SSE wakeup; task list changed (cursor hint only). */
  notifyTasksChanged?(hint?: { epoch: string; seq: number } | null): void;
  /** Internal Center SSE wakeup; bot directory or device online/capability state changed. */
  notifyBotDirectoryChanged?(): void;
  /** Internal Center SSE capabilities handshake on a new connection. */
  notifyCenterCapabilities?(): void;
  /** Forwards runtime.restoreTurns(): cold-start pinned-turn recovery before resume. */
  restoreTurns(): Promise<void>;
}

export function openControlServer(options: OpenControlServerOptions): Promise<ControlServer>;

export interface ControlClientCallOptions {
  /** Cancels only HTTP; does not abort inference or roll back accepted imports/stop/resume operations. */
  signal?: AbortSignal;
}

/**
 * Method signatures identically shared by both `@e-launcher/host-core` and
 * `@e-launcher/host-core/control-client` (`ControlClient`).
 * Root-only methods and methods with entrypoint-specific option types belong on
 * the respective `ControlClient` interface, not here.
 */
export interface ControlClientCommonMethods<
  TCallOptions extends { signal?: AbortSignal } = ControlClientCallOptions,
> {
  getHostInfo(options?: TCallOptions): Promise<ControlHostInfo>;
  listBots(options?: TCallOptions): Promise<BotRecord[]>;
  createBot(input: CreateBotInput, options?: TCallOptions): Promise<BotRecord>;
  updateBotProfile(input: UpdateBotProfileInput, options?: TCallOptions): Promise<BotRecord>;
  setBotComputerUseMode(input: SetBotComputerUseModeInput, options?: TCallOptions): Promise<BotRecord>;
  getBot(botId: string, options?: TCallOptions): Promise<BotRecord>;
  findByRequest(requestId: string, options?: TCallOptions): Promise<BotRecord>;
  submit(botId: string, input: SubmissionInput, options?: TCallOptions): Promise<PrimarySubmission>;
  getSubmission(botId: string, requestId: string, options?: TCallOptions): Promise<PrimarySubmission>;
  uploadAttachment(botId: string, input: AttachmentUploadInput, options?: TCallOptions): Promise<ImageAttachment>;
  getAttachment(botId: string, attachmentId: string, options?: TCallOptions): Promise<ImageAttachmentData>;
  putBotFileChunk(botId: string, input: BotFileChunkInput, options?: TCallOptions): Promise<BotFileReceipt>;
  getBotBoard(params: BotBoardParams, options?: TCallOptions): Promise<BotBoardSnapshot>;
  clearHistory(botId: string, options?: TCallOptions): Promise<ClearHistoryResult>;
  compact(botId: string, options?: TCallOptions): Promise<CompactResult>;
  assertModelSelectionAllowed(botId: string, modelRef: string | null, options?: TCallOptions): Promise<{ botId: string; allowed: true }>;
  abort(botId: string, options?: TCallOptions): Promise<AbortBotResult>;
  withdrawQueued(botId: string, input?: WithdrawQueuedInput, options?: TCallOptions): Promise<WithdrawQueuedResult>;
  steerQueued(botId: string, input: SteerQueuedInput, options?: TCallOptions): Promise<SteerQueuedResult>;
  editMessage(botId: string, input: EditMessageInput, options?: TCallOptions): Promise<PrimarySubmission>;
  contextStatus(botId: string, options?: TCallOptions): Promise<ContextStatus>;
  getWorkContext(botId: string, scopeId: string, options?: TCallOptions): Promise<WorkContextRecord>;
  syncWorkContext(botId: string, scopeId: string, input?: WorkSyncOptions, options?: TCallOptions): Promise<WorkSyncResult>;
  workContextStatus(botId: string, scopeId: string, options?: TCallOptions): Promise<WorkContextStatus>;
  /** Passive query; an authorized unbound scope returns status:'unbound'. */
  getWorkActivity(botId: string, scopeId: string, options?: TCallOptions): Promise<WorkActivity>;
  /** Persistent stop for this work context; does not affect primary/other scopes. */
  stopWork(botId: string, scopeId: string, options?: TCallOptions): Promise<WorkActivity>;
  /** Explicit resume for a current member; posts {}, not a global Runtime.resume(). */
  resumeWork(botId: string, scopeId: string, options?: TCallOptions): Promise<WorkActivity>;
  /* Module 12: managed-scope methods; also exposed via the module 14 remote v2 table. */
  createScope(input: ScopeCreateInput, options?: TCallOptions): Promise<ScopeInfo>;
  /** Latest state; a missing scope rejects with ControlApiError (404 SCOPE_NOT_FOUND), never null success. */
  getScopeState(scopeId: string, options?: TCallOptions): Promise<ScopeInfo>;
  updateScope(scopeId: string, input: ScopeUpdateInput, options?: TCallOptions): Promise<ScopeInfo>;
  /** Authority-only room dissolve; resolves with the deletedAt tombstone ScopeInfo. */
  deleteScope(scopeId: string, input: ScopeDeleteInput, options?: TCallOptions): Promise<ScopeInfo>;
  /** Room-public user message ledger receipt; not delivery/inference completion. */
  publishUserMessage(scopeId: string, input: UserMessageInput, options?: TCallOptions): Promise<StoredMessage>;
  /* Module 13: eight Hindsight memory methods; also exposed via the module 14 remote v2 table. */
  memoryStatus(botId: string, input?: MemoryStatusInput, options?: TCallOptions): Promise<MemoryStatus>;
  recallMemory(botId: string, input: MemoryQueryInput, options?: TCallOptions): Promise<MemoryRecallResult>;
  reflectMemory(botId: string, input: MemoryQueryInput, options?: TCallOptions): Promise<MemoryReflectResult>;
  retainMemory(botId: string, input: MemoryRetainInput, options?: TCallOptions): Promise<MemoryRetainReceipt>;
  getMemory(botId: string, input: MemoryLookupInput, options?: TCallOptions): Promise<MemoryGetResult>;
  getMemorySource(botId: string, input: MemorySourceInput, options?: TCallOptions): Promise<MemorySourceResult>;
  correctMemory(botId: string, input: MemoryCorrectionInput, options?: TCallOptions): Promise<MemoryCorrectionReceipt>;
  retryMemory(botId: string, input: MemoryRetryInput, options?: TCallOptions): Promise<MemoryReceipt>;
  /* Module 14: model catalog, scope message queries, settings and service status. */
  getModelCatalog(options?: TCallOptions): Promise<ModelCatalog>;
  getScopeMessage(scopeId: string, messageId: string, options?: TCallOptions): Promise<StoredMessage>;
  getScopeMessageDelivery(scopeId: string, messageId: string, options?: TCallOptions): Promise<MessageDeliveryStatus>;
  getLocalSettings(options?: TCallOptions): Promise<LocalSettingsSnapshot>;
  replaceLocalSettings(input: SettingsUpdate, options?: TCallOptions): Promise<LocalSettingsSnapshot>;
  getServiceStatus(options?: TCallOptions): Promise<HostServiceStatus>;
  /* Per-Bot SOUL; set methods are CAS and never replayed. */
  getBotSoul(botId: string, options?: TCallOptions): Promise<BotSoul>;
  setBotSoul(botId: string, input: BotSoulUpdate, options?: TCallOptions): Promise<BotSoul>;
  manageBotLearning(botId: string, input: BotLearningInput, options?: TCallOptions): Promise<Record<string, unknown>>;
  reviewBotSkills(botId: string, input: BotSkillReviewInput, options?: TCallOptions): Promise<Record<string, unknown>>;
  vaultControl(input: VaultControlInput, options?: TCallOptions): Promise<VaultControlResult>;
  browserControl(input: BrowserControlInput, options?: TCallOptions): Promise<BrowserControlResult>;
  googleSetupControl(botId: string, input: GoogleSetupControlPayload, options?: TCallOptions): Promise<GoogleSetupControlResult>;
  googleSetupControl(input: GoogleSetupControlInput, options?: TCallOptions): Promise<GoogleSetupControlResult>;
  respondGoogleApproval(input: GoogleApprovalResponseInput, options?: TCallOptions): Promise<GoogleApprovalResponseReceipt>;
  /*
   * Unified Shower (Android/Windows/Linux): same argument order as the Runtime
   * methods, with this client's trailing {signal} options. The body stays the
   * remote v2 params {botId, scopeId?, ...}; Actor/targetDeviceId are never
   * client supplied. takeover/release are not replayed.
   */
  getShowerStatus(target: ShowerTarget, options?: TCallOptions): Promise<ShowerSession>;
  createShowerSession(target: ShowerTarget, input?: ShowerCreateOptions, options?: TCallOptions): Promise<ShowerSession>;
  getShowerFrame(target: ShowerTarget, sessionId: string, limits?: ShowerFrameLimits, options?: TCallOptions): Promise<ShowerFrame>;
  sendShowerInput(target: ShowerTarget, sessionId: string, input: ShowerInput, options?: TCallOptions & { viewId?: string }): Promise<Record<string, unknown>>;
  /** Aborts the matching conversation; resolves with the current status. */
  takeoverShower(target: ShowerTarget, sessionId: string, options?: TCallOptions & { viewId?: string }): Promise<ShowerSession>;
  releaseShowerSession(target: ShowerTarget, sessionId: string, options?: TCallOptions): Promise<Record<string, unknown>>;
  manageTasks(input: TaskActionInput, options?: TCallOptions): Promise<Record<string, unknown>>;
}

/**
 * Root `@e-launcher/host-core` ControlClient view.
 * Add future root-only methods here (not on `ControlClientCommonMethods`) so they
 * do not silently become part of `@e-launcher/host-core/control-client`.
 */
export interface ControlClient extends ControlClientCommonMethods {
  setPrimaryBot(botId: string, options?: ControlClientCallOptions): Promise<BotRecord>;
  archiveBot(botId: string, options?: ControlClientCallOptions): Promise<BotRecord>;
  unarchiveBot(botId: string, options?: ControlClientCallOptions): Promise<BotRecord>;
  deleteBot(botId: string, options?: ControlClientCallOptions): Promise<DeleteBotResult>;
  history(botId: string, options?: HistoryOptions & ControlClientCallOptions): Promise<HistoryPage>;
  workHistory(botId: string, scopeId: string, options?: { limit?: number; cursor?: WorkHistoryCursor | null; googleApproval?: boolean } & ControlClientCallOptions): Promise<WorkHistoryPage>;
  listScopeStates(options?: ScopeListOptions & ControlClientCallOptions): Promise<ScopeListPage>;
  listScopeReplicas(scopeId: string, options?: ReplicaListOptions & ControlClientCallOptions): Promise<ReplicaListPage>;
  live(botId: string, options?: ControlClientCallOptions & { googleApproval?: boolean }): AsyncIterable<BotLiveFrame>;
  workLive(botId: string, scopeId: string, options?: ControlClientCallOptions & { googleApproval?: boolean }): AsyncIterable<WorkLiveFrame>;
  scopesLive(options?: { scopeKind?: ScopeKind; scopeId?: string } & ControlClientCallOptions): AsyncIterable<ScopeDirectoryLiveFrame>;
  scopeHistory(scopeId: string, options?: ScopeHistoryOptions & ControlClientCallOptions): Promise<MessageHistoryPage>;
  scheduleTask(botId: string, input: Record<string, unknown>, options?: ControlClientCallOptions): Promise<Record<string, unknown>>;
}

/**
 * Module 14 types: host settings store, unified local service and runtime config helpers.
 */

export interface HostRelayConfig {
  url: string;
  tokenEnv: string;
  caFile?: string;
}

export interface HostSettings {
  runtime: RuntimeConfig;
  relay: HostRelayConfig | null;
}

export interface SettingsSnapshot {
  deviceId: string;
  revision: number;
  settings: HostSettings;
}

export interface SettingsUpdate {
  expectedRevision: number;
  settings: HostSettings;
}

/** Synchronous persistent settings facade; replace() is CAS on expectedRevision. */
export interface HostSettingsStore {
  readonly deviceId: string;
  get(): SettingsSnapshot;
  replace(update: SettingsUpdate): SettingsSnapshot;
  close(): void;
}

export function openHostSettings(options: { dataRoot: string; deviceId: string; initialSettings?: HostSettings }): HostSettingsStore;
export function normalizeHostSettings(value: unknown): HostSettings;

/** Local HTTP /v1/settings DTO; restartRequired compares the persisted vs active revision. */
export interface LocalSettingsSnapshot extends SettingsSnapshot {
  activeRevision: number;
  restartRequired: boolean;
}

export interface HostServiceOptions {
  dataRoot: string;
  token: string;
  port?: number;
  initialSettings?: HostSettings;
  center: { url: string; deviceToken: string; ca?: string };
  npmPath?: string;
  displayName?: string;
  platform?: string;
  /** Expected device identity for first pairing or verification; mismatched existing DB rejects with IDENTITY_MISMATCH. */
  expectedDeviceId?: string;
  /** Optional trusted JS native bridge for Android tools; never persisted as a settings field. */
  nativeBridge?: NativeBridge;
  /** Private Android scheduler lifecycle, not a control operation. */
  onScheduleConnection?: (connected: boolean) => void;
}

export interface HostServiceStatus {
  deviceId: string;
  phase: 'starting' | 'running' | 'closing' | 'closed';
  control: { url: string; listening: boolean };
  relay: DeviceLinkStatus | null;
  activeSettingsRevision: number;
  settingsRevision: number;
  restartRequired: boolean;
  center: CenterConnectionStatus;
}

export interface CenterProviderProbe { provider: Provider; models: CenterModel[]; credential?: string }
export interface CenterActionCall { installationId: string; action: string; request: ActionRequest }

export interface HostService {
  readonly deviceId: string;
  readonly url: string;
  getStatus(): HostServiceStatus;
  close(): Promise<void>;
}

export function openHostService(options: HostServiceOptions): Promise<HostService>;

export interface ParsedRuntimeConfig {
  models: Models;
  defaultModel: string | null;
  thinkingLevel?: ThinkingLevelSelection;
  bashPath?: string;
  toolPaths?: { rg?: string; fd?: string };
  hindsight?: HindsightOptions;
  /** Effective extension config; hindsight above carries only an effectively enabled config. */
  extensions?: RuntimeExtensionsConfig;
}

export function normalizeRuntimeConfig(raw: unknown): RuntimeConfig;
export function parseRuntimeConfig(raw: unknown): ParsedRuntimeConfig;
export function describeModelCatalog(models: Models, defaultModel?: string | null): ModelCatalog;
export function loadRuntimeConfig(file: string): Promise<ParsedRuntimeConfig>;

/** Real UTF-8 SOUL.md at dataRoot/bots/<botId>/SOUL.md; path is relative, revision its SHA-256. */
export interface BotSoul {
  botId: string;
  path: string;
  revision: string;
  text: string;
  status?: 'queued' | 'applied';
}

/** CAS input for setBotSoul and PUT /v1/bots/:botId/soul; text is at most 64 KiB. */
export interface BotSoulUpdate {
  expectedRevision: string;
  text: string;
}

/*
 * Bot management surfaces shared by the manage_bot_skill/manage_bot_learning/
 * manage_bot_installation tools, the collaboration service and the Center
 * bot-scoped routes (POST .../bots/:botId/skills|learning|installations).
 * Action-specific fields stay owned by each service; these inputs mirror the
 * fixed wire shapes rather than arbitrary HTTP.
 */
export type BotSkillAction =
  | 'list' | 'read' | 'create' | 'update' | 'patch' | 'delete' | 'archive' | 'restore'
  | 'pin' | 'lock' | 'adopt';

/** Center skill service input; create/update/patch/adopt save and apply directly without expectedRevision or separate publish. */
export interface BotSkillInput {
  action: BotSkillAction;
  skillId?: string;
  name?: string;
  category?: string;
  skillName?: string;
  newName?: string;
  description?: string;
  /** Map of relative file path to UTF-8 content for create/update; null deletes an extra file on update. */
  files?: Record<string, string | null>;
  path?: string;
  content?: string | null;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
  expectedRevision?: number | null;
  pinned?: boolean;
  locked?: boolean;
  installationId?: string;
  requestId?: string;
}

/** Manage and inspect Bot-learned skills, pin/lock, and lifecycle state. */
export type BotSkillReviewInput =
  | { action: 'list'; includeArchived?: boolean }
  | { action: 'read'; skillId: string; path?: string; expectedRevision?: number }
  | { action: 'pin'; skillId: string; pinned: boolean; expectedRevision?: number; requestId?: string }
  | { action: 'lock'; skillId: string; locked: boolean; expectedRevision?: number; requestId?: string }
  | { action: 'archive' | 'restore'; skillId: string; expectedRevision?: number; requestId?: string };

export type BotLearningAction = 'status' | 'configure' | 'learn' | 'review' | 'curate' | 'cancel';

/** Tool/runtime-level input; Host maps learn/review/curate to the Center start action. */
export interface BotLearningInput {
  action: BotLearningAction;
  jobId?: string;
  focus?: string;
  snapshot?: Record<string, unknown>;
  /** Manual learn only; at most 16 explicit local files/directories or http(s) URLs. */
  sources?: string[];
  /** Null auxiliary refs follow the Bot; other refs must already be usable on its Host. */
  config?: BotLearningSettingsPatch;
  expectedRevision?: number;
  requestId?: string;
}

export type BotInstallationAction =
  | 'inspect' | 'install' | 'update' | 'enable' | 'disable'
  | 'uninstall' | 'operation' | 'deployments' | 'catalog' | 'describe' | 'check' | 'probe';

export type {
  BotInstallationCatalog, BotInstallationDescription, BotInstallationCheck,
  BotLearningSettingsPatch, LearningMemoryStatus, LearningSourceInput, LearningSourceResult,
} from '../center-contract/index.js';

/** Bot-scoped installation input; mutations are CAS/requestId-idempotent operations.
 * catalog needs no installationId; describe/check/probe require it.
 * probe is explicit, read-only and potentially billed; check never performs a network probe.
 */
export interface BotInstallationInput {
  action: BotInstallationAction;
  installationId?: string;
  operationId?: string;
  kind?: 'plugin' | 'mcp' | 'skill';
  /** {type:'npm',spec} | {type:'artifact',artifactRef} | {type:'http',url}; also the artifact update source. */
  source?: Record<string, unknown>;
  target?: 'host' | 'center';
  displayName?: string;
  /** Optional on update; defaults to overwriting the current version when omitted. */
  targetVersion?: string;
  /** Bot-scoped enable may only name the target Bot itself as validation identity. */
  validationBot?: { deviceId: string; botId: string };
  requestId?: string;
}

/** Canonical Host config `runtime.extensions`; legacy `runtime.hindsight` is still accepted. */
export interface HindsightExtensionConfig {
  enabled: boolean;
  /** Copied to a Bot only on its first initialization. */
  defaultEnabled: boolean;
  /** Required when enabled; may be retained while disabled. */
  config?: HindsightOptions;
}

export interface RuntimeExtensionsConfig {
  hindsight?: HindsightExtensionConfig;
}

/** Strict canonical map; undefined input stays undefined (unconfigured). */
export function normalizeRuntimeExtensions(value: unknown): RuntimeExtensionsConfig | undefined;
/** Effective map: explicit extensions win; legacy runtime.hindsight falls back to enabled+default. */
export function resolveRuntimeExtensions(input: {
  extensions?: RuntimeExtensionsConfig;
  hindsight?: HindsightOptions;
}): RuntimeExtensionsConfig;

/** Internal Bot extension row snapshot (legacy schema kept for the persisted retentionFloor). */
export interface BotExtensionState {
  botId: string;
  revision: number;
  extensions: Record<string, unknown>;
  retentionFloor: number;
}

/**
 * Module 7 types: host-owned persistent message ledger (messages.sqlite) on
 * this Host. Local-only storage plus a privileged offline CLI; no network
 * authentication, tunnel, center, LLM call, inference, or wakeup.
 */

/** A Bot member of a scope; members are always Bots, never the human owner. */
export interface MessageMember {
  deviceId: string;
  botId: string;
}

/** Message author: a Bot, or the single human owner (room public messages only). */
export type MessageAuthor =
  | { kind: 'bot'; botId: string }
  | { kind: 'user' };

export interface MessageScope {
  scopeId: string;
  kind: 'dm' | 'room';
  revision: number;
  members: MessageMember[];
  /** Room display name (<=120 chars, trimmed); absent/empty falls back to member join. */
  title?: string;
  /** Room dissolve tombstone (ISO UTC); present only on deleted scopes. */
  deletedAt?: string;
}

export interface PublishMessageInput {
  messageId: string;
  scopeId: string;
  author: MessageAuthor;
  category: 'public' | 'notice' | 'request' | 'reply';
  text: string;
  replyTo?: string | null;
  /** Optional structured body parts carrying inline Center file references (room messages only). */
  bodyParts?: BodyPart[];
}

/** Optional local publication fence; not part of the message envelope or fingerprint. */
export interface MessagePublishGuard {
  /** Origin work scope whose input was observed; may differ from the publication target. */
  scopeId: string;
  /** Non-negative safe integer source localId watermark, not a token count or native EntryId. */
  afterLocalId: number;
}

export interface MessageEnvelope {
  protocolVersion: 1;
  messageId: string;
  sourceDeviceId: string;
  streamId: string;
  sequence: number;
  scopeId: string;
  revision: number;
  author: MessageAuthor;
  category: 'public' | 'notice' | 'request' | 'reply';
  rootId: string;
  replyTo: string | null;
  text: string;
  /** Optional structured body parts carrying inline Center file references (room messages only). */
  bodyParts?: BodyPart[];
  /** Whole canonical scope-revision member list, frozen with the message; not caller-chosen. */
  targets: MessageMember[];
  createdAt: string;
}

export interface MessagePeer {
  deviceId: string;
}

export interface MessageAck {
  protocolVersion: 1;
  messageId: string;
  sourceDeviceId: string;
  recipientDeviceId: string;
  digest: string;
  storedAt: string;
}

export interface StoredMessage {
  localId: number;
  message: MessageEnvelope;
  digest: string;
  storedAt: string;
  /** Unique rootId/replyTo IDs (excluding own root) not yet stored in the same scope, computed at read time. */
  missingRefs: string[];
}

export interface MessageCursor {
  deviceId: string;
  kind: 'history' | 'inbox' | 'outbox';
  key: string;
  afterLocalId: number;
  afterTargetDeviceId?: string;
}

/** Descending scope-history cursor; continues a 'descending' page toward older localIds. */
export interface MessageHistoryBeforeCursor {
  deviceId: string;
  kind: 'history-before';
  key: string;
  beforeLocalId: number;
}

export type MessageHistoryCursor = MessageCursor | MessageHistoryBeforeCursor;

export interface MessagePageOptions {
  limit?: number;
  cursor?: MessageCursor | null;
}

/** scopeHistory only; default order is 'ascending'. */
export interface ScopeHistoryOptions {
  limit?: number;
  cursor?: MessageHistoryCursor | null;
  order?: 'ascending' | 'descending';
}

export interface MessageInboxOptions extends MessagePageOptions {
  /** Filter frozen Bot targets by scope before paging; omission preserves the legacy inbox. */
  scopeId?: string;
}

export interface MessageOutboxOptions extends MessagePageOptions {
  scopeId?: string;
  targetDeviceId?: string;
}

export interface MessageStreamStatus {
  scopeId: string;
  revision: number;
  sourceDeviceId: string;
  streamId: string;
  contiguous: number;
  highest: number;
  gaps: { from: number; to: number }[];
  gapsTruncated: boolean;
}

export interface MessageHistoryPage {
  deviceId: string;
  scopeId: string;
  /** Follow the requested order (default ascending). */
  items: StoredMessage[];
  /** Continues the requested order; 'history-before' variant for descending pages. */
  nextCursor: MessageHistoryCursor | null;
  /** Ascending 'history' cursor at the highest localId returned; null only when no items. */
  tailCursor: MessageCursor | null;
  /** Only streams represented by items on this page. */
  streams: MessageStreamStatus[];
}

export interface MessageInboxItem extends StoredMessage {
  selfEcho: boolean;
}

export interface MessageInboxPage {
  deviceId: string;
  botId: string;
  items: MessageInboxItem[];
  nextCursor: MessageCursor | null;
}

/** Direct counterpart replies to this local Bot's DM request; full immutable messages, not previews. */
export interface MessageRepliesPage {
  botId: string;
  requestMessageId: string;
  scopeId: string;
  items: MessageInboxItem[];
  /** kind:'inbox', key bound to this Bot/request and device; not a normal inbox cursor. */
  nextCursor: MessageCursor | null;
}

export interface MessageOutboxPage {
  deviceId: string;
  items: { targetDeviceId: string; message: MessageEnvelope }[];
  nextCursor: MessageCursor | null;
}

export interface MessageDeliveryStatus {
  messageId: string;
  targets: {
    deviceId: string;
    state: 'stored' | 'pending' | 'acked';
    acknowledgedAt: string | null;
  }[];
}

/**
 * Module 12 types: managed scope metadata (one authority Host creates/updates
 * the membership revision), metadata deliveries, and authenticated replica
 * repair. History is served only to known scope peers at a frozen revision;
 * peer stream observations never imply global completeness or online liveness.
 */

/** Managed scope create input; the store generates the scopeId inside its transaction. */
export interface ScopeCreateInput {
  requestId: string;
  kind: 'room' | 'dm';
  members: MessageMember[];
  /** Optional room display name; omitted fields keep wire defaults. */
  title?: string;
}

/** Managed scope update input; scopeId is a separate argument. */
export interface ScopeUpdateInput {
  requestId: string;
  expectedRevision: number;
  /** Omitted preserves stored members; supplied replaces the whole member list. */
  members?: MessageMember[];
  /** Omitted preserves the stored room title. */
  title?: string;
}

/** Authority-only room dissolve input; scopeId is a separate argument. */
export interface ScopeDeleteInput {
  requestId: string;
  expectedRevision: number;
}

/** Canonical fixed-order record; authorityDeviceId is null only for legacy unmanaged scopes. */
export interface ScopeRecord {
  scope: MessageScope;
  authorityDeviceId: string | null;
}

/**
 * Managed scope state. delivery is present only when this Host is the authority
 * for the current/requested revision AND a local create/update operation exists
 * for that revision; a peer-recovered authority revision has no original
 * operation/delivery rows, so delivery is null even though isAuthority remains
 * true (no receipts are inferred or rebuilt). fullyAcknowledged is metadata
 * receipt only, not model/message completion.
 */
export interface ScopeInfo {
  scope: MessageScope;
  authorityDeviceId: string | null;
  isAuthority: boolean;
  delivery: {
    fullyAcknowledged: boolean;
    targets: {
      deviceId: string;
      state: 'pending' | 'acked';
      acknowledgedAt: string | null;
      lastErrorCode: string | null;
    }[];
  } | null;
  /** Bounded latest-message summary; absent on legacy Hosts. */
  summary?: ScopeMessageSummary;
}

export interface ScopeListCursor {
  deviceId: string;
  afterScopeId: string;
}

export interface ScopeListOptions {
  limit?: number;
  cursor?: ScopeListCursor | null;
}

export interface ScopeListPage {
  deviceId: string;
  items: ScopeInfo[];
  nextCursor: ScopeListCursor | null;
}

/** Scope revision acknowledgement; lowercase SHA-256 hex digest, peer identity supplied separately. */
export interface ScopeAck {
  scopeId: string;
  revision: number;
  digest: string;
}

export interface ScopeOfferCursor {
  scopeId: string;
  revision: number;
  targetDeviceId: string;
}

export interface ScopeOfferOptions {
  limit?: number;
  cursor?: ScopeOfferCursor | null;
}

export interface ScopeOfferPage {
  items: { targetDeviceId: string; record: ScopeRecord; digest: string }[];
  nextCursor: ScopeOfferCursor | null;
}

export interface InventoryCursor {
  deviceId: string;
  requesterDeviceId: string;
  scopeId: string;
  afterSourceDeviceId: string;
  afterStreamId: string;
}

export interface InventoryQuery {
  scopeId: string;
  limit?: number;
  cursor?: InventoryCursor | null;
}

/** Peer-observed stream holdings; contiguous <= count <= highest, never a global completeness guarantee. */
export interface ReplicaStream {
  scopeId: string;
  revision: number;
  sourceDeviceId: string;
  streamId: string;
  contiguous: number;
  highest: number;
  count: number;
}

export interface InventoryPage {
  scopeId: string;
  items: ReplicaStream[];
  nextCursor: InventoryCursor | null;
}

/** Replica history query; pagination is by source sequence, not localId. */
export interface ReplicaHistoryQuery {
  scopeId: string;
  revision: number;
  sourceDeviceId: string;
  afterSequence?: number;
  throughSequence: number;
  limit?: number;
}

/**
 * Authenticated known-peer history page for one frozen revision. Envelopes are
 * canonical and strict-ascending by source sequence; nextAfterSequence is null
 * on empty or exhausted pages and otherwise equals the last returned envelope.
 */
export interface ReplicaHistoryPage {
  record: ScopeRecord;
  sourceDeviceId: string;
  afterSequence: number;
  throughSequence: number;
  items: MessageEnvelope[];
  nextAfterSequence: number | null;
}

/** Missing-range query; no limit field. */
export interface MissingRangeQuery {
  scopeId: string;
  revision: number;
  sourceDeviceId: string;
  afterSequence: number;
  throughSequence: number;
}

export interface MissingRange {
  from: number;
  to: number;
}

export interface ReplicaListCursor {
  deviceId: string;
  scopeId: string;
  afterPeerDeviceId: string;
  afterSourceDeviceId: string;
  afterStreamId: string;
}

export interface ReplicaListOptions {
  limit?: number;
  cursor?: ReplicaListCursor | null;
}

/**
 * Observed peer replica rows; no row means unknown, never inferred complete/offline.
 */
export interface ReplicaListPage {
  deviceId: string;
  scopeId: string;
  items: {
    peerDeviceId: string;
    stream: ReplicaStream;
    observedAt: string;
    lastScannedAt: string | null;
    lastErrorCode: string | null;
  }[];
  nextCursor: ReplicaListCursor | null;
}

/** Atomic replica history import result; nextAfterSequence echoes the imported page. */
export interface ImportReplicaHistoryResult {
  scopeId: string;
  revision: number;
  sourceDeviceId: string;
  imported: number;
  duplicates: number;
  nextAfterSequence: number | null;
}

/** Room-public user message input; author/category/source are injected by the normalizer. */
export interface UserMessageInput {
  messageId: string;
  text: string;
  replyTo?: string | null;
  bodyParts?: BodyPart[];
}

export interface MessageLog {
  readonly deviceId: string;
  readonly dataRoot: string;
  installScope(input: MessageScope): MessageScope;
  getScope(scopeId: string, revision?: number): MessageScope | null;
  listScopes(): MessageScope[];
  /**
   * Bot-only guard: atomically check origin membership; newer targeted non-self events cause STALE_INPUT.
   * Same-ID/fingerprint retries return the stored receipt before DB guard checks.
   * Omit guard for legacy behavior; null is invalid.
   */
  publish(input: PublishMessageInput, guard?: MessagePublishGuard): StoredMessage;
  getMessage(messageId: string): StoredMessage | null;
  receive(
    peer: MessagePeer,
    envelope: MessageEnvelope,
  ): { message: StoredMessage; ack: MessageAck; duplicate: boolean };
  acknowledge(peer: MessagePeer, ack: MessageAck): MessageDeliveryStatus;
  history(scopeId: string, options?: ScopeHistoryOptions): MessageHistoryPage;
  inbox(botId: string, options?: MessageInboxOptions): MessageInboxPage;
  /** Passive, authorized direct replyTo query; default limit 50, maximum 200. */
  replies(botId: string, requestMessageId: string, options?: MessagePageOptions): MessageRepliesPage;
  outbox(options?: MessageOutboxOptions): MessageOutboxPage;
  deliveryStatus(messageId: string): MessageDeliveryStatus;
  streamStatus(scopeId: string, revision: number, sourceDeviceId: string): MessageStreamStatus | null;
  /* Module 12: managed scope and replica facade methods. */
  createScope(input: ScopeCreateInput): ScopeInfo;
  updateScope(scopeId: string, input: ScopeUpdateInput): ScopeInfo;
  /** Latest/requested state; rejects SCOPE_NOT_FOUND when missing, never returns null. */
  getScopeState(scopeId: string, revision?: number): ScopeInfo;
  listScopeStates(options?: ScopeListOptions): ScopeListPage;
  getScopeRecord(scopeId: string, revision?: number): ScopeRecord | null;
  /** Commits the offer and returns the ScopeAck to send back to the peer. */
  acceptScopeOffer(peer: MessagePeer, record: ScopeRecord): ScopeAck;
  acknowledgeScope(peer: MessagePeer, ack: ScopeAck): void;
  recordScopeError(peer: MessagePeer, ack: ScopeAck, code: string): void;
  scopeOffers(options?: ScopeOfferOptions): ScopeOfferPage;
  replicaInventory(peer: MessagePeer, query: InventoryQuery): InventoryPage;
  /** Authenticated known-peer, frozen-revision history page. */
  replicaHistory(peer: MessagePeer, query: ReplicaHistoryQuery): ReplicaHistoryPage;
  nextMissingRange(query: MissingRangeQuery): MissingRange | null;
  listScopeReplicas(scopeId: string, options?: ReplicaListOptions): ReplicaListPage;
  listReplicaPeers(scopeId: string): string[];
  recordReplicaInventory(peer: MessagePeer, query: InventoryQuery, page: InventoryPage): void;
  importReplicaHistory(peer: MessagePeer, query: ReplicaHistoryQuery, page: ReplicaHistoryPage): ImportReplicaHistoryResult;
  /** code null or a stable uppercase/underscore code; records a requested-interval scan only. */
  recordReplicaScan(peer: MessagePeer, query: ReplicaHistoryQuery, code?: string | null): void;
  close(): void;
}

export function openMessageLog(options: { dataRoot: string }): MessageLog;

/**
 * Module 8 types: authenticated device relay + Host message delivery. The
 * centre stores device registration only (relay.sqlite); delivery reuses the
 * module 7 durable outbox. MessageDeliveryStatus above remains the module 7
 * ledger DTO; DeliveryPumpStatus is separate volatile diagnostics.
 */

export interface RelayDevice {
  deviceId: string;
  credentialVersion: number;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
  displayName: string | null;
  platform: string | null;
}

export interface RelayListActiveOptions {
  limit?: number;
  cursor?: { afterDeviceId: string } | null;
}

export interface RelayListActivePage {
  items: RelayDevice[];
  nextCursor: { afterDeviceId: string } | null;
}

export interface RelayRegistryInput {
  deviceId: string;
  token: string;
}

export interface RelayRegistry {
  readonly dataRoot: string;
  register(input: RelayRegistryInput & { displayName?: string }): RelayDevice;
  rotate(input: RelayRegistryInput): RelayDevice;
  revoke(deviceId: string): RelayDevice;
  rename(deviceId: string, displayName: string): RelayDevice;
  updateMetadata(deviceId: string, metadata: { displayName?: string; platform?: string }): RelayDevice;
  get(deviceId: string): RelayDevice | null;
  list(): RelayDevice[];
  /** Active registrations only, keyset-paged by UTF-8 BINARY deviceId. */
  listActive(options?: RelayListActiveOptions): RelayListActivePage;
  authenticate(deviceId: string, token: string): RelayDevice | null;
  close(): void;
}

export function openRelayRegistry(options: { dataRoot: string }): RelayRegistry;

export interface RelayServerStatus {
  onlineDeviceIds: string[];
  pendingConnections: number;
}

export interface OpenRelayServerOptions {
  dataRoot: string;
  port?: number;
  listenHost?: string;
  tls?: { cert: string; key: string };
  /** Standalone non-loopback plaintext requires an explicit TLS proxy. */
  tlsTermination?: 'proxy';
  onHostDisconnect?: (deviceId: string) => void;
}

export type RelayInternalLiveDataFrame =
  | BotLiveSnapshot
  | (BotLiveUpdate & { baseSequence: number });

export type RelayInternalLiveEndFrame =
  | RemoteLiveEnd
  | { type: 'end'; reason: 'error'; code: string };

export interface RelayInternalLiveWatch {
  readonly watchId: string;
  cancel(): void;
}

export interface RelayServer {
  readonly url: string | null;
  readonly httpServer?: import('node:http').Server;
  getStatus(): RelayServerStatus;
  getOnlineHosts?(): Map<string, { controlProtocol: 0 | 1 | 2; scopeProtocol: 0 | 1; sessionSeq: number }>;
  onDirectoryChange?(listener: (event: { kind: 'host-online' | 'host-offline' | 'host-replaced' | 'device-renamed'; deviceId: string }) => void): () => void;
  call<K extends keyof RemoteControlMethodMap>(
    clientDeviceId: string,
    targetDeviceId: string,
    method: K,
    params: RemoteControlMethodMap[K]['params'],
  ): Promise<RemoteControlMethodMap[K]['result']>;
  live(
    clientDeviceId: string,
    targetDeviceId: string,
    target: { kind: 'primary'; botId: string; googleApproval?: true },
    handlers: {
      onFrame: (frame: RelayInternalLiveDataFrame) => boolean | void;
      onEnd: (frame: RelayInternalLiveEndFrame) => void;
    },
  ): RelayInternalLiveWatch;
  close(): Promise<void>;
}

export function openRelayServer(options: OpenRelayServerOptions): Promise<RelayServer>;

export interface DeliveryPumpProblem {
  code: string;
  targetDeviceId: string | null;
  messageId: string | null;
  at: string;
}

export interface DeliveryPumpStatus {
  inFlight: number;
  lastProblem: DeliveryPumpProblem | null;
}

export type DeviceLinkPhase = 'connecting' | 'online' | 'backoff' | 'blocked' | 'closed';

export interface ScopeDeliveryStatus {
  online: boolean;
  inFlight: number;
  /** Transient diagnostics; scopeId/targetDeviceId are null on general storage failure; no timestamp field. */
  lastProblem: { scopeId: string | null; targetDeviceId: string | null; code: string } | null;
}

export interface ReplicaSyncStatus {
  online: boolean;
  inFlight: number;
  activePairs: number;
  /** Transient diagnostics; scopeId/peerDeviceId are null on general storage failure; no timestamp field. */
  lastProblem: { scopeId: string | null; peerDeviceId: string | null; code: string } | null;
}

export interface DeviceLinkStatus {
  deviceId: string;
  phase: DeviceLinkPhase;
  attempt: number;
  lastError: string | null;
  delivery: DeliveryPumpStatus;
  scopeDelivery: ScopeDeliveryStatus;
  replicaSync: ReplicaSyncStatus;
}

export interface OpenDeviceLinkOptions {
  displayName?: string;
  platform?: string;
  dataRoot: string;
  url: string;
  token: string;
  ca?: string;
  /** Optional local loopback Control API pair; when set, hello carries role:'host',controlProtocol:2 and the ready echo must carry controlProtocol:2. */
  control?: { url: string; token: string };
  onStatus?: (status: DeviceLinkStatus) => void;
}

export interface DeviceLink {
  readonly deviceId: string;
  getStatus(): DeviceLinkStatus;
  wake(): void;
  close(): Promise<void>;
}

export function openDeviceLink(options: OpenDeviceLinkOptions): Promise<DeviceLink>;

/**
 * Module 9 types: authenticated remote Host JSON control over the module 8
 * relay. The Node client opens an explicit 'client' role connection; the
 * target Host remains the sole authority for Bot cwd/create, inference,
 * tools and history. Module 14 extends the fixed v1 ten with the v2 additions
 * (work-context, scope, memory, model catalog); the managed-extension/SOUL
 * methods and the unified Shower six are additive v2 on the same table.
 */

export type RemoteControlOutcome = 'not-sent' | 'unconfirmed' | 'responded';

/**
 * Fixed JSON method table: the legacy v1 ten plus additive v2 methods (see
 * CONTROL_METHODS in remote-control-protocol.js for the authoritative list and
 * count); params/results reuse the DTOs above.
 */
export interface VaultStatus {
  initialized: boolean;
  locked: boolean;
  revision: number;
  expiresAt: string | null;
  /** Missing on results produced before external-source support; treat as 'local'. */
  source?: ExternalVaultSource;
  external?: ExternalVaultStatus;
}
export interface ExternalVaultItemRef {
  secretRef: string;
  label: string;
  username: string;
}
export type ExternalVaultControlInput =
  | { action: 'status' | 'check' | 'logout' | 'lock' | 'sync' | 'list' }
  | { action: 'configure'; expectedRevision: number; source: ExternalVaultSource; serverUrl?: string; email?: string }
  | { action: 'unlock'; masterPassword: string; expectedEpoch: string }
  | { action: 'setGrants'; expectedRevision: number; secretRef: string; allowedBots: ExternalVaultGrant[] };
/** Host list/check replies are object literals assignable to Record<string, unknown>, unlike open interfaces. */
export type ExternalVaultControlResult =
  | ExternalVaultStatus
  | Omit<ExternalVaultListResult, never>
  | Omit<ExternalVaultCheckResult, never>;
export interface VaultItemMeta {
  secretRef: string;
  label: string;
  username: string;
  allowedBotIds: string[];
  createdAt: string;
  updatedAt: string;
}
export interface VaultItemInput {
  secretRef?: string;
  label: string;
  username?: string;
  /** Omit only when editing to preserve the existing password. */
  password?: string;
  allowedBotIds: string[];
}
export type VaultControlInput =
  | { action: 'status' | 'lock' | 'list' }
  | { action: 'initialize' | 'unlock'; masterPassword: string }
  | { action: 'respondUnlock'; requestId: string; masterPassword: string; cancelled?: false }
  | { action: 'respondUnlock'; requestId: string; cancelled: true; masterPassword?: never }
  | { action: 'save'; expectedRevision: number; item: VaultItemInput }
  | { action: 'delete'; expectedRevision: number; secretRef: string }
  | { action: 'changePassword'; masterPassword: string; newMasterPassword: string }
  | { action: 'external'; input: ExternalVaultControlInput };
export type VaultControlResult = VaultStatus
  | { requestId: string; status: 'unlocked' | 'cancelled' }
  | { revision: number; items: VaultItemMeta[] }
  | { revision: number; item: VaultItemMeta }
  | { revision: number }
  | ExternalVaultControlResult;

export type BrowserControlAction =
  | 'status'
  | 'open'
  | 'navigate'
  | 'back'
  | 'forward'
  | 'reload'
  | 'select'
  | 'closeTab'
  | 'frame'
  | 'nativeGrant'
  | 'nativeDismiss'
  | 'takeover'
  | 'input'
  | 'handback'
  | 'release';

export type BrowserControlInputEvent =
  | { kind: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; count?: 1 | 2; modifiers?: string[] }
  | { kind: 'text'; text: string }
  | { kind: 'key'; key: string; modifiers?: string[] }
  | { kind: 'wheel'; x?: number; y?: number; deltaX?: number; deltaY?: number; modifiers?: string[] };

export interface BrowserControlInput {
  action: BrowserControlAction;
  botId: string;
  scopeId?: string;
  pageId?: string;
  sessionId?: string;
  stream?: true;
  lease?: string;
  revision?: number;
  frameSeq?: number;
  afterSeq?: number;
  waitMs?: number;
  format?: 'png' | 'jpeg' | 'webp';
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
  quality?: number;
  url?: string;
  placement?: 'server';
  holderLabel?: string;
  force?: boolean;
  preempt?: boolean;
  shared?: boolean;
  resume?: boolean;
  ignoreCache?: boolean;
  event?: BrowserControlInputEvent;
}

export interface BrowserTabSummary {
  id: string;
  title: string;
  url: string;
}

export interface BrowserControlStatusResult {
  available: boolean;
  reason?: string;
  canStreamInteract: boolean;
  supportsSharedInput?: boolean;
  sharedInput?: boolean;
  nativePresentation?: boolean;
  renderPlacement?: 'client' | 'server';
  rendererId?: string;
  phase: 'bot' | 'taking' | 'human' | 'held';
  sessionId?: string | null;
  pageId?: string | null;
  revision: number;
  tabs: BrowserTabSummary[];
  holderLabel?: string | null;
  lease?: string | null;
  [key: string]: unknown;
}

export interface BrowserControlFrameResult {
  seq: number;
  captureSeq?: number;
  mimeType: string;
  data: string;
  width: number;
  height: number;
  revision: number;
  pageId: string;
  [key: string]: unknown;
}

export type BrowserControlResult =
  | BrowserControlStatusResult
  | BrowserControlFrameResult
  | Record<string, unknown>;

export type GoogleSetupControlAction = 'status' | 'start' | 'syncConsole' | 'advance' | 'cancel';

export interface GoogleSetupControlPayload {
  action: GoogleSetupControlAction;
  runId?: string;
  url?: string;
  step?: GoogleSetupStep;
  projectId?: string;
  services?: GoogleSetupServiceChoice[];
  replaceClient?: boolean;
  account?: string;
  keyMissedReason?: string;
}

export interface GoogleSetupControlInput extends GoogleSetupControlPayload {
  botId: string;
}

export interface GoogleSetupRunStateRecord {
  id: string;
  botId: string;
  state: GoogleSetupRunState;
  step: GoogleSetupStep;
  steps: Record<GoogleSetupStep, GoogleSetupStepStatus>;
  services: GoogleSetupServiceChoice[];
  projectId: string | null;
  account: string | null;
  replaceClient: boolean;
  signInRefused: boolean;
  keyMissed: string | null;
  baselineClientSavedAt: string | number | null;
  startedAt: number;
  updatedAt: number;
  revision: number;
}

export interface GoogleSetupStepUrls {
  project: string;
  apis: string;
  auth_platform: string;
  audience: string;
  client: string;
}

export interface GoogleSetupBrandingLinks {
  origin: string;
  isHttps: boolean;
  homePage: string;
  privacyPolicy: string;
  authorizedDomain: string;
  redirectUri: string;
}

export interface GoogleSetupCenterClientStatus {
  configured: boolean;
  clientId?: string;
  projectId?: string;
  redirectUri?: string;
  savedAt?: string | number;
  invalid: boolean;
}

export interface GoogleSetupServiceReadiness {
  service: 'gmail' | 'calendar' | 'drive' | 'docs' | 'sheets' | 'contacts';
  state: 'ready' | 'needs-permission' | 'api-disabled' | 'blocked-by-admin' | 'invalid-client' | 'error';
  detail?: string;
  enableUrl?: string;
}

export interface GoogleSetupAccountView {
  id: string;
  email: string;
  status: 'connected' | 'reconnect';
  choices: GoogleSetupServiceChoice[];
  services: GoogleSetupServiceReadiness[];
}

export interface GoogleSetupControlResult {
  run: GoogleSetupRunStateRecord | null;
  center: {
    reachable: boolean;
    client: GoogleSetupCenterClientStatus;
    accounts: GoogleSetupAccountView[];
  };
  stepUrls: GoogleSetupStepUrls;
  brandingLinks: GoogleSetupBrandingLinks | null;
}

export type GoogleApprovalResponseInput = { challengeId: string } & (
  | { choice: string; cancelled?: never }
  | { cancelled: true; choice?: never }
);

/** ACK only: the tool run, not the control request, submits the decision to Google. */
export interface GoogleApprovalResponseReceipt {
  ok: true;
  challengeId: string;
  status: 'accepted';
}

export interface RemoteControlMethodMap {
  vaultControl: { params: VaultControlInput; result: VaultControlResult };
  browserControl: { params: BrowserControlInput; result: BrowserControlResult };
  googleSetupControl: { params: GoogleSetupControlInput; result: GoogleSetupControlResult };
  respondGoogleApproval: { params: GoogleApprovalResponseInput; result: GoogleApprovalResponseReceipt };
  manageTasks: { params: TaskActionInput; result: Record<string, unknown> };
  getHostInfo: { params: Record<string, never>; result: ControlHostInfo };
  getServiceStatus: { params: Record<string, never>; result: HostServiceStatus };
  listBots: { params: Record<string, never>; result: BotRecord[] };
  createBot: { params: CreateBotInput; result: BotRecord };
  updateBotProfile: { params: UpdateBotProfileInput; result: BotRecord };
  setBotComputerUseMode: { params: SetBotComputerUseModeInput; result: BotRecord };
  setPrimaryBot: { params: { botId: string }; result: BotRecord };
  archiveBot: { params: { botId: string }; result: BotRecord };
  unarchiveBot: { params: { botId: string }; result: BotRecord };
  deleteBot: { params: { botId: string }; result: DeleteBotResult };
  getBot: { params: { botId: string }; result: BotRecord };
  findByRequest: { params: { requestId: string }; result: BotRecord };
  submit: { params: { botId: string; requestId: string; text: string; attachments?: string[]; delivery?: TurnDeliveryMode; bodyParts?: BodyPart[] }; result: PrimarySubmission };
  getSubmission: { params: { botId: string; requestId: string }; result: PrimarySubmission };
  history: { params: HistoryOptions & { botId: string }; result: HistoryPage };
  getBotBoard: { params: BotBoardParams; result: BotBoardSnapshot };
  reviewBotSkills: { params: { botId: string; input: BotSkillReviewInput }; result: Record<string, unknown> };
  clearHistory: { params: { botId: string }; result: ClearHistoryResult };
  compact: { params: { botId: string }; result: CompactResult };
  assertModelSelectionAllowed: { params: { botId: string; modelRef: string | null }; result: { botId: string; allowed: true } };
  abort: { params: { botId: string }; result: AbortBotResult };
  withdrawQueued: { params: { botId: string; requestId?: string }; result: WithdrawQueuedResult };
  steerQueued: { params: { botId: string; requestId: string }; result: SteerQueuedResult };
  editMessage: { params: { botId: string; entryId: number; requestId: string; text: string; attachments?: string[]; bodyParts?: BodyPart[] }; result: PrimarySubmission };
  contextStatus: { params: { botId: string }; result: ContextStatus };
  /* Module 14 v2 additions; memory wire params are always {botId,input}. */
  getModelCatalog: { params: Record<string, never>; result: ModelCatalog };
  getWorkContext: { params: { botId: string; scopeId: string }; result: WorkContextRecord };
  syncWorkContext: { params: { botId: string; scopeId: string; input?: WorkSyncOptions }; result: WorkSyncResult };
  workHistory: { params: { botId: string; scopeId: string; limit?: number; cursor?: WorkHistoryCursor | null; googleApproval?: boolean }; result: WorkHistoryPage };
  workContextStatus: { params: { botId: string; scopeId: string }; result: WorkContextStatus };
  getWorkActivity: { params: { botId: string; scopeId: string }; result: WorkActivity };
  stopWork: { params: { botId: string; scopeId: string }; result: WorkActivity };
  resumeWork: { params: { botId: string; scopeId: string }; result: WorkActivity };
  listScopeStates: { params: { limit?: number; cursor?: ScopeListCursor | null }; result: ScopeListPage };
  createScope: { params: { input: ScopeCreateInput }; result: ScopeInfo };
  getScopeState: { params: { scopeId: string }; result: ScopeInfo };
  updateScope: { params: { scopeId: string; input: ScopeUpdateInput }; result: ScopeInfo };
  deleteScope: { params: { scopeId: string; input: ScopeDeleteInput }; result: ScopeInfo };
  publishUserMessage: { params: { scopeId: string; input: UserMessageInput }; result: StoredMessage };
  listScopeReplicas: { params: { scopeId: string; limit?: number; cursor?: ReplicaListCursor | null }; result: ReplicaListPage };
  scopeHistory: { params: { scopeId: string; limit?: number; cursor?: MessageHistoryCursor | null; order?: 'ascending' | 'descending' }; result: MessageHistoryPage };
  getScopeMessage: { params: { scopeId: string; messageId: string }; result: StoredMessage };
  getScopeMessageDelivery: { params: { scopeId: string; messageId: string }; result: MessageDeliveryStatus };
  memoryStatus: { params: { botId: string; input?: MemoryStatusInput }; result: MemoryStatus };
  recallMemory: { params: { botId: string; input: MemoryQueryInput }; result: MemoryRecallResult };
  reflectMemory: { params: { botId: string; input: MemoryQueryInput }; result: MemoryReflectResult };
  retainMemory: { params: { botId: string; input: MemoryRetainInput }; result: MemoryRetainReceipt };
  getMemory: { params: { botId: string; input: MemoryLookupInput }; result: MemoryGetResult };
  getMemorySource: { params: { botId: string; input: MemorySourceInput }; result: MemorySourceResult };
  correctMemory: { params: { botId: string; input: MemoryCorrectionInput }; result: MemoryCorrectionReceipt };
  retryMemory: { params: { botId: string; input: MemoryRetryInput }; result: MemoryReceipt };
  /* Per-Bot SOUL; setters are CAS and never replayed. */
  getBotSoul: { params: { botId: string }; result: BotSoul };
  setBotSoul: { params: { botId: string; input: BotSoulUpdate }; result: BotSoul };
  /* Unified Shower: same names/shapes on every platform; no platform handles or credentials. */
  getShowerStatus: { params: { botId: string; scopeId?: string }; result: ShowerSession };
  createShowerSession: {
    params: { botId: string; scopeId?: string; input?: ShowerCreateOptions };
    result: ShowerSession;
  };
  getShowerFrame: {
    params: { botId: string; scopeId?: string; sessionId: string; limits?: ShowerFrameLimits };
    result: ShowerFrame;
  };
  sendShowerInput: {
    params: { botId: string; scopeId?: string; sessionId: string; input: ShowerInput; viewId?: string };
    result: Record<string, unknown>;
  };
  takeoverShower: { params: { botId: string; scopeId?: string; sessionId: string; viewId?: string }; result: ShowerSession };
  releaseShowerSession: {
    params: { botId: string; scopeId?: string; sessionId: string };
    result: Record<string, unknown>;
  };
  scheduleTask: { params: { botId: string; input: Record<string, unknown> }; result: Record<string, unknown> };
  /* Image attachments: upload is per-Bot and content-addressed; read returns metadata + base64 data. */
  uploadAttachment: { params: AttachmentUploadInput & { botId: string }; result: ImageAttachment };
  getAttachment: { params: { botId: string; attachmentId: string }; result: ImageAttachmentData };
  putBotFileChunk: { params: BotFileChunkInput & { botId: string }; result: BotFileReceipt };
  validateCenterProvider: { params: CenterProviderProbe; result: ProviderCheckResult };
  discoverCenterProviderModels: { params: CenterProviderProbe; result: DiscoveryResult };
  callCapabilityAction: { params: CenterActionCall; result: ActionResult };
  discoverProviderModels: {
    params: {
      input: {
        baseUrl?: string;
        apiKey?: string;
        apiKeyEnv?: string;
        api?: string;
        syncEnvOnly?: boolean;
      };
    };
    result: {
      models: { id: string; name: string; reasoning: boolean; contextWindow: number }[];
    };
  };
}

export interface OpenRemoteControlOptions {
  deviceId: string;
  url: string;
  token: string;
  ca?: string;
  /** Startup AbortSignal; applies only until open() resolves. */
  signal?: AbortSignal;
  /** Called once after an established connection ends unexpectedly. */
  onClose?: (error: RemoteControlError) => void;
}

export interface DevicesDirectoryItem {
  deviceId: string;
  displayName: string;
  platform?: string;
  online: boolean;
  controlProtocol: 0 | 1 | 2;
  scopeProtocol: 0 | 1;
}

export interface BotDirectoryEntry extends BotRecord {
  avatar?: BotAvatar | null;
  avatarRevision?: number;
  /** Center CAS revision for the authoritative cwd; absent on legacy centers/local-only records. */
  cwdRevision?: number;
  resolvedModel?: ResolvedModelSummary;
  deviceName: string;
  platform?: string;
  online: boolean;
}

export interface BotDirectorySnapshot {
  devices: DevicesDirectoryItem[];
  bots: BotDirectoryEntry[];
  errors: Array<{ deviceId: string; code: string; message?: string }>;
  /** Present and `'push'` only when the active Center relay session confirmed `bot-directory-changed`. */
  changeFeed?: 'push';
}

export function collectBotDirectory(options: {
  listDevices(options: { limit?: number; cursor?: { afterDeviceId: string } | null }): Promise<DevicesDirectoryPage>;
  listBots(deviceId: string): Promise<BotRecord[]>;
}): Promise<BotDirectorySnapshot>;

export interface DevicesDirectoryPage {
  items: DevicesDirectoryItem[];
  nextCursor: { afterDeviceId: string } | null;
}

export interface ScopesLiveTarget {
  kind: 'scopes';
  scopeKind?: ScopeKind;
  scopeId?: string;
}

export type LiveTarget =
  | { kind: 'primary'; botId: string; googleApproval?: true }
  | { kind: 'work'; botId: string; scopeId: string; googleApproval?: true }
  | ShowerLiveTarget
  | BrowserLiveTarget
  | ScopesLiveTarget;

export interface ShowerLiveTarget {
  kind: 'shower';
  botId: string;
  sessionId: string;
  viewId: string;
  codec: 'h264' | 'jpeg';
  fps: number;
}

export type ShowerStreamEvent =
  | Extract<ShowerInput, { type: 'pointer' | 'scroll' | 'key' | 'text' }>
  | { type: 'video'; fps?: number; jpeg?: boolean; refresh?: boolean };

export interface ShowerLiveFrame {
  type: 'shower-frame';
  frame: {
    sessionId: string; seq: number; codec: 'h264' | 'jpeg'; key: boolean; pts?: number;
    width: number; height: number; imageWidth: number; imageHeight: number;
    data: string;
  };
}

export interface BrowserLiveTarget {
  kind: 'browser';
  botId: string;
  pageId: string;
  sessionId: string;
  lease?: string;
}

export interface BrowserLiveFrame {
  type: 'browser-frame';
  frame: BrowserControlFrameResult;
}

/**
 * Remote live snapshot: strictly a primary snapshot (no scopeId, non-null
 * conversationId) or a work snapshot; an illegal primary-null blend is never
 * representable. The primary arm is discriminated by the absence of scopeId
 * (scopeId?: never), so consumers can branch on the presence of scopeId.
 */
export type RemoteLiveSnapshot = (BotLiveSnapshot & { scopeId?: never }) | WorkLiveSnapshot;

export interface RemoteLiveEnd {
  type: 'end';
  reason: BotWatchEndReason;
}

export interface RemoteControl {
  readonly deviceId: string;
  call<K extends keyof RemoteControlMethodMap>(
    targetDeviceId: string,
    method: K,
    params: RemoteControlMethodMap[K]['params'],
    options?: { signal?: AbortSignal },
  ): Promise<RemoteControlMethodMap[K]['result']>;
  googleSetupControl?(
    targetDeviceId: string,
    botId: string,
    input: GoogleSetupControlPayload,
    options?: { signal?: AbortSignal },
  ): Promise<GoogleSetupControlResult>;
  googleSetupControl?(
    targetDeviceId: string,
    input: GoogleSetupControlInput,
    options?: { signal?: AbortSignal },
  ): Promise<GoogleSetupControlResult>;
  /** Active device directory over the same authenticated relay connection; reads only. */
  listDevices(options?: { limit?: number; cursor?: { afterDeviceId: string } | null; signal?: AbortSignal }): Promise<DevicesDirectoryPage>;
  renameDevice(input: { deviceId: string; displayName: string }, options?: { signal?: AbortSignal }): Promise<DevicesDirectoryItem>;
  /**
   * Live preview subscription; error ends throw RemoteControlError instead of being yielded.
   * With `deltas: true` a primary watch over a primary-delta-v1 route yields BotLiveUpdate
   * field replacements after the first snapshot (slow consumers get merged updates); without
   * it, every frame is expanded to a full snapshot as before.
   */
  live(
    targetDeviceId: string,
    target: { kind: 'primary'; botId: string },
    options: { signal?: AbortSignal; deltas: true },
  ): AsyncIterable<RemoteLiveSnapshot | BotLiveUpdate | RemoteLiveEnd>;
  live(targetDeviceId: string, target: Exclude<LiveTarget, ShowerLiveTarget | BrowserLiveTarget | ScopesLiveTarget>, options?: { signal?: AbortSignal; deltas?: false }): AsyncIterable<RemoteLiveSnapshot | RemoteLiveEnd>;
  live(targetDeviceId: string, target: ShowerLiveTarget, options?: { signal?: AbortSignal }):
    AsyncIterable<ShowerLiveFrame | { type: 'shower-input-error'; code: string } | RemoteLiveEnd> & { send(event: ShowerStreamEvent): void };
  live(targetDeviceId: string, target: BrowserLiveTarget, options?: { signal?: AbortSignal }): AsyncIterable<BrowserLiveFrame | RemoteLiveEnd>;
  live(targetDeviceId: string, target: ScopesLiveTarget, options?: { signal?: AbortSignal }): AsyncIterable<ScopeDirectorySnapshotFrame | ScopeDirectoryUpdateFrame | RemoteLiveEnd>;
  live(targetDeviceId: string, target: LiveTarget, options?: { signal?: AbortSignal }): AsyncIterable<RemoteLiveSnapshot | BrowserLiveFrame | ShowerLiveFrame | ScopeDirectorySnapshotFrame | ScopeDirectoryUpdateFrame | RemoteLiveEnd>;
  close(): void;
}

export function openRemoteControl(options: OpenRemoteControlOptions): Promise<RemoteControl>;

export class RemoteControlError extends Error {
  constructor(code: string, outcome: RemoteControlOutcome);
  readonly code: string;
  readonly outcome: RemoteControlOutcome;
}

export interface LocalControlAdapterOptions {
  /** Loopback HTTP base URL (http://127.0.0.1 or http://[::1], path /). */
  url: string;
  /** Opaque URL-safe bearer token (32-512 chars). */
  token: string;
}

export interface LocalControlAdapterCallOptions {
  signal?: AbortSignal;
}

export interface LocalControlAdapter {
  <K extends keyof RemoteControlMethodMap>(
    expectedDeviceId: string,
    method: K,
    params?: RemoteControlMethodMap[K]['params'],
    options?: LocalControlAdapterCallOptions,
  ): Promise<RemoteControlMethodMap[K]['result']>;
  live(
    expectedDeviceId: string,
    target: LiveTarget,
    options?: LocalControlAdapterCallOptions,
  ): AsyncIterable<BotLiveFrame | WorkLiveFrame | BrowserLiveFrame | ShowerLiveFrame>;
  getHostInfo(options?: LocalControlAdapterCallOptions): Promise<ControlHostInfo>;
  getSettings(expectedDeviceId: string, options?: LocalControlAdapterCallOptions): Promise<LocalSettingsSnapshot>;
  setSettings(
    expectedDeviceId: string,
    input: SettingsUpdate,
    options?: LocalControlAdapterCallOptions,
  ): Promise<LocalSettingsSnapshot>;
  getServiceStatus(expectedDeviceId: string, options?: LocalControlAdapterCallOptions): Promise<HostServiceStatus>;
}

/**
 * Module 14 types: client-side pending outbox for fixed business operations.
 */

export type PendingState = 'pending' | 'sending' | 'unconfirmed' | 'accepted' | 'rejected';

export type PendingBusinessKey =
  | { kind: 'primary'; targetDeviceId: string; botId: string; requestId: string }
  | { kind: 'room'; targetDeviceId: string; scopeId: string; messageId: string };

export type PendingEnqueueInput =
  | {
      kind: 'primary';
      targetDeviceId: string;
      botId: string;
      requestId: string;
      /** Blank text is allowed only together with a non-empty attachments list or Center file refs in bodyParts. */
      text: string;
      /** Ordered previously-uploaded image attachment IDs (lowercase hex SHA-256), at most 16. */
      attachments?: string[];
      delivery?: TurnDeliveryMode;
      bodyParts?: BodyPart[];
    }
  | {
      kind: 'room';
      targetDeviceId: string;
      scopeId: string;
      messageId: string;
      text: string;
      replyTo?: string | null;
      bodyParts?: BodyPart[];
    };

export interface PendingRecordBase {
  id: string;
  deviceId: string;
  targetDeviceId: string;
  text: string;
  bodyParts?: BodyPart[];
  state: PendingState;
  receipt: Record<string, unknown> | null;
  lastError: { code: string; outcome: RemoteControlOutcome } | null;
  createdAt: string;
  updatedAt: string;
}

export type PendingRecord =
  | (PendingRecordBase & { kind: 'primary'; botId: string; requestId: string; attachments?: string[]; delivery?: TurnDeliveryMode })
  | (PendingRecordBase & { kind: 'room'; scopeId: string; messageId: string; replyTo: string | null });

export interface PendingCursor {
  deviceId: string;
  state: PendingState | null;
  afterId: string;
}

export interface PendingListOptions {
  state?: PendingState | null;
  limit?: number;
  cursor?: PendingCursor | null;
}

export interface PendingListPage {
  items: PendingRecord[];
  nextCursor: PendingCursor | null;
}

/** Fixed injected transport: four business operations only, never an arbitrary proxy. */
export interface PendingCall {
  (targetDeviceId: string, method: 'submit', params: { botId: string; requestId: string; text: string; attachments?: string[]; delivery?: TurnDeliveryMode; bodyParts?: BodyPart[] }, options?: { signal?: AbortSignal }): Promise<PrimarySubmission>;
  (targetDeviceId: string, method: 'getSubmission', params: { botId: string; requestId: string }, options?: { signal?: AbortSignal }): Promise<PrimarySubmission | null>;
  (targetDeviceId: string, method: 'publishUserMessage', params: { scopeId: string; input: UserMessageInput }, options?: { signal?: AbortSignal }): Promise<StoredMessage>;
  (targetDeviceId: string, method: 'getScopeMessage', params: { scopeId: string; messageId: string }, options?: { signal?: AbortSignal }): Promise<StoredMessage | null>;
}

export interface PendingClient {
  enqueue(input: PendingEnqueueInput): Promise<PendingRecord>;
  get(id: string): Promise<PendingRecord | null>;
  getByKey(key: PendingBusinessKey): Promise<PendingRecord | null>;
  list(options?: PendingListOptions): Promise<PendingListPage>;
  send(id: string, options?: { signal?: AbortSignal }): Promise<PendingRecord>;
  reconcile(id: string, options?: { signal?: AbortSignal }): Promise<PendingRecord>;
  /** Locally withdraw a queued record only; never aborts or stops remote Host work. */
  cancel(id: string): Promise<PendingRecord>;
  close(): Promise<void>;
}

export function openPendingClient(options: { dataRoot: string; deviceId: string; call: PendingCall }): PendingClient;
