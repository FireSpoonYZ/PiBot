// HostPage 共享的常量、类型与辅助组件（从 Host.tsx 原样迁出）。
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  ArrowUp,
  AudioLines,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  Clock,
  Code2,
  Cpu,
  ExternalLink,
  FolderOpen,
  Globe,
  MessageSquare,
  Mic,
  Monitor,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Settings,
  Sparkles,
  Square,
  Star,
  Trash2,
  User,
  Users,
  X,
} from 'lucide-react';
import {
  BotHost,
  openCenterManagement,
  type BotSoul,
  type HostBot,
  type HostFrameEvent,
  type HostHistoryPage,
  type HostSettings,
  type HostSettingsPayload,
  type HostSnapshot,
  type HostSubmission,
  type HostVoiceEvent,
  type HostVoiceSaveInput,
  type HostVoiceSettings,
} from '../native';
import { mobileLocalRequest, onMobileStreamFailure } from '../native/tauri-host';
import { ActiveCenter, useCenterConnection } from '../native/CenterGate';
import { useDrafts } from '../../../desktop/web/src/drafts';
import { PendingPanel } from '../../../desktop/web/src/PendingPanel';
import { readHistoryPage } from '../../../desktop/web/src/history';
import { Scopes } from '../../../desktop/web/src/Scopes';
import { targetApi } from '../../../desktop/web/src/targetApi';
import type { RoomApiResolver } from '../../../desktop/web/src/scope-api';
import {
  ConversationContextMenu,
  ConversationGroupAvatar,
  ConversationRow,
  conversationTitle,
  useConversationRowInteractions,
  useScopeConversations,
  type ConversationBot,
  type ScopeConversation,
  type ScopeConversationSource,
} from '../gbot-ui';
import { useChatPins } from '../gbot-ui/chatPins';
import { SortablePinnedChat } from '../gbot-ui/SortablePinnedChat';
import type { MessageMember } from '../../../host-core/index.js';
import { createLocalScopeReadApi } from '../local-scope-api';
import { MessageAttribution } from '../MessageAttribution';
import type { DesktopDraftEntry, DesktopIdentity, DesktopPanelApi } from '../../../desktop/web/src/types';
import type { DesktopConnectionInput, DesktopUiProfile } from '../../../host-core/desktop-client.js';
import type { BotLiveState, ClearHistoryResult, CompactResult, DevicesDirectoryItem, PendingCursor, PendingListPage, ScopeInfo, ShowerTarget } from '../../../host-core/index.js';
import type { ShowerCall } from '../ShowerPreview';
import { Markdown } from '../Markdown';
import { BotScreenPanel } from '../BotScreenPanel';
import { BotModelSheet, type BotSettingsTab } from '../BotModelSheet';
import {
  GROK_AVATAR_PRESETS,
  GROK_COLOR_PALETTE,
  GROK_EXPRESSION_LIST,
  GROK_SHAPE_ORDER,
  GrokBotAvatar,
  GrokBotWorkingSlot,
  JARVIS_AVATAR_PRESET,
  getDefaultBotAvatarPreset,
  resolveBotAvatarPreset,
  saveBotAvatarConfig,
  type GrokAvatarPreset,
} from '../GrokBotAvatar';
import { botAvatarKey, saveCentralBotAvatar, syncBotAvatarConfigs } from '../botAvatarSync';
import {
  canStopBotActivity,
  isBotActivityBusy,
  resolveBotActivity,
  type BotActivity,
} from '../botActivity';
import {
  formatTurnDuration,
  latestEntryChannel,
  parseHistoryEntries,
  pendingToolPrompts,
  resolveActiveTurnStartedAt,
  type ChatToolCallItem,
  type ChatTurnBlock,
} from '../chatTurnModel';
import { readToolPresentation } from '../ToolPresentation';
import { ToolCallCard, type ToolCallCardProps } from '../ToolCallCard';
import {
  IMAGE_MAX_COUNT,
  IMAGE_MAX_TOTAL_BYTES,
  ImageAttachmentThumb,
  ImagePickError,
  SentAttachments,
  attachmentFileName,
  attachmentIdOf,
  normalizeImageFile,
  pickImagesFromInput,
  type AttachmentFetcher,
  type ImageAttachmentData,
  type PickedImageSource,
} from '../imageAttachments';
import type { ImageAttachment } from '../../../host-core/index.js';
import type { BodyPart } from '../../../center-contract/index.js';
import type { BotPresetCategory } from '../../../center-contract/bot-presets.js';
import { ErrorNotice, FloatingPillToast, array, errorText, record, useAction, useText } from '../ui';

export {
  BOT_PRESET_CATEGORIES,
  SOUL_SNIPPETS,
  type BotPresetCategory,
  type SoulSnippet,
} from '../../../center-contract/bot-presets.js';

export const uuid = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

export const V5_CLEANUP_KEY = 'bot-hub-v5-cleaned';
export const BOT_META_CACHE_KEY = 'bot-hub-bot-meta-v2';
export const BOT_CLEAR_MAP_KEY = 'bot-hub-cleared-v1';
export const REMOTE_PROFILES_FLAG_KEY = 'bot-hub-has-remote-v1';
export const REMOTE_BOTS_CACHE_KEY = 'bot-hub-remote-bots-cache-v1';
export const REMOTE_DEVICES_CACHE_KEY = 'bot-hub-remote-devices-cache-v1';
export const PRIMARY_ROLE_OVERRIDE_KEY = 'bot-hub-primary-name-v2';
export const DEFAULT_PRIMARY_ROLE = '主 Bot'; // i18n-ok
export const CREATE_ATTEMPT_KEY = 'bot-hub-create-attempt-v1';
export const ARCHIVE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

