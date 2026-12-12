import { terminalPendingRejection } from '../../../host-core/pending-record-state.js';
import { sameBrokerTarget } from '../../../web/src/connection/identity.ts';
import { confirmFoundCreateBot } from '../../../web/src/connection/pendingRecords.ts';
// Bot 私聊 lane（desktop/web）：Hub 列表栏 + 主对话舞台 + 右侧工作台抽屉。
// 设计依据 desktop-gui-fresh-argon-design §5.2/§5.3/§5.4；
// 全部请求仍走既有 useChatComposer / pending_enqueue / pending_send / observe 路径，
// 保留显式发送、结果未确认锁与离线只读语义。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode, RefObject } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Archive,
  ArrowLeft,
  Check,
  ChevronRight,
  Clock,
  Cpu,
  FileText,
  Globe,
  History,
  Image as ImageIcon,
  LockKeyhole,
  MessageSquare,
  MessagesSquare,
  Monitor,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  PinOff,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Rows3,
  Search,
  Settings,
  Sparkles,
  Square,
  Trash2,
  Upload,
  User,
  Users,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import {
  IMAGE_MAX_COUNT,
  IMAGE_MAX_TOTAL_BYTES,
  ImageAttachmentThumb,
  attachmentFileName,
  attachmentIdOf,
  normalizeImageFile,
  pickImagesFromInput,
  type AttachmentFetcher,
  type ImageAttachmentData,
  type PickedImageSource,
} from '../../../web/src/imageAttachments';
import type { ImageAttachment } from '../../../host-core/index.js';
import type { DesktopIdentity, DesktopImagePickSource, DesktopPanelApi } from './types';
import {
  decideImagePasteAction,
  isDesktopLinuxPlatform,
  pickedImagesToFiles,
} from './imagePaste';
import type { DesktopObservationEvent } from './types';
import { ErrorNotice, useText } from '../../../web/src/ui';
import {
  ActionBar,
  ConditionDock,
  ConfirmDialog,
  InlineBanner,
  PopoverMenu,
  Select,
  type ConditionDockItem,
  type PopoverMenuItem,
} from '../../../web/src/components/ui';
import { hasOpenFloatingPopover, isEventInsideFloatingUi } from '../../../web/src/components/ui/Overlay';
import { BotReadScope } from '../../../web/src/botReadScope';
import { deleteBotAndVerify, hasAntigravityHistory } from '../../../web/src/botOperations';
import { SendButtonIcon } from '../../../web/src/SendButtonIcon';
import { useReceiptRecovery } from '../../../web/src/useReceiptRecovery';
import type {
  BotLiveState,
  BotDirectoryEntry,
  BotRecord,
  ClearHistoryResult,
  ContextStatus,
  MessageMember,
  CompactResult,
  DevicesDirectoryItem,
  PendingCursor,
  PendingListPage,
  PendingRecord,
  RemoteControlMethodMap,
  ScopeInfo,
  TurnDeliveryMode,
} from '../../../host-core/index.js';
import { isTargetOfflineError, toError } from './api';
import { useChatComposer } from './chatComposer';
import { composerReceiptIdentityCurrent, matchesAwaitingAdmission, matchesComposerSubmission } from '../../../web/src/connection/composerReceipt.ts';
import { settleComposerAttempt } from './chatComposerDelivery';
import {
  QuestionnaireCard,
  readToolPresentation,
  type ActiveDockableQuestionnaire,
  type GoogleApprovalSubmitPayload,
  type GoogleChatCardContext,
  type QuestionnaireSubmitPayload,
  type VaultUnlockSubmitPayload,
} from '../../../web/src/ToolPresentation';
import BotBrowserPanel from '../../../web/src/bot-browser/BotBrowserPanel';
import { desktopNativeBrowser, type DesktopNativeBrowser } from './nativeBrowser';
import { createGoogleSetupDesktopBridge } from './googleSetupWindow';
import { createBrowserFrameSubscriber } from '../../../web/src/bot-browser/relayStream';
import {
  GOOGLE_APPROVAL_ACTION,
  GOOGLE_APPROVAL_PRESENTATION_KIND,
} from '../../../center-contract/google-workspace.js';
import { createBrowserControlRequest } from '../../../web/src/google/googleClient';
import { GrokBotAvatar, type MascotTransientEvent } from '../../../web/src/GrokBotAvatar';
import { BotBoard } from '../../../web/src/BotBoard';
import { botBoardKey, useBotBoard, useMarkViewedBoardResult, type BotBoardTarget } from '../../../web/src/useBotBoard';
import {
  advanceChatBoardRefresh,
  advancePrimaryHistoryCatchUp,
  appendPrimaryHistoryTail,
  createPrimaryLiveRecoveryState,
  durableWaitsSignature,
  hasPendingWaitOverlay,
  mergePrimaryHistoryTail,
  onPrimaryLiveDisconnected,
  onPrimaryLiveSnapshot,
  primaryHistoryTailKey,
  readHistoryLineage,
  readPrimaryHistoryTailCursor,
  trackLiveEntryForDirectory,
  type ChatBoardSyncState,
  type LiveEntryBaseline,
  type PrimaryHistoryCatchUpState,
  type PrimaryHistoryTail,
  type PrimaryLiveRecoveryState,
} from './primaryChatSync';
import {
  botActivityText,
  canSteerBotActivity,
  canStopBotActivity,
  isBotActivityBusy,
  historyEditAvailability,
  isBotLlmRunningPhase,
  isBotPreLlmPhase,
  resolveBotActivity,
  resolveComposerActionKind,
  shouldShowComposerStop,
  type BotActivity,
} from '../../../web/src/botActivity';
import { useBotStopConfirmation } from '../../../web/src/useBotStopConfirmation';
import { botAvatarKey, syncBotAvatarConfigs } from '../../../web/src/botAvatarSync';
import { formatBotModelSummary } from '../../../web/src/bot-settings/modelDisplay';
import { BotSettings, type BotSettingsTab } from './BotSettings';
import type { CenterModelPicker } from '../../../host-core/desktop-client.js';
import type { CenterAdminTab } from './SettingsPanel';
import type { DesktopBotDirectoryEntry } from './types';
import { ShowerPreview } from './ShowerPreview';
import { ChatTranscript } from './ChatTranscript';
import type { ChatTurn, KnownBotSummary } from '../../../web/src/chatTurnModel';
import {
  isEditablePrimaryUserTurn,
  mergeQueuedStripItems,
  submitAdmissionRetry,
  type UnifiedQueuedStripItem,
} from '../../../web/src/composerFlowControl';
import { isQueueRecallEditorCurrent, listPendingForRecall, recallQueuedSnapshot, stopWithQueueRecall, type QueueRecallMode } from '../../../web/src/queuedRecall';
import {
  ComposerEditBanner,
  PendingQueueStrip,
  QuoteReplyBanner,
} from '../../../web/src/ComposerFlowStrips';
import {
  jumpToTurnElement,
  useInChatFindShortcut,
  type SelectionQuotePayload,
} from '../../../web/src/chat-enhancements';
import {
  ContextUsageMeter,
  QuickModelEffortPopover,
  TextAttachmentPills,
  getSteerModifierLabel,
  shouldConvertPasteToTextPill,
  useChatDensity,
  useModifierSteerPreview,
  useTypingRedirect,
  useUnifiedSlashAutocomplete,
  type PastedTextAttachment,
  type SlashCommandName,
  type SlashSkillItem,
} from '../../../web/src/composer-enhancements';
import { canDispatchPrimaryChatSlash, preparePrimaryChatSend } from '../../../web/src/composer-enhancements/primaryChatSend';
import { BotAvatarStudio } from './BotAvatarStudio';
import { targetApi } from './targetApi';
import { HistoryEpochChangedError, readHistoryPage } from './history';
import { Scopes } from './Scopes';
import { invoke, isTauri } from '@tauri-apps/api/core';
import type { MemberApiResolver, RoomApiResolver, ScopeReadApi } from './scope-api';
import {
  ConversationContextMenu,
  ConversationGroupAvatar,
  ConversationRow,
  useScopeConversations,
} from '../../../web/src/gbot-ui/index';
import type { ConversationMenuItem } from '../../../web/src/gbot-ui/ConversationContextMenu';
import { useChatPins } from '../../../web/src/gbot-ui/chatPins';
import {
  freezeGroupCreateAttempt,
  groupCreateInput,
  pickGroupAuthorityDeviceId,
  prepareGroupCreateDraft,
  toggleGroupMember,
  type FrozenGroupCreateAttempt,
} from '../../../web/src/gbot-ui/groupCreate';
import { readCreateBotAttempt, remoteCreateBotOwner } from '../../../web/src/hub/createBotAttempt';
import { useCreateBotAttempts, useCreateAttempts } from '../../../web/src/gbot-ui/useCreateAttempts';
import { describeCreateFailure, dispatchCreate } from '../../../web/src/connection/createOutcome';
import { SortablePinnedChat } from '../../../web/src/gbot-ui/SortablePinnedChat';
import { useConversationUnread } from '../../../web/src/gbot-ui/useConversationUnread';
import { useVisibleReply } from '../../../web/src/gbot-ui/useVisibleReply';
import type { ReadPoint } from '../../../web/src/gbot-ui/readingState';
import {
  useGlobalTasks,
  TaskBoardView,
  TaskChatPromptBanner,
  isTaskWaitingForBot,
  resolveBotChatTaskContext,
  type GlobalTask,
  type TaskBotOption,
  type TaskChangeFeed,
  type TaskTransportFn,
} from '../../../web/src/tasks';
import { createDesktopTaskChangeFeed } from './taskChangeFeed';
import { createDesktopBotDirectoryChangeFeed } from './botDirectoryFeed';
import {
  createBotDirectorySyncScheduler,
  mergeBotDirectoryEntries,
  type BotDirectoryChangeFeed,
  type BotDirectorySyncOutcome,
  type BotDirectorySyncScheduler,
} from './botDirectorySync';
import {
  BOT_PRESET_CATEGORIES,
  BOT_PRESET_SKILLS,
  type BotPresetCategory,
} from '../../../center-contract/bot-presets.js';
import {
  applyBotPresetAfterCreate,
  formatPresetApplyWarning,
  initialBotModelPatch,
  initialBotSoul,
  type BotPresetItem,
} from '../../../web/src/botPresets';
import { useNotice } from '../../../web/src/notice';
import {
  FileMentionEditor,
  FilePreviewModal,
  UploadProgressStrip,
  hasCenterFileRefs,
  type BodyPart,
  type CenterFileRecord,
  type CenterFileRefPart,
  type CenterFileUploadProgress,
  type CenterFilesTransport,
  type FileMentionEditorHandle,
} from '../../../web/src/center-files';
import {
  trimBodyPartsForSend,
  type DesktopMainFileDropEvent,
} from './centerFilesApi';
import { useMainDropZone, useUploadProgressStripState } from './useCenterFilesHooks';
import type { QuoteFileRequest } from './App';
import './BotChats.css';

type PendingTaskChatAction =
  | {
      kind: 'answer_prompt';
      scopeKey: string;
      botKey: string;
      taskId: string;
      taskTitle: string;
      answer: string;
      expectedRevision?: number;
      error: string;
    }
  | {
      kind: 'confirm_plan';
      scopeKey: string;
      botKey: string;
      taskId: string;
      taskTitle: string;
      expectedRevision?: number;
      error: string;
    }
  | {
      kind: 'update_task';
      scopeKey: string;
      botKey: string;
      taskId: string;
      taskTitle: string;
      payload: Record<string, unknown> & { taskId: string };
      error: string;
    };

type PendingTaskChatActionInput =
  | Omit<Extract<PendingTaskChatAction, { kind: 'answer_prompt' }>, 'error'>
  | Omit<Extract<PendingTaskChatAction, { kind: 'confirm_plan' }>, 'error'>
  | Omit<Extract<PendingTaskChatAction, { kind: 'update_task' }>, 'error'>;

const IS_MAC_PLATFORM =
  typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
const SHORTCUT_MOD_LABEL = IS_MAC_PLATFORM ? '⌘' : 'Ctrl+';
const SHORTCUT_K_KBD = IS_MAC_PLATFORM ? '⌘K' : 'Ctrl K';

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], [contenteditable=""]'));
}

function hasBlockingWorkbenchOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '[role="dialog"][aria-modal="true"], [data-browser-overlay="true"], [data-shower-overlay], .image-attachment-viewer, .image-attachment-viewer-content',
    ),
  );
}

const FLOATING_OUTSIDE_GUARD_PROPS = {
  onPointerDownOutside: (event: { target: EventTarget | null; preventDefault(): void }) => {
    if (isEventInsideFloatingUi(event)) event.preventDefault();
  },
  onFocusOutside: (event: { target: EventTarget | null; preventDefault(): void }) => {
    if (isEventInsideFloatingUi(event)) event.preventDefault();
  },
  onInteractOutside: (event: { target: EventTarget | null; preventDefault(): void }) => {
    if (isEventInsideFloatingUi(event)) event.preventDefault();
  },
};

type AnyRawEntry = { id: unknown; kind: string; model?: unknown; data?: unknown };

function readClearedThroughEntryId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function numericRawEntryId(item: unknown): number {
  const id = Number((item as { id?: unknown } | null)?.id);
  return Number.isFinite(id) ? id : 0;
}

function latestResetEntryIdFromItems(items: unknown): number {
  if (!Array.isArray(items)) return 0;
  let max = 0;
  for (const item of items) {
    if (item && typeof item === 'object' && (item as { kind?: unknown }).kind === 'pi.reset') {
      const id = Number((item as { id?: unknown }).id);
      if (Number.isSafeInteger(id) && id > max) max = id;
    }
  }
  return max;
}

function isStaleLiveState(state: BotLiveState | null, cutoff: number): boolean {
  if (!state || cutoff <= 0) return false;
  const history = Array.isArray(state.history) ? state.history : [];
  if (history.some((item) => item?.kind === 'pi.reset' && numericRawEntryId(item) >= cutoff)) return false;
  const lastId = typeof state.lastEntryId === 'number' && Number.isFinite(state.lastEntryId) ? state.lastEntryId : null;
  if (lastId !== null && lastId > cutoff) return false;
  return !history.some((item) => numericRawEntryId(item) > cutoff);
}

function describeClearError(
  action: string,
  e: unknown,
  connected: boolean,
  formatErr: (err: unknown) => string,
  t: ReturnType<typeof useText>,
): { message: string; isUnknown: boolean } {
  const err = toError(e);
  const detail = formatErr(e);
  if (err.outcome === 'unconfirmed') {
    return {
      isUnknown: true,
      message: t(
        `${action} 结果尚未确认（${detail}）。${connected ? '正在刷新历史记录以核对结果' : '请在重新连接后刷新历史记录以核对结果'}。已保留输入和历史记录，不会自动重试。`,
        `${action}: result unconfirmed (${detail}). ${connected ? 'Refreshing history to check the result' : 'Reconnect and refresh history to check the result'}. Your draft and history are kept. No automatic retry.`,
      ),
    };
  }
  if (err.outcome === 'responded' && err.code === 'RUNTIME_BUSY') {
    return {
      isUnknown: false,
      message: t(
        `Bot 正忙，未执行 ${action}（${detail}）。已保留输入，请在任务结束后重试。`,
        `${action} did not run because the bot is busy (${detail}). Your draft is kept. Try again when the task finishes.`,
      ),
    };
  }
  return {
    isUnknown: false,
    message: t(
      `${action} 失败：${detail}。已保留输入和历史记录，不会自动重试。`,
      `${action} failed: ${detail}. Your draft and history are kept. No automatic retry.`,
    ),
  };
}

const ARCHIVE_RETENTION_DAYS = 14;
/** 与 BotChats.css 并排断点一致：≥1200px 抽屉并排非模态，<1200px 浮层模态。 */
const INSPECTOR_COMPACT_QUERY = '(max-width: 1199px)';
const SINGLE_COLUMN_QUERY = '(max-width: 679px)';

function useCompactLayout(query: string): boolean {
  const [compact, setCompact] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(query).matches,
  );
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = () => setCompact(mql.matches);
    mql.addEventListener('change', onChange);
    onChange();
    return () => mql.removeEventListener('change', onChange);
  }, [query]);
  return compact;
}
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// 目录不是连接心跳。只有当前连接的成功快照能授权新操作，暂时取不到时仅续用已有读取。
interface DirectoryAvailability {
  session: string;
  unknown: ReadonlySet<string> | null; // null = 整个目录待确认
}

function availableEntries<T extends { deviceId: string; online: boolean }>(entries: T[], unknown: ReadonlySet<string> | null): T[] {
  if (unknown?.size === 0) return entries;
  return entries.map(entry => entry.online && (!unknown || unknown.has(entry.deviceId)) ? { ...entry, online: false } : entry);
}

function mayContinueDirectoryReads(code: string) {
  return !['CONTROL_UNAUTHORIZED', 'UNAUTHORIZED', 'FORBIDDEN', 'REVOKED', 'OAUTH_ACCESS_REVOKED',
    'IDENTITY_CHANGED', 'REPLACED', 'CERTIFICATE_ERROR'].includes(code);
}

interface CachedBotDirectory {
  bots: BotDirectoryEntry[];
  devices: DevicesDirectoryItem[];
  updatedAt: string;
}

function directoryCacheKey(profileKey: string): string {
  return `desktop-bot-dir-v5:${profileKey}`;
}

function readDirectoryCache(profileKey: string): CachedBotDirectory | null {
  if (!profileKey || typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(directoryCacheKey(profileKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedBotDirectory>;
    if (!Array.isArray(parsed.bots) || !Array.isArray(parsed.devices)) return null;
    // 缓存仅恢复列表内容，不冒充实时在线：online 一律置 false，等下一次成功刷新恢复。
    return {
      bots: parsed.bots.map((b) => ({ ...b, online: false })),
      devices: parsed.devices.map((d) => ({ ...d, online: false })),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return null;
  }
}

function writeDirectoryCache(
  profileKey: string,
  bots: BotDirectoryEntry[],
  devices: DevicesDirectoryItem[],
): void {
  if (!profileKey || typeof window === 'undefined' || !window.localStorage) return;
  try {
    const payload: CachedBotDirectory = {
      bots,
      devices,
      updatedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(directoryCacheKey(profileKey), JSON.stringify(payload));
  } catch {
    // 忽略 localStorage 配额或权限限制
  }
}

type LastChat = { kind: 'bot' | 'scope'; deviceId: string; id: string };

function readLastChat(profileKey: string): LastChat | null {
  if (!profileKey) return null;
  try {
    const saved = JSON.parse(localStorage.getItem(`desktop-last-chat:v1:${profileKey}`) ?? 'null') as Partial<LastChat> | null;
    if ((saved?.kind === 'bot' || saved?.kind === 'scope') && typeof saved.deviceId === 'string' &&
        typeof saved.id === 'string' && saved.id && saved.deviceId) {
      return { kind: saved.kind, deviceId: saved.deviceId, id: saved.id };
    }
  } catch {
    // 无法读取时仍可打开默认会话。
  }
  return null;
}

export function archiveExpiryAt(archivedAt?: string | null): number | null {
  const archivedMs = archivedAt ? Date.parse(archivedAt) : NaN;
  return Number.isFinite(archivedMs) ? archivedMs + ARCHIVE_RETENTION_DAYS * MS_PER_DAY : null;
}

export function remainingArchiveDays(archivedAt: string | null | undefined): number {
  const expiresAt = archiveExpiryAt(archivedAt);
  return expiresAt === null ? ARCHIVE_RETENTION_DAYS : Math.max(0, Math.ceil((expiresAt - Date.now()) / MS_PER_DAY));
}

function botPinKey(deviceId: string, botId: string): string {
  return `bot:${deviceId}:${botId}`;
}

function roomPinKey(scopeId: string): string {
  return `room:${scopeId}`;
}

export interface BotChatsArchiveBridge {
  archivedBots: BotDirectoryEntry[];
  devices: DevicesDirectoryItem[];
  online: boolean;
  loading: boolean;
  error: string | null;
  refresh: () => void;
  openBotHistory: (bot: BotDirectoryEntry) => void;
  unarchiveBot: (bot: BotDirectoryEntry) => Promise<void>;
  deleteBot: (bot: BotDirectoryEntry) => Promise<void>;
  conversationName: (target: SendRecordsTarget) => string | undefined;
  openConversation: (target: SendRecordsTarget, panel?: 'profile') => void;
}

export interface SendRecordsTarget {
  deviceId: string;
  recordId?: string;
  botId?: string;
  scopeId?: string;
}

function botSortTimestamp(b: Pick<BotRecord, 'lastActivityAt' | 'createdAt'>): number {
  return Date.parse(b.lastActivityAt || b.createdAt || '') || 0;
}

function sessionKey(id: DesktopIdentity | null): string {
  return id ? `${id.profileId}|${id.generation}|${id.targetDeviceId}` : '';
}



function errText(e: unknown): string {
  if (e && typeof e === 'object') {
    const r = e as Record<string, unknown>;
    const code = typeof r.code === 'string' ? r.code.trim() : '';
    let message = typeof r.message === 'string' ? r.message.trim() : '';
    if (code && message.startsWith(`${code}:`)) {
      message = message.slice(code.length + 1).trim();
    }
    if (
      message === code ||
      /^(unconfirmed|not-sent|responded)$/i.test(message) ||
      /^(unconfirmed|not-sent|responded):\s*[A-Z0-9_]+$/i.test(message)
    ) {
      message = '';
    }
    if (code) return message ? `${code}: ${message}` : code;
    if (message) return message;
  }
  return String(e);
}

/** 判断是否为对端节点离线/连接断开错误。 */
function isPeerDisconnectError(e: unknown): boolean {
  if (isTargetOfflineError(e)) return true;
  const code = e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined;
  return code === 'DISCONNECTED' || code === 'NOT_CONNECTED' || code === 'EVENT_STREAM_CLOSED';
}

/** 目标 Host 不可达或连接断开只展示在对应聊天上下文，不上顶栏全局横幅；
 * 其余错误照旧 reportError。 */
function reportUnlessTargetOffline(api: { reportError(e: unknown): void }, e: unknown): void {
  if (!isPeerDisconnectError(e)) api.reportError(e);
}

/** 只有 error.outcome 明确 not-sent（未派发）才可判定未入队；其余一律视为结果未知。 */
function isNotSent(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { outcome?: unknown }).outcome === 'not-sent';
}

/**
 * 按 contract §7 的 TurnAdmissionStatus 本地形状读取：字段缺失即视为无该信息。
 * protocol lane 尚未在共享 d.ts 声明；这里读的是 PendingRecord.receipt（已入库的 Record）。
 */
interface TurnAdmissionView {
  requestId: string;
  phase: 'queued' | 'checking' | 'synchronizing' | 'failed';
  source?: 'primary' | 'background';
  error: { code: string; message: string } | null;
}

const TURN_ADMISSION_PHASES = new Set(['queued', 'checking', 'synchronizing', 'failed']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 宽容读取 admission：形状非法/字段缺失返回 null（状态不渲染），不读取文本/凭据。 */
function readTurnAdmission(value: unknown): TurnAdmissionView | null {
  if (!isRecord(value)) return null;
  if (typeof value.requestId !== 'string') return null;
  if (typeof value.phase !== 'string' || !TURN_ADMISSION_PHASES.has(value.phase)) return null;
  let error: TurnAdmissionView['error'] = null;
  if (isRecord(value.error)) {
    error = {
      code: typeof value.error.code === 'string' ? value.error.code : 'UNKNOWN',
      message: typeof value.error.message === 'string' ? value.error.message : '',
    };
  }
  return {
    requestId: value.requestId,
    phase: value.phase as TurnAdmissionView['phase'],
    ...(value.source === 'primary' || value.source === 'background' ? { source: value.source } : {}),
    error,
  };
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** 按 pi-ai Message（pi-durable EntryRecord.model）真实结构提取安全文本行。 */
function entryTextLines(entry: AnyRawEntry, t: ReturnType<typeof useText>): string[] {
  const lines: string[] = [];
  if (!Array.isArray(entry.model)) return lines;
  for (const raw of entry.model) {
    if (!raw || typeof raw !== 'object') continue;
    const msg = raw as Record<string, unknown>;
    const role = typeof msg.role === 'string' ? msg.role : '';
    const content = msg.content;
    if (typeof content === 'string') {
      lines.push(content);
      continue;
    }
    if (Array.isArray(content)) {
      for (const partRaw of content) {
        if (!partRaw || typeof partRaw !== 'object') continue;
        const part = partRaw as Record<string, unknown>;
        if (part.type === 'text' && typeof part.text === 'string') lines.push(part.text);
        else if (part.type === 'thinking' && typeof part.thinking === 'string') lines.push(t('[思考] ', '[Thinking] ') + part.thinking);
        else if (part.type === 'image') lines.push(t('[图片]', '[Image]'));
        else if (part.type === 'toolCall' && typeof part.name === 'string') {
          lines.push(t(`调用 ${part.name}`, `Tool call: ${part.name}`));
        }
      }
      continue;
    }
    if (role === 'toolResult' && typeof msg.toolName === 'string') {
      lines.push(t('[工具结果] ', '[Tool result] ') + msg.toolName + (msg.isError === true ? t('（错误）', ' (error)') : ''));
    }
  }
  return lines.filter(Boolean);
}

function RawEntryRow({ entry }: { entry: AnyRawEntry }) {
  const t = useText();
  const label = ({
    'pi.user': t('用户消息', 'User message'),
    'pi.assistant': t('Bot 回复', 'Bot reply'),
    'pi.tool-result': t('工具结果', 'Tool result'),
    'pi.reset': t('对话已清空', 'Conversation cleared'),
  } as Record<string, string>)[entry.kind] ?? t('会话事件', 'Conversation event');
  const summary = truncate(entryTextLines(entry, t).join('\n'), 320);
  return (
    <div className="raw-entry">
      <strong>{label}</strong>
      {summary ? <p className="raw-entry-text">{summary}</p> : null}
      <details className="raw-entry-json">
        <summary>{t('事件 ID 与原始 JSON', 'Event ID and raw JSON')}</summary>
        <p className="metadata">{String(entry.id)} · {entry.kind}</p>
        <pre>{JSON.stringify(entry, null, 2)}</pre>
      </details>
    </div>
  );
}

/** 原始历史工作台页签内容（非折叠容器，外层是 inspector 页签）。 */
function RawHistoryPane({ items, loading, error, onRetry, offline }: {
  items: AnyRawEntry[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  offline: boolean;
}) {
  const t = useText();
  return (
    <div className="inspector-raw-history">
      {offline ? <div className="status">{t('离线，仅显示上次读取的历史。', 'Offline. Showing cached history.')}</div> : null}
      {error ? (
        <div className="error-banner" role="alert">
          {error}
          <button type="button" onClick={onRetry} disabled={offline}>{t('重试', 'Retry')}</button>
        </div>
      ) : null}
      {items.length === 0 && !loading && !error ? (
        <div className="empty-state">{t('暂无历史条目', 'No history yet')}</div>
      ) : null}
      {items.map((it) => <RawEntryRow key={String(it.id)} entry={it} />)}
      {loading ? <div className="status">{t('加载中…', 'Loading…')}</div> : null}
    </div>
  );
}

type PresetCategoryFilter = 'all' | BotPresetCategory;

const PRESET_SKILL_DISPLAY_NAME = new Map<string, string>(
  BOT_PRESET_SKILLS.map((skill) => [skill.packageId, skill.displayName]),
);

function presetSkillLabel(skill: { packageId: string; skillName: string; displayName: string }): string {
  const display = skill.displayName.trim();
  if (display && display !== skill.skillName) return display;
  return PRESET_SKILL_DISPLAY_NAME.get(skill.packageId) ?? display;
}

function presetCategoryLabel(
  category: PresetCategoryFilter,
  t: (zh: string, en: string) => string,
): string {
  switch (category) {
    case 'all': return t('全部', 'All');
    case 'coding': return t('编码研发', 'Coding');
    case 'releases': return t('版本发布', 'Releases');
    case 'support': return t('支持与反馈', 'Support');
    case 'planning': return t('规划与文档', 'Planning');
    case 'ops': return t('运维与值守', 'Ops');
    case 'personal': return t('个人效率', 'Personal');
  }
}

function useCurrentCreateForm(api: DesktopPanelApi) {
  const owner = api.identity;
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const sameSession = () => sameBrokerTarget(owner, api.identity);
  return { mounted, sameSession, isCurrent: () => mounted.current && sameSession() };
}

type DesktopBotCreateAttempt = { requestId: string; needsSetup?: boolean; createdBotId?: string };

function CreateBotForm({
  api,
  devices,
  statusUnknown,
  bots,
  initialDeviceId = '',
  onCreated,
  onCancel,
}: {
  api: DesktopPanelApi;
  devices: DevicesDirectoryItem[];
  statusUnknown: (deviceId: string) => boolean;
  bots: BotDirectoryEntry[];
  initialDeviceId?: string;
  onCreated: (deviceId: string, bot: BotRecord, open: boolean) => void;
  onCancel?: () => void;
}) {
  const t = useText();
  const notice = useNotice();
  const [deviceId, setDeviceId] = useState(initialDeviceId);
  const [role, setRole] = useState('');
  const [description, setDescription] = useState('');
  const [cwd, setCwd] = useState('');
  const [selectedModelRef, setSelectedModelRef] = useState('');
  const [modelCatalog, setModelCatalog] = useState<CenterModelPicker | null>(null);
  const [presets, setPresets] = useState<BotPresetItem[]>([]);
  const [presetCategory, setPresetCategory] = useState<PresetCategoryFilter>('all');
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [makePrimary, setMakePrimary] = useState(false);
  const [busy, setBusy] = useState(false);
  const [completed, setCompleted] = useState(false);
  const endpoint = api.snapshot?.state.profiles.find(p => p.id === api.identity?.profileId && p.kind === api.identity.kind)?.url ?? '';
  const owner = useMemo(() => remoteCreateBotOwner(deviceId, endpoint, api.identity), [api.identity, deviceId, endpoint]);
  const [revision, changeAttempt] = useCreateBotAttempts();
  const frozenRequest = useMemo(() => {
    try { return readCreateBotAttempt(owner, localStorage); } catch { return null; }
  }, [owner, revision]);
  function onRequestId(next: DesktopBotCreateAttempt | null, expected?: DesktopBotCreateAttempt) {
    try { return !!owner && changeAttempt(owner, expected?.requestId ?? null, next && { ...next, target: deviceId }); }
    catch { return false; }
  }
  const targetOnline = devices.some(device => device.deviceId === deviceId && device.online);
  const offlineRecords = useMemo(() => {
    try {
      return devices.filter(d => !d.online && readCreateBotAttempt(remoteCreateBotOwner(d.deviceId, endpoint, api.identity), localStorage))
        .map(d => d.deviceId);
    } catch { return []; }
  }, [api.identity, devices, endpoint, revision]);
  const frozenRequestId = frozenRequest?.requestId;
  const locked = Boolean(frozenRequestId) || completed;
  const [error, setError] = useState<string | null>(null);
  const { mounted, isCurrent, sameSession } = useCurrentCreateForm(api);
  const sendingRef = useRef(false);

  useEffect(() => {
    const id = api.identity;
    if (!id || !api.transportConnected) return;
    let active = true;
    void api.broker(id, 'center_model_picker_get', {}).then(
      (picker) => {
        if (active && mounted.current) setModelCatalog(picker);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [api, api.identity, api.transportConnected]);

  useEffect(() => {
    const id = api.identity;
    if (!id || !api.transportConnected) {
      setPresets([]);
      return;
    }
    let active = true;
    void api.broker(id, 'center_bot_presets_get', {}).then(
      (res) => {
        if (active && mounted.current) {
          setPresets(Array.isArray(res?.presets) ? res.presets : []);
        }
      },
      () => {
        if (active && mounted.current) setPresets([]);
      },
    );
    return () => {
      active = false;
    };
  }, [api, api.identity, api.transportConnected]);

  const availablePresets = useMemo(
    () => (api.identity && api.transportConnected ? presets : []),
    [api.identity, api.transportConnected, presets],
  );
  const selectedPreset = useMemo(
    () => (selectedPresetId ? availablePresets.find((preset) => preset.id === selectedPresetId) ?? null : null),
    [availablePresets, selectedPresetId],
  );
  const filteredPresets = useMemo(
    () => (presetCategory === 'all'
      ? availablePresets
      : availablePresets.filter((preset) => preset.category === presetCategory)),
    [availablePresets, presetCategory],
  );

  function handleSelectBlankPreset() {
    if (busy || locked) return;
    if (selectedPreset) {
      if (role === selectedPreset.role) setRole('');
      if (description === selectedPreset.description) setDescription('');
    }
    setSelectedPresetId(null);
  }

  function handleSelectPreset(preset: BotPresetItem) {
    if (busy || locked) return;
    setSelectedPresetId(preset.id);
    setRole(preset.role);
    setDescription(preset.description);
  }

  const defaultModelRef = modelCatalog?.defaultModel ?? null;
  const defaultModelEntry = defaultModelRef
    ? modelCatalog?.models.find((m) => m.modelRef === defaultModelRef)
    : undefined;
  const defaultName = defaultModelEntry?.name || defaultModelRef;
  const defaultModelLabel = defaultName
    ? t(`跟随默认（${defaultName}）`, `Follow default (${defaultName})`)
    : t('跟随默认', 'Follow default');

  const targetHasPrimary = useMemo(
    () =>
      Boolean(
        deviceId &&
          bots.some((b) => b.deviceId === deviceId && b.isPrimary && !b.archivedAt),
      ),
    [deviceId, bots],
  );
  const forcePrimary = Boolean(deviceId && !targetHasPrimary);
  const effectiveMakePrimary = forcePrimary ? true : makePrimary;

  function handleSelectDevice(nextDeviceId: string) {
    setDeviceId(nextDeviceId);
    setError(null);
    setMakePrimary(false);
  }

  async function reconcile() {
    if (!frozenRequestId || frozenRequest.createdBotId || !targetOnline || sendingRef.current || !isCurrent()) return;
    sendingRef.current = true;
    setBusy(true);
    setError(null);
    let found = false;
    try {
      const identity = api.identityForTarget(deviceId);
      const bot = await api.call(identity, 'findByRequest', { requestId: frozenRequestId });
      if (!sameSession()) return;
      if (!bot || bot.deviceId !== deviceId) throw new Error(t('尚未找到原请求', 'Original request not found yet'));
      found = true;
      if (!await confirmFoundCreateBot(api, identity, frozenRequestId, bot, sameSession)) return;
      if (!sameSession()) return;
      onRequestId(frozenRequest.needsSetup ? { ...frozenRequest, createdBotId: bot.botId } : null, frozenRequest);
      if (isCurrent()) setCompleted(true);
      onCreated(deviceId, bot, isCurrent());
    } catch (error) {
      if (isCurrent()) setError(found
        ? t(`已找到原 Bot，但后续操作失败：${errText(error)}`, `Bot found, but follow-up failed: ${errText(error)}`)
        : t(`暂时无法核对原请求：${errText(error)}`, `Cannot confirm the original request yet: ${errText(error)}`));
    } finally {
      sendingRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function submit() {
    if (sendingRef.current || busy || locked || !isCurrent()) return;
    if (!deviceId || !targetOnline) {
      setError(t('请在高级设置中选择在线设备。不会自动切换到本机。', 'Choose an online device in Advanced settings. This will not switch to the local device automatically.'));
      return;
    }
    if (!role.trim()) {
      setError(t('请输入 Bot 名称。', 'Enter a bot name.'));
      return;
    }
    let identity: DesktopIdentity;
    let requestId: string;
    try {
      identity = api.identityForTarget(deviceId);
      requestId = crypto.randomUUID();
    } catch (error) {
      setError(describeCreateFailure('not-sent', errText(error), 'createBot', t));
      return;
    }
    sendingRef.current = true;
    setBusy(true);
    setError(null);
    const attempt: DesktopBotCreateAttempt = { requestId, needsSetup: Boolean(selectedModelRef || selectedPreset) };
    if (!onRequestId(attempt)) {
      sendingRef.current = false;
      setBusy(false);
      setError(t('无法保存原请求，创建未发出。', 'Could not save the original request; creation was not sent.'));
      return;
    }
    const presetToApply = selectedPreset;
    try {
      const result = await dispatchCreate(() => api.mutateIntent(identity, 'createBot', {
        requestId,
        role: role.trim(),
        description: description.trim(),
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
        modelRef: null,
        ...(effectiveMakePrimary ? { makePrimary: true } : {}),
      }));
      if (result.status !== 'created') {
        if (!result.mayExist) onRequestId(null, attempt);
        if (!isCurrent()) return;
        const message = errText(result.error);
        setError(describeCreateFailure(result.status, message, 'createBot', t));
        reportUnlessTargetOffline(api, result.error);
        return;
      }
      if (!result.value?.botId || result.value.deviceId !== deviceId) {
        if (isCurrent()) setError(t('创建回执与原设备不符，请核对原请求。', 'Create receipt did not match the device. Check the original request.'));
        return;
      }
      const confirmed = { ...attempt, createdBotId: result.value.botId };
      onRequestId(attempt.needsSetup ? confirmed : null, attempt);
      if (!sameSession()) return;
      let partial = false;
      try {
        const bot = result.value;
        let createdBot: BotRecord = effectiveMakePrimary ? { ...bot, isPrimary: true } : bot;
        if (selectedModelRef) {
          try {
            const cfg = await api.broker(identity, 'center_bot_model_get', { deviceId, botId: bot.botId });
            if (!sameSession()) return;
            const patch = initialBotModelPatch(cfg, selectedModelRef, t);
            if (patch) await api.broker(identity, 'center_bot_model_set', { deviceId, botId: bot.botId, ...patch });
            createdBot = { ...createdBot, modelRef: selectedModelRef };
          } catch (error) {
            if (!sameSession()) return;
            partial = true;
            if (isCurrent()) notice.notify({ id: 'desktop-bot-model-warning', tone: 'warning', title: t(`Bot 已创建，但设置模型时出错：${errText(error)}`, `Bot created, but model setup failed: ${errText(error)}`) });
          }
          if (!sameSession()) return;
        }
        if (presetToApply) {
          const result = await applyBotPresetAfterCreate({
            preset: presetToApply,
            getSoul: async () => initialBotSoul(await api.call(identity, 'getBotSoul', { botId: createdBot.botId }), bot.role, t),
            setSoul: (expectedRevision, text) =>
              api.call(identity, 'setBotSoul', {
                botId: createdBot.botId,
                input: { expectedRevision, text },
              }),
            enableSkill: (installationId) => api.broker(identity, 'center_bot_capability_set', {
              deviceId,
              botId: createdBot.botId,
              installationId,
              expectedRevision: 0,
              enabled: true,
              overrides: {},
            }),
            t,
          });
          if (!sameSession()) return;
          partial ||= Boolean(result.incomplete);
          const warning = formatPresetApplyWarning(result, t);
          if (warning && isCurrent()) {
            notice.notify({
              id: 'desktop-bot-preset-warning',
              tone: 'warning',
              title: warning,
              durationMs: 7000,
            });
          }
        }
        if (!sameSession()) return;
        if (!partial && attempt.needsSetup) onRequestId(null, confirmed);
        if (isCurrent()) setCompleted(true);
        onCreated(deviceId, createdBot, isCurrent());
      } catch (error) {
        if (!sameSession()) return;
        if (isCurrent()) {
          setCompleted(true);
          setError(t(`Bot 已创建，但后续操作失败：${errText(error)}`, `Bot created, but follow-up failed: ${errText(error)}`));
        }
      }
    } finally {
      sendingRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <form
      className="form-grid"
      style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}
      onSubmit={(ev) => {
        ev.preventDefault();
        void submit();
      }}
    >
      {frozenRequestId && !busy && (
        <InlineBanner compact tone="attention" title={frozenRequest?.createdBotId ? t('Bot 已创建，部分配置待核对', 'Bot created; check its settings') : t('此设备上有待核对的 Bot 创建请求', 'A bot creation on this device needs checking')}
          detail={frozenRequest?.createdBotId ? t(`请到 Bot ${frozenRequest.createdBotId} 的设置中核对模型与模板。`, `Check the model and preset for bot ${frozenRequest.createdBotId}.`) : t('核对不会重新创建。放弃只解除表单冻结，不会撤销创建；应用重启后可在发送记录中核对。', 'Checking will not create another bot. Discarding unlocks the form without cancelling creation. After restarting the app, check Send records.')}
          actions={<>
            {!frozenRequest?.createdBotId && <button type="button" className="secondary-button" disabled={!api.transportConnected || !targetOnline} onClick={() => void reconcile()}>
              {t('核对原请求', 'Check original request')}
            </button>}
            <button type="button" className="secondary-button" onClick={() => { onRequestId(null, frozenRequest!); setError(null); }}>
              {frozenRequest?.createdBotId ? t('知道了', 'Acknowledge') : t('放弃本次', 'Discard this attempt')}
            </button>
          </>} />
      )}
      {availablePresets.length > 0 ? (
        <details className="create-preset-picker">
          <summary>
            {t('模板', 'Template')}
            <span className="create-preset-selected-meta">{selectedPreset?.role || t('空白', 'Blank')}</span>
            <ChevronRight size={18} aria-hidden="true" />
          </summary>
          <div className="create-preset-categories" role="group" aria-label={t('模板分类', 'Preset categories')}>
            {(['all', ...BOT_PRESET_CATEGORIES] as PresetCategoryFilter[]).map((cat) => {
              const active = presetCategory === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  className={`create-preset-pill${active ? ' active' : ''}`}
                  aria-pressed={active}
                  disabled={busy || locked}
                  onClick={() => setPresetCategory(cat)}
                >
                  {presetCategoryLabel(cat, t)}
                </button>
              );
            })}
          </div>
          <div className="create-preset-list" role="radiogroup" aria-label={t('选择内置模板', 'Choose a built-in preset')}>
            <button
              type="button"
              role="radio"
              aria-checked={selectedPreset === null}
              className={`create-preset-row${selectedPreset === null ? ' selected' : ''}`}
              disabled={busy || locked}
              onClick={handleSelectBlankPreset}
            >
              <div className="create-preset-row-main">
                <div className="create-preset-row-title">
                  <span className="create-preset-role">{t('空白 / 自定义', 'Blank / Custom')}</span>
                </div>
                <span className="create-preset-desc">
                  {t('不套用模板，自行填写名称、人设与技能。', 'Start from scratch and configure name, SOUL, and skills yourself.')}
                </span>
              </div>
              <span className={`create-group-check${selectedPreset === null ? ' selected' : ''}`} aria-hidden="true">
                {selectedPreset === null ? <Check size={12} /> : null}
              </span>
            </button>
            {filteredPresets.map((preset) => {
              const isSelected = selectedPreset?.id === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  className={`create-preset-row${isSelected ? ' selected' : ''}`}
                  disabled={busy || locked}
                  onClick={() => handleSelectPreset(preset)}
                >
                  <div className="create-preset-row-main">
                    <div className="create-preset-row-title">
                      <span className="create-preset-role">{preset.role}</span>
                      {preset.skills.length > 0 ? (
                        <span className="create-preset-skill-count">
                          {t(`${preset.skills.length} 项技能`, `${preset.skills.length} ${preset.skills.length === 1 ? 'skill' : 'skills'}`)}
                        </span>
                      ) : null}
                    </div>
                    <span className="create-preset-desc">{preset.description}</span>
                    {preset.skills.length > 0 ? (
                      <div className="create-preset-skill-tags">
                        {preset.skills.map((skill) => {
                          const unavailable = !skill.enabled || !skill.installationId;
                          return (
                            <span
                              key={skill.packageId}
                              className={`create-preset-skill-tag${unavailable ? ' is-unavailable' : ''}`}
                              title={unavailable
                                ? t('该技能在中心未全局启用，创建时将跳过', 'Not globally enabled in Center; skipped on create')
                                : undefined}
                            >
                              {presetSkillLabel(skill)}
                            </span>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                  <span className={`create-group-check${isSelected ? ' selected' : ''}`} aria-hidden="true">
                    {isSelected ? <Check size={12} /> : null}
                  </span>
                </button>
              );
            })}
            {filteredPresets.length === 0 ? (
              <span className="create-preset-desc">{t('该分类下暂无可用模板。', 'No presets in this category.')}</span>
            ) : null}
          </div>
          {selectedPreset ? (
            <details className="create-preset-preview">
              <summary>{t('预览模板人设与附带技能', 'Preview preset SOUL & skills')}</summary>
              <div className="create-preset-preview-body">
                <div className="create-preset-preview-skills">
                  <span className="create-preset-preview-label">{t('附带技能：', 'Included skills:')}</span>
                  {selectedPreset.skills.length > 0 ? (
                    selectedPreset.skills.map((skill) => {
                      const unavailable = !skill.enabled || !skill.installationId;
                      return (
                        <span
                          key={skill.packageId}
                          className={`create-preset-skill-tag${unavailable ? ' is-unavailable' : ''}`}
                        >
                          {presetSkillLabel(skill)}
                          {unavailable ? t('（未全局启用）', ' (disabled)') : ''}
                        </span>
                      );
                    })
                  ) : (
                    <span className="create-preset-preview-empty">{t('无', 'None')}</span>
                  )}
                </div>
                <pre className="create-preset-soul">{selectedPreset.soul.trim()}</pre>
              </div>
            </details>
          ) : null}
        </details>
      ) : null}
      <label className="field">
        {t('名称', 'Name')}
        <input
          value={role}
          onChange={(e) => setRole(e.target.value)}
          disabled={busy || locked}
          autoFocus
        />
      </label>
      <label className="field">
        {t('职责（可选）', 'Role description (optional)')}
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={2000}
          disabled={busy || locked}
        />
      </label>
      <div className="field">
        <label htmlFor="create-bot-model">{t('模型（可选）', 'Model (optional)')}</label>
        <Select
          id="create-bot-model"
          value={selectedModelRef}
          onChange={setSelectedModelRef}
          options={[
            { value: '', label: defaultModelLabel },
            ...(modelCatalog?.models ?? []).map((model) => ({
              value: model.modelRef,
              label: model.name,
              description: model.modelRef,
            })),
          ]}
          ariaLabel={t('选择模型', 'Select model')}
          disabled={busy || locked}
        />
      </div>
      <p className="hint">
        {deviceId
          ? t(`创建于 ${devices.find(device => device.deviceId === deviceId)?.displayName || '所选设备'}`, `Creating on ${devices.find(device => device.deviceId === deviceId)?.displayName || 'selected device'}`)
          : t('请在高级设置中选择在线设备。', 'Select an online device in Advanced settings.')}
      </p>
      {forcePrimary ? (
        <p className="hint">{t('该设备当前没有主 Bot，创建后会自动设为主 Bot。', 'This device has no primary bot yet; the new bot will become primary.')}</p>
      ) : null}
      <details className="bot-form-advanced">
        <summary>{t('高级设置', 'Advanced settings')}<ChevronRight size={18} aria-hidden="true" /></summary>
        <div className="form-grid" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
          <div className="field">
            <label htmlFor="create-bot-device">{t('目标设备', 'Target device')}</label>
            <Select
              id="create-bot-device"
              value={deviceId}
              onChange={handleSelectDevice}
              options={[
                { value: '', label: t('请选择设备', 'Select a device') },
                ...devices.map(device => ({
                  value: device.deviceId,
                  label: `${device.displayName || t('未命名设备', 'Unnamed device')}${statusUnknown(device.deviceId) ? t(' · 待确认', ' · Unknown') : device.online ? '' : t(' · 离线', ' · Offline')}`,
                  disabled: !device.online && !offlineRecords.includes(device.deviceId),
                })),
              ]}
              ariaLabel={t('选择目标设备', 'Select target device')}
              disabled={busy || completed}
            />
          </div>
          <label className="field">
            {t('工作目录（可选）', 'Working directory (optional)')}
            <input value={cwd} onChange={(e) => setCwd(e.target.value)} disabled={busy || locked} placeholder={t('留空使用设备默认工作目录', 'Leave empty to use device default')} />
          </label>
          {targetHasPrimary ? (
            <label className="field checkbox-field">
              <input type="checkbox" checked={makePrimary} disabled={busy || locked} onChange={(e) => setMakePrimary(e.target.checked)} />
              <span>{t('替换该设备的主 Bot', 'Replace primary bot on this device')}</span>
            </label>
          ) : null}
        </div>
      </details>
      {error ? (
        <InlineBanner compact tone="danger" title={error} />
      ) : null}
      <ActionBar align="end" className="form-actions">
        {onCancel ? (
          <button type="button" className="secondary-button" onClick={onCancel} disabled={busy}>
            {t('取消', 'Cancel')}
          </button>
        ) : null}
        <button type="submit" className="primary-button" disabled={busy || locked || !targetOnline || !api.transportConnected}>
          {busy ? t('正在创建…', 'Creating…') : t('创建 Bot', 'Create bot')}
        </button>
      </ActionBar>
    </form>
  );
}

function CreateGroupForm({
  api,
  currentDeviceId,
  devices,
  statusUnknown,
  bots,
  writeTargetApiMap,
  frozenAttempt,
  completedAttempt,
  onFreezeAttempt,
  onCreated,
  onRequestCreateBot,
  onCancel,
}: {
  api: DesktopPanelApi;
  currentDeviceId: string;
  devices: readonly DevicesDirectoryItem[];
  statusUnknown: (deviceId: string) => boolean;
  bots: readonly BotDirectoryEntry[];
  writeTargetApiMap: ReadonlyMap<string, DesktopPanelApi>;
  frozenAttempt: FrozenGroupCreateAttempt | null;
  completedAttempt: React.MutableRefObject<FrozenGroupCreateAttempt | null>;
  onFreezeAttempt: (attempt: FrozenGroupCreateAttempt | null, expected?: FrozenGroupCreateAttempt, confirmed?: boolean) => void;
  onCreated: (targetDeviceId: string, scope: ScopeInfo, open: boolean) => void;
  onRequestCreateBot: () => void;
  onCancel?: () => void;
}) {
  const t = useText();
  const [title, setTitle] = useState(() => frozenAttempt?.title ?? '');
  const [members, setMembers] = useState<MessageMember[]>(() => frozenAttempt?.members ?? []);
  const [memberQuery, setMemberQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { mounted, isCurrent, sameSession } = useCurrentCreateForm(api);
  const sendingRef = useRef(false);

  const lastFrozen = useRef(frozenAttempt);
  useLayoutEffect(() => {
    if (!frozenAttempt && lastFrozen.current && completedAttempt.current?.requestId === lastFrozen.current.requestId &&
        completedAttempt.current.targetDeviceId === lastFrozen.current.targetDeviceId) {
      setTitle('');
      setMembers([]);
      setMemberQuery('');
    }
    lastFrozen.current = frozenAttempt;
  }, [frozenAttempt, completedAttempt]);

  const candidates = useMemo(() => bots.filter((b) => !b.archivedAt), [bots]);
  const devById = useMemo(() => new Map(devices.map((d) => [d.deviceId, d])), [devices]);

  const filteredCandidates = useMemo(() => {
    const q = memberQuery.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((b) => {
      const devName = devById.get(b.deviceId)?.displayName || b.deviceName || '';
      return (
        b.role.toLowerCase().includes(q) ||
        devName.toLowerCase().includes(q) ||
        (b.description ?? '').toLowerCase().includes(q)
      );
    });
  }, [candidates, devById, memberQuery]);

  const activeMembers = frozenAttempt ? frozenAttempt.members : members;
  const membersUnknown = activeMembers.some(member => statusUnknown(member.deviceId));

  function resolveWriteApi(deviceId: string): DesktopPanelApi | null {
    const mapped = writeTargetApiMap.get(deviceId);
    if (mapped?.transportConnected && mapped.identity) return mapped;
    if (!api.transportConnected || !api.identity) return null;
    if (api.identity.kind === 'local' && api.identity.targetDeviceId !== deviceId) return null;
    if (!devById.get(deviceId)?.online) return null;
    try {
      return targetApi(api, deviceId, true);
    } catch {
      return null;
    }
  }

  function toggleMember(bot: MessageMember) {
    if (busy || frozenAttempt) return;
    setError(null);
    setMembers(prev => toggleGroupMember(prev, bot));
  }

  async function submit() {
    if (sendingRef.current || busy || membersUnknown || !isCurrent()) return;
    let attempt = frozenAttempt;
    if (!attempt) {
      const draft = prepareGroupCreateDraft(members, title);
      if ('error' in draft) {
        setError(t(draft.error.zh, draft.error.en));
        return;
      }
      const targetDeviceId = pickGroupAuthorityDeviceId(draft.members, currentDeviceId, id => Boolean(resolveWriteApi(id)));
      if (!targetDeviceId) {
        setError(t('请至少选择一个在线设备上的 Bot。', 'Select at least one bot on an online device.'));
        return;
      }
      attempt = freezeGroupCreateAttempt(draft, targetDeviceId, crypto.randomUUID());
    }

    const wApi = resolveWriteApi(attempt.targetDeviceId);
    const wIdentity = wApi?.identity;
    if (!wApi || !wIdentity || !wApi.transportConnected) {
      setError(
        frozenAttempt
          ? t('目标设备离线。请在重新连接后重试原请求。', 'The device is offline. Reconnect and retry the original request.')
          : t('目标设备离线。请在重新连接后再试。', 'The device is offline. Reconnect and try again.'),
      );
      return;
    }

    sendingRef.current = true;
    setBusy(true);
    setError(null);
    // A retry shares its business ID, not ownership of a newer in-flight form settlement.
    if (frozenAttempt) attempt = { ...attempt };
    onFreezeAttempt(attempt);
    try {
      const input = groupCreateInput(attempt);
      const result = await dispatchCreate(() => wApi.mutateIntent(wIdentity, 'createScope', { input }), Boolean(frozenAttempt));
      if (completedAttempt.current?.requestId === attempt.requestId && completedAttempt.current.targetDeviceId === attempt.targetDeviceId) return;
      if (result.status !== 'created') {
        if (!result.mayExist) onFreezeAttempt(null, attempt);
        if (!isCurrent()) return;
        const message = errText(result.error);
        setError(describeCreateFailure(result.status, message, 'createScope', t, result.mayExist));
        reportUnlessTargetOffline(api, result.error);
        return;
      }
      completedAttempt.current = attempt;
      onFreezeAttempt(null, attempt, true);
      if (!sameSession()) return;
      try {
        onCreated(attempt.targetDeviceId, result.value, isCurrent());
      } catch (error) {
        if (isCurrent()) setError(t(`群聊已创建，但打开失败：${errText(error)}`, `Group created, but could not open it: ${errText(error)}`));
      }
    } finally {
      sendingRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <form
      className="form-grid create-group-form"
      style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}
      onSubmit={(ev) => {
        ev.preventDefault();
        void submit();
      }}
    >
      {frozenAttempt && !busy ? (
        <InlineBanner
          compact
          tone="attention"
          role="status"
          className="create-group-freeze-banner"
          title={t('上次建群结果尚未确认', 'Previous group request unconfirmed')}
          detail={t('已保留原建群内容和成员列表。用原请求重试不会重复建群。', 'The group details and member list are kept. Retrying the original request will not create a duplicate group.')}
          actions={
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => {
                onFreezeAttempt(null, frozenAttempt);
                setError(null);
              }}
            >
              {t('放弃并重新编辑', 'Discard and edit again')}
            </button>
          }
        />
      ) : null}

      <label className="field">
        {t('群名称（可选）', 'Group name (optional)')}
        <input
          value={frozenAttempt ? frozenAttempt.title ?? '' : title}
          onChange={(e) => {
            setError(null);
            setTitle(e.target.value);
          }}
          maxLength={120}
          disabled={busy || Boolean(frozenAttempt)}
          placeholder={t('留空则按成员名称自动生成', 'Leave empty to generate from member names')}
          autoFocus
        />
      </label>

      <div className="field">
        <span>{t(`选择成员（已选 ${activeMembers.length} 位，至少 2 位）`, `Select members (${activeMembers.length} selected, minimum 2)`)}</span>
        {activeMembers.length > 0 ? (
          <div className="create-group-chips">
            {activeMembers.map((member) => {
              const matched = bots.find(
                (b) => b.deviceId === member.deviceId && b.botId === member.botId,
              );
              const label = matched?.role || member.botId;
              return (
                <button
                  key={`${member.deviceId}:${member.botId}`}
                  type="button"
                  className="create-group-chip"
                  disabled={busy || Boolean(frozenAttempt)}
                  onClick={() => toggleMember(member)}
                  aria-label={t(`移除 ${label}`, `Remove ${label}`)}
                >
                  {matched ? (
                    <GrokBotAvatar
                      botKey={botAvatarKey(matched)}
                      roleName={matched.role}
                      isPrimary={matched.isPrimary}
                      size={20}
                    />
                  ) : null}
                  <span className="create-group-chip-name">{label}</span>
                  {!frozenAttempt ? <X size={13} aria-hidden="true" /> : null}
                </button>
              );
            })}
          </div>
        ) : null}

        {candidates.length > 4 ? (
          <div className="create-group-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              value={memberQuery}
              onChange={(e) => setMemberQuery(e.target.value)}
              placeholder={t('搜索 Bot 或设备…', 'Search bots or devices…')}
              aria-label={t('搜索 Bot 或设备', 'Search bots or devices')}
              disabled={busy}
            />
            {memberQuery ? (
              <button
                type="button"
                className="icon-button"
                onClick={() => setMemberQuery('')}
                aria-label={t('清除搜索', 'Clear search')}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}

        {candidates.length < 2 ? (
          <div className="empty-state create-group-empty">
            <p>{t('群聊至少需要 2 个未归档 Bot，当前数量不足。', 'At least 2 active bots are required to create a group.')}</p>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={onRequestCreateBot}
            >
              <Plus size={14} aria-hidden="true" /> {t('去新建 Bot', 'Create bot')}
            </button>
          </div>
        ) : filteredCandidates.length === 0 ? (
          <div className="empty-state create-group-empty">{t('没有匹配的 Bot。', 'No matching bots.')}</div>
        ) : (
          <div className="create-group-bot-list" role="group" aria-label={t('可选 Bot', 'Available bots')}>
            {filteredCandidates.map((bot) => {
              const selected = activeMembers.some((m) => m.botId === bot.botId);
              const dev = devById.get(bot.deviceId);
              const deviceLabel = dev?.displayName || bot.deviceName || t('未命名设备', 'Unnamed device');
              const botOnline = Boolean(api.transportConnected && dev?.online && bot.online);
              return (
                <button
                  key={`${bot.deviceId}:${bot.botId}`}
                  type="button"
                  role="checkbox"
                  aria-checked={selected}
                  disabled={busy || Boolean(frozenAttempt)}
                  className={`create-group-bot-row${selected ? ' selected' : ''}`}
                  onClick={() => toggleMember(bot)}
                >
                  <GrokBotAvatar
                    botKey={botAvatarKey(bot)}
                    roleName={bot.role}
                    isPrimary={bot.isPrimary}
                    starBadge={bot.isPrimary}
                    platformBadge={dev?.platform || bot.platform || 'host'}
                    offline={!botOnline}
                    size={36}
                  />
                  <span className="create-group-bot-info">
                    <span className="create-group-bot-title">
                      <span className="create-group-bot-name">{bot.role}</span>
                      <span className={`create-group-bot-node${botOnline ? '' : ' offline'}`}>
                        {deviceLabel}
                        {statusUnknown(bot.deviceId) ? t(' · 待确认', ' · Unknown') : botOnline ? '' : t(' · 离线', ' · Offline')}
                      </span>
                    </span>
                    {bot.description ? (
                      <span className="create-group-bot-desc">{bot.description}</span>
                    ) : null}
                  </span>
                  <span className={`create-group-check${selected ? ' selected' : ''}`} aria-hidden="true">
                    {selected ? <Check size={13} strokeWidth={3} /> : null}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <p className="hint">{t('可跨设备组合 Bot 加入同一群聊；所选成员中至少需包含一位在线设备上的 Bot。', 'You can combine bots across devices; at least one selected member must be on an online device.')}</p>

      {error ? (
        <InlineBanner compact tone="danger" title={error} />
      ) : null}

      <ActionBar align="end" className="form-actions">
        {onCancel ? (
          <button type="button" className="secondary-button" onClick={onCancel} disabled={busy}>
            {t('取消', 'Cancel')}
          </button>
        ) : null}
        <button
          type="submit"
          className="primary-button"
          disabled={
            busy ||
            !api.transportConnected || membersUnknown ||
            (!frozenAttempt && activeMembers.length < 2)
          }
        >
          {busy
            ? t('正在创建群聊…', 'Creating group…')
            : frozenAttempt
              ? t('用原请求重试', 'Retry original request')
              : activeMembers.length >= 2
                ? t(`创建群聊 (${activeMembers.length})`, `Create group (${activeMembers.length})`)
                : t('创建群聊', 'Create group')}
        </button>
      </ActionBar>
    </form>
  );
}

interface CrossBotAttentionItem {
  deviceId: string;
  botId: string;
  role: string;
  questionnaire?: { conversationId: string; requestId: string };
}

type SendNotice = {
  text: string;
  showRecordAction?: boolean;
};

function Composer({ editorRef, text, bodyParts, onChangeBodyParts, filesTransport = null, onPickCenterFiles, onClickEditorFile, uploadItems = [], onCancelUpload, onDismissUpload, dropHover = false, files, onRemoveFile, attachments, onRemoveAttachment, attachmentFetcher, onPickImage, hasNativeClipboardImage = false, pastedTextAttachments = [], onAddPastedText, onRemovePastedText, canPick, onPick, sendState, queueOnly, receiptBusy, sendError, sendNotice, onSend, canSend, disabled, isPreLlm, isLlmRunning, canSteer = false, isStopping, canStop, stopDisabled, onStop, stopButtonRef, attempt, turnAdmission, onRetryTurnAdmission, onRestoreTurnAdmission, canRestoreTurnAdmission = false, canCancelTurnAdmission = false, allowTypedCommands, onInsertSlash, onRunSlash, onOpenModelPopover, onOpenContextPopover, skills, onOpenSendRecord, queuedItems, queueBusy, onRecallQueued, onRecallAllQueued, onDiscardQueued, onSteerQueued, isEditingTurn = false, onCancelEditTurn, hasQuoteReply = false, onCancelQuoteReply, hasDockedQuestionnaire = false, bottomLeftControl, bottomRightControl, extraDockItems }: {
  editorRef: RefObject<FileMentionEditorHandle | null>;
  text: string;
  bodyParts: readonly BodyPart[];
  onChangeBodyParts: (nextParts: BodyPart[], plainText: string) => void;
  filesTransport?: CenterFilesTransport | null;
  onPickCenterFiles?: () => void;
  onClickEditorFile?: (ref: CenterFileRefPart) => void;
  uploadItems?: readonly CenterFileUploadProgress[];
  onCancelUpload?: (taskId: string) => void;
  onDismissUpload?: (taskId: string) => void;
  dropHover?: boolean;
  files: { name: string; path: string; size: number }[];
  onRemoveFile: (i: number) => void;
  attachments: ImageAttachment[];
  onRemoveAttachment: (i: number) => void;
  attachmentFetcher: AttachmentFetcher | null;
  onPickImage?: (input?: File[] | 'clipboard') => void;
  hasNativeClipboardImage?: boolean;
  pastedTextAttachments?: readonly PastedTextAttachment[];
  onAddPastedText?: (content: string) => void;
  onRemovePastedText?: (id: string) => void;
  canPick: boolean;
  onPick: () => void;
  sendState: 'idle' | 'sending';
  queueOnly: boolean;
  receiptBusy: boolean;
  sendError: string | null;
  /** 发送受理与斜杠命令的提示。 */
  sendNotice: SendNotice | null;
  onSend: (delivery?: TurnDeliveryMode) => void;
  canSend: boolean;
  disabled: boolean;
  isPreLlm: boolean;
  isLlmRunning: boolean;
  canSteer?: boolean;
  isStopping: boolean;
  canStop: boolean;
  stopDisabled: boolean;
  onStop: () => void;
  stopButtonRef: RefObject<HTMLButtonElement | null>;
  attempt: { phase: string; error: string | null } | null;
  /** 最新可见的 Host 准入状态（来自原 pending 记录 receipt.admission）；null 表示无等待项。 */
  turnAdmission: TurnAdmissionView | null;
  /** Host 准入失败后的显式重试：沿用冻结的同一 requestId/文本重新入队，不自动重发。 */
  onRetryTurnAdmission: () => void;
  onRestoreTurnAdmission?: () => void;
  canRestoreTurnAdmission?: boolean;
  canCancelTurnAdmission?: boolean;
  allowTypedCommands: boolean;
  /** 斜杠命令或技能回填到输入框。 */
  onInsertSlash: (command: string) => void;
  /** 精确匹配核心斜杠命令后执行控制方法（/clear、/compact）。 */
  onRunSlash?: (command: SlashCommandName) => void;
  /** UI 快捷命令 `/model` 触发打开快速模型切换浮层。 */
  onOpenModelPopover?: () => void;
  /** UI 快捷命令 `/context` 触发打开上下文用量浮层。 */
  onOpenContextPopover?: () => void;
  /** 当前 Bot 已启用的技能列表，用于统一斜杠补全。 */
  skills?: readonly SlashSkillItem[];
  onOpenSendRecord?: () => void;
  queuedItems?: readonly UnifiedQueuedStripItem[];
  queueBusy?: boolean;
  onRecallQueued?: (item: UnifiedQueuedStripItem) => void;
  onRecallAllQueued?: (snapshot: readonly UnifiedQueuedStripItem[]) => void;
  onDiscardQueued?: (item: UnifiedQueuedStripItem) => void;
  onSteerQueued?: (item: UnifiedQueuedStripItem) => void;
  isEditingTurn?: boolean;
  onCancelEditTurn?: () => void;
  hasQuoteReply?: boolean;
  onCancelQuoteReply?: () => void;
  hasDockedQuestionnaire?: boolean;
  bottomLeftControl?: ReactNode;
  bottomRightControl?: ReactNode;
  extraDockItems?: readonly ConditionDockItem[];
}) {
  const t = useText();
  const hasFileChips = hasCenterFileRefs(bodyParts);
  const steerModLabel = getSteerModifierLabel();

  const slash = useUnifiedSlashAutocomplete({
    text,
    disabled: disabled || isEditingTurn || hasFileChips,
    allowTypedCommands,
    onText: (nextText) => {
      onInsertSlash(nextText);
      editorRef.current?.focus();
    },
    onRun: (command) => {
      if (onRunSlash) {
        onRunSlash(command);
      } else {
        onSend('followUp');
      }
    },
    onOpenModel: onOpenModelPopover,
    onOpenContext: onOpenContextPopover,
    skills,
  });

  const handleEditorPaste = useCallback(
    (e: React.ClipboardEvent<HTMLDivElement>) => {
      if (disabled || isEditingTurn || !onAddPastedText) return;
      const dt = e.clipboardData;
      if (!dt) return;
      const hasImageItem =
        Array.from(dt.files ?? []).some((f) => f.type.startsWith('image/')) ||
        Array.from(dt.items ?? []).some((it) => it.kind === 'file' && it.type.startsWith('image/'));
      if (hasImageItem) return;
      const plain = dt.getData('text/plain');
      if (!plain || !shouldConvertPasteToTextPill(plain)) return;
      e.preventDefault();
      e.stopPropagation();
      onAddPastedText(plain);
    },
    [disabled, isEditingTurn, onAddPastedText],
  );

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (slash.onKeyDown(e)) return;
    if (e.key === 'Escape' && isEditingTurn && onCancelEditTurn) {
      e.preventDefault();
      onCancelEditTurn();
      return;
    }
    if (e.key === 'Escape' && hasQuoteReply && onCancelQuoteReply) {
      e.preventDefault();
      onCancelQuoteReply();
      return;
    }
    if (
      e.key === 'ArrowUp' &&
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      !isEditingTurn &&
      queuedItems &&
      queuedItems.length > 0 &&
      onRecallQueued &&
      !queueBusy &&
      !disabled
    ) {
      e.preventDefault();
      const latest = queuedItems[queuedItems.length - 1];
      if (latest) onRecallQueued(latest);
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.altKey) {
      e.preventDefault();
      if (canSend && !receiptBusy && !disabled && !isPreLlm && !isStopping) {
        onSend(canSteer && !isEditingTurn ? 'steer' : 'followUp');
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (canSend && !receiptBusy && !disabled && !isPreLlm && !isStopping) onSend('followUp');
    }
  }

  const footerStatus = receiptBusy ? '' : (sendNotice?.text ?? '');
  const footerHint = queueOnly && !isEditingTurn
    ? t('消息将存入待发列表', 'Messages will be queued locally')
    : isEditingTurn
      ? t('Enter 重新发送 · Shift+Enter 换行 · Esc 取消编辑', 'Enter resend · Shift+Enter newline · Esc cancel')
      : canSteer
        ? t(`Enter 排队 · ${steerModLabel}+Enter 立即插入 · Shift+Enter 换行`, `Enter queue · ${steerModLabel}+Enter steer · Shift+Enter newline`)
        : isLlmRunning
          ? t('Enter 排队 · Shift+Enter 换行', 'Enter queue · Shift+Enter newline')
          : '';
  const footerRecordAction = sendState === 'idle' && sendNotice?.showRecordAction &&
    !sendError
    ? onOpenSendRecord
    : undefined;
  const hasInputContent =
    text.trim().length > 0 ||
    attachments.length > 0 ||
    hasFileChips ||
    pastedTextAttachments.length > 0;
  const steerPreviewActive = useModifierSteerPreview(
    isLlmRunning &&
      canSteer &&
      hasInputContent &&
      !isEditingTurn &&
      !disabled &&
      !receiptBusy &&
      !isPreLlm &&
      !isStopping,
  );

  const composerPlusMenuItems = useMemo<PopoverMenuItem[]>(() => {
    const items: PopoverMenuItem[] = [];
    if (filesTransport && onPickCenterFiles) {
      items.push({
        key: 'upload-center-file',
        label: t('上传文件到中心…', 'Upload to Center…'),
        icon: <Upload size={16} aria-hidden="true" />,
        disabled,
        onSelect: onPickCenterFiles,
      });
    }
    items.push({
      key: 'pick-image',
      label: t('添加图片', 'Add image'),
      icon: <ImageIcon size={16} aria-hidden="true" />,
      disabled: disabled || !onPickImage || attachments.length >= IMAGE_MAX_COUNT,
      onSelect: () => onPickImage?.(),
    });
    if (canPick) {
      items.push({
        key: 'pick-file',
        label: t('引用本机路径（不上传）', 'Local path (no upload)'),
        icon: <FileText size={16} aria-hidden="true" />,
        disabled,
        separatorBefore: Boolean(filesTransport && onPickCenterFiles),
        onSelect: onPick,
      });
    }
    if (!canPick && !isEditingTurn) {
      items.push({
        key: 'local-path-note',
        label: t('仅本机可引用本地路径', 'Local paths require a local bot'),
        icon: <FileText size={16} aria-hidden="true" />,
        disabled: true,
        separatorBefore: true,
        onSelect: () => {},
      });
    }
    return items;
  }, [filesTransport, onPickCenterFiles, canPick, disabled, onPick, attachments.length, onPickImage, isEditingTurn, t]);

  const dockItems = useMemo<ConditionDockItem[]>(() => {
    const items: ConditionDockItem[] = [...(extraDockItems ?? [])];

    if (turnAdmission?.phase === 'failed') {
      const isNoVision = turnAdmission.error?.code === 'MODEL_NO_VISION';
      items.push({
        id: 'turn-admission-failed',
        priority: 95,
        tone: isNoVision ? 'attention' : 'danger',
        label: isNoVision ? t('不支持图片输入', 'Images not supported') : t('消息未开始处理', 'Message not started'),
        collapsible: false,
        render: () =>
          isNoVision ? (
            <ErrorNotice
              tone="warning"
              title={t('当前模型不支持图片输入', 'This model does not accept images')}
              description={t('请切换到视觉模型后重试，或恢复编辑并移除图片。', 'Switch to a vision model and retry, or edit the message to remove images.')}
              detail={`${turnAdmission.error?.code ?? 'MODEL_NO_VISION'}: ${turnAdmission.error?.message ?? ''}`}
              actionLabel={t('重试发送', 'Retry send')}
              onAction={onRetryTurnAdmission}
              secondaryActionLabel={canRestoreTurnAdmission && onRestoreTurnAdmission ? t('恢复编辑', 'Edit message') : canCancelTurnAdmission ? t('取消', 'Cancel') : undefined}
              onSecondaryAction={canRestoreTurnAdmission && onRestoreTurnAdmission ? onRestoreTurnAdmission : canCancelTurnAdmission ? onStop : undefined}
              compact
            />
          ) : (
            <ErrorNotice
              title={t('消息暂未开始处理', 'Message not started')}
              description={t('内容已保留，可以重试。', 'Your message is saved. You can try again.')}
              detail={turnAdmission.error ? `${turnAdmission.error.code}: ${turnAdmission.error.message ?? ''}` : undefined}
              actionLabel={t('重试发送', 'Retry send')}
              onAction={onRetryTurnAdmission}
              secondaryActionLabel={canRestoreTurnAdmission && onRestoreTurnAdmission ? t('恢复编辑', 'Edit message') : canCancelTurnAdmission ? t('取消', 'Cancel') : undefined}
              onSecondaryAction={canRestoreTurnAdmission && onRestoreTurnAdmission ? onRestoreTurnAdmission : canCancelTurnAdmission ? onStop : undefined}
              compact
            />
          ),
      });
    }

    if (sendError && !attempt) {
      items.push({
        id: 'send-error',
        priority: 82,
        tone: 'danger',
        label: t('发送失败', 'Send failed'),
        defaultExpanded: true,
        render: () => (
          <ErrorNotice
            error={sendError}
            actionLabel={onOpenSendRecord ? t('查看发送记录', 'View send records') : undefined}
            onAction={onOpenSendRecord}
            compact
          />
        ),
      });
    }

    if (isEditingTurn && onCancelEditTurn) {
      items.push({
        id: 'edit-turn',
        priority: 45,
        tone: 'info',
        label: t('编辑历史消息', 'Edit message'),
        collapsible: false,
        render: () => (
          <ComposerEditBanner
            disabled={disabled}
            onCancel={onCancelEditTurn}
          />
        ),
      });
    } else if (queuedItems && queuedItems.length > 0 && onRecallQueued && onRecallAllQueued && onDiscardQueued) {
      items.push({
        id: 'pending-queue',
        priority: 30,
        tone: 'neutral',
        label: t('排队消息', 'Queued messages'),
        badge: queuedItems.length,
        defaultExpanded: true,
        render: () => (
          <PendingQueueStrip
            items={queuedItems}
            disabled={Boolean(queueBusy || disabled || isStopping)}
            canSteer={canSteer}
            onRecall={onRecallQueued}
            onRecallAll={onRecallAllQueued}
            onDiscard={onDiscardQueued}
            onSteer={canSteer ? onSteerQueued : undefined}
          />
        ),
      });
    }

    return items;
  }, [
    t,
    extraDockItems,
    sendError,
    onOpenSendRecord,
    turnAdmission,
    onRetryTurnAdmission,
    canRestoreTurnAdmission,
    onRestoreTurnAdmission,
    canCancelTurnAdmission,
    onStop,
    attempt,
    isEditingTurn,
    onCancelEditTurn,
    disabled,
    receiptBusy,
    queuedItems,
    queueBusy,
    isStopping,
    canSteer,
    onRecallQueued,
    onRecallAllQueued,
    onDiscardQueued,
    onSteerQueued,
  ]);

  return (
    <div className={`composer bot-composer${dropHover ? ' is-drop-hover' : ''}`}>
      <ConditionDock
        items={dockItems}
        className={`bot-condition-dock${hasDockedQuestionnaire ? ' has-docked-qa' : ''}`}
      />
      {uploadItems.length > 0 ? (
        <div className="composer-upload-strip">
          <UploadProgressStrip
            items={uploadItems}
            onCancel={onCancelUpload}
            onDismiss={onDismissUpload}
          />
        </div>
      ) : null}
      {files.length > 0 || attachments.length > 0 || pastedTextAttachments.length > 0 ? (
        <div className="composer-extras">
          {pastedTextAttachments.length > 0 ? (
            <TextAttachmentPills
              attachments={pastedTextAttachments}
              onRemove={onRemovePastedText}
              disabled={disabled}
            />
          ) : null}
          {files.length > 0 ? (
            <>
              <p className="hint">{t(`已引用 ${files.length} 个路径，发送时按原文引用，不会上传文件。`, `${files.length} local path(s) referenced as text (not uploaded).`)}</p>
              <div className="file-refs">
                {files.map((f, i) => (
                  <span key={`${f.path}#${i}`} className="file-ref" title={f.path}>
                    <FileText size={12} aria-hidden="true" />
                    {f.name} · {f.size} B
                    <button type="button" onClick={() => onRemoveFile(i)} disabled={disabled} aria-label={t(`移除 ${f.name}`, `Remove ${f.name}`)}>
                      <X size={12} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            </>
          ) : null}
          {attachments.length > 0 ? (
            <div className="attachments" role="group" aria-label={t('图片附件', 'Image attachments')}>
              {attachments.map((att, i) => (
                <ImageAttachmentThumb
                  key={att.id}
                  attachment={att}
                  fetcher={attachmentFetcher}
                  disabled={disabled}
                  onRemove={() => onRemoveAttachment(i)}
                  t={t}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="composer-input-wrap">
        {slash.open ? (
          <div
            id={slash.listboxId}
            className="slash-popover"
            role="listbox"
            aria-label={t('斜杠命令与技能', 'Slash commands & skills')}
          >
            {slash.matches.map((item, i) => (
              <button
                key={item.id}
                type="button"
                {...slash.optionProps(i)}
                className={`slash-option${i === slash.activeIndex ? ' active' : ''}`}
              >
                <span className="slash-cmd">{item.name}</span>
                {item.kind !== 'command' ? (
                  <span className={`slash-kind-badge is-${item.kind}`}>
                    {item.kind === 'skill' ? t('技能', 'Skill') : t('快捷', 'Panel')}
                  </span>
                ) : null}
                <span className="slash-desc">{t(item.zh, item.en)}</span>
              </button>
            ))}
          </div>
        ) : null}
        <div
          className="composer-row"
          onPaste={(e) => {
            if (e.defaultPrevented) return;
            const decision = decideImagePasteAction(e.clipboardData, {
              isDesktopLinux: isDesktopLinuxPlatform(),
              hasNativeClipboard: hasNativeClipboardImage,
            });
            if (decision.useNativeClipboardFallback) {
              onPickImage?.('clipboard');
            }
          }}
        >
          <PopoverMenu
            align="start"
            side="top"
            ariaLabel={t('添加附件', 'Add attachment')}
            items={composerPlusMenuItems}
            trigger={({ triggerProps }) => (
              <button
                {...triggerProps}
                type="button"
                className="icon-button composer-plus"
                disabled={disabled}
                aria-label={t('添加附件', 'Add attachment')}
                title={t('添加附件', 'Add attachment')}
              >
                <Plus size={18} aria-hidden="true" />
              </button>
            )}
          />
          <FileMentionEditor
            editorRef={editorRef}
            className="composer-input"
            valueParts={bodyParts}
            onChange={onChangeBodyParts}
            transport={filesTransport}
            disabled={disabled}
            placeholder={
              isEditingTurn
                ? t('编辑消息内容…', 'Edit message…')
                : filesTransport
                  ? t('输入消息，@ 文件，/ 命令', 'Message, @ files, / commands')
                  : t('输入消息，/ 命令', 'Message, / commands')
            }
            ariaLabel={isEditingTurn ? t('编辑历史消息', 'Edit previous message') : t('输入消息', 'Message input')}
            slashActive={slash.open}
            submitOnEnter={false}
            onKeyDown={onKeyDown}
            onPaste={handleEditorPaste}
            onPickUpload={filesTransport && onPickCenterFiles ? onPickCenterFiles : undefined}
            onClickFile={onClickEditorFile}
            onPasteImages={onPickImage}
          />
          {isStopping ? (
            <button
              ref={stopButtonRef}
              type="button"
              className="composer-stop"
              disabled
              aria-label={t('正在停止…', 'Stopping…')}
              title={t('正在停止…', 'Stopping…')}
            >
              <RefreshCw size={15} className="grok-spin" aria-hidden="true" />
            </button>
          ) : isPreLlm || receiptBusy ? null : isLlmRunning ? (
            <>
              {canSteer && hasInputContent && !isEditingTurn && !steerPreviewActive ? (
                <button
                  type="button"
                  className="composer-steer"
                  onClick={() => onSend('steer')}
                  disabled={receiptBusy || disabled || !canSend || isPreLlm || isStopping}
                  aria-label={t('打断并立即发送', 'Interrupt & send immediately')}
                  title={t(`打断并立即发送 (${steerModLabel}+Enter)`, `Interrupt & send immediately (${steerModLabel}+Enter)`)}
                >
                  <Zap size={14} aria-hidden="true" />
                </button>
              ) : null}
              {steerPreviewActive ? (
                <button
                  type="button"
                  className="composer-send composer-steer-preview primary-button"
                  onClick={() => onSend('steer')}
                  disabled={receiptBusy || disabled || !canSend || isPreLlm || isStopping}
                  aria-label={t('打断并发送', 'Steer')}
                  title={t(`打断并立即发送 (${steerModLabel}+Enter)`, `Interrupt & send immediately (${steerModLabel}+Enter)`)}
                >
                  <Zap size={14} aria-hidden="true" />
                  <span>{t('打断并发送', 'Steer')}</span>
                </button>
              ) : hasInputContent || !canStop ? (
                <button
                  type="button"
                  className="composer-send primary-button"
                  onClick={() => onSend('followUp')}
                  disabled={receiptBusy || disabled || !canSend || isPreLlm || isStopping}
                  aria-label={isEditingTurn ? t('重新发送', 'Resend') : t('排队发送', 'Queue message')}
                  title={isEditingTurn ? t('等待当前任务结束后重新发送', 'Resend after the current task finishes') : canSteer ? t(`Enter 排队发送 · ${steerModLabel}+Enter 立即插入`, `Enter queue · ${steerModLabel}+Enter steer`) : t('Enter 排队发送', 'Enter to queue')}
                >
                  <SendButtonIcon busy={false} size={16} />
                </button>
              ) : null}
            </>
          ) : (
            <button
              type="button"
              className="composer-send primary-button"
              onClick={() => onSend('followUp')}
              disabled={receiptBusy || disabled || !canSend || isPreLlm || isStopping}
              aria-label={isEditingTurn ? t('重新发送', 'Resend') : queueOnly ? t('存入待发列表', 'Queue locally') : t('发送', 'Send')}
              title={isEditingTurn ? t('Enter 重新发送 · Esc 取消编辑', 'Enter resend · Esc cancel') : queueOnly ? footerHint : t('Enter 发送 · Shift+Enter 换行', 'Enter send · Shift+Enter newline')}
            >
              <SendButtonIcon busy={false} size={16} />
            </button>
          )}
          {!isStopping && canStop ? (
            <button
              ref={stopButtonRef}
              type="button"
              className="composer-stop"
              onClick={onStop}
              disabled={stopDisabled}
              aria-label={t('停止当前执行并将排队消息撤回输入框', 'Stop the current run and return queued messages to the input box')}
              title={t('停止当前执行并将排队消息撤回输入框', 'Stop the current run and return queued messages to the input box')}
            >
              <Square size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
      <div className="composer-footer">
        {bottomLeftControl ? (
          <div className="composer-controls-left">{bottomLeftControl}</div>
        ) : null}
        {(footerStatus || footerHint) && (
          <span className="composer-footer-text" role="status">{footerStatus || footerHint}</span>
        )}
        <div className="composer-controls-right">
          {footerRecordAction ? (
            <button type="button" className="composer-record-link" onClick={footerRecordAction}>
              {t('打开发送记录', 'Open send records')}
            </button>
          ) : null}
          {bottomRightControl}
        </div>
      </div>
    </div>
  );
}

function BotProfile({ api, centerApi, bot, page, onSaved }: {
  api: DesktopPanelApi;
  centerApi: DesktopPanelApi;
  bot: BotRecord;
  page: 'profile' | 'management';
  onSaved: (bot: BotRecord) => void;
}) {
  const t = useText();
  const [name, setName] = useState(bot.role);
  const [description, setDescription] = useState(bot.description ?? '');
  const [cwd, setCwd] = useState(bot.cwd);
  const [cwdRevision, setCwdRevision] = useState<number | null>(null);
  const [cwdFailed, setCwdFailed] = useState(false);
  const [cwdNotice, setCwdNotice] = useState<string | null>(null);
  const [cwdError, setCwdError] = useState<string | null>(null);
  const [cwdOpened, setCwdOpened] = useState(false);
  const [profileBusy, setProfileBusy] = useState(false);
  const [cwdBusy, setCwdBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [profileSaved, setProfileSaved] = useState(false);
  const profileInFlight = useRef(false);
  const cwdInFlight = useRef(false);
  const mountedRef = useRef(true);
  const profileSavedTimerRef = useRef<number | null>(null);
  const dirty = useRef(false);
  const cwdDirty = useRef(false);
  const cwdFetchRef = useRef(0);
  // 最近一次中心权威（或回退）值：编辑比对基准，不以目录侧旧值判定变化。
  const cwdBaseline = useRef(bot.cwd);
  const isArchived = Boolean(bot.archivedAt);
  // cwd 读写走中心 api（broker ops 不需要目标 Host 在线）；profile 仍用 scopedApi。
  const centerOnline = centerApi.transportConnected;
  const centerSess = sessionKey(centerApi.identity);
  const shouldLoadCwd = cwdOpened || page === 'management';

  const clearProfileSavedTimer = useCallback(() => {
    if (profileSavedTimerRef.current !== null) {
      window.clearTimeout(profileSavedTimerRef.current);
      profileSavedTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearProfileSavedTimer();
    };
  }, [clearProfileSavedTimer]);

  useEffect(() => {
    if (page === 'management') setCwdOpened(true);
  }, [page]);
  useEffect(() => {
    if (!dirty.current && !locked) { setName(bot.role); setDescription(bot.description ?? ''); }
    if (!cwdDirty.current) setCwd(bot.cwd);
  }, [bot.role, bot.description, bot.cwd, locked]);
  // bot.cwd 变化（目录合并中心值）时同步基准。
  useEffect(() => {
    if (!cwdDirty.current) cwdBaseline.current = bot.cwd;
  }, [bot.cwd]);

  // 中心权威 cwd 读取；identity/目标在 effect 入口快照，迟到结果被 fetchRef 丢弃。
  const loadCwd = useCallback(async () => {
    const fetchId = ++cwdFetchRef.current;
    const identity = centerApi.identity;
    if (!identity || !centerApi.transportConnected) {
      setCwdRevision(null);
      setCwdFailed(false);
      return;
    }
    try {
      const config = await centerApi.broker(identity, 'center_bot_cwd_get', { deviceId: bot.deviceId, botId: bot.botId });
      if (!mountedRef.current || cwdFetchRef.current !== fetchId) return;
      setCwdRevision(config.revision);
      setCwdFailed(false);
      setCwdError(null);
      if (!cwdDirty.current) setCwd(config.value ?? bot.cwd);
      cwdBaseline.current = config.value ?? bot.cwd;
    } catch {
      if (!mountedRef.current || cwdFetchRef.current !== fetchId) return;
      setCwdRevision(null);
      setCwdFailed(true);
    }
  }, [centerApi, bot.deviceId, bot.botId, bot.cwd]);
  const loadCwdRef = useRef(loadCwd);
  useEffect(() => { loadCwdRef.current = loadCwd; }, [loadCwd]);

  // 管理页首次打开时读取修订。抽屉内切页保留草稿，目标或会话改变时重置。
  const cwdIdentity = bot.botId + '@' + bot.deviceId;
  const lastIdentityRef = useRef('');
  useEffect(() => {
    const identityKey = cwdIdentity + '|' + centerSess;
    const changed = lastIdentityRef.current !== identityKey;
    lastIdentityRef.current = identityKey;
    if (changed) {
      cwdDirty.current = false;
      cwdBaseline.current = bot.cwd;
      setCwdNotice(null);
      setCwdError(null);
      setCwd(bot.cwd);
    }
    // 修订一律作废再重读：同会话重连、身份切换、离开/挂载都会先失效旧请求。
    cwdFetchRef.current++;
    setCwdRevision(null);
    setCwdFailed(false);
    if (shouldLoadCwd) void loadCwdRef.current();
    return () => { cwdFetchRef.current++; };
  }, [cwdIdentity, centerSess, centerOnline, shouldLoadCwd]);

  async function save() {
    const identity = api.identity;
    if (!identity || !api.transportConnected || profileInFlight.current || locked || isArchived) return;
    if (!name.trim()) { setError(t('请输入 Bot 名称。', 'Enter a bot name.')); return; }
    profileInFlight.current = true;
    setProfileBusy(true);
    setError(null);
    try {
      const updated = await api.call(identity, 'updateBotProfile', { botId: bot.botId, name: name.trim(), description: description.trim() });
      if (!mountedRef.current || sessionKey(api.identity) !== sessionKey(identity)) return;
      dirty.current = false;
      setName(updated.role);
      setDescription(updated.description ?? '');
      clearProfileSavedTimer();
      setProfileSaved(true);
      profileSavedTimerRef.current = window.setTimeout(() => {
        profileSavedTimerRef.current = null;
        if (mountedRef.current) setProfileSaved(false);
      }, 2000);
      onSaved(updated);
    } catch (e) {
      if (!mountedRef.current || sessionKey(api.identity) !== sessionKey(identity)) return;
      if (!isNotSent(e) && !(e && typeof e === 'object' && (e as { outcome?: string }).outcome === 'responded')) setLocked(true);
      setError(t(`资料保存失败：${errText(e)}。结果未确认时请读取并采用远端资料核对，不会自动重发。`, `Failed to save profile: ${errText(e)}. When unconfirmed, reload remote profile to verify; it will not auto-retry.`));
    } finally {
      profileInFlight.current = false;
      if (mountedRef.current) setProfileBusy(false);
    }
  }

  async function adoptRemote() {
    const identity = api.identity;
    if (!identity || !api.transportConnected || profileInFlight.current) return;
    profileInFlight.current = true;
    setProfileBusy(true);
    try {
      const items = await api.call(identity, 'listBots', {});
      if (!mountedRef.current || sessionKey(api.identity) !== sessionKey(identity)) return;
      const fresh = items.find((item) => item.botId === bot.botId);
      if (!fresh) { setError(t('远端没有此 Bot；保留草稿与锁定。', 'Bot not found remotely; draft and lock kept.')); return; }
      dirty.current = false;
      setName(fresh.role);
      setDescription(fresh.description ?? '');
      setLocked(false);
      setError(null);
      onSaved(fresh);
    } catch (e) {
      if (mountedRef.current && sessionKey(api.identity) === sessionKey(identity)) {
        setError(t(`读取远端资料失败：${errText(e)}；保留草稿与锁定。`, `Failed to load remote profile: ${errText(e)}; draft and lock kept.`));
      }
    } finally {
      profileInFlight.current = false;
      if (mountedRef.current) setProfileBusy(false);
    }
  }

  const trimmedCwd = cwd.trim();
  const cwdChanged = trimmedCwd !== cwdBaseline.current && trimmedCwd !== '';
  const cwdSavable = cwdChanged && cwdRevision !== null;

  async function saveCwd() {
    const identity = centerApi.identity;
    if (!identity || !centerOnline || cwdInFlight.current || isArchived || !cwdSavable) return;
    cwdInFlight.current = true;
    cwdFetchRef.current += 1;
    setCwdBusy(true);
    setCwdError(null);
    setCwdNotice(null);
    try {
      const config = await centerApi.broker(identity, 'center_bot_cwd_set', {
        deviceId: bot.deviceId,
        botId: bot.botId,
        expectedRevision: cwdRevision,
        value: trimmedCwd,
      });
      if (!mountedRef.current || sessionKey(centerApi.identity) !== sessionKey(identity)) return;
      setCwdRevision(config.revision);
      cwdDirty.current = false;
      cwdBaseline.current = config.value ?? trimmedCwd;
      setCwd(config.value ?? trimmedCwd);
      setCwdNotice(t('已保存到中心；目标 Host 空闲后生效，运行中的任务保持原目录，不会移动文件。', 'Saved to center; applies when the target host is idle without moving files.'));
      onSaved({ ...bot, cwd: config.value ?? trimmedCwd });
    } catch (e) {
      if (!mountedRef.current || sessionKey(centerApi.identity) !== sessionKey(identity)) return;
      const code = (e as { code?: string })?.code;
      if (code === 'REVISION_CONFLICT' || code === 'REQUEST_CONFLICT') {
        setCwdRevision(null);
        setCwdError(t('工作目录已被其他修改占用；请重新读取后再保存。', 'Working directory was modified elsewhere; reload before saving.'));
      } else {
        setCwdError(t('工作目录保存失败：', 'Failed to save working directory: ') + errText(e));
      }
    } finally {
      cwdInFlight.current = false;
      if (mountedRef.current) setCwdBusy(false);
    }
  }

  if (page === 'management') return (
    <div className="form-grid inspector-profile-form" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
      <label className="field">
        {t('工作目录', 'Working directory')}
        <input
          value={cwd}
          disabled={cwdBusy || isArchived}
          placeholder={t('目标设备上的绝对路径', 'Absolute path on target device')}
          onChange={(e) => { cwdDirty.current = true; setCwd(e.target.value); setCwdNotice(null); }}
        />
      </label>
      <p className="hint">
        {centerOnline
          ? t('保存后将在 Bot 空闲时生效。', 'Takes effect when the bot becomes idle.')
          : t('当前未连接中心，暂以只读展示本机工作目录；连接中心后可修改并同步。', 'Not connected to center; showing read-only local path until connected.')}
      </p>
      {cwdNotice ? <div className="status" role="status">{cwdNotice}</div> : null}
      {centerOnline && (cwdError || cwdFailed) ? <ErrorNotice compact error={cwdError ?? t('无法读取工作目录。', 'Unable to read working directory.')} /> : null}
      <ActionBar align="start" className="form-actions">
        <button type="button" className="secondary-button" onClick={() => void saveCwd()} disabled={cwdBusy || isArchived || !centerOnline || !cwdSavable}>
          {cwdBusy ? t('正在保存工作目录…', 'Saving directory…') : t('保存工作目录', 'Save working directory')}
        </button>
        {centerOnline && (cwdFailed || (cwdError && cwdRevision === null)) ? (
          <button type="button" className="secondary-button" disabled={cwdBusy || !centerOnline} onClick={() => void loadCwdRef.current()}>
            {t('重新读取工作目录', 'Reload working directory')}
          </button>
        ) : null}
      </ActionBar>
    </div>
  );

  return (
    <div className="form-grid inspector-profile-form" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
      <label className="field">
        {t('名称', 'Name')}
        <input
          value={name}
          maxLength={120}
          disabled={profileBusy || locked || isArchived}
          onChange={(e) => { dirty.current = true; clearProfileSavedTimer(); setProfileSaved(false); setName(e.target.value); }}
        />
      </label>
      <label className="field">
        {t('一句话简介', 'Short description')}
        <textarea
          value={description}
          maxLength={2000}
          disabled={profileBusy || locked || isArchived}
          onChange={(e) => { dirty.current = true; clearProfileSavedTimer(); setProfileSaved(false); setDescription(e.target.value); }}
        />
      </label>
      {error ? <ErrorNotice compact error={error} /> : null}
      <ActionBar align="start" className="form-actions">
        {locked ? (
          <button type="button" className="secondary-button" disabled={profileBusy || !api.transportConnected} onClick={() => void adoptRemote()}>
            {t('采用远端资料', 'Adopt remote profile')}
          </button>
        ) : null}
        <button type="button" className="primary-button" onClick={() => void save()} disabled={profileBusy || locked || isArchived || !api.transportConnected}>
          {profileBusy ? t('正在保存资料…', 'Saving profile…') : t('保存资料', 'Save profile')}
        </button>
        {profileSaved ? <span className="status online" role="status">{t('✓ 已保存', '✓ Saved')}</span> : null}
      </ActionBar>
    </div>
  );
}

type InspectorDetail = BotSettingsTab | 'management';
type InspectorTab = 'profile' | InspectorDetail | 'raw' | 'shower' | 'browser';

interface InspectorPage {
  id: InspectorDetail;
  label: string;
  Icon: LucideIcon;
}

function PrimaryChatPane({
  api: historyApi,
  directoryUnknown,
  centerApi,
  bot,
  readScope,
  deviceName,
  devicePlatform,
  onProfileSaved,
  onBotUpdated,
  onBotDeleted,
  onLiveActivity,
  onOpenPrivateChats,
  onOpenSendRecords,
  onOpenCenterAdmin,
  initialClearedThroughEntryId = 0,
  onClearedThroughEntryId,
  focusComposer = false,
  inspectorRequest = null,
  onInspectorRequestConsumed,
  listCollapsed = false,
  onExpandSidebar,
  expandSidebarButtonRef,
  questionnaireRequestId,
  onQuestionnaireFocused,
  transcriptVisible = true,
  readPoint,
  unreadAfter,
  onRead,
  centerInterrupted = false,
  pageActive = true,
  chatWorkspaceActive = pageActive,
  knownBots,
  tasks = [],
  taskBots = [],
  taskScopeKey = 'none',
  jumpedTaskId = null,
  jumpedStepId = null,
  waitingTaskOffset = 0,
  returnTaskId = null,
  taskActionFailure = null,
  taskActionRetrying = false,
  onClearTaskQuote,
  onCycleWaitingTask,
  onOpenTask,
  onReturnToTask,
  onRunTaskAction,
  onRetryTaskAction,
  onDismissTaskAction,
  filesTransport = null,
  quoteFileRequest = null,
  onQuoteFileConsumed,
  otherAttentionBots = [],
  onJumpToAttentionBot,
}: {
  api: DesktopPanelApi;
  directoryUnknown: boolean;
  /** 未按目标在线收窄的原 api：仅中心权威操作（cwd get/set）使用。 */
  centerApi: DesktopPanelApi;
  bot: DesktopBotDirectoryEntry | BotRecord;
  readScope: BotReadScope;
  /** 目录侧设备显示名（仅展示）。 */
  deviceName: string;
  /** 目录侧设备平台徽标（DevicesDirectoryItem.platform）；BotRecord 无此字段，缺省回退 host。 */
  devicePlatform?: string;
  onProfileSaved: (bot: BotRecord) => void;
  onBotUpdated: (patch: Partial<DesktopBotDirectoryEntry> & { botId: string }) => void;
  onBotDeleted: (botId: string) => void;
  onLiveActivity?: () => void;
  /** 打开该 Bot 参与的私聊列表（只读，默认不选对话）。 */
  onOpenPrivateChats?: (bot: BotRecord) => void;
  onOpenSendRecords?: (target: SendRecordsTarget) => void;
  onOpenCenterAdmin?: (tab?: CenterAdminTab) => void;
  initialClearedThroughEntryId?: number;
  onClearedThroughEntryId?: (cutoff: number) => void;
  focusComposer?: boolean;
  inspectorRequest?: { tab: InspectorTab; seq: number } | null;
  onInspectorRequestConsumed?: (seq: number) => void;
  listCollapsed?: boolean;
  onExpandSidebar?: () => void;
  expandSidebarButtonRef?: RefObject<HTMLButtonElement | null>;
  questionnaireRequestId?: string;
  onQuestionnaireFocused?: (id: string) => void;
  transcriptVisible?: boolean;
  readPoint?: ReadPoint;
  unreadAfter?: number;
  onRead: (point: ReadPoint) => void;
  centerInterrupted?: boolean;
  pageActive?: boolean;
  chatWorkspaceActive?: boolean;
  knownBots?: readonly KnownBotSummary[];
  tasks?: GlobalTask[];
  taskBots?: TaskBotOption[];
  taskScopeKey?: string;
  jumpedTaskId?: string | null;
  jumpedStepId?: string | null;
  waitingTaskOffset?: number;
  returnTaskId?: string | null;
  taskActionFailure?: PendingTaskChatAction | null;
  taskActionRetrying?: boolean;
  onClearTaskQuote?: () => void;
  onCycleWaitingTask?: () => void;
  onOpenTask?: (taskId: string, openEdit?: boolean) => void;
  onReturnToTask?: (taskId: string) => void;
  onRunTaskAction?: (action: PendingTaskChatActionInput, options?: { rethrow?: boolean }) => Promise<boolean>;
  onRetryTaskAction?: () => void;
  onDismissTaskAction?: () => void;
  filesTransport?: CenterFilesTransport | null;
  quoteFileRequest?: QuoteFileRequest | null;
  onQuoteFileConsumed?: (seq: number) => void;
  otherAttentionBots?: readonly CrossBotAttentionItem[];
  onJumpToAttentionBot?: (target: CrossBotAttentionItem) => void;
}) {
  const t = useText();
  const notice = useNotice();
  const identity = historyApi.identity;
  const sess = sessionKey(identity);
  // 只有已打开的历史和观察流沿用旧连接，不能把最后一次在线当作新动作的依据。
  const api = useMemo(() => directoryUnknown && identity
    ? targetApi(historyApi, bot.deviceId, false) : historyApi, [historyApi, identity, directoryUnknown, bot.deviceId]);
  const readRevision = useSyncExternalStore(readScope.subscribe, readScope.snapshot);
  const readsActive = readScope.isCurrent(readRevision);
  const onBotDeletedRef = useRef(onBotDeleted);
  onBotDeletedRef.current = onBotDeleted;
  const online = api.transportConnected && readsActive;
  const historyOnline = historyApi.transportConnected && readsActive;
  /** 目标离线时带设备/Bot 上下文；其余错误原样 code: message。 */
  const tErr = (e: unknown): string =>
    isTargetOfflineError(e) ? t(`目标 ${deviceName}（${bot.role}）离线：`, `${deviceName} (${bot.role}) is offline: `) + errText(e) : errText(e);
  const isArchived = Boolean(bot.archivedAt);
  const isPrimary = Boolean(bot.isPrimary);
  const compactOverlay = useCompactLayout(INSPECTOR_COMPACT_QUERY);
  const composerTarget = { kind: 'primary' as const, id: bot.botId, conversationId: bot.primaryConversationId };
  const composer = useChatComposer({ api, identity: pageActive ? identity : null, target: composerTarget });

  const [sendState, setSendState] = useState<'idle' | 'sending'>('idle');
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendNotice, setSendNotice] = useState<SendNotice | null>(null);
  const [lastSendRecordId, setLastSendRecordId] = useState<string>();
  const [slashBusy, setSlashBusy] = useState<SlashCommandName | null>(null);
  const lockedRef = useRef(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab | null>(null);
  const browserOpen = inspectorTab === 'browser';
  const inspectorWorkspaceVisible = pageActive && chatWorkspaceActive;
  const inspectorWorkspaceVisibleRef = useRef(inspectorWorkspaceVisible);
  inspectorWorkspaceVisibleRef.current = inspectorWorkspaceVisible;
  const inspectorDialogOpen = inspectorWorkspaceVisible && inspectorTab !== null && !browserOpen;
  const browserDialogOpen = inspectorWorkspaceVisible && browserOpen;
  const [chatSearch, setChatSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButtonRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const inspectorTriggerRef = useRef<HTMLElement | null>(null);
  const browserTriggerRef = useRef<HTMLElement | null>(null);
  const confirmTriggerRef = useRef<HTMLElement | null>(null);
  const composerRef = useRef<FileMentionEditorHandle | null>(null);
  const transcriptScrollRef = useRef<HTMLElement | null>(null);
  const autoFocusedRef = useRef(false);
  const { density, toggleDensity } = useChatDensity();
  const [activeQuestionnaire, setActiveQuestionnaire] = useState<ActiveDockableQuestionnaire | null>(null);
  const { quoteReply, setQuoteReply, pastedTexts: pastedTextAttachments, addPastedText } = composer;
  const [contextStatus, setContextStatus] = useState<ContextStatus | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextPopoverOpen, setContextPopoverOpen] = useState(false);
  const contextReqSeqRef = useRef(0);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [botSkills, setBotSkills] = useState<SlashSkillItem[]>([]);
  const connectedToCenter = Boolean(
    centerApi.identity?.kind === 'relay' && centerApi.transportConnected && !centerInterrupted,
  );
  /** 本聊天最新的 Host 准入状态（Host-queued 回执中的 admission）；null 表示无等待项。 */
  const [turnAdmission, setTurnAdmission] = useState<TurnAdmissionView | null>(null);
  const lastEditedAdmissionRef = useRef<{
    sess: string;
    botId: string;
    requestId: string;
    text: string;
    bodyParts?: BodyPart[];
    attachments: string[];
  } | null>(null);
  /** 抽屉 Portal 容器：回调 ref + state 保证首帧即挂到 stageEl，避免先落 document.body 再跳迁。 */
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const setStageRef = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    setStageEl(node);
  }, []);
  const inspectorContentRef = useRef<HTMLDivElement | null>(null);
  const inspectorBodyRef = useRef<HTMLDivElement | null>(null);
  const inspectorTitleRef = useRef<HTMLHeadingElement | null>(null);
  const previousInspectorTabRef = useRef<InspectorTab | null>(null);
  const profileScrollRef = useRef(0);

  const [manageAction, setManageAction] = useState<'setPrimary' | 'archive' | 'unarchive' | 'delete' | 'clear' | null>(null);
  const [manageError, setManageError] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearDone, setClearDone] = useState(false);
  const initialCutoff = readClearedThroughEntryId(initialClearedThroughEntryId) ?? 0;
  const [clearedThroughEntryId, setClearedThroughEntryId] = useState<number>(initialCutoff);
  const cutoffRef = useRef<number>(initialCutoff);
  const onClearedThroughEntryIdRef = useRef(onClearedThroughEntryId);
  onClearedThroughEntryIdRef.current = onClearedThroughEntryId;
  const onInspectorRequestConsumedRef = useRef(onInspectorRequestConsumed);
  onInspectorRequestConsumedRef.current = onInspectorRequestConsumed;
  const manageInFlightRef = useRef(false);
  const manageBusy = manageAction !== null;
  const [taskBannerBusy, setTaskBannerBusy] = useState(false);

  const resolvedTaskContext = useMemo(
    () =>
      resolveBotChatTaskContext({
        tasks,
        botDeviceId: bot.deviceId,
        botId: bot.botId,
        jumpedTaskId,
        jumpedStepId,
        waitingOffset: waitingTaskOffset,
      }),
    [tasks, bot.deviceId, bot.botId, jumpedTaskId, jumpedStepId, waitingTaskOffset],
  );
  const linkedTask = resolvedTaskContext.linkedTask;
  const focusedStep = resolvedTaskContext.focusedStep;
  const bannerTask = resolvedTaskContext.linkedTask;

  const onLiveActivityRef = useRef(onLiveActivity);
  onLiveActivityRef.current = onLiveActivity;

  const [transientEvent, setTransientEvent] = useState<MascotTransientEvent | null>(null);
  const transientTimerRef = useRef<number | null>(null);
  const transientActiveRef = useRef(true);
  const transientScope = `${sess}:${bot.botId}`;
  const transientScopeRef = useRef(transientScope);
  transientScopeRef.current = transientScope;
  const emitTransientEvent = useCallback((event: MascotTransientEvent, expectedScope?: string, durationMs = 1650) => {
    if (!transientActiveRef.current) return;
    if (expectedScope !== undefined && transientScopeRef.current !== expectedScope) return;
    if (transientTimerRef.current !== null) {
      window.clearTimeout(transientTimerRef.current);
      transientTimerRef.current = null;
    }
    setTransientEvent(event);
    transientTimerRef.current = window.setTimeout(() => {
      transientTimerRef.current = null;
      if (transientActiveRef.current) {
        setTransientEvent(null);
      }
    }, durationMs);
  }, []);
  useEffect(() => {
    transientActiveRef.current = true;
    return () => {
      transientActiveRef.current = false;
      if (transientTimerRef.current !== null) {
        window.clearTimeout(transientTimerRef.current);
        transientTimerRef.current = null;
      }
    };
  }, []);
  useEffect(() => {
    if (transientTimerRef.current !== null) {
      window.clearTimeout(transientTimerRef.current);
      transientTimerRef.current = null;
    }
    setTransientEvent(null);
  }, [transientScope]);

  /** 问卷提交复用现有 callCapabilityAction；deviceId/botId 取自当前身份与 Bot。 */
  const submitQuestionnaire = useCallback(
    async (installationId: string, input: QuestionnaireSubmitPayload): Promise<unknown> => {
      const originScope = transientScopeRef.current;
      const current = api.identity;
      if (isArchived || !identity || !current || !api.transportConnected ||
        current.profileId !== identity.profileId || current.targetDeviceId !== identity.targetDeviceId ||
        current.kind !== identity.kind || current.generation !== identity.generation) {
        throw Object.assign(new Error('NOT_CONNECTED: 没有活动连接身份'), { code: 'NOT_CONNECTED' });
      }
      const reply = await api.call(identity, 'callCapabilityAction', {
        installationId,
        action: 'answerQuestionnaire',
        request: {
          requestId: crypto.randomUUID(),
          deviceId: identity.targetDeviceId,
          botId: bot.botId,
          input,
        },
      });
      if (!input.cancelled) {
        emitTransientEvent('approving', originScope);
      }
      return reply?.result;
    },
    [api, identity, isArchived, bot.botId, emitTransientEvent],
  );

  // Private prompts are tied to this Host generation and never queued or sent as chat.
  const callPrivateChatControl = useCallback(<M extends 'vaultControl' | typeof GOOGLE_APPROVAL_ACTION,>(
    method: M,
    input: RemoteControlMethodMap[M]['params'],
  ) => {
    const current = api.identity;
    if (isArchived || !identity || !current || !api.transportConnected ||
      current.profileId !== identity.profileId || current.targetDeviceId !== identity.targetDeviceId ||
      current.kind !== identity.kind || current.generation !== identity.generation) {
      return Promise.reject({ code: 'NOT_CONNECTED' });
    }
    return api.call(identity, method, input);
  }, [api, identity, isArchived]);
  const submitVaultUnlock = useCallback(
    async (input: VaultUnlockSubmitPayload) => {
      const originScope = transientScopeRef.current;
      const result = await callPrivateChatControl('vaultControl', { action: 'respondUnlock', ...input });
      if (!input.cancelled) {
        emitTransientEvent('approving', originScope);
      }
      return result;
    },
    [callPrivateChatControl, emitTransientEvent],
  );
  const respondGoogleApproval = useCallback(
    async (input: GoogleApprovalSubmitPayload) => {
      const originScope = transientScopeRef.current;
      const result = await callPrivateChatControl(GOOGLE_APPROVAL_ACTION, input);
      if (!('cancelled' in input && input.cancelled)) {
        emitTransientEvent('approving', originScope);
      }
      return result;
    },
    [callPrivateChatControl, emitTransientEvent],
  );

  const fallbackCallBrowser = useMemo(
    () => createBrowserControlRequest(api, identity, bot.botId),
    [api, identity, bot.botId],
  );
  const browserProfileId = identity?.profileId;
  const browserDeviceId = identity?.targetDeviceId;
  const browserGeneration = identity?.generation;
  const browserConnectionKind = identity?.kind;
  const browserPlacementKey = browserDeviceId && browserProfileId
    ? `desktop-browser-placement:${JSON.stringify([browserProfileId, browserDeviceId])}`
    : '';
  const [browserPreference, setBrowserPreference] = useState<{ key: string; placement: 'client' | 'server' }>();
  let browserPlacement: 'client' | 'server' = 'client';
  if (browserPreference?.key === browserPlacementKey) {
    browserPlacement = browserPreference.placement;
  } else if (browserPlacementKey) {
    try { if (localStorage.getItem(browserPlacementKey) === 'server') browserPlacement = 'server'; } catch { /* storage may be unavailable */ }
  }
  const setBrowserPlacement = (placement: 'client' | 'server') => {
    setBrowserPreference({ key: browserPlacementKey, placement });
    try { if (browserPlacementKey) localStorage.setItem(browserPlacementKey, placement); } catch { /* retain in memory */ }
  };
  const nativeBrowser = useMemo(
    () => identity && isTauri() && !isArchived && /Windows|Linux/.test(navigator.userAgent)
      ? desktopNativeBrowser(api, identity, bot.botId) : undefined,
    [api, identity, bot.botId, isArchived],
  );
  const [localBrowser, setLocalBrowser] = useState<DesktopNativeBrowser>();
  useEffect(() => {
    if (!nativeBrowser) return;
    let active = true;
    void nativeBrowser.isLocalHost().then(local => {
      if (active) setLocalBrowser(local ? nativeBrowser : undefined);
    });
    return () => { active = false; };
  }, [nativeBrowser, online]);
  useEffect(() => {
    if (nativeBrowser && online && pageActive) void nativeBrowser.prepare(browserPlacement).catch(() => {});
  }, [nativeBrowser, online, pageActive, browserPlacement]);
  const callBrowser = useCallback(
    (input: Record<string, unknown>) => nativeBrowser
      ? nativeBrowser.request(input, browserPlacement)
      : fallbackCallBrowser(input),
    [nativeBrowser, browserPlacement, fallbackCallBrowser],
  );
  const subscribeBrowserFrames = useMemo(() => {
    if (!browserConnectionKind || !browserProfileId || !browserDeviceId || browserGeneration === undefined) return;
    return createBrowserFrameSubscriber(api, {
      kind: browserConnectionKind, profileId: browserProfileId,
      targetDeviceId: browserDeviceId, generation: browserGeneration,
    }, bot.botId);
  }, [api, bot.botId, browserProfileId, browserDeviceId, browserGeneration, browserConnectionKind]);
  const selectGoogleAccount = useCallback(
    async (selection: {
      email: string;
      requestId?: string;
      installationId?: string;
      conversationId?: number;
      cancelled?: boolean;
    }) => {
      if (!selection.cancelled && selection.email) {
        const reply = t(`请使用 Google 账号 ${selection.email} 继续处理刚才的请求。`, `Please continue using Google account ${selection.email}.`);
        composer.editText(composer.text ? `${composer.text}\n${reply}` : reply);
      }
      return { selected: selection.email };
    },
    [composer, t],
  );
  const googleSetupBridge = useMemo(
    () => (!isArchived ? createGoogleSetupDesktopBridge() : null),
    [isArchived],
  );
  const googleContext = useMemo<GoogleChatCardContext>(
    () => ({
      api: identity ? api : centerApi,
      identity: identity ?? centerApi.identity,
      botId: bot.botId,
      setupBridge: googleSetupBridge,
      onOpenBrowser: () => setInspectorTab('browser'),
      onOpenCapabilities: () => setInspectorTab('capabilities'),
      onOpenCenterAdmin: onOpenCenterAdmin ? () => onOpenCenterAdmin('google') : undefined,
      onSelectGoogleAccount: selectGoogleAccount,
    }),
    [
      api,
      bot.botId,
      centerApi,
      googleSetupBridge,
      identity,
      onOpenCenterAdmin,
      selectGoogleAccount,
    ],
  );
  const toolScopeKey = JSON.stringify([
    identity?.profileId, identity?.targetDeviceId, identity?.kind, identity?.generation,
    bot.botId, bot.primaryConversationId, online,
  ]);

  useEffect(() => {
    setManageError(null);
    setConfirmArchive(false);
    setConfirmDelete(false);
    setConfirmClear(false);
    setActiveQuestionnaire(null);
    setContextStatus(null);
    setContextPopoverOpen(false);
    setModelPopoverOpen(false);
  }, [composer.key]);

  const lastInspectorSeqRef = useRef(0);
  useEffect(() => {
    if (inspectorRequest && inspectorRequest.seq !== lastInspectorSeqRef.current) {
      lastInspectorSeqRef.current = inspectorRequest.seq;
      setInspectorTab(inspectorRequest.tab);
      onInspectorRequestConsumedRef.current?.(inspectorRequest.seq);
    }
  }, [inspectorRequest]);

  useLayoutEffect(() => {
    const previous = previousInspectorTabRef.current;
    previousInspectorTabRef.current = inspectorTab;
    if (previous === 'management' && inspectorTab !== previous) {
      setConfirmArchive(false);
      setConfirmDelete(false);
      setConfirmClear(false);
    }
    if (!inspectorTab) {
      profileScrollRef.current = 0;
      return;
    }
    const body = inspectorBodyRef.current;
    if (!body || !previous || previous === inspectorTab) return;
    if (inspectorTab === 'profile') {
      body.scrollTop = profileScrollRef.current;
      const trigger = body.querySelector<HTMLButtonElement>(`[data-inspector-page="${previous}"]`);
      (trigger ?? inspectorTitleRef.current)?.focus();
    } else {
      body.scrollTop = 0;
      inspectorTitleRef.current?.focus({ preventScroll: true });
    }
  }, [inspectorTab]);
  /** 统一 Shower 面板的平台无关 RPC 适配：方法名/扁平参数由面板给出，身份仍取当前连接。 */
  const callShower = useCallback(
    (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const current = api.identity;
      if (!current) return Promise.reject(new Error('NOT_CONNECTED: 没有活动连接身份'));
      // 直接从 api 调用同一方法（保留 this 绑定）；方法名由面板限定为六个 Shower 控制方法。
      const rawApi = api as unknown as {
        call: (identity: DesktopIdentity, method: string, params: Record<string, unknown>) => Promise<unknown>;
      };
      return rawApi.call(current, method, params);
    },
    [api],
  );

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const refreshContextStatus = useCallback(async () => {
    const current = api.identity;
    if (!current || !api.transportConnected || !readsActive || isArchived) {
      return;
    }
    const reqSeq = ++contextReqSeqRef.current;
    setContextLoading(true);
    try {
      const status = await api.call(current, 'contextStatus', { botId: bot.botId });
      if (!mountedRef.current || contextReqSeqRef.current !== reqSeq || sessionKey(api.identity) !== sess) return;
      setContextStatus(status ?? null);
    } catch {
      if (!mountedRef.current || contextReqSeqRef.current !== reqSeq || sessionKey(api.identity) !== sess) return;
      setContextStatus(null);
    } finally {
      if (mountedRef.current && contextReqSeqRef.current === reqSeq) {
        setContextLoading(false);
      }
    }
  }, [api, bot.botId, isArchived, readsActive, sess]);

  useEffect(() => {
    if (!pageActive || !online || isArchived || !identity) return;
    void refreshContextStatus();
  }, [pageActive, online, isArchived, identity, bot.botId, refreshContextStatus]);

  useEffect(() => {
    const cid = centerApi.identity;
    if (!connectedToCenter || !cid || isArchived || !pageActive) {
      setBotSkills([]);
      return;
    }
    let cancelled = false;
    void centerApi
      .broker(cid, 'center_bot_capabilities_get', { deviceId: bot.deviceId, botId: bot.botId })
      .then((entries) => {
        if (cancelled || !mountedRef.current || !Array.isArray(entries)) return;
        const next: SlashSkillItem[] = [];
        for (const entry of entries) {
          if (
            entry?.installation?.kind === 'skill' &&
            entry.installation.enabled &&
            entry.installation.activation?.status === 'enabled' &&
            entry.config?.enabled
          ) {
            const name =
              entry.installation.ownerBot?.skillName?.trim() ||
              entry.installation.displayName?.trim() ||
              '';
            if (name) {
              next.push({
                name,
                description:
                  entry.installation.displayName && entry.installation.displayName !== name
                    ? entry.installation.displayName
                    : undefined,
              });
            }
          }
        }
        setBotSkills(next);
      })
      .catch(() => {
        if (!cancelled && mountedRef.current) setBotSkills([]);
      });
    return () => {
      cancelled = true;
    };
  }, [centerApi, connectedToCenter, bot.deviceId, bot.botId, isArchived, pageActive]);

  const addPastedTextAttachment = useCallback(
    (content: string) => {
      addPastedText(content);
      if (sendError) setSendError(null);
      if (lastSendRecordId) setSendNotice(null);
    },
    [lastSendRecordId, addPastedText, sendError],
  );

  const handleQuoteReply = useCallback(
    (payload: SelectionQuotePayload) => {
      const trimmed = payload.text.trim();
      if (isArchived || !trimmed) return;
      setEditingTurn(null);
      setQuoteReply({
        turnId: payload.turnId,
        text: trimmed,
      });
      window.setTimeout(() => composerRef.current?.focus(), 0);
    },
    [isArchived, setQuoteReply],
  );

  const isCurrentSession = useCallback(() =>
    mountedRef.current && sessionKey(historyApi.identity) === sess && readScope.isCurrent(readRevision), [historyApi, sess, readScope, readRevision]);

  async function handleSetPrimary() {
    if (!identity || !online || manageInFlightRef.current || isPrimary || isArchived) return;
    manageInFlightRef.current = true;
    setManageAction('setPrimary');
    setManageError(null);
    try {
      const updated = await api.call(identity, 'setPrimaryBot', { botId: bot.botId });
      if (!mountedRef.current || sessionKey(api.identity) !== sess) return;
      onBotUpdated({
        ...(updated && typeof updated === 'object' ? (updated as Partial<BotRecord>) : {}),
        botId: bot.botId,
        isPrimary: true,
      });
    } catch (e) {
      if (mountedRef.current && sessionKey(api.identity) === sess) {
        setManageError(t('设为主 Bot 失败：', 'Could not set as primary bot: ') + tErr(e));
        reportUnlessTargetOffline(api, e);
      }
    } finally {
      manageInFlightRef.current = false;
      if (mountedRef.current) setManageAction(null);
    }
  }

  async function handleArchive() {
    if (!identity || !online || manageInFlightRef.current || isPrimary || isArchived) return;
    manageInFlightRef.current = true;
    setManageAction('archive');
    setManageError(null);
    try {
      const updated = await api.call(identity, 'archiveBot', { botId: bot.botId });
      if (!mountedRef.current || sessionKey(api.identity) !== sess) return;
      const archivedAt =
        updated &&
        typeof updated === 'object' &&
        'archivedAt' in updated &&
        typeof (updated as { archivedAt?: unknown }).archivedAt === 'string'
          ? (updated as { archivedAt: string }).archivedAt
          : new Date().toISOString();
      setConfirmArchive(false);
      onBotUpdated({
        ...(updated && typeof updated === 'object' ? (updated as Partial<BotRecord>) : {}),
        botId: bot.botId,
        archivedAt,
        isPrimary: false,
      });
    } catch (e) {
      if (mountedRef.current && sessionKey(api.identity) === sess) {
        setManageError(t(`归档失败：${tErr(e)}`, `Archive failed: ${tErr(e)}`));
        reportUnlessTargetOffline(api, e);
      }
    } finally {
      manageInFlightRef.current = false;
      if (mountedRef.current) setManageAction(null);
    }
  }

  async function handleUnarchive() {
    if (!identity || !online || manageInFlightRef.current || !isArchived) return;
    manageInFlightRef.current = true;
    setManageAction('unarchive');
    setManageError(null);
    try {
      const updated = await api.call(identity, 'unarchiveBot', { botId: bot.botId });
      if (!mountedRef.current || sessionKey(api.identity) !== sess) return;
      onBotUpdated({
        ...(updated && typeof updated === 'object' ? (updated as Partial<BotRecord>) : {}),
        botId: bot.botId,
        archivedAt: null,
      });
    } catch (e) {
      if (mountedRef.current && sessionKey(api.identity) === sess) {
        setManageError(t('恢复失败：', 'Restore failed: ') + tErr(e));
        reportUnlessTargetOffline(api, e);
      }
    } finally {
      manageInFlightRef.current = false;
      if (mountedRef.current) setManageAction(null);
    }
  }

  async function handleDelete() {
    if (!identity || !online || manageInFlightRef.current || isPrimary) return;
    manageInFlightRef.current = true;
    setManageAction('delete');
    setManageError(null);
    readScope.suspend();
    let deleted = false;
    try {
      await deleteBotAndVerify(
        () => api.call(identity, 'deleteBot', { botId: bot.botId }),
        () => api.call(identity, 'getBot', { botId: bot.botId }),
      );
      deleted = true;
      if (!mountedRef.current || sessionKey(api.identity) !== sess) return;
      setConfirmDelete(false);
      onBotDeleted(bot.botId);
    } catch (e) {
      if (mountedRef.current && sessionKey(api.identity) === sess) {
        setManageError(t('删除失败：', 'Delete failed: ') + tErr(e));
      }
    } finally {
      if (!deleted) readScope.resume();
      manageInFlightRef.current = false;
      if (mountedRef.current) setManageAction(null);
    }
  }

  function applyConfirmedClear(clearBoardKey: string, clearedId: number): boolean {
    chatBoard.invalidate(clearBoardKey);
    if (sessionKey(api.identity) === sess && clearedId > 0) {
      onClearedThroughEntryIdRef.current?.(clearedId);
    }
    if (!mountedRef.current || sessionKey(api.identity) !== sess) return false;
    applyCutoff(clearedId);
    setEditingTurn(null);
    setTurnAdmission(null);
    setConfirmClear(false);
    setSendError(null);
    setManageError(null);
    return true;
  }

  async function handleClearHistory() {
    if (!identity || !online || manageInFlightRef.current || slashBusy !== null || isArchived) return;
    const clearBoardKey = botBoardKey(`${identity.profileId}|${identity.kind}`, identity.targetDeviceId, bot.botId);
    manageInFlightRef.current = true;
    setManageAction('clear');
    setManageError(null);
    setClearDone(false);
    try {
      const result = (await api.call(identity, 'clearHistory', { botId: bot.botId })) as ClearHistoryResult;
      const clearedId = readClearedThroughEntryId(
        (result as { clearedThroughEntryId?: unknown } | null | undefined)?.clearedThroughEntryId,
      ) ?? 0;
      if (!applyConfirmedClear(clearBoardKey, clearedId)) return;
      composerSessionSeqRef.current += 1;
      setClearDone(true);
      void loadRawLatest('full');
      void refreshContextStatus();
      window.setTimeout(() => {
        if (mountedRef.current) setClearDone(false);
      }, 2200);
    } catch (e) {
      if (!mountedRef.current || sessionKey(api.identity) !== sess) return;
      const { message, isUnknown } = describeClearError(t('清空对话', 'Clear conversation'), e, api.transportConnected, tErr, t);
      setManageError(message);
      if (isUnknown && api.transportConnected) void loadRawLatest('full');
      reportUnlessTargetOffline(api, e);
    } finally {
      manageInFlightRef.current = false;
      if (mountedRef.current) setManageAction(null);
    }
  }

  const [editingTurn, setEditingTurn] = useState<{
    sess: string;
    readRevision: number;
    botId: string;
    entryId: number;
    text: string;
    bodyParts: BodyPart[];
    attachments: ImageAttachment[];
  } | null>(null);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const activeEditing =
    editingTurn && editingTurn.sess === sess && editingTurn.readRevision === readRevision && editingTurn.botId === bot.botId
      ? editingTurn
      : null;
  const [editorPreviewFile, setEditorPreviewFile] = useState<CenterFileRecord | null>(null);
  const uploadStrip = useUploadProgressStripState(
    pageActive && chatWorkspaceActive && !isArchived && Boolean(filesTransport),
  );
  const composerSessionSeqRef = useRef(0);
  const activeComposerCtxRef = useRef({
    sess,
    botId: bot.botId,
    composerKey: composer.key,
    editEntryId: activeEditing?.entryId ?? null,
    composerSessionSeq: composerSessionSeqRef.current,
    active: pageActive && chatWorkspaceActive && !isArchived,
    locked: Boolean(composer.attempt || sendState !== 'idle' || isArchived),
  });
  activeComposerCtxRef.current = {
    sess,
    botId: bot.botId,
    composerKey: composer.key,
    editEntryId: activeEditing?.entryId ?? null,
    composerSessionSeq: composerSessionSeqRef.current,
    active: pageActive && chatWorkspaceActive && !isArchived,
    locked: Boolean(composer.attempt || sendState !== 'idle' || isArchived),
  };
  const latestComposerRef = useRef({
    sess,
    botId: bot.botId,
    key: composer.key,
    text: composer.text,
    files: composer.files,
    attachments: composer.attachments,
    bodyParts: composer.bodyParts,
    pastedTextCount: pastedTextAttachments.length,
    attempt: composer.attempt,
    editText: composer.editText,
    activeEditing: Boolean(activeEditing),
  });
  latestComposerRef.current = {
    sess,
    botId: bot.botId,
    key: composer.key,
    text: composer.text,
    files: composer.files,
    attachments: composer.attachments,
    bodyParts: composer.bodyParts,
    pastedTextCount: pastedTextAttachments.length,
    attempt: composer.attempt,
    editText: composer.editText,
    activeEditing: Boolean(activeEditing),
  };
  const dropOriginCtxRef = useRef<typeof activeComposerCtxRef.current | null>(null);

  const insertUploadedFilesIfSameContext = useCallback(
    (
      origin: typeof activeComposerCtxRef.current | null,
      uploaded: readonly CenterFileRecord[],
      skipped: readonly string[] = [],
    ) => {
      if (skipped.length > 0) {
        notice.notify({
          id: 'chat-files-drop-skipped',
          tone: 'warning',
          title: t('部分项目已跳过（不支持文件夹或符号链接）', 'Some items were skipped (folders/symlinks unsupported)'),
          detail: skipped.join(t('、', ', ')),
        });
      }
      if (uploaded.length === 0) return;
      const cur = activeComposerCtxRef.current;
      const sameTarget =
        origin !== null &&
        cur.active &&
        !cur.locked &&
        cur.sess === origin.sess &&
        cur.botId === origin.botId &&
        cur.composerKey === origin.composerKey &&
        cur.editEntryId === origin.editEntryId &&
        composerSessionSeqRef.current === origin.composerSessionSeq;
      if (sameTarget && composerRef.current) {
        composerRef.current.insertFileChips(uploaded);
        composerRef.current.focus();
      } else {
        notice.notify({
          id: 'chat-files-not-inserted',
          tone: 'info',
          title: t('文件已入库，未插入', 'Uploaded to Center Files (not inserted)'),
          detail: t(
            '当前输入框或会话已切换，已上传文件保留在中心文件库中，可随时 @引用。',
            'The input or session changed. Files remain in Center Files and can be @mentioned anytime.',
          ),
        });
      }
    },
    [notice, t],
  );

  const pickCenterFiles = useCallback(() => {
    if (!filesTransport?.pickAndUpload || lockedRef.current || isArchived) return;
    const origin = {
      ...activeComposerCtxRef.current,
      composerSessionSeq: composerSessionSeqRef.current,
    };
    void filesTransport
      .pickAndUpload(uploadStrip.upsert)
      .then((uploaded) => {
        if (!mountedRef.current) return;
        insertUploadedFilesIfSameContext(origin, uploaded);
      })
      .catch((e) => {
        if (!mountedRef.current) return;
        const err = toError(e);
        if (err.code === 'CANCELLED') return;
        setSendError(t('上传文件到中心失败：', 'Upload to Center failed: ') + err.message);
      });
  }, [filesTransport, insertUploadedFilesIfSameContext, isArchived, uploadStrip.upsert]);

  const handleChatDropEvent = useCallback(
    (ev: DesktopMainFileDropEvent) => {
      if (ev.phase === 'enter') {
        dropOriginCtxRef.current = {
          ...activeComposerCtxRef.current,
          composerSessionSeq: composerSessionSeqRef.current,
        };
      } else if (ev.phase === 'done') {
        const origin = dropOriginCtxRef.current;
        dropOriginCtxRef.current = null;
        insertUploadedFilesIfSameContext(origin, ev.files ?? [], ev.skipped ?? []);
      } else if (ev.phase === 'error') {
        dropOriginCtxRef.current = null;
        const uploaded = ev.files ?? [];
        notice.notify({
          id: 'chat-files-drop-error',
          tone: uploaded.length > 0 ? 'warning' : 'error',
          title:
            uploaded.length > 0
              ? t('部分文件已入库，未插入（其余上传失败）', 'Some files uploaded (not inserted); others failed')
              : t('拖放上传失败', 'Drag-and-drop upload failed'),
          detail: ev.error || undefined,
        });
      }
    },
    [insertUploadedFilesIfSameContext, notice, t],
  );

  const { dropHover: chatDropHover } = useMainDropZone({
    containerRef: stageRef,
    active:
      pageActive &&
      chatWorkspaceActive &&
      transcriptVisible &&
      !isArchived &&
      !inspectorTab &&
      Boolean(filesTransport),
    target: 'chat',
    onDropEvent: handleChatDropEvent,
  });

  useEffect(() => {
    if (!quoteFileRequest) return;
    if (!pageActive || !chatWorkspaceActive || isArchived || composer.attempt) return;
    if (composerRef.current) {
      composerRef.current.insertFileChips([quoteFileRequest.file]);
      composerRef.current.focus();
      onQuoteFileConsumed?.(quoteFileRequest.seq);
    }
  }, [quoteFileRequest, pageActive, chatWorkspaceActive, isArchived, composer.attempt, onQuoteFileConsumed]);

  const handleClickEditorFile = useCallback(
    (ref: CenterFileRefPart) => {
      if (!filesTransport) return;
      void filesTransport
        .resolve([ref.fileId])
        .then((res) => {
          if (!mountedRef.current) return;
          const item = res.items.find((entry) => entry.fileId === ref.fileId);
          if (item?.status === 'active' && item.file) {
            setEditorPreviewFile(item.file);
          } else if (item?.status === 'not_found') {
            notice.notify({
              id: `editor-file-missing:${ref.fileId}`,
              tone: 'warning',
              title: t(`「${ref.nameAtInsert}」已从中心移除，不可下载`, `"${ref.nameAtInsert}" was removed from Center`),
            });
          }
        })
        .catch((e) => {
          if (!mountedRef.current) return;
          notice.notify({
            id: `editor-file-err:${ref.fileId}`,
            tone: 'error',
            title: t('无法读取文件信息', 'Unable to load file details'),
            detail: toError(e).message,
          });
        });
    },
    [filesTransport, notice, t],
  );

  function onChangeBodyParts(nextParts: BodyPart[], plainText: string) {
    if (activeEditing) {
      setEditingTurn((cur) =>
        cur && cur.sess === sess && cur.botId === bot.botId
          ? { ...cur, text: plainText, bodyParts: nextParts }
          : cur,
      );
      if (sendError) setSendError(null);
      return;
    }
    composer.editBodyParts(nextParts);
    if (sendError) setSendError(null);
    if (lastSendRecordId) setSendNotice(null);
  }

  function onChangeText(v: string) {
    if (activeEditing) {
      setEditingTurn((cur) =>
        cur && cur.sess === sess && cur.botId === bot.botId
          ? { ...cur, text: v, bodyParts: v ? [{ type: 'text', text: v }] : [] }
          : cur,
      );
      if (sendError) setSendError(null);
      return;
    }
    composer.editText(v);
    if (sendError) setSendError(null);
    if (lastSendRecordId) setSendNotice(null);
  }

  function addFile(ref: { name: string; path: string; size: number }) {
    if (activeEditing) return;
    composer.addFile(ref);
  }

  function removeFile(i: number) {
    if (activeEditing) return;
    composer.removeFile(i);
  }

  function removeAttachment(i: number) {
    if (activeEditing) {
      setEditingTurn((cur) =>
        cur && cur.sess === sess && cur.botId === bot.botId
          ? { ...cur, attachments: cur.attachments.filter((_, idx) => idx !== i) }
          : cur,
      );
      return;
    }
    composer.removeAttachment(i);
  }

  const attachmentFetcher = useMemo<AttachmentFetcher | null>(() => {
    if (!identity || !historyOnline) return null;
    return async (attachmentId) => historyApi.call(identity, 'getAttachment', { botId: bot.botId, attachmentId }) as Promise<ImageAttachmentData>;
  }, [historyApi, historyOnline, identity, bot.botId]);

  async function pickFile() {
    if (!identity || lockedRef.current || isArchived || activeEditing) return;
    try {
      const ref = await api.pickFile();
      if (ref && isCurrentSession() && !lockedRef.current) addFile(ref);
    } catch (e) {
      if (!isCurrentSession()) return;
      setSendError(t('选择文件失败：', 'Could not select the file: ') + errText(e));
    }
  }

  const [imageUploadSession, setImageUploadSession] = useState<string | null>(null);
  const imageUploading = imageUploadSession === sess;

  /** 桌面只选图（无原生相机）；上传归属冻结在发起时的 identity/botId/composerKey（或编辑态 entryId）。
   *  addAttachment 的 expectedKey 是原子 guard（useChatComposer 内部 keyRef 实时比较）：
   *  切换 Bot/身份后未完成批次中止，已上传结果不写新目标输入。
   *  相同图片 id 去重；去重后总数 ≤4，超限整体拒绝保留当前输入。 */
  function pickImage(input?: File[] | 'clipboard') {
    const pastedFiles = Array.isArray(input) ? input : undefined;
    if (pastedFiles && pastedFiles.length === 0) return;
    if (input === 'clipboard' && !api.pickImages) return;
    const nativeSource: DesktopImagePickSource | null =
      input === 'clipboard' ? 'clipboard' : pastedFiles ? null : api.pickImages ? 'files' : null;
    const errorPrefix = nativeSource === 'clipboard' ? t('粘贴图片失败：', 'Could not paste the image: ') : t('选择图片失败：', 'Could not select images: ');
    const frozenIdentity = identity;
    const frozenEditEntryId = activeEditing?.entryId ?? null;
    const composerKey = composer.key;
    if (!frozenIdentity || directoryUnknown || lockedRef.current || isArchived || imageUploading || editSubmitting) return;
    if (frozenEditEntryId === null && !composerKey) return;
    const baseAttachments = activeEditing ? activeEditing.attachments : composer.attachments;
    setImageUploadSession(sess);
    const release = () => {
      if (mountedRef.current) setImageUploadSession(current => current === sess ? null : current);
    };
    const handleFiles = async (files: File[]) => {
      try {
        const normalized = await Promise.all(files.map((file) => normalizeImageFile(file, file.name)));
        const existing = new Set(baseAttachments.map((a) => a.id));
        const queued: PickedImageSource[] = [];
        for (const source of normalized) {
          const id = await attachmentIdOf(source.data);
          if (existing.has(id)) continue;
          existing.add(id);
          queued.push(source);
        }
        if (!isCurrentSession()) return;
        if (baseAttachments.length + queued.length > IMAGE_MAX_COUNT) {
          setSendError(t(`最多 ${IMAGE_MAX_COUNT} 张图片，本次未上传。`, `Limit: ${IMAGE_MAX_COUNT} images. No new images were uploaded.`));
          return;
        }
        const totalBytes = baseAttachments.reduce((sum, a) => sum + a.size, 0)
          + queued.reduce((sum, s) => sum + s.size, 0);
        if (totalBytes > IMAGE_MAX_TOTAL_BYTES) {
          setSendError(t(`图片总大小超过 ${IMAGE_MAX_TOTAL_BYTES / 1048576} MB，本次未上传。`, `Images exceed the ${IMAGE_MAX_TOTAL_BYTES / 1048576} MB total limit. No new images were uploaded.`));
          return;
        }
        for (const source of queued) {
          const att = await api.call(frozenIdentity, 'uploadAttachment', {
            botId: bot.botId,
            name: attachmentFileName(source.name, source.mimeType),
            mimeType: source.mimeType,
            data: source.data,
          });
          if (!isCurrentSession()) return;
          if (frozenEditEntryId !== null) {
            let applied = false;
            setEditingTurn((cur) => {
              if (
                !cur ||
                cur.sess !== sess ||
                cur.botId !== bot.botId ||
                cur.entryId !== frozenEditEntryId ||
                cur.attachments.length >= IMAGE_MAX_COUNT ||
                cur.attachments.some((a) => a.id === att.id)
              ) {
                return cur;
              }
              applied = true;
              return { ...cur, attachments: [...cur.attachments, { ...att }] };
            });
            if (!applied) return;
          } else if (!composerKey || !composer.addAttachment(att, composerKey)) {
            return;
          }
        }
        setSendError(null);
      } catch (e) {
        if (!isCurrentSession()) return;
        setSendError(errorPrefix + errText(e));
      }
    };
    if (pastedFiles) {
      void handleFiles(pastedFiles).finally(release);
      return;
    }
    if (nativeSource && api.pickImages) {
      const nativePick = api.pickImages;
      void (async () => {
        try {
          const picked = await nativePick(nativeSource);
          if (!isCurrentSession()) return;
          const files = pickedImagesToFiles(picked);
          if (files.length === 0) return;
          await handleFiles(files);
        } catch (e) {
          if (!isCurrentSession()) return;
          setSendError(errorPrefix + errText(e));
        }
      })().finally(release);
      return;
    }
    pickImagesFromInput({
      onPicked: handleFiles,
      onSettled: release,
    });
  }

  const [observedLive, setObservedLive] = useState<{ session: string; state: BotLiveState } | null>(null);
  const observedLiveRef = useRef(observedLive);
  observedLiveRef.current = observedLive;
  const rawLive = observedLive ? observedLive.state : null;
  const live = isStaleLiveState(rawLive, clearedThroughEntryId) ? null : rawLive;
  const [liveConnected, setLiveConnected] = useState(false);
  const [liveRecovering, setLiveRecovering] = useState(false);
  const liveRecoveringRef = useRef(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveEnded, setLiveEnded] = useState(false);
  const [watchTick, setWatchTick] = useState(0);
  const hasSeenLive = live !== null;
  const livePaused = !historyOnline || liveEnded || liveError !== null || (hasSeenLive && !liveConnected);
  const recoveryRef = useRef<PrimaryLiveRecoveryState>(createPrimaryLiveRecoveryState());
  const retryTimerRef = useRef<number | null>(null);
  const tErrRef = useRef(tErr);
  tErrRef.current = tErr;
  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);
  useEffect(() => () => clearRetryTimer(), [clearRetryTimer]);
  const [stoppingSession, setStoppingSession] = useState<string | null>(null);
  const stopButtonRef = useRef<HTMLButtonElement>(null);
  const stopping = stoppingSession === sess;
  const [avatarVersion, setAvatarVersion] = useState(0);

  /**
   * 显式发送 /clear 与 /compact：只走 Host 控制方法（clearHistory/compact），不经模型 submit。
   * 离线/忙碌/归档/发送中由入口 disabled 与这里守卫；成功后仅清同一编辑实例中仍是该命令的输入并立即重读完整
   * 可见历史；失败保留当前输入与旧历史、不自动重放，也绝不降级当普通模型任务发送。
   */
  async function runSlash(command: SlashCommandName) {
    const current = api.identity;
    const frozenKey = composer.key;
    const commandText = composer.text;
    const frozenBotId = bot.botId;
    const frozenSessionSeq = composerSessionSeqRef.current;
    if (!current || !frozenKey || manageInFlightRef.current) return;
    const resumeDraft = composer.suspendCommandDraft(command);
    const clearBoardKey = command === '/clear'
      ? botBoardKey(`${current.profileId}|${current.kind}`, current.targetDeviceId, bot.botId)
      : null;
    lockedRef.current = true;
    setSlashBusy(command);
    setSendState('sending');
    setSendError(null);
    setSendNotice({ text: command === '/clear' ? t('正在清空对话…', 'Clearing conversation…') : t('正在压缩上下文…', 'Compacting context…') });
    try {
      const result = await api.call(current, command === '/clear' ? 'clearHistory' : 'compact', { botId: bot.botId });
      if (command === '/clear') {
        const clearedId = readClearedThroughEntryId(
          (result as ClearHistoryResult | undefined)?.clearedThroughEntryId,
        ) ?? 0;
        if (!applyConfirmedClear(clearBoardKey!, clearedId)) return;
      }
      const sameEditInstance = composerSessionSeqRef.current === frozenSessionSeq;
      if (command === '/clear') {
        composerSessionSeqRef.current += 1;
      }
      if (!mountedRef.current || sessionKey(api.identity) !== sess) return;
      // 服务端已成功后，仅在同一编辑实例且最新输入仍是该命令文本（无文件/图片/文件芯片/发送锁）时清空；
      // 检查最新 refs 而非 await 之前闭包，切换后绝不影响新用户输入。
      const latest = latestComposerRef.current;
      if (
        sameEditInstance &&
        isCurrentSession() &&
        !latest.activeEditing &&
        !latest.attempt &&
        latest.sess === sess &&
        latest.botId === frozenBotId &&
        latest.key === frozenKey &&
        latest.text === commandText &&
        latest.files.length === 0 &&
        latest.attachments.length === 0 &&
        latest.pastedTextCount === 0 &&
        !hasCenterFileRefs(latest.bodyParts)
      ) {
        latest.editText('');
      }
      // 服务端成功后立即重读完整可见历史（busy 下降沿兜底也会补跑）。
      if (!isCurrentSession()) return;
      void loadRawLatest('full');
      void refreshContextStatus();
      setSendNotice({
        text: command === '/clear'
          ? t('已清空当前对话并重置上下文', 'Conversation cleared and context reset')
          : (result as CompactResult | undefined)?.compacted
            ? t('已压缩较早的上下文', 'Earlier context compacted')
            : t('没有可压缩的历史记录', 'No history to compact'),
      });
      window.setTimeout(() => {
        if (isCurrentSession()) setSendNotice(null);
      }, 2500);
    } catch (e) {
      if (!mountedRef.current || sessionKey(api.identity) !== sess) return;
      setSendNotice(null);
      emitTransientEvent('confused');
      if (command === '/clear') {
        const { message, isUnknown } = describeClearError('/clear', e, api.transportConnected, tErr, t);
        setSendError(message);
        if (isUnknown && api.transportConnected) void loadRawLatest('full');
        reportUnlessTargetOffline(api, e);
      } else {
        const detail = tErr(e);
        setSendError(t(
          `${command} 失败：${detail}。已保留输入和历史记录，命令不会作为普通消息发送。`,
          `${command} failed: ${detail}. Your draft and history are kept. The command will not be sent as a chat message.`,
        ));
        reportUnlessTargetOffline(api, e);
      }
    } finally {
      resumeDraft?.();
      lockedRef.current = false;
      if (mountedRef.current) {
        setSlashBusy(null);
        setSendState('idle');
      }
    }
  }

  const outboxOwner = useMemo(() => ({}), [sess, bot.botId]);
  const [outboxPage, setOutboxPage] = useState<{ owner: object; records: PendingRecord[] }>();
  const outboxPendingItems = outboxPage?.owner === outboxOwner ? outboxPage.records : null;
  const [queueBusy, setQueueBusy] = useState(false);
  const outboxFetchSeqRef = useRef(0);
  const refreshOutboxPending = useCallback(async () => {
    const current = api.identity;
    if (!current) return;
    const seq = ++outboxFetchSeqRef.current;
    try {
      const { records } = await listPendingForRecall({ api, identity: current, botId: bot.botId });
      if (mountedRef.current && seq === outboxFetchSeqRef.current && sessionKey(api.identity) === sessionKey(current)) {
        setOutboxPage({ owner: outboxOwner, records });
      }
    } catch { /* 本地 outbox 读取失败不阻塞主视图 */ }
  }, [api, bot.botId, outboxOwner]);

  const hasOutboxPending = Boolean(outboxPendingItems?.length);
  useEffect(() => {
    if (!pageActive) return;
    void refreshOutboxPending();
    if (!hasOutboxPending) return;
    const timer = window.setInterval(() => void refreshOutboxPending(), 2000);
    return () => window.clearInterval(timer);
  }, [pageActive, hasOutboxPending, refreshOutboxPending]);

  const recallScope = useMemo(() => ({}), [outboxOwner, composer.key, bot.primaryConversationId, pageActive, chatWorkspaceActive, isArchived]);
  const recallScopeRef = useRef(recallScope);
  recallScopeRef.current = recallScope;
  const manualRecallEpoch = useRef(0);
  useLayoutEffect(() => { manualRecallEpoch.current++; }, [activeEditing?.entryId]);
  function captureQueueTarget(owner: DesktopIdentity, mode: QueueRecallMode = 'manual') {
    const seq = composerSessionSeqRef.current;
    const edit = manualRecallEpoch.current;
    const editor = composer.captureQueueRecall(() => isQueueRecallEditorCurrent(
      mode,
      () => isCurrentSession() && activeComposerCtxRef.current.active && recallScopeRef.current === recallScope && composerSessionSeqRef.current === seq,
      () => activeComposerCtxRef.current.editEntryId !== null || manualRecallEpoch.current !== edit,
    ));
    return { botId: bot.botId, editor, outbox: { api, identity: owner, botId: bot.botId }, fetchAttachment: attachmentFetcher, t };
  }

  async function submitEditedTurn() {
    if (!identity || !activeEditing || !canEditTurns || imageUploading || lockedRef.current) return;
    const stillEditing = () => isCurrentSession() && currentEditRef.current === activeEditing &&
      activeEditing.entryId > cutoffRef.current;
    if (!stillEditing()) return;
    const prepared = trimBodyPartsForSend(activeEditing.bodyParts);
    const msg = prepared.text;
    const attachmentIds = activeEditing.attachments.map((a) => a.id);
    if (!msg && attachmentIds.length === 0 && !prepared.bodyParts?.length) return;
    const targetEntryId = activeEditing.entryId;
    const requestId = crypto.randomUUID();
    composerSessionSeqRef.current += 1;
    lockedRef.current = true;
    setEditSubmitting(true);
    setSendState('sending');
    setSendError(null);
    setSendNotice(null);
    try {
      const params = {
        botId: bot.botId,
        requestId,
        entryId: targetEntryId,
        text: msg,
        ...(prepared.bodyParts ? { bodyParts: prepared.bodyParts } : {}),
        ...(attachmentIds.length ? { attachments: attachmentIds } : {}),
      };
      const receipt = await api.call(identity, 'editMessage', params);
      if (!stillEditing()) return;
      if (!matchesComposerSubmission(receipt, params)) throw new Error(t('未收到匹配的编辑回执，请核对历史。', 'Edit receipt did not match; check history.'));
      setEditingTurn(prev => prev === activeEditing ? null : prev);
      const nextAdmission = readTurnAdmission((receipt as { admission?: unknown }).admission);
      if (nextAdmission) {
        lastEditedAdmissionRef.current = {
          sess,
          botId: bot.botId,
          requestId,
          text: msg,
          ...(prepared.bodyParts ? { bodyParts: prepared.bodyParts } : {}),
          attachments: attachmentIds,
        };
      }
      setTurnAdmission(nextAdmission);
      void loadRawLatest('full');
      onLiveActivityRef.current?.();
    } catch (e) {
      if (!stillEditing()) return;
      if (toError(e).code === 'RUNTIME_BUSY') {
        setSendError(t(
          'Bot 正忙，暂时无法编辑历史消息。已保留修改，请稍后重试或按 Esc 取消。',
          'You cannot edit earlier messages while the bot is busy. Your edits are kept. Try again later or press Esc to cancel.',
        ));
      } else {
        setSendError(t('修改后的消息发送失败：', 'Could not resend the edited message: ') + tErr(e));
        reportUnlessTargetOffline(api, e);
      }
    } finally {
      lockedRef.current = false;
      if (mountedRef.current) {
        setEditSubmitting(false);
        setSendState('idle');
      }
    }
  }

  const primaryDraft = {
    text: composer.text,
    bodyParts: composer.bodyParts,
    attachments: composer.attachments,
    pastedTexts: pastedTextAttachments,
    quoteText: quoteReply?.text,
    filePathLines: composer.files.map(file => `[文件路径引用，未上传] ${file.path}`),
    taskPrefix: resolvedTaskContext.taskPrefix,
  };
  const allowTypedCommands = canDispatchPrimaryChatSlash(primaryDraft);

  function handleRunSlashCommand(command: SlashCommandName): boolean {
    if (directoryUnknown) return false;
    if (
      live?.busy ||
      (command === '/clear' && (isBotActivityBusy(resolveBotActivity(live)) || (live?.queuedCount ?? 0) > 0 || stopping)) ||
      composer.attempt ||
      !allowTypedCommands
    ) {
      setSendError(t('请等待当前任务结束、处理未确认的发送，并移除附件或路径引用后再执行命令。', 'Wait for the current turn, resolve unconfirmed sends, and clear attachments/paths before running this command.'));
      emitTransientEvent('confused');
      return false;
    }
    if (!online) {
      setSendError(t(`离线：${command} 未执行，当前输入保留，连接后请重试。`, `Offline: ${command} not run; draft kept until reconnected.`));
      emitTransientEvent('confused');
      return false;
    }
    void runSlash(command);
    return true;
  }

  async function handleSend(delivery: TurnDeliveryMode = 'followUp') {
    if (directoryUnknown) return;
    if (activeEditing) {
      await submitEditedTurn();
      return;
    }
    if (!identity || sendState !== 'idle' || lockedRef.current || isArchived) return;
    if (imageUploading) return;
    if (online) {
      const curActivity = resolveBotActivity(live);
      const curTurnAdmission = live !== null ? readTurnAdmission(live.turnAdmission) : turnAdmission;
      if (
        stopping ||
        curActivity.phase === 'stopping' ||
        (!isBotLlmRunningPhase(curActivity.phase) &&
          (isBotPreLlmPhase(curActivity.phase) ||
            (live === null && curTurnAdmission !== null && curTurnAdmission.phase !== 'failed')))
      ) {
        return;
      }
    }
    const send = preparePrimaryChatSend(primaryDraft);
    if (!send) return;
    setLastSendRecordId(undefined);
    setSendNotice(null);
    if (send.kind === 'shortcut') {
      composer.editText('');
      if (send.command === '/model') setModelPopoverOpen(true);
      else {
        setContextPopoverOpen(true);
        void refreshContextStatus();
      }
      return;
    }
    if (send.kind === 'command') {
      handleRunSlashCommand(send.command);
      return;
    }
    const { rawText: msg, payload } = send;
    const linkedTaskSnapshot = linkedTask;
    const capturedTaskScopeKey = taskScopeKey;
    const capturedBotSnapshot = { deviceId: bot.deviceId, botId: bot.botId, role: bot.role };
    const started = composer.beginSend({
      kind: 'primary',
      targetDeviceId: identity.targetDeviceId,
      botId: bot.botId,
      requestId: crypto.randomUUID(),
      ...payload,
      ...(delivery === 'steer' ? { delivery: 'steer' } : {}),
    });
    if (!started) return;
    composerSessionSeqRef.current += 1;
    lockedRef.current = true;
    setSendState('sending');
    setSendError(null);
    const current = () => mountedRef.current && latestComposerRef.current.key === started.key && composerReceiptIdentityCurrent(api, identity);
    try {
      const result = await settleComposerAttempt(api, identity, composer, started, ({ id }) => {
        if (current()) setLastSendRecordId(id);
      }, current);
      if (result.kind === 'superseded') return;
      if (current()) {
        if (result.kind === 'not-sent') {
          setSendError(t('消息未入队，原输入已保留，可直接编辑。', 'Message was not queued. Your draft is ready to edit.'));
        } else if (result.kind === 'queued') {
          setSendNotice({ text: t('消息仍待发送，请在“发送记录”中手动发送。', 'Message still queued. Send it manually from Send records.'), showRecordAction: true });
        } else if (result.kind === 'rejected') {
          emitTransientEvent('confused');
          setSendError(result.record.lastError?.code === 'MODEL_NO_VISION'
            ? 'MODEL_NO_VISION: model does not accept image input'
            : t('设备未接收消息。详情见“发送记录”。', 'The device did not accept the message. See Send records for details.'));
        } else if (result.kind === 'accepted') {
          if (result.receipt) setTurnAdmission(readTurnAdmission(result.receipt.admission));
          setSendNotice(null);
          try { onLiveActivityRef.current?.(); } catch (error) { api.reportError(error); }
        }
      }
      if (result.kind !== 'accepted' || !result.receipt || !current() || !msg || !linkedTaskSnapshot?.pendingPrompt ||
          !isTaskWaitingForBot(linkedTaskSnapshot, capturedBotSnapshot.deviceId, capturedBotSnapshot.botId)) return;
      const task = {
        scopeKey: capturedTaskScopeKey,
        botKey: `${capturedBotSnapshot.deviceId}:${capturedBotSnapshot.botId}`,
        taskId: linkedTaskSnapshot.id,
        taskTitle: linkedTaskSnapshot.title,
      };
      if (linkedTaskSnapshot.pendingPrompt.kind === 'question') {
        void onRunTaskAction?.({ ...task, kind: 'answer_prompt', answer: msg });
      } else if (linkedTaskSnapshot.pendingPrompt.kind === 'plan') {
        void onRunTaskAction?.({
          ...task,
          kind: 'update_task',
          payload: {
            taskId: task.taskId,
            fromChatBotId: capturedBotSnapshot.botId,
            fromChatDeviceId: capturedBotSnapshot.deviceId,
            logText: `${capturedBotSnapshot.role} 对话补充：${msg.slice(0, 120)}`,
          },
        });
      }
    } catch (error) {
      if (current()) api.reportError(error);
    } finally {
      lockedRef.current = false;
      if (mountedRef.current) setSendState('idle');
      if (current()) void refreshOutboxPending();
    }
  }

  async function queryPending(silent = false, current = () => true) {
    if (!identity || !composer.attempt || !composer.key || lockedRef.current) return;
    const handle = { key: composer.key, attemptId: composer.attempt.id };
    const session = composerSessionSeqRef.current;
    const sameView = () => isCurrentSession() && session === composerSessionSeqRef.current;
    lockedRef.current = true;
    const outcome = await composer.reconcile(handle, { silent, current: () => current() && sameView() })
      .finally(() => { lockedRef.current = false; });
    if (!sameView()) return;
    if (outcome.recordId) setLastSendRecordId(outcome.recordId);
    if (outcome.disposition === 'queued') {
      setSendError(null);
      setSendNotice({ text: t('消息仍在“发送记录”中，未自动发送。', 'The message is still in Send records. It was not sent automatically.'), showRecordAction: true });
    } else if (outcome.disposition === 'accepted') {
      setSendError(null);
      setSendNotice(null);
      onLiveActivityRef.current?.();
    } else if (outcome.disposition === 'rejected') {
      setSendNotice(null);
      setSendError(t('设备未接收消息。详情见“发送记录”。', 'The device did not accept the message. See Send records for details.'));
    } else if (!silent) {
      setSendError(outcome.note);
    }
  }

  useReceiptRecovery(`${sess}|${bot.botId}|${composer.attempt?.id ?? ''}`, Boolean(composer.attempt?.phase === 'unconfirmed' && sendState === 'idle'),
    online && pageActive, current => queryPending(true, current));

  /** 找到本 Bot 最近一条 Host-queued 记录（优先匹配指定 requestId；返回 null 表示无等待项）。 */
  async function findHostAdmissionRecord(preferredRequestId?: string): Promise<PendingRecord | null> {
    const current = api.identity;
    if (!current) return null;
    let cursor: PendingCursor | null = null;
    for (let pageNo = 0; pageNo < 20; pageNo += 1) {
      const page: PendingListPage = await api.pending(current, 'pending_list', { options: { limit: 50, cursor } });
      const row = page.items.find(item => item.kind === 'primary' && item.targetDeviceId === current.targetDeviceId && item.botId === bot.botId &&
        (preferredRequestId ? item.requestId === preferredRequestId : matchesAwaitingAdmission(item.receipt, item)));
      if (row) return row;
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    return null;
  }

  /** 显式刷新 Host 准入状态；找不到等待记录即清空显示。 */
  async function refreshTurnAdmission() {
    try {
      const rec = await findHostAdmissionRecord(turnAdmission?.requestId);
      if (isCurrentSession()) setTurnAdmission(rec?.kind === 'primary' && matchesAwaitingAdmission(rec.receipt, rec) ? readTurnAdmission(rec.receipt.admission) : null);
    } catch (e) {
      if (isCurrentSession()) reportUnlessTargetOffline(api, e);
    }
  }

  /**
   * Host 准入失败后的显式重试：用持久化记录里冻结的原 requestId/原文本直接调远端 submit。
   * 不能走 pending_send：已 accepted 的本地 outbox 记录会被 store 短路，永远达不到 Host。
   * Host 端按 requestId+摘要幂等受理同一队列条目，绝不产生第二条消息；返回回执直接刷新准入状态。
   */
  async function retryTurnAdmission() {
    const current = api.identity;
    if (!current || !failedRequestId || !api.transportConnected || sendState !== 'idle' || lockedRef.current || isArchived) return;
    const currentAdmission = () => isCurrentSession() && chatAdmissionRef.current?.requestId === failedRequestId
      ? chatAdmissionRef.current : null;
    if (currentAdmission()?.phase !== 'failed') return;
    lockedRef.current = true;
    setSendState('sending');
    setSendError(null);
    try {
      const found = await findHostAdmissionRecord(failedRequestId);
      const rec = found?.kind === 'primary' ? found : null;
      if (rec && (terminalPendingRejection(rec) || (rec.receipt && !matchesAwaitingAdmission(rec.receipt, rec)))) return;
      const edited = lastEditedAdmissionRef.current;
      const original = rec ?? (edited?.sess === sess && edited.botId === bot.botId ? edited : null);
      if (!original) return;
      const receipt = await submitAdmissionRetry(bot.botId, original, currentAdmission, params => api.call(current, 'submit', params));
      const admission = currentAdmission();
      if (!receipt || admission?.requestId !== receipt.requestId) return;
      if (admission.phase === 'failed') setTurnAdmission(readTurnAdmission(receipt.admission));
      if (rec && rec.state !== 'accepted') {
        // 已受理的 outbox 回执不可改写；只有未确认记录需要只读对账。
        try { await api.pending(current, 'pending_reconcile', { id: rec.id }); } catch { /* 对账失败不掩盖重试结果 */ }
      }
    } catch (e) {
      if (currentAdmission()?.phase !== 'failed') return;
      reportUnlessTargetOffline(api, e);
      const detail = tErr(e);
      setSendError(t(
        `重试结果尚未确认：${detail}。已保留原消息记录，可稍后重试，不会重复发送。`,
        `Retry unconfirmed: ${detail}. The original message record is kept. You can retry later without sending a duplicate.`,
      ));
    } finally {
      lockedRef.current = false;
      if (mountedRef.current) setSendState('idle');
    }
  }

  /** 将准入失败的消息从 Host 队列撤回并安全合并回输入框（不覆盖用户刚写的新输入）。 */
  async function restoreFailedTurnAdmission() {
    const current = api.identity;
    const targetRequestId = effectiveTurnAdmission?.phase === 'failed' ? effectiveTurnAdmission.requestId : undefined;
    if (!current || !api.transportConnected || !targetRequestId || queueBusy || sendState !== 'idle' || lockedRef.current || isArchived) {
      return;
    }
    if (composer.attempt) {
      setSendError(t('请先处理尚未确认的发送，再恢复失败的消息。', 'Resolve the unconfirmed send before restoring the failed message.'));
      return;
    }
    const target = captureQueueTarget(current, 'manual');
    if (!target.editor.current()) return;
    setQueueBusy(true);
    setSendError(null);
    try {
      const confirmed = await recallQueuedSnapshot(target, [{ source: 'host', requestId: targetRequestId }],
        requestId => api.call(current, 'withdrawQueued', { botId: bot.botId, requestId }));
      if (!target.editor.current()) return;
      if (confirmed.includes(targetRequestId)) {
        setTurnAdmission((cur) => (cur?.requestId === targetRequestId ? null : cur));
        if (lastEditedAdmissionRef.current?.requestId === targetRequestId) lastEditedAdmissionRef.current = null;
        composerRef.current?.focus();
      } else {
        await refreshTurnAdmission();
      }
      onLiveActivityRef.current?.();
    } catch (e) {
      if (!isCurrentSession()) return;
      setSendError(t('恢复编辑失败：', 'Could not restore the message for editing: ') + tErr(e));
      reportUnlessTargetOffline(api, e);
    } finally {
      if (mountedRef.current) setQueueBusy(false);
    }
  }

  const [rawItems, setRawItems] = useState<AnyRawEntry[]>([]);
  const rawTailKey = primaryHistoryTailKey(sess, bot.botId);
  const boardSyncRef = useRef<ChatBoardSyncState | null>(null);
  const [boardRefreshSeq, setBoardRefreshSeq] = useState(0);
  const hasLive = live !== null;
  useEffect(() => {
    if (livePaused) return;
    const next = advanceChatBoardRefresh(boardSyncRef.current, rawTailKey, live);
    boardSyncRef.current = next;
    setBoardRefreshSeq(next.seq);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [livePaused, rawTailKey, hasLive, live?.busy, live?.lastEntryId]);
  const boardTarget: BotBoardTarget | undefined = identity ? {
    key: botBoardKey(`${identity.profileId}|${identity.kind}`, identity.targetDeviceId, bot.botId),
    hostKey: identity.targetDeviceId,
    generation: sess,
    botId: bot.botId,
    name: bot.role,
    deviceName,
    avatarKey: botAvatarKey(bot),
    online,
    read: botIds => api.call(identity, 'getBotBoard', { botIds }),
  } : undefined;
  // 选中聊天只按需读取权威 lastResult.id：进入时一次，之后仅在轮次收束或空闲态末条目变化时重读；
  // 不在忙碌/流式期间请求，也不每 2s 轮询。看板页仍由自身轮询读取，不订阅各 Bot 完整历史。
  const chatBoard = useBotBoard(boardTarget ? [boardTarget] : [], pageActive, undefined, {
    pollMs: null,
    refreshKey: String(boardRefreshSeq),
  });
  const transcriptActive = pageActive && transcriptVisible && online && chatBoard.visible &&
    !inspectorTab && !livePaused;
  const boardRecord = boardTarget ? chatBoard.records.get(boardTarget.key) : undefined;
  const resultId = boardRecord?.item?.conversationId === bot.primaryConversationId
    ? boardRecord.item.lastResult?.id
    : undefined;
  const boardResultId = transcriptActive && boardTarget && boardRecord?.generation === sess &&
    !boardRecord.error && chatBoard.seen.get(boardTarget.key) !== resultId ? resultId : undefined;
  const markViewedBoardResult = useMarkViewedBoardResult(chatBoard, boardTarget, transcriptActive);
  const onViewedResult = useCallback((id: string) => {
    if (api.transportConnected && sessionKey(api.identity) === sess) markViewedBoardResult([id]);
  }, [api, sess, markViewedBoardResult]);
  const [rawLoading, setRawLoading] = useState(historyOnline && pageActive);
  const [rawError, setRawError] = useState<string | null>(null);
  const [historyProof, setHistoryProof] = useState<{ lineage?: string; at?: string | null }>();
  const activityAt = useRef(bot.lastActivityAt);
  activityAt.current = bot.lastActivityAt;
  useVisibleReply({
    enabled: transcriptActive && !searchOpen && !rawLoading && !rawError && !liveRecovering && !isArchived,
    root: transcriptScrollRef,
    point: readPoint,
    cursor: bot.lastReply,
    historyLineage: historyProof?.lineage,
    loadedAt: historyProof?.at,
    cutoff: clearedThroughEntryId,
    boardId: boardResultId,
    onBoardRead: onViewedResult,
    onRead,
  });
  // 上次已核对读取的尾游标（新 Host 用 primary-history-tail 只补新增，旧 Host 回退末页锚点续读）。
  const rawTailRef = useRef<PrimaryHistoryTail | null>(null);
  const rawItemsRef = useRef<AnyRawEntry[]>(rawItems);
  rawItemsRef.current = rawItems;
  const hasLiveDurableWaitsRef = useRef(false);
  hasLiveDurableWaitsRef.current = live?.durableWaits !== undefined;
  /**
   * 历史读取两种模式，均按升序游标单飞：
   * - full：首次进入、重连/重试、/clear、压缩、编辑重发、存在未决等待覆盖或续读核对失败时，
   *   从头读完整可见历史并整体替换——/clear 后 reset 裁剪与编辑分叉截断均即时生效。
   * - tail：普通轮次完结（busy 下降沿）或观察结束时，新 Host 用 primary-history-tail 仅补新增
   *   条目（含分块大条目，服务端校验清空/分叉谱系/等待摘要），旧 Host 用末页游标+锚点续读；
   *   任意核对失败自动回落 full。不把短 live 窗口当可靠历史。
   * 单飞：busy 期间 token 级 update 不触发；飞行中标记+补跑标志合并（full 请求优先）。
   * 失败保留旧数据并置可见错误（聊天流顶部重试条），不静默丢弃。
   */
  // 重连后的读取属于新代次，旧请求既不能覆盖它，也不能吞掉这次刷新。
  const latestFlightRef = useRef<{ session: string; dirty: boolean; full: boolean } | null>(null);

  const applyCutoff = useCallback((candidate: number, invalidateFlight = true): boolean => {
    const normalized = readClearedThroughEntryId(candidate) ?? 0;
    if (normalized <= cutoffRef.current) return false;
    cutoffRef.current = normalized;
    // 清空边界前移：尾游标不再可信，下一次读取必须从头。
    rawTailRef.current = null;
    setClearedThroughEntryId(normalized);
    onClearedThroughEntryIdRef.current?.(normalized);
    setRawItems((prev) => {
      const filtered = prev.filter((item) => numericRawEntryId(item) > normalized);
      return filtered.length === prev.length ? prev : filtered;
    });
    setEditingTurn((cur) => (cur && cur.entryId <= normalized ? null : cur));
    setTurnAdmission(null);
    if (invalidateFlight && latestFlightRef.current) {
      latestFlightRef.current.dirty = true;
      latestFlightRef.current.full = true;
    }
    return true;
  }, []);

  const loadRawLatest = useCallback(async (mode: 'tail' | 'full' = 'tail') => {
    if (!identity || !historyApi.transportConnected || !isCurrentSession()) return;
    if (latestFlightRef.current?.session === sess) {
      latestFlightRef.current.dirty = true;
      if (mode === 'full') latestFlightRef.current.full = true;
      return;
    }
    const flight = { session: sess, dirty: false, full: false };
    latestFlightRef.current = flight;
    const observedAt = activityAt.current;
    const candidateTail = mode === 'tail' && rawTailRef.current?.key === rawTailKey ? rawTailRef.current : null;
    // 缓存中仍有未决问卷等待覆盖时走 full，避免旧中继/旧 Host 下较早页的等待状态滞后。
    const tail = candidateTail && !hasPendingWaitOverlay(rawItemsRef.current, hasLiveDurableWaitsRef.current)
      ? candidateTail
      : null;
    // 续读核对失败：丢弃尾游标并补跑一次 full，绝不把不确定的拼接结果交给界面。
    const fallBackToFull = () => {
      rawTailRef.current = null;
      flight.dirty = true;
      flight.full = true;
    };
    try {
      const all: AnyRawEntry[] = [];
      let cursor: Record<string, unknown> | null = tail ? tail.cursor : null;
      let lastPageCursor: Record<string, unknown> | null = tail?.mode === 'page' ? tail.cursor : null;
      let lastPageAnchor: number | null = null;
      let serverTail: { cursor: Record<string, unknown>; afterEntryId: number } | null = null;
      const startCutoff = cutoffRef.current;
      let hasEpoch = false;
      let passEpoch: number | undefined;
      let hasLineage = false;
      let passLineage: string | undefined;
      try {
        for (;;) {
          const page: Awaited<ReturnType<typeof readHistoryPage<AnyRawEntry>>> = await readHistoryPage<AnyRawEntry>(async (c, limit, chunked) => {
            if (!isCurrentSession()) return null;
            return historyApi.call(identity, 'history', { botId: bot.botId, limit, cursor: c, googleApproval: true, ...(chunked ? { chunked: true } : {}) });
          }, cursor, 200);
          if (!page || !isCurrentSession()) return;

          const pageCleared = readClearedThroughEntryId(
            (page as { clearedThroughEntryId?: unknown }).clearedThroughEntryId,
          );
          if (!hasEpoch) {
            hasEpoch = true;
            passEpoch = pageCleared;
          } else if (pageCleared !== passEpoch) {
            if (pageCleared !== undefined) applyCutoff(pageCleared, false);
            fallBackToFull();
            return;
          }
          if (pageCleared !== undefined) applyCutoff(pageCleared, false);

          const pageLineage = readHistoryLineage(page.historyLineage);
          if (!hasLineage) {
            hasLineage = true;
            passLineage = pageLineage;
          } else if (pageLineage !== passLineage) {
            fallBackToFull();
            return;
          }

          const items = page.items;
          const resetInItems = latestResetEntryIdFromItems(items);
          if (resetInItems > cutoffRef.current) {
            applyCutoff(resetInItems, false);
            fallBackToFull();
            return;
          }
          if (cutoffRef.current > Math.max(startCutoff, passEpoch ?? 0)) {
            fallBackToFull();
            return;
          }

          const pageTail = readPrimaryHistoryTailCursor(page.tailCursor);
          if (pageTail) serverTail = pageTail;

          if (items.length === 0) break;
          // 旧 Host 末页续读必须从记录的锚点开始；否则锚点之前的历史已变（编辑分叉等）。
          if (tail?.mode === 'page' && all.length === 0 && numericRawEntryId(items[0]) !== tail.anchorId) {
            fallBackToFull();
            return;
          }
          if (cursor === null || cursor.kind !== 'primary-history-tail') {
            lastPageCursor = cursor;
            lastPageAnchor = numericRawEntryId(items[0]);
          }
          all.push(...items);
          if (!page.nextCursor || typeof page.nextCursor !== 'object' || Array.isArray(page.nextCursor)) break;
          cursor = page.nextCursor;
        }
      } catch (pageErr) {
        if (
          pageErr instanceof HistoryEpochChangedError ||
          (cursor !== null && toError(pageErr).code === 'INVALID_ARGUMENT' && cutoffRef.current > Math.max(startCutoff, passEpoch ?? 0))
        ) {
          fallBackToFull();
          return;
        }
        // 尾游标失效（清空/编辑分叉/等待变更/Host 重启）：改为从头完整读取。
        if (tail && toError(pageErr).code === 'INVALID_ARGUMENT') {
          fallBackToFull();
          return;
        }
        throw pageErr;
      }

      if (!isCurrentSession()) return;
      const effectiveCutoff = cutoffRef.current;
      if (effectiveCutoff > Math.max(startCutoff, passEpoch ?? 0)) {
        fallBackToFull();
        return;
      }
      const visible = effectiveCutoff > 0 ? all.filter((item) => numericRawEntryId(item) > effectiveCutoff) : all;
      if (tail?.mode === 'tail') {
        const appended = appendPrimaryHistoryTail(rawItemsRef.current, visible, tail.afterEntryId, numericRawEntryId);
        if (appended === null) {
          fallBackToFull();
          return;
        }
        if (appended !== rawItemsRef.current) {
          const nextItems = [...appended];
          rawItemsRef.current = nextItems;
          setRawItems(nextItems);
        }
      } else if (tail?.mode === 'page') {
        // 旧 Host 兼容：只替换锚点及其后的条目，锚点之前保持不动；缓存已不含锚点则改走 full。
        const merged = mergePrimaryHistoryTail(rawItemsRef.current, visible, tail.anchorId, numericRawEntryId);
        if (merged === null) {
          fallBackToFull();
          return;
        }
        rawItemsRef.current = merged;
        setRawItems(merged);
      } else {
        // 完整可见历史整体替换：/clear 后 reset 之前的条目不再回归，不再依赖截断的 live 窗口。
        rawItemsRef.current = visible;
        setRawItems(visible);
      }
      if (serverTail && serverTail.afterEntryId >= effectiveCutoff) {
        rawTailRef.current = {
          key: rawTailKey,
          mode: 'tail',
          cursor: serverTail.cursor,
          afterEntryId: serverTail.afterEntryId,
        };
      } else if (lastPageCursor !== null && lastPageAnchor !== null && lastPageAnchor > effectiveCutoff) {
        rawTailRef.current = {
          key: rawTailKey,
          mode: 'page',
          cursor: lastPageCursor,
          anchorId: lastPageAnchor,
        };
      } else {
        rawTailRef.current = null;
      }
      setHistoryProof({ lineage: passLineage, at: observedAt });
      setRawError(null);
    } catch (e) {
      // 失败保留旧数据：重试按钮在聊天流顶部可见，下一次完结/重连也会再补跑。
      if (isCurrentSession()) {
        if (toError(e).code === 'BOT_NOT_FOUND') {
          readScope.suspend();
          onBotDeletedRef.current(bot.botId);
          return;
        }
        setRawError(tErr(e));
      }
    } finally {
      if (latestFlightRef.current === flight) {
        latestFlightRef.current = null;
        if (flight.dirty && isCurrentSession()) void loadRawLatest(flight.full ? 'full' : 'tail');
      }
    }
  }, [historyApi, applyCutoff, bot.botId, identity, isCurrentSession, rawTailKey, sess]);

  /**
   * 首次进入、重连与手动重试走完整读取；这里只保留 loading 标记，失败错误由 loadRawLatest
   * 自身置位。busy 下降沿与观察结束只续读尾页（核对失败自动回落 full）。
   */
  const loadRaw = useCallback(async () => {
    if (!identity || !historyApi.transportConnected || !isCurrentSession()) return;
    setRawLoading(true);
    try {
      await loadRawLatest('full');
    } finally {
      if (isCurrentSession()) setRawLoading(false);
    }
  }, [historyApi, identity, isCurrentSession, loadRawLatest]);

  // Directory updates also cover a lost live event. Let an in-flight read settle first.
  const caughtUpReply = useRef('');
  useEffect(() => {
    const reply = bot.lastReply;
    if (!historyOnline || !reply || !historyProof || rawLoading || rawError || reply.entryId <= clearedThroughEntryId) return;
    const cursor = JSON.stringify([rawTailKey, reply.lineage, reply.entryId]);
    if (caughtUpReply.current === cursor) return;
    if (reply.lineage === historyProof.lineage && rawItemsRef.current.some(item => numericRawEntryId(item) === reply.entryId)) return;
    caughtUpReply.current = cursor;
    if (!latestFlightRef.current) void loadRawLatest(reply.lineage === historyProof.lineage ? 'tail' : 'full');
  }, [bot.lastReply, rawTailKey, historyOnline, rawLoading, rawError, historyProof, clearedThroughEntryId, loadRawLatest]);

  // 历史水位补读：覆盖 busy 下降沿、合帧导致的 idle→idle 水位前移以及重连首帧补读。
  const historyCatchUpRef = useRef<PrimaryHistoryCatchUpState | null>(null);
  const needsReconnectCatchUpRef = useRef(false);
  useEffect(() => {
    if (!historyOnline || !liveConnected || live === null) return;
    const reconnected = needsReconnectCatchUpRef.current;
    needsReconnectCatchUpRef.current = false;
    const { state: nextState, shouldCatchUp } = advancePrimaryHistoryCatchUp(
      historyCatchUpRef.current,
      rawTailKey,
      live,
      { reconnected },
    );
    historyCatchUpRef.current = nextState;
    if (shouldCatchUp) {
      void loadRawLatest();
      void refreshContextStatus();
    }
  }, [historyOnline, liveConnected, rawTailKey, live, loadRawLatest, refreshContextStatus]);

  const handleManualResync = useCallback(() => {
    clearRetryTimer();
    recoveryRef.current = createPrimaryLiveRecoveryState();
    needsReconnectCatchUpRef.current = true;
    liveRecoveringRef.current = false;
    setLiveConnected(false);
    setLiveRecovering(false);
    setLiveError(null);
    setLiveEnded(false);
    setWatchTick((n) => n + 1);
    void loadRaw();
  }, [clearRetryTimer, loadRaw]);

  // 问卷等待集合变化后，尾页之前条目的等待覆盖可能已过期：下一次读取改为完整读取。
  const liveWaitsSignature = durableWaitsSignature(live?.durableWaits);
  const prevWaitsSignatureRef = useRef<{ key: string; signature: string | null } | null>(null);
  useEffect(() => {
    const prev = prevWaitsSignatureRef.current;
    prevWaitsSignatureRef.current = { key: rawTailKey, signature: liveWaitsSignature };
    if (prev && prev.key === rawTailKey && prev.signature !== liveWaitsSignature) rawTailRef.current = null;
  }, [liveWaitsSignature, rawTailKey]);

  // 目录刷新基线：只在同一会话内 lastEntryId 变化时通知上层。
  const liveEntryBaselineRef = useRef<LiveEntryBaseline | null>(null);

  useEffect(() => {
    // 离线/页面不可见/已归档不发 observe：保留最后读取的 live 数据，重连或切回后被动重建。
    if (!identity || !historyApi.transportConnected || !historyOnline || !pageActive || isArchived || !isCurrentSession()) {
      clearRetryTimer();
      setLiveConnected(false);
      if (observedLiveRef.current !== null) {
        needsReconnectCatchUpRef.current = true;
      }
      if (!historyOnline) {
        recoveryRef.current = createPrimaryLiveRecoveryState();
        liveRecoveringRef.current = false;
        setLiveRecovering(false);
      } else if (!pageActive || isArchived) {
        liveRecoveringRef.current = false;
        setLiveRecovering(false);
        if (isArchived) {
          recoveryRef.current = createPrimaryLiveRecoveryState();
          setLiveEnded(false);
          setLiveError(null);
        }
      }
      return;
    }
    const localSess = sess;
    let disposed = false;
    let settled = false;
    let handle: { close(): Promise<void> } | null = null;
    const closeHandle = () => {
      if (handle) {
        const closing = handle;
        handle = null;
        void closing.close().catch(() => {});
      }
    };
    const onObserveTerminal = (
      terminal: { kind: 'end' } | { kind: 'error'; error: unknown; prefix?: string },
    ) => {
      if (disposed || settled || !isCurrentSession() || sessionKey(historyApi.identity) !== localSess) return;
      settled = true;
      closeHandle();
      clearRetryTimer();
      const code = terminal.kind === 'error' ? toError(terminal.error).code : null;
      if (code === 'BOT_NOT_FOUND') {
        liveRecoveringRef.current = false;
        setLiveRecovering(false);
        setLiveConnected(false);
        readScope.suspend();
        onBotDeletedRef.current(bot.botId);
        return;
      }
      needsReconnectCatchUpRef.current = true;
      setLiveConnected(false);
      setLiveEnded(true);
      void loadRawLatest();
      if (terminal.kind === 'end') {
        onLiveActivityRef.current?.();
      }
      if (historyApi.transportConnected && pageActive && !isArchived) {
        const { state: nextRec, retryDelayMs } = onPrimaryLiveDisconnected(recoveryRef.current, {
          code,
          nowMs: Date.now(),
        });
        recoveryRef.current = nextRec;
        if (retryDelayMs !== null) {
          liveRecoveringRef.current = true;
          setLiveRecovering(true);
          setLiveError(null);
          retryTimerRef.current = window.setTimeout(() => {
            retryTimerRef.current = null;
            if (mountedRef.current) setWatchTick((n) => n + 1);
          }, retryDelayMs);
        } else {
          liveRecoveringRef.current = false;
          setLiveRecovering(false);
          if (terminal.kind === 'error') {
            setLiveError((terminal.prefix ?? '') + tErrRef.current(terminal.error));
          } else {
            setLiveError(null);
          }
        }
      } else {
        liveRecoveringRef.current = false;
        setLiveRecovering(false);
        if (!historyApi.transportConnected) {
          recoveryRef.current = createPrimaryLiveRecoveryState();
          setLiveError(null);
        }
      }
    };
    void (async () => {
      if (disposed) return;
      setLiveConnected(false);
      if (!liveRecoveringRef.current) {
        setLiveError(null);
        setLiveEnded(false);
      }
      const target = { kind: 'primary', botId: bot.botId, googleApproval: true } as const;
      try {
        const h = historyApi.observe(identity, target, (ev) => {
          if (disposed || settled || !isCurrentSession()) return;
          if (sessionKey(historyApi.identity) !== localSess) return;
          if ('error' in ev) {
            const err = ev as Extract<DesktopObservationEvent, { error: unknown }>;
            onObserveTerminal({ kind: 'error', error: err.error });
            return;
          }
          const f = ev.frame;
          if (f.type === 'end') {
            onObserveTerminal({ kind: 'end' });
            return;
          }
          if ('scopeId' in f) return;
          if (f.type === 'snapshot') {
            clearRetryTimer();
            recoveryRef.current = onPrimaryLiveSnapshot(recoveryRef.current, Date.now());
            liveRecoveringRef.current = false;
            setLiveConnected(true);
            setLiveEnded(false);
            setLiveError(null);
            setLiveRecovering(false);
            const resetFromLive = latestResetEntryIdFromItems(f.state.history);
            const advanced = resetFromLive > cutoffRef.current ? applyCutoff(resetFromLive) : false;
            setObservedLive({ session: localSess, state: f.state });
            // 快照帧可能带整字段 turnAdmission；缺省/形状非法一律清空显示。
            setTurnAdmission(readTurnAdmission((f.state as { turnAdmission?: unknown }).turnAdmission));
            if (advanced) void loadRawLatest('full');
            // 目录只含历史派生字段：首帧只记基线，重建快照仅在末条目变化时才触发目录刷新。
            const baselineKey = primaryHistoryTailKey(localSess, bot.botId);
            const prevBaselineId = liveEntryBaselineRef.current?.session === baselineKey
              ? liveEntryBaselineRef.current.lastEntryId
              : null;
            const tracked = trackLiveEntryForDirectory(liveEntryBaselineRef.current, baselineKey, f.state.lastEntryId);
            liveEntryBaselineRef.current = tracked.baseline;
            if (prevBaselineId !== null && tracked.baseline.lastEntryId !== null && tracked.baseline.lastEntryId < prevBaselineId) {
              // 编辑分叉导致末条目号回退：作废本地尾游标，下次读取走全量快照。
              rawTailRef.current = null;
            }
            if (advanced || tracked.changed) onLiveActivityRef.current?.();
          } else if (f.type === 'update') {
            const changes = (f as { changes?: Partial<BotLiveState> }).changes;
            if (changes) {
              const resetFromChanges = 'history' in changes ? latestResetEntryIdFromItems(changes.history) : 0;
              const advanced = resetFromChanges > cutoffRef.current ? applyCutoff(resetFromChanges) : false;
              if ('turnAdmission' in changes) {
                setTurnAdmission(readTurnAdmission((changes as { turnAdmission?: unknown }).turnAdmission));
              }
              setObservedLive(prev => prev?.session === localSess
                ? { session: localSess, state: { ...prev.state, ...changes } }
                : prev);
              if (advanced) void loadRawLatest('full');
              // token/generation、busy/activity、队列与工具等小更新与目录无关，不重读全部设备；
              // 仅新提交条目（lastEntryId 前移）可能改变目录的最近活动/预览。
              let entryChanged = false;
              if ('lastEntryId' in changes) {
                const baselineKey = primaryHistoryTailKey(localSess, bot.botId);
                const prevBaselineId = liveEntryBaselineRef.current?.session === baselineKey
                  ? liveEntryBaselineRef.current.lastEntryId
                  : null;
                const tracked = trackLiveEntryForDirectory(liveEntryBaselineRef.current, baselineKey, changes.lastEntryId);
                liveEntryBaselineRef.current = tracked.baseline;
                if (prevBaselineId !== null && tracked.baseline.lastEntryId !== null && tracked.baseline.lastEntryId < prevBaselineId) {
                  rawTailRef.current = null;
                }
                entryChanged = tracked.changed;
              }
              if (advanced || entryChanged) {
                onLiveActivityRef.current?.();
              }
            }
          }
        });
        if (disposed || settled) {
          void h.close().catch(() => {});
          return;
        }
        handle = h;
        h.ready.catch((e) => {
          onObserveTerminal({ kind: 'error', error: e, prefix: t('观察建立失败：', 'Could not start live updates: ') });
        });
      } catch (e) {
        onObserveTerminal({ kind: 'error', error: e });
      }
    })();
    return () => {
      disposed = true;
      clearRetryTimer();
      closeHandle();
    };
  }, [historyApi, applyCutoff, clearRetryTimer, sess, bot.botId, watchTick, historyOnline, pageActive, isArchived, loadRawLatest, isCurrentSession, readScope]);

  async function stopTask() {
    if (!identity || stopping || !api.transportConnected) return;
    const target = captureQueueTarget(identity, 'stop');
    setSendError(null);
    setStoppingSession(sess);
    try {
      const confirmed = await stopWithQueueRecall(target, () => api.call(identity, 'abort', { botId: bot.botId }));
      if (confirmed.length && target.editor.current() && activeComposerCtxRef.current.editEntryId === null) composerRef.current?.focus();
    } catch (e) {
      if (isCurrentSession()) setSendError(tErr(e));
    } finally {
      if (isCurrentSession()) void refreshOutboxPending();
      if (mountedRef.current) setStoppingSession(current => current === sess ? null : current);
    }
  }

  async function recallQueuedItems(items: readonly UnifiedQueuedStripItem[], restore = true) {
    if (!identity || directoryUnknown || queueBusy || !readsActive || isArchived) return;
    if (restore && composer.attempt) {
      setSendError(t('请先处理尚未确认的发送，再撤回排队消息。', 'Resolve the unconfirmed send before recalling queued messages.'));
      return;
    }
    if (disabled) return;
    const target = captureQueueTarget(identity, 'manual');
    if (!target.editor.current()) return;
    setQueueBusy(true);
    setSendError(null);
    try {
      const confirmed = await recallQueuedSnapshot(target, items, requestId => {
        if (!online) throw new Error(t('目标设备离线。', 'Target offline.'));
        return api.call(identity, 'withdrawQueued', { botId: bot.botId, requestId });
      }, restore);
      if (restore && confirmed.length && target.editor.current()) composerRef.current?.focus();
    } catch (e) {
      if (target.editor.current()) setSendError(tErr(e));
    } finally {
      if (isCurrentSession()) void refreshOutboxPending();
      if (mountedRef.current) setQueueBusy(false);
    }
  }

  async function steerQueuedItem(item: UnifiedQueuedStripItem) {
    const curActivity = resolveBotActivity(live);
    if (
      !identity ||
      queueBusy ||
      item.source !== 'host' ||
      !canSteerBotActivity({ activity: curActivity, online, archived: isArchived, isStopping: stopping })
    ) {
      return;
    }
    setQueueBusy(true);
    try {
      await api.call(identity, 'steerQueued', {
        botId: bot.botId,
        requestId: item.requestId,
      });
    } catch (e) {
      if (!isCurrentSession()) return;
      if (toError(e).code !== 'SUBMISSION_NOT_FOUND') {
        setSendError(t('立即插入失败：', 'Could not insert the message now: ') + tErr(e));
        reportUnlessTargetOffline(api, e);
      }
    } finally {
      if (mountedRef.current) setQueueBusy(false);
    }
  }

  // 只换 Bot 才清旧显示；断开保留最后读取的数据。
  useEffect(() => {
    rawTailRef.current = null;
    rawItemsRef.current = [];
    setRawItems([]);
    setHistoryProof(undefined);
    setRawError(null);
  }, [bot.botId]);

  // 被动读取：离线/不可见不自动 call，重连或切回页面后刷新。
  useEffect(() => {
    if (identity && historyOnline && pageActive) void loadRaw();
  }, [loadRaw, identity, historyOnline, pageActive]);

  // 重连/切换后被动刷新 Host 准入状态；离线保留最后显示，不自动请求。
  useEffect(() => {
    if (identity && api.transportConnected) void refreshTurnAdmission();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, identity, online, bot.botId]);

  // Ctrl+F 会话内查找（上下文保留高亮）与 Ctrl+. 工作台；全屏浏览器/弹窗开启时禁止误触发。
  const primaryShortcutBlockedRef = useRef(false);
  useInChatFindShortcut({
    enabled: Boolean(
      inspectorWorkspaceVisible &&
      transcriptVisible &&
      !inspectorTab,
    ),
    onOpen: () => {
      if (primaryShortcutBlockedRef.current || hasBlockingWorkbenchOverlay()) return;
      if (searchOpen) {
        stageRef.current?.querySelector<HTMLInputElement>('.pb-find-input')?.focus();
      } else {
        setSearchOpen(true);
      }
    },
  });

  useEffect(() => {
    function onInspector() {
      if (!inspectorWorkspaceVisibleRef.current || primaryShortcutBlockedRef.current || hasBlockingWorkbenchOverlay()) return;
      const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setInspectorTab((cur) => {
        if (cur) return null;
        if (activeEl) inspectorTriggerRef.current = activeEl;
        return 'profile';
      });
    }
    window.addEventListener('botchats:toggle-inspector', onInspector);
    return () => {
      window.removeEventListener('botchats:toggle-inspector', onInspector);
    };
  }, []);

  useEffect(() => {
    if (!searchOpen) setChatSearch('');
  }, [searchOpen]);

  useEffect(() => {
    if (!pageActive) setSearchOpen(false);
  }, [pageActive]);

  const disabled =
    !readsActive || isArchived || sendState === 'sending' || slashBusy !== null || lockedRef.current || composer.busy || !!composer.attempt;
  useEffect(() => {
    if (!focusComposer || autoFocusedRef.current || !pageActive || !online || disabled) return;
    autoFocusedRef.current = true;
    if (document.activeElement === document.body) composerRef.current?.focus();
  }, [focusComposer, pageActive, online, disabled]);
  const sendRecordId = composer.attempt ? composer.attempt.pendingId : lastSendRecordId;
  const openSendRecord = onOpenSendRecords && (sendRecordId || composer.attempt?.phase === 'unconfirmed')
    ? () => onOpenSendRecords({ deviceId: bot.deviceId, botId: bot.botId, recordId: sendRecordId ?? undefined })
    : undefined;

  // 正文从 Host 受理起显示任务活动；live 就绪后以 live.turnAdmission 为权威，未受理发送中不伪装成 queued。
  const effectiveTurnAdmission = live !== null ? readTurnAdmission(live.turnAdmission) : (rawLive !== null ? null : turnAdmission);
  const failedRequestId = effectiveTurnAdmission?.phase === 'failed' ? effectiveTurnAdmission.requestId : null;
  const chatAdmissionRef = useRef<TurnAdmissionView | null>(null);
  chatAdmissionRef.current = pageActive && !isArchived && !stopping && (!observedLive || observedLive.session === sess)
    ? effectiveTurnAdmission : null;
  const failedAdmissionKey =
    effectiveTurnAdmission?.phase === 'failed'
      ? `${sess}:${bot.botId}:${effectiveTurnAdmission.requestId}:${effectiveTurnAdmission.error?.code ?? ''}`
      : null;
  const lastFailedAdmissionKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!failedAdmissionKey) {
      lastFailedAdmissionKeyRef.current = null;
      return;
    }
    if (lastFailedAdmissionKeyRef.current === failedAdmissionKey) return;
    lastFailedAdmissionKeyRef.current = failedAdmissionKey;
    emitTransientEvent('confused');
  }, [failedAdmissionKey, emitTransientEvent]);
  const liveActivity = resolveBotActivity(live);
  const transcriptActivity: BotActivity =
    stopping && liveActivity.phase !== 'stopping' && liveActivity.phase !== 'interrupting'
      ? { ...liveActivity, phase: 'stopping' }
      : liveActivity;
  const acceptedPendingPreparing =
    live === null &&
    !stopping &&
    !isBotActivityBusy(transcriptActivity) &&
    effectiveTurnAdmission !== null &&
    effectiveTurnAdmission.phase !== 'failed';
  const activity: BotActivity = acceptedPendingPreparing
    ? {
        phase: 'preparing',
        source: effectiveTurnAdmission.source ?? 'primary',
        scopeId: null,
        requestId: effectiveTurnAdmission.requestId,
        startedAt: null,
        webhookStopPending: liveActivity.webhookStopPending,
      }
    : transcriptActivity;
  const liveBusy = isBotActivityBusy(activity);
  const canStop = canStopBotActivity(activity);
  const questionnaireLive = !livePaused && online && !isArchived && live !== null &&
    activity.phase !== 'stopping' && activity.phase !== 'interrupting';
  const pendingQuestionnaire = questionnaireLive && live.busy && activity.source !== 'room' && activity.source !== 'dm'
    ? readToolPresentation(live.tools?.find(tool => tool.status === 'running' &&
        tool.presentation?.kind === 'questionnaire' && tool.presentation.status === 'pending')?.presentation)
    : null;
  const hasDurableQuestionnaire = questionnaireLive && (live.durableWaits?.length ?? 0) > 0;
  const awaitingAnswer = pendingQuestionnaire?.kind === 'questionnaire'
    ? t(`等待你确认 · ${pendingQuestionnaire.questions.length} 题`, `Waiting for your answer · ${pendingQuestionnaire.questions.length} ${pendingQuestionnaire.questions.length === 1 ? 'question' : 'questions'}`)
    : hasDurableQuestionnaire && !liveBusy ? t('等待你确认', 'Waiting for your answer') : null;
  const focusQuestionnaire = transcriptActive && questionnaireLive && questionnaireRequestId &&
    (live.busy || live.durableWaits?.some(wait => wait.requestId === questionnaireRequestId))
    ? questionnaireRequestId : undefined;

  useEffect(() => {
    if (!focusQuestionnaire || !onQuestionnaireFocused || !online || isArchived || !activeQuestionnaire || document.hidden) return;
    const root = stageRef.current;
    if (!root) return;
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(focusQuestionnaire)
      : focusQuestionnaire.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const el = root.querySelector(`[data-active-questionnaire="${escaped}"]`);
    if (!el) return;
    const question = el.querySelector('fieldset[data-unanswered]');
    const control = question?.querySelector<HTMLElement>('.tp-options input:enabled, summary') ??
      el.querySelector<HTMLButtonElement>('button.tp-btn-primary:enabled');
    if (!control) return;
    control.focus({ preventScroll: true });
    onQuestionnaireFocused(focusQuestionnaire);
  }, [focusQuestionnaire, onQuestionnaireFocused, online, isArchived, activeQuestionnaire]);
  // 停止独立门禁：只关联在线/归档/停止进行中，不被发送、发送锁或附件上传禁用。
  const stopDisabled = !online || isArchived || stopping;
  // 主聊天任务直接停止并撤回排队消息到输入框；仅打断群聊/私信/后台任务时弹二次确认。
  const stop = useBotStopConfirmation(
    pageActive && !stopDisabled ? JSON.stringify([sess, bot.botId, bot.primaryConversationId, readRevision, clearedThroughEntryId]) : null,
    activity,
  );
  const stopConfirmOpen = stop.open;
  const receiptBusy =
    sendState === 'sending' ||
    Boolean(composer.attempt && composer.attempt.phase !== 'not-sent');
  const isSendingMessage = receiptBusy && slashBusy === null;
  // 智能体忙碌时禁止发起或提交历史消息编辑；已打开的编辑内容保留，待空闲后可重试或按 Esc 取消。
  const nativeHistoryLocked = hasAntigravityHistory(bot.modelRef, [...rawItems, ...(live?.history ?? [])], clearedThroughEntryId);
  const editAvailability = historyEditAvailability({
    writableHistory: pageActive && readsActive && !isArchived && !nativeHistoryLocked,
    waiting: !online || livePaused || stopping || receiptBusy || disabled,
    activity, live, admission: effectiveTurnAdmission,
  });
  const canEditTurns = editAvailability === 'ready' && !editSubmitting;
  const currentEditRef = useRef<typeof editingTurn>(null);
  currentEditRef.current = editAvailability !== 'unavailable' && activeEditing && activeEditing.entryId > clearedThroughEntryId ? activeEditing : null;
  useLayoutEffect(() => {
    if (editingTurn && !currentEditRef.current) setEditingTurn(null);
  }, [editingTurn, activeEditing, editAvailability, clearedThroughEntryId]);
  const startEditTurn = useCallback(
    (turn: ChatTurn) => {
      if (!canEditTurns || !isEditablePrimaryUserTurn(turn) || turn.entryId <= cutoffRef.current) return;
      setSendError(null);
      setSendNotice(null);
      const nextText = turn.text ?? '';
      const nextParts: BodyPart[] =
        turn.bodyParts && turn.bodyParts.length > 0
          ? turn.bodyParts.map((p) => (p.type === 'text' ? { ...p } : { ...p }))
          : nextText
            ? [{ type: 'text', text: nextText }]
            : [];
      setEditingTurn({
        sess, readRevision,
        botId: bot.botId,
        entryId: turn.entryId,
        text: nextText,
        bodyParts: nextParts,
        attachments: (turn.attachments ?? []).map((a) => ({ ...a })),
      });
      window.setTimeout(() => {
        composerRef.current?.focus();
      }, 0);
    },
    [canEditTurns, sess, readRevision, bot.botId],
  );
  const queuedStripItems = useMemo(() => {
    const items = mergeQueuedStripItems(live?.queuedItems, outboxPendingItems, bot.botId, identity?.targetDeviceId);
    const hiddenIds = new Set<string>();
    if (effectiveTurnAdmission && effectiveTurnAdmission.phase !== 'queued') {
      hiddenIds.add(effectiveTurnAdmission.requestId);
    }
    if (liveActivity.phase === 'preparing' && liveActivity.requestId) {
      hiddenIds.add(liveActivity.requestId);
    }
    return hiddenIds.size > 0 ? items.filter((item) => !hiddenIds.has(item.requestId)) : items;
  }, [live?.queuedItems, outboxPendingItems, bot.botId, identity?.targetDeviceId, effectiveTurnAdmission, liveActivity.phase, liveActivity.requestId]);
  const composerText = activeEditing ? activeEditing.text : composer.text;
  const composerBodyParts = activeEditing ? activeEditing.bodyParts : composer.bodyParts;
  const composerAttachments = activeEditing ? activeEditing.attachments : composer.attachments;
  const composerFiles = activeEditing ? [] : composer.files;
  const desktopComposerAction = resolveComposerActionKind({
    phase: liveActivity.phase,
    online,
    archived: isArchived,
    isSending: isSendingMessage,
    isStopping: stopping,
    pendingAdmissionWaiting: live === null && effectiveTurnAdmission !== null && effectiveTurnAdmission.phase !== 'failed',
    hasDraft:
      composerText.trim().length > 0 ||
      composerAttachments.length > 0 ||
      hasCenterFileRefs(composerBodyParts) ||
      (!activeEditing && pastedTextAttachments.length > 0),
    canStop,
  });
  const isStoppingPhase = desktopComposerAction === 'stopping';
  const isPreLlmPhase = desktopComposerAction === 'loading';
  const isLlmRunningPhase =
    !isArchived && !isStoppingPhase && !isPreLlmPhase && online && isBotLlmRunningPhase(liveActivity.phase);
  const canSteer = canSteerBotActivity({
    activity: liveActivity,
    online,
    archived: isArchived,
    isStopping: stopping || isStoppingPhase,
  });
  const showComposerStop = shouldShowComposerStop({
    phase: liveActivity.phase,
    online,
    archived: isArchived,
    isStopping: stopping,
    canStop,
  });
  const requestStop = () => stop.request(stopTask);
  void avatarVersion; // 头像保存后 bump：重新计算 key 下各 GrokBotAvatar preset

  const statusText = !online
    ? (directoryUnknown || centerInterrupted ? t('设备状态待确认', 'Device status unknown') : t('离线', 'Offline'))
    : livePaused
      ? (liveRecovering
          ? t('实时进度已暂停，正在自动同步…', 'Live updates paused, syncing…')
          : (liveError || t('实时进度已暂停', 'Live updates paused')))
      : live
        ? awaitingAnswer ?? (
            isSendingMessage && !isBotActivityBusy(activity)
              ? (activity.webhookStopPending ? t('发送中 · Webhook 停止待同步', 'Sending · Webhook stop pending') : t('发送中', 'Sending'))
              : botActivityText(activity, t)
          )
        : isSendingMessage
          ? t('发送中', 'Sending')
          : t('正在同步…', 'Syncing…');
  const showActivity = !online || (!isArchived && (livePaused || isSendingMessage || (live && activity.phase !== 'idle')));

  function openInspector(tab: InspectorTab, trigger?: HTMLElement | null) {
    const opener = trigger ?? (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setInspectorTab((cur) => {
      if (cur === tab) return null;
      if (tab === 'browser') {
        if (opener) browserTriggerRef.current = opener;
      } else if (cur === null || cur === 'browser') {
        if (opener) inspectorTriggerRef.current = opener;
      }
      return tab;
    });
  }

  const inspectorPages: InspectorPage[] = [
    { id: 'model', label: t('模型', 'Model'), Icon: Cpu },
    { id: 'soul', label: t('人设', 'Persona'), Icon: FileText },
    { id: 'skills', label: t('技能', 'Skills'), Icon: Sparkles },
    { id: 'capabilities', label: t('工具与扩展', 'Tools and extensions'), Icon: Puzzle },
    { id: 'schedules', label: t('定时任务', 'Schedules'), Icon: Clock },
    { id: 'vault', label: t('密码凭据', 'Credentials'), Icon: LockKeyhole },
    { id: 'management', label: t('工作目录与 Bot 管理', 'Workspace and bot management'), Icon: Settings },
  ];
  const inspectorPage = inspectorPages.find(page => page.id === inspectorTab);
  const isProfilePage = inspectorTab === 'profile';
  const isManagementPage = inspectorTab === 'management';
  const pendingBrowserTakeover = !livePaused && online && !isArchived && live?.busy
    ? (live.tools
        ?.map(tool => (tool.status === 'running' ? readToolPresentation(tool.presentation) : null))
        .find(pres => pres?.kind === 'google-browser-takeover') ?? null)
    : null;
  const isUploading = imageUploading || uploadStrip.items.some((item) => item.status === 'uploading');
  const awaitingSecurityApproval = Boolean(
    !livePaused &&
      (pendingBrowserTakeover ||
        (online &&
          !isArchived &&
          live?.busy &&
          live.tools?.some((tool) => {
            if (tool.status !== 'running' || !tool.presentation) return false;
            const pres = readToolPresentation(tool.presentation);
            return (
              (pres?.kind === 'vault-unlock' && pres.status === 'pending') ||
              (pres?.kind === GOOGLE_APPROVAL_PRESENTATION_KIND && pres.status === 'pending')
            );
          }))),
  );
  const settingsTab = inspectorPage && inspectorPage.id !== 'management' ? inspectorPage.id : null;
  primaryShortcutBlockedRef.current = browserOpen || stopConfirmOpen || confirmArchive || confirmDelete || confirmClear;
  useTypingRedirect({
    enabled: Boolean(
      pageActive &&
      chatWorkspaceActive &&
      transcriptVisible &&
      !isArchived &&
      !disabled &&
      !inspectorTab &&
      !searchOpen &&
      !stopConfirmOpen &&
      !confirmArchive &&
      !confirmDelete &&
      !confirmClear &&
      !modelPopoverOpen &&
      !contextPopoverOpen,
    ),
    containerRef: stageRef,
    onFocusComposer: () => {
      composerRef.current?.focus();
    },
  });
  const inspectorTitle = inspectorPage?.label ??
    (isProfilePage
      ? t('Bot 资料', 'Bot profile')
      : inspectorTab === 'raw'
        ? t('诊断与原始记录', 'Diagnostics and raw history')
        : t('虚拟桌面', 'Virtual desktop'));
  const managementError = manageError ? (
    <InlineBanner
      compact
      tone="danger"
      className={isManagementPage ? undefined : 'chat-top-banner'}
      title={manageError}
      onDismiss={() => setManageError(null)}
    />
  ) : null;
  const chatMoreMenuItems: PopoverMenuItem[] = [
    {
      key: 'browser',
      label: (
        <span title={t('仅本 Bot 独立会话，与 Google API 授权隔离', 'Isolated per bot, separate from Google API authorization')}>
          {pendingBrowserTakeover ? t('浏览器 · 待接管', 'Browser · Takeover') : t('Bot 内置浏览器', 'Bot browser')}
        </span>
      ),
      icon: <Globe size={18} aria-hidden="true" />,
      onSelect: () => openInspector('browser', moreMenuButtonRef.current),
    },
    {
      key: 'shower',
      label: t('虚拟桌面', 'Virtual desktop'),
      icon: <Monitor size={18} aria-hidden="true" />,
      onSelect: () => openInspector('shower', moreMenuButtonRef.current),
    },
    ...(onOpenPrivateChats
      ? [
          {
            key: 'view-dm',
            label: t('查看 Bot 间私聊', 'View bot direct messages'),
            icon: <MessageSquare size={16} aria-hidden="true" />,
            onSelect: () => onOpenPrivateChats(bot),
          } satisfies PopoverMenuItem,
        ]
      : []),
    {
      key: 'toggle-density',
      label: t('紧凑视图', 'Compact view'),
      icon: <Rows3 size={16} aria-hidden="true" />,
      checked: density === 'compact',
      separatorBefore: true,
      onSelect: () => toggleDensity(),
    },
    {
      key: 'view-profile',
      label: t('资料与设置', 'Profile and settings'),
      icon: <User size={18} aria-hidden="true" />,
      separatorBefore: true,
      onSelect: () => openInspector('profile', moreMenuButtonRef.current),
    },
    {
      key: 'management',
      label: t('工作目录与 Bot 管理', 'Workspace and bot management'),
      icon: <Settings size={18} aria-hidden="true" />,
      onSelect: () => openInspector('management', moreMenuButtonRef.current),
    },
    {
      key: 'raw-history',
      label: t('诊断与原始记录', 'Diagnostics & raw history'),
      icon: <History size={18} aria-hidden="true" />,
      onSelect: () => openInspector('raw', moreMenuButtonRef.current),
    },
  ];
  const hasTaskPrompt = Boolean(
    !isArchived &&
    bannerTask &&
    isTaskWaitingForBot(bannerTask, bot.deviceId, bot.botId) &&
    bannerTask.pendingPrompt,
  );
  const hasTaskQuote = !isArchived && !hasTaskPrompt && Boolean(resolvedTaskContext.showQuoteStrip && bannerTask);
  const respondToTaskPrompt = useCallback(async (
    taskId: string,
    action: { kind: 'confirm_plan' } | { kind: 'answer_prompt'; answer: string },
    banner?: { expectedRevision: number | undefined },
  ) => {
    if (!onRunTaskAction) return;
    const originScope = transientScopeRef.current;
    if (banner) setTaskBannerBusy(true);
    try {
      const target = tasks.find((item) => item.id === taskId);
      await onRunTaskAction({
        ...action,
        scopeKey: taskScopeKey,
        botKey: `${bot.deviceId}:${bot.botId}`,
        taskId,
        taskTitle: target?.title ?? taskId,
        // Only transcript actions look up the revision; a banner passes its rendered value, even if absent.
        expectedRevision: banner ? banner.expectedRevision : target?.revision,
      }, { rethrow: true });
      emitTransientEvent(action.kind === 'confirm_plan' ? 'celebrate' : 'approving', originScope);
    } finally {
      if (banner) setTaskBannerBusy(false);
    }
  }, [onRunTaskAction, tasks, taskScopeKey, bot.deviceId, bot.botId, emitTransientEvent]);
  const primaryDockItems = useMemo<ConditionDockItem[]>(() => {
    if (isArchived) return [];
    const items: ConditionDockItem[] = [];

    if (!livePaused && activeQuestionnaire) {
      items.push({
        id: 'active-questionnaire',
        priority: 90,
        tone: 'attention',
        label: t('待你确认', 'Needs confirmation'),
        badge:
          activeQuestionnaire.presentation.questions.length > 1
            ? t(`${activeQuestionnaire.presentation.questions.length} 题`, `${activeQuestionnaire.presentation.questions.length} Qs`)
            : undefined,
        collapsible: false,
        render: () => (
          <QuestionnaireCard
            key={activeQuestionnaire.key}
            presentation={activeQuestionnaire.presentation}
            active
            docked
            collapsible
            disabled={livePaused || !online || isArchived}
            onSubmit={(input) => submitQuestionnaire(activeQuestionnaire.presentation.installationId, input)}
            t={t}
          />
        ),
      });
    }

    if (taskActionFailure) {
      const failureText =
        taskActionFailure.kind === 'answer_prompt'
          ? t(
              `聊天消息已发送，但答复未同步到任务「${taskActionFailure.taskTitle}」：${taskActionFailure.error}`,
              `Chat message sent, but the answer did not sync to “${taskActionFailure.taskTitle}”: ${taskActionFailure.error}`,
            )
          : taskActionFailure.kind === 'confirm_plan'
            ? t(
                `任务「${taskActionFailure.taskTitle}」的计划确认失败：${taskActionFailure.error}`,
                `Could not confirm the plan for “${taskActionFailure.taskTitle}”: ${taskActionFailure.error}`,
              )
            : t(
                `聊天消息已发送，但备注未同步到任务「${taskActionFailure.taskTitle}」：${taskActionFailure.error}`,
                `Chat message sent, but the note did not sync to “${taskActionFailure.taskTitle}”: ${taskActionFailure.error}`,
              );
      items.push({
        id: 'task-action-failure',
        priority: 90,
        tone: 'danger',
        label: t('任务同步失败', 'Task sync failed'),
        defaultExpanded: true,
        render: () => (
          <InlineBanner
            compact
            tone="danger"
            role="alert"
            title={failureText}
            actions={
              <>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={taskActionRetrying}
                  onClick={() => onRetryTaskAction?.()}
                >
                  {taskActionRetrying ? t('重试中…', 'Retrying…') : t('仅重试任务操作', 'Retry task action only')}
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={taskActionRetrying}
                  onClick={() => onDismissTaskAction?.()}
                >
                  {t('忽略', 'Dismiss')}
                </button>
              </>
            }
          />
        ),
      });
    }

    if (pendingBrowserTakeover) {
      items.push({
        id: 'browser-takeover',
        priority: 85,
        tone: 'attention',
        label: t('浏览器待接管', 'Browser takeover requested'),
        defaultExpanded: true,
        render: () => (
          <InlineBanner
            compact
            tone="attention"
            role="status"
            title={pendingBrowserTakeover.reason || t('请接管内置浏览器完成登录或验证。', 'Take over the bot browser to sign in or verify your identity.')}
            actions={
              <button
                type="button"
                className="primary-button"
                onClick={(event) => openInspector('browser', event.currentTarget)}
              >
                <Globe size={18} aria-hidden="true" /> {t('打开浏览器', 'Open browser')}
              </button>
            }
          />
        ),
      });
    }

    const renderTaskBanner = () => (
      <TaskChatPromptBanner
        variant="desktop"
        embeddedInDock
        botDeviceId={bot.deviceId}
        botId={bot.botId}
        task={bannerTask}
        focusedStep={focusedStep}
        showQuoteStrip={resolvedTaskContext.showQuoteStrip}
        waitingTasksCount={resolvedTaskContext.waitingTasks.length}
        waitingTaskIndex={resolvedTaskContext.waitingIndex}
        bots={taskBots}
        busy={taskBannerBusy}
        onClearQuote={onClearTaskQuote}
        onCycleWaitingTask={onCycleWaitingTask}
        onConfirmPlan={(taskId, expectedRevision) =>
          respondToTaskPrompt(taskId, { kind: 'confirm_plan' }, { expectedRevision })}
        onOpenTaskDetail={(taskId, openEdit) => onOpenTask?.(taskId, openEdit)}
        onAnswerPrompt={(taskId, answer, expectedRevision) =>
          respondToTaskPrompt(taskId, { kind: 'answer_prompt', answer }, { expectedRevision })}
      />
    );
    if (hasTaskPrompt && bannerTask?.pendingPrompt) {
      const promptKind = bannerTask.pendingPrompt.kind;
      items.push({
        id: 'task-prompt',
        priority: 80,
        tone: 'attention',
        label: promptKind === 'plan' ? t('待确认安排', 'Review plan') : t('待你回应', 'Reply needed'),
        badge:
          resolvedTaskContext.waitingTasks.length > 1
            ? `${resolvedTaskContext.waitingIndex + 1}/${resolvedTaskContext.waitingTasks.length}`
            : undefined,
        defaultExpanded: true,
        render: renderTaskBanner,
      });
    }

    if (!activeEditing && quoteReply) {
      items.push({
        id: 'quote-reply',
        priority: 40,
        tone: 'info',
        label: t('引用回复', 'Quote reply'),
        collapsible: false,
        render: () => (
          <QuoteReplyBanner
            quote={quoteReply}
            disabled={disabled || receiptBusy}
            onJump={(turnId) => {
              jumpToTurnElement(transcriptScrollRef.current, turnId);
            }}
            onCancel={() => setQuoteReply(null)}
            tr={t}
          />
        ),
      });
    }

    if (hasTaskQuote && bannerTask) {
      items.push({
        id: 'task-quote',
        priority: 10,
        tone: 'neutral',
        label: t('关联任务', 'Linked task'),
        defaultExpanded: true,
        render: renderTaskBanner,
      });
    }

    return items;
  }, [
    isArchived,
    livePaused,
    activeQuestionnaire,
    online,
    submitQuestionnaire,
    t,
    taskActionFailure,
    taskActionRetrying,
    onRetryTaskAction,
    onDismissTaskAction,
    pendingBrowserTakeover,
    hasTaskPrompt,
    activeEditing,
    quoteReply,
    setQuoteReply,
    disabled,
    receiptBusy,
    hasTaskQuote,
    bannerTask,
    bot.deviceId,
    bot.botId,
    focusedStep,
    resolvedTaskContext.showQuoteStrip,
    resolvedTaskContext.waitingTasks.length,
    resolvedTaskContext.waitingIndex,
    taskBots,
    taskBannerBusy,
    onClearTaskQuote,
    onCycleWaitingTask,
    respondToTaskPrompt,
    onOpenTask,
    inspectorTab,
  ]);
  const example = t('帮我梳理今天的待办事项。', 'Help me organize today’s tasks.');
  const modelSummary = formatBotModelSummary(bot as DesktopBotDirectoryEntry, { connectedToCenter, t });

  return (
    <div className="chat-stage" ref={setStageRef}>
      <div className="chat-column">
      {chatBoard.storageError ? (
        <InlineBanner compact tone="attention" role="alert" className="chat-top-banner" title={chatBoard.storageError} />
      ) : null}
      <header className="chat-header">
        {listCollapsed && onExpandSidebar ? (
          <button
            ref={expandSidebarButtonRef}
            type="button"
            className="icon-button sidebar-reopen-btn"
            onClick={onExpandSidebar}
            aria-label={t('展开会话列表', 'Expand conversation list')}
            aria-expanded={false}
            title={t(`展开会话列表（${SHORTCUT_MOD_LABEL}B）`, `Expand conversation list (${SHORTCUT_MOD_LABEL}B)`)}
          >
            <PanelLeftOpen size={16} aria-hidden="true" />
          </button>
        ) : null}
        {returnTaskId && onReturnToTask ? (
          <button
            type="button"
            className="quiet-button"
            onClick={() => onReturnToTask(returnTaskId)}
            title={t('返回刚才查看的任务详情', 'Return to task details')}
          >
            <ArrowLeft size={15} aria-hidden="true" /> {t('返回任务', 'Back to task')}
          </button>
        ) : null}
        <button
          type="button"
          className="chat-header-pill"
          onClick={(event) => openInspector('profile', event.currentTarget)}
          aria-label={[bot.role, isArchived && t('已归档', 'Archived'), deviceName, showActivity && statusText, t('打开 Bot 设置', 'Open bot settings')].filter(Boolean).join(' ')}
          aria-haspopup="dialog"
          aria-expanded={inspectorDialogOpen}
          title={t(`${bot.role} · ${deviceName} · ${statusText} · Bot 设置（${SHORTCUT_MOD_LABEL}.）`, `${bot.role} · ${deviceName} · ${statusText} · Bot settings (${SHORTCUT_MOD_LABEL}.)`)}
        >
          <GrokBotAvatar
            botKey={botAvatarKey(bot)}
            roleName={bot.role}
            isPrimary={isPrimary && !isArchived}
            starBadge={isPrimary && !isArchived}
            platformBadge={devicePlatform}
            busy={!livePaused && liveBusy}
            reflecting={Boolean(!livePaused && live?.learning?.active)}
            offline={!online && !directoryUnknown && !centerInterrupted}
            size={40}
          />
          <span className="chat-header-pill-text">
            <span className="chat-header-pill-name-row">
              <span className="chat-header-pill-name">{bot.role}</span>
              {isArchived ? <span className="archived-pill">{t('已归档', 'Archived')}</span> : null}
            </span>
            <span className="chat-device-line">
              <span>{deviceName}</span>
              {showActivity && <span>{statusText}</span>}
            </span>
          </span>
          <Settings className="chat-header-settings-icon" size={18} aria-hidden="true" />
        </button>

        <div className="chat-header-actions">
          {otherAttentionBots.length > 0 && onJumpToAttentionBot ? (
            <button
              type="button"
              className="chat-attention-pill"
              onClick={() => onJumpToAttentionBot(otherAttentionBots[0])}
              title={t(`切换到待确认的 Bot：${otherAttentionBots.map((item) => item.role).join('、')}`, `Switch to bot needing confirmation: ${otherAttentionBots.map((item) => item.role).join(', ')}`)}
            >
              <span className="chat-attention-dot" aria-hidden="true" />
              <span className="chat-attention-text">
                {otherAttentionBots.length === 1
                  ? t(`待你确认 · ${otherAttentionBots[0].role}`, `Needs you · ${otherAttentionBots[0].role}`)
                  : t(`待你确认 · ${otherAttentionBots[0].role} +${otherAttentionBots.length - 1}`, `Needs you · ${otherAttentionBots[0].role} +${otherAttentionBots.length - 1}`)}
              </span>
            </button>
          ) : null}
          <button
            ref={searchButtonRef}
            type="button"
            className={`icon-button${searchOpen ? ' is-active' : ''}`}
            aria-pressed={searchOpen}
            onClick={() => {
              setSearchOpen((prev) => {
                if (prev) setChatSearch('');
                return !prev;
              });
            }}
            title={t(`会话内查找（${SHORTCUT_MOD_LABEL}F）`, `Find in conversation (${SHORTCUT_MOD_LABEL}F)`)}
            aria-label={t('会话内查找', 'Find in conversation')}
          >
            <Search size={17} aria-hidden="true" />
          </button>
          {pendingBrowserTakeover && (
            <button
              type="button"
              className="chat-attention-pill"
              onClick={(event) => openInspector('browser', event.currentTarget)}
              title={t('仅本 Bot 独立会话，与 Google API 授权隔离', 'Isolated per bot, separate from Google API authorization')}
            >
              <Globe size={18} aria-hidden="true" /> {t('接管浏览器', 'Take over browser')}
            </button>
          )}
          <PopoverMenu
            align="end"
            side="bottom"
            ariaLabel={t('更多操作', 'More actions')}
            items={chatMoreMenuItems}
            trigger={({ triggerProps }) => (
              <button
                {...triggerProps}
                ref={(el) => {
                  moreMenuButtonRef.current = el;
                  triggerProps.ref(el);
                }}
                type="button"
                className="icon-button"
                aria-label={t('更多操作', 'More actions')}
                title={t('更多操作', 'More actions')}
              >
                <MoreHorizontal size={17} aria-hidden="true" />
              </button>
            )}
          />
        </div>
      </header>

      {awaitingAnswer && !activeQuestionnaire ? <p className="chat-awaiting-answer" role="status">{awaitingAnswer}</p> : null}

      {isManagementPage ? null : managementError}

      {online && livePaused && liveRecovering && !rawError ? (
        <InlineBanner
          compact
          tone="neutral"
          role="status"
          className="chat-top-banner"
          title={t('实时进度已暂停，正在自动同步最新结果…', 'Live updates paused, syncing latest results…')}
        />
      ) : null}
      {online && liveEnded && !liveRecovering && !liveError && !rawError ? (
        <InlineBanner
          compact
          tone="neutral"
          role="status"
          className="chat-top-banner"
          title={t('实时进度已暂停。', 'Live updates paused.')}
          actions={
            <button
              type="button"
              className="secondary-button"
              onClick={handleManualResync}
            >
              {t('重新同步', 'Resync')}
            </button>
          }
        />
      ) : null}
      {!online && !directoryUnknown && readsActive && !centerInterrupted ? (
        <InlineBanner
          compact
          tone="attention"
          role="status"
          className="chat-top-banner"
          title={identity ? t(`${deviceName}（${bot.role}）当前离线`, `${deviceName} (${bot.role}) is offline`) : t('当前连接已断开', 'Disconnected')}
          detail={t('正在显示最后同步的只读记录；恢复在线后可继续发送。', 'Showing last synced read-only history; you can send again once back online.')}
        />
      ) : null}

      <ChatTranscript
        entries={rawItems}
        live={live}
        livePaused={livePaused}
        liveRecovering={online && liveRecovering}
        clearedThroughEntryId={clearedThroughEntryId}
        bot={bot}
        knownBots={knownBots}
        activity={transcriptActivity}
        awaitingAnswer={Boolean(!livePaused && (awaitingAnswer || activeQuestionnaire))}
        awaitingSecurityApproval={awaitingSecurityApproval}
        isUploading={isUploading}
        transientEvent={transientEvent}
        avatarKey={botAvatarKey(bot)}
        devicePlatform={devicePlatform}
        search={chatSearch}
        findOpen={searchOpen}
        onSearchChange={setChatSearch}
        onCloseFind={() => {
          setSearchOpen(false);
          setChatSearch('');
          window.setTimeout(() => searchButtonRef.current?.focus(), 0);
        }}
        density={density}
        suppressedQuestionnaireKey={activeQuestionnaire?.key}
        onActiveQuestionnaireChange={setActiveQuestionnaire}
        onQuoteReply={composer.attempt ? undefined : handleQuoteReply}
        transcriptScrollRef={transcriptScrollRef}
        unreadAfter={historyProof?.lineage === bot.lastReply?.lineage ? unreadAfter : undefined}
        questionnaireRequestId={focusQuestionnaire}
        onQuestionnaireFocused={onQuestionnaireFocused}
        archived={isArchived}
        scopeKey={toolScopeKey}
        disabled={!online}
        onSubmitQuestionnaire={submitQuestionnaire}
        onSubmitVaultUnlock={submitVaultUnlock}
        onRespondGoogleApproval={inspectorWorkspaceVisible ? respondGoogleApproval : undefined}
        googleContext={googleContext}
        attachmentFetcher={attachmentFetcher}
        loading={historyOnline && rawLoading}
        error={historyOnline ? (rawError || (!liveRecovering ? liveError : null)) : null}
        onRetry={handleManualResync}
        onOpenLearnedSkills={() => openInspector('skills')}
        canEditTurns={canEditTurns}
        editingEntryId={activeEditing?.entryId ?? null}
        onEditTurn={startEditTurn}
        filesTransport={filesTransport}
        onQuoteFileInChat={
          !isArchived && !composer.attempt
            ? (file) => {
                composerRef.current?.insertFileChips([file]);
                composerRef.current?.focus();
              }
            : undefined
        }
        onOpenTask={onOpenTask}
        onConfirmTaskPlan={
          !isArchived && onRunTaskAction
            ? (taskId) => respondToTaskPrompt(taskId, { kind: 'confirm_plan' })
            : undefined
        }
        onAnswerTaskPrompt={
          !isArchived && onRunTaskAction
            ? (taskId, answer) => respondToTaskPrompt(taskId, { kind: 'answer_prompt', answer })
            : undefined
        }
        emptyActions={
          !isArchived && online && !composer.text && <button
            type="button"
            className="secondary-button"
            disabled={disabled || !composer.key}
            onClick={() => { onChangeText(example); composerRef.current?.focus(); }}
          >{example}</button>
        }
      />


      {isArchived ? (
        <>
          {primaryDockItems.length > 0 ? (
            <ConditionDock items={primaryDockItems} className="bot-condition-dock bot-condition-dock-archived" />
          ) : null}
          <footer className="archived-readonly-footer" role="status" aria-label={t('已归档只读状态', 'Archived read-only status')}>
            <div className="archived-readonly-copy">
              <span className="archived-readonly-title">{t('此 Bot 已归档，当前为只读历史', 'This bot is archived (read-only history)')}</span>
              <span className="archived-readonly-detail">
                {t(`剩余 ${remainingArchiveDays(bot.archivedAt)} 天后自动清理`, `Auto-deletes in ${remainingArchiveDays(bot.archivedAt)} days`)}
                {bot.archivedAt ? t(` · 归档于 ${formatTime(bot.archivedAt)}`, ` · archived ${formatTime(bot.archivedAt)}`) : ''}
              </span>
            </div>
            <div className="archived-readonly-actions">
              <button
                type="button"
                className="primary-button"
                disabled={!online || manageBusy}
                onClick={() => void handleUnarchive()}
              >
                <RotateCcw size={14} aria-hidden="true" />
                {manageAction === 'unarchive' ? t('恢复中…', 'Restoring…') : t('恢复 Bot', 'Restore bot')}
              </button>
              {!isPrimary ? (
                <button
                  type="button"
                  className="secondary-button danger-outline"
                  disabled={!online || manageBusy}
                  onClick={(event) => {
                    confirmTriggerRef.current = event.currentTarget;
                    setManageError(null);
                    setConfirmDelete(true);
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  {t('永久删除 Bot', 'Delete bot permanently')}
                </button>
              ) : null}
            </div>
          </footer>
        </>
      ) : (
        <Composer
          key={composer.editorKey}
          editorRef={composerRef}
          text={composerText}
          bodyParts={composerBodyParts}
          onChangeBodyParts={onChangeBodyParts}
          filesTransport={filesTransport}
          onPickCenterFiles={filesTransport?.pickAndUpload ? pickCenterFiles : undefined}
          onClickEditorFile={filesTransport ? handleClickEditorFile : undefined}
          uploadItems={uploadStrip.items}
          onCancelUpload={filesTransport?.cancelUpload ? (taskId) => void filesTransport.cancelUpload?.(taskId) : undefined}
          onDismissUpload={uploadStrip.dismiss}
          dropHover={chatDropHover}
          files={composerFiles}
          onRemoveFile={removeFile}
          attachments={composerAttachments}
          onRemoveAttachment={removeAttachment}
          attachmentFetcher={attachmentFetcher}
          onPickImage={directoryUnknown ? undefined : pickImage}
          hasNativeClipboardImage={Boolean(api.pickImages)}
          pastedTextAttachments={activeEditing ? [] : pastedTextAttachments}
          onAddPastedText={activeEditing ? undefined : addPastedTextAttachment}
          onRemovePastedText={activeEditing ? undefined : composer.removePastedText}
          canPick={!isArchived && !activeEditing && identity?.kind === 'local'}
          onPick={pickFile}
          sendState={sendState}
          queueOnly={!online && !directoryUnknown}
          receiptBusy={receiptBusy}
          sendError={sendError}
          sendNotice={sendNotice}
          onSend={(delivery) => void handleSend(delivery)}
          canSend={!directoryUnknown && (
            activeEditing
              ? canEditTurns &&
                !imageUploading &&
                (activeEditing.text.trim().length > 0 ||
                  activeEditing.attachments.length > 0 ||
                  hasCenterFileRefs(activeEditing.bodyParts))
              : !isArchived &&
                !isPreLlmPhase &&
                !isStoppingPhase &&
                !!identity &&
                !!composer.key &&
                (composer.text.trim().length > 0 ||
                  composer.attachments.length > 0 ||
                  hasCenterFileRefs(composer.bodyParts) ||
                  pastedTextAttachments.length > 0) &&
                !composer.attempt &&
                !imageUploading
          )}
          disabled={activeEditing ? editSubmitting : disabled}
          isPreLlm={isPreLlmPhase}
          isLlmRunning={isLlmRunningPhase}
          canSteer={canSteer}
          isStopping={isStoppingPhase}
          canStop={showComposerStop}
          stopDisabled={stopDisabled}
          onStop={requestStop}
          stopButtonRef={stopButtonRef}
          attempt={activeEditing ? null : composer.attempt}
          turnAdmission={activeEditing ? null : effectiveTurnAdmission}
          onRetryTurnAdmission={() => void retryTurnAdmission()}
          onRestoreTurnAdmission={() => void restoreFailedTurnAdmission()}
          canRestoreTurnAdmission={Boolean(!activeEditing && effectiveTurnAdmission?.phase === 'failed' && online && !isArchived && !queueBusy && !stopping && sendState === 'idle')}
          canCancelTurnAdmission={Boolean(!activeEditing && effectiveTurnAdmission?.phase === 'failed' && canStop && !stopDisabled)}
          allowTypedCommands={allowTypedCommands}
          onInsertSlash={(cmd) => composer.editText(cmd)}
          onRunSlash={(cmd) => {
            handleRunSlashCommand(cmd);
          }}
          onOpenModelPopover={() => setModelPopoverOpen(true)}
          onOpenContextPopover={() => {
            setContextPopoverOpen(true);
            void refreshContextStatus();
          }}
          skills={botSkills}
          onOpenSendRecord={activeEditing ? undefined : openSendRecord}
          queuedItems={queuedStripItems}
          queueBusy={directoryUnknown || queueBusy}
          onRecallQueued={(item) => void recallQueuedItems([item])}
          onRecallAllQueued={snapshot => void recallQueuedItems(snapshot)}
          onDiscardQueued={(item) => void recallQueuedItems([item], false)}
          onSteerQueued={canSteer ? ((item) => void steerQueuedItem(item)) : undefined}
          isEditingTurn={Boolean(activeEditing)}
          onCancelEditTurn={() => {
            if (editSubmitting) return;
            setEditingTurn(null);
            setSendError(null);
            window.setTimeout(() => composerRef.current?.focus(), 0);
          }}
          hasQuoteReply={Boolean(!activeEditing && quoteReply)}
          onCancelQuoteReply={() => setQuoteReply(null)}
          hasDockedQuestionnaire={Boolean(!livePaused && activeQuestionnaire)}
          bottomLeftControl={
            <QuickModelEffortPopover
              api={centerApi}
              identity={centerApi.identity}
              deviceId={bot.deviceId}
              botId={bot.botId}
              fallbackBot={bot as DesktopBotDirectoryEntry}
              connectedToCenter={connectedToCenter}
              disabled={isArchived || directoryUnknown}
              onOpenFullSettings={() => openInspector('model')}
              onModelSwitched={(prevName, nextName) => {
                notice.notify({
                  id: `quick-model-switched:${bot.botId}`,
                  tone: 'info',
                  title: t(`已切换模型：${prevName} → ${nextName}`, `Switched model: ${prevName} → ${nextName}`),
                });
                onLiveActivityRef.current?.();
                void refreshContextStatus();
              }}
              open={modelPopoverOpen}
              onOpenChange={setModelPopoverOpen}
              align="start"
              side="top"
            />
          }
          bottomRightControl={
            <ContextUsageMeter
              status={contextStatus}
              loading={contextLoading}
              showPercent
              onCompact={() => {
                if (
                  !online ||
                  isArchived ||
                  Boolean(live?.busy) ||
                  liveBusy ||
                  stopping ||
                  slashBusy !== null ||
                  Boolean(composer.attempt) ||
                  disabled
                ) {
                  return;
                }
                setContextPopoverOpen(false);
                void runSlash('/compact');
              }}
              compactDisabled={
                !online ||
                isArchived ||
                Boolean(live?.busy) ||
                liveBusy ||
                stopping ||
                slashBusy !== null ||
                Boolean(composer.attempt) ||
                disabled
              }
              compacting={slashBusy === '/compact'}
              onOpen={() => {
                void refreshContextStatus();
              }}
              open={contextPopoverOpen}
              onOpenChange={setContextPopoverOpen}
              align="end"
              side="top"
            />
          }
          extraDockItems={primaryDockItems}
        />
      )}
      {chatDropHover ? (
        <div className="chat-drop-overlay" aria-live="polite">
          <div className="chat-drop-overlay-card">
            <Upload size={26} aria-hidden="true" />
            <div className="chat-drop-overlay-title">
              {t('松开以上传并附加到当前对话', 'Drop to attach or upload to this conversation')}
            </div>
            <div className="chat-drop-overlay-desc">
              {t('图片与文件将上传至中心文件库并自动插入 @引用', 'Images and files upload to Center Files and insert as @mentions')}
            </div>
          </div>
        </div>
      ) : null}
      <FilePreviewModal
        file={editorPreviewFile}
        transport={filesTransport}
        open={Boolean(editorPreviewFile)}
        onClose={() => setEditorPreviewFile(null)}
        onDeleted={() => setEditorPreviewFile(null)}
        onRenamed={(updated) => setEditorPreviewFile(updated)}
      />
      </div>

      <Dialog.Root open={stopConfirmOpen} onOpenChange={open => {
        if (!open) stop.cancel();
      }}>
        <Dialog.Portal>
          <Dialog.Overlay className="desktop-dialog-overlay" />
          <Dialog.Content
            className="desktop-dialog confirm-action-dialog"
            {...FLOATING_OUTSIDE_GUARD_PROPS}
            onEscapeKeyDown={(event) => {
              if (hasOpenFloatingPopover()) event.preventDefault();
            }}
            onCloseAutoFocus={event => {
              event.preventDefault();
              if (!inspectorWorkspaceVisibleRef.current) return;
              if (stopButtonRef.current && !stopButtonRef.current.disabled) stopButtonRef.current.focus();
              else stageRef.current?.querySelector<HTMLButtonElement>('.chat-header-pill')?.focus();
            }}
          >
            <div className="desktop-dialog-head"><Dialog.Title>{t('停止 Bot 任务', 'Stop bot tasks')}</Dialog.Title></div>
            <div className="confirm-action-body">
              <Dialog.Description>{t(`停止「${bot.role}」的所有进行中和排队任务，包括其他会话和后台任务。`, `Stop all active and queued tasks for "${bot.role}", including other chats and background tasks.`)}</Dialog.Description>
              <ActionBar align="end" className="form-actions">
                <Dialog.Close asChild><button type="button" className="secondary-button">{t('取消', 'Cancel')}</button></Dialog.Close>
                <button type="button" className="primary-button danger-button" onClick={stop.confirm}>{t('停止 Bot 任务', 'Stop bot tasks')}</button>
              </ActionBar>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={Boolean(stageEl) && inspectorDialogOpen}
        modal={compactOverlay}
        onOpenChange={(open) => {
          if (!open && inspectorWorkspaceVisibleRef.current) setInspectorTab(null);
        }}
      >
        <Dialog.Portal container={stageEl}>
          <Dialog.Overlay className="inspector-scrim" />
          <Dialog.Content
            ref={inspectorContentRef}
            className="inspector-drawer"
            {...FLOATING_OUTSIDE_GUARD_PROPS}
            onEscapeKeyDown={(event) => {
              const target = event.target instanceof Element ? event.target : null;
              if (
                hasOpenFloatingPopover() ||
                Boolean(document.querySelector('[data-shower-overlay], [data-shower-takeover="true"]')) ||
                Boolean(target?.closest('[data-shower-overlay], [data-shower-takeover="true"]'))
              ) {
                event.preventDefault();
                return;
              }
              if (
                !compactOverlay &&
                target &&
                inspectorContentRef.current &&
                !inspectorContentRef.current.contains(target)
              ) {
                event.preventDefault();
              }
            }}
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              inspectorContentRef.current?.focus();
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              const opener = inspectorTriggerRef.current;
              inspectorTriggerRef.current = null;
              if (!inspectorWorkspaceVisibleRef.current) return;
              if (opener?.isConnected) {
                opener.focus();
              } else {
                stageRef.current?.querySelector<HTMLButtonElement>('.chat-header-pill')?.focus();
              }
            }}
          >
            <div className="inspector-head">
              {inspectorPage ? (
                <button type="button" className="icon-button" aria-label={t('返回资料', 'Back to profile')} onClick={() => setInspectorTab('profile')}>
                  <ArrowLeft size={16} aria-hidden="true" />
                </button>
              ) : null}
              <Dialog.Title className="inspector-title" ref={inspectorTitleRef} tabIndex={-1} aria-label={`${bot.role} · ${inspectorTitle}`}>
                {isProfilePage || inspectorPage ? inspectorTitle : `${bot.role} · ${inspectorTitle}`}
              </Dialog.Title>
              <Dialog.Description className="sr-only">
                {t(`管理 ${deviceName} 上的 ${bot.role}。`, `Manage ${bot.role} on ${deviceName}.`)}
              </Dialog.Description>
              <button
                type="button"
                className="icon-button"
                onClick={() => setInspectorTab(null)}
                aria-label={t('关闭工作台', 'Close inspector')}
                title={t(`关闭工作台（${SHORTCUT_MOD_LABEL}.）`, `Close inspector (${SHORTCUT_MOD_LABEL}.)`)}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <div className="inspector-body" ref={inspectorBodyRef} onScroll={(event) => {
              if (isProfilePage) profileScrollRef.current = event.currentTarget.scrollTop;
            }}>
              <div className="inspector-section" hidden={!isProfilePage && !isManagementPage}>
                <p className="metadata inspector-device">{bot.role} · {deviceName}</p>
                <div className="bot-avatar-studio" hidden={!isProfilePage}>
                  <BotAvatarStudio
                    api={api}
                    deviceId={bot.deviceId}
                    botId={bot.botId}
                    key={botAvatarKey(bot)}
                    botKey={botAvatarKey(bot)}
                    roleName={bot.role}
                    isPrimary={isPrimary && !isArchived}
                    onChanged={() => { setAvatarVersion((v) => v + 1); onLiveActivity?.(); }}
                  />
                </div>
                <BotProfile api={api} centerApi={centerApi} bot={bot} page={isManagementPage ? 'management' : 'profile'} onSaved={onProfileSaved} />
                {isProfilePage ? (
                  <nav className="inspector-links" aria-label={t('Bot 设置', 'Bot settings')}>
                    {onOpenPrivateChats && (
                      <button
                        type="button"
                        className="inspector-link"
                        onClick={() => {
                          setInspectorTab(null);
                          onOpenPrivateChats(bot);
                        }}
                      >
                        <MessagesSquare size={18} aria-hidden="true" />
                        <span className="inspector-link-label">{t('Bot 间私聊', 'Bot direct messages')}</span>
                        <ChevronRight size={18} aria-hidden="true" />
                      </button>
                    )}
                    {inspectorPages.map(({ id, label, Icon }) => (
                      <button
                        key={id}
                        type="button"
                        className="inspector-link"
                        data-inspector-page={id}
                        onClick={() => {
                          profileScrollRef.current = inspectorBodyRef.current?.scrollTop ?? 0;
                          setInspectorTab(id);
                        }}
                      >
                        <Icon size={18} aria-hidden="true" />
                        <span className="inspector-link-label">{label}</span>
                        {id === 'model' && (
                          <span className="inspector-link-value" data-tone={modelSummary.tone}>
                            <span className="inspector-model-name" title={modelSummary.primaryText}>
                              {modelSummary.primaryText}
                            </span>
                            {modelSummary.badgeText ? <span className="inspector-default-pill">{modelSummary.badgeText}</span> : null}
                          </span>
                        )}
                        <ChevronRight size={18} aria-hidden="true" />
                      </button>
                    ))}
                  </nav>
                ) : null}
                {isManagementPage ? (
                  <section className="inspector-lifecycle" aria-label={t('Bot 管理', 'Bot management')}>
                    <h3 className="inspector-section-title">{t('对话与 Bot 管理', 'Manage chat and bot')}</h3>
                    {isPrimary && !isArchived ? (
                      <p className="hint">{t('归档或删除主 Bot 前，请先将其他 Bot 设为主 Bot。', 'Choose another primary bot before archiving or deleting this one.')}</p>
                    ) : null}
                    <ActionBar align="start" className="form-actions">
                      {!isPrimary && !isArchived ? (
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={!online || manageBusy}
                          onClick={() => void handleSetPrimary()}
                        >
                          {manageAction === 'setPrimary' ? t('设置中…', 'Setting…') : t('★ 设为主 Bot', '★ Set as primary bot')}
                        </button>
                      ) : null}
                      {!isArchived ? (
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={!online || manageBusy || slashBusy !== null || liveBusy}
                          onClick={(event) => {
                            confirmTriggerRef.current = event.currentTarget;
                            setManageError(null);
                            setConfirmArchive(false);
                            setConfirmDelete(false);
                            setConfirmClear(true);
                          }}
                        >
                          {manageAction === 'clear' ? t('清空中…', 'Clearing…') : t('清空对话', 'Clear conversation')}
                        </button>
                      ) : null}
                      {!isArchived ? (
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={!online || manageBusy || isPrimary}
                          onClick={(event) => {
                            confirmTriggerRef.current = event.currentTarget;
                            setManageError(null);
                            setConfirmClear(false);
                            setConfirmDelete(false);
                            setConfirmArchive(true);
                          }}
                        >
                          {manageAction === 'archive' ? t('正在归档…', 'Archiving…') : t('归档 Bot', 'Archive bot')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={!online || manageBusy}
                          onClick={() => void handleUnarchive()}
                        >
                          {manageAction === 'unarchive' ? t('恢复中…', 'Restoring…') : t('恢复 Bot', 'Restore bot')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="secondary-button danger-outline"
                        disabled={!online || manageBusy || isPrimary}
                        onClick={(event) => {
                          confirmTriggerRef.current = event.currentTarget;
                          setManageError(null);
                          setConfirmArchive(false);
                          setConfirmClear(false);
                          setConfirmDelete(true);
                        }}
                      >
                        {t('永久删除 Bot', 'Delete bot permanently')}
                      </button>
                    </ActionBar>
                    {clearDone ? <div className="status online" role="status">{t('已清空对话历史', 'Chat history cleared')}</div> : null}
                    {managementError}
                  </section>
                ) : null}
              </div>
              {settingsTab ? (
                <BotSettings
                  api={api}
                  botId={bot.botId}
                  botName={bot.role}
                  hostLabel={deviceName}
                  hostPlatform={devicePlatform}
                  tab={settingsTab}
                  open
                  onOpenCenterAdmin={onOpenCenterAdmin}
                  onOpenBrowser={() => setInspectorTab('browser')}
                  onModelSaved={(cfg) => {
                    onBotUpdated({ botId: bot.botId, modelRef: cfg.effective.modelRef ?? cfg.overrides.modelRef ?? null });
                    void refreshContextStatus();
                  }}
                />
              ) : null}
              {inspectorTab === 'raw' ? (
                <RawHistoryPane
                  items={rawItems}
                  loading={historyOnline && rawLoading}
                  error={rawError}
                  onRetry={() => void loadRaw()}
                  offline={!historyOnline && !directoryUnknown && !centerInterrupted}
                />
              ) : null}
              {inspectorTab === 'shower' ? (
                <ShowerPreview
                  key={sess}
                  variant="desktop"
                  call={callShower}
                  botName={bot.role}
                  target={{ botId: bot.botId }}
                  connected={api.transportConnected && pageActive}
                  onClose={() => setInspectorTab(null)}
                />
              ) : null}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={browserDialogOpen}
        onOpenChange={(open) => {
          if (!open && inspectorWorkspaceVisibleRef.current) setInspectorTab(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Content
            className="bot-browser-dialog"
            data-browser-overlay="true"
            {...FLOATING_OUTSIDE_GUARD_PROPS}
            onEscapeKeyDown={(event) => {
              const target = event.target;
              if (
                hasOpenFloatingPopover() ||
                (target instanceof Element &&
                  target.closest('.bb-stage--interactive, .bb-remote-input, .ui-popover-menu[data-ui-dialog="open"]'))
              ) {
                event.preventDefault();
              }
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const opener = browserTriggerRef.current;
              browserTriggerRef.current = null;
              if (!inspectorWorkspaceVisibleRef.current) return;
              if (opener?.isConnected) {
                opener.focus();
              } else {
                stageRef.current?.querySelector<HTMLButtonElement>('.chat-header-pill')?.focus();
              }
            }}
          >
            <Dialog.Title className="sr-only">{t(`${bot.role} 的浏览器`, `${bot.role} browser`)}</Dialog.Title>
            <Dialog.Description className="sr-only">
              {t(`查看并控制 Bot「${bot.role}」的内置浏览器会话。`, `View and control the built-in browser session for ${bot.role}.`)}
            </Dialog.Description>
            <BotBrowserPanel
              key={`browser:${sess}:${bot.botId}`}
              botId={bot.botId}
              deviceId={bot.deviceId}
              botName={bot.role}
              mode="sidebar"
              connected={online && pageActive}
              request={callBrowser}
              subscribeFrames={subscribeBrowserFrames}
              nativePresenter={nativeBrowser}
              browserPlacement={nativeBrowser && localBrowser !== nativeBrowser && browserConnectionKind === 'relay' ? {
                value: browserPlacement, canChange: true, set: setBrowserPlacement,
              } : undefined}
              onClose={() => setInspectorTab(null)}
            />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ConfirmDialog
        open={confirmArchive && !isArchived && !isPrimary}
        title={t(`归档 Bot「${bot.role}」`, `Archive "${bot.role}"`)}
        description={t(
          `归档「${bot.role}」后，对话转为只读。归档满 ${ARCHIVE_RETENTION_DAYS} 天会自动清理，期间可在已归档 Bot 中恢复。`,
          `Archiving "${bot.role}" makes its chat read-only. It auto-deletes after ${ARCHIVE_RETENTION_DAYS} days and can be restored before then.`,
        )}
        busy={manageBusy}
        disabled={!online}
        error={manageError}
        cancelLabel={t('取消', 'Cancel')}
        confirmLabel={manageAction === 'archive' ? t('正在归档…', 'Archiving…') : t('归档 Bot', 'Archive bot')}
        onCancel={() => {
          if (!manageBusy) {
            setConfirmArchive(false);
            setManageError(null);
          }
        }}
        onConfirm={() => {
          if (!online || manageBusy) return;
          void handleArchive();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const opener = confirmTriggerRef.current;
          confirmTriggerRef.current = null;
          if (!inspectorWorkspaceVisibleRef.current) return;
          if (opener?.isConnected) {
            opener.focus();
          } else if (moreMenuButtonRef.current?.isConnected) {
            moreMenuButtonRef.current.focus();
          } else {
            stageRef.current?.querySelector<HTMLButtonElement>('.chat-header-pill')?.focus();
          }
        }}
      />

      <ConfirmDialog
        open={confirmDelete && !isPrimary}
        title={t(`永久删除 Bot「${bot.role}」？`, `Permanently delete bot “${bot.role}”?`)}
        description={t('此 Bot 的所有对话记录和配置都将永久删除，无法恢复。', 'This permanently deletes all chat history and settings for this bot. This cannot be undone.')}
        danger
        busy={manageBusy}
        disabled={!online}
        error={manageError}
        cancelLabel={t('取消', 'Cancel')}
        confirmLabel={manageAction === 'delete' ? t('删除中…', 'Deleting…') : t('永久删除 Bot', 'Delete bot permanently')}
        onCancel={() => {
          if (!manageBusy) {
            setConfirmDelete(false);
            setManageError(null);
          }
        }}
        onConfirm={() => {
          if (!online || manageBusy) return;
          void handleDelete();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const opener = confirmTriggerRef.current;
          confirmTriggerRef.current = null;
          if (!inspectorWorkspaceVisibleRef.current) return;
          if (opener?.isConnected) {
            opener.focus();
          } else if (moreMenuButtonRef.current?.isConnected) {
            moreMenuButtonRef.current.focus();
          } else {
            stageRef.current?.querySelector<HTMLButtonElement>('.chat-header-pill')?.focus();
          }
        }}
      />

      <ConfirmDialog
        open={confirmClear && !isArchived}
        title={t(`清空「${bot.role}」的当前对话？`, `Clear the current conversation with “${bot.role}”?`)}
        description={t('当前对话的上下文和历史记录都将清空，无法恢复。', 'This clears the context and history of this conversation. This cannot be undone.')}
        danger
        busy={manageBusy}
        disabled={!online || slashBusy !== null}
        error={manageError}
        cancelLabel={t('取消', 'Cancel')}
        confirmLabel={manageAction === 'clear' ? t('清空中…', 'Clearing…') : t('清空当前对话', 'Clear conversation')}
        onCancel={() => {
          if (!manageBusy) {
            setConfirmClear(false);
            setManageError(null);
          }
        }}
        onConfirm={() => {
          if (!online || manageBusy || slashBusy !== null) return;
          void handleClearHistory();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const opener = confirmTriggerRef.current;
          confirmTriggerRef.current = null;
          if (!inspectorWorkspaceVisibleRef.current) return;
          if (opener?.isConnected) {
            opener.focus();
          } else if (moreMenuButtonRef.current?.isConnected) {
            moreMenuButtonRef.current.focus();
          } else {
            stageRef.current?.querySelector<HTMLButtonElement>('.chat-header-pill')?.focus();
          }
        }}
      />
    </div>
  );
}

interface ConfirmDeleteGroupState {
  scopeId: string;
  title: string;
  initialScope: ScopeInfo;
  latestScope: ScopeInfo | null;
  requestId: string;
  loadingLatest: boolean;
  loadError: string | null;
  deleting: boolean;
  deleteError: string | null;
  lockedUnknown: boolean;
}

type ActiveBotChatsModal =
  | { kind: 'createBot'; targetDeviceId: string }
  | { kind: 'createGroup' }
  | { kind: 'archiveBot'; bot: BotDirectoryEntry; archiving: boolean }
  | { kind: 'deleteBot'; bot: BotDirectoryEntry; deleting: boolean; error: string | null }
  | { kind: 'deleteGroup'; state: ConfirmDeleteGroupState };

function isModalBusy(modal: ActiveBotChatsModal | null): boolean {
  if (!modal) return false;
  if (modal.kind === 'archiveBot') return modal.archiving;
  if (modal.kind === 'deleteBot') return modal.deleting;
  if (modal.kind === 'deleteGroup') return modal.state.deleting;
  return false;
}

export function BotChats({
  api,
  currentDeviceId,
  pageActive = true,
  initialBotId,
  initialDeviceId,
  onArchiveBridge,
  boardActive = false,
  tasksActive = false,
  workspaceActive = pageActive,
  centerInterrupted = false,
  onOpenBoardChat,
  onSwitchView,
  onTaskWaitingCountChange,
  onOpenSendRecords,
  onOpenCenterAdmin,
  filesTransport = null,
  quoteFileRequest = null,
  onQuoteFileConsumed,
}: {
  api: DesktopPanelApi;
  currentDeviceId: string;
  pageActive?: boolean;
  /** Scopes「打开 Bot」导航：按稳定 botId + deviceId 选中 Bot（同名 Bot 靠 ID 区分）；
   *  initialDeviceId 缺省时只在当前目录中按 botId 匹配。 */
  initialBotId?: string;
  initialDeviceId?: string;
  onArchiveBridge?: (bridge: BotChatsArchiveBridge | null) => void;
  boardActive?: boolean;
  tasksActive?: boolean;
  workspaceActive?: boolean;
  centerInterrupted?: boolean;
  onOpenBoardChat?: () => void;
  onSwitchView?: (next: 'chat' | 'tasks' | 'board') => void;
  onTaskWaitingCountChange?: (count: number) => void;
  onOpenSendRecords?: (target?: SendRecordsTarget) => void;
  onOpenCenterAdmin?: (tab?: CenterAdminTab) => void;
  filesTransport?: CenterFilesTransport | null;
  quoteFileRequest?: QuoteFileRequest | null;
  onQuoteFileConsumed?: (seq: number) => void;
}) {
  const t = useText();
  const notice = useNotice();
  const identity = api.identity;
  const sess = sessionKey(identity);
  const online = api.transportConnected;
  const chatWorkspaceActive = pageActive && workspaceActive && !boardActive && !tasksActive;
  const profileKey = identity ? `${identity.profileId}|${identity.kind}` : '';
  const profileRef = useRef(profileKey);
  const profileReady = profileRef.current === profileKey;
  const initialCache = useMemo(() => readDirectoryCache(profileKey), [profileKey]);
  const lastChat = useMemo(() => readLastChat(profileKey), [profileKey]);
  const restoreRef = useRef({ profileKey: '', restored: false });
  const chatPins = useChatPins(profileKey || 'default');
  const { pinnedKeys, isPinned, togglePin, reorderPins, removePin, error: pinsError } = chatPins;

  const [directoryBots, setBots] = useState<DesktopBotDirectoryEntry[]>(() => initialCache?.bots ?? []);
  const [directoryDevices, setDevices] = useState<DevicesDirectoryItem[]>(() => initialCache?.devices ?? []);
  const [availability, setAvailability] = useState<DirectoryAvailability | null>(null);
  const sameDirectorySession = availability?.session === sess;
  const unknownDevices = sameDirectorySession && availability ? availability.unknown : null;
  const directoryReady = unknownDevices !== null;
  const statusUnknown = useCallback((id: string) => online && (!unknownDevices || unknownDevices.has(id)), [online, unknownDevices]);
  const bots = useMemo(() => availableEntries(directoryBots, unknownDevices), [directoryBots, unknownDevices]);
  const devices = useMemo(() => availableEntries(directoryDevices, unknownDevices), [directoryDevices, unknownDevices]);
  const readScopes = useRef(new Map<string, BotReadScope>());
  const clearedCutoffsRef = useRef(new Map<string, number>());
  const readScopeFor = useCallback((deviceId: string, botId: string) => {
    const key = JSON.stringify([profileKey, deviceId, botId]);
    let scope = readScopes.current.get(key);
    if (!scope) { scope = new BotReadScope(); readScopes.current.set(key, scope); }
    return scope;
  }, [profileKey]);
  const boardBots = profileReady ? bots : initialCache?.bots ?? [];
  const boardDevices = profileReady ? devices : initialCache?.devices ?? [];
  const boardTargets: BotBoardTarget[] = identity ? boardBots.filter(bot => !bot.archivedAt).map(bot => {
    const reachable = identity.kind !== 'local' || identity.targetDeviceId === bot.deviceId;
    const targetIdentity = reachable ? api.identityForTarget(bot.deviceId) : identity;
    return {
      key: botBoardKey(profileKey, bot.deviceId, bot.botId),
      hostKey: bot.deviceId,
      generation: sess,
      botId: bot.botId,
      name: bot.role,
      deviceName: boardDevices.find(device => device.deviceId === bot.deviceId)?.displayName || bot.deviceName || t('未命名设备', 'Unnamed device'),
      avatarKey: botAvatarKey(bot),
      isPrimary: bot.isPrimary,
      online: online && bot.online && reachable,
      read: botIds => api.call(targetIdentity, 'getBotBoard', { botIds }),
    };
  }) : [];
  const board = useBotBoard(boardTargets, pageActive && workspaceActive && boardActive);
  const [botsError, setBotsError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<boolean>(() => Boolean(initialCache));
  const [selected, setSelected] = useState<{
    deviceId: string;
    botId: string;
    focusComposer?: boolean;
    questionnaire?: { requestId: string; conversationId: string; session: string };
  } | null>(null);
  const [activeModal, setActiveModal] = useState<ActiveBotChatsModal | null>(null);
  const activeModalRef = useRef<ActiveBotChatsModal | null>(null);
  activeModalRef.current = activeModal;
  const groupAccount = JSON.stringify([profileKey, identity?.kind === 'local' ? identity.targetDeviceId : null]);
  const completedGroupAttempt = useMemo(() => ({ current: null as FrozenGroupCreateAttempt | null }), [groupAccount]);
  const [groupCreateAttempts, setGroupCreateAttempt] = useCreateAttempts<FrozenGroupCreateAttempt>();
  const [loading, setLoading] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const singleColumn = useCompactLayout(SINGLE_COLUMN_QUERY);
  const [wideCollapsed, setWideCollapsed] = useState(false);
  const [narrowCollapsed, setNarrowCollapsed] = useState(true);
  const setListCollapsed = singleColumn ? setNarrowCollapsed : setWideCollapsed;
  const [query, setQuery] = useState('');
  const [deviceFilter, setDeviceFilter] = useState<string>('all');
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [creatingTask, setCreatingTask] = useState(false);
  const [taskInitialEditMode, setTaskInitialEditMode] = useState(false);
  const [jumpedTaskQuote, setJumpedTaskQuote] = useState<{
    deviceId: string;
    botId: string;
    taskId: string;
    stepId: string | null;
  } | null>(null);
  const [waitingTaskOffsetByBot, setWaitingTaskOffsetByBot] = useState<Record<string, number>>({});
  const [returnTaskId, setReturnTaskId] = useState<string | null>(null);
  const [taskBoardNotice, setTaskBoardNotice] = useState('');
  const taskFetchAttemptedRef = useRef<Set<string>>(new Set());
  const [taskActionFailures, setTaskActionFailures] = useState<Record<string, PendingTaskChatAction>>({});
  const [retryingTaskActionKey, setRetryingTaskActionKey] = useState<string | null>(null);

  const taskScopeKey = profileKey || 'none';
  const taskScopeRef = useRef(taskScopeKey);
  taskScopeRef.current = taskScopeKey;

  const onlineDeviceId = useMemo(() => {
    if (!directoryReady) return '';
    const current = devices.find((d) => d.deviceId === currentDeviceId && d.online);
    if (current) return current.deviceId;
    const anyOnline = devices.find((d) => d.online);
    if (anyOnline) return anyOnline.deviceId;
    const botDevice = bots.find((b) => b.online)?.deviceId;
    if (botDevice) return botDevice;
    return identity?.kind === 'local' ? identity.targetDeviceId : (devices[0]?.deviceId ?? '');
  }, [devices, bots, currentDeviceId, identity, directoryReady]);

  const taskTransport = useMemo<TaskTransportFn | null>(() => {
    if (!identity) return null;
    const expectedScope = taskScopeKey;
    const ensureCurrentScope = () => {
      if (taskScopeRef.current !== expectedScope) {
        throw new Error('任务作用域已切换');
      }
    };
    return async (input) => {
      ensureCurrentScope();
      try {
        const res = await (api.broker as (id: DesktopIdentity, op: string, params: unknown) => Promise<unknown>)(
          identity,
          'global_tasks',
          input,
        );
        ensureCurrentScope();
        return res;
      } catch (err) {
        ensureCurrentScope();
        const e = err as { code?: unknown; message?: unknown } | null;
        const msg = typeof e?.message === 'string' ? e.message : String(err ?? '');
        const isUnsupported =
          e?.code === 'INVALID_ARGUMENT' ||
          /unsupported desktop broker operation/i.test(msg);
        const fallbackDeviceId =
          identity.kind === 'local'
            ? identity.targetDeviceId
            : onlineDeviceId;
        if (!isUnsupported || !fallbackDeviceId) throw err;
        const targetId = api.identityForTarget(fallbackDeviceId);
        const res = await (api.call as (id: DesktopIdentity, method: string, params: unknown) => Promise<unknown>)(
          targetId,
          'manageTasks',
          input,
        );
        ensureCurrentScope();
        return res;
      }
    };
  }, [api, identity, onlineDeviceId, taskScopeKey]);

  // Center push for the task list (desktop broker only). Without explicit
  // support on the current connection the hook keeps its legacy poll.
  const taskChangeFeed = useMemo<TaskChangeFeed | null>(() => {
    if (!identity || identity.kind === 'local' || !api.taskChangeFeedAvailable) return null;
    const expectedScope = taskScopeKey;
    return createDesktopTaskChangeFeed(async (params) => {
      if (taskScopeRef.current !== expectedScope) throw new Error('任务作用域已切换');
      try {
        const res = await api.broker(identity, 'global_task_changes', params);
        if (taskScopeRef.current !== expectedScope) throw new Error('任务作用域已切换');
        return res;
      } catch (err) {
        if (taskScopeRef.current !== expectedScope) throw new Error('任务作用域已切换');
        const e = err as { code?: unknown; message?: unknown } | null;
        const msg = typeof e?.message === 'string' ? e.message : String(err ?? '');
        if (
          e?.code === 'INVALID_ARGUMENT' ||
          /unsupported desktop broker operation|unknown desktop client operation/i.test(msg)
        ) {
          return { supported: false };
        }
        throw err;
      }
    });
  }, [api, identity, taskScopeKey]);

  // Center push for the bot directory (desktop broker only). Without explicit
  // `changeFeed: 'push'` confirmation from the current broker + Center, the
  // scheduler keeps the legacy 2s poll.
  const botDirectoryChangeFeed = useMemo<BotDirectoryChangeFeed | null>(() => {
    if (!identity || identity.kind === 'local' || !api.botDirectoryChangeFeedAvailable) return null;
    return createDesktopBotDirectoryChangeFeed();
  }, [api, identity]);

  const globalTasks = useGlobalTasks({
    transport: taskTransport,
    enabled: online && pageActive,
    scopeKey: taskScopeKey,
    draftStorageKey: `e-launcher:task-create-draft:v1:${profileKey || 'default'}`,
    // Done history is for the task board only; the chat background never pulls it.
    includeHistory: tasksActive,
    changeFeed: taskChangeFeed,
  });

  const executeTaskChatAction = useCallback(
    async (action: PendingTaskChatActionInput, options?: { rethrow?: boolean }): Promise<boolean> => {
      const failureKey = `${action.scopeKey}|${action.botKey}`;
      try {
        if (action.kind === 'answer_prompt') {
          await globalTasks.answerPrompt(action.taskId, action.answer, action.expectedRevision);
        } else if (action.kind === 'confirm_plan') {
          await globalTasks.confirmPlan(action.taskId, action.expectedRevision);
        } else {
          await globalTasks.updateTask(action.payload);
        }
        if (taskScopeRef.current !== action.scopeKey) return false;
        setTaskActionFailures((prev) => {
          if (!prev[failureKey]) return prev;
          const next = { ...prev };
          delete next[failureKey];
          return next;
        });
        return true;
      } catch (err) {
        if (taskScopeRef.current === action.scopeKey) {
          setTaskActionFailures((prev) => ({
            ...prev,
            [failureKey]: { ...action, error: errText(err) },
          }));
        }
        if (options?.rethrow) throw err;
        return false;
      }
    },
    [globalTasks],
  );

  const retryTaskChatAction = useCallback(
    async (failure: PendingTaskChatAction) => {
      const failureKey = `${failure.scopeKey}|${failure.botKey}`;
      setRetryingTaskActionKey(failureKey);
      try {
        await executeTaskChatAction(failure);
      } finally {
        setRetryingTaskActionKey((cur) => (cur === failureKey ? null : cur));
      }
    },
    [executeTaskChatAction],
  );

  const dismissTaskChatAction = useCallback((failure: PendingTaskChatAction) => {
    const failureKey = `${failure.scopeKey}|${failure.botKey}`;
    setTaskActionFailures((prev) => {
      if (!prev[failureKey]) return prev;
      const next = { ...prev };
      delete next[failureKey];
      return next;
    });
  }, []);

  const onTaskWaitingCountRef = useRef(onTaskWaitingCountChange);
  onTaskWaitingCountRef.current = onTaskWaitingCountChange;
  useEffect(() => {
    onTaskWaitingCountRef.current?.(globalTasks.waitingCount);
  }, [globalTasks.waitingCount]);

  const wasTasksActiveRef = useRef(tasksActive);
  useEffect(() => {
    if (wasTasksActiveRef.current && !tasksActive) {
      if (globalTasks.createDraft.trim()) {
        globalTasks.markDraftLeftUnpublished();
      }
      setCreatingTask(false);
      setTaskInitialEditMode(false);
    }
    wasTasksActiveRef.current = tasksActive;
  }, [tasksActive, globalTasks.createDraft, globalTasks.markDraftLeftUnpublished]);

  const taskBotOptions = useMemo<TaskBotOption[]>(() => {
    return bots
      .filter((b) => !b.archivedAt)
      .map((b) => ({
        deviceId: b.deviceId,
        botId: b.botId,
        name: b.role,
        description: b.description,
        online: Boolean(online && b.online),
        avatar: botAvatarKey(b),
        isPrimary: Boolean(b.isPrimary),
      }));
  }, [bots, online]);
  /** 主舞台内子视图：null = 选中 Bot 的主聊天；dm = 某 Bot 的私聊列表（readOnly）；scope = 群聊详情。
   *  只保存稳定 deviceId/成员/scopeId，不保存 api：profileKey 不含 generation，
   *  冻结的 targetApi 会在同 profile 重连后 identity 永久 null、targetOnline 不随目录更新。 */
  const [stage, setStage] = useState<
    | null
    | { kind: 'dm'; member: MessageMember; name: string; deviceId: string }
    | { kind: 'scope'; scopeId: string; deviceId: string; initialScope?: ScopeInfo | null }
  >(null);
  /** 群聊详情受控设置开关：菜单“查看群详情”以 true 打开，普通点行以 false 打开，切换/退出重置。 */
  const [roomSettingsOpen, setRoomSettingsOpen] = useState(false);
  /** 私聊子视图受控选择：内容 → 列表逐级返回。 */
  const [dmScopeId, setDmScopeId] = useState<string | null>(null);
  const [inspectorRequest, setInspectorRequest] = useState<{
    deviceId: string;
    botId: string;
    tab: InspectorTab;
    seq: number;
  } | null>(null);
  const inspectorSeqRef = useRef(0);
  type HubMenuTarget =
    | { kind: 'bot'; bot: BotDirectoryEntry }
    | { kind: 'group'; group: (typeof groupRows)[number] };
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    target: HubMenuTarget;
  } | null>(null);
  const [botActionError, setBotActionError] = useState<string | null>(null);
  const [botDeletionNotice, setBotDeletionNotice] = useState('');
  useEffect(() => {
    if (!botDeletionNotice) return;
    const timer = window.setTimeout(() => setBotDeletionNotice(''), 3000);
    return () => window.clearTimeout(timer);
  }, [botDeletionNotice]);
  const archiveFlight = useRef(false);
  const deleteBotFlight = useRef(false);
  const deleteGroupFlight = useRef(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const collapseSidebarBtnRef = useRef<HTMLButtonElement | null>(null);
  const chatExpandSidebarBtnRef = useRef<HTMLButtonElement | null>(null);
  const scopeExpandSidebarBtnRef = useRef<HTMLButtonElement | null>(null);
  const emptyExpandSidebarBtnRef = useRef<HTMLButtonElement | null>(null);
  const sidebarFocusRafRef = useRef<number | null>(null);
  const stageRef = useRef(stage);
  stageRef.current = stage;

  useEffect(() => {
    return () => {
      if (sidebarFocusRafRef.current !== null) {
        window.cancelAnimationFrame(sidebarFocusRafRef.current);
        sidebarFocusRafRef.current = null;
      }
    };
  }, []);

  const scheduleSidebarFocus = useCallback((fn: () => void) => {
    if (sidebarFocusRafRef.current !== null) {
      window.cancelAnimationFrame(sidebarFocusRafRef.current);
    }
    sidebarFocusRafRef.current = window.requestAnimationFrame(() => {
      sidebarFocusRafRef.current = null;
      fn();
    });
  }, []);

  const handleCollapseSidebarClick = useCallback(() => {
    setListCollapsed(true);
    scheduleSidebarFocus(() => {
      const target = stageRef.current
        ? scopeExpandSidebarBtnRef.current ?? emptyExpandSidebarBtnRef.current
        : chatExpandSidebarBtnRef.current ?? emptyExpandSidebarBtnRef.current;
      target?.focus();
    });
  }, [scheduleSidebarFocus, setListCollapsed]);

  const handleExpandSidebarClick = useCallback(() => {
    setListCollapsed(false);
    scheduleSidebarFocus(() => {
      (collapseSidebarBtnRef.current ?? searchInputRef.current)?.focus();
    });
  }, [scheduleSidebarFocus, setListCollapsed]);

  const openModal = useCallback((next: ActiveBotChatsModal): boolean => {
    if (
      archiveFlight.current ||
      deleteBotFlight.current ||
      deleteGroupFlight.current ||
      isModalBusy(activeModalRef.current)
    ) {
      return false;
    }
    setMenu(null);
    activeModalRef.current = next;
    setActiveModal(next);
    return true;
  }, []);

  const closeModal = useCallback((force = false) => {
    if (
      !force &&
      (archiveFlight.current ||
        deleteBotFlight.current ||
        deleteGroupFlight.current ||
        isModalBusy(activeModalRef.current))
    ) {
      return;
    }
    activeModalRef.current = null;
    setActiveModal(null);
  }, []);

  const updateDeleteGroupModal = useCallback(
    (scopeId: string, updater: (state: ConfirmDeleteGroupState) => ConfirmDeleteGroupState | null) => {
      setActiveModal((cur) => {
        if (cur?.kind !== 'deleteGroup' || cur.state.scopeId !== scopeId) return cur;
        const next = updater(cur.state);
        return next ? { kind: 'deleteGroup', state: next } : null;
      });
    },
    [],
  );

  const openContextMenu = useCallback(
    (position: { x: number; y: number }, target: HubMenuTarget) => {
      if (activeModalRef.current !== null) return;
      setMenu({ ...position, target });
    },
    [],
  );

  // 离开 'chat' 视图（切到任务、看板、设置、发送记录或中心管理）时清理瞬态弹窗与上下文菜单，避免回切后旧弹窗复活。
  useEffect(() => {
    if (!chatWorkspaceActive) {
      activeModalRef.current = null;
      setActiveModal(null);
      setMenu(null);
    }
  }, [chatWorkspaceActive]);
  const inFlightSeq = useRef(0);
  const directorySchedulerRef = useRef<BotDirectorySyncScheduler | null>(null);
  const seq = useRef(0);
  const sessionRef = useRef(sess);
  sessionRef.current = sess;
  const lastLiveRefreshRef = useRef(0);
  const onQuestionnaireFocused = useCallback((id: string) => {
    setSelected(current => current?.questionnaire?.requestId === id && current.questionnaire.session === sess
      ? { ...current, questionnaire: undefined }
      : current);
  }, [sess]);

  useEffect(() => {
    setSelected(current => current?.questionnaire && (stage || current.questionnaire.session !== sess)
      ? { ...current, questionnaire: undefined }
      : current);
  }, [stage, sess]);

  const loadBots = useCallback(async (): Promise<BotDirectorySyncOutcome> => {
    if (!identity || !api.transportConnected || !pageActive || !visible) return 'ignored';
    const localSess = sess;
    const localProfileKey = profileKey;
    const n = ++seq.current;
    inFlightSeq.current = n;
    setLoading(true);
    try {
      const directory = await api.broker(identity, 'bot_directory', {});
      if (seq.current !== n || sessionRef.current !== localSess) return 'ignored';
      await syncBotAvatarConfigs(api, directory.bots, currentDeviceId);
      if (seq.current !== n || sessionRef.current !== localSess) return 'ignored';
      const blockedDevices = new Set(directory.errors.filter(e =>
        isTargetOfflineError(e) || e.code === 'DISCONNECTED' || e.code === 'NOT_CONNECTED' || !mayContinueDirectoryReads(e.code),
      ).map(e => e.deviceId));
      for (const device of directory.devices) if (!device.online) blockedDevices.add(device.deviceId);
      const nextDevices = availableEntries(directory.devices, blockedDevices);
      setBots((old) => {
        const merged = availableEntries(mergeBotDirectoryEntries<DesktopBotDirectoryEntry>(old, directory), blockedDevices);
        writeDirectoryCache(localProfileKey, merged, nextDevices);
        return merged;
      });
      setDevices(nextDevices);
      setLoaded(true);
      const actionableErrors = directory.errors.filter(
        (e) => e.code !== 'OFFLINE' && e.code !== 'CONTROL_UNAVAILABLE' && e.code !== 'DISCONNECTED',
      );
      const reachable = new Set(nextDevices.filter(d => d.online).map(d => d.deviceId));
      setAvailability({ session: localSess, unknown: new Set(actionableErrors.map(e => e.deviceId).filter(id => reachable.has(id))) });
      setBotsError(
        actionableErrors.length
          ? actionableErrors
              .map((e) => {
                const devName = directory.devices.find((d) => d.deviceId === e.deviceId)?.displayName || e.deviceId;
                return `${devName}: ${errText(e)}`;
              })
              .join(t('；', '; '))
          : null,
      );
      return botDirectoryChangeFeed && directory.changeFeed === 'push' ? 'push' : 'poll';
    } catch (e) {
      if (seq.current === n && sessionRef.current === localSess) {
        setBotsError(t('目录读取失败：', 'Could not load the bot directory: ') + errText(e));
        const retainReads = mayContinueDirectoryReads(toError(e).code);
        setAvailability(prev => retainReads && prev?.session === localSess ? { session: localSess, unknown: null } : null);
        return 'error';
      }
      return 'ignored';
    } finally {
      if (inFlightSeq.current === n) inFlightSeq.current = 0;
      if (seq.current === n && sessionRef.current === localSess) setLoading(false);
    }
  }, [api, identity, botDirectoryChangeFeed, sess, profileKey, online, pageActive, visible, currentDeviceId]);

  const triggerLoadBots = useCallback(() => {
    if (directorySchedulerRef.current) {
      directorySchedulerRef.current.trigger();
    } else if (inFlightSeq.current === 0) {
      void loadBots();
    }
  }, [loadBots]);

  const handleLiveActivity = useCallback(() => {
    const now = Date.now();
    if (now - lastLiveRefreshRef.current < 400) {
      if (inFlightSeq.current !== 0) directorySchedulerRef.current?.trigger();
      return;
    }
    lastLiveRefreshRef.current = now;
    triggerLoadBots();
  }, [triggerLoadBots]);

  useEffect(() => {
    if (loaded && profileKey && profileRef.current === profileKey) {
      writeDirectoryCache(profileKey, directoryBots, directoryDevices);
    }
  }, [loaded, profileKey, directoryBots, directoryDevices]);

  useEffect(() => {
    const onVisibility = () => {
      const nextVisible = !document.hidden;
      setVisible(nextVisible);
      if (nextVisible) triggerLoadBots();
    };
    const onFocus = () => {
      const nextVisible = !document.hidden;
      setVisible(nextVisible);
      if (nextVisible) triggerLoadBots();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
    };
  }, [triggerLoadBots]);

  useEffect(() => {
    if (profileRef.current !== profileKey) {
      profileRef.current = profileKey;
      restoreRef.current = { profileKey, restored: false };
      const cached = readDirectoryCache(profileKey);
      setBots(cached?.bots ?? []);
      setDevices(cached?.devices ?? []);
      setSelected(null);
      setLoaded(Boolean(cached));
      setAvailability(null);
      setBotsError(null);
      // 仅真实换 profile/kind 才放弃子视图/菜单/受控 DM 选择；同 profile 重连
      // （新 generation）由 stageApi 随 sess 重建接续，普通刷新与可见性变化保留。
      setStage(null);
      setRoomSettingsOpen(false);
      setMenu(null);
      setDmScopeId(null);
      setBotActionError(null);
      activeModalRef.current = null;
      setActiveModal(null);
      setInspectorRequest(null);
      setDeviceFilter('all');
      setQuery('');
      setActiveTaskId(null);
      setCreatingTask(false);
      setTaskInitialEditMode(false);
      setJumpedTaskQuote(null);
      setWaitingTaskOffsetByBot({});
      setReturnTaskId(null);
      setTaskBoardNotice('');
      taskFetchAttemptedRef.current.clear();
      setTaskActionFailures({});
      setRetryingTaskActionKey(null);
    }
    seq.current += 1;
    setLoading(false);
    if (!online || !pageActive || !visible) {
      directorySchedulerRef.current = null;
      return () => {
        seq.current += 1;
      };
    }
    const scheduler = createBotDirectorySyncScheduler({
      load: loadBots,
      feed: botDirectoryChangeFeed,
    });
    directorySchedulerRef.current = scheduler;
    scheduler.start();
    return () => {
      seq.current += 1;
      if (directorySchedulerRef.current === scheduler) {
        directorySchedulerRef.current = null;
      }
      scheduler.dispose();
    };
  }, [loadBots, botDirectoryChangeFeed, profileKey, online, pageActive, visible]);

  // Ctrl/Cmd+K 聚焦搜索 · Ctrl/Cmd+B 折叠列表 · Ctrl/Cmd+F 会话内搜索 · Ctrl/Cmd+. 工作台
  // 严格限定在对话工作台生效：任务/看板/模态弹窗/全屏浏览器或桌面/图片灯箱/输入焦点中不消费。
  const shortcutStateRef = useRef({ canChatShortcut: false, modalOpen: false });
  useEffect(() => {
    if (!chatWorkspaceActive) return;
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.altKey || e.shiftKey || !(e.ctrlKey || e.metaKey)) return;
      if (shortcutStateRef.current.modalOpen || activeModalRef.current !== null || hasBlockingWorkbenchOverlay()) return;
      if (isEditableKeyboardTarget(e.target)) return;
      const k = e.key.toLowerCase();
      if (k === 'k') {
        e.preventDefault();
        setListCollapsed(false);
        window.setTimeout(() => searchInputRef.current?.focus(), 0);
      } else if (k === 'b') {
        e.preventDefault();
        setListCollapsed((v) => !v);
      } else if (e.key === '.' && shortcutStateRef.current.canChatShortcut) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('botchats:toggle-inspector'));
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [chatWorkspaceActive, setListCollapsed]);

  const missingPrimaryDevices = useMemo(
    () =>
      directoryDevices.filter(
        (d) =>
          d.deviceId === currentDeviceId && d.online &&
          !bots.some((b) => b.deviceId === d.deviceId && b.isPrimary && !b.archivedAt),
      ),
    [directoryDevices, bots, currentDeviceId],
  );

  const filteredBots = useMemo(() => {
    const q = query.trim().toLowerCase();
    return bots.filter((b) => {
      if (deviceFilter !== 'all' && b.deviceId !== deviceFilter) return false;
      if (!q) return true;
      const hay = `${b.role} ${b.description} ${b.botId} ${b.deviceId} ${b.lastPreview ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [bots, query, deviceFilter]);

  const { primaryBots, regularBots } = useMemo(() => {
    const sortByRecent = (a: BotDirectoryEntry, b: BotDirectoryEntry) =>
      botSortTimestamp(b) - botSortTimestamp(a);
    const primary = filteredBots
      .filter((b) => !b.archivedAt && b.isPrimary && b.deviceId === currentDeviceId)
      .slice()
      .sort(sortByRecent);
    const regular = filteredBots
      .filter((b) => !b.archivedAt && !(b.isPrimary && b.deviceId === currentDeviceId))
      .slice()
      .sort(sortByRecent);
    return { primaryBots: primary, regularBots: regular };
  }, [filteredBots, currentDeviceId]);

  const allArchivedBots = useMemo(() => {
    const sortByRecent = (a: BotDirectoryEntry, b: BotDirectoryEntry) =>
      botSortTimestamp(b) - botSortTimestamp(a);
    return bots
      .filter((b) => Boolean(b.archivedAt))
      .slice()
      .sort(sortByRecent);
  }, [bots]);

  // 群聊行只读来源：只枚举真实有 Bot 的 Host 设备（目录可能含无 Bot 的 center 节点，
  // 对其调用 listScopeStates 会报错）；冻结 targetApi + identityForTarget，离线目标自然不可写。
  const scopeSources = useMemo(() => {
    if (!identity || !profileReady) return [];
    // 只读来源不因目录短暂失败撤销现有订阅；缓存及其它代次不能开启观察。
    const onlineByDevice = new Map(directoryDevices.map((d) => [d.deviceId, sameDirectorySession && d.online]));
    const nameByDevice = new Map(devices.map((d) => [d.deviceId, d.displayName || t('未命名设备', 'Unnamed device')]));
    const hostDeviceIds = [...new Set(bots.map((b) => b.deviceId))]
      .filter(deviceId => identity.kind !== 'local' || deviceId === identity.targetDeviceId);
    return hostDeviceIds.map((deviceId) => ({
      key: deviceId,
      label: nameByDevice.get(deviceId) ?? deviceId,
      api: targetApi(api, deviceId, onlineByDevice.get(deviceId) ?? false),
      identity: api.identityForTarget(deviceId),
      bots,
    }));
  }, [api, identity, sess, profileReady, devices, bots, directoryDevices, sameDirectorySession]);
  const {
    items: groupItems,
    loading: groupsLoading,
    loaded: groupsLoaded,
    error: groupsError,
    refresh: refreshGroups,
    markDeleted: markGroupDeleted,
  } = useScopeConversations(scopeSources, pageActive && !boardActive, 'room');
  const hasOnlineGroupSource = scopeSources.some(source => source.api.transportConnected);

  useEffect(() => {
    if (!profileKey || !profileReady || !workspaceActive || boardActive || !loaded || initialBotId) return;
    if (restoreRef.current.profileKey !== profileKey) {
      restoreRef.current = { profileKey, restored: false };
    }
    const restore = restoreRef.current;
    if (restore.restored) return;
    if (selected || stage) {
      restore.restored = true;
      return;
    }
    if (lastChat?.kind === 'scope') {
      const group = groupItems.find(item => item.scope.scope.scopeId === lastChat.id &&
        item.identity.profileId === identity?.profileId && item.identity.kind === identity?.kind);
      if (group) {
        restore.restored = true;
        setStage({ kind: 'scope', scopeId: lastChat.id, deviceId: group.identity.targetDeviceId });
        return;
      }
      if (!online || (hasOnlineGroupSource && (!groupsLoaded || groupsLoading || groupsError))) return;
    }
    const savedBot = lastChat?.kind === 'bot' && (identity?.kind !== 'local' || identity.targetDeviceId === lastChat.deviceId)
      ? bots.find(bot => bot.botId === lastChat.id && bot.deviceId === lastChat.deviceId && !bot.archivedAt)
      : undefined;
    const onlinePrimary = (bot: BotDirectoryEntry) => online && bot.online && bot.isPrimary && !bot.archivedAt;
    const bot = savedBot ?? bots.find(bot => onlinePrimary(bot) && bot.deviceId === currentDeviceId) ?? bots.find(onlinePrimary);
    if (!bot) return;
    restore.restored = true;
    setSelected({ deviceId: bot.deviceId, botId: bot.botId, focusComposer: true });
  }, [profileKey, profileReady, identity, workspaceActive, boardActive, loaded, initialBotId, selected,
    stage, lastChat, groupItems, groupsLoaded, groupsLoading, groupsError, online, hasOnlineGroupSource, bots, currentDeviceId]);

  useEffect(() => {
    if (!profileKey || !profileReady) return;
    let selection: LastChat | undefined;
    if (stage?.kind === 'scope' && groupItems.some(item => item.scope.scope.scopeId === stage.scopeId &&
        item.identity.profileId === identity?.profileId && item.identity.kind === identity?.kind)) {
      selection = { kind: 'scope', deviceId: stage.deviceId, id: stage.scopeId };
    } else if (!stage && selected && bots.some(bot => bot.deviceId === selected.deviceId &&
        bot.botId === selected.botId && !bot.archivedAt)) {
      selection = { kind: 'bot', deviceId: selected.deviceId, id: selected.botId };
    }
    if (!selection) return;
    try {
      const key = `desktop-last-chat:v1:${profileKey}`;
      const value = JSON.stringify(selection);
      if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
    } catch {
      // 连接仍可使用当前选中的会话。
    }
  }, [profileKey, profileReady, identity, stage, selected, bots, groupItems]);

  const groupRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return groupItems.filter((g) => {
      // 设备筛选按 scope 成员涉及的真实 deviceId（同一 scopeId 跨设备副本都能命中）。
      if (
        deviceFilter !== 'all' &&
        !g.scope.scope.members.some((m) => m.deviceId === deviceFilter)
      ) {
        return false;
      }
      if (!q) return true;
      return `${g.title} ${g.lastPreview} ${g.scope.scope.scopeId}`
        .toLowerCase()
        .includes(q);
    });
  }, [groupItems, query, deviceFilter]);

  type HubMixedRow =
    | { kind: 'bot'; chatKey: string; bot: BotDirectoryEntry; ts: number; pinned: boolean }
    | { kind: 'group'; chatKey: string; group: (typeof groupRows)[number]; ts: number; pinned: boolean };

  // 置顶项按 pinnedKeys 固定顺序排在上方（不随消息时间变）；未置顶项按最近活动时间排序。
  // 本机主 Bot 固定排在置顶项之前；远端主 Bot 支持置顶与混排。
  const { pinnedRows, unpinnedRows, visiblePinnedKeys } = useMemo(() => {
    const pinnedByKey = new Map<string, HubMixedRow>();
    const unpinned: HubMixedRow[] = [];
    for (const bot of regularBots) {
      const chatKey = botPinKey(bot.deviceId, bot.botId);
      const canPin = !(bot.isPrimary && bot.deviceId === currentDeviceId) && !bot.archivedAt;
      const pinned = canPin && isPinned(chatKey);
      const row: HubMixedRow = {
        kind: 'bot',
        chatKey,
        bot,
        ts: botSortTimestamp(bot),
        pinned,
      };
      if (pinned) pinnedByKey.set(chatKey, row);
      else unpinned.push(row);
    }
    for (const group of groupRows) {
      const chatKey = roomPinKey(group.scope.scope.scopeId);
      const pinned = isPinned(chatKey);
      const ts = group.lastActivityAt ? Date.parse(group.lastActivityAt) || 0 : 0;
      const row: HubMixedRow = {
        kind: 'group',
        chatKey,
        group,
        ts,
        pinned,
      };
      if (pinned) pinnedByKey.set(chatKey, row);
      else unpinned.push(row);
    }
    const pinnedList: HubMixedRow[] = [];
    for (const key of pinnedKeys) {
      const matched = pinnedByKey.get(key);
      if (matched) pinnedList.push(matched);
    }
    unpinned.sort((a, b) => b.ts - a.ts);
    return {
      pinnedRows: pinnedList,
      unpinnedRows: unpinned,
      visiblePinnedKeys: pinnedList.map((r) => r.chatKey),
    };
  }, [regularBots, groupRows, pinnedKeys, isPinned, currentDeviceId]);

  // 搜索或设备筛选激活时，仅替换可见置顶项在 pinnedKeys 中的相对槽位，不丢失不可见置顶项。
  const handleReorderPinned = useCallback(
    (nextVisibleKeys: string[]) => {
      const visibleSet = new Set(nextVisibleKeys);
      let idx = 0;
      const merged = pinnedKeys.map((k) =>
        visibleSet.has(k) ? (nextVisibleKeys[idx++] ?? k) : k,
      );
      reorderPins(merged);
    },
    [pinnedKeys, reorderPins],
  );

  const selectedBot = profileReady && selected
    ? bots.find((b) => b.deviceId === selected.deviceId && b.botId === selected.botId) ?? null
    : null;
  const otherAttentionBots = useMemo<CrossBotAttentionItem[]>(() => {
    if (!profileReady || !selectedBot) return [];
    const items: CrossBotAttentionItem[] = [];
    const seenKeys = new Set<string>();
    const activeKey = `${selectedBot.deviceId}:${selectedBot.botId}`;
    for (const bot of bots) {
      if (bot.archivedAt) continue;
      const key = `${bot.deviceId}:${bot.botId}`;
      if (key === activeKey || seenKeys.has(key)) continue;

      const bKey = botBoardKey(profileKey, bot.deviceId, bot.botId);
      const record = board.records.get(bKey);
      const boardItem = record?.item;
      const controlling =
        boardItem?.activity.phase === 'stopping' || boardItem?.activity.phase === 'interrupting';
      if (record?.generation === sess && !record.error && boardItem?.attention && !controlling) {
        seenKeys.add(key);
        items.push({
          deviceId: bot.deviceId,
          botId: bot.botId,
          role: bot.role,
          questionnaire:
            boardItem.activity.source === 'primary' || boardItem.activity.source === 'background'
              ? { conversationId: boardItem.conversationId, requestId: boardItem.attention.requestId }
              : undefined,
        });
        continue;
      }

      const hasWaitingPrompt = globalTasks.tasks.some(
        (task) => Boolean(task.pendingPrompt) && isTaskWaitingForBot(task, bot.deviceId, bot.botId),
      );
      if (hasWaitingPrompt) {
        seenKeys.add(key);
        items.push({
          deviceId: bot.deviceId,
          botId: bot.botId,
          role: bot.role,
        });
      }
    }
    return items;
  }, [profileReady, selectedBot, bots, profileKey, board.records, sess, globalTasks.tasks]);
  const handleJumpToAttentionBot = useCallback(
    (target: CrossBotAttentionItem) => {
      const matched = bots.find((b) => b.deviceId === target.deviceId && b.botId === target.botId);
      setReturnTaskId(null);
      setJumpedTaskQuote(null);
      setSelected({
        deviceId: target.deviceId,
        botId: target.botId,
        questionnaire:
          target.questionnaire &&
          matched &&
          target.questionnaire.conversationId === matched.primaryConversationId
            ? { ...target.questionnaire, session: sess }
            : undefined,
      });
      setDeviceFilter('all');
      setStage(null);
      setRoomSettingsOpen(false);
    },
    [bots, sess],
  );
  // 目录超时不是正在观看的会话断流。切走、换代、明确离线或撤权后不再复用旧读取。
  const activeReadKey = !chatWorkspaceActive ? null : stage
    ? JSON.stringify([sess, stage.kind, stage.deviceId, stage.kind === 'scope' ? stage.scopeId : stage.member.botId, dmScopeId])
    : selectedBot ? JSON.stringify([sess, 'bot', selectedBot.deviceId, selectedBot.botId, selectedBot.primaryConversationId]) : null;
  const previousRead = useRef<string | null>(null);
  const readDevice = stage?.deviceId ?? selectedBot?.deviceId;
  const retainRead = Boolean(activeReadKey && previousRead.current === activeReadKey && sameDirectorySession &&
    readDevice && statusUnknown(readDevice));
  const selectedReadOnline = Boolean(selectedBot?.online || (!stage && retainRead));
  const stageOnline = Boolean(stage && (deviceOnlineOf(stage.deviceId) || retainRead));
  useLayoutEffect(() => {
    previousRead.current = online && (stage ? stageOnline : selectedReadOnline) ? activeReadKey : null;
  }, [online, stage, stageOnline, selectedReadOnline, activeReadKey]);
  const scopedApi = useMemo(
    () =>
      identity && selectedBot && (identity.kind !== 'local' || identity.targetDeviceId === selectedBot.deviceId)
        ? targetApi(api, selectedBot.deviceId, selectedReadOnline)
        : null,
    [api, sess, selectedBot?.deviceId, selectedReadOnline],
  );
  const unreadRows = useMemo(() => [
    ...bots.filter(bot => !bot.archivedAt).map(bot => ({
      key: botPinKey(bot.deviceId, bot.botId),
      lastMessageAt: bot.lastPreview?.trim() ? bot.lastActivityAt : null,
      primaryConversationId: bot.primaryConversationId,
      lastReply: bot.lastReply,
    })),
    ...groupItems.map(group => ({
      key: roomPinKey(group.scope.scope.scopeId),
      lastMessageAt: group.lastActivityAt,
      messageId: group.lastMessageId,
    })),
  ], [bots, groupItems]);
  // 单栏列表只改变可见性与已读判定；pageActive 还控制编辑器身份，不能随列表开关重置。
  const canCollapseList = !singleColumn || Boolean(stage || (scopedApi && selectedBot));
  const listCollapsed = singleColumn ? canCollapseList && narrowCollapsed : wideCollapsed;
  const stageVisible = !singleColumn || listCollapsed;
  useLayoutEffect(() => {
    setNarrowCollapsed(true);
  }, [selected, stage, quoteFileRequest]);
  const viewingBotKey = chatWorkspaceActive && stageVisible && !stage && scopedApi && selectedBot && !selectedBot.archivedAt
    ? botPinKey(selectedBot.deviceId, selectedBot.botId)
    : null;
  const { unread, unreadAfter, points, confirmed, markViewed, markRoomHistoryViewed: onRoomHistoryViewed, onDmRows } = useConversationUnread(
    profileReady && profileKey ? profileKey : null, unreadRows, online ? api : undefined, chatPins,
  );
  useEffect(() => {
    for (const bot of bots) {
      if (!bot.lastReply || !confirmed.has(botPinKey(bot.deviceId, bot.botId))) continue;
      const key = botBoardKey(profileKey, bot.deviceId, bot.botId);
      const result = board.records.get(key)?.item;
      if (result?.conversationId === bot.primaryConversationId && result.lastResult?.id === String(bot.lastReply.entryId)) {
        board.markViewed(key, result.lastResult.id);
      }
    }
  }, [confirmed, bots, profileKey, board.records, board.markViewed]);
  /** 子视图 api 按当前 api + sess（含 generation）+ 在线布尔重建：同 profile 重连后
   *  identity 代际更新、设备上下线同步反映；不依赖 devices 数组引用（每轮目录刷新
   *  都换引用，依赖它会反复给 Scopes 传新 api 对象导致历史清空/重置）。 */
  const stageApi = useMemo(
    () => (identity && profileReady && stage && (identity.kind !== 'local' || identity.targetDeviceId === stage.deviceId)
      ? targetApi(api, stage.deviceId, stageOnline) : null),
    [api, identity, profileReady, sess, stage?.deviceId, stageOnline],
  );

  useEffect(() => {
    if (!quoteFileRequest || !chatWorkspaceActive || !profileReady) return;
    if (stage?.kind === 'scope' && stageApi) return;
    if (!stage && scopedApi && selectedBot && !selectedBot.archivedAt) return;
    if (stage?.kind === 'dm') {
      setStage(null);
      return;
    }
    const fallbackBot =
      bots.find((b) => !b.archivedAt && b.deviceId === currentDeviceId && b.isPrimary) ??
      bots.find((b) => !b.archivedAt && b.online) ??
      bots.find((b) => !b.archivedAt) ??
      null;
    if (fallbackBot && (!selectedBot || selectedBot.archivedAt)) {
      setSelected({ deviceId: fallbackBot.deviceId, botId: fallbackBot.botId, focusComposer: true });
      setStage(null);
      return;
    }
    if (!loading) {
      notice.notify({
        id: 'quote-file-no-chat',
        tone: 'info',
        title: t(
          `请先打开一个可发送的对话或群聊，再引用 @${quoteFileRequest.file.name}`,
          `Open an active chat or group first to @mention ${quoteFileRequest.file.name}`,
        ),
      });
      onQuoteFileConsumed?.(quoteFileRequest.seq);
    }
  }, [
    quoteFileRequest,
    chatWorkspaceActive,
    profileReady,
    stage,
    stageApi,
    scopedApi,
    selectedBot,
    bots,
    currentDeviceId,
    loading,
    notice,
    t,
    onQuoteFileConsumed,
  ]);
  // Scopes 目录：bots 已含远端与归档记录，透传 deviceName/hostLabel/platform/description，
  // 跨设备群成员与 DM 成员/作者名均显示自然设备名，不回退 UUID。
  const scopeDeviceMetaSig = devices
    .map((d) => `${d.deviceId}\u0001${d.displayName ?? ''}\u0001${d.platform ?? ''}`)
    .join('\u0002');
  const scopeKnownBots = useMemo(() => {
    const devById = new Map(devices.map((d) => [d.deviceId, d]));
    return bots.map((b) => {
      const dev = devById.get(b.deviceId);
      const deviceName = dev?.displayName || b.deviceName;
      const platform = dev?.platform ?? b.platform;
      return {
        deviceId: b.deviceId,
        botId: b.botId,
        role: b.role,
        isPrimary: Boolean(b.isPrimary),
        deviceName,
        hostLabel: deviceName,
        platform,
        description: b.description,
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bots, scopeDeviceMetaSig]);
  // 群成员编辑候选只收未归档 Bot；knownBots 仍含归档用于名字解析。
  const scopeMemberCandidates = useMemo(() => {
    const devById = new Map(devices.map((d) => [d.deviceId, d]));
    return bots
      .filter((b) => !b.archivedAt)
      .map((b) => {
        const dev = devById.get(b.deviceId);
        const deviceName = dev?.displayName || b.deviceName;
        const platform = dev?.platform ?? b.platform;
        return {
          deviceId: b.deviceId,
          botId: b.botId,
          role: b.role,
          isPrimary: Boolean(b.isPrimary),
          deviceName,
          hostLabel: deviceName,
          platform,
          description: b.description,
        };
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bots, scopeDeviceMetaSig]);
  /**
   * 群聊写端路由：复用当前全局 api（同一份 pending 账本），targetApi 冻结到目标设备。
   * 成员变更只打 scope.authorityDeviceId（null 不伪造目标）；发送打当前成员所在 Host ——
   * 本机成员优先，其次在线 authority 成员、其他在线成员，全离线保留稳定成员目标供排队。
   * 本机群聊走现有 local/relay 完整 api 回环本机；local profile 的 identityForTarget
   * 不能跨设备（api.ts 会抛），relay 目标缺失的设备目录项返回 null 显示待连接。
   */
  // 设备目录每轮轮询换引用：写端映射与发送路由都按「设备+在线布尔」内容签名
  // 重建，同内容刷新不给 Scopes 换 resolver/api 引用（避免 detail 重置）。
  const roomDevicesSig = devices
    .map((d) => d.deviceId + '\u0001' + Boolean(d.online))
    .join('\u0002');
  const roomWriteTargetApiMap = useMemo(() => {
    const onlineByDevice = new Map(devices.map((d) => [d.deviceId, d.online]));
    const map = new Map<string, DesktopPanelApi>();
    for (const d of devices) {
      try {
        map.set(d.deviceId, targetApi(api, d.deviceId, onlineByDevice.get(d.deviceId) ?? false));
      } catch {
        // identityForTarget 跨设备被拒（local profile 指向其他设备）：该设备无写端。
      }
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, sess, roomDevicesSig]);
  const roomSendDeviceIdOf = useCallback(
    (scope: ScopeInfo): string => {
      const memberDevices = scope.scope.members.map((m) => m.deviceId);
      if (memberDevices.includes(currentDeviceId) && deviceOnlineOf(currentDeviceId)) return currentDeviceId;
      const authority = scope.authorityDeviceId;
      if (authority && memberDevices.includes(authority) && deviceOnlineOf(authority)) return authority;
      const onlineMember = memberDevices.find((id) => deviceOnlineOf(id));
      if (onlineMember) return onlineMember;
      if (authority && memberDevices.includes(authority)) return authority;
      return memberDevices[0] ?? '';
    },
    // 在线布尔已含在 roomDevicesSig；目录同内容刷新不换 resolver 引用。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentDeviceId, roomDevicesSig],
  );
  const resolveRoomApi = useCallback<RoomApiResolver>(
    (scope, purpose) => {
      const target = purpose === 'members' ? scope.authorityDeviceId : roomSendDeviceIdOf(scope);
      if (!target || statusUnknown(target)) return null;
      return roomWriteTargetApiMap.get(target) ?? null;
    },
    [roomSendDeviceIdOf, roomWriteTargetApiMap, statusUnknown],
  );
  /**
   * DM 成员只读端解析器：优先命中按「设备+在线布尔」内容签名稳定的 roomWriteTargetApiMap，
   * 目录尚未含目标设备时回退 stageApi（仅 targetDeviceId 精确匹配）。
   * 同内容目录轮询不换引用，避免 DM 详情重置成员观察与历史。
   */
  const resolveMemberApi = useCallback<MemberApiResolver>(
    (deviceId) => {
      if (!deviceId) return null;
      const mapped = roomWriteTargetApiMap.get(deviceId);
      if (mapped) return mapped;
      return stageApi?.identity?.targetDeviceId === deviceId ? stageApi : null;
    },
    [roomWriteTargetApiMap, stageApi],
  );
  // Scopes 消息链接与主聊同一通道：desktop_open_center 原生命令（仅放行 HTTPS），失败可见化。
  const openScopeLink = useCallback(
    (href: string) =>
      invoke('desktop_open_center', { url: href }).catch((e: unknown) => {
        setBotActionError(e instanceof Error ? e.message : String(e));
      }),
    [],
  );
  const selectedDeviceName = selectedBot
    ? devices.find((d) => d.deviceId === selectedBot.deviceId)?.displayName ||
      selectedBot.deviceName ||
      t('未命名设备', 'Unnamed device')
    : '';
  const selectedDevicePlatform = selectedBot
    ? devices.find((d) => d.deviceId === selectedBot.deviceId)?.platform ?? selectedBot.platform
    : undefined;

  const selectedBotJumpedTaskId =
    selectedBot &&
    jumpedTaskQuote &&
    jumpedTaskQuote.deviceId === selectedBot.deviceId &&
    jumpedTaskQuote.botId === selectedBot.botId
      ? jumpedTaskQuote.taskId
      : null;

  useEffect(() => {
    if (!online || !pageActive || !taskTransport) return;
    const candidateIds = [selectedBotJumpedTaskId, returnTaskId].filter((id): id is string => Boolean(id));
    for (const tid of candidateIds) {
      if (globalTasks.tasks.some((item) => item.id === tid)) continue;
      const attemptKey = `${taskScopeKey}|${tid}`;
      if (taskFetchAttemptedRef.current.has(attemptKey)) continue;
      taskFetchAttemptedRef.current.add(attemptKey);
      void globalTasks.getTask(tid).catch(() => {
        // 列表截断补充查询失败时保留静态回退，不阻塞聊天主流程。
      });
    }
  }, [online, pageActive, taskTransport, selectedBotJumpedTaskId, returnTaskId, globalTasks.tasks, globalTasks.getTask, taskScopeKey]);

  const onlineDevices = useMemo(() => devices.filter((d) => d.online), [devices]);

  // Scopes onOpenBot → initialBotId/initialDeviceId：目录到达后按稳定 ID 选中 Bot，
  // 并切到该 Bot 所在设备筛选；同 botId 跨设备时以 deviceId 为准（身份可核对）。
  const initialNavRef = useRef<string | null>(null);
  useEffect(() => {
    if (!initialBotId || !profileReady) {
      initialNavRef.current = null;
      return;
    }
    const key = `${profileKey}:${initialDeviceId ?? ''}:${initialBotId}`;
    if (initialNavRef.current === key) return;
    const target = bots.find(
      (b) =>
        b.botId === initialBotId &&
        (initialDeviceId === undefined || b.deviceId === initialDeviceId),
    );
    if (!target) return;
    initialNavRef.current = key;
    setDeviceFilter(target.deviceId);
    setSelected({ deviceId: target.deviceId, botId: target.botId });
    setRoomSettingsOpen(false);
    setStage(null);
  }, [initialBotId, initialDeviceId, profileReady, profileKey, bots]);

  // 弹窗和右键菜单持有打开时的快照，确认时必须重新检查当前目录。
  const canManageBot = useCallback((bot: BotDirectoryEntry) => online && bots.some(current =>
    current.deviceId === bot.deviceId && current.botId === bot.botId && current.primaryConversationId === bot.primaryConversationId &&
    current.online && !current.isPrimary && current.archivedAt === bot.archivedAt), [bots, online]);

  const archiveBotEntry = useCallback(
    async (targetBot: BotDirectoryEntry) => {
      if (!identity || !api.transportConnected || targetBot.isPrimary || targetBot.archivedAt) return;
      const localSess = sessionRef.current;
      setBotActionError(null);
      try {
        const botApi = targetApi(api, targetBot.deviceId, canManageBot(targetBot) && api.transportConnected);
        if (!botApi.identity || !botApi.transportConnected) {
          throw new Error(t('目标设备离线或未连接', 'The target device is offline or disconnected'));
        }
        const updated = await botApi.call(botApi.identity, 'archiveBot', { botId: targetBot.botId });
        if (sessionRef.current !== localSess) return;
        const archivedAt =
          updated &&
          typeof updated === 'object' &&
          'archivedAt' in updated &&
          typeof (updated as { archivedAt?: unknown }).archivedAt === 'string'
            ? (updated as { archivedAt: string }).archivedAt
            : new Date().toISOString();
        removePin(botPinKey(targetBot.deviceId, targetBot.botId));
        setBots((old) =>
          old.map((b) =>
            b.deviceId === targetBot.deviceId && b.botId === targetBot.botId
              ? {
                  ...b,
                  ...(updated && typeof updated === 'object' ? (updated as Partial<BotRecord>) : {}),
                  archivedAt,
                  isPrimary: false,
                }
              : b,
          ),
        );
        triggerLoadBots();
      } catch (e) {
        if (sessionRef.current === localSess) {
          setBotActionError(t(`归档「${targetBot.role}」失败：`, `Could not archive “${targetBot.role}”: `) + errText(e));
          reportUnlessTargetOffline(api, e);
        }
        throw e;
      }
    },
    [api, identity, removePin, triggerLoadBots, canManageBot],
  );

  const unarchiveBotEntry = useCallback(
    async (targetBot: BotDirectoryEntry) => {
      if (!identity || !api.transportConnected || !targetBot.archivedAt) return;
      const localSess = sessionRef.current;
      setBotActionError(null);
      try {
        const botApi = targetApi(api, targetBot.deviceId, canManageBot(targetBot) && api.transportConnected);
        if (!botApi.identity || !botApi.transportConnected) {
          throw new Error(t('目标设备离线或未连接', 'The target device is offline or disconnected'));
        }
        const updated = await botApi.call(botApi.identity, 'unarchiveBot', { botId: targetBot.botId });
        if (sessionRef.current !== localSess) return;
        setBots((old) =>
          old.map((b) =>
            b.deviceId === targetBot.deviceId && b.botId === targetBot.botId
              ? {
                  ...b,
                  ...(updated && typeof updated === 'object' ? (updated as Partial<BotRecord>) : {}),
                  archivedAt: null,
                }
              : b,
          ),
        );
        triggerLoadBots();
      } catch (e) {
        if (sessionRef.current === localSess) {
          setBotActionError(t(`恢复「${targetBot.role}」失败：`, `Could not restore “${targetBot.role}”: `) + errText(e));
          reportUnlessTargetOffline(api, e);
        }
        throw e;
      }
    },
    [api, identity, triggerLoadBots, canManageBot],
  );

  const deleteBotEntry = useCallback(
    async (targetBot: BotDirectoryEntry) => {
      if (!identity || !api.transportConnected) {
        throw new Error(t('连接已断开，无法删除已归档的 Bot。', 'Disconnected. Cannot delete the archived bot.'));
      }
      if (targetBot.isPrimary) {
        throw new Error(t('不能删除主 Bot。请先将其他 Bot 设为主 Bot。', 'You cannot delete the primary bot. Choose another primary bot first.'));
      }
      const localSess = sessionRef.current;
      setBotActionError(null);
      const scope = readScopeFor(targetBot.deviceId, targetBot.botId);
      scope.suspend();
      let deleted = false;
      try {
        const botApi = targetApi(api, targetBot.deviceId, canManageBot(targetBot) && api.transportConnected);
        if (!botApi.identity || !botApi.transportConnected) {
          throw new Error(t('目标设备离线或未连接', 'The target device is offline or disconnected'));
        }
        const targetIdentity = botApi.identity;
        await deleteBotAndVerify(
          () => botApi.call(targetIdentity, 'deleteBot', { botId: targetBot.botId }),
          () => botApi.call(targetIdentity, 'getBot', { botId: targetBot.botId }),
        );
        deleted = true;
        if (sessionRef.current !== localSess) return;
        seq.current += 1;
        removePin(botPinKey(targetBot.deviceId, targetBot.botId));
        setSelected((cur) =>
          cur && cur.deviceId === targetBot.deviceId && cur.botId === targetBot.botId ? null : cur,
        );
        setStage((cur) =>
          cur &&
          cur.kind === 'dm' &&
          cur.member.deviceId === targetBot.deviceId &&
          cur.member.botId === targetBot.botId
            ? null
            : cur,
        );
        setBots((old) =>
          old.filter((b) => !(b.deviceId === targetBot.deviceId && b.botId === targetBot.botId)),
        );
        setBotDeletionNotice(t(`已删除「${targetBot.role}」`, `Deleted “${targetBot.role}”`));
        triggerLoadBots();
        refreshGroups();
      } finally {
        if (!deleted) scope.resume();
      }
    },
    [api, identity, removePin, triggerLoadBots, refreshGroups, readScopeFor, canManageBot, t],
  );

  const openArchivedBotHistory = useCallback((targetBot: BotDirectoryEntry) => {
    setDeviceFilter('all');
    setQuery('');
    setRoomSettingsOpen(false);
    setStage(null);
    setSelected({ deviceId: targetBot.deviceId, botId: targetBot.botId });
  }, []);

  const conversationName = useCallback((target: SendRecordsTarget): string | undefined => {
    if (!identity || !profileReady) return undefined;
    if (identity.kind === 'local' && identity.targetDeviceId !== target.deviceId) return undefined;
    if (target.botId) return bots.find(bot => bot.botId === target.botId && bot.deviceId === target.deviceId)?.role;
    return groupItems.find(group => group.scope.scope.scopeId === target.scopeId &&
      group.identity.profileId === identity.profileId && group.identity.kind === identity.kind)?.title;
  }, [identity, profileReady, bots, groupItems]);

  const openConversation = useCallback((target: SendRecordsTarget, panel?: 'profile') => {
    if (!conversationName(target)) return;
    activeModalRef.current = null;
    setActiveModal(null);
    setMenu(null);
    setReturnTaskId(null);
    setJumpedTaskQuote(null);
    if (panel && target.botId) {
      setInspectorRequest({
        deviceId: target.deviceId,
        botId: target.botId,
        tab: panel,
        seq: ++inspectorSeqRef.current,
      });
    } else {
      setInspectorRequest(null);
    }
    setDeviceFilter('all');
    setQuery('');
    setRoomSettingsOpen(false);
    if (target.botId) {
      setSelected({ deviceId: target.deviceId, botId: target.botId });
      setStage(null);
    } else if (target.scopeId) {
      const group = groupItems.find(item => item.scope.scope.scopeId === target.scopeId &&
        item.identity.profileId === identity?.profileId && item.identity.kind === identity?.kind);
      if (group) setStage({ kind: 'scope', scopeId: target.scopeId, deviceId: group.identity.targetDeviceId });
    }
  }, [conversationName, groupItems, identity]);

  const archiveBridge = useMemo<BotChatsArchiveBridge>(
    () => ({
      archivedBots: allArchivedBots,
      devices,
      online,
      loading,
      error: botsError,
      refresh: triggerLoadBots,
      openBotHistory: openArchivedBotHistory,
      unarchiveBot: unarchiveBotEntry,
      deleteBot: deleteBotEntry,
      conversationName,
      openConversation,
    }),
    [
      allArchivedBots,
      devices,
      online,
      loading,
      botsError,
      triggerLoadBots,
      openArchivedBotHistory,
      unarchiveBotEntry,
      deleteBotEntry,
      conversationName,
      openConversation,
    ],
  );

  useEffect(() => {
    onArchiveBridge?.(profileReady ? archiveBridge : null);
  }, [onArchiveBridge, archiveBridge, profileReady]);

  useEffect(() => {
    return () => {
      onArchiveBridge?.(null);
    };
  }, [onArchiveBridge]);

  async function handleConfirmDeleteBot() {
    if (activeModal?.kind !== 'deleteBot' || activeModal.deleting || deleteBotFlight.current) return;
    const targetBot = activeModal.bot;
    deleteBotFlight.current = true;
    setActiveModal((cur) =>
      cur?.kind === 'deleteBot' && cur.bot.deviceId === targetBot.deviceId && cur.bot.botId === targetBot.botId
        ? { ...cur, deleting: true, error: null }
        : cur,
    );
    try {
      await deleteBotEntry(targetBot);
      setActiveModal((cur) =>
        cur?.kind === 'deleteBot' && cur.bot.deviceId === targetBot.deviceId && cur.bot.botId === targetBot.botId
          ? null
          : cur,
      );
    } catch (e) {
      setActiveModal((cur) =>
        cur?.kind === 'deleteBot' && cur.bot.deviceId === targetBot.deviceId && cur.bot.botId === targetBot.botId
          ? { ...cur, deleting: false, error: t('永久删除失败：', 'Permanent deletion failed: ') + errText(e) }
          : cur,
      );
    } finally {
      deleteBotFlight.current = false;
    }
  }

  async function handleConfirmArchive() {
    if (activeModal?.kind !== 'archiveBot' || !online || archiveFlight.current) return;
    const targetBot = activeModal.bot;
    const session = sessionRef.current;
    archiveFlight.current = true;
    setActiveModal((cur) =>
      cur?.kind === 'archiveBot' && cur.bot.deviceId === targetBot.deviceId && cur.bot.botId === targetBot.botId
        ? { ...cur, archiving: true }
        : cur,
    );
    try {
      await archiveBotEntry(targetBot);
    } catch {
      // archiveBotEntry 已保留可见错误。
    } finally {
      archiveFlight.current = false;
      if (sessionRef.current === session) {
        setActiveModal((cur) =>
          cur?.kind === 'archiveBot' && cur.bot.deviceId === targetBot.deviceId && cur.bot.botId === targetBot.botId
            ? null
            : cur,
        );
      }
    }
  }

  async function fetchLatestScopeForDelete(scopeInfo: ScopeInfo, reqId: string) {
    const scopeId = scopeInfo.scope.scopeId;
    const wApi = resolveRoomApi(scopeInfo, 'members');
    const wIdentity = wApi?.identity;
    if (!wApi || !wIdentity || !wApi.transportConnected) {
      updateDeleteGroupModal(scopeId, (cur) => ({
        ...cur,
        loadingLatest: false,
        loadError: t('群聊管理设备未连接，无法读取最新群聊信息。请重新连接后再解散。', 'The managing device is disconnected. Reconnect to load the latest group details before dissolving the group.'),
      }));
      return;
    }
    const localSess = sessionKey(wIdentity);
    updateDeleteGroupModal(scopeId, (cur) => ({
      ...cur,
      loadingLatest: true,
      loadError: null,
      deleteError: null,
    }));
    try {
      const latest = await wApi.call(wIdentity, 'getScopeState', { scopeId });
      if (sessionKey(wApi.identity) !== localSess) return;
      if (latest.scope.deletedAt) {
        removePin(roomPinKey(scopeId));
        markGroupDeleted(scopeId);
        setStage((cur) => {
          if (cur && cur.kind === 'scope' && cur.scopeId === scopeId) {
            setRoomSettingsOpen(false);
            return null;
          }
          return cur;
        });
        updateDeleteGroupModal(scopeId, () => null);
        refreshGroups();
        return;
      }
      updateDeleteGroupModal(scopeId, (cur) => ({
        ...cur,
        latestScope: latest,
        requestId: reqId,
        loadingLatest: false,
        loadError: null,
      }));
    } catch (e) {
      if (sessionKey(wApi.identity) === localSess) {
        reportUnlessTargetOffline(wApi, e);
        updateDeleteGroupModal(scopeId, (cur) => ({
          ...cur,
          loadingLatest: false,
          loadError: t(`读取最新群状态失败：${errText(e)}；请重试读取后再确认解散。`, `Failed to load latest group state: ${errText(e)}; retry before dissolving.`),
        }));
      }
    }
  }

  function openConfirmDeleteGroup(g: (typeof groupRows)[number]) {
    const scopeId = g.scope.scope.scopeId;
    const reqId = crypto.randomUUID();
    const opened = openModal({
      kind: 'deleteGroup',
      state: {
        scopeId,
        title: g.title,
        initialScope: g.scope,
        latestScope: null,
        requestId: reqId,
        loadingLatest: true,
        loadError: null,
        deleting: false,
        deleteError: null,
        lockedUnknown: false,
      },
    });
    if (opened) void fetchLatestScopeForDelete(g.scope, reqId);
  }

  async function executeDeleteGroup() {
    if (activeModal?.kind !== 'deleteGroup' || deleteGroupFlight.current) return;
    const deleteGroupState = activeModal.state;
    if (
      deleteGroupState.loadingLatest ||
      deleteGroupState.deleting ||
      deleteGroupState.lockedUnknown ||
      !deleteGroupState.latestScope
    ) {
      return;
    }
    const { latestScope, requestId } = deleteGroupState;
    const scopeId = latestScope.scope.scopeId;
    const expectedRevision = latestScope.scope.revision;
    const wApi = resolveRoomApi(latestScope, 'members');
    const wIdentity = wApi?.identity;
    if (!wApi || !wIdentity || !wApi.transportConnected) {
      updateDeleteGroupModal(scopeId, (cur) => ({
        ...cur,
        deleteError: t('群聊管理设备未连接，暂时无法解散并删除群聊。', 'The managing device is disconnected. Reconnect to dissolve and delete the group.'),
      }));
      return;
    }
    const localSess = sessionKey(wIdentity);
    deleteGroupFlight.current = true;
    updateDeleteGroupModal(scopeId, (cur) => ({ ...cur, deleting: true, deleteError: null }));
    try {
      await wApi.mutateIntent(wIdentity, 'deleteScope', {
        scopeId,
        input: {
          requestId,
          expectedRevision,
        },
      });
      if (sessionKey(wApi.identity) !== localSess) return;
      removePin(roomPinKey(scopeId));
      markGroupDeleted(scopeId);
      setStage((cur) => {
        if (cur && cur.kind === 'scope' && cur.scopeId === scopeId) {
          setRoomSettingsOpen(false);
          return null;
        }
        return cur;
      });
      updateDeleteGroupModal(scopeId, () => null);
      refreshGroups();
    } catch (e) {
      reportUnlessTargetOffline(wApi, e);
      if (sessionKey(wApi.identity) !== localSess) return;
      const code = (e as { code?: string })?.code;
      const outcome = (e as { outcome?: string })?.outcome;
      if (isNotSent(e)) {
        updateDeleteGroupModal(scopeId, (cur) => ({
          ...cur,
          deleting: false,
          deleteError: t(`解散请求尚未发出：${errText(e)}；可重试。`, `Dissolve request not sent: ${errText(e)}; you can retry.`),
        }));
      } else if (outcome === 'responded') {
        if (code === 'REVISION_CONFLICT' || code === 'REQUEST_CONFLICT') {
          updateDeleteGroupModal(scopeId, (cur) => ({
            ...cur,
            latestScope: null,
            requestId: crypto.randomUUID(),
            deleting: false,
            deleteError: t('群聊信息已更新。请重新读取最新状态后再确认解散。', 'Group details changed. Reload the latest status before confirming deletion.'),
          }));
        } else {
          updateDeleteGroupModal(scopeId, (cur) => ({
            ...cur,
            deleting: false,
            deleteError: t('解散并删除群聊失败：', 'Failed to dissolve group: ') + errText(e),
          }));
        }
      } else {
        updateDeleteGroupModal(scopeId, (cur) => ({
          ...cur,
          deleting: false,
          lockedUnknown: true,
          deleteError: t(
            `尚未确认群聊是否已解散：${errText(e)}。为防止重复提交，已锁定请求，不会自动重试。请关闭弹窗并刷新群聊列表核对。`,
            `Could not confirm whether the group was dissolved: ${errText(e)}. The request is locked to prevent duplicates and will not retry automatically. Close this dialog and refresh the group list to check.`,
          ),
        }));
      }
    } finally {
      deleteGroupFlight.current = false;
    }
  }

  function deviceNameOf(deviceId: string): string {
    return devices.find((d) => d.deviceId === deviceId)?.displayName || t('未命名设备', 'Unnamed device');
  }

  function botDisplayNameOf(deviceId: string, botId: string): string {
    return (
      bots.find((b) => b.deviceId === deviceId && b.botId === botId)?.role ||
      t('已移除的 Bot', 'Removed bot')
    );
  }

  function openDmList(member: MessageMember) {
    setRoomSettingsOpen(false);
    setStage({
      kind: 'dm',
      member,
      name: botDisplayNameOf(member.deviceId, member.botId),
      deviceId: member.deviceId,
    });
    setDmScopeId(null);
  }

  function deviceOnlineOf(deviceId: string): boolean {
    return devices.find((d) => d.deviceId === deviceId)?.online ?? false;
  }

  function renderGroupRow(g: (typeof groupRows)[number], pinned: boolean) {
    const scopeId = g.scope.scope.scopeId;
    const chatKey = roomPinKey(scopeId);
    const isSelected = stage?.kind === 'scope' && stage.scopeId === scopeId;
    const rowNode = (
      <ConversationRow
        className="hub-bot-row"
        title={g.title}
        preview={plainPreview(g.lastPreview) || t(`${g.scope.scope.members.length} 位成员`, `${g.scope.scope.members.length} members`)}
        timestamp={g.lastActivityAt}
        selected={isSelected}
        unread={unread.has(chatKey)}
        pinned={pinned}
        groupLabel={t('群聊', 'Group')}
        avatar={
          <ConversationGroupAvatar members={g.scope.scope.members} bots={bots} size={40} />
        }
        onOpen={() => {
          setRoomSettingsOpen(false);
          setStage({
            kind: 'scope',
            scopeId,
            deviceId: g.identity.targetDeviceId,
          });
        }}
        onOpenMenu={(position) => openContextMenu(position, { kind: 'group', group: g })}
      />
    );
    return (
      <li key={chatKey}>
        {pinned ? (
          <SortablePinnedChat
            chatKey={chatKey}
            keys={visiblePinnedKeys}
            onReorder={handleReorderPinned}
          >
            {rowNode}
          </SortablePinnedChat>
        ) : (
          rowNode
        )}
      </li>
    );
  }

  function plainPreview(raw: string | null | undefined): string | undefined {
    if (!raw) return undefined;
    const cleaned = raw
      .replace(/```[\s\S]*?```/g, t(' [代码] ', ' [Code] '))
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/^#+\s+/gm, '')
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned || undefined;
  }

  function renderBotRow(b: BotDirectoryEntry, pinned: boolean) {
    const chatKey = botPinKey(b.deviceId, b.botId);
    const isSelected =
      !stage && selected?.deviceId === b.deviceId && selected.botId === b.botId;
    const unknown = centerInterrupted || statusUnknown(b.deviceId);
    const offline = !unknown && !(b.online && online);
    const activityIso = b.lastActivityAt || b.createdAt;
    const device = b.deviceName || deviceNameOf(b.deviceId);
    const preview = plainPreview(b.lastPreview) || b.description?.trim();
    const rowNode = (
      <ConversationRow
        className="hub-bot-row"
        title={b.role}
        preview={preview}
        timestamp={activityIso}
        selected={isSelected}
        unread={unread.has(chatKey)}
        pinned={pinned}
        groupLabel={b.isPrimary ? t('主 Bot', 'Primary bot') : undefined}
        deviceLabel={devices.length > 1 || b.isPrimary || !preview || offline ? device : undefined}
        offline={offline}
        connectionLabel={unknown ? t('设备状态待确认', 'Device status unknown') : offline ? t('离线', 'Offline') : undefined}
        avatar={
          <GrokBotAvatar
            botKey={botAvatarKey(b)}
            roleName={b.role}
            isPrimary={b.isPrimary}
            starBadge={b.isPrimary}
            platformBadge={b.isPrimary ? b.platform || 'host' : undefined}
            offline={offline}
            size={40}
          />
        }
        onOpen={() => {
          setReturnTaskId(null);
          setJumpedTaskQuote(null);
          setSelected({ deviceId: b.deviceId, botId: b.botId });
          setRoomSettingsOpen(false);
          setStage(null);
        }}
        onOpenMenu={(position) => openContextMenu(position, { kind: 'bot', bot: b })}
      />
    );
    return (
      <li key={chatKey}>
        {pinned ? (
          <SortablePinnedChat
            chatKey={chatKey}
            keys={visiblePinnedKeys}
            onReorder={handleReorderPinned}
          >
            {rowNode}
          </SortablePinnedChat>
        ) : (
          rowNode
        )}
      </li>
    );
  }

  function renderConversationRow(row: HubMixedRow) {
    return row.kind === 'bot' ? renderBotRow(row.bot, row.pinned) : renderGroupRow(row.group, row.pinned);
  }

  const contextMenuItems = useMemo<ConversationMenuItem[] | undefined>(() => {
    if (!menu) return undefined;
    if (menu.target.kind === 'group') {
      const g = menu.target.group;
      const scopeId = g.scope.scope.scopeId;
      const pinKey = roomPinKey(scopeId);
      const pinned = isPinned(pinKey);
      const authorityApi = resolveRoomApi(g.scope, 'members');
      const canDeleteGroup = Boolean(online && authorityApi && authorityApi.transportConnected);
      return [
        {
          key: 'view-details',
          label: t('查看群详情', 'Group details'),
          icon: <Users size={15} aria-hidden="true" />,
          onSelect: () => {
            setMenu(null);
            setRoomSettingsOpen(true);
            setStage({
              kind: 'scope',
              scopeId,
              deviceId: g.identity.targetDeviceId,
            });
          },
        },
        {
          key: 'toggle-pin',
          label: pinned ? t('取消置顶', 'Unpin') : t('置顶', 'Pin'),
          icon: pinned ? <PinOff size={15} aria-hidden="true" /> : <Pin size={15} aria-hidden="true" />,
          onSelect: () => {
            setMenu(null);
            togglePin(pinKey);
          },
        },
        {
          key: 'delete-group',
          label: t('解散并删除群聊', 'Dissolve and delete group'),
          icon: <Trash2 size={15} aria-hidden="true" />,
          danger: true,
          disabled: !canDeleteGroup,
          onSelect: () => {
            setMenu(null);
            openConfirmDeleteGroup(g);
          },
        },
      ];
    }
    const b = menu.target.bot;
    const isArchived = Boolean(b.archivedAt);
    const canPin = !(b.isPrimary && b.deviceId === currentDeviceId) && !isArchived;
    const canDeleteOrArchive = !b.isPrimary;
    const pinKey = botPinKey(b.deviceId, b.botId);
    const pinned = isPinned(pinKey);
    const botOnline = canManageBot(b);
    const items: ConversationMenuItem[] = [
      {
        key: 'view-profile',
        label: t('查看资料', 'View profile'),
        icon: <User size={15} aria-hidden="true" />,
        onSelect: () => {
          setMenu(null);
          setSelected({ deviceId: b.deviceId, botId: b.botId });
          setRoomSettingsOpen(false);
          setStage(null);
          setInspectorRequest({
            deviceId: b.deviceId,
            botId: b.botId,
            tab: 'profile',
            seq: ++inspectorSeqRef.current,
          });
        },
      },
    ];
    // 本机主 Bot 已固定在顶部。
    if (canPin) {
      items.push({
        key: 'toggle-pin',
        label: pinned ? t('取消置顶', 'Unpin') : t('置顶', 'Pin'),
        icon: pinned ? <PinOff size={15} aria-hidden="true" /> : <Pin size={15} aria-hidden="true" />,
        onSelect: () => {
          setMenu(null);
          togglePin(pinKey);
        },
      });
    }
    items.push({
      key: 'view-dm',
      label: t('查看 Bot 间私聊', 'Bot direct messages'),
      icon: <MessageSquare size={15} aria-hidden="true" />,
      onSelect: () => {
        setMenu(null);
        openDmList({ deviceId: b.deviceId, botId: b.botId });
      },
    });
    // 主 Bot 保护：任何设备的主 Bot 不可直接归档或删除。
    if (canDeleteOrArchive && !isArchived) {
      items.push({
        key: 'archive-bot',
        label: t('归档 Bot', 'Archive bot'),
        icon: <Archive size={15} aria-hidden="true" />,
        disabled: !botOnline,
        onSelect: () => {
          openModal({ kind: 'archiveBot', bot: b, archiving: false });
        },
      });
    }
    if (canDeleteOrArchive) {
      items.push({
        key: 'delete-bot',
        label: t('永久删除 Bot', 'Delete bot permanently'),
        icon: <Trash2 size={15} aria-hidden="true" />,
        danger: true,
        disabled: !botOnline,
        onSelect: () => {
          openModal({ kind: 'deleteBot', bot: b, deleting: false, error: null });
        },
      });
    }
    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu, isPinned, online, canManageBot, resolveRoomApi, togglePin, devices, currentDeviceId, openModal, t]);

  const archiveModal = activeModal?.kind === 'archiveBot' ? activeModal : null;
  const deleteBotModal = activeModal?.kind === 'deleteBot' ? activeModal : null;
  const deleteGroupModal = activeModal?.kind === 'deleteGroup' ? activeModal.state : null;
  const groupToDissolve = deleteGroupModal?.latestScope ?? deleteGroupModal?.initialScope;
  const dissolveDeviceNames = groupToDissolve
    ? [...new Set(groupToDissolve.scope.members.map(member => member.deviceId))].map(deviceNameOf)
    : [];

  shortcutStateRef.current = {
    canChatShortcut: Boolean(stageVisible && !stage && scopedApi && selectedBot),
    modalOpen: activeModal !== null,
  };

  if (tasksActive) return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, height: '100%' }}>
      {taskBoardNotice ? (
        <InlineBanner
          compact
          tone="danger"
          className="chat-top-banner"
          title={taskBoardNotice}
          onDismiss={() => setTaskBoardNotice('')}
        />
      ) : null}
      <TaskBoardView
        variant="desktop"
        controller={globalTasks}
        bots={taskBotOptions}
        activeTaskId={activeTaskId}
        creatingTask={creatingTask}
        initialEditMode={taskInitialEditMode}
        onOpenCreate={() => {
          setTaskBoardNotice('');
          setCreatingTask(true);
          setActiveTaskId(null);
          setTaskInitialEditMode(false);
        }}
        onCloseCreate={() => {
          if (globalTasks.createDraft.trim()) globalTasks.markDraftLeftUnpublished();
          setCreatingTask(false);
        }}
        onSelectTask={(taskId, openInEditMode) => {
          setTaskBoardNotice('');
          setCreatingTask(false);
          setActiveTaskId(taskId);
          setTaskInitialEditMode(Boolean(openInEditMode));
        }}
        onJumpToChat={({ deviceId, botId, taskId, stepId }) => {
          const hasDeviceId = Boolean(deviceId && deviceId.trim());
          const targetBot = hasDeviceId
            ? (bots.find((b) => !b.archivedAt && b.deviceId === deviceId && b.botId === botId) ??
              bots.find((b) => b.deviceId === deviceId && b.botId === botId))
            : (bots.find((b) => !b.archivedAt && b.botId === botId) ??
              bots.find((b) => b.botId === botId));
          const unreachableLocal = Boolean(
            targetBot && identity?.kind === 'local' && targetBot.deviceId !== identity.targetDeviceId,
          );
          if (!targetBot || unreachableLocal) {
            setTaskBoardNotice(
              hasDeviceId
                ? t(`当前目录中无法使用该 Bot（设备 ${deviceId} · ${botId}）`, `Bot unavailable in the current directory (device ${deviceId} · ${botId})`)
                : t(`当前目录中无法使用该 Bot（${botId}）`, `Bot unavailable in the current directory (${botId})`),
            );
            return;
          }
          setTaskBoardNotice('');
          setJumpedTaskQuote({
            deviceId: targetBot.deviceId,
            botId: targetBot.botId,
            taskId,
            stepId: stepId ?? null,
          });
          setReturnTaskId(taskId);
          setSelected({ deviceId: targetBot.deviceId, botId: targetBot.botId, focusComposer: true });
          setDeviceFilter('all');
          setStage(null);
          setRoomSettingsOpen(false);
          onSwitchView?.('chat');
        }}
      />
    </div>
  );

  if (boardActive) return <BotBoard
    variant="desktop"
    targets={boardTargets}
    board={board}
    loading={!loaded || loading}
    error={botsError}
    onOpenTask={(taskId) => {
      setActiveTaskId(taskId);
      setCreatingTask(false);
      setTaskInitialEditMode(false);
      onSwitchView?.('tasks');
    }}
    onOpen={(target, questionnaire) => {
      const bot = boardBots.find(bot => botBoardKey(profileKey, bot.deviceId, bot.botId) === target.key);
      if (!bot) return;
      setReturnTaskId(null);
      setJumpedTaskQuote(null);
      setSelected({
        deviceId: bot.deviceId,
        botId: bot.botId,
        questionnaire: questionnaire?.conversationId === bot.primaryConversationId
          ? { ...questionnaire, session: sess }
          : undefined,
      });
      setDeviceFilter('all');
      setStage(null);
      setRoomSettingsOpen(false);
      onSwitchView ? onSwitchView('chat') : onOpenBoardChat?.();
    }}
  />;

  function openCreateBot() {
    const preferredDevice = [stage?.deviceId, selectedBot?.deviceId, deviceFilter, currentDeviceId]
      .find(id => onlineDevices.some(device => device.deviceId === id));
    openModal({ kind: 'createBot', targetDeviceId: preferredDevice ?? onlineDevices[0]?.deviceId ?? '' });
  }
  const sidebarAddMenuItems: PopoverMenuItem[] = [
    {
      key: 'create-bot',
      label: t('新建 Bot', 'Create bot'),
      icon: <Sparkles size={18} aria-hidden="true" />,
      disabled: !identity || !directoryReady,
      onSelect: openCreateBot,
    },
    {
      key: 'create-group',
      label: t('创建群聊', 'Create group'),
      icon: <Users size={16} aria-hidden="true" />,
      disabled: !identity || !directoryReady,
      onSelect: () => openModal({ kind: 'createGroup' }),
    },
  ];

  const sidebarBanner = botActionError ? (
    <InlineBanner
      compact
      tone="danger"
      className="hub-sidebar-banner"
      title={botActionError}
      onDismiss={() => setBotActionError(null)}
    />
  ) : botsError && !loaded ? (
    <InlineBanner
      compact
      tone="attention"
      className="hub-sidebar-banner"
      title={botsError}
      actions={
        <button type="button" className="secondary-button" onClick={() => triggerLoadBots()}>
          {t('重试', 'Retry')}
        </button>
      }
    />
  ) : groupsError && !botsError ? (
    <InlineBanner
      compact
      tone="danger"
      className="hub-sidebar-banner"
      title={t('群聊列表读取失败', 'Failed to load groups')}
      detail={groupsError}
      actions={
        <button type="button" className="secondary-button" onClick={() => refreshGroups()}>
          {t('重试', 'Retry')}
        </button>
      }
    />
  ) : pinsError ? (
    <InlineBanner
      compact
      tone="attention"
      className="hub-sidebar-banner"
      title={pinsError}
    />
  ) : !online && !centerInterrupted ? (
    <InlineBanner
      compact
      tone="attention"
      role="status"
      className="hub-sidebar-banner"
      title={t('当前离线', 'Offline')}
      detail={t('正在显示最后同步的 Bot 列表。', 'Showing last cached conversation list.')}
    />
  ) : null;

  return (
    <div className={`bot-chats-layout${listCollapsed ? ' list-collapsed' : ''}`}>
      <aside className="hub-sidebar" aria-label={t('会话列表', 'Conversation list')}>
        <header className="hub-heading">
          <h1>{t('对话', 'Chats')}</h1>
          {loaded && online && botsError ? (
            <button
              type="button"
              className="hub-directory-retry"
              title={botsError}
              aria-label={t('目录待更新，重试同步', 'Directory unavailable. Retry sync')}
              onClick={triggerLoadBots}
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>{t('目录待更新', 'Retry sync')}</span>
            </button>
          ) : null}
          <PopoverMenu
            align="end"
            side="bottom"
            ariaLabel={t('新建 Bot 或群聊', 'Create bot or group')}
            items={sidebarAddMenuItems}
            trigger={({ triggerProps }) => (
              <button
                {...triggerProps}
                type="button"
                className="icon-button hub-top-add-btn"
                disabled={!identity || !directoryReady}
                aria-label={t('新建 Bot 或群聊', 'Create bot or group')}
                title={t('新建 Bot 或创建群聊', 'Create bot or group')}
              >
                <Plus size={20} aria-hidden="true" />
              </button>
            )}
          />
          {canCollapseList && (
            <button
              ref={collapseSidebarBtnRef}
              type="button"
              className="icon-button hub-collapse-btn"
              onClick={handleCollapseSidebarClick}
              aria-label={t('收起会话列表', 'Collapse conversation list')}
              aria-expanded={!listCollapsed}
              title={t(`收起会话列表（${SHORTCUT_MOD_LABEL}B）`, `Collapse conversation list (${SHORTCUT_MOD_LABEL}B)`)}
            >
              <PanelLeftClose size={18} aria-hidden="true" />
            </button>
          )}
        </header>
        <div className="hub-search-wrap">
          <Search size={18} aria-hidden="true" />
          <input
            ref={searchInputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('搜索对话', 'Search chats')}
            aria-label={t('搜索 Bot 或群聊', 'Search bots or groups')}
          />
          {query ? (
            <button
              type="button"
              className="icon-button"
              onClick={() => { setQuery(''); searchInputRef.current?.focus(); }}
              aria-label={t('清除搜索', 'Clear search')}
            >
              <X size={18} aria-hidden="true" />
            </button>
          ) : (
            <kbd className="hub-search-kbd" aria-hidden="true">{SHORTCUT_K_KBD}</kbd>
          )}
        </div>

        {devices.length > 1 || deviceFilter !== 'all' ? (
          <div className="hub-device-filter">
            <Select
              size="sm"
              value={deviceFilter}
              onChange={setDeviceFilter}
              ariaLabel={t('按设备筛选', 'Filter by device')}
              options={[
                { value: 'all', label: t('所有设备', 'All devices') },
                ...devices.map(device => ({
                  value: device.deviceId,
                  label: `${device.displayName || t('未命名设备', 'Unnamed device')}${statusUnknown(device.deviceId) ? t(' · 待确认', ' · Unknown') : device.online && online ? '' : t(' · 离线', ' · Offline')}`,
                })),
              ]}
            />
          </div>
        ) : null}

        {sidebarBanner}
        <div className="hub-list-scroll">
          {singleColumn && botDeletionNotice && <div className="status" role="status">{botDeletionNotice}</div>}
          {primaryBots.length > 0 && (
            <ul className="hub-bot-list" aria-label={t('主 Bot', 'Primary bots')}>
              {primaryBots.map(bot => renderBotRow(bot, false))}
            </ul>
          )}
          {!query && missingPrimaryDevices.map(device => (
            <button
              key={device.deviceId}
              type="button"
              className="hub-create-primary"
              disabled={!online || statusUnknown(device.deviceId)}
              onClick={() => openModal({ kind: 'createBot', targetDeviceId: device.deviceId })}
            >
              <Plus size={20} aria-hidden="true" />
              <span>
                {t('创建主 Bot', 'Create primary bot')}
                <span className="metadata">{device.displayName || t('未命名设备', 'Unnamed device')}</span>
              </span>
            </button>
          ))}
          {!loaded ? (
            !botsError && <div className="status" role="status">{loading ? t('加载中…', 'Loading…') : t('目录尚未读取。', 'Directory not loaded yet.')}</div>
          ) : (
            <>
              {pinnedRows.length > 0 && (
                <>
                  <h2 className="hub-list-label"><Pin size={14} aria-hidden="true" />{t('置顶', 'Pinned')}</h2>
                  <ul className="hub-bot-list">{pinnedRows.map(renderConversationRow)}</ul>
                </>
              )}
              {unpinnedRows.length > 0 && (
                <>
                  {(primaryBots.length > 0 || pinnedRows.length > 0) && <h2 className="hub-list-label">{t('最近', 'Recent')}</h2>}
                  <ul className="hub-bot-list">{unpinnedRows.map(renderConversationRow)}</ul>
                </>
              )}
              {groupsLoading ? <div className="status" role="status">{t('群聊加载中…', 'Loading groups…')}</div> : null}
              {!groupsLoading && !botsError && !groupsError && !primaryBots.length && !regularBots.length && !groupRows.length && (
                <div className="empty-state">
                  {query || deviceFilter !== 'all'
                    ? t('没有匹配的 Bot 或群聊', 'No matching bots or groups')
                    : t('点 ＋ 新建 Bot 或群聊', 'Use + to create a bot or group')}
                </div>
              )}
            </>
          )}
        </div>
      </aside>

      <section className="main-stage" hidden={!stageVisible}>
        {stage?.kind === 'dm' && stageApi ? (
          <div className="scope-main-stage">
            {listCollapsed ? (
              <div className="stage-reopen-bar">
                <button
                  ref={scopeExpandSidebarBtnRef}
                  type="button"
                  className="secondary-button stage-reopen-btn"
                  onClick={handleExpandSidebarClick}
                  aria-expanded={false}
                  title={t(`展开会话列表（${SHORTCUT_MOD_LABEL}B）`, `Expand conversation list (${SHORTCUT_MOD_LABEL}B)`)}
                >
                  <PanelLeftOpen size={15} aria-hidden="true" />
                  <span>{t('展开会话列表', 'Expand conversations')}</span>
                </button>
              </div>
            ) : null}
            <Scopes
              key={JSON.stringify(['dm', profileKey, stage.member.deviceId, stage.member.botId])}
              api={stageApi}
              pageActive={pageActive}
              readOnly
              variant="desktop"
              scopeKind="dm"
              dmUnread={unread}
              onDmRows={onDmRows}
              onHistoryViewed={chatWorkspaceActive && stageVisible ? onRoomHistoryViewed : undefined}
              resolveMemberApi={resolveMemberApi}
              participant={stage.member}
              participantName={stage.name}
              selectedScopeId={dmScopeId}
              onSelectScope={setDmScopeId}
              onBack={() => setStage(null)}
              knownBots={scopeKnownBots}
              onOpenLink={openScopeLink}
              filesTransport={filesTransport}
              onOpenBot={(botId, deviceId) => {
                setDeviceFilter(deviceId);
                setSelected({ deviceId, botId });
                setStage(null);
              }}
            />
          </div>
        ) : stage?.kind === 'scope' && stageApi ? (
          <div className="scope-main-stage">
            {listCollapsed ? (
              <div className="stage-reopen-bar">
                <button
                  ref={scopeExpandSidebarBtnRef}
                  type="button"
                  className="secondary-button stage-reopen-btn"
                  onClick={handleExpandSidebarClick}
                  aria-expanded={false}
                  title={t(`展开会话列表（${SHORTCUT_MOD_LABEL}B）`, `Expand conversation list (${SHORTCUT_MOD_LABEL}B)`)}
                >
                  <PanelLeftOpen size={15} aria-hidden="true" />
                  <span>{t('展开会话列表', 'Expand conversations')}</span>
                </button>
              </div>
            ) : null}
            <Scopes
              key={JSON.stringify(['scope', profileKey, stage.deviceId, stage.scopeId])}
              api={stageApi}
              pageActive={pageActive}
              scopeKind="room"
              variant="desktop"
              detailOnly
              onOpenSendRecords={onOpenSendRecords}
              onHistoryViewed={chatWorkspaceActive && stageVisible && !roomSettingsOpen ? onRoomHistoryViewed : undefined}
              initialScopeId={stage.scopeId}
              initialScope={
                stage.initialScope ??
                groupRows.find((g) => g.scope.scope.scopeId === stage.scopeId)?.scope ??
                null
              }
              resolveRoomApi={resolveRoomApi}
              memberCandidates={scopeMemberCandidates}
              settingsOpen={roomSettingsOpen}
              onSettingsOpenChange={setRoomSettingsOpen}
              filesTransport={filesTransport}
              quoteFileRequest={stage.kind === 'scope' ? quoteFileRequest : null}
              onQuoteFileConsumed={onQuoteFileConsumed}
              onDeleted={() => {
                removePin(roomPinKey(stage.scopeId));
                markGroupDeleted(stage.scopeId);
                setRoomSettingsOpen(false);
                setStage(null);
                refreshGroups();
              }}
              onBack={() => {
                setRoomSettingsOpen(false);
                setStage(null);
              }}
              knownBots={scopeKnownBots}
              onOpenLink={openScopeLink}
              onOpenBot={(botId, deviceId) => {
                setDeviceFilter(deviceId);
                setSelected({ deviceId, botId });
                setRoomSettingsOpen(false);
                setStage(null);
              }}
            />
          </div>
        ) : null}
        {scopedApi && selectedBot ? (() => {
          const cutoffKey = JSON.stringify([profileKey, selectedBot.deviceId, selectedBot.botId, selectedBot.primaryConversationId]);
          return (
          <div className={stage ? 'chat-stage-host stage-hidden' : 'chat-stage-host'}>
          <PrimaryChatPane
            key={cutoffKey}
            api={scopedApi}
            directoryUnknown={statusUnknown(selectedBot.deviceId)}
            centerApi={api}
            bot={selectedBot}
            knownBots={scopeKnownBots}
            readScope={readScopeFor(selectedBot.deviceId, selectedBot.botId)}
            initialClearedThroughEntryId={clearedCutoffsRef.current.get(cutoffKey) ?? 0}
            onClearedThroughEntryId={(cutoff) => {
              const prev = clearedCutoffsRef.current.get(cutoffKey) ?? 0;
              if (cutoff > prev) clearedCutoffsRef.current.set(cutoffKey, cutoff);
            }}
            deviceName={selectedDeviceName}
            devicePlatform={selectedDevicePlatform}
            focusComposer={selected?.focusComposer}
            listCollapsed={listCollapsed}
            onExpandSidebar={handleExpandSidebarClick}
            expandSidebarButtonRef={chatExpandSidebarBtnRef}
            onOpenSendRecords={onOpenSendRecords}
            onOpenCenterAdmin={onOpenCenterAdmin}
            questionnaireRequestId={selected?.questionnaire?.session === sess &&
              selected.questionnaire.conversationId === selectedBot.primaryConversationId
              ? selected.questionnaire.requestId : undefined}
            onQuestionnaireFocused={onQuestionnaireFocused}
            centerInterrupted={centerInterrupted}
            inspectorRequest={
              inspectorRequest &&
              inspectorRequest.deviceId === selectedBot.deviceId &&
              inspectorRequest.botId === selectedBot.botId
                ? { tab: inspectorRequest.tab, seq: inspectorRequest.seq }
                : null
            }
            onInspectorRequestConsumed={(consumedSeq) => {
              setInspectorRequest((cur) => (cur && cur.seq === consumedSeq ? null : cur));
            }}
            onProfileSaved={(updated) => {
              setBots((old) =>
                old.map((b) =>
                  b.deviceId === updated.deviceId && b.botId === updated.botId
                    ? { ...b, ...updated }
                    : b,
                ),
              );
              triggerLoadBots();
            }}
            onBotUpdated={(patch) => {
              const targetDeviceId = selectedBot.deviceId;
              // 远端 Bot 设为主后仍保留 pin；仅本机 Bot 升主或 Bot 归档时移除 pin。
              if (patch.archivedAt || (patch.isPrimary && targetDeviceId === currentDeviceId)) {
                removePin(botPinKey(targetDeviceId, patch.botId));
              }
              setBots((old) =>
                old.map((b) => {
                  if (b.deviceId !== targetDeviceId) return b;
                  if (b.botId === patch.botId) return { ...b, ...patch };
                  if (patch.isPrimary) return { ...b, isPrimary: false };
                  return b;
                }),
              );
              triggerLoadBots();
            }}
            onBotDeleted={(deletedBotId) => {
              const targetDeviceId = selectedBot.deviceId;
              seq.current += 1;
              removePin(botPinKey(targetDeviceId, deletedBotId));
              setSelected(null);
              setBotDeletionNotice(t(`「${selectedBot.role}」已删除`, `${selectedBot.role} deleted`));
              setBots((old) =>
                old.filter(
                  (b) => !(b.deviceId === targetDeviceId && b.botId === deletedBotId),
                ),
              );
              triggerLoadBots();
              refreshGroups();
            }}
            onLiveActivity={handleLiveActivity}
            onOpenPrivateChats={(bot) =>
              openDmList({ deviceId: bot.deviceId, botId: bot.botId })
            }
            tasks={globalTasks.tasks}
            taskBots={taskBotOptions}
            taskScopeKey={taskScopeKey}
            jumpedTaskId={
              jumpedTaskQuote &&
              jumpedTaskQuote.deviceId === selectedBot.deviceId &&
              jumpedTaskQuote.botId === selectedBot.botId
                ? jumpedTaskQuote.taskId
                : null
            }
            jumpedStepId={
              jumpedTaskQuote &&
              jumpedTaskQuote.deviceId === selectedBot.deviceId &&
              jumpedTaskQuote.botId === selectedBot.botId
                ? jumpedTaskQuote.stepId
                : null
            }
            waitingTaskOffset={waitingTaskOffsetByBot[`${selectedBot.deviceId}:${selectedBot.botId}`] ?? 0}
            returnTaskId={returnTaskId}
            taskActionFailure={taskActionFailures[`${taskScopeKey}|${selectedBot.deviceId}:${selectedBot.botId}`] ?? null}
            taskActionRetrying={retryingTaskActionKey === `${taskScopeKey}|${selectedBot.deviceId}:${selectedBot.botId}`}
            onClearTaskQuote={() => setJumpedTaskQuote(null)}
            onCycleWaitingTask={() => {
              const botKey = `${selectedBot.deviceId}:${selectedBot.botId}`;
              setJumpedTaskQuote(null);
              setWaitingTaskOffsetByBot((prev) => ({ ...prev, [botKey]: (prev[botKey] ?? 0) + 1 }));
            }}
            onOpenTask={(taskId, openEdit) => {
              setActiveTaskId(taskId);
              setCreatingTask(false);
              setTaskInitialEditMode(Boolean(openEdit));
              onSwitchView?.('tasks');
            }}
            onReturnToTask={(taskId) => {
              setActiveTaskId(taskId);
              setCreatingTask(false);
              setTaskInitialEditMode(false);
              onSwitchView?.('tasks');
            }}
            onRunTaskAction={executeTaskChatAction}
            onRetryTaskAction={() => {
              const failure = taskActionFailures[`${taskScopeKey}|${selectedBot.deviceId}:${selectedBot.botId}`];
              if (failure) void retryTaskChatAction(failure);
            }}
            onDismissTaskAction={() => {
              const failure = taskActionFailures[`${taskScopeKey}|${selectedBot.deviceId}:${selectedBot.botId}`];
              if (failure) dismissTaskChatAction(failure);
            }}
            transcriptVisible={activeModal === null && stageVisible}
            readPoint={viewingBotKey && !confirmed.has(viewingBotKey) ? points.get(viewingBotKey) : undefined}
            unreadAfter={viewingBotKey ? unreadAfter.get(viewingBotKey) : undefined}
            onRead={markViewed}
            pageActive={chatWorkspaceActive && !stage}
            chatWorkspaceActive={chatWorkspaceActive && stageVisible}
            filesTransport={filesTransport}
            quoteFileRequest={!stage ? quoteFileRequest : null}
            onQuoteFileConsumed={onQuoteFileConsumed}
            otherAttentionBots={otherAttentionBots}
            onJumpToAttentionBot={handleJumpToAttentionBot}
          />
          </div>
          );
        })() : null}
        {!stage && !(scopedApi && selectedBot) ? (
          <div className="empty-state stage-empty">
            <span className="title" role="status">
              {botDeletionNotice || (loaded && !bots.length && !groupItems.length && !botsError
                ? t('开始第一次对话', 'Start your first chat')
                : t('选择 Bot 或群聊', 'Choose a bot or group'))}
            </span>
            {listCollapsed ? (
              <button
                ref={emptyExpandSidebarBtnRef}
                type="button"
                className="secondary-button stage-reopen-btn"
                onClick={handleExpandSidebarClick}
                aria-expanded={false}
                title={t(`展开会话列表（${SHORTCUT_MOD_LABEL}B）`, `Expand conversation list (${SHORTCUT_MOD_LABEL}B)`)}
              >
                <PanelLeftOpen size={15} aria-hidden="true" />
                <span>{t('展开会话列表', 'Expand conversations')}</span>
              </button>
            ) : null}
            {!listCollapsed && loaded && online && !botsError && !botDeletionNotice && (
              !bots.length && !groupItems.length && onlineDevices.length ? (
                <button type="button" className="primary-button" disabled={!identity} onClick={openCreateBot}>
                  <Plus size={18} aria-hidden="true" /> {t('新建 Bot', 'Create bot')}
                </button>
              ) : (
                <button type="button" className="quiet-button" onClick={() => searchInputRef.current?.focus()}>
                  <Search size={18} aria-hidden="true" /> {t('搜索对话', 'Search chats')} <kbd>{SHORTCUT_K_KBD}</kbd>
                </button>
              )
            )}
          </div>
        ) : null}
      </section>

      <Dialog.Root open={activeModal?.kind === 'createBot'} onOpenChange={(open) => { if (!open) closeModal(); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="desktop-dialog-overlay" />
          <Dialog.Content
            className="desktop-dialog create-bot-dialog"
            {...FLOATING_OUTSIDE_GUARD_PROPS}
            onEscapeKeyDown={(event) => {
              if (hasOpenFloatingPopover()) event.preventDefault();
            }}
          >
            <div className="desktop-dialog-head">
              <Dialog.Title>{t('新建 Bot', 'Create bot')}</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="icon-button" aria-label={t('关闭', 'Close')}>
                  <X size={16} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="sr-only">
              {t('填写名称、职责、模型与目标设备，创建新的 Bot。', 'Fill in name, role, model, and target device to create a new bot.')}
            </Dialog.Description>
            {identity && profileReady && activeModal?.kind === 'createBot' ? (
              <CreateBotForm
                key={JSON.stringify([groupAccount, activeModal.targetDeviceId])}
                api={api}
                devices={devices}
                statusUnknown={statusUnknown}
                bots={bots}
                initialDeviceId={activeModal.targetDeviceId}
                onCancel={() => closeModal()}
                onCreated={(deviceId, bot, open) => {
                  if (!open) { triggerLoadBots(); return; }
                  closeModal(true);
                  setSelected({ deviceId, botId: bot.botId });
                  const dev = devices.find((d) => d.deviceId === deviceId);
                  setBots((old) => {
                    const cleared = bot.isPrimary
                      ? old.map((b) => (b.deviceId === deviceId ? { ...b, isPrimary: false } : b))
                      : old;
                    return [
                      ...cleared.filter((b) => b.deviceId !== deviceId || b.botId !== bot.botId),
                      {
                        ...bot,
                        deviceName: dev?.displayName || t('未命名设备', 'Unnamed device'),
                        platform: dev?.platform,
                        online: true,
                      },
                    ];
                  });
                  triggerLoadBots();
                }}
              />
            ) : null}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root open={activeModal?.kind === 'createGroup'} onOpenChange={(open) => { if (!open) closeModal(); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="desktop-dialog-overlay" />
          <Dialog.Content
            className="desktop-dialog create-bot-dialog create-group-dialog"
            {...FLOATING_OUTSIDE_GUARD_PROPS}
            onEscapeKeyDown={(event) => {
              if (hasOpenFloatingPopover()) event.preventDefault();
            }}
          >
            <div className="desktop-dialog-head">
              <Dialog.Title>{t('创建群聊', 'Create group')}</Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="icon-button" aria-label={t('关闭', 'Close')}>
                  <X size={16} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="sr-only">
              {t('选择至少两位未归档 Bot 组成新的群聊。', 'Select at least two active bots to create a new group.')}
            </Dialog.Description>
            {identity && profileReady && activeModal?.kind === 'createGroup' ? (
              <CreateGroupForm
                key={groupAccount}
                api={api}
                currentDeviceId={currentDeviceId}
                devices={devices}
                statusUnknown={statusUnknown}
                bots={bots}
                writeTargetApiMap={roomWriteTargetApiMap}
                completedAttempt={completedGroupAttempt}
                frozenAttempt={groupCreateAttempts.get(groupAccount) ?? null}
                onFreezeAttempt={(attempt, expected, confirmed) => setGroupCreateAttempt(groupAccount, attempt, expected && (current =>
                  confirmed ? current?.requestId === expected.requestId && current.targetDeviceId === expected.targetDeviceId : current === expected))}
                onCancel={() => closeModal()}
                onRequestCreateBot={() => {
                  const preferredDevice = [stage?.deviceId, selectedBot?.deviceId, deviceFilter, currentDeviceId]
                    .find(id => onlineDevices.some(device => device.deviceId === id));
                  openModal({ kind: 'createBot', targetDeviceId: preferredDevice ?? onlineDevices[0]?.deviceId ?? '' });
                }}
                onCreated={(targetDeviceId, scope, open) => {
                  void refreshGroups();
                  if (!open) {
                    notice.notify({ id: `group-created:${scope.scope.scopeId}`, tone: 'success', title: t('群聊已创建', 'Group created') });
                    return;
                  }
                  closeModal(true);
                  setRoomSettingsOpen(false);
                  setStage({
                    kind: 'scope',
                    scopeId: scope.scope.scopeId,
                    deviceId: targetDeviceId,
                    initialScope: scope,
                  });
                }}
              />
            ) : null}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <Dialog.Root open={archiveModal !== null} onOpenChange={open => {
        if (!open) closeModal();
      }}>
        <Dialog.Portal>
          <Dialog.Overlay className="desktop-dialog-overlay" />
          <Dialog.Content
            className="desktop-dialog confirm-action-dialog"
            {...FLOATING_OUTSIDE_GUARD_PROPS}
            onEscapeKeyDown={(event) => {
              if (hasOpenFloatingPopover()) event.preventDefault();
            }}
          >
            <div className="desktop-dialog-head"><Dialog.Title>{t('归档 Bot', 'Archive bot')}</Dialog.Title></div>
            <div className="confirm-action-body">
              <Dialog.Description>
                {t(`归档「${archiveModal?.bot.role ?? ''}」后，对话转为只读。归档满 ${ARCHIVE_RETENTION_DAYS} 天会自动清理，期间可在已归档 Bot 中恢复。`, `Archiving "${archiveModal?.bot.role ?? ''}" makes its chat read-only. It auto-deletes after ${ARCHIVE_RETENTION_DAYS} days and can be restored before then.`)}
              </Dialog.Description>
              <ActionBar align="end" className="form-actions">
                <Dialog.Close asChild><button type="button" className="secondary-button" disabled={Boolean(archiveModal?.archiving)}>{t('取消', 'Cancel')}</button></Dialog.Close>
                <button type="button" className="primary-button" onClick={() => void handleConfirmArchive()} disabled={!archiveModal || archiveModal.archiving || !canManageBot(archiveModal.bot)}>
                  {archiveModal?.archiving ? t('正在归档…', 'Archiving…') : t('归档 Bot', 'Archive bot')}
                </button>
              </ActionBar>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={deleteBotModal !== null}
        onOpenChange={(open) => {
          if (!open) closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="desktop-dialog-overlay" />
          <Dialog.Content
            className="desktop-dialog confirm-action-dialog"
            {...FLOATING_OUTSIDE_GUARD_PROPS}
            onEscapeKeyDown={(event) => {
              if (hasOpenFloatingPopover()) event.preventDefault();
            }}
          >
            <div className="desktop-dialog-head">
              <Dialog.Title>{t('永久删除 Bot', 'Delete bot permanently')}</Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={t('关闭', 'Close')}
                  disabled={Boolean(deleteBotModal?.deleting)}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            {deleteBotModal ? (
              <div className="confirm-action-body">
                <Dialog.Description>
                  {t(`将永久删除「${deleteBotModal.bot.role}」及其所有对话记录和人设配置，无法恢复。`, `This permanently deletes “${deleteBotModal.bot.role}”, including all its chat history and persona settings. This cannot be undone.`)}
                </Dialog.Description>
                {deleteBotModal.error ? (
                  <InlineBanner compact tone="danger" title={deleteBotModal.error} />
                ) : null}
                <ActionBar align="end" className="form-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={deleteBotModal.deleting}
                    onClick={() => closeModal()}
                  >
                    {t('取消', 'Cancel')}
                  </button>
                  <button
                    type="button"
                    className="primary-button danger-button"
                    disabled={deleteBotModal.deleting || !canManageBot(deleteBotModal.bot)}
                    onClick={() => void handleConfirmDeleteBot()}
                  >
                    {deleteBotModal.deleting ? t('正在删除…', 'Deleting…') : t('永久删除 Bot', 'Delete bot permanently')}
                  </button>
                </ActionBar>
              </div>
            ) : (
              <Dialog.Description className="sr-only">{t('确认永久删除所选 Bot。', 'Confirm permanently deleting the selected bot.')}</Dialog.Description>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={deleteGroupModal !== null}
        onOpenChange={(open) => {
          if (!open) closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="desktop-dialog-overlay" />
          <Dialog.Content
            className="desktop-dialog confirm-action-dialog"
            {...FLOATING_OUTSIDE_GUARD_PROPS}
            onEscapeKeyDown={(event) => {
              if (hasOpenFloatingPopover()) event.preventDefault();
            }}
          >
            <div className="desktop-dialog-head">
              <Dialog.Title>{t('解散并删除群聊', 'Dissolve & delete group')}</Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={t('关闭', 'Close')}
                  disabled={Boolean(deleteGroupModal?.deleting)}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            {deleteGroupModal ? (
              <div className="confirm-action-body">
                <Dialog.Description>
                  {t(`确定要解散并删除群聊「${deleteGroupModal.title}」吗？`, `Dissolve and permanently delete group "${deleteGroupModal.title}"?`)}
                  {dissolveDeviceNames.length ? t(`涉及 ${dissolveDeviceNames.length} 台参与设备（${dissolveDeviceNames.join('、')}）。`, ` Involves ${dissolveDeviceNames.length} devices (${dissolveDeviceNames.join(', ')}).`) : ''}
                  {t('群聊历史和成员关系将永久删除，无法恢复。', ' Group history and membership will be permanently deleted. This cannot be undone.')}
                </Dialog.Description>
                {deleteGroupModal.loadingLatest ? (
                  <InlineBanner compact tone="info" role="status" title={t('正在读取最新群状态…', 'Loading latest group state…')} />
                ) : null}
                {deleteGroupModal.loadError ? (
                  <InlineBanner
                    compact
                    tone="danger"
                    title={deleteGroupModal.loadError}
                    actions={
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() =>
                          void fetchLatestScopeForDelete(
                            deleteGroupModal.initialScope,
                            deleteGroupModal.requestId,
                          )
                        }
                        disabled={deleteGroupModal.loadingLatest}
                      >
                        {t('重试读取', 'Retry loading')}
                      </button>
                    }
                  />
                ) : null}
                {deleteGroupModal.deleteError ? (
                  <InlineBanner compact tone="danger" title={deleteGroupModal.deleteError} />
                ) : null}
                {!deleteGroupModal.loadingLatest &&
                !deleteGroupModal.loadError &&
                !deleteGroupModal.latestScope &&
                !deleteGroupModal.lockedUnknown ? (
                  <ActionBar align="end" className="form-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() =>
                        void fetchLatestScopeForDelete(
                          deleteGroupModal.initialScope,
                          deleteGroupModal.requestId,
                        )
                      }
                    >
                      {t('重新读取最新状态', 'Reload latest state')}
                    </button>
                  </ActionBar>
                ) : null}
                <ActionBar align="end" className="form-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={deleteGroupModal.deleting}
                    onClick={() => closeModal()}
                  >
                    {t('取消', 'Cancel')}
                  </button>
                  <button
                    type="button"
                    className="primary-button danger-button"
                    disabled={
                      deleteGroupModal.loadingLatest ||
                      deleteGroupModal.deleting ||
                      deleteGroupModal.lockedUnknown ||
                      !deleteGroupModal.latestScope ||
                      !resolveRoomApi(deleteGroupModal.latestScope, 'members')?.transportConnected
                    }
                    onClick={() => void executeDeleteGroup()}
                  >
                    {deleteGroupModal.deleting ? t('正在解散…', 'Dissolving…') : t('解散并删除群聊', 'Dissolve & delete group')}
                  </button>
                </ActionBar>
              </div>
            ) : (
              <Dialog.Description className="sr-only">{t('确认解散并删除所选群聊。', 'Confirm dissolving and deleting the selected group.')}</Dialog.Description>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ConversationContextMenu
        position={menu ? { x: menu.x, y: menu.y } : null}
        onClose={() => setMenu(null)}
        items={contextMenuItems}
      />
    </div>
  );
}