try {
  if (typeof window !== 'undefined' && window.localStorage.getItem(V5_CLEANUP_KEY) !== '1') {
    window.localStorage.removeItem(BOT_META_CACHE_KEY);
    window.localStorage.removeItem(BOT_CLEAR_MAP_KEY);
    window.localStorage.removeItem(PRIMARY_ROLE_OVERRIDE_KEY);
    window.localStorage.removeItem('bot-hub-primary-role-v1');
    window.localStorage.removeItem(CREATE_ATTEMPT_KEY);
    window.localStorage.removeItem(REMOTE_BOTS_CACHE_KEY);
    window.localStorage.removeItem(REMOTE_DEVICES_CACHE_KEY);
    window.localStorage.setItem(V5_CLEANUP_KEY, '1');
  }
} catch {
  // Ignore storage errors
}

export const SOUL_MAX_BYTES = 65536;

export function botPresetCategoryLabel(
  category: BotPresetCategory | 'all',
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

export type HubScreen =
  | 'hub'
  | 'files'
  | 'tasks'
  | 'board'
  | 'chat'
  | 'conversation'
  | 'dm'
  | 'group-create'
  | 'bot-profile'
  | 'bot-profile-manage'
  | 'bot-edit'
  | 'bot-avatar'
  | 'bot-soul'
  | 'bot-schedules'
  | 'bot-screen'
  | 'bot-browser'
  | 'bot-google-setup'
  | 'bot-model'
  | 'settings'
  | 'archived-bots'
  | 'pending';

export interface GroupCreateAttempt {
  requestId: string;
  targetDeviceId: string;
  profileId?: string;
  title?: string;
  members: MessageMember[];
}

export interface RoomDeleteAttempt {
  scopeId: string;
  title: string;
  authorityDeviceId: string;
  requestId: string;
  expectedRevision: number;
  sessionKey: string;
  unconfirmed: boolean;
}

export interface RoomDeleteModalState {
  room: ScopeConversation;
  loadingLatest: boolean;
  submitting: boolean;
  attempt: RoomDeleteAttempt | null;
  error: string;
  conflictNeedReload: boolean;
}

export interface BotConfirmModalState {
  kind: 'archive' | 'delete';
  bot: UnifiedBotItem;
}

export interface UnifiedBotItem {
  /** Unique composite key: `${hostKind}:${hostId}:${botId}` */
  key: string;
  deviceId: string;
  botId: string;
  primaryConversationId?: string;
  role: string;
  description?: string;
  cwd: string;
  /** Center CAS revision for the authoritative cwd (absent for local-only records). */
  cwdRevision?: number;
  modelRef: string | null;
  createdAt: string;
  lastActivityAt?: string;
  lastPreview?: string;
  archivedAt?: string | null;
  hostKind: 'local' | 'remote';
  hostId: string;
  hostLabel: string;
  platform?: string;
  online?: boolean;
  isPrimary?: boolean;
  remoteIdentity?: DesktopIdentity;
}

export function normalizePlatformKind(platform?: string): 'android' | 'windows' | 'linux' | 'other' {
  const p = (platform ?? '').toLowerCase();
  if (p.includes('android')) return 'android';
  if (p.includes('win')) return 'windows';
  if (p.includes('linux') || p.includes('ubuntu') || p.includes('debian') || p.includes('arch')) return 'linux';
  return 'other';
}

export function PlatformLogoIcon({ platform, size = 12 }: { platform?: string; size?: number }) {
  const kind = normalizePlatformKind(platform);
  if (kind === 'android') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="currentColor"
        className="platform-logo-icon is-android"
        aria-label="Android"
      >
        <path d="M17.523 15.341a1.003 1.003 0 0 1-1.002-1.002c0-.553.45-1.002 1.002-1.002.553 0 1.002.45 1.002 1.002 0 .553-.449 1.002-1.002 1.002m-11.046 0a1.003 1.003 0 0 1-1.002-1.002c0-.553.45-1.002 1.002-1.002.553 0 1.002.45 1.002 1.002 0 .553-.449 1.002-1.002 1.002m11.405-6.02 1.997-3.46a.416.416 0 0 0-.152-.567.416.416 0 0 0-.568.152L17.137 8.95c-1.547-.704-3.28-1.097-5.137-1.097-1.857 0-3.59.393-5.137 1.097L4.841 5.446a.416.416 0 0 0-.568-.152.416.416 0 0 0-.152.567l1.997 3.46C2.688 11.186.343 14.658 0 18.761h24c-.343-4.103-2.688-7.575-6.118-9.44" />
      </svg>
    );
  }
  if (kind === 'windows') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="currentColor"
        className="platform-logo-icon is-windows"
        aria-label="Windows"
      >
        <path d="M0 3.449L9.75 2.1v9.451H0m10.949-9.602L24 0v11.4H10.949M0 12.6h9.75v9.451L0 20.699M10.949 12.6H24V24l-12.9-1.801" />
      </svg>
    );
  }
  if (kind === 'linux') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="currentColor"
        className="platform-logo-icon is-linux"
        aria-label="Linux"
      >
        <path d="M12 2C9.24 2 7 4.24 7 7v4.27c-1.21 1.48-2 3.32-2 5.23 0 2.76 2.24 5.5 7 5.5s7-2.74 7-5.5c0-1.91-.79-3.75-2-5.23V7c0-2.76-2.24-5-5-5zm-2 4.5a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5zm4 0a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5zM12 10c1.38 0 2.5.67 2.5 1.5S13.38 13 12 13s-2.5-.67-2.5-1.5S10.62 10 12 10zm0 4.5c2.21 0 4 1.34 4 3s-1.79 3-4 3-4-1.34-4-3 1.79-3 4-3z" />
      </svg>
    );
  }
  return <Server size={size} className="platform-logo-icon is-generic" aria-hidden="true" />;
}

export interface BotPreviewMeta {
  lastText: string;
  updatedAt: number;
  unread: boolean;
  subtitle?: string;
  customName?: string;
  notifyEnabled?: boolean;
  voiceTone?: string;
  voiceSpeed?: string;
  voiceLang?: string;
  hindsightTopic?: string;
  scheduleCount?: number;
  modelOverride?: string;
}

export type BotScheduleRepeat =
  | 'once'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'statutoryWorkday'
  | 'statutoryHoliday';

export interface BotScheduleLatestRun {
  status: string;
  submissionStatus?: string;
  occurrence: number;
  finishedAt?: number;
}

export interface BotScheduleTask {
  /** Explicit skill dependencies; older saved tasks omit this (equivalent to []). */
  skills?: string[];
  id: string;
  revision: number;
  enabled: boolean;
  title: string;
  prompt?: string;
  repeat: BotScheduleRepeat;
  time: string;
  date?: string;
  weekday?: number;
  weekdays?: number[];
  monthDay?: number;
  alarmMode?: 'alarmClock' | 'exact';
  vibrate?: boolean;
  deleteAfterRun?: boolean;
  nextRunAt: number;
  latestRun?: BotScheduleLatestRun | null;
}

export interface BotScheduleState {
  tasks: BotScheduleTask[];
  exactAlarmGranted: boolean;
  schedulingError: string;
  timeZone: string;
  now: number;
}

export interface BotScheduleDraft {
  id?: string;
  revision?: number;
  title: string;
  prompt: string;
  repeat: BotScheduleRepeat;
  time: string;
  date?: string;
  weekdays: number[];
  monthDay: number;
  alarmMode: 'alarmClock' | 'exact';
  vibrate: boolean;
  deleteAfterRun: boolean;
}

export const WEEKDAY_SHORT_ZH = ['一', '二', '三', '四', '五', '六', '日']; // i18n-ok
export const WEEKDAY_SHORT_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export function formatScheduleRepeatLabel(
  task: Pick<BotScheduleTask, 'repeat' | 'weekday' | 'weekdays' | 'monthDay'>,
  t: (zh: string, en: string) => string,
): string {
  if (task.repeat === 'once') return t('单次执行', 'Once');
  if (task.repeat === 'daily') return t('每天', 'Every day');
  if (task.repeat === 'statutoryWorkday') return t('法定工作日', 'Workdays');
  if (task.repeat === 'statutoryHoliday') return t('法定节假日', 'Holidays');
  if (task.repeat === 'monthly') {
    const day = task.monthDay ?? 1;
    return t(`每月 ${day} 日`, `Day ${day} monthly`);
  }
  if (task.repeat === 'weekly') {
    const days = (task.weekdays && task.weekdays.length > 0 ? task.weekdays : [task.weekday ?? 1])
      .slice()
      .sort((a, b) => a - b);
    if (days.join(',') === '1,2,3,4,5') return t('周一至周五', 'Mon–Fri');
    if (days.join(',') === '6,7') return t('周六日', 'Weekends');
    if (days.length === 7) return t('每天', 'Every day');
    return t(`每周 ${days.map(d => WEEKDAY_SHORT_ZH[(d - 1) % 7]).join('、')}`,
      `Weekly ${days.map(d => WEEKDAY_SHORT_EN[(d - 1) % 7]).join(', ')}`);
  }
  return t('每天', 'Every day');
}

export function formatScheduleNextRun(
  nextRunAt: number,
  timeZone: string,
  t: (zh: string, en: string) => string,
  includeYear: boolean,
): string {
  if (!nextRunAt || nextRunAt <= 0) return t('未计划', 'Not scheduled');
  try {
    return new Intl.DateTimeFormat(t('zh-CN', 'en-US'), {
      timeZone: timeZone || undefined,
      year: includeYear ? 'numeric' : undefined,
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(nextRunAt);
  } catch {
    return new Date(nextRunAt).toLocaleString();
  }
}

/** Host 按轮同步受理状态；协议 lane 未补共享类型前本地只读可选字段。 */
export interface TurnAdmissionStatus {
  requestId: string;
  phase: 'queued' | 'checking' | 'synchronizing' | 'failed';
  source?: 'primary' | 'background';
  error?: { code: string; message: string };
}
export type TurnAdmissionCarrier = { admission?: TurnAdmissionStatus | null };

export interface ChatPending {
  botKey: string;
  scopeKey: string;
  requestId: string;
  text: string;
  /** 可选结构化内联文件引用（存在 centerFile 芯片时持久化）。 */
  bodyParts?: BodyPart[];
  /** 已上传图片附件 ID（有序）；图片-only 提交时 text 可为空。 */
  attachments?: string[];
  afterEntryId: number;
  submittedAt?: number;
  pendingId?: string;
  draft?: DesktopDraftEntry;
  admission?: TurnAdmissionStatus | null;
  phase: 'sending' | 'recovering' | 'accepted';
}
export interface ChatPendingEntry { pending: ChatPending; receipt?: HostSubmission & TurnAdmissionCarrier }

export function chatStorageKey(center: string, deviceId: string, botId: string): string {
  return `bot-chat-v1:${JSON.stringify([center, deviceId, botId])}`;
}
export function readChatPending(key: string): ChatPendingEntry | undefined {
  try {
    const entry = JSON.parse(localStorage.getItem(`${key}:pending`) || 'null') as ChatPendingEntry | null;
    if (!entry?.pending?.requestId || entry.pending.scopeKey !== key) return undefined;
    return { ...entry, pending: { ...entry.pending, phase: entry.receipt ? 'accepted' : 'recovering' } };
  } catch { return undefined; }
}
export function readChatDraft(key: string): string {
  try { return localStorage.getItem(`${key}:draft`) || ''; } catch { return ''; }
}
export function writeChatDraft(key: string, text: string): boolean {
  try { if (text) localStorage.setItem(`${key}:draft`, text); else localStorage.removeItem(`${key}:draft`); return true; }
  catch { return false; }
}

function flattenStoredBodyParts(parts: readonly BodyPart[]): string {
  return parts.map(part => (part.type === 'text' ? part.text : `@${part.nameAtInsert}`)).join('');
}

function parseStoredBodyParts(raw: unknown): BodyPart[] | null {
  if (!Array.isArray(raw)) return null;
  const out: BodyPart[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const part = item as Record<string, unknown>;
    if (part.type === 'text') {
      if (typeof part.text !== 'string') return null;
      if (part.text) out.push({ type: 'text', text: part.text });
    } else if (part.type === 'centerFile') {
      if (
        typeof part.libraryId !== 'string' || !part.libraryId ||
        typeof part.fileId !== 'string' || !part.fileId ||
        typeof part.nameAtInsert !== 'string' || !part.nameAtInsert
      ) {
        return null;
      }
      out.push({
        type: 'centerFile',
        libraryId: part.libraryId,
        fileId: part.fileId,
        nameAtInsert: part.nameAtInsert,
      });
    } else {
      return null;
    }
  }
  return out;
}

/** 读取本机结构化草稿片段；与旧纯文本键 `${key}:draft` 兼容，缺省或不一致时自动回退为纯文本片段。 */
export function readChatDraftBodyParts(key: string): BodyPart[] {
  const plain = readChatDraft(key);
  try {
    const raw = localStorage.getItem(`${key}:draft-parts`);
    if (raw) {
      const parsed = parseStoredBodyParts(JSON.parse(raw));
      if (parsed && parsed.some(part => part.type === 'centerFile') && flattenStoredBodyParts(parsed) === plain) {
        return parsed;
      }
    }
  } catch {
    // Ignore malformed stored bodyParts and fall back to plain text draft
  }
  return plain ? [{ type: 'text', text: plain }] : [];
}

/** 仅在存在 centerFile 芯片时写入 `${key}:draft-parts`，纯文本草稿保持旧存储格式不冗余写入。 */
export function writeChatDraftBodyParts(key: string, bodyParts: readonly BodyPart[] | undefined): boolean {
  try {
    const hasChips = Boolean(bodyParts?.some(part => part.type === 'centerFile'));
    if (hasChips && bodyParts) {
      localStorage.setItem(`${key}:draft-parts`, JSON.stringify(bodyParts));
    } else {
      localStorage.removeItem(`${key}:draft-parts`);
    }
    return true;
  } catch {
    return false;
  }
}

/** 原子同步写入纯文本投影与可选内联文件片段。 */
export function writeChatDraftContent(
  key: string,
  text: string,
  bodyParts?: readonly BodyPart[],
): boolean {
  const savedText = writeChatDraft(key, text);
  const savedParts = writeChatDraftBodyParts(key, bodyParts);
  return savedText && savedParts;
}

/** 去除 BodyPart[] 首尾空白文本（保留 centerFile 芯片与中间文本），保证展平后与 text.trim() 严格一致。 */
export function trimBodyParts(parts: readonly BodyPart[]): BodyPart[] {
  const merged: BodyPart[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (!part.text) continue;
      const prev = merged[merged.length - 1];
      if (prev && prev.type === 'text') {
        prev.text += part.text;
      } else {
        merged.push({ type: 'text', text: part.text });
      }
    } else if (part.type === 'centerFile') {
      merged.push({ ...part });
    }
  }
  while (merged.length > 0 && merged[0].type === 'text') {
    const trimmed = merged[0].text.trimStart();
    if (trimmed) {
      merged[0] = { type: 'text', text: trimmed };
      break;
    }
    merged.shift();
  }
  while (merged.length > 0 && merged[merged.length - 1].type === 'text') {
    const last = merged[merged.length - 1];
    if (last.type !== 'text') break;
    const trimmed = last.text.trimEnd();
    if (trimmed) {
      merged[merged.length - 1] = { type: 'text', text: trimmed };
      break;
    }
    merged.pop();
  }
  return merged;
}

/** 在保留既有 centerFile 芯片的前提下向 BodyPart[] 末尾追加文本（用于引用/语音/快捷回复追加）。 */
export function appendTextToBodyParts(
  parts: readonly BodyPart[],
  addition: string,
  separator = '\n',
): BodyPart[] {
  if (!addition) return parts.map(p => ({ ...p }));
  const base = parts.map(p => ({ ...p }));
  if (base.length === 0) return [{ type: 'text', text: addition }];
  const last = base[base.length - 1];
  if (last.type === 'text') {
    const trimmedEnd = last.text.trimEnd();
    if (!trimmedEnd && base.length === 1) {
      return [{ type: 'text', text: addition }];
    }
    last.text = trimmedEnd ? `${trimmedEnd}${separator}${addition}` : `${separator}${addition}`;
    return base;
  }
  base.push({ type: 'text', text: `${separator}${addition}` });
  return base;
}

/** 从末尾 text 片段剥离 Host 注入的图片路径行，同时保留所有 centerFile 芯片。 */
export function stripTrailingHostAttachmentLinesFromBodyParts(
  parts: readonly BodyPart[],
  stripper: (rawText: string) => string,
): BodyPart[] {
  if (parts.length === 0) return [];
  const copy = parts.map(p => ({ ...p }));
  const last = copy[copy.length - 1];
  if (last.type === 'text') {
    const stripped = stripper(last.text);
    if (stripped) {
      copy[copy.length - 1] = { type: 'text', text: stripped };
    } else {
      copy.pop();
    }
  }
  return copy;
}

/** 本机草稿附件引用只存 ImageAttachment 元数据；base64 绝不进 localStorage/pending。 */
export function readChatDraftAttachments(key: string): ImageAttachment[] {
  try {
    const raw = localStorage.getItem(`${key}:draft-attachments`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: ImageAttachment[] = [];
    for (const item of parsed) {
      const att = item as Record<string, unknown> | null;
      if (!att || typeof att.id !== 'string' || !att.id) continue;
      const mime = att.mimeType === 'image/jpeg' || att.mimeType === 'image/png' ? att.mimeType : 'image/jpeg';
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      out.push({
        id: att.id,
        name: typeof att.name === 'string' ? att.name : '',
        mimeType: mime,
        size: num(att.size),
        width: num(att.width),
        height: num(att.height),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function writeChatDraftAttachments(key: string, attachments: ImageAttachment[]): boolean {
  try {
    if (attachments.length) localStorage.setItem(`${key}:draft-attachments`, JSON.stringify(attachments));
    else localStorage.removeItem(`${key}:draft-attachments`);
    return true;
  } catch {
    return false;
  }
}

export function readBotMetaMap(): Record<string, BotPreviewMeta> {
  try {
    const raw = window.localStorage.getItem(BOT_META_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, BotPreviewMeta>) : {};
  } catch {
    return {};
  }
}

export function writeBotMetaMap(map: Record<string, BotPreviewMeta>): void {
  try {
    window.localStorage.setItem(BOT_META_CACHE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage errors
  }
}

export function readClearedMap(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(BOT_CLEAR_MAP_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

export function writeClearedMap(map: Record<string, number>): void {
  try {
    window.localStorage.setItem(BOT_CLEAR_MAP_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage errors
  }
}

export function readHasRemoteFlag(): boolean {
  try {
    return window.localStorage.getItem(REMOTE_PROFILES_FLAG_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeHasRemoteFlag(hasRemote: boolean): void {
  try {
    if (hasRemote) window.localStorage.setItem(REMOTE_PROFILES_FLAG_KEY, '1');
    else window.localStorage.removeItem(REMOTE_PROFILES_FLAG_KEY);
  } catch {
    // Ignore storage errors
  }
}

export type CachedRemoteBot = HostBot & { deviceName: string; platform?: string; description?: string; online?: boolean };

/** 本机 bot 列表读取的 scope：connectionEpoch+activeCenter 组合，每次变化都换新对象（同值 A→B→A 也是新引用）。 */
export interface LocalBotsScope { key: string; center: string }
export interface LocalBotsFlight { scope: LocalBotsScope; task: Promise<HostBot[]> }

export function readCachedRemoteBots(): CachedRemoteBot[] {
  try {
    const raw = window.localStorage.getItem(REMOTE_BOTS_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CachedRemoteBot[]) : [];
  } catch {
    return [];
  }
}

export function writeCachedRemoteBots(bots: CachedRemoteBot[]): void {
  try {
    window.localStorage.setItem(REMOTE_BOTS_CACHE_KEY, JSON.stringify(bots));
  } catch {
    // Ignore storage errors
  }
}

export function readCachedRemoteDevices(): DevicesDirectoryItem[] {
  try {
    const raw = window.localStorage.getItem(REMOTE_DEVICES_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as DevicesDirectoryItem[]) : [];
  } catch {
    return [];
  }
}

export function writeCachedRemoteDevices(devices: DevicesDirectoryItem[]): void {
  try {
    window.localStorage.setItem(REMOTE_DEVICES_CACHE_KEY, JSON.stringify(devices));
  } catch {
    // Ignore storage errors
  }
}

export function formatArchivedRemainingDays(archivedAt: string | null | undefined): number {
  if (!archivedAt) return 14;
  const archivedMs = Date.parse(archivedAt);
  if (!Number.isFinite(archivedMs)) return 14;
  const remainingMs = archivedMs + ARCHIVE_RETENTION_MS - Date.now();
  return Math.max(1, Math.ceil(remainingMs / (24 * 60 * 60 * 1000)));
}

export interface BotHistoryReadResult {
  items: Array<Record<string, unknown>>;
  clearedThroughEntryId?: number;
}

export function readClearedThroughEntryId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function maxResetEntryId(items: readonly Record<string, unknown>[]): number {
  let max = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object' || item.kind !== 'pi.reset') continue;
    const id = typeof item.id === 'number' ? item.id : Number(item.id);
    if (Number.isSafeInteger(id) && id > max) max = id;
  }
  return max;
}

export function isStaleLiveState(state: BotLiveState | null | undefined, cutoff: number): boolean {
  if (!state || cutoff <= 0) return false;
  const history = Array.isArray(state.history) ? state.history : [];
  if (history.some(item => item?.kind === 'pi.reset' && Number(item.id) >= cutoff)) return false;
  const lastId = typeof state.lastEntryId === 'number' && Number.isFinite(state.lastEntryId) ? state.lastEntryId : null;
  if (lastId !== null && lastId > cutoff) return false;
  return !history.some(item => Number(item.id) > cutoff);
}

export function filterHistoryAfterCutoff(
  items: readonly Record<string, unknown>[],
  cutoff: number,
): Array<Record<string, unknown>> {
  return items.filter(item => {
    if (item.kind === 'pi.reset') return false;
    if (cutoff <= 0) return true;
    const id = typeof item.id === 'number' ? item.id : Number(item.id);
    return Number.isFinite(id) && id > cutoff;
  });
}

export type ClearErrorKind = 'busy' | 'unknown' | 'definite';

export function classifyClearError(error: unknown): ClearErrorKind {
  if (!error || typeof error !== 'object') return 'unknown';
  const { code, outcome } = error as { code?: unknown; outcome?: unknown };
  const upperCode = typeof code === 'string' ? code.toUpperCase() : '';
  if ((upperCode === 'RUNTIME_BUSY' || upperCode === 'BUSY') && outcome !== 'unconfirmed' && outcome !== 'not-sent') return 'busy';
  if (outcome === 'not-sent' || outcome === 'responded') return 'definite';
  return 'unknown';
}

export function makeClearError(message: string, code: string, outcome: 'responded' | 'unconfirmed'): Error {
  const err = new Error(message) as Error & { code: string; outcome: 'responded' | 'unconfirmed' };
  err.code = code;
  err.outcome = outcome;
  return err;
}

export async function fetchBotHistoryPages(
  fetchPage: (cursor: Record<string, unknown> | null, limit: number, chunked: boolean) => Promise<HostHistoryPage | null>,
): Promise<BotHistoryReadResult | null> {
  // 跨页或分片期间服务端 reset 边界变化时丢弃半截结果并从头重读。
  for (let attempt = 0; attempt < 4; attempt++) {
    const all: Array<Record<string, unknown>> = [];
    let cursor: Record<string, unknown> | null = null;
    let hasEpoch = false;
    let passEpoch: number | undefined;
    let restart = false;
    const trackedFetchPage: typeof fetchPage = async (pageCursor, limit, chunked) => {
      const rawPage = await fetchPage(pageCursor, limit, chunked);
      if (!rawPage) return null;
      const pageCleared = readClearedThroughEntryId(
        (rawPage as { clearedThroughEntryId?: unknown }).clearedThroughEntryId,
      );
      if (!hasEpoch) {
        hasEpoch = true;
        passEpoch = pageCleared;
      } else if (pageCleared !== passEpoch) {
        restart = true;
        return null;
      }
      return rawPage;
    };
    try {
      for (;;) {
        const page = await readHistoryPage(trackedFetchPage, cursor, 200);
        if (restart) break;
        // fetchPage 返回 null 表示本次读取已失效（scope 切换/请求作废）：丢弃已读部分页。
        if (!page) return null;
        const pageCleared = readClearedThroughEntryId(
          (page as { clearedThroughEntryId?: unknown }).clearedThroughEntryId,
        );
        if (pageCleared !== undefined && pageCleared !== passEpoch) {
          restart = true;
          break;
        }
        const items = array<Record<string, unknown>>(page.items);
        if (items.length > 0) all.push(...items);
        const next = page.nextCursor;
        if (!next || typeof next !== 'object' || Array.isArray(next) || items.length === 0) break;
        cursor = next as Record<string, unknown>;
      }
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (attempt < 3 && (code === 'HISTORY_EPOCH_CHANGED' || (cursor !== null && code === 'INVALID_ARGUMENT'))) {
        continue;
      }
      throw error;
    }
    if (restart) continue;
    const observedReset = maxResetEntryId(all);
    const effectiveCutoff = observedReset > 0
      ? Math.max(passEpoch ?? 0, observedReset)
      : passEpoch;
    return {
      items: filterHistoryAfterCutoff(all, effectiveCutoff ?? 0),
      ...(effectiveCutoff !== undefined ? { clearedThroughEntryId: effectiveCutoff } : {}),
    };
  }
  throw new Error('History reset epoch kept changing during read');
}

export function mergeHistory(previous: Array<Record<string, unknown>>, next: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const items = new Map(previous.map(item => [String(item.id), item]));
  for (const item of next) items.set(String(item.id), item);
  return [...items.values()];
}

/** 同 scope+同代际的并发全量历史读取共用一个 flight；代际不符不共享（A→B→A、/clear、
    连接代际变化都不复用旧读）。fresh() 在每页边界判废：scope 被更新 flight 顶掉或代际失效
    时返回 null，读随之丢弃已读部分页，绝不回半截数据。 */
export function sharedHistoryRead<T = BotHistoryReadResult>(
  flights: Map<string, { epoch: number; task: Promise<T | null> }>,
  scopeKey: string,
  epochRef: { current: number },
  current: () => boolean,
  read: (fresh: () => boolean) => Promise<T | null>,
): Promise<T | null> {
  const epoch = epochRef.current;
  const existing = flights.get(scopeKey);
  if (existing && existing.epoch === epoch) return existing.task;
  const rec = { epoch, task: Promise.resolve(null) as Promise<T | null> };
  const fresh = () => epochRef.current === epoch && current() && flights.get(scopeKey) === rec;
  rec.task = Promise.resolve().then(() => read(fresh)).then(result => fresh() ? result : null).finally(() => {
    if (flights.get(scopeKey) === rec) flights.delete(scopeKey);
  });
  flights.set(scopeKey, rec);
  return rec.task;
}

export function maxHistoryEntryId(items: readonly Record<string, unknown>[]): number {
  let max = 0;
  for (const item of items) {
    const id = typeof item.id === 'number' ? item.id : Number(item.id);
    if (Number.isFinite(id) && id > max) max = id;
  }
  return max;
}

// 聊天 slash 命令：只有 /clear 与 /compact；执行全部走后端控制方法，不经过模型 submit。
export function formatToolStepDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe}ms`;
  if (safe < 10_000) {
    const sec = Math.round(safe / 100) / 10;
    return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`;
  }
  const totalSec = Math.round(safe / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${mins}m`;
}

export function renderToolStepIcon(status: ChatToolCallItem['status']) {
  if (status === 'running') {
    return (
      <svg viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeOpacity="0.24" strokeWidth="1.75" />
        <path d="M8 2.25A5.75 5.75 0 0 1 13.75 8" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
      </svg>
    );
  }
  if (status === 'error') {
    return (
      <svg viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.6" />
        <path d="M8 5v3.5M8 11h.01" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" fill="none">
      <path
        d="M3.75 8.25 6.6 11.1 12.25 5.25"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function extractSmartArgEntries(
  toolName: string,
  args?: Record<string, unknown>,
): Array<{ label: string; value: string; mono?: boolean }> {
  if (!args) return [];
  const lower = toolName.toLowerCase();
  const entries: Array<{ label: string; value: string; mono?: boolean }> = [];
  const addStr = (key: string, label: string, mono = true) => {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      entries.push({ label, value: val.trim(), mono });
    }
  };

  if (lower === 'bash' || lower.endsWith('_bash') || lower === 'shell' || lower === 'exec') {
    addStr('command', '$');
    addStr('cmd', '$');
    if (typeof args.timeout === 'number') {
      entries.push({ label: 'timeout', value: `${args.timeout}s`, mono: true });
    }
    return entries;
  }

  if (lower === 'read' || lower === 'write' || lower === 'edit' || lower === 'lsp_fix') {
    addStr('path', 'path');
    addStr('file_path', 'path');
    addStr('filePath', 'path');
    if (typeof args.offset === 'number' || typeof args.limit === 'number') {
      const range = [
        typeof args.offset === 'number' ? `offset=${args.offset}` : '',
        typeof args.limit === 'number' ? `limit=${args.limit}` : '',
      ]
        .filter(Boolean)
        .join(', ');
      if (range) entries.push({ label: 'range', value: range, mono: true });
    }
    if (Array.isArray(args.edits)) {
      entries.push({ label: 'edits', value: `${args.edits.length} block(s)`, mono: true });
    }
    return entries;
  }

  if (lower === 'grep' || lower === 'find' || lower === 'ls' || lower === 'search') {
    addStr('pattern', 'pattern');
    addStr('query', 'query');
    addStr('path', 'path');
    addStr('glob', 'glob');
    return entries;
  }

  if (lower === 'codemode') {
    addStr('code', 'script');
    return entries;
  }

  for (const [k, v] of Object.entries(args)) {
    if (entries.length >= 4) break;
    if (typeof v === 'string' && v.trim()) {
      entries.push({ label: k, value: v.trim(), mono: true });
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      entries.push({ label: k, value: String(v), mono: true });
    }
  }
  return entries;
}

export function TurnToolCallsSection({
  tools,
  t,
  collapseOutput,
  presentationOnly = false,
  autoExpandSendTo = true,
  ...cardProps
}: Omit<ToolCallCardProps, 'tool'> & {
  tools: ChatToolCallItem[];
  t: (zh: string, en: string) => string;
}) {
  const hasVisibleSendTo = (item: ChatToolCallItem): boolean => {
    if (
      item.name === 'send_to' &&
      (item.sendTo?.scopeKind === 'dm' ||
        cardProps.insideBotDmTurn === true ||
        Boolean(
          item.sendTo &&
            (item.sendTo.text || item.sendTo.silentPass || (item.sendTo.fileCount && item.sendTo.fileCount > 0)),
        ))
    ) {
      return true;
    }
    return Boolean(item.children?.some(hasVisibleSendTo));
  };
  const hasPresentationOrSendTo =
    tools.some(
      tool =>
        Boolean(readToolPresentation(tool.presentation)) ||
        (autoExpandSendTo && hasVisibleSendTo(tool)),
    ) || pendingToolPrompts(tools).length > 0;
  const shouldAggregate = !presentationOnly && (tools.length >= 3 || (collapseOutput && !hasPresentationOrSendTo));
  // 初始展开态与自动展开均在渲染期同步推导，不再使用 post-paint useEffect；
  // 用户手动点击分组标题后锁定其选择，后续工具追加或完成不再自动覆盖。
  const [initialOpen] = useState<boolean>(() => !collapseOutput || hasPresentationOrSendTo);
  const [userGroupOpen, setUserGroupOpen] = useState<boolean | null>(null);
  const [autoExpanded, setAutoExpanded] = useState<boolean>(hasPresentationOrSendTo);
  if (hasPresentationOrSendTo && !autoExpanded && userGroupOpen === null) {
    setAutoExpanded(true);
  }
  const groupOpen = userGroupOpen ?? (initialOpen || autoExpanded);
  const showCards = !shouldAggregate || groupOpen;

  const renderCards = () => tools.map(tool => (
    <ToolCallCard
      key={tool.id}
      tool={tool}
      collapseOutput={collapseOutput}
      presentationOnly={presentationOnly}
      autoExpandSendTo={autoExpandSendTo}
      {...cardProps}
    />
  ));

  const totalDurationMs = shouldAggregate
    ? tools.reduce(
        (sum, item) => sum + (typeof item.durationMs === 'number' && item.durationMs > 0 ? item.durationMs : 0),
        0,
      )
    : 0;
  const runningTool = shouldAggregate ? tools.find(item => item.status === 'running') : undefined;
  const errorCount = shouldAggregate ? tools.filter(item => item.status === 'error').length : 0;
  const showGroupError = errorCount > 0 && (!collapseOutput || groupOpen);

  const groupTitle = !shouldAggregate
    ? ''
    : runningTool
      ? tools.length === 1
        ? t(`正在调用 ${runningTool.name}`, `Running ${runningTool.name}`)
        : t(`正在调用 ${runningTool.name} (${tools.length} 个工具)`, `Running ${runningTool.name} (${tools.length} tools)`)
      : tools.length === 1
        ? t(`已调用 ${tools[0].name}`, `Used ${tools[0].name}`)
        : t(`已使用 ${tools.length} 个工具`, `Used ${tools.length} tools`);

  // 1-2 个工具与 3+ 工具始终共用同一个 .bot-chat-tools-group 根与 tools-list 容器，
  // 仅按 shouldAggregate 显隐分组标题，避免 2→3 工具切换父节点导致已有 ToolCallCard 重挂。
  return (
    <div className={`bot-chat-tools-group${shouldAggregate ? ' is-aggregated' : ''}`}>
      {shouldAggregate ? (
        <button
          key="group-bar"
          type="button"
          className={`bot-chat-tools-group-bar${runningTool ? ' is-running' : showGroupError ? ' is-error' : ''}`}
          aria-expanded={groupOpen}
          onClick={() => setUserGroupOpen(!groupOpen)}
        >
          <span className="bot-tool-step-icon" aria-hidden="true">
            {renderToolStepIcon(runningTool ? 'running' : showGroupError ? 'error' : 'done')}
          </span>
          <span className="bot-tools-group-title">{groupTitle}</span>
          {totalDurationMs > 0 && !runningTool ? (
            <span className="bot-tools-group-meta">
              {t(`耗时 ${formatToolStepDuration(totalDurationMs)}`, formatToolStepDuration(totalDurationMs))}
            </span>
          ) : null}
          {showGroupError ? (
            <span className="bot-tools-group-error">
              {t(`${errorCount} 失败`, `${errorCount} failed`)}
            </span>
          ) : null}
          <ChevronDown size={14} className={`bot-tool-step-chevron${groupOpen ? ' is-open' : ''}`} aria-hidden="true" />
        </button>
      ) : null}

      {showCards ? (
        <div
          key="tools-list"
          className={`bot-chat-tools${shouldAggregate ? ' is-grouped' : ''}`}
          role={presentationOnly ? undefined : 'list'}
          aria-label={presentationOnly ? undefined : t('工具调用', 'Tool calls')}
        >
          {renderCards()}
        </div>
      ) : null}
    </div>
  );
}

export const SLASH_COMMANDS = [
  { name: '/clear', zh: '清空当前对话并重置模型上下文', en: 'Clear history and reset model context' }, // i18n-ok
  { name: '/compact', zh: '压缩较早的上下文', en: 'Compact earlier context' }, // i18n-ok
] as const;
export type SlashCommandName = (typeof SLASH_COMMANDS)[number]['name'];

export function slashMatches(text: string) {
  return text.startsWith('/') && !/\s/.test(text)
    ? SLASH_COMMANDS.filter(command => command.name.startsWith(text))
    : [];
}

export function parseSlashCommand(text: string): SlashCommandName | undefined {
  const trimmed = text.trim();
  return SLASH_COMMANDS.find(command => command.name === trimmed)?.name;
}

/**
 * 两处输入框共用的 slash 补全：仅整段输入为 / 或命令前缀时出现，按前缀筛选；↑↓ 选择，Tab/点击只补全，
 * Enter 在未完整匹配时补全、已输入完整命令时执行，Esc 隐藏至输入再次变化；Shift+Enter 与 IME 不触发。
 * 补全只写调用方给的现有草稿路径。
 */
export function useSlashAutocomplete({ text, disabled, onText, onRun }: {
  text: string;
  disabled: boolean;
  onText(text: string): void;
  onRun(command: SlashCommandName): void;
}) {
  const listboxId = useId();
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const matches = slashMatches(text);
  const open = !disabled && matches.length > 0 && dismissed !== text;
  const activeIndex = Math.min(active, Math.max(0, matches.length - 1));
  // 输入一变就清掉 Esc 的隐藏标记与选中项：/ → Esc → /c → / 应重新展开。
  useEffect(() => { setActive(0); setDismissed(null); }, [text]);
  const choose = (index: number) => {
    const command = matches[index];
    if (command) onText(command.name);
  };
  // true 表示已消费该按键，调用方不再执行原有发送逻辑。
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>): boolean => {
    if (!open || event.nativeEvent.isComposing || event.keyCode === 229) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(previous => (previous + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setDismissed(text);
      return true;
    }
    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault();
      choose(activeIndex);
      return true;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (matches.some(command => command.name === text)) onRun(text as SlashCommandName);
      else choose(activeIndex);
      return true;
    }
    return false;
  };
  const textareaProps = {
    'aria-autocomplete': 'list' as const,
    'aria-controls': open ? listboxId : undefined,
    'aria-expanded': open,
    'aria-activedescendant': open ? `${listboxId}-${activeIndex}` : undefined,
  };
  const optionProps = (index: number) => ({
    id: `${listboxId}-${index}`,
    role: 'option' as const,
    'aria-selected': index === activeIndex,
    // 不抢 textarea 焦点：点击补全后输入框仍保持聚焦。
    onMouseDown: (event: React.MouseEvent) => event.preventDefault(),
    onClick: () => choose(index),
    onMouseEnter: () => setActive(index),
  });
  return { open, matches, activeIndex, listboxId, textareaProps, optionProps, onKeyDown };
}

export const soulBytes = (text: string): number => {
  try {
    return new TextEncoder().encode(text).length;
  } catch {
    return text.length;
  }
};

export function parseBotSoul(value: unknown): BotSoul | undefined {
  const raw = record(value);
  return typeof raw.botId === 'string' &&
    typeof raw.path === 'string' &&
    typeof raw.revision === 'string' &&
    typeof raw.text === 'string'
    ? { botId: raw.botId, path: raw.path, revision: raw.revision, text: raw.text }
    : undefined;
}

