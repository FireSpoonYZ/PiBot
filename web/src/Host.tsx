import { createBotOwner, readCreateBotAttempt } from './hub/createBotAttempt';
import { sameBrokerSession, sameBrokerTarget } from './connection/identity.ts';
import { confirmFoundCreateBot } from './connection/pendingRecords.ts';
import {
  buildScheduleSaveAction,
  hasScheduleDraftChanges,
  loadScheduleEditDetail,
  scheduleValidationMessage,
  type ScheduleDeleteTarget,
} from './scheduleEditing.ts';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { canAdvanceComposerSubmission, composerReceiptIdentityCurrent, matchesAwaitingAdmission, matchesComposerSubmission, matchesSubmissionOwner } from './connection/composerReceipt.ts';
import { selectActiveLiveTool } from './liveToolActivity';
import {
  Archive,
  ClipboardCheck,
  Clock,
  Copy,
  FolderOpen,
  LayoutDashboard,
  MessageSquare,
  PanelLeft,
  Pencil,
  Pin,
  PinOff,
  Quote,
  RotateCcw,
  Settings,
  Trash2,
  User,
  Users,
} from 'lucide-react';
import {
  BotHost,
  createMobileFilesTransport,
  type AbortBotResult,
  type BotSoul,
  type HostBot,
  type HostFrameEvent,
  type HostLiveFrame,
  type HostSnapshot,
  type HostSubmission,
  type HostVoiceEvent,
  type TurnDeliveryMode,
  type WithdrawQueuedResult,
} from './native';
import { mobileClientRequest, mobileHaptic, mobileLocalRequest, onMobileStreamFailure } from './native/tauri-host';
import { ActiveCenter, isPermanentCenterError, useCenterConnection } from './native/CenterGate';
import { isQueueRecallEditorCurrent, mergeRecalledParts, recallQueuedSnapshot, stopWithQueueRecall, type CaptureRemoteQueueEditor, type QueueRecallEditor, type QueueRecallItem, type QueueRecallMode } from './queuedRecall';
import { createDesktopBotDirectoryChangeFeed } from '../../desktop/web/src/botDirectoryFeed';
import {
  createBotDirectorySyncScheduler,
  mergeBotDirectoryEntries,
  type BotDirectoryChangeFeed,
  type BotDirectorySyncOutcome,
  type BotDirectorySyncScheduler,
} from '../../desktop/web/src/botDirectorySync';
import { createDesktopTaskChangeFeed } from '../../desktop/web/src/taskChangeFeed';
import { targetApi } from '../../desktop/web/src/targetApi';
import type { MemberApiResolver, RoomApiResolver } from './connection/scope-api.ts';
import {
  ConversationContextMenu,
  conversationTitle,
  isScopeLiveRevokedError,
  readInitialCenterPartitionKey,
  useScopeConversations,
  writeActiveCenterUrlCache,
  type ScopeConversation,
  type ScopeConversationSource,
} from './gbot-ui';
import { useChatPins } from './gbot-ui/chatPins';
import {
  freezeGroupCreateAttempt,
  groupCreateInput,
  pickGroupAuthorityDeviceId,
  prepareGroupCreateDraft,
  toggleGroupMember,
  type FrozenGroupCreateAttempt,
} from './gbot-ui/groupCreate';
import { useCreateAttempts, useCreateBotAttempts } from './gbot-ui/useCreateAttempts';
import { describeCreateFailure, dispatchCreate } from './connection/createOutcome';
import { useConversationUnread } from './gbot-ui/useConversationUnread';
import { jumpToUnread, useVisibleReply } from './gbot-ui/useVisibleReply';
import type { MessageMember } from '../../host-core/index.js';
import { createLocalScopeReadApi } from './local-scope-api';
import './bot-communications-mobile.css';
import type { BodyPart, BotAvatar, CenterFileRecord } from '../../center-contract/index.js';
import { GOOGLE_APPROVAL_ACTION } from '../../center-contract/google-workspace.js';
import type { DesktopIdentity, DesktopPanelApi } from './connection/types.ts';
import type { DesktopUiProfile, CenterModelPicker } from '../../host-core/desktop-client.js';
import type {
  BotBoardSnapshot,
  BotLiveState,
  ClearHistoryResult,
  CompactResult,
  ContextStatus,
  DevicesDirectoryItem,
  ImageAttachment,
  RemoteControlMethodMap,
  ScopeInfo,
  ShowerTarget,
} from '../../host-core/index.js';
import { BotScreenPanel, type ShowerCall } from './BotScreenPanel';
import BotBrowserPanel from './bot-browser/BotBrowserPanel';
import { createAndroidNativePresenter } from './bot-browser/androidNativePresenter';
import { createBrowserFrameSubscriber } from './bot-browser/relayStream';
import type { BotBrowserControlCall, GoogleChatCardContext } from './google/types';
import { BotBoard } from './BotBoard';
import { botBoardKey, useBotBoard, useMarkViewedBoardResult, type BotBoardTarget } from './useBotBoard';
import { CapabilitiesPage } from './bot-settings/CapabilitiesPage';
import { formatBotModelSummary, type BotModelDisplayInput } from './bot-settings/modelDisplay';
import { createBrokerCenterTransport } from './center-admin';
import { copyToClipboard } from './center-admin/primitives';
import {
  FilesPanel,
  flattenBodyParts,
  hasCenterFileRefs,
  mergeBodyPartsList,
  normalizeBodyParts,
  plainTextToBodyParts,
  type CenterFilesTransport,
  type FileMentionEditorHandle,
} from './center-files';
import { VaultPanel, type VaultCall } from './vault/VaultPanel';
import type { SkillReviewCall } from './learning/SkillReviewPanel';
import {
  GROK_AVATAR_PRESETS,
  JARVIS_AVATAR_PRESET,
  resolveBotAvatarPreset,
  type GrokAvatarPreset,
} from './GrokBotAvatar';
import { botAvatarKey, initializeBotAvatar, saveCentralBotAvatar, syncBotAvatarConfigs } from './botAvatarSync';
import { applyBotPresetAfterCreate, formatPresetApplyWarning, initialBotModelPatch, initialBotSoul, type BotPresetItem } from './botPresets';
import {
  canSteerBotActivity,
  canStopBotActivity,
  isBotActivityBusy,
  historyEditAvailability,
  isBotPreLlmPhase,
  resolveBotActivity,
  resolveComposerActionKind,
  shouldShowComposerStop,
  type BotActivity,
} from './botActivity';
import { useBotStopConfirmation } from './useBotStopConfirmation';
import {
  chatTurnsWithoutBotDm,
  chatTurnsWithoutToolOutput,
  isBotDmSendToTool,
  isHiddenLiveChannel,
  matchesScopedLiveBinding,
  mergePrimaryHistoryEntries,
  parseHistoryEntries,
  resolveActiveTurnStartedAt,
  resolveAssistantCopyText,
  type ChatTurn,
  type ScopedLiveBinding,
  type ScopedLiveState,
} from './chatTurnModel';
import {
  dedupeAttachmentMetas,
  isEditablePrimaryUserTurn,
  mergeQueuedStripItems,
  submitAdmissionRetry,
  type UnifiedQueuedStripItem,
} from './composerFlowControl';
import { canDispatchPrimaryChatSlash, preparePrimaryChatSend } from './composer-enhancements/primaryChatSend';
import type { QuoteReplyItem } from './ComposerFlowStrips';
import {
  createPastedTextAttachment,
  type PastedTextAttachment,
} from './composer-enhancements';
import type { GoogleApprovalSubmitPayload, QuestionnaireSubmitPayload, VaultUnlockSubmitPayload } from './ToolPresentation';
import {
  IMAGE_MAX_COUNT,
  IMAGE_MAX_TOTAL_BYTES,
  ImagePickError,
  attachmentFileName,
  attachmentIdOf,
  normalizeImageFile,
  pickImagesFromInput,
  type AttachmentFetcher,
  type ImageAttachmentData,
  type PickedImageSource,
} from './imageAttachments';
import {
  ErrorNotice,
  array,
  errorText,
  record,
  splitErrorCode,
  useAction,
  useCollapseBotDm,
  useCollapseToolOutput,
  useHideBotDm,
  useHideToolOutput,
  useText,
} from './ui';
import { deleteBotAndVerify, formatActionableDirectoryError, hasAntigravityHistory, isDefiniteSendFailure, isRemoteBotOnline } from './botOperations';
import {
  useGlobalTasks,
  TaskBoardView,
  isTaskWaitingForBot,
  resolveBotChatTaskContext,
  type GlobalTask,
  type TaskBotOption,
  type TaskChangeFeed,
  type TaskTransportFn,
} from './tasks';
import {
  uuid,
  SOUL_MAX_BYTES,
  RoomDeleteAttempt,
  RoomDeleteModalState,
  BotConfirmModalState,
  UnifiedBotItem,
  BotPreviewMeta,
  BotScheduleTask,
  BotScheduleState,
  BotScheduleDraft,
  TurnAdmissionCarrier,
  appendTextToBodyParts,
  chatPendingOwnerKey,
  chatPendingSlotKey,
  chatStorageKey,
  readChatPending,
  writeChatPending,
  removeChatPending,
  type ChatPendingBotOwner,
  trimBodyParts,
  readBotMetaMap,
  writeBotMetaMap,
  readClearedMap,
  writeClearedMap,
  readHasRemoteFlag,
  writeHasRemoteFlag,
  CachedRemoteBot,
  LocalBotsScope,
  LocalBotsFlight,
  readCachedRemoteBots,
  writeCachedRemoteBots,
  readCachedRemoteDevices,
  writeCachedRemoteDevices,
  BotHistoryReadResult,
  type BotHistorySource,
  isStaleLiveState,
  maxResetEntryId,
  filterHistoryAfterCutoff,
  classifyClearError,
  makeClearError,
  readBotHistory,
  sharedHistoryRead,
  maxHistoryEntryId,
  SlashCommandName,
  useSlashAutocomplete,
  soulBytes,
  parseBotSoul,
} from './hub/shared';
import { SettingsSheet } from './bot-settings/primitives';
import { CLIENT_UPDATE_OPEN_EVENT } from './ClientUpdate';
import { ShellUpdateBanner, useHasShellUpdate } from './components/ShellUpdateBanner';
import './hub/schedules.css';
import { ActionSheet, Button, ConfirmDialog, Dialog, type ActionSheetItem } from './components/ui';
import { hasOpenOverlay } from './components/ui/overlayStack';
import { isExitRootScreen, parseHashToRootEntry, useScreenStack, type RootScreen } from './hub/useScreenStack';
import { decideChatAutoScroll, hasIncomingChatContent, type ChatScrollMetrics } from './hub/chatScrollLogic';
import { useConnectionPhase, useConnectionPhaseContext, type ConnectionPhase } from './connection';
import { useNotice } from './notice';
import { isScrollNearBottom, useStickToBottom } from './layout';
import {
  useIsCoarsePointer,
  type ActiveEditingTurn,
  type BubbleActionTurnState,
  type CenterAdminTab,
  type ChatPending,
  type ChatPendingEntry,
  type ChatScrollAnchor,
  type HubSettingsPage,
  type MobileBotItem,
  type MobileHubScreen,
  type PendingTaskChatAction,
  type PendingTaskChatActionInput,
} from './screens/types';
import { MobileModelSettingsHost } from './screens/MobileModelSettingsHost';
import { HubSettingsView, SettingsCenterAdminScreen } from './screens/SettingsScreen';
import { HubScreen } from './screens/HubScreen';
import { CreateBotScreen, CreateGroupScreen } from './screens/CreateScreens';
import {
  BotAvatarScreen,
  BotProfileManageScreen,
  BotProfileScreen,
  BotSchedulesScreen,
  BotSoulScreen,
} from './screens/BotProfileScreens';
import {
  ArchivedBotsScreen,
  BotSkillsScreen,
  ScopesSubpageScreen,
} from './screens/LibraryScreens';
import { ChatScreen } from './screens/ChatScreen';

const CACHED_LOCAL_DEVICE_ID_KEY = 'e-launcher:cached-local-device-id-v1';
const BOT_BOARD_WARNING_NOTICE_ID = 'bot-board-warning';
const HOST_SHORT_HIDDEN_SKIP_MS = 3000;
const HOST_FOREGROUND_DEBOUNCE_MS = 150;

interface ChatComposerOwner {
  botKey: string;
  scopeKey: string;
  accountKey: string;
  conversationId?: string;
  draftKey: string;
}

interface LocalChatDraft {
  text: string;
  bodyParts: BodyPart[];
  attachments: ImageAttachment[];
  pastedTexts: PastedTextAttachment[];
  nextPaste: number;
  quote: QuoteReplyItem | null;
}

function rememberChatValue<T>(cache: Map<string, T>, key: string, value: T) {
  if (!key) return;
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > 24) cache.delete(cache.keys().next().value!);
}

function accessRevoked(error: unknown): boolean {
  const { code } = splitErrorCode(error);
  return isScopeLiveRevokedError({ code }) || code === 'PERMISSION_DENIED' ||
    (code !== 'INVALID_ARGUMENT' && isPermanentCenterError(error));
}

function retryDelay(failures: number): number {
  return Math.min(30_000, 2_000 * 2 ** Math.min(4, failures - 1));
}

function botActivityTime(bot: UnifiedBotItem): number {
  return Date.parse(bot.lastActivityAt ?? '') || 0;
}

function readCachedLocalDeviceId(): string {
  try {
    return localStorage.getItem(CACHED_LOCAL_DEVICE_ID_KEY)?.trim() || '';
  } catch {
    return '';
  }
}

function writeCachedLocalDeviceId(deviceId: string | undefined): void {
  const trimmed = deviceId?.trim() || '';
  if (!trimmed) return;
  try {
    localStorage.setItem(CACHED_LOCAL_DEVICE_ID_KEY, trimmed);
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function readFallbackCenterClientDeviceId(): string {
  try {
    return localStorage.getItem('center-client-device-id')?.trim() || '';
  } catch {
    return '';
  }
}

function captureChatScrollAnchor(el: HTMLElement | null): ChatScrollAnchor | null {
  if (!el || el.clientHeight <= 0) return null;
  if (isScrollNearBottom(el.scrollHeight, el.scrollTop, el.clientHeight)) {
    return { atBottom: true };
  }
  const containerRect = el.getBoundingClientRect();
  const turns = el.querySelectorAll<HTMLElement>('[data-turn-id]');
  for (const node of turns) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom > containerRect.top + 1) {
      const turnId = node.getAttribute('data-turn-id') || '';
      if (turnId) {
        return {
          atBottom: false,
          turnId,
          offsetTop: rect.top - containerRect.top,
          scrollTop: el.scrollTop,
        };
      }
    }
  }
  return { atBottom: false, scrollTop: el.scrollTop };
}

function restoreChatScrollAnchor(el: HTMLElement, anchor: ChatScrollAnchor): boolean {
  if (anchor.atBottom) {
    el.scrollTop = el.scrollHeight;
    return true;
  }
  if (anchor.turnId) {
    const turns = el.querySelectorAll<HTMLElement>('[data-turn-id]');
    for (const node of turns) {
      if (node.getAttribute('data-turn-id') === anchor.turnId) {
        const containerRect = el.getBoundingClientRect();
        const rect = node.getBoundingClientRect();
        const delta = (rect.top - containerRect.top) - (anchor.offsetTop ?? 0);
        el.scrollTop = Math.max(0, el.scrollTop + delta);
        return isScrollNearBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
      }
    }
  }
  el.scrollTop = Math.max(0, anchor.scrollTop);
  return isScrollNearBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
}

function buildScopedLiveBinding(
  bot: UnifiedBotItem | null | undefined,
  scopeKey: string,
  localDeviceId: string,
  connectionEpoch: number,
): ScopedLiveBinding | null {
  if (!bot?.primaryConversationId) return null;
  const resolvedLocalDeviceId = localDeviceId || bot.deviceId || '';
  const transportKey = bot.hostKind === 'local'
    ? `local:${connectionEpoch}:${resolvedLocalDeviceId}`
    : `remote:${bot.remoteIdentity?.profileId ?? ''}:${bot.remoteIdentity?.generation ?? ''}:${bot.remoteIdentity?.kind ?? ''}`;
  return {
    scopeKey,
    botKey: bot.key,
    conversationId: bot.primaryConversationId,
    transportKey,
  };
}

const BOT_SCOPED_SCREENS: ReadonlySet<MobileHubScreen> = new Set([
  'chat',
  'bot-profile',
  'bot-profile-manage',
  'bot-edit',
  'bot-avatar',
  'bot-soul',
  'bot-skills',
  'bot-schedules',
  'bot-screen',
  'bot-browser',
]);

const CREATE_AVATAR_DRAFT_KEY = '__create__';

function isLocalAndroidBot(
  bot: Pick<UnifiedBotItem, 'hostKind' | 'platform'> | null | undefined,
): boolean {
  return Boolean(bot && (bot.hostKind === 'local' || bot.platform?.toLowerCase() === 'android'));
}

export interface HostPageProps {
  /** Called when hardware/gesture Back reaches a root screen (e.g. mobileHide() on Android). */
  onBack?(): void;
  /** Retained for HostPageProps compatibility with mobile shell callers. */
  persistentPending?: boolean;
  connectionEpoch?: number;
  active?: boolean;
  /** Optional remote client factory injected by Tauri mobile shell. */
  getOrCreateRemoteClient?(): { api: DesktopPanelApi; invalidate(): void; dispose(): void };
  /** Check/recover the existing connection before a user-requested directory refresh. */
  onRefreshConnection?(): Promise<void>;
  /** Optional callback to open Android system settings. */
  onOpenSystemSettings?(): void;
}

export function HostPage({
  onBack,
  connectionEpoch = 0,
  active = true,
  getOrCreateRemoteClient,
  onRefreshConnection,
  onOpenSystemSettings,
}: HostPageProps = {}) {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const t = useText();
  const tRef = useRef(t);
  tRef.current = t;
  const { notify, dismiss } = useNotice();
  const shellConnPhase = useConnectionPhaseContext();
  const [hideToolOutput] = useHideToolOutput();
  const [collapseToolOutput] = useCollapseToolOutput();
  const [hideBotDm] = useHideBotDm();
  const [collapseBotDm] = useCollapseBotDm();
  const action = useAction();
  const activeCenter = useContext(ActiveCenter);
  const centerConn = useCenterConnection();
  const centerConnectionRef = useRef(centerConn);
  centerConnectionRef.current = centerConn;

  // Unified full screen-stack navigation (root screens: hub / files / tasks / board / settings)
  const nav = useScreenStack<MobileHubScreen>(
    typeof window !== 'undefined'
      ? (() => {
          const hash = window.location.hash.replace(/^#/, '');
          if (hash === '/files' || hash.startsWith('/files/')) {
            return { screen: 'files' as const };
          }
          return parseHashToRootEntry(window.location.hash);
        })()
      : { screen: 'hub' },
    { syncHash: active },
  );
  // Stable bridge so earlier effects/callbacks always route through popScreen().
  const popScreenRef = useRef<() => boolean>(() => false);
  const popCurrentScreen = useCallback((): boolean => popScreenRef.current(), []);
  const screen = nav.current.screen;
  const settingsPage: HubSettingsPage =
    nav.current.screen === 'settings' ? (nav.current.settingsPage ?? 'overview') : 'overview';
  const [centerAdminTab, setCenterAdminTab] = useState<CenterAdminTab>('providers');
  const coarsePointer = useIsCoarsePointer();
  const [primaryBackNotice, setPrimaryBackNotice] = useState<{ text: string; seq: number } | null>(null);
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
  const [taskReturnId, setTaskReturnId] = useState<string | null>(null);
  const [taskBannerBusy, setTaskBannerBusy] = useState(false);
  const [taskBoardNotice, setTaskBoardNotice] = useState('');
  const taskFetchAttemptedRef = useRef<Set<string>>(new Set());
  const [taskActionFailures, setTaskActionFailures] = useState<Record<string, PendingTaskChatAction>>({});
  const [retryingTaskActionKey, setRetryingTaskActionKey] = useState<string | null>(null);

  // Mobile navigation drawer shares the app's modal focus and dismissal behavior.
  const [leftDrawerOpen, setLeftDrawerOpen] = useState(false);
  const navigationTriggerRef = useRef<HTMLButtonElement>(null);
  const lastDrawerTriggerRef = useRef<HTMLElement | null>(null);
  const drawerNavigatedRef = useRef(false);
  const hasShellUpdate = useHasShellUpdate();
  const screenRef = useRef<MobileHubScreen>(screen);
  screenRef.current = screen;
  const openLeftDrawer = useCallback(() => {
    drawerNavigatedRef.current = false;
    const activeEl = document.activeElement;
    lastDrawerTriggerRef.current =
      activeEl instanceof HTMLElement ? activeEl : navigationTriggerRef.current;
    setLeftDrawerOpen(true);
  }, []);

  // Hub search
  const [searchQuery, setSearchQuery] = useState('');

  // Hub 群聊 / Bot 长按·右键·键盘上下文菜单与目标。
  const [hubContextMenu, setHubContextMenu] = useState<{
    x: number;
    y: number;
    bot?: UnifiedBotItem;
    room?: ScopeConversation;
  } | null>(null);
  // 群聊/私聊子页：目标 conversation；roomSettingsOpen 控制群详情设置面板。
  const [scopeConversationTarget, setScopeConversationTarget] = useState<ScopeConversation | null>(null);
  const [roomSettingsOpen, setRoomSettingsOpen] = useState(false);
  const [dmTarget, setDmTarget] = useState<{ bot: UnifiedBotItem } | null>(null);
  const [dmSelectedScopeId, setDmSelectedScopeId] = useState<string | null>(null);

  // 确认弹窗状态（不使用全局 window.confirm，适配 Android WebView）
  const [botConfirmModal, setBotConfirmModal] = useState<BotConfirmModalState | null>(null);
  const [roomDeleteModal, setRoomDeleteModal] = useState<RoomDeleteModalState | null>(null);
  const roomDeleteFetchSeqRef = useRef(0);
  const unconfirmedRoomDeletesRef = useRef(new Map<string, RoomDeleteAttempt>());

  // Local Host state (managed transparently in background)
  const [localHost, setLocalHost] = useState<HostSnapshot>();
  // 最新 localHost 的 ref：让 hostRunning/phase 读取始终拿到当前值，不依赖 useMemo 闭包快照。
  const localHostRef = useRef<HostSnapshot | undefined>(localHost);
  localHostRef.current = localHost;
  const [cachedLocalDeviceId, setCachedLocalDeviceId] = useState<string>(() => readCachedLocalDeviceId());
  useEffect(() => {
    const id = localHost?.deviceId?.trim();
    if (!id) return;
    writeCachedLocalDeviceId(id);
    setCachedLocalDeviceId(prev => (prev === id ? prev : id));
  }, [localHost?.deviceId]);
  const [localBots, setLocalBots] = useState<HostBot[]>(() => {
    try {
      const raw = localStorage.getItem('e-launcher:cached-local-bots-v1');
      return raw ? array<HostBot>(JSON.parse(raw)) : [];
    } catch {
      return [];
    }
  });
  // H5: 首帧 localHost 尚未返回前同步回退缓存的 deviceId，避免本机 Bot 先按 remote: 渲染再迁移。
  const resolvedLocalDeviceId = useMemo(() => {
    const fromHost = localHost?.deviceId?.trim();
    if (fromHost) return fromHost;
    if (cachedLocalDeviceId) return cachedLocalDeviceId;
    const fromBots = localBots[0]?.deviceId?.trim();
    if (fromBots) return fromBots;
    return readFallbackCenterClientDeviceId();
  }, [localHost?.deviceId, cachedLocalDeviceId, localBots]);
  const [localBotsLoaded, setLocalBotsLoaded] = useState(false);
  const [localDirectoryFailed, setLocalDirectoryFailed] = useState(false);
  const localDirectoryFailures = useRef(0);
  const localBotsFlight = useRef<LocalBotsFlight | null>(null);
  const localBotsPending = useRef<LocalBotsScope | null>(null);
  const localBotsScopeRef = useRef<LocalBotsScope>({ key: '', center: '' });
  const localBotsMounted = useRef(true);
  const startingLocalRef = useRef<Promise<HostSnapshot | undefined> | null>(null);

  // Remote Host state
  const [hasRemoteConfigured, setHasRemoteConfigured] = useState<boolean>(() => readHasRemoteFlag());
  const [remoteProfiles, setRemoteProfiles] = useState<DesktopUiProfile[]>([]);
  const [remoteIdentity, setRemoteIdentity] = useState<DesktopIdentity | null>(null);
  const [remoteConnected, setRemoteConnected] = useState(false);
  const [remoteBots, setRemoteBots] = useState<CachedRemoteBot[]>(() => readCachedRemoteBots());
  const [remoteBotsSettled, setRemoteBotsSettled] = useState(false);
  const [directoryError, setDirectoryError] = useState('');
  const directoryFailStreakRef = useRef(0);
  const directoryFlight = useRef<{ generation: number; promise: Promise<BotDirectorySyncOutcome> } | null>(null);
  const directorySchedulerRef = useRef<BotDirectorySyncScheduler | null>(null);
  const pendingDirectoryResumeRef = useRef(false);
  const [directoryDocPaused, setDirectoryDocPaused] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  );
  const directoryGeneration = useRef(0);
  const chatLoadGeneration = useRef(0);
  const profileLoadGeneration = useRef(0);
  const scheduleLoadGeneration = useRef(0);
  const scheduleEditSessionRef = useRef(0);
  const [createRevision, changeCreate] = useCreateBotAttempts();
  const [remoteDirectory, setRemoteDirectory] = useState<{
    devices: DevicesDirectoryItem[];
    identity: DesktopIdentity | null;
    failedGeneration: number | null;
  }>(() => ({ devices: readCachedRemoteDevices(), identity: null, failedGeneration: null }));
  const remoteDevices = remoteDirectory.devices;
  const directoryReadFailed = remoteIdentity !== null && remoteDirectory.failedGeneration === remoteIdentity.generation;
  const remoteClientRef = useRef<{ api: DesktopPanelApi; invalidate(): void; dispose(): void } | null>(null);
  // Broker generations fence requests, not reading position or unsent input. Only CenterGate's
  // confirmed binding may survive an outage; never use editable form values or disk fallback IDs.
  const centerAccountId = centerConn.saved?.deviceId || centerConn.status?.clientId;
  const centerUrl = centerConn.saved?.url || centerConn.status?.centerUrl;
  const bindingEpoch = centerConn.bindingEpoch?.current;
  const centerRevoked = Boolean(centerConn.status?.savedConnectionError ||
    accessRevoked(centerConn.status?.error) || accessRevoked(centerConn.errorCode));
  const confirmedCenter = centerConn.displayReady && !centerConn.busy && !centerRevoked && centerUrl && centerAccountId
    ? JSON.stringify([centerUrl, centerAccountId, centerConn.status?.clientId, bindingEpoch]) : '';
  const [accessEpoch, setAccessEpoch] = useState(0);
  const invalidateAccess = useCallback((error: unknown) => {
    if (accessRevoked(error)) setAccessEpoch(value => value + 1);
  }, []);
  const groupAccount = JSON.stringify([confirmedCenter, bindingEpoch, centerRevoked, accessEpoch,
    remoteIdentity?.profileId, remoteIdentity?.kind,
    remoteIdentity?.kind === 'relay' ? null : remoteIdentity?.targetDeviceId || resolvedLocalDeviceId]);
  const confirmedDevice = useRef<{ account: string; id: string } | null>(null);
  const confirmedLocalId = localHost?.deviceId || (confirmedDevice.current?.account === groupAccount ? confirmedDevice.current.id : '');
  useLayoutEffect(() => {
    confirmedDevice.current = confirmedLocalId ? { account: groupAccount, id: confirmedLocalId } : null;
  }, [confirmedLocalId, groupAccount]);
  const scopeAccountKey = JSON.stringify([groupAccount, confirmedLocalId]);

  // Bot 通信页：本机只读适配器按（设备ID+代际）重建，换设备/重进页面即换 sessionKey。
  // 短时缺少快照仍保留已确认来源；只有最新快照的设备与相位匹配时才可读。
  const localScopeApiGen = useRef(0);
  const localScopeApi = useMemo(() => {
    const deviceId = confirmedLocalId;
    if (!deviceId) return null;
    return createLocalScopeReadApi({
      deviceId,
      generation: ++localScopeApiGen.current,
      hostRunning: () => localHostRef.current?.phase === 'running' && localHostRef.current.deviceId === deviceId,
      reportError: () => {},
    });
  }, [confirmedLocalId, scopeAccountKey]);
  // 适配器替换/卸载时 dispose：置失效旗标、移除共享原生 listener 并取消在途观察，不泄漏。
  useEffect(() => {
    return () => { void localScopeApi?.dispose().catch(() => {}); };
  }, [localScopeApi]);

  // Bot preview metadata & clear cutoff map
  const [botMetaMap, setBotMetaMap] = useState<Record<string, BotPreviewMeta>>(() => readBotMetaMap());
  const [clearedMap, setClearedMap] = useState<Record<string, number>>(() => readClearedMap());
  const clearedMapRef = useRef(clearedMap);
  clearedMapRef.current = clearedMap;
  const [avatarVersion, setAvatarVersion] = useState(0);

  // Active Bot & Chat state
  const [activeBotKey, setActiveBotKey] = useState<string | null>(null);
  const [chatHistory, setChatHistory] = useState<Array<Record<string, unknown>>>([]);
  const chatHistoryRef = useRef(chatHistory);
  const [historyProof, setHistoryProof] = useState<{ scope: string; lineage?: string; at?: string }>();
  chatHistoryRef.current = chatHistory;
  const chatHistoryCacheRef = useRef(new Map<string, Array<Record<string, unknown>>>());
  useEffect(() => {
    const scope = currentChatScope.current;
    if (!scope) return;
    if (chatHistory.length > 0) {
      chatHistoryCacheRef.current.set(scope, chatHistory);
    } else {
      chatHistoryCacheRef.current.delete(scope);
    }
  }, [chatHistory]);
  // 同 scope+同代际并发全量历史读取的 flight 去重；代际失效后旧读不共享、结果丢弃。
  const chatHistoryFlights = useRef(new Map<string, { epoch: number; task: Promise<BotHistoryReadResult | null> }>());
  // 历史读取代际：目标切换、/clear、连接代际变化都递增，旧代 flight 立即不被复用。
  const chatHistoryEpoch = useRef(0);
  // 正在全量读取历史的 scope 标识：每代换新对象（A→B→A 也是新标记），按身份清除不跨代误清。
  const chatLoadingScope = useRef<{ key: string } | null>(null);
  // scopedChatLive 保存绑定到精确 scope/bot/conversation/transport 的实时会话状态（BotLiveState），
  // snapshot 全量替换、update 仅在绑定完全一致时合并 changes，end/切换/重绑清空，防止 durableWaits 等状态跨边界泄漏。
  const [scopedChatLive, setScopedChatLive] = useState<ScopedLiveState<BotLiveState> | undefined>();
  const connectionEpochRef = useRef(connectionEpoch);
  connectionEpochRef.current = connectionEpoch;
  const activeCenterRef = useRef(activeCenter);
  activeCenterRef.current = activeCenter;
  const chatLiveForBot = (bot: UnifiedBotItem | null | undefined, scopeKey: string): BotLiveState | undefined => {
    const binding = buildScopedLiveBinding(bot, scopeKey, localHost?.deviceId || '', connectionEpoch);
    return matchesScopedLiveBinding(scopedChatLive, binding) ? scopedChatLive?.state : undefined;
  };
  const [chatReceipt, setChatReceipt] = useState<HostSubmission>();
  const [chatPending, setChatPending] = useState<ChatPending>();
  const pendingByBot = useRef(new Map<string, ChatPendingEntry & { replaces?: ChatPendingEntry }>());
  const currentChatScope = useRef('');
  const currentChatPendingSlot = useRef('');
  const selectedChatTarget = useRef<{ hostKind: 'local' | 'remote'; hostId: string; botId: string } | undefined>(undefined);
  const localInFlight = useRef(new Set<string>());
  const deletingBots = useRef(new Set<string>());
  const [chatObservationError, setChatObservationError] = useState('');
  // 观察与历史独立恢复；重试中沿用上次错误，两个通道都完成后再决定下一次退避。
  const [chatHistoryError, setChatHistoryError] = useState('');
  const [chatHistoryLoading, setChatHistoryLoading] = useState(false);
  const chatRetryCount = useRef(0);
  const chatLoadErrorRef = useRef('');
  const chatLoadError = chatObservationError || chatHistoryError || (chatHistoryLoading ? chatLoadErrorRef.current : '');
  chatLoadErrorRef.current = chatLoadError;
  const chatNeedsResumeSyncRef = useRef(false);
  const [chatResumeEpoch, setChatResumeEpoch] = useState(0);
  const chatSubmissionRef = useRef<{ botKey: string; voiceBotId?: string; requestId: string; afterEntryId: number } | undefined>(undefined);
  const [chatDraft, setChatDraft] = useState('');
  const chatDraftRef = useRef(chatDraft);
  chatDraftRef.current = chatDraft;
  const [chatDraftBodyParts, setChatDraftBodyParts] = useState<BodyPart[]>([]);
  const chatDraftBodyPartsRef = useRef(chatDraftBodyParts);
  chatDraftBodyPartsRef.current = chatDraftBodyParts;
  const [localDraftSessionKey, setLocalDraftSessionKey] = useState(0);
  const [pendingFileQuote, setPendingFileQuote] = useState<{
    seq: number;
    botKey: string;
    memoryKey: string;
    files: CenterFileRecord[];
  } | null>(null);
  /** 本机 composer 已上传附件引用（仅元数据）；未选择时为空。 */
  const [chatDraftAttachments, setChatDraftAttachments] = useState<ImageAttachment[]>([]);
  const chatDraftAttachmentsRef = useRef(chatDraftAttachments);
  chatDraftAttachmentsRef.current = chatDraftAttachments;
  /** 上传中/选图失败的可见错误；不走 localStorage。 */
  const [composerImageError, setComposerImageError] = useState('');
  /** 本机图片上传在途：禁重复选择与发送（state 驱动 UI disabled；归属冻结到发起时会话）。 */
  const [imageUploading, setImageUploading] = useState(false);
  const [composerMenuOpen, setComposerMenuOpen] = useState(false);
  const [chatTopMenuOpen, setChatTopMenuOpen] = useState(false);
  const [hubAddMenuOpen, setHubAddMenuOpen] = useState(false);
  const [groupTitle, setGroupTitle] = useState('');
  const [groupMembers, setGroupMembers] = useState<MessageMember[]>([]);
  const [groupSearchQuery, setGroupSearchQuery] = useState('');
  const [groupCreating, setGroupCreating] = useState(false);
  const [groupCreateError, setGroupCreateError] = useState('');
  const [groupCreateAttempts, setGroupCreateAttempt] = useCreateAttempts<FrozenGroupCreateAttempt>();
  const groupCreateAttempt = groupCreateAttempts.get(groupAccount) ?? null;
  const groupCreateFlight = useRef(false);
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  const [chatSearchQuery, setChatSearchQuery] = useState('');
  const [clearNotice, setClearNotice] = useState('');
  /** 停止失败单独提示，与 action.error（发送等）分开保留；成功由 Host activity stopped 呈现。 */
  const [stopError, setStopError] = useState('');
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [offlineNotice, setOfflineNotice] = useState<{ botKey: string; text: string }>();
  const [voiceCapturing, setVoiceCapturing] = useState<{ botId: string; requestId: string }>();
  const voiceCapturingRef = useRef<
    { botId: string; botKey: string; requestId: string; session: number; scopeKey: string } | undefined
  >(undefined);
  const updateVoiceCapturing = useCallback(
    (next: { botId: string; botKey: string; requestId: string; session: number; scopeKey: string } | undefined) => {
      voiceCapturingRef.current = next;
      setVoiceCapturing(next ? { botId: next.botId, requestId: next.requestId } : undefined);
    },
    [],
  );
  const [voicePartialText, setVoicePartialText] = useState('');
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [editingTurn, setEditingTurn] = useState<ActiveEditingTurn | null>(null);
  const [submittingEdit, setSubmittingEdit] = useState<ActiveEditingTurn | null>(null);
  const editFlightRef = useRef<ActiveEditingTurn | null>(null);
  const editSubmitting = submittingEdit !== null && submittingEdit === editingTurn;
  const [bubbleActionTurn, setBubbleActionTurn] = useState<BubbleActionTurnState | null>(null);
  const [pendingRemoteQuote, setPendingRemoteQuote] = useState<{ seq: number; text: string; mode?: 'quote' | 'append' } | null>(null);
  const [activeQuote, setActiveQuote] = useState<QuoteReplyItem | null>(null);
  const activeQuoteRef = useRef<QuoteReplyItem | null>(activeQuote);
  activeQuoteRef.current = activeQuote;
  const updateActiveQuote = useCallback((quote: QuoteReplyItem | null) => {
    activeQuoteRef.current = quote;
    setActiveQuote(quote);
  }, []);
  const [localPastedTexts, setLocalPastedTexts] = useState<PastedTextAttachment[]>([]);
  const localPastedTextsRef = useRef<PastedTextAttachment[]>(localPastedTexts);
  localPastedTextsRef.current = localPastedTexts;
  const localPastedTextCounterRef = useRef(1);
  const addLocalPastedText = useCallback((content: string) => {
    const idx = localPastedTextCounterRef.current++;
    const next = [...localPastedTextsRef.current, createPastedTextAttachment(content, idx)];
    localPastedTextsRef.current = next;
    setLocalPastedTexts(next);
  }, []);
  const removeLocalPastedText = useCallback((id: string) => {
    const next = localPastedTextsRef.current.filter(item => item.id !== id);
    localPastedTextsRef.current = next;
    setLocalPastedTexts(next);
  }, []);
  const [contextStatus, setContextStatus] = useState<ContextStatus | null>(null);
  const [contextStatusLoading, setContextStatusLoading] = useState(false);
  const contextStatusReqSeqRef = useRef(0);
  const refreshContextStatusRef = useRef<() => void>(() => {});
  const [chatModelPopoverOpen, setChatModelPopoverOpen] = useState(false);
  const [chatContextPopoverOpen, setChatContextPopoverOpen] = useState(false);
  const handleOpenChatModelRef = useRef<() => void>(() => {});
  const handleOpenChatContextRef = useRef<() => void>(() => {});
  // 当前聊天输入会话代际与归属：切换 Bot/scope 或退出聊天即递增并清空未发编辑，
  // 阻断 A→B→A 在途图像/停止/撤回/语音/命令回填新会话。
  const chatComposerSessionRef = useRef(0);
  const chatComposerOwnerRef = useRef<ChatComposerOwner | null>(null);
  const localDrafts = useRef(new Map<string, LocalChatDraft>());
  const slashSession = useRef<{ session: number; command: SlashCommandName } | null>(null);
  const activeImageUploadIdRef = useRef(0);
  const isSameChatComposerSession = useCallback(
    (scopeKey: string, expectedSession: number): boolean => (
      Boolean(scopeKey) &&
      chatComposerSessionRef.current === expectedSession &&
      screenRef.current === 'chat' &&
      currentChatScope.current === scopeKey
    ),
    [],
  );
  const resetChatComposer = useCallback((nextOwner: ChatComposerOwner | null) => {
    const previous = chatComposerOwnerRef.current;
    // Only the underlying composer is a draft. Edits live in editingTurn; submit synchronously
    // takes its payload out of these refs, and only a definite rejection restores it.
    if (previous?.draftKey && previous.accountKey === scopeAccountKey && !deletingBots.current.has(previous.botKey)) {
      const text = chatDraftRef.current;
      const commandInFlight = slashSession.current?.session === chatComposerSessionRef.current && text.trim() === slashSession.current.command;
      if (!commandInFlight && (text || hasCenterFileRefs(chatDraftBodyPartsRef.current) ||
          chatDraftAttachmentsRef.current.length || localPastedTextsRef.current.length || activeQuoteRef.current)) {
        const draft: LocalChatDraft = {
          text,
          bodyParts: chatDraftBodyPartsRef.current,
          attachments: chatDraftAttachmentsRef.current.map(({ id, name, mimeType, size, width, height }) =>
            ({ id, name, mimeType, size, width, height })),
          pastedTexts: localPastedTextsRef.current,
          nextPaste: localPastedTextCounterRef.current,
          quote: activeQuoteRef.current,
        };
        // Keep whole drafts only; never truncate a file reference or pasted attachment.
        if (JSON.stringify(draft).length <= 512 * 1024) rememberChatValue(localDrafts.current, previous.draftKey, draft);
      }
    }
    const draft = nextOwner?.draftKey ? localDrafts.current.get(nextOwner.draftKey) : undefined;
    if (nextOwner?.draftKey) localDrafts.current.delete(nextOwner.draftKey);
    chatComposerSessionRef.current += 1;
    chatComposerOwnerRef.current = nextOwner;
    setEditingTurn(null);
    setBubbleActionTurn(null);
    activeImageUploadIdRef.current += 1;
    setImageUploading(false);
    chatDraftRef.current = draft?.text ?? '';
    chatDraftBodyPartsRef.current = draft?.bodyParts ?? [];
    chatDraftAttachmentsRef.current = draft?.attachments ?? [];
    localPastedTextsRef.current = draft?.pastedTexts ?? [];
    localPastedTextCounterRef.current = draft?.nextPaste ?? 1;
    activeQuoteRef.current = draft?.quote ?? null;
    setChatDraft(chatDraftRef.current);
    setChatDraftBodyParts(chatDraftBodyPartsRef.current);
    setChatDraftAttachments(chatDraftAttachmentsRef.current);
    setLocalPastedTexts(localPastedTextsRef.current);
    setActiveQuote(activeQuoteRef.current);
    setChatModelPopoverOpen(false);
    setChatContextPopoverOpen(false);
    setComposerImageError('');
    setStopError('');
    setPendingRemoteQuote(null);
    setLocalDraftSessionKey(v => v + 1);
    if (voiceCapturingRef.current) {
      updateVoiceCapturing(undefined);
      setVoicePartialText('');
      setVoiceLevel(0);
      if (typeof BotHost.cancelVoice === 'function') {
        void BotHost.cancelVoice().catch(() => {});
      }
    }
  }, [scopeAccountKey, updateVoiceCapturing]);
  const [queueActionBusy, setQueueActionBusy] = useState(false);
  const retryAdmissionInFlightRef = useRef(false);
  const chatAdmissionRef = useRef<NonNullable<TurnAdmissionCarrier['admission']> | null>(null);
  const taskFailureRevisionRef = useRef<Map<string, number>>(new Map());
  const fullscreenReturnFocusRef = useRef<{ screen: 'bot-browser' | 'bot-screen'; element: HTMLElement | null } | null>(null);
  const prevScreenForFocusRef = useRef(screen);
  const bubbleSheetSkipAutoFocusRef = useRef(false);

  const captureFullscreenTriggerFocus = useCallback((targetScreen: 'bot-browser' | 'bot-screen') => {
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    fullscreenReturnFocusRef.current = {
      screen: targetScreen,
      element: activeEl instanceof HTMLElement && activeEl !== document.body ? activeEl : null,
    };
  }, []);

  useEffect(() => {
    const prev = prevScreenForFocusRef.current;
    prevScreenForFocusRef.current = screen;
    if ((prev === 'bot-browser' || prev === 'bot-screen') && screen !== prev) {
      const saved = fullscreenReturnFocusRef.current;
      fullscreenReturnFocusRef.current = null;
      requestAnimationFrame(() => {
        const el = saved?.element;
        if (
          el &&
          el.isConnected &&
          !el.closest('.hub-hidden') &&
          !el.closest('[hidden]') &&
          !el.closest('[inert]') &&
          !(el as HTMLButtonElement).disabled
        ) {
          el.focus();
          return;
        }
        if (screenRef.current === 'chat') {
          if (composerEditorRef.current) {
            composerEditorRef.current.focus();
            return;
          }
        }
        const fallback = document.querySelector<HTMLElement>(
          '.bot-hub-shell main:not(.hub-hidden) header button:not(:disabled), .bot-hub-shell main:not(.hub-hidden) button:not(:disabled)',
        );
        fallback?.focus();
      });
    }
  }, [screen]);

  useEffect(() => {
    setOfflineNotice(undefined);
    const dismiss = () => setOfflineNotice(undefined);
    document.addEventListener('visibilitychange', dismiss);
    return () => document.removeEventListener('visibilitychange', dismiss);
  }, [screen, activeBotKey, active]);

  useEffect(() => {
    if (!offlineNotice) return;
    const timer = window.setTimeout(() => setOfflineNotice(undefined), 3000);
    return () => window.clearTimeout(timer);
  }, [offlineNotice]);

  useEffect(() => {
    if (!primaryBackNotice) return;
    const timer = window.setTimeout(() => setPrimaryBackNotice(null), 3000);
    return () => window.clearTimeout(timer);
  }, [primaryBackNotice]);


  // Bot Edit / Create mode state (15847.jpg)
  const [editMode, setEditMode] = useState<'create' | 'edit'>('edit');
  const [editMakePrimary, setEditMakePrimary] = useState(false);
  const [editName, setEditName] = useState('');
  const [editSubtitle, setEditSubtitle] = useState('');
  const [editCwd, setEditCwd] = useState('');
  const [editCwdBaseline, setEditCwdBaseline] = useState('');
  const [editCwdRevision, setEditCwdRevision] = useState<number | null>(null);
  const [editCwdError, setEditCwdError] = useState('');
  const [editSaveErrors, setEditSaveErrors] = useState<Partial<Record<'profile' | 'cwd', string>>>({});
  const [editCwdSaved, setEditCwdSaved] = useState(false);
  const editSaveInFlight = useRef(false);
  const profileEditKeyRef = useRef<{ key: string | null; inFamily: boolean }>({ key: null, inFamily: false });
  const profileManageTrigger = useRef<HTMLButtonElement>(null);
  const restoreProfileManageFocus = useRef(false);
  // 单调递增 token：编辑目标/连接变化丢弃迟到的 cwd 回填结果。
  const editCwdFetchRef = useRef(0);
  // 用户已编辑目录后，异步回填不得覆盖输入。
  const editCwdDirtyRef = useRef(false);
  const [editTargetHost, setEditTargetHost] = useState('local');
  const [editAvatarPreset, setEditAvatarPreset] = useState<GrokAvatarPreset>(GROK_AVATAR_PRESETS[0]);
  const [editInitialSoul, setEditInitialSoul] = useState('');
  const [editVoiceTone, setEditVoiceTone] = useState('未设置'); // i18n-ok
  const [editVoiceSpeed, setEditVoiceSpeed] = useState('1x');
  const [editVoiceLang, setEditVoiceLang] = useState('自动'); // i18n-ok

  // Avatar Picker state (isolated per botKey so cross-Bot navigation never overwrites another Bot's draft)
  const [avatarTabByBot, setAvatarTabByBot] = useState<Record<string, 'shape' | 'eyes' | 'mouth'>>({});
  const [draftAvatarsByBot, setDraftAvatarsByBot] = useState<Record<string, BotAvatar>>({});

  // Bot Soul & Extensions state
  const [botSoul, setBotSoul] = useState<BotSoul | null>(null);
  const [botSoulKey, setBotSoulKey] = useState<string | null>(null);
  const botSoulKeyRef = useRef<string | null>(null);
  botSoulKeyRef.current = botSoulKey;
  const [botSoulLoading, setBotSoulLoading] = useState(false);
  const [botSoulError, setBotSoulError] = useState('');
  const [soulDraft, setSoulDraft] = useState('');
  const [soulDirty, setSoulDirty] = useState(false);

  // Per-Bot Scheduled Tasks state
  const [botScheduleState, setBotScheduleState] = useState<BotScheduleState & { botKey?: string }>({
    tasks: [],
    exactAlarmGranted: true,
    schedulingError: '',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
    now: Date.now(),
  });
  const [botSchedulesLoading, setBotSchedulesLoading] = useState(false);
  const [botSchedulesLoadError, setBotSchedulesLoadError] = useState('');
  const [scheduleFilter, setScheduleFilter] = useState<'all' | 'enabled' | 'paused'>('all');
  const [scheduleEditing, setScheduleEditing] = useState<'new' | 'edit' | null>(null);
  const [scheduleDeleteTarget, setScheduleDeleteTarget] = useState<ScheduleDeleteTarget | null>(null);
  const [scheduleCustomWeekdays, setScheduleCustomWeekdays] = useState(false);
  const [scheduleDraft, setScheduleDraft] = useState<BotScheduleDraft>({
    title: '',
    prompt: '',
    repeat: 'daily',
    time: '08:00',
    weekdays: [1, 2, 3, 4, 5],
    monthDay: 1,
    alarmMode: 'alarmClock',
    vibrate: true,
    deleteAfterRun: false,
  });
  const [scheduleDraftBaseline, setScheduleDraftBaseline] = useState<BotScheduleDraft | null>(null);
  const [scheduleDetail, setScheduleDetail] = useState<{
    session: number;
    current: () => boolean;
    loadingTaskId?: string;
    error?: string;
  } | null>(null);

  const [vaultTargetKey, setVaultTargetKey] = useState<string | null>(null);
  const [modelTarget, setModelTarget] = useState<{ botKey: string; botId: string; center: string; account: string; identity: DesktopIdentity; api: DesktopPanelApi; tab: 'model' | 'capabilities' } | null>(null);
  const [editModelRef, setEditModelRef] = useState<string>('');
  const [createModelPicker, setCreateModelPicker] = useState<CenterModelPicker | null>(null);
  const [createModelLoading, setCreateModelLoading] = useState(false);
  const [centerBotPresets, setCenterBotPresets] = useState<BotPresetItem[]>([]);
  const [selectedCreatePresetId, setSelectedCreatePresetId] = useState<string | null>(null);
  /** Tauri（Android ）界面才有原生选图/拍照与中心文件原生桥；浏览器走降级路径。 */
  const inTauriUi = (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== undefined;
  const filesCenterAvailableRef = useRef(false);
  const mobileCenterTransport = useMemo(
    () => createBrokerCenterTransport((op, params) => mobileClientRequest(op, params)),
    [],
  );
  const mobileFilesTransport = useMemo<CenterFilesTransport | null>(() => {
    if (!inTauriUi) return null;
    return createMobileFilesTransport({
      isCenterConfigured: () => filesCenterAvailableRef.current,
    });
  }, [inTauriUi]);

  const observeIdRef = useRef<string | undefined>(undefined);
  const observeTargetRef = useRef<(ScopedLiveBinding & { observationId: string }) | undefined>(undefined);
  const remoteObserveRef = useRef<{ close(): Promise<void> } | null>(null);
  const composerEditorRef = useRef<FileMentionEditorHandle | null>(null);

  const updateBotMeta = useCallback((botKey: string, patch: Partial<BotPreviewMeta>) => {
    setBotMetaMap(prev => {
      const current = prev[botKey] ?? {
        lastText: '',
        updatedAt: 0,
        unread: false,
        notifyEnabled: true,
      };
      const next = { ...prev, [botKey]: { ...current, ...patch } };
      writeBotMetaMap(next);
      return next;
    });
  }, []);

  // connectionEpoch/activeCenter 变化 → 换新 scope 对象（引用比较，A→B→A 也不复用旧对象）；
  // render 期同步赋值让后续调用立刻读到最新 scope，旧轮 valid() 即刻失效。
  const localBotsScopeKey = connectionEpoch + ':' + activeCenter;
  if (localBotsScopeRef.current.key !== localBotsScopeKey) {
    localBotsScopeRef.current = { key: localBotsScopeKey, center: activeCenter };
  }
  useEffect(() => {
    localBotsMounted.current = true;
    return () => { localBotsMounted.current = false; };
  }, []);

  // Transparently sync local bots（单飞：任意时刻至多一轮在途；scope = connectionEpoch+activeCenter 的
  // 单调对象，变化即作废旧轮——每个 await 后先验身份再请求/写状态，新调用在旧轮结束后接力最新 scope 一轮）。
  const syncLocalBots = useCallback((snap?: HostSnapshot): Promise<HostBot[]> => {
    // 一轮读取：scope 为单调对象引用（A→B→A 亦产生新对象），valid() 失效即不再发请求、不写任何 set*。
    const runRound = async (scope: LocalBotsScope, passedSnap?: HostSnapshot): Promise<HostBot[]> => {
      const valid = () => localBotsMounted.current && localBotsScopeRef.current === scope;
      try {
        // 传入的 snap 只属于发起时的 scope，接力轮不使用。
        const currentSnap = passedSnap ?? (await BotHost.snapshot());
        if (!valid()) return [];
        setLocalHost(currentSnap);
        if (currentSnap.phase !== 'running') {
          setLocalBotsLoaded(false);
          return [];
        }
        if (scope.center) {
          try {
            const status = await BotHost.status();
            if (!valid()) return [];
            if (status.center?.centerUrl && new URL(status.center.centerUrl).origin !== new URL(scope.center).origin) {
              setLocalBots([]);
              setLocalBotsLoaded(false);
              return [];
            }
          } catch {
            // Ignore transient status check errors while center is connecting
          }
        }
        if (!valid()) return [];
        const envelope = await BotHost.call({ method: 'listBots', params: {} });
        if (!valid()) return [];
        const list = array<HostBot>(envelope.result);
        setLocalBots(list);
        try { localStorage.setItem('e-launcher:cached-local-bots-v1', JSON.stringify(list)); } catch { /* ignore */ }
        setLocalBotsLoaded(true);
        localDirectoryFailures.current = 0;
        setLocalDirectoryFailed(false);
        return list;
      } catch {
        if (valid()) {
          localDirectoryFailures.current += 1;
          setLocalDirectoryFailed(true);
        }
        return [];
      }
    };
    const scope = localBotsScopeRef.current;
    if (!localBotsMounted.current) return Promise.resolve([]);
    const flight = localBotsFlight.current;
    if (flight) {
      // 已有在途轮：同 scope 直接共享；异 scope 预约最新 scope 接力一轮，不叠加网络请求。
      // 传入的 snap 属调用方时刻的 scope，只用于本轮首个 round；接力轮一律重新 snapshot。
      if (flight.scope !== scope) localBotsPending.current = scope;
      return flight.task;
    }
    const task = (async (): Promise<HostBot[]> => {
      let result = await runRound(scope, snap);
      for (;;) {
        const next = localBotsPending.current;
        if (!next || !localBotsMounted.current) break;
        localBotsPending.current = null;
        if (next === localBotsScopeRef.current) {
          localBotsFlight.current!.scope = next;
          result = await runRound(next);
        }
      }
      return result;
    })();
    const flightEntry = { scope, task };
    localBotsFlight.current = flightEntry;
    void task.finally(() => {
      if (localBotsFlight.current === flightEntry) localBotsFlight.current = null;
    });
    return task;
  }, []);

  const ensureLocalHostRunning = useCallback(async (): Promise<HostSnapshot | undefined> => {
    if (startingLocalRef.current) return startingLocalRef.current;
    const task = (async () => {
      try {
        let snap = await BotHost.snapshot();
        setLocalHost(snap);
        if (snap.phase === 'running') {
          if (activeCenter) {
            const status = await BotHost.status();
            if (status.center?.centerUrl && new URL(status.center.centerUrl).origin !== new URL(activeCenter).origin) return undefined;
          }
          await syncLocalBots(snap);
          return snap;
        }
        if (snap.phase !== 'starting') return snap;
        const deadline = Date.now() + 25000;
        while (Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 600));
          snap = await BotHost.snapshot();
          setLocalHost(snap);
          if (snap.phase === 'running') {
            if (activeCenter) {
              const status = await BotHost.status();
              if (status.center?.centerUrl && new URL(status.center.centerUrl).origin !== new URL(activeCenter).origin) return undefined;
            }
            await syncLocalBots(snap);
            return snap;
          }
          if (snap.phase === 'failed') break;
        }
        return snap;
      } catch {
        return undefined;
      } finally {
        startingLocalRef.current = null;
      }
    })();
    startingLocalRef.current = task;
    return task;
  }, [syncLocalBots, activeCenter]);

  // Read-only initial snapshot check on mount (does not auto-spawn Local Host on cold open;
  // cached local bots render immediately and Local Host starts on first bot interaction)
  useEffect(() => {
    if (!active) return;
    // 复用 syncLocalBots 单飞通道：内部自行 snapshot，不与 2s 轮询叠加请求；
    // 作废保护由 scope/mounted 检查在请求通道内完成，effect 无需本地 alive 包装。
    void syncLocalBots().catch(() => {});
  }, [active, connectionEpoch, activeCenter, syncLocalBots]);

  const localBotsPollIntervalMs = localBotsLoaded && localHost?.phase === 'running' ? 5000 : 2000;
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let timer: number;
    const schedule = () => {
      if (stopped) return;
      const failures = localDirectoryFailures.current;
      timer = window.setTimeout(() => {
        if (document.hidden) schedule();
        else void syncLocalBots().finally(schedule);
      }, failures ? retryDelay(failures) : localBotsPollIntervalMs);
    };
    schedule();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [active, localBotsPollIntervalMs, syncLocalBots]);

  // Adopt the center-connected client as well as explicitly configured remote profiles.
  const remoteUnsubscribe = useRef<(() => void) | null>(null);
  useEffect(() => () => { remoteUnsubscribe.current?.(); }, []);
  const ensureRemoteApi = useCallback(async (): Promise<DesktopPanelApi | null> => {
    if (!getOrCreateRemoteClient) return null;
    if (!remoteClientRef.current) {
      remoteClientRef.current = getOrCreateRemoteClient();
      const api = remoteClientRef.current.api;
      let lastIdentity = api.identity;
      remoteUnsubscribe.current = api.subscribe(() => {
        // Explicit profile/credential replacement clears identity; a dropped transport only bumps generation.
        if (lastIdentity && !api.identity) setAccessEpoch(value => value + 1);
        lastIdentity = api.identity;
        const profiles = api.snapshot?.state.profiles ?? [];
        setRemoteProfiles(profiles);
        const hasAny = profiles.length > 0;
        setHasRemoteConfigured(hasAny);
        writeHasRemoteFlag(hasAny);
        setRemoteIdentity(api.identity);
        setRemoteConnected(api.transportConnected);
      });
    }
    try {
      const snap = await remoteClientRef.current.api.init();
      setRemoteIdentity(remoteClientRef.current.api.identity);
      setRemoteConnected(remoteClientRef.current.api.transportConnected);
      const profiles = snap.state.profiles ?? [];
      setRemoteProfiles(profiles);
      const hasAny = profiles.length > 0;
      setHasRemoteConfigured(hasAny);
      writeHasRemoteFlag(hasAny);
      return remoteClientRef.current.api;
    } catch {
      return remoteClientRef.current?.api ?? null;
    }
  }, [getOrCreateRemoteClient]);

  useEffect(() => {
    if ((activeCenter || hasRemoteConfigured) && getOrCreateRemoteClient) {
      void ensureRemoteApi();
    }
  }, [activeCenter, hasRemoteConfigured, getOrCreateRemoteClient, ensureRemoteApi]);

  const reportDirectoryFailure = useCallback((errMsg: string) => {
    const trimmed = errMsg.trim();
    setDirectoryError(trimmed);
    directoryFailStreakRef.current = trimmed ? directoryFailStreakRef.current + 1 : 0;
  }, []);

  const botDirectoryChangeFeed = useMemo<BotDirectoryChangeFeed | null>(() => {
    const api = remoteClientRef.current?.api;
    if (
      !remoteConnected ||
      !remoteIdentity ||
      remoteIdentity.kind === 'local' ||
      !api?.botDirectoryChangeFeedAvailable
    ) {
      return null;
    }
    return createDesktopBotDirectoryChangeFeed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteConnected, remoteIdentity?.profileId, remoteIdentity?.kind, remoteIdentity?.generation]);
  const botDirectoryChangeFeedRef = useRef(botDirectoryChangeFeed);
  botDirectoryChangeFeedRef.current = botDirectoryChangeFeed;

  const loadRemoteBots = useCallback(
    async (options?: { allowHidden?: boolean }): Promise<BotDirectorySyncOutcome> => {
      const api = remoteClientRef.current?.api;
      const identity = api?.identity;
      if (!api || !identity || !api.transportConnected) return 'ignored';
      if (!options?.allowHidden && typeof document !== 'undefined' && document.hidden) {
        pendingDirectoryResumeRef.current = true;
        return 'ignored';
      }
      const existing = directoryFlight.current;
      if (existing && existing.generation === directoryGeneration.current) {
        return existing.promise;
      }
      const generation = directoryGeneration.current;
      let settled = false;
      let flightEntry: { generation: number; promise: Promise<BotDirectorySyncOutcome> } | null = null;
      const promise = (async (): Promise<BotDirectorySyncOutcome> => {
        try {
          const directory = await api.broker(identity, 'bot_directory', {}).catch(error => {
            if (generation === directoryGeneration.current && api.identity?.generation === identity.generation) {
              setRemoteDirectory(previous => ({ ...previous, failedGeneration: identity.generation }));
            }
            throw error;
          });
          if (generation !== directoryGeneration.current || api.identity?.generation !== identity.generation) {
            return 'ignored';
          }
          setRemoteDirectory({ devices: directory.devices, identity, failedGeneration: null });
          writeCachedRemoteDevices(directory.devices);
          await syncBotAvatarConfigs(api, directory.bots, localHostRef.current?.deviceId ?? '');
          if (generation !== directoryGeneration.current || api.identity?.generation !== identity.generation) {
            return 'ignored';
          }
          setRemoteBots(previous => {
            type NormalizedRemoteBot = CachedRemoteBot & { online: boolean };
            const normalizedPrev = previous.map((bot): NormalizedRemoteBot => ({
              ...bot,
              online: Boolean(bot.online),
            }));
            const merged = mergeBotDirectoryEntries<NormalizedRemoteBot>(normalizedPrev, directory);
            writeCachedRemoteBots(merged);
            return merged;
          });
          const actionableError = formatActionableDirectoryError(directory.errors, directory.devices);
          reportDirectoryFailure(actionableError);
          return botDirectoryChangeFeedRef.current && directory.changeFeed === 'push' ? 'push' : 'poll';
        } catch (error) {
          if (generation === directoryGeneration.current) {
            invalidateAccess(error);
            reportDirectoryFailure(errorText(error));
            return 'error';
          }
          return 'ignored';
        } finally {
          settled = true;
          if (flightEntry && directoryFlight.current === flightEntry) {
            directoryFlight.current = null;
          }
          setRemoteBotsSettled(true);
        }
      })();
      if (!settled) {
        flightEntry = { generation, promise };
        directoryFlight.current = flightEntry;
      }
      return promise;
    },
    [reportDirectoryFailure, invalidateAccess],
  );

  const syncRemoteBots = useCallback(async (): Promise<void> => {
    const inFlight = directoryFlight.current;
    if (inFlight && inFlight.generation === directoryGeneration.current) {
      await inFlight.promise;
    }
    await loadRemoteBots({ allowHidden: true });
  }, [loadRemoteBots]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    let pauseTimer: ReturnType<typeof setTimeout> | undefined;
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimers = () => {
      if (pauseTimer !== undefined) {
        clearTimeout(pauseTimer);
        pauseTimer = undefined;
      }
      if (resumeTimer !== undefined) {
        clearTimeout(resumeTimer);
        resumeTimer = undefined;
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        if (resumeTimer !== undefined) {
          clearTimeout(resumeTimer);
          resumeTimer = undefined;
        }
        if (pauseTimer === undefined) {
          pauseTimer = setTimeout(() => {
            pauseTimer = undefined;
            if (document.hidden) setDirectoryDocPaused(true);
          }, HOST_SHORT_HIDDEN_SKIP_MS);
        }
        return;
      }
      if (pauseTimer !== undefined) {
        clearTimeout(pauseTimer);
        pauseTimer = undefined;
      }
      if (resumeTimer !== undefined) clearTimeout(resumeTimer);
      resumeTimer = setTimeout(() => {
        resumeTimer = undefined;
        if (document.hidden) return;
        setDirectoryDocPaused(wasPaused => {
          if (wasPaused) {
            pendingDirectoryResumeRef.current = false;
            return false;
          }
          if (pendingDirectoryResumeRef.current) {
            pendingDirectoryResumeRef.current = false;
            directorySchedulerRef.current?.trigger();
          }
          return false;
        });
      }, HOST_FOREGROUND_DEBOUNCE_MS);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimers();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  useEffect(() => {
    directoryGeneration.current += 1;
    directoryFlight.current = null;
    if (!active || !remoteConnected || !remoteIdentity) {
      directorySchedulerRef.current = null;
      pendingDirectoryResumeRef.current = false;
      directoryFailStreakRef.current = 0;
      return () => {
        directoryGeneration.current += 1;
        directoryFlight.current = null;
      };
    }
    if (directoryDocPaused) {
      directorySchedulerRef.current = null;
      return () => {
        directoryGeneration.current += 1;
        directoryFlight.current = null;
      };
    }
    const scheduler = createBotDirectorySyncScheduler({
      load: () => loadRemoteBots(),
      feed: botDirectoryChangeFeed,
      setTimeoutFn: (run, ms) => {
        const failures = directoryFailStreakRef.current;
        return setTimeout(run, failures ? Math.max(ms, retryDelay(failures)) : ms);
      },
    });
    directorySchedulerRef.current = scheduler;
    scheduler.start();
    return () => {
      directoryGeneration.current += 1;
      directoryFlight.current = null;
      if (directorySchedulerRef.current === scheduler) {
        directorySchedulerRef.current = null;
      }
      scheduler.dispose();
    };
  }, [
    active,
    remoteConnected,
    remoteIdentity?.profileId,
    remoteIdentity?.generation,
    directoryDocPaused,
    botDirectoryChangeFeed,
    loadRemoteBots,
  ]);

  useEffect(() => {
    if (!remoteIdentity?.targetDeviceId) return;
    for (const bot of remoteBots) {
      if (bot.deviceId !== remoteIdentity.targetDeviceId || remoteBots.filter(item => item.botId === bot.botId).length !== 1) continue;
      const oldKey = `remote:${remoteIdentity.profileId}:${bot.botId}`;
      const newKey = `remote:${remoteIdentity.profileId}:${bot.deviceId}:${bot.botId}`;
      if (botMetaMap[oldKey] && !botMetaMap[newKey]) updateBotMeta(newKey, botMetaMap[oldKey]);
    }
  }, [remoteBots, remoteIdentity, botMetaMap, updateBotMeta]);

  // Only the local primary Bot is pinned; all other active Bots share recent-activity ordering.
  const { primaryBot, listBotItems, archivedBots, allBotItems } = useMemo(() => {
    void avatarVersion;
    const remoteLocalByIdentity = new Map<string, CachedRemoteBot>();
    const localByIdentity = new Map(localBots.map(bot => [JSON.stringify([bot.deviceId, bot.botId]), bot] as const));
    for (const bot of remoteBots) {
      if (!resolvedLocalDeviceId || bot.deviceId !== resolvedLocalDeviceId) continue;
      const key = JSON.stringify([bot.deviceId, bot.botId]);
      remoteLocalByIdentity.set(key, bot);
      if (!localByIdentity.has(key)) localByIdentity.set(key, bot);
    }
    const allLocal: MobileBotItem[] = [...localByIdentity.values()].map(b => {
      const identityKey = JSON.stringify([b.deviceId, b.botId]);
      const remoteMirror = remoteLocalByIdentity.get(identityKey) as (CachedRemoteBot & { resolvedModel?: BotModelDisplayInput['resolvedModel'] }) | undefined;
      const mergedModelRef = remoteMirror && 'modelRef' in remoteMirror ? remoteMirror.modelRef : b.modelRef;
      const mergedResolvedModel = remoteMirror?.resolvedModel ?? (b as HostBot & { resolvedModel?: BotModelDisplayInput['resolvedModel'] }).resolvedModel;
      const key = `local:local:${b.botId}`;
      const matchedDevice = remoteDevices.find(device => device.deviceId === b.deviceId);
      return {
        key,
        deviceId: b.deviceId,
        botId: b.botId,
        primaryConversationId: b.primaryConversationId,
        role: b.role,
        description: (b as HostBot & { description?: string }).description ?? '',
        cwd: b.cwd,
        cwdRevision: b.cwdRevision ?? 0,
        modelRef: mergedModelRef,
        resolvedModel: mergedResolvedModel,
        createdAt: b.createdAt,
        lastActivityAt: b.lastActivityAt || undefined,
        lastPreview: b.lastPreview || '',
        lastReply: b.lastReply,
        archivedAt: b.archivedAt ?? null,
        hostKind: 'local',
        hostId: 'local',
        hostLabel: matchedDevice?.displayName || t('本机', 'Local'),
        platform: matchedDevice?.platform || 'android',
        online: true,
        isPrimary: Boolean(b.isPrimary),
      };
    });

    const api = remoteClientRef.current?.api;
    const activeProfileId = remoteIdentity?.profileId || remoteProfiles[0]?.id || 'default';
    const remoteByIdentity = new Map(remoteBots
      .filter(bot => (!resolvedLocalDeviceId || bot.deviceId !== resolvedLocalDeviceId) && !localByIdentity.has(JSON.stringify([bot.deviceId, bot.botId])))
      .map(bot => [JSON.stringify([bot.deviceId, bot.botId]), bot] as const));
    const allRemote: MobileBotItem[] = [...remoteByIdentity.values()].map(b => {
      const key = `remote:${activeProfileId}:${b.deviceId}:${b.botId}`;
      const matchedDevice = remoteDevices.find(device => device.deviceId === b.deviceId);
      const isOnline = isRemoteBotOnline({ remoteConnected, deviceOnline: matchedDevice?.online, botOnline: b.online });
      const shortHostName = matchedDevice?.displayName || b.deviceName || b.deviceId.slice(0, 10);
      return {
        key,
        deviceId: b.deviceId,
        botId: b.botId,
        primaryConversationId: b.primaryConversationId,
        role: b.role,
        description: b.description ?? '',
        cwd: b.cwd,
        cwdRevision: b.cwdRevision ?? 0,
        modelRef: b.modelRef,
        resolvedModel: (b as CachedRemoteBot & { resolvedModel?: BotModelDisplayInput['resolvedModel'] }).resolvedModel,
        createdAt: b.createdAt,
        lastActivityAt: b.lastActivityAt || undefined,
        lastPreview: b.lastPreview || '',
        lastReply: b.lastReply,
        archivedAt: b.archivedAt ?? null,
        hostKind: 'remote' as const,
        hostId: b.deviceId,
        hostLabel: shortHostName,
        platform: b.platform || matchedDevice?.platform,
        online: isOnline,
        isPrimary: Boolean(b.isPrimary),
        remoteIdentity: remoteIdentity && api ? api.identityForTarget(b.deviceId) : undefined,
      };
    });

    const unarchivedLocal = allLocal.filter(b => !b.archivedAt);
    const unarchivedRemote = allRemote.filter(b => !b.archivedAt);

    const primary =
      unarchivedLocal.find(b => b.isPrimary) ??
      null;

    const regularBots = [
      ...unarchivedLocal.filter(b => b.key !== primary?.key),
      ...unarchivedRemote,
    ].sort((a, b) => botActivityTime(b) - botActivityTime(a) || a.botId.localeCompare(b.botId));

    const archived = [...allLocal.filter(b => Boolean(b.archivedAt)), ...allRemote.filter(b => Boolean(b.archivedAt))]
      .sort((a, b) => (Date.parse(b.archivedAt || '') || 0) - (Date.parse(a.archivedAt || '') || 0));

    const allItems = [...(primary ? [primary] : []), ...regularBots, ...archived];
    return { primaryBot: primary, listBotItems: regularBots, archivedBots: archived, allBotItems: allItems };
  }, [localBots, remoteBots, remoteDevices, remoteProfiles, remoteConnected, remoteIdentity, resolvedLocalDeviceId, avatarVersion, t]);

  // F2 + D1: 合并外壳 IPC/中心重连与远端状态，冷启动存在远端 Bot 缓存时首帧即进入 'connecting'。
  const cachedRemoteBotsCount = useMemo(
    () => remoteBots.filter(bot => !resolvedLocalDeviceId || bot.deviceId !== resolvedLocalDeviceId).length,
    [remoteBots, resolvedLocalDeviceId],
  );
  const hasConfiguredCenter = centerConn.hasSavedCenter || hasRemoteConfigured;
  const filesCenterAvailable = Boolean(
    inTauriUi &&
      (!centerConn.initialized || hasConfiguredCenter || centerConn.ready || centerConn.displayReady),
  );
  filesCenterAvailableRef.current = filesCenterAvailable;
  const effectiveFilesTransport = filesCenterAvailable ? mobileFilesTransport : null;
  const [centerFilesVersion, setCenterFilesVersion] = useState(0);

  useEffect(() => {
    if (!effectiveFilesTransport?.subscribeInvalidation) return;
    return effectiveFilesTransport.subscribeInvalidation(() => {
      setCenterFilesVersion(v => v + 1);
    });
  }, [effectiveFilesTransport]);

  useEffect(() => {
    if (!active) return;
    let hiddenAt: number | null = typeof document !== 'undefined' && document.hidden ? Date.now() : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onVisibility = () => {
      if (document.hidden) {
        if (hiddenAt === null) hiddenAt = Date.now();
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        return;
      }
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        if (document.hidden) return;
        const startedHiddenAt = hiddenAt;
        hiddenAt = null;
        const hiddenDurationMs = startedHiddenAt !== null ? Math.max(0, Date.now() - startedHiddenAt) : 0;
        if (hiddenDurationMs < HOST_SHORT_HIDDEN_SKIP_MS) return;
        setCenterFilesVersion(v => v + 1);
      }, HOST_FOREGROUND_DEBOUNCE_MS);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active]);

  useEffect(() => {
    setCenterFilesVersion(v => v + 1);
  }, [connectionEpoch, activeCenter]);
  const connectionPhase: ConnectionPhase = useConnectionPhase({
    ipcReconnecting: shellConnPhase.ipcReconnecting,
    centerReconnecting: shellConnPhase.centerReconnecting || centerConn.reconnecting,
    centerConnecting: shellConnPhase.centerConnecting || centerConn.connecting,
    centerReady: centerConn.ready,
    centerError: centerConn.error || shellConnPhase.centerError || null,
    hasConfiguredCenter,
    remoteConnected,
    hasCachedRemoteBots: cachedRemoteBotsCount > 0,
  });
  const connectionDetail =
    centerConn.error ||
    shellConnPhase.detail ||
    (centerConn.status?.error ? errorText(centerConn.status.error) : '') ||
    '';

  const localBotsHydrated =
    localBots.length > 0 ||
    (localHost !== undefined && (localBotsLoaded || localHost.phase !== 'running'));
  const remoteBotsHydrated =
    !hasConfiguredCenter ||
    remoteBots.length > 0 ||
    remoteBotsSettled ||
    directoryReadFailed ||
    (!remoteConnected && !centerConn.connecting && connectionPhase !== 'connecting');
  const botsHydrated = localBotsHydrated && remoteBotsHydrated;

  const activeBot = useMemo<MobileBotItem | null>(() => {
    if (!activeBotKey) return null;
    if (primaryBot && activeBotKey === primaryBot.key) return primaryBot;
    return allBotItems.find(b => b.key === activeBotKey) ?? null;
  }, [activeBotKey, primaryBot, allBotItems]);
  const nativeBrowserBotId = activeBot?.hostKind === 'local' ? activeBot.botId : null;
  const nativeBrowserOwner = useMemo(() => ({ botId: nativeBrowserBotId }), [nativeBrowserBotId]);
  const nativeBrowserOwnerRef = useRef<typeof nativeBrowserOwner | null>(null);
  nativeBrowserOwnerRef.current = screen === 'bot-browser' ? nativeBrowserOwner : null;
  const androidNativePresenter = useMemo(() => nativeBrowserBotId
    ? createAndroidNativePresenter(nativeBrowserBotId, mobileLocalRequest, () => nativeBrowserOwnerRef.current === nativeBrowserOwner)
    : undefined, [nativeBrowserBotId, nativeBrowserOwner]);
  useEffect(() => () => { void androidNativePresenter?.clear(); }, [androidNativePresenter]);

  // C4: 查找导航栈中最顶层的 chat 条目，并以其 botKey 解析保活 ChatScreen 的目标 Bot，
  // 防止 chat(A) -> bot-profile(A) -> ... -> bot-profile(B) 时误切换隐藏态 ChatScreen 的 Bot 或重挂 RemotePendingComposer。
  const topmostChatEntry = useMemo(() => {
    for (let i = nav.stack.length - 1; i >= 0; i -= 1) {
      if (nav.stack[i].screen === 'chat') return nav.stack[i];
    }
    return null;
  }, [nav.stack]);
  const chatScreenBot = useMemo<MobileBotItem | null>(() => {
    if (!topmostChatEntry) return null;
    if (screen === 'chat' && activeBot) return activeBot;
    const targetKey = topmostChatEntry.botKey;
    if (targetKey) {
      if (primaryBot && targetKey === primaryBot.key) return primaryBot;
      const found = allBotItems.find(b => b.key === targetKey);
      if (found) return found;
    }
    return activeBot;
  }, [topmostChatEntry, screen, activeBot, primaryBot, allBotItems]);

  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const chatMessagesContentRef = useRef<HTMLDivElement | null>(null);
  const chatScrollAnchorsRef = useRef(new Map<string, ChatScrollAnchor>());
  const pendingChatAnchorRestoreRef = useRef<{ targetKey: string; anchor: ChatScrollAnchor } | null>(null);
  const chatTargetKeyRef = useRef('');
  const [chatHasNewContent, setChatHasNewContent] = useState(false);
  const chatStick = useStickToBottom(chatScrollRef, chatMessagesContentRef, {
    enabled: screen === 'chat' && Boolean(chatScreenBot),
    onStickChange: stuck => {
      if (stuck) {
        setChatHasNewContent(prev => (prev ? false : prev));
      }
    },
  });
  const saveCurrentChatAnchor = useCallback(() => {
    if (nav.stackRef.current.at(-1)?.screen !== 'chat') return;
    const key = chatTargetKeyRef.current;
    if (!key || pendingChatAnchorRestoreRef.current?.targetKey === key) return;
    const anchor = captureChatScrollAnchor(chatScrollRef.current);
    if (anchor) {
      rememberChatValue(chatScrollAnchorsRef.current, key, anchor);
    }
  }, [nav.stackRef]);
  const forceChatScrollBottom = useCallback(() => {
    setChatHasNewContent(false);
    pendingChatAnchorRestoreRef.current = null;
    if (chatTargetKeyRef.current) {
      rememberChatValue(chatScrollAnchorsRef.current, chatTargetKeyRef.current, { atBottom: true });
    }
    chatStick.scrollToBottom({ behavior: 'auto', forceStick: true });
  }, [chatStick.scrollToBottom]);
  const jumpToLatestMessages = useCallback(() => {
    setChatHasNewContent(false);
    pendingChatAnchorRestoreRef.current = null;
    if (chatTargetKeyRef.current) {
      rememberChatValue(chatScrollAnchorsRef.current, chatTargetKeyRef.current, { atBottom: true });
    }
    chatStick.scrollToBottom({ behavior: 'smooth', forceStick: true });
  }, [chatStick.scrollToBottom]);

  /** 群聊/私聊读取来源：本机走只读适配器，远端按 host 分组固定其真实 identity，不污染全局 identity。
      离线仍保留同账户来源（hook 内部停请求、保留最近快照）；targetApi 只按真实设备在线状态收敛。 */
  // scopeConversationSources 只按「内容签名」重建：allBotItems/remoteDevices 每轮目录
  // 刷新都换引用，数组/Map 依赖会让 detail 不断拿到新 api Proxy；改为内容相同的
  // 字符串签名作依赖（名字/在线/设备集合/代际真实变化才重建），不新增缓存层。
  const knownBotsSig = JSON.stringify(
    allBotItems
      .map(item => [
        item.deviceId,
        item.botId,
        item.role,
        Boolean(item.isPrimary),
        item.hostLabel ?? '',
        item.platform ?? '',
        item.description ?? '',
      ] as const)
      .sort((a, b) => a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)),
  );
  const remoteScopeHostSig = [...new Set(
    allBotItems.filter(item => item.hostKind === 'remote').map(item => item.hostId),
  )].sort().join('\u0001');
  // 设备签名含在线布尔：同 remoteConnected 下单设备上下线必须重建 targetApi。
  const remoteDeviceNameSig = remoteDevices
    .map(d => d.deviceId + '\u0001' + (d.displayName ?? '') + '\u0001' + Boolean(d.online))
    .join('\u0002');
  // Scopes knownBots prop 与群头像共用：同一内容签名，目录同内容刷新引用稳定；透传自然设备标签/平台/简介。
  const knownBots = useMemo(
    () => allBotItems.map(item => ({
      deviceId: item.deviceId,
      botId: item.botId,
      role: item.role,
      isPrimary: Boolean(item.isPrimary),
      deviceName: item.hostLabel,
      hostLabel: item.hostLabel,
      platform: item.platform,
      description: item.description,
    })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [knownBotsSig],
  );
  const scopeConversationSources = useMemo<ScopeConversationSource[]>(() => {
    // 内部按当前同内容值构建：sig 相同即语义相同，重建结果是同值数组。
    const remoteHostIds = remoteScopeHostSig ? remoteScopeHostSig.split('\u0001') : [];
    const nameByDevice = new Map(remoteDevices.map(d => [d.deviceId, d.displayName]));
    const sources: ScopeConversationSource[] = [];
    const localIdentity = localScopeApi?.identity;
    if (localScopeApi && localIdentity) {
      sources.push({
        api: localScopeApi,
        identity: localIdentity,
        bots: knownBots,
        label: t('本机', 'Local'),
      });
    }
    const api = remoteClientRef.current?.api;
    if (api && remoteIdentity) {
      for (const hostId of remoteHostIds) {
        const identity = api.identityForTarget(hostId);
        if (!identity) continue;
        const deviceOnline = Boolean(remoteConnected && remoteDevices.find(d => d.deviceId === hostId)?.online);
        // 冻结 identity 到该 host：list/详情读取不能依赖可变的全局 target；
        // 离线来源仍在（transportConnected=false），保留已缓存列表不静默清空。
        sources.push({
          api: targetApi(api, hostId, deviceOnline),
          identity,
          bots: knownBots,
          label: nameByDevice.get(hostId) || t('未命名设备', 'Unnamed device'),
        });
      }
    }
    return sources;
    // 依赖全是内容签名标量 + 真实身份标量；目录刷新同内容不重建，不同内容才重建。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localScopeApi, localHost?.deviceId, knownBotsSig, remoteScopeHostSig, remoteDeviceNameSig,
      remoteIdentity?.generation, remoteIdentity?.profileId, remoteIdentity?.kind, remoteConnected, t]);

  /**
   * 群聊写端：复用中心/中继连接的完整 DesktopPanelApi（同一份 pending 账本），
   * 不新造本机写适配器。members 固定打 scope.authorityDeviceId（只有 authority 可
   * updateScope，null 不伪造目标）；send 打当前成员所在 Host —— 本机成员优先本机，
   * 其次在线 authority 成员、其他在线成员，全离线保留稳定成员目标供排队。
   * local profile 的 identityForTarget 不能跨设备（api.ts 会抛），远端目标只在 relay 时取。
   */
  const roomWriteTargetApiMap = useMemo(() => {
    const api = remoteClientRef.current?.api;
    if (!api || !remoteIdentity) return new Map<string, DesktopPanelApi>();
    const localId = localHost?.deviceId;
    const running = localHost?.phase === 'running';
    const candidates = new Set<string>(remoteDevices.map(d => d.deviceId));
    if (localId) candidates.add(localId);
    const map = new Map<string, DesktopPanelApi>();
    for (const deviceId of candidates) {
      const online = deviceId === localId
        ? running
        : Boolean(remoteConnected && remoteDevices.some(d => d.deviceId === deviceId && d.online));
      // local profile 的 identityForTarget 只能绑当前 targetDeviceId：跨设备候选没有
      // 写端，跳过而非回环本机（远端 authority 不得别名为本机）。targetApi 内部调用
      // identityForTarget，异常时跳过该设备即可。
      if (remoteIdentity.kind === 'local' && deviceId !== remoteIdentity.targetDeviceId) continue;
      try {
        map.set(deviceId, targetApi(api, deviceId, online));
      } catch {
        continue;
      }
    }
    return map;
    // 依赖为内容签名/标量：目录同内容刷新不重建 Proxy，在线布尔真实变化才重建。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteIdentity?.profileId, remoteIdentity?.kind, remoteIdentity?.targetDeviceId,
      remoteIdentity?.generation, remoteConnected, remoteDeviceNameSig, localHost?.deviceId, localHost?.phase]);

  const roomSendDeviceIdOf = useCallback((scope: ScopeInfo): string => {
    const memberDevices = scope.scope.members.map(m => m.deviceId);
    const localId = localHost?.deviceId;
    if (localId && localHost?.phase === 'running' && memberDevices.includes(localId)) return localId;
    const authority = scope.authorityDeviceId;
    if (authority && memberDevices.includes(authority) && remoteDevices.some(d => d.deviceId === authority && d.online)) {
      return authority;
    }
    const onlineMember = memberDevices.find(id => remoteDevices.some(d => d.deviceId === id && d.online));
    if (onlineMember) return onlineMember;
    if (authority && memberDevices.includes(authority)) return authority;
    return memberDevices[0] ?? '';
    // 在线布尔已含在 remoteDeviceNameSig；目录同内容刷新不换 resolver 引用。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localHost?.deviceId, localHost?.phase, remoteDeviceNameSig]);

  const resolveRoomApi = useCallback<RoomApiResolver>((scope, purpose) => {
    const target = purpose === 'members' ? scope.authorityDeviceId : roomSendDeviceIdOf(scope);
    if (!target) return null;
    return roomWriteTargetApiMap.get(target) ?? null;
  }, [roomSendDeviceIdOf, roomWriteTargetApiMap]);

  /**
   * DM 成员只读端解析器：本机成员优先直连 localScopeApi（Binder IPC，不依赖中心中继在线）；
   * 远端成员优先命中非本机的 scopeConversationSources，再回退 roomWriteTargetApiMap。
   * 依赖全为内容签名稳定引用，目录同内容轮询不换引用。
   */
  const resolveMemberApi = useCallback<MemberApiResolver>((deviceId) => {
    if (!deviceId) return null;
    if (localHost?.deviceId && deviceId === localHost.deviceId) {
      return localScopeApi;
    }
    const remoteSource = scopeConversationSources.find(
      s => s.api !== localScopeApi && s.identity?.targetDeviceId === deviceId,
    );
    if (remoteSource) return remoteSource.api;
    return roomWriteTargetApiMap.get(deviceId) ?? null;
  }, [localScopeApi, localHost?.deviceId, scopeConversationSources, roomWriteTargetApiMap]);

  // 群成员候选只收未归档 Bot；字段与 ScopeBotInfo 一致（含 hostLabel/platform/description）。
  // 独立签名含归档布尔与展示信息：归档/恢复或设备标签变化必须重建候选，目录同内容刷新引用稳定。
  const memberCandidatesSig = JSON.stringify(
    allBotItems
      .map(item => [
        item.deviceId,
        item.botId,
        item.role,
        Boolean(item.isPrimary),
        Boolean(item.archivedAt),
        item.hostLabel ?? '',
        item.platform ?? '',
        item.description ?? '',
      ] as const)
      .sort((a, b) => a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)),
  );
  const roomMemberCandidates = useMemo(
    () => allBotItems.filter(item => !item.archivedAt).map(item => ({
      deviceId: item.deviceId,
      botId: item.botId,
      role: item.role,
      isPrimary: Boolean(item.isPrimary),
      deviceName: item.hostLabel,
      hostLabel: item.hostLabel,
      platform: item.platform,
      description: item.description,
    })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [memberCandidatesSig],
  );

  // H4: 置顶与群聊缓存分区提升到 useScopeConversations 之前，首帧直接同步读取 active-center-url 缓存。
  const pinStorageScope = useMemo(
    () =>
      readInitialCenterPartitionKey({
        activeCenterUrl: activeCenter,
        savedCenterUrl: centerConn.saved?.url,
        centerConnUrl: centerConn.url,
        allowCachedCenterUrl: !centerConn.initialized || centerConn.hasSavedCenter,
        remoteProfileId: remoteIdentity?.profileId,
        remoteKind: remoteIdentity?.kind,
        localDeviceId: resolvedLocalDeviceId || undefined,
      }),
    [
      activeCenter,
      centerConn.initialized,
      centerConn.hasSavedCenter,
      centerConn.saved?.url,
      centerConn.url,
      remoteIdentity?.profileId,
      remoteIdentity?.kind,
      resolvedLocalDeviceId,
    ],
  );

  useEffect(() => {
    const liveUrl = (activeCenter || centerConn.saved?.url || '').trim();
    if (liveUrl) {
      writeActiveCenterUrlCache(liveUrl);
    } else if (centerConn.initialized && !centerConn.hasSavedCenter && !activeCenter) {
      writeActiveCenterUrlCache(null);
    }
  }, [activeCenter, centerConn.initialized, centerConn.hasSavedCenter, centerConn.saved?.url]);

  const awaitingRoomSources =
    hasConfiguredCenter &&
    !remoteConnected &&
    (centerConn.connecting || connectionPhase === 'connecting');

  const {
    items: roomConversations,
    hasHydrated: roomConversationsHydrated,
    error: roomConversationsError,
    refresh: refreshRoomConversations,
    markDeleted: markRoomConversationDeleted,
  } = useScopeConversations(scopeConversationSources, active && screen === 'hub', 'room', {
    partitionKey: pinStorageScope,
    awaitingSources: awaitingRoomSources,
  });
  // 下拉刷新用最新 refresh：ref 免除把 hook 返回值塞进 triggerHubRefresh 依赖。
  const refreshRoomConversationsRef = useRef(refreshRoomConversations);
  refreshRoomConversationsRef.current = refreshRoomConversations;
  const markRoomConversationDeletedRef = useRef(markRoomConversationDeleted);
  markRoomConversationDeletedRef.current = markRoomConversationDeleted;

  const boardTargets: BotBoardTarget[] = allBotItems.filter(bot => !bot.archivedAt).map(bot => ({
    key: botBoardKey(pinStorageScope, bot.deviceId, bot.botId),
    hostKey: JSON.stringify([bot.hostKind, bot.deviceId]),
    generation: JSON.stringify([connectionEpoch, remoteIdentity?.generation, localHost?.phase, pinStorageScope]),
    botId: bot.botId,
    name: bot.role,
    deviceName: bot.hostKind === 'local' ? bot.hostLabel : remoteDevices.find(device => device.deviceId === bot.deviceId)?.displayName || t('远程设备', 'Remote device'),
    avatarKey: botAvatarKey(bot),
    isPrimary: bot.isPrimary,
    online: bot.hostKind === 'local' ? localHost?.phase === 'running' : !!bot.online && remoteConnected,
    read: async botIds => {
      if (bot.hostKind === 'local') {
        const envelope = await BotHost.call({ method: 'getBotBoard', params: { botIds } });
        return envelope.result as BotBoardSnapshot;
      }
      if (!bot.remoteIdentity || !remoteClientRef.current) throw new Error('Host unavailable');
      return remoteClientRef.current.api.call(bot.remoteIdentity, 'getBotBoard', { botIds });
    },
  }));
  const activeBoardTarget = activeBot
    ? boardTargets.find(target => target.key === botBoardKey(pinStorageScope, activeBot.deviceId, activeBot.botId))
    : undefined;
  const board = useBotBoard(
    screen === 'board' ? boardTargets : activeBoardTarget ? [activeBoardTarget] : [],
    active && (screen === 'board' || screen === 'chat'),
  );

  // 同一中心可以更换绑定；任务与未读记录同时按中心地址、已确认身份及档案隔离。
  const taskScopeKey = `${pinStorageScope}|${centerAccountId ?? ''}|${remoteIdentity?.profileId ?? ''}|${remoteIdentity?.kind ?? ''}`;
  const taskScopeRef = useRef(taskScopeKey);
  const taskScopeEpochRef = useRef(0);
  if (taskScopeRef.current !== taskScopeKey) {
    taskScopeRef.current = taskScopeKey;
    taskScopeEpochRef.current += 1;
  }

  const localRunning = localHost?.phase === 'running';
  const taskTransport = useMemo<TaskTransportFn | null>(() => {
    const remoteApi = remoteClientRef.current?.api;
    const expectedScope = taskScopeKey;
    const expectedEpoch = taskScopeEpochRef.current;
    const ensureCurrentScope = () => {
      if (taskScopeRef.current !== expectedScope || taskScopeEpochRef.current !== expectedEpoch) {
        throw new Error(t('任务作用域已切换', 'Task scope changed'));
      }
    };
    if (remoteConnected && remoteIdentity && remoteApi) {
      return async (input) => {
        ensureCurrentScope();
        try {
          const res = await (remoteApi.broker as (id: DesktopIdentity, op: string, params: unknown) => Promise<unknown>)(
            remoteIdentity,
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
          if (!isUnsupported) throw err;
          if (localHostRef.current?.phase === 'running') {
            const envelope = await BotHost.call({ method: 'manageTasks', params: input });
            ensureCurrentScope();
            return envelope.result;
          }
          const fallbackDeviceId =
            remoteIdentity.kind === 'local'
              ? remoteIdentity.targetDeviceId
              : (remoteDevices.find((d) => d.online)?.deviceId ?? remoteIdentity.targetDeviceId);
          if (!fallbackDeviceId) throw err;
          const res = await (remoteApi.call as (id: DesktopIdentity, method: string, params: unknown) => Promise<unknown>)(
            remoteApi.identityForTarget(fallbackDeviceId),
            'manageTasks',
            input,
          );
          ensureCurrentScope();
          return res;
        }
      };
    }
    if (localRunning) {
      return async (input) => {
        ensureCurrentScope();
        const envelope = await BotHost.call({ method: 'manageTasks', params: input });
        ensureCurrentScope();
        return envelope.result;
      };
    }
    return null;
  }, [remoteConnected, remoteIdentity, remoteDevices, localRunning, taskScopeKey, t]);

  const taskChangeFeed = useMemo<TaskChangeFeed | null>(() => {
    const remoteApi = remoteClientRef.current?.api;
    if (
      !remoteConnected ||
      !remoteIdentity ||
      remoteIdentity.kind === 'local' ||
      !remoteApi?.taskChangeFeedAvailable
    ) {
      return null;
    }
    const sessionIdentity: DesktopIdentity = {
      profileId: remoteIdentity.profileId,
      targetDeviceId: '',
      kind: remoteIdentity.kind,
      generation: remoteIdentity.generation,
    };
    const expectedScope = taskScopeKey;
    const expectedEpoch = taskScopeEpochRef.current;
    const ensureCurrentScope = () => {
      if (taskScopeRef.current !== expectedScope || taskScopeEpochRef.current !== expectedEpoch) {
        throw new Error(t('任务作用域已切换', 'Task scope changed'));
      }
    };
    return createDesktopTaskChangeFeed(async (params) => {
      ensureCurrentScope();
      try {
        const res = await remoteApi.broker(remoteApi.identity ?? sessionIdentity, 'global_task_changes', params);
        ensureCurrentScope();
        return res;
      } catch (err) {
        ensureCurrentScope();
        const e = err as { code?: unknown; message?: unknown } | null;
        const msg = typeof e?.message === 'string' ? e.message : String(err ?? '');
        if (
          e?.code === 'INVALID_ARGUMENT' ||
          /unsupported desktop broker operation|unknown desktop client operation|unsupported client operation/i.test(msg)
        ) {
          return { supported: false };
        }
        throw err;
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remoteConnected, remoteIdentity?.profileId, remoteIdentity?.kind, remoteIdentity?.generation, taskScopeKey, t]);

  const globalTasks = useGlobalTasks({
    transport: taskTransport,
    enabled: active && taskTransport !== null,
    scopeKey: taskScopeKey,
    draftStorageKey: `e-launcher:task-create-draft:v1:${pinStorageScope}`,
    includeHistory: screen === 'tasks',
    changeFeed: taskChangeFeed,
  });

  const clearedTaskScopeRef = useRef(taskScopeKey);
  useEffect(() => {
    if (clearedTaskScopeRef.current === taskScopeKey) return;
    clearedTaskScopeRef.current = taskScopeKey;
    setActiveTaskId(null);
    setCreatingTask(false);
    setTaskInitialEditMode(false);
    setJumpedTaskQuote(null);
    setWaitingTaskOffsetByBot({});
    setTaskReturnId(null);
    setTaskBannerBusy(false);
    setTaskBoardNotice('');
    taskFetchAttemptedRef.current.clear();
    setTaskActionFailures({});
    setRetryingTaskActionKey(null);
    const currentNav = nav.stackRef.current[nav.stackRef.current.length - 1];
    if (currentNav?.screen === 'tasks' && currentNav.taskId) {
      nav.replaceTop({ ...currentNav, taskId: null });
    }
  }, [taskScopeKey, nav.replaceTop, nav.stackRef]);

  const wasTasksScreenRef = useRef(screen === 'tasks');
  useEffect(() => {
    const isTasks = screen === 'tasks';
    if (wasTasksScreenRef.current && !isTasks) {
      if (globalTasks.createDraft.trim()) {
        globalTasks.markDraftLeftUnpublished();
      }
      setCreatingTask(false);
      setTaskInitialEditMode(false);
      setTaskBoardNotice('');
    }
    wasTasksScreenRef.current = isTasks;
  }, [screen, globalTasks.createDraft, globalTasks.markDraftLeftUnpublished]);

  const taskBotOptions = useMemo<TaskBotOption[]>(() => {
    return allBotItems
      .filter((b) => !b.archivedAt)
      .map((b) => ({
        deviceId: b.deviceId,
        botId: b.botId,
        name: b.role,
        description: b.description,
        online: b.hostKind === 'local' ? localRunning : Boolean(b.online && remoteConnected),
        avatar: botAvatarKey(b),
        isPrimary: Boolean(b.isPrimary),
      }));
  }, [allBotItems, localRunning, remoteConnected]);

  const activeBotTopicKey = activeBot ? `${activeBot.deviceId}:${activeBot.botId}` : '';
  const activeBotJumpedTaskId =
    activeBot &&
    jumpedTaskQuote &&
    jumpedTaskQuote.deviceId === activeBot.deviceId &&
    jumpedTaskQuote.botId === activeBot.botId
      ? jumpedTaskQuote.taskId
      : null;
  const activeBotJumpedStepId =
    activeBot &&
    jumpedTaskQuote &&
    jumpedTaskQuote.deviceId === activeBot.deviceId &&
    jumpedTaskQuote.botId === activeBot.botId
      ? jumpedTaskQuote.stepId
      : null;

  useEffect(() => {
    if (!active || !taskTransport) return;
    const candidateIds = [activeBotJumpedTaskId, taskReturnId].filter((id): id is string => Boolean(id));
    for (const tid of candidateIds) {
      if (globalTasks.tasks.some((item) => item.id === tid)) continue;
      const attemptKey = `${taskScopeKey}|${tid}`;
      if (taskFetchAttemptedRef.current.has(attemptKey)) continue;
      taskFetchAttemptedRef.current.add(attemptKey);
      void globalTasks.getTask(tid).catch(() => {
        // 列表截断补充查询失败时保留静态回退，不阻塞聊天主流程。
      });
    }
  }, [active, taskTransport, activeBotJumpedTaskId, taskReturnId, globalTasks, taskScopeKey]);

  const activeBotTaskContext = useMemo(
    () =>
      activeBot
        ? resolveBotChatTaskContext({
            tasks: globalTasks.tasks,
            botDeviceId: activeBot.deviceId,
            botId: activeBot.botId,
            jumpedTaskId: activeBotJumpedTaskId,
            jumpedStepId: activeBotJumpedStepId,
            waitingOffset: waitingTaskOffsetByBot[activeBotTopicKey] ?? 0,
          })
        : {
            waitingTasks: [],
            waitingIndex: 0,
            linkedTask: null,
            focusedStep: null,
            promptTask: null,
            showQuoteStrip: false,
            taskPrefix: '',
          },
    [
      activeBot,
      globalTasks.tasks,
      activeBotJumpedTaskId,
      activeBotJumpedStepId,
      waitingTaskOffsetByBot,
      activeBotTopicKey,
    ],
  );
  const activeBotLinkedTask = activeBotTaskContext.linkedTask;
  const activeBotFocusedStep = activeBotTaskContext.focusedStep;
  const activeBotBannerTask = activeBotTaskContext.linkedTask;
  const activeBotTaskPrefix = activeBotTaskContext.taskPrefix;

  const taskActionFailureKey = useCallback(
    (spec: Pick<PendingTaskChatActionInput, 'scopeKey' | 'botKey' | 'kind' | 'taskId'>) =>
      `${spec.scopeKey}|${spec.botKey}|${spec.kind}|${spec.taskId}`,
    [],
  );

  const executeTaskChatAction = useCallback(
    async (
      spec: PendingTaskChatActionInput,
      options?: { expectedRevision?: number; throwOnError?: boolean },
    ): Promise<boolean> => {
      const failureKey = taskActionFailureKey(spec);
      try {
        if (spec.kind === 'answer_prompt') {
          await globalTasks.answerPrompt(spec.taskId, spec.answer, options?.expectedRevision);
        } else if (spec.kind === 'confirm_plan') {
          await globalTasks.confirmPlan(spec.taskId, options?.expectedRevision);
        } else {
          await globalTasks.updateTask(spec.payload);
        }
        if (taskScopeRef.current !== spec.scopeKey) return false;
        taskFailureRevisionRef.current.delete(failureKey);
        setTaskActionFailures((prev) => {
          if (!prev[failureKey]) return prev;
          const next = { ...prev };
          delete next[failureKey];
          return next;
        });
        return true;
      } catch (err) {
        if (taskScopeRef.current !== spec.scopeKey) return false;
        if (typeof options?.expectedRevision === 'number') {
          taskFailureRevisionRef.current.set(failureKey, options.expectedRevision);
        }
        setTaskActionFailures((prev) => ({
          ...prev,
          [failureKey]: { ...spec, error: errorText(err) },
        }));
        if (options?.throwOnError) {
          throw err;
        }
        return false;
      }
    },
    [globalTasks, taskActionFailureKey],
  );

  const retryTaskChatAction = useCallback(
    async (failure: PendingTaskChatAction) => {
      const failureKey = taskActionFailureKey(failure);
      const expectedRevision = taskFailureRevisionRef.current.get(failureKey);
      setRetryingTaskActionKey(failureKey);
      try {
        await executeTaskChatAction(failure, { expectedRevision });
      } finally {
        setRetryingTaskActionKey((cur) => (cur === failureKey ? null : cur));
      }
    },
    [executeTaskChatAction, taskActionFailureKey],
  );

  const dismissTaskChatAction = useCallback(
    (failure: PendingTaskChatAction) => {
      const failureKey = taskActionFailureKey(failure);
      taskFailureRevisionRef.current.delete(failureKey);
      setTaskActionFailures((prev) => {
        if (!prev[failureKey]) return prev;
        const next = { ...prev };
        delete next[failureKey];
        return next;
      });
    },
    [taskActionFailureKey],
  );

  const handleTaskMessageAccepted = useCallback(
    (
      linkedTaskSnapshot: GlobalTask | null,
      rawText: string,
      botInfo: { deviceId: string; botId: string; role: string },
      capturedScope: string,
    ) => {
      if (!linkedTaskSnapshot || !rawText) return;
      const botKey = `${botInfo.deviceId}:${botInfo.botId}`;
      if (
        linkedTaskSnapshot.pendingPrompt?.kind === 'question' &&
        isTaskWaitingForBot(linkedTaskSnapshot, botInfo.deviceId, botInfo.botId)
      ) {
        void executeTaskChatAction({
          kind: 'answer_prompt',
          scopeKey: capturedScope,
          botKey,
          taskId: linkedTaskSnapshot.id,
          taskTitle: linkedTaskSnapshot.title,
          answer: rawText,
        });
      } else if (
        linkedTaskSnapshot.pendingPrompt?.kind === 'plan' &&
        isTaskWaitingForBot(linkedTaskSnapshot, botInfo.deviceId, botInfo.botId)
      ) {
        void executeTaskChatAction({
          kind: 'update_task',
          scopeKey: capturedScope,
          botKey,
          taskId: linkedTaskSnapshot.id,
          taskTitle: linkedTaskSnapshot.title,
          payload: {
            taskId: linkedTaskSnapshot.id,
            fromChatBotId: botInfo.botId,
            fromChatDeviceId: botInfo.deviceId,
            logText: t(`${botInfo.role} 对话补充：${rawText.slice(0, 120)}`, `${botInfo.role} chat note: ${rawText.slice(0, 120)}`),
          },
        });
      }
    },
    [executeTaskChatAction, t],
  );

  const botPinKey = useCallback((bot: { deviceId: string; botId: string }) => `bot:${bot.deviceId}:${bot.botId}`, []);
  const roomPinKey = useCallback((scopeId: string) => `room:${scopeId}`, []);
  const unreadNamespace = pinStorageScope.startsWith('center:')
    ? (centerAccountId ? JSON.stringify([pinStorageScope, centerAccountId]) : null)
    : (centerConn.initialized && pinStorageScope !== 'local:local' ? pinStorageScope : null);
  const chatPins = useChatPins(unreadNamespace ?? pinStorageScope);
  const unreadRows = useMemo(() => [
    ...allBotItems.filter(item => !item.archivedAt).map(item => ({
      key: botPinKey(item),
      primaryConversationId: item.primaryConversationId,
      lastReply: item.lastReply,
      lastMessageAt: item.lastPreview?.trim() ? item.lastActivityAt ?? null : null,
    })),
    ...roomConversations.map(room => ({
      key: roomPinKey(room.scope.scope.scopeId),
      lastMessageAt: room.lastActivityAt,
      messageId: room.lastMessageId,
    })),
  ], [allBotItems, roomConversations, botPinKey, roomPinKey]);
  const { unread: unreadConversationKeys, unreadAfter, confirmed, points, markViewed, markRoomHistoryViewed, onDmRows } = useConversationUnread(
    unreadNamespace, unreadRows,
    active && remoteConnected && centerConn.ready && confirmedCenter ? remoteClientRef.current?.api : undefined, chatPins,
  );

  // 群聊和普通 Bot 混排：key 统一为 bot:${deviceId}:${botId} / room:${scopeId}。
  // 置顶项按 pinnedKeys 顺序排在列表最上（不随消息时间变），普通项按最近时间倒序；
  // 仅顶部 Hero 的本机主 Bot 不参与列表置顶，下方列表中的远端主 Bot 属于普通列表项可置顶/拖动。
  const mixedHubItems = useMemo(() => {
    const entries: {
      key: string;
      pinKey: string;
      pinned: boolean;
      pinIndex: number;
      bot?: UnifiedBotItem;
      room?: ScopeConversation;
      sortMs: number;
    }[] = [];
    for (const item of listBotItems) {
      const pKey = botPinKey(item);
      const canPin = !item.archivedAt && item.key !== primaryBot?.key;
      const pIdx = canPin ? chatPins.pinnedKeys.indexOf(pKey) : -1;
      entries.push({
        key: pKey,
        pinKey: pKey,
        pinned: pIdx !== -1,
        pinIndex: pIdx,
        bot: item,
        sortMs: botActivityTime(item),
      });
    }
    for (const room of roomConversations) {
      const pKey = roomPinKey(room.scope.scope.scopeId);
      const pIdx = chatPins.pinnedKeys.indexOf(pKey);
      entries.push({
        key: pKey,
        pinKey: pKey,
        pinned: pIdx !== -1,
        pinIndex: pIdx,
        room,
        sortMs: Date.parse(room.lastActivityAt || '') || 0,
      });
    }
    entries.sort((a, b) => {
      if (a.pinned && b.pinned) return a.pinIndex - b.pinIndex;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.sortMs - a.sortMs || a.key.localeCompare(b.key);
    });
    return entries;
  }, [listBotItems, primaryBot?.key, roomConversations, botPinKey, roomPinKey, chatPins.pinnedKeys]);

  const filteredMixedHubItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return mixedHubItems;
    return mixedHubItems.filter(entry => {
      if (entry.bot) {
        const item = entry.bot;
        return (
          item.role.toLowerCase().includes(q) ||
          item.hostLabel.toLowerCase().includes(q) ||
          (item.lastPreview ?? '').toLowerCase().includes(q) ||
          (item.description ?? '').toLowerCase().includes(q)
        );
      }
      const room = entry.room!;
      return room.title.toLowerCase().includes(q) || room.lastPreview.toLowerCase().includes(q);
    });
  }, [mixedHubItems, searchQuery]);

  // 当前可见置顶项 key 列表；重排时将可见顺序合并回完整 pinnedKeys，过滤/搜索不丢隐藏 pins。
  const visiblePinnedKeys = useMemo(
    () => filteredMixedHubItems.filter(e => e.pinned).map(e => e.pinKey),
    [filteredMixedHubItems],
  );
  const handleReorderPinnedKeys = useCallback(
    (nextVisibleKeys: string[]) => {
      const visibleSet = new Set(visiblePinnedKeys);
      let cursor = 0;
      const merged = chatPins.pinnedKeys.map(k => (visibleSet.has(k) ? nextVisibleKeys[cursor++] ?? k : k));
      for (; cursor < nextVisibleKeys.length; cursor++) {
        const k = nextVisibleKeys[cursor];
        if (!merged.includes(k)) merged.push(k);
      }
      chatPins.reorderPins(merged);
    },
    [visiblePinnedKeys, chatPins],
  );

  const openScopeConversation = (item: ScopeConversation, initialSettingsOpen = false) => {
    saveCurrentChatAnchor();
    setHubContextMenu(null);
    setHubAddMenuOpen(false);
    setChatTopMenuOpen(false);
    setComposerMenuOpen(false);
    setChatSearchOpen(false);
    setChatSearchQuery('');
    setRoomSettingsOpen(initialSettingsOpen);
    setScopeConversationTarget(item);
    if (screen === 'group-create') {
      nav.replaceTop({ screen: 'conversation' });
    } else {
      nav.push({ screen: 'conversation' });
    }
  };

  const openBotDmList = (bot: UnifiedBotItem) => {
    // 从聊天进入私聊时记录滚动锚点：返回主聊天时恢复原位，不强制滚底。
    saveCurrentChatAnchor();
    // 进入私聊前收起主聊天临时控件（更多菜单/输入框菜单/搜索），返回时不拦截逐级返回。
    setHubContextMenu(null);
    setChatTopMenuOpen(false);
    setComposerMenuOpen(false);
    setChatSearchOpen(false);
    setChatSearchQuery('');
    setDmTarget({ bot });
    setDmSelectedScopeId(null);
    nav.push({ screen: 'dm', botKey: bot.key });
  };

  // Generations invalidate actions and confirmations, not the selected room or DM.
  const scopeSessionKey = JSON.stringify([scopeAccountKey, remoteIdentity?.generation]);
  useLayoutEffect(() => {
    setHubContextMenu(null);
    setHubAddMenuOpen(false);
    setBotConfirmModal(null);
    setScheduleDeleteTarget(null);
  }, [scopeSessionKey]);

  const scheduleOwner = activeBot && JSON.stringify([activeBot.key, activeBot.deviceId,
    activeBot.primaryConversationId, scopeAccountKey]);
  useLayoutEffect(() => {
    setBotScheduleState(prev => prev.botKey ? { ...prev, botKey: undefined, tasks: [] } : prev);
    setBotSchedulesLoadError('');
  }, [scheduleOwner]);
  useLayoutEffect(() => {
    scheduleEditSessionRef.current += 1;
    setScheduleDetail(null);
    setScheduleEditing(null);
    setScheduleDraftBaseline(null);
    setScheduleDeleteTarget(null);
  }, [scheduleOwner, screen === 'bot-schedules']);

  const scopeAccountRef = useRef({ key: scopeAccountKey, confirmedCenter, confirmedLocalId, accessEpoch });
  useLayoutEffect(() => {
    const previous = scopeAccountRef.current;
    if (previous.key === scopeAccountKey) return;
    scopeAccountRef.current = { key: scopeAccountKey, confirmedCenter, confirmedLocalId, accessEpoch };
    unconfirmedRoomDeletesRef.current.clear();
    roomDeleteFetchSeqRef.current += 1;
    setRoomDeleteModal(null);
    setScopeConversationTarget(null);
    setRoomSettingsOpen(false);
    setDmTarget(null);
    setDmSelectedScopeId(null);
    localDrafts.current.clear();
    setPendingFileQuote(null);
    setOfflineNotice(undefined);
    setClearNotice('');
    chatScrollAnchorsRef.current.clear();
    pendingChatAnchorRestoreRef.current = null;
    chatHistoryCacheRef.current.clear();
    lastChatScreenTurnsRef.current = { botKey: null, turns: [] };
    chatHistoryEpoch.current += 1;
    chatLoadGeneration.current += 1;
    chatHistoryRef.current = [];
    setChatHistory([]);
    setScopedChatLive(undefined);
    chatLoadErrorRef.current = '';
    setChatObservationError('');
    setChatHistoryError('');
    if (screen === 'chat' && (centerRevoked || previous.accessEpoch !== accessEpoch ||
        (previous.confirmedCenter && previous.confirmedCenter !== confirmedCenter) ||
        (previous.confirmedLocalId && previous.confirmedLocalId !== confirmedLocalId))) {
      selectedChatTarget.current = undefined;
      nav.resetTo({ screen: 'hub' });
    } else if (screen === 'conversation' || screen === 'dm') {
      if (!popCurrentScreen()) nav.resetTo({ screen: 'hub' });
    }
  }, [scopeAccountKey, confirmedCenter, confirmedLocalId, accessEpoch, centerRevoked, screen, popCurrentScreen, nav.resetTo]);

  const groupAccountRef = useRef(groupAccount);
  useLayoutEffect(() => {
    if (groupAccountRef.current === groupAccount) return;
    groupAccountRef.current = groupAccount;
    setGroupCreateError('');
    setGroupTitle('');
    setGroupMembers([]);
    setGroupSearchQuery('');
    if (nav.stackRef.current.at(-1)?.screen === 'group-create' && !popCurrentScreen()) nav.resetTo({ screen: 'hub' });
  }, [groupAccount, nav.stackRef, nav.resetTo, popCurrentScreen]);

  const scopeForBot = (bot: UnifiedBotItem) => {
    const deviceId = bot.hostKind === 'local'
      ? localHost?.deviceId || bot.deviceId || localBots.find(item => item.botId === bot.botId)?.deviceId || ''
      : bot.hostId;
    const center = centerConn.saved?.url || centerConn.url || activeCenter || localStorage.getItem('active-center-url') || '';
    return center && deviceId ? chatStorageKey(center, deviceId, bot.botId) : '';
  };
  const chatMemoryKey = (bot: UnifiedBotItem, scopeKey: string) => {
    if (!confirmedCenter || !centerUrl || !bot.deviceId || !bot.primaryConversationId || !chatPendingOwnerKey(bot) ||
        scopeKey !== chatStorageKey(centerUrl, bot.deviceId, bot.botId)) return '';
    if (bot.hostKind === 'local' && bot.deviceId !== confirmedLocalId) return '';
    return JSON.stringify([scopeAccountKey, scopeKey, bot.key, bot.deviceId, bot.primaryConversationId]);
  };
  const composerOwner = (bot: UnifiedBotItem, scopeKey: string): ChatComposerOwner => ({
    botKey: bot.key,
    scopeKey,
    accountKey: scopeAccountKey,
    conversationId: bot.primaryConversationId,
    draftKey: bot.hostKind === 'local' && !bot.archivedAt ? chatMemoryKey(bot, scopeKey) : '',
  });
  const restoreChatPending = (scopeKey: string, bot: UnifiedBotItem) => {
    const ownerKey = chatPendingOwnerKey(bot);
    const slotKey = chatPendingSlotKey(scopeKey, ownerKey);
    currentChatPendingSlot.current = slotKey;
    let entry = slotKey ? pendingByBot.current.get(slotKey) || readChatPending(scopeKey, bot) : undefined;
    if (entry && (entry.pending.scopeKey !== scopeKey || entry.pending.botKey !== ownerKey)) {
      entry = undefined;
    }
    if (entry) {
      if (entry.receipt && !matchesComposerSubmission(entry.receipt, { ...entry.pending, botId: bot.botId, targetDeviceId: bot.deviceId })) {
        entry = { ...entry, pending: { ...entry.pending, phase: 'recovering' } };
      }
      pendingByBot.current.set(slotKey, entry);
    }
    chatSubmissionRef.current = entry?.pending;
    setChatPending(entry?.pending);
    setChatReceipt(entry?.pending.botKey === ownerKey && entry.pending.phase === 'accepted' ? entry.receipt : undefined);
  };
  const updatePending = (entry: ChatPendingEntry, bot: ChatPendingBotOwner, persist = true) => {
    const ownerKey = chatPendingOwnerKey(bot);
    const slotKey = chatPendingSlotKey(entry.pending.scopeKey, ownerKey);
    if (!slotKey || entry.pending.botKey !== ownerKey) return false;
    const previous = pendingByBot.current.get(slotKey);
    const replaces = previous?.replaces ?? (previous?.pending.phase === 'accepted' && previous.pending.requestId !== entry.pending.requestId
      ? previous : undefined);
    const { pending, receipt } = entry;
    const saved = persist && writeChatPending({ pending, receipt }, bot);
    if (saved && replaces) removeChatPending(pending.scopeKey, bot, replaces.pending.requestId);
    pendingByBot.current.set(slotKey, { pending, receipt, replaces: saved ? undefined : replaces });
    if (currentChatScope.current === entry.pending.scopeKey && currentChatPendingSlot.current === slotKey) {
      setChatPending(entry.pending);
      setChatReceipt(entry.pending.phase === 'accepted' ? entry.receipt : undefined);
    }
    return !persist || saved;
  };
  const applySubmissionReceipt = (scopeKey: string, bot: UnifiedBotItem, receipt: HostSubmission) => {
    const ownerKey = chatPendingOwnerKey(bot);
    const slotKey = chatPendingSlotKey(scopeKey, ownerKey);
    const entry = slotKey ? pendingByBot.current.get(slotKey) : undefined;
    if (!entry || entry.pending.scopeKey !== scopeKey || entry.pending.botKey !== ownerKey) return false;
    const input = { ...entry.pending, botId: bot.botId, targetDeviceId: bot.deviceId };
    if ((entry.receipt && !matchesComposerSubmission(entry.receipt, input)) || !matchesComposerSubmission(receipt, input) ||
        !canAdvanceComposerSubmission(entry.receipt, receipt)) return false;
    updatePending({ pending: { ...entry.pending, phase: 'accepted', admission: receipt.admission ?? null }, receipt }, bot);
    return true;
  };
  const removePending = useCallback((scopeKey: string, bot: ChatPendingBotOwner, requestId: string) => {
    const ownerKey = chatPendingOwnerKey(bot);
    const slotKey = chatPendingSlotKey(scopeKey, ownerKey);
    if (!slotKey || !requestId) return;
    const entry = pendingByBot.current.get(slotKey);
    if (!entry || entry.pending.requestId !== requestId || entry.pending.botKey !== ownerKey) return;
    if (entry.replaces) pendingByBot.current.set(slotKey, entry.replaces);
    else pendingByBot.current.delete(slotKey);
    removeChatPending(scopeKey, bot, requestId);
    if (currentChatScope.current === scopeKey && currentChatPendingSlot.current === slotKey) {
      if (entry.replaces) {
        chatSubmissionRef.current = entry.replaces.pending;
        setChatPending(entry.replaces.pending);
        setChatReceipt(entry.replaces.receipt);
        return;
      }
      if (chatSubmissionRef.current?.requestId === requestId && chatSubmissionRef.current.botKey === ownerKey) {
        chatSubmissionRef.current = undefined;
      }
      setChatPending(prev => (prev?.requestId === requestId && prev.botKey === ownerKey ? undefined : prev));
      setChatReceipt(prev => (prev?.requestId === requestId ? undefined : prev));
    }
  }, []);
  const getCutoff = useCallback((botKey: string, scopeKey: string): number => {
    if (scopeKey && clearedMapRef.current[scopeKey] !== undefined) {
      return clearedMapRef.current[scopeKey];
    }
    return botKey ? (clearedMapRef.current[botKey] ?? 0) : 0;
  }, []);
  const applyCutoff = useCallback((
    botKey: string,
    scopeKey: string,
    entryId: number,
    options?: { recordZero?: boolean },
  ): number => {
    if (!scopeKey || !Number.isSafeInteger(entryId) || entryId < 0) {
      return getCutoff(botKey, scopeKey);
    }
    const existing = clearedMapRef.current[scopeKey];
    const previous = existing !== undefined ? existing : getCutoff(botKey, scopeKey);
    const next = existing !== undefined ? Math.max(existing, entryId) : entryId;
    const shouldWrite = existing === undefined
      ? (entryId > 0 || Boolean(options?.recordZero))
      : next > existing;
    if (shouldWrite) {
      const updated = { ...clearedMapRef.current, [scopeKey]: next };
      clearedMapRef.current = updated;
      writeClearedMap(updated);
      setClearedMap(updated);
    }
    if (next > previous) {
      if (currentChatScope.current === scopeKey) {
        chatScrollAnchorsRef.current.delete(chatTargetKeyRef.current);
        pendingChatAnchorRestoreRef.current = null;
      }
      const cached = chatHistoryCacheRef.current.get(scopeKey);
      if (cached) {
        const pruned = filterHistoryAfterCutoff(cached, next);
        if (pruned.length > 0) chatHistoryCacheRef.current.set(scopeKey, pruned);
        else chatHistoryCacheRef.current.delete(scopeKey);
      }
      updateBotMeta(botKey, { lastText: '', updatedAt: 0, unread: false });
      if (currentChatScope.current === scopeKey) {
        chatHistoryEpoch.current += 1;
        const prunedHistory = filterHistoryAfterCutoff(chatHistoryRef.current, next);
        chatHistoryRef.current = prunedHistory;
        setChatHistory(prunedHistory);
      }
    }
    return existing !== undefined ? next : (shouldWrite ? next : previous);
  }, [getCutoff, updateBotMeta]);
  const applyFetchedHistory = useCallback((
    botKey: string,
    scopeKey: string,
    result: BotHistoryReadResult,
    options?: { updateMeta?: boolean; observedAt?: string },
  ) => {
    if (result.clearedThroughEntryId !== undefined) {
      applyCutoff(botKey, scopeKey, result.clearedThroughEntryId, { recordZero: true });
    }
    const cutoff = getCutoff(botKey, scopeKey);
    const filteredItems = filterHistoryAfterCutoff(result.items, cutoff);
    if (scopeKey) {
      if (filteredItems.length > 0) chatHistoryCacheRef.current.set(scopeKey, filteredItems);
      else chatHistoryCacheRef.current.delete(scopeKey);
    }
    if (currentChatScope.current === scopeKey) {
      chatHistoryRef.current = filteredItems;
      setChatHistory(filteredItems);
      setHistoryProof({ scope: scopeKey, lineage: result.historyLineage, at: options?.observedAt });
    }
    if (options?.updateMeta) {
      const lastTurn = parseHistoryEntries(filteredItems, cutoff).at(-1);
      if (lastTurn?.text) {
        updateBotMeta(botKey, { lastText: lastTurn.text, unread: false });
      } else if (filteredItems.length === 0 && cutoff > 0) {
        updateBotMeta(botKey, { lastText: '', unread: false });
      }
    }
  }, [applyCutoff, getCutoff, updateBotMeta]);

  const activeChatScope = activeBot ? scopeForBot(activeBot) : '';
  function pendingForView(scope: string, bot?: UnifiedBotItem | null) {
    const owner = chatPendingOwnerKey(bot);
    const pending = owner && chatPending?.scopeKey === scope && chatPending.botKey === owner ? chatPending : undefined;
    const submission = chatSubmissionRef.current;
    const voice = bot && submission?.botKey === owner && submission.voiceBotId === bot.botId ? submission : undefined;
    const requestId = voice?.requestId ?? (pending?.phase === 'accepted' ? pending.requestId : undefined);
    const receipt = requestId && chatReceipt?.requestId === requestId ? chatReceipt : undefined;
    return { owner, slot: chatPendingSlotKey(scope, owner), pending, voice, receipt };
  }
  const { owner: activeChatOwnerKey, slot: activeChatPendingSlot, pending: activeChatPending,
    voice: activeVoiceSubmission, receipt: activeChatReceipt } = pendingForView(activeChatScope, activeBot);
  useLayoutEffect(() => {
    if (screen !== 'chat' || !activeBot) {
      if (chatComposerOwnerRef.current !== null) {
        resetChatComposer(null);
      }
      return;
    }
    const owner = chatComposerOwnerRef.current;
    const next = composerOwner(activeBot, activeChatScope);
    if (owner?.botKey === next.botKey && owner.conversationId !== next.conversationId) {
      chatHistoryEpoch.current += 1;
      chatHistoryCacheRef.current.delete(activeChatScope);
      chatHistoryRef.current = [];
      setChatHistory([]);
      setScopedChatLive(undefined);
      setChatHistoryLoading(true);
    }
    if (!owner || owner.botKey !== next.botKey || owner.scopeKey !== next.scopeKey || owner.accountKey !== next.accountKey ||
        owner.conversationId !== next.conversationId || owner.draftKey !== next.draftKey) {
      resetChatComposer(next);
    }
  }, [screen, activeBot?.key, activeBot?.deviceId, activeBot?.primaryConversationId, activeBot?.archivedAt,
    activeChatScope, resetChatComposer]);

  useLayoutEffect(() => {
    if (screen !== 'chat') return;
    if (!activeBot || !activeChatScope || !activeChatPendingSlot) {
      currentChatPendingSlot.current = '';
      chatSubmissionRef.current = undefined;
      setChatPending(undefined);
      setChatReceipt(undefined);
      return;
    }
    if (currentChatScope.current === activeChatScope && currentChatPendingSlot.current === activeChatPendingSlot) {
      const entry = pendingByBot.current.get(activeChatPendingSlot);
      if (entry && (!chatSubmissionRef.current?.voiceBotId || chatSubmissionRef.current.botKey !== activeChatOwnerKey)) {
        setChatReceipt(entry.pending.botKey === activeChatOwnerKey && entry.pending.phase === 'accepted' ? entry.receipt : undefined);
      }
      return;
    }
    // A stacked chat can also be reached by Back, without openBotChat.
    chatHistoryEpoch.current += 1;
    const history = filterHistoryAfterCutoff(chatHistoryCacheRef.current.get(activeChatScope) ?? [], getCutoff(activeBot.key, activeChatScope));
    chatHistoryRef.current = history;
    setChatHistory(history);
    chatLoadErrorRef.current = '';
    setChatObservationError('');
    setChatHistoryError('');
    setChatHistoryLoading(history.length === 0);
    currentChatScope.current = activeChatScope;
    setScopedChatLive(prev => (prev && prev.scopeKey === activeChatScope && prev.botKey === activeBot.key ? prev : undefined));
    restoreChatPending(activeChatScope, activeBot);
  }, [activeChatScope, activeChatOwnerKey, activeChatPendingSlot, activeBot?.key, screen, getCutoff]);

  useEffect(() => {
    const target = selectedChatTarget.current;
    if (screen !== 'chat' || activeBot || !target) return;
    const replacement = allBotItems.find(bot => bot.hostKind === target.hostKind && bot.hostId === target.hostId && bot.botId === target.botId);
    if (replacement) setActiveBotKey(replacement.key);
  }, [screen, activeBot, allBotItems]);

  // Visibility is advisory; reporting it must never delay a chat operation.
  const visibilityChain = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (!getOrCreateRemoteClient || !activeBot || screen !== 'chat') return;
    const deviceId = activeBot.hostKind === 'local' ? localHost?.deviceId : activeBot.hostId;
    if (!deviceId) return;
    const botId = activeBot.botId;
    const report = (visible: boolean) => {
      visibilityChain.current = visibilityChain.current.catch(() => {}).then(() =>
        mobileLocalRequest('clientChatVisibility', { deviceId, botId, visible }),
      ).catch(() => {});
    };
    const update = () => report(active && !document.hidden && chatStick.isStuck && !chatSearchOpen &&
      !chatLoadError && !chatHistoryLoading && historyProof?.scope === activeChatScope);
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      report(false);
    };
  }, [getOrCreateRemoteClient, active, screen, activeBot?.key, activeBot?.botId, activeBot?.hostKind, activeBot?.hostId,
    localHost?.deviceId, chatStick.isStuck, chatSearchOpen, chatLoadError, chatHistoryLoading, historyProof?.scope, activeChatScope]);

  const mustCreatePrimaryBot = Boolean(localHost?.phase === 'running' && localBotsLoaded && !primaryBot);
  useEffect(() => {
    if (screen !== 'bot-edit' || !mustCreatePrimaryBot) setPrimaryBackNotice(null);
  }, [screen, mustCreatePrimaryBot]);

  const cancelActiveObservation = useCallback(() => {
    if (observeIdRef.current) {
      const id = observeIdRef.current;
      observeIdRef.current = undefined;
      observeTargetRef.current = undefined;
      void BotHost.cancelObservation({ observationId: id }).catch(() => {});
    }
    if (remoteObserveRef.current) {
      const handle = remoteObserveRef.current;
      remoteObserveRef.current = null;
      void handle.close().catch(() => {});
    }
  }, []);

  const applyChatLiveFrame = useCallback((
    frame: Extract<HostLiveFrame, { type: 'snapshot' | 'update' }>,
    binding: ScopedLiveBinding | null | undefined,
    cutoffTarget: Pick<ScopedLiveBinding, 'botKey' | 'scopeKey'> | null | undefined = binding,
  ) => {
    const history = frame.type === 'snapshot' ? frame.state.history : frame.changes.history;
    if (cutoffTarget && Array.isArray(history)) {
      const observedReset = maxResetEntryId(array<Record<string, unknown>>(history));
      if (observedReset > 0) applyCutoff(cutoffTarget.botKey, cutoffTarget.scopeKey, observedReset);
    }
    if (frame.type === 'snapshot') {
      if (binding) {
        const { scopeKey, botKey, conversationId, transportKey } = binding;
        setScopedChatLive({ scopeKey, botKey, conversationId, transportKey, state: frame.state });
      }
    } else {
      // update 只把 changes 合并进同一绑定的已有快照；观察首帧必为 snapshot，update 不单独入栈。
      setScopedChatLive(prev => prev && matchesScopedLiveBinding(prev, binding)
        ? { ...prev, state: { ...prev.state, ...frame.changes } }
        : prev);
    }
  }, [applyCutoff]);

  useEffect(() => {
    let alive = true;
    const handles: { remove(): void }[] = [];
    Promise.all([
      BotHost.addListener('hostFrame', (ev: HostFrameEvent) => {
        if (!alive || ev.observationId !== observeIdRef.current) return;
        if (ev.error) {
          invalidateAccess(ev.error);
          observeIdRef.current = undefined;
          observeTargetRef.current = undefined;
          setChatObservationError(t('连接中断，正在恢复…', 'Connection interrupted; recovering…'));
          return;
        }
        const f = ev.frame;
        if (!f) return;
        const target = observeTargetRef.current?.observationId === ev.observationId ? observeTargetRef.current : undefined;
        if (f.type === 'snapshot' || f.type === 'update') {
          applyChatLiveFrame(f, target);
        } else if (f.type === 'end') {
          observeIdRef.current = undefined;
          observeTargetRef.current = undefined;
          setScopedChatLive(undefined);
        }
      }),
      BotHost.addListener('voiceEvent', (ev: HostVoiceEvent) => {
        if (!alive) return;
        const activeCap = voiceCapturingRef.current;
        const matchesActiveCap = Boolean(
          activeCap &&
          ev.botId === activeCap.botId &&
          ev.requestId === activeCap.requestId &&
          activeCap.session === chatComposerSessionRef.current &&
          screenRef.current === 'chat' &&
          currentChatScope.current === activeCap.scopeKey &&
          chatComposerOwnerRef.current?.botKey === activeCap.botKey,
        );
        if (ev.type === 'partial') {
          if (matchesActiveCap) {
            setVoicePartialText(typeof ev.text === 'string' ? ev.text : '');
          }
          return;
        }
        if (ev.type === 'level') {
          if (matchesActiveCap) {
            const nextLevel =
              typeof ev.value === 'number' && Number.isFinite(ev.value)
                ? Math.max(0, Math.min(1, ev.value))
                : 0;
            setVoiceLevel(nextLevel);
          }
          return;
        }
        if (ev.type === 'submitted' || ev.type === 'error') {
          if (activeCap?.requestId === ev.requestId) {
            updateVoiceCapturing(undefined);
            setVoicePartialText('');
            setVoiceLevel(0);
          }
        }
        if (ev.type === 'error' && ev.message) {
          if (
            matchesActiveCap ||
            (screenRef.current === 'chat' &&
              chatSubmissionRef.current?.requestId === ev.requestId &&
              chatComposerOwnerRef.current?.botKey === chatSubmissionRef.current.botKey)
          ) {
            action.setError(ev.message);
          }
        }
        const submission = chatSubmissionRef.current;
        if (ev.type === 'submitted' && submission?.voiceBotId && submission.voiceBotId === ev.botId && submission.requestId === ev.requestId &&
            screenRef.current === 'chat' && chatComposerOwnerRef.current?.botKey === submission.botKey &&
            matchesSubmissionOwner(ev.receipt, ev.botId, ev.requestId)) {
          const receipt = ev.receipt;
          setChatReceipt(prev => canAdvanceComposerSubmission(prev, receipt) ? receipt : prev);
        }
      }),
    ]).then(list => {
      if (alive) handles.push(...list);
      else list.forEach(h => h.remove());
    }).catch(() => {});

    return () => {
      alive = false;
      handles.forEach(h => h.remove());
    };
  }, [connectionEpoch]);

  // 传输失效即撤陈旧 LIVE 与其中待定交互（历史保留只读），恢复后由新快照重建。
  useEffect(() => onMobileStreamFailure(error => {
    invalidateAccess(error);
    chatLoadGeneration.current += 1;
    profileLoadGeneration.current += 1;
    chatLoadingScope.current = null;
    setChatHistoryLoading(false);
    cancelActiveObservation();
    setScopedChatLive(undefined);
    const t = tRef.current;
    setChatObservationError(t('连接中断，正在恢复…', 'Connection interrupted; recovering…'));
  }), [cancelActiveObservation, invalidateAccess]);
  useEffect(() => {
    let hiddenAt: number | null = typeof document !== 'undefined' && document.hidden ? Date.now() : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resume = () => {
      if (document.hidden) {
        if (hiddenAt === null) hiddenAt = Date.now();
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        return;
      }
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        if (document.hidden) return;
        const startedHiddenAt = hiddenAt;
        hiddenAt = null;
        const hiddenDurationMs = startedHiddenAt !== null ? Math.max(0, Date.now() - startedHiddenAt) : 0;
        const hasLiveChatObs =
          selectedChatTarget.current?.hostKind === 'local'
            ? Boolean(observeIdRef.current)
            : Boolean(remoteObserveRef.current);
        const needsSync =
          chatNeedsResumeSyncRef.current ||
          Boolean(launchTargetRef.current) ||
          Boolean(chatLoadErrorRef.current) ||
          (screenRef.current === 'chat' && !hasLiveChatObs);
        chatNeedsResumeSyncRef.current = false;
        if (hiddenDurationMs < HOST_SHORT_HIDDEN_SKIP_MS && !needsSync) return;
        setChatResumeEpoch(value => value + 1);
      }, HOST_FOREGROUND_DEBOUNCE_MS);
    };
    document.addEventListener('visibilitychange', resume);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, []);

  const scheduleContext = useCallback((bot: UnifiedBotItem) => {
    const page = nav.stackRef.current.at(-1);
    const center = activeCenterRef.current;
    const epoch = connectionEpochRef.current;
    return () => {
      if (page !== nav.stackRef.current.at(-1) || page?.botKey !== bot.key || deletingBots.current.has(bot.key)) return false;
      if (bot.hostKind === 'local') return !bot.deviceId || !localHostRef.current?.deviceId || bot.deviceId === localHostRef.current.deviceId;
      return activeCenterRef.current === center && connectionEpochRef.current === epoch &&
        sameBrokerSession(remoteClientRef.current?.api.identity, bot.remoteIdentity);
    };
  }, [nav.stackRef]);

  // Load per-Bot Scheduled Tasks
  const loadBotSchedules = useCallback(
    async (bot: UnifiedBotItem) => {
      if (deletingBots.current.has(bot.key)) return;
      const t = tRef.current;
      const current = scheduleContext(bot);
      const generation = ++scheduleLoadGeneration.current;
      const isCurrent = () => generation === scheduleLoadGeneration.current && current();
      setBotSchedulesLoading(true);
      setBotSchedulesLoadError('');
      try {
        let rawResult: unknown;
        if (bot.hostKind === 'local') {
          const snap = await ensureLocalHostRunning();
          if (!isCurrent()) return;
          if (!snap || snap.phase !== 'running') {
            setBotSchedulesLoadError(t('本机运行环境尚未就绪，请重试。', 'Local host runtime is not ready. Please retry.'));
            return;
          }
          const latestBots = await syncLocalBots(snap);
          if (!isCurrent()) return;
          const matched = latestBots.find(b => b.botId === bot.botId);
          const convId = bot.primaryConversationId || matched?.primaryConversationId || '';
          if (!convId) {
            setBotSchedulesLoadError(t('主对话尚未就绪，暂时无法读取定时任务。', 'Primary conversation is not ready; unable to load schedules.'));
            return;
          }
          const env = await BotHost.call({
            method: 'uiScheduleTask',
            params: {
              botId: bot.botId,
              conversationId: convId,
              input: { action: 'list', limit: 50 },
            },
          });
          rawResult = env.result;
        } else if (bot.hostKind === 'remote' && bot.remoteIdentity && remoteClientRef.current) {
          rawResult = await remoteClientRef.current.api.call(bot.remoteIdentity, 'scheduleTask', {
            botId: bot.botId,
            input: { action: 'list', limit: 50 },
          });
        } else {
          if (isCurrent()) {
            setBotSchedulesLoadError(t('目标设备尚未连接，连接恢复后可重试。', 'Target device is unavailable. Reconnect and retry.'));
          }
          return;
        }
        if (!isCurrent()) return;
        const raw = record(rawResult);
        const tasks = array<BotScheduleTask>(raw.tasks);
        const nextState: BotScheduleState = {
          tasks,
          exactAlarmGranted: raw.exactAlarmGranted !== false,
          schedulingError: typeof raw.schedulingError === 'string' ? raw.schedulingError : '',
          timeZone:
            typeof raw.timeZone === 'string' && raw.timeZone
              ? raw.timeZone
              : Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
          now: typeof raw.now === 'number' ? raw.now : Date.now(),
        };
        setBotScheduleState({ ...nextState, botKey: bot.key });
        setBotSchedulesLoadError('');
        const enabledCount = tasks.filter(item => item.enabled !== false).length;
        updateBotMeta(bot.key, { scheduleCount: enabledCount });
      } catch (err) {
        if (isCurrent()) {
          setBotSchedulesLoadError(errorText(err) || t('定时任务加载失败，请重试。', 'Failed to load schedules. Please retry.'));
        }
      } finally {
        if (generation === scheduleLoadGeneration.current) setBotSchedulesLoading(false);
      }
    },
    [ensureLocalHostRunning, syncLocalBots, updateBotMeta, scheduleContext],
  );

  const schedulePageBot = screen === 'bot-schedules' || screen === 'bot-profile' ? activeBot : null;
  const schedulePageBotRef = useRef(schedulePageBot);
  schedulePageBotRef.current = schedulePageBot;
  const scheduleRemoteGeneration = schedulePageBot?.remoteIdentity?.generation;
  const scheduleReachable = !!schedulePageBot && (schedulePageBot.hostKind === 'local' ||
    (remoteConnected && !!schedulePageBot.remoteIdentity && schedulePageBot.online !== false));
  useEffect(() => {
    const bot = schedulePageBotRef.current;
    if (bot && scheduleReachable) void loadBotSchedules(bot);
    else setBotSchedulesLoading(false);
    return () => { scheduleLoadGeneration.current += 1; };
  }, [screen, scheduleOwner, scheduleRemoteGeneration, scheduleReachable, connectionEpoch, loadBotSchedules]);

  // Load SOUL for the active Bot when entering profile or edit
  const loadBotSoul = useCallback(
    async (bot: UnifiedBotItem) => {
      const t = tRef.current;
      const generation = ++profileLoadGeneration.current;
      const current = () => generation === profileLoadGeneration.current;
      if (botSoulKeyRef.current !== bot.key) {
        botSoulKeyRef.current = bot.key;
        setBotSoulKey(bot.key);
        setBotSoul(null);
        setSoulDraft('');
        setSoulDirty(false);
      }
      setBotSoulLoading(true);
      setBotSoulError('');
      try {
        if (bot.hostKind === 'local') {
          const snap = await ensureLocalHostRunning();
          if (!current()) return;
          if (!snap || snap.phase !== 'running') {
            setBotSoulError(t('本机运行环境尚未就绪，请重试。', 'Local host runtime is not ready. Please retry.'));
            return;
          }
          const soulEnv = await BotHost.call({ method: 'getBotSoul', params: { botId: bot.botId } });
          if (!current()) return;
          const parsedSoul = parseBotSoul(soulEnv.result);
          if (parsedSoul) {
            setBotSoul(parsedSoul);
            setSoulDraft(parsedSoul.text);
            setSoulDirty(false);
            setBotSoulError('');
          } else {
            setBotSoulError(t('人设数据格式异常，请重试。', 'Persona payload was malformed. Please retry.'));
          }
        } else if (bot.hostKind === 'remote' && bot.remoteIdentity && remoteClientRef.current) {
          const api = remoteClientRef.current.api;
          const soulRes = await api.call(bot.remoteIdentity, 'getBotSoul', { botId: bot.botId });
          if (!current()) return;
          const parsedSoul = parseBotSoul(soulRes);
          if (parsedSoul) {
            setBotSoul(parsedSoul);
            setSoulDraft(parsedSoul.text);
            setSoulDirty(false);
            setBotSoulError('');
          } else {
            setBotSoulError(t('人设数据格式异常，请重试。', 'Persona payload was malformed. Please retry.'));
          }
        } else {
          if (current()) {
            setBotSoulError(t('目标设备尚未连接，连接恢复后可重试。', 'Target device is unavailable. Reconnect and retry.'));
          }
        }
      } catch (err) {
        if (current()) {
          setBotSoulError(errorText(err) || t('人设加载失败，请重试。', 'Failed to load persona. Please retry.'));
        }
      } finally {
        if (current()) setBotSoulLoading(false);
      }
    },
    [ensureLocalHostRunning],
  );

  // Load history and observe when entering Chat View
  const loadBotHistoryAndObserve = useCallback(
    async (bot: UnifiedBotItem) => {
      if (deletingBots.current.has(bot.key)) return;
      cancelActiveObservation();
      setChatHistoryLoading(true);
      const generation = ++chatLoadGeneration.current;
      const current = () => generation === chatLoadGeneration.current && !deletingBots.current.has(bot.key);
      // 同一聊天前台恢复/重连时保留现有 live，直到新快照到达；旧消息只来自实时快照时不会被清空。
      const target = { kind: 'primary', botId: bot.botId, googleApproval: true } as const;
      const historyErrorText = t('历史记录暂时无法加载，正在重试…', 'History temporarily unavailable; retrying…');

      // 历史读取与实时观察并行：观察快照尽早呈现最近轮次，全量历史经同 scope+代际 flight 后台补齐。
      // token 在目标切换/代际变化时失效，被丢弃的读在最后边界之后触发一次新读补尾差，不吞增量。
      const scopeKey = currentChatScope.current;
      const historyEpoch = chatHistoryEpoch.current;
      const loadingMarker = { key: scopeKey };
      chatLoadingScope.current = loadingMarker;
      const loadHistory = async (source: BotHistorySource) => {
        const start = () => sharedHistoryRead(chatHistoryFlights.current, scopeKey, chatHistoryEpoch,
          () => currentChatScope.current === scopeKey && chatHistoryEpoch.current === historyEpoch,
          fresh => readBotHistory(bot.botId, source, fresh));
        const isCurrent = () => currentChatScope.current === scopeKey && chatHistoryEpoch.current === historyEpoch && current();
        try {
          let result = await start();
          if (result === null && isCurrent()) result = await start();
          if (!isCurrent()) return;
          if (result) {
            applyFetchedHistory(bot.key, scopeKey, result, { updateMeta: true, observedAt: bot.lastActivityAt });
          }
          setChatHistoryError(result ? '' : historyErrorText);
        } catch (error) {
          if (!isCurrent()) return;
          invalidateAccess(error);
          setChatHistoryError(historyErrorText);
        }
      };

      const interrupted = t('连接中断，正在恢复…', 'Connection interrupted; recovering…');
      let history: Promise<void> | undefined;
      try {
        if (bot.hostKind === 'local') {
          const snap = await ensureLocalHostRunning();
          if (!current()) return;
          if (snap?.phase !== 'running' || (snap.deviceId && snap.deviceId !== bot.deviceId)) {
            setChatObservationError(interrupted);
            return;
          }
          history = loadHistory(BotHost);
          const obsId = uuid();
          const binding = buildScopedLiveBinding(
            bot, scopeKey, snap.deviceId || localHostRef.current?.deviceId || '', connectionEpochRef.current,
          );
          observeIdRef.current = obsId;
          observeTargetRef.current = binding ? { observationId: obsId, ...binding } : undefined;
          await BotHost.observe({ observationId: obsId, target });
          if (current() && observeIdRef.current === obsId) setChatObservationError('');
          if (!current()) void BotHost.cancelObservation({ observationId: obsId }).catch(() => {});
        } else if (bot.remoteIdentity && remoteClientRef.current?.api.transportConnected) {
          const api = remoteClientRef.current.api;
          const identity = bot.remoteIdentity;
          const binding = buildScopedLiveBinding(bot, scopeKey, '', connectionEpochRef.current);
          history = loadHistory({ api, identity });
          // 远端没有完整会话绑定时仍处理 reset 水位，但不写 live 状态。
          const cutoffTarget = binding ?? { botKey: bot.key, scopeKey };
          let failed = false;
          const handle = api.observe(identity, target, ev => {
            if (!current()) return;
            if ('error' in ev) {
              failed = true;
              invalidateAccess(ev.error);
              setChatObservationError(interrupted);
              return;
            }
            if (!('frame' in ev)) return;
            const frame = ev.frame;
            if (frame.type === 'snapshot' || frame.type === 'update') {
              applyChatLiveFrame(frame, binding, cutoffTarget);
            } else if (frame.type === 'end') {
              setScopedChatLive(undefined);
            }
          });
          remoteObserveRef.current = handle;
          await handle.ready;
          if (current() && !failed) setChatObservationError('');
        } else {
          setChatObservationError(interrupted);
        }
      } catch (error) {
        if (current()) {
          cancelActiveObservation();
          invalidateAccess(error);
          setChatObservationError(interrupted);
        }
      } finally {
        await history;
        if (chatLoadingScope.current === loadingMarker) {
          chatLoadingScope.current = null;
          setChatHistoryLoading(false);
        }
      }
    },
    [applyChatLiveFrame, applyFetchedHistory, cancelActiveObservation, ensureLocalHostRunning, invalidateAccess, t],
  );

  // A relay reconnect alone must not restart a local history read.
  const chatTransportReady = activeBot?.hostKind !== 'remote' || remoteConnected;
  useEffect(() => {
    chatHistoryEpoch.current += 1;
  }, [connectionEpoch, activeBot?.remoteIdentity?.generation, chatTransportReady]);

  useEffect(() => {
    if (screen !== 'chat' || nav.stackRef.current.at(-1)?.screen !== 'chat' || !active || !activeBot || document.hidden || centerRevoked) return;
    if (!chatTransportReady || activeBot.online === false) return;
    void loadBotHistoryAndObserve(activeBot);
    return () => {
      chatLoadGeneration.current += 1;
      cancelActiveObservation();
      chatLoadingScope.current = null;
      setChatHistoryLoading(false);
    };
    // Rebuild for a new target, transport generation, or foreground transition, not display metadata.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, active, activeBot?.key, activeBot?.primaryConversationId, activeChatScope, activeBot?.remoteIdentity?.generation, activeBot?.online, chatTransportReady, chatResumeEpoch, connectionEpoch, scopeAccountKey, centerRevoked]);

  useEffect(() => {
    if (!chatLoadError) chatRetryCount.current = 0;
    if (!chatLoadError || chatHistoryLoading || centerRevoked || screen !== 'chat' || !active || !activeBot || document.hidden ||
        !chatTransportReady || activeBot.online === false) return;
    const timer = window.setTimeout(() => {
      if (document.hidden || chatLoadingScope.current) return;
      chatRetryCount.current += 1;
      setChatResumeEpoch(value => value + 1);
    }, retryDelay(chatRetryCount.current + 1));
    return () => window.clearTimeout(timer);
  }, [chatLoadError, chatHistoryLoading, screen, active, activeBot?.key, activeBot?.hostKind, activeBot?.online,
    chatTransportReady, chatResumeEpoch, centerRevoked]);

  const chatBotKey = activeBot?.key;
  const chatBotId = activeBot?.botId;
  const chatHostKind = activeBot?.hostKind;
  const {
    profileId: chatProfileId, targetDeviceId: chatDeviceId,
    generation: chatGeneration, kind: chatConnectionKind,
  } = activeBot?.remoteIdentity ?? {};
  const chatActionOwner = JSON.stringify([activeChatScope, chatBotKey, activeBot?.primaryConversationId,
    connectionEpoch, chatProfileId, chatConnectionKind, chatGeneration, chatComposerSessionRef.current]);
  useLayoutEffect(() => {
    setEditingTurn(null);
    setBubbleActionTurn(null);
  }, [chatActionOwner]);
  const chatRemoteApi = chatHostKind === 'remote' ? remoteClientRef.current?.api : undefined;
  const chatRemoteConnected = chatHostKind === 'remote' && remoteConnected;
  const chatRequestId = activeVoiceSubmission ? activeChatReceipt?.requestId : (activeChatPending?.requestId ?? activeChatReceipt?.requestId);
  const chatReceiptStatus = activeChatReceipt?.status;

  useEffect(() => {
    if (chatHostKind !== 'remote' || (chatRemoteConnected && activeBot?.online !== false)) return;
    // 断连/目标暂不可达时提示连接恢复，观察 ready 成功后自然清除。
    setChatObservationError(t('连接中断，正在恢复…', 'Connection interrupted; recovering…'));
    const pending = activeChatPending;
    if (!activeBot || !pending || !activeChatPendingSlot || activeChatReceipt?.status === 'done' || activeChatReceipt?.status === 'unanswered') return;
    // pendingByBot entry 是 updatePending 的共享真源：只有匹配当前 request 且无回执的请求才降级。
    const entry = pendingByBot.current.get(activeChatPendingSlot);
    if (!entry || entry.pending.requestId !== pending.requestId || entry.pending.botKey !== activeChatOwnerKey || entry.receipt || entry.pending.phase === 'recovering') return;
    updatePending({ ...entry, pending: { ...entry.pending, phase: 'recovering' } }, activeBot);
  }, [chatHostKind, chatRemoteConnected, activeBot, activeChatOwnerKey, activeChatPending, activeChatPendingSlot, activeChatReceipt?.status, t]);

  // 依赖实际目标与回执标识，不随 Bot 展示对象或历史数组重建而重复补读终态。
  useEffect(() => {
    if (screen !== 'chat' || !activeBot || !chatBotKey || !chatBotId || !chatRequestId) return;
    if (
      chatSubmissionRef.current?.botKey !== chatBotKey ||
      chatSubmissionRef.current.requestId !== chatRequestId
    ) return;
    const submission = chatSubmissionRef.current;
    const requestId = chatRequestId;
    const slotKey = activeChatPendingSlot;
    const remoteTarget =
      chatHostKind === 'remote' && chatRemoteConnected && chatRemoteApi && chatProfileId && chatDeviceId &&
      chatGeneration !== undefined && chatConnectionKind
        ? {
            api: chatRemoteApi,
            identity: {
              profileId: chatProfileId, targetDeviceId: chatDeviceId,
              generation: chatGeneration, kind: chatConnectionKind,
            },
          }
        : null;
    // Unaccepted remote sends (including cold recovery) must check the composer ledger before a Host-only lookup.
    if (chatHostKind === 'remote' && (!remoteTarget || !chatReceiptStatus || activeChatPending?.phase !== 'accepted')) return;

    const readSubmission = async (): Promise<HostSubmission | null> => {
      if (chatHostKind === 'local') {
        const env = await BotHost.call({ method: 'getSubmission', params: { botId: chatBotId, requestId } });
        return env.result as HostSubmission;
      }
      if (!remoteTarget) return null;
      return (await remoteTarget.api.call(remoteTarget.identity, 'getSubmission', {
        botId: chatBotId,
        requestId,
      })) as unknown as HostSubmission | null;
    };
    const scopeKey = activeChatPending?.scopeKey ?? currentChatScope.current;
    // flight 内只判 scope+代际有效（不携带本 effect 的 alive/提交身份）；活过本次轮询的共享读
    // 结果照样可用，但不带 stillOwned 的读绝不因本 effect 失效而返回半截。
    const readHistory = async (): Promise<BotHistoryReadResult | null> => {
      const source = chatHostKind === 'local' ? BotHost : remoteTarget;
      const read = (fresh: () => boolean) => source
        ? readBotHistory(chatBotId, source, fresh)
        : Promise.resolve(null);
      if (!scopeKey) return read(() => true);
      return sharedHistoryRead(
        chatHistoryFlights.current, scopeKey, chatHistoryEpoch,
        () => currentChatScope.current === scopeKey, read,
      );
    };

    let alive = true;
    const current = () => alive && !deletingBots.current.has(chatBotKey) && chatSubmissionRef.current === submission &&
      currentChatScope.current === scopeKey && slotKey && currentChatPendingSlot.current === slotKey &&
      (!remoteTarget || composerReceiptIdentityCurrent(remoteTarget.api, remoteTarget.identity));
    // 语音提交也可能直接返回终态，没有 queued/placed 可供轮询。
    if (chatReceiptStatus === 'done' || chatReceiptStatus === 'unanswered') {
      void readHistory().then(result => {
        if (current() && result) {
          applyFetchedHistory(chatBotKey, scopeKey, result);
        }
      }).catch(() => {});
      return () => {
        alive = false;
      };
    }
    let polling = false;
    const timer = window.setInterval(async () => {
      if (!current() || polling || document.hidden || (chatHostKind === 'local' && localInFlight.current.has(requestId))) return;
      polling = true;
      try {
        const entry = slotKey ? pendingByBot.current.get(slotKey) : undefined;
        const next = await readSubmission();
        if (!current() || !next || next.botId !== chatBotId || next.requestId !== requestId) return;
        const terminal = next.status === 'done' || next.status === 'unanswered';
        // Read history before committing the terminal receipt: that commit stops this poll.
        const result = terminal ? await readHistory().catch(() => null) : null;
        if (!current() || entry !== (slotKey ? pendingByBot.current.get(slotKey) : undefined)) return;
        if (entry?.pending.requestId === requestId) {
          if (!applySubmissionReceipt(scopeKey, activeBot, next)) return;
        } else if (submission.voiceBotId === chatBotId && matchesSubmissionOwner(next, chatBotId, requestId)) {
          setChatReceipt(prev => canAdvanceComposerSubmission(prev, next) ? next : prev);
        } else return;
        if (!terminal) return;
        if (result) applyFetchedHistory(chatBotKey, scopeKey, result);
        const cutoff = getCutoff(chatBotKey, scopeKey);
        const oldEpochAnswer =
          cutoff > 0 &&
          submission.afterEntryId < cutoff &&
          (!result || filterHistoryAfterCutoff(result.items, cutoff).length === 0);
        // 摘要只取当前代际的真实答案；无答案（unanswered）或旧代际摘要不覆盖新水位。
        if (next.answerText && !oldEpochAnswer) {
          updateBotMeta(chatBotKey, { lastText: next.answerText, updatedAt: Date.now(), unread: false });
        }
        if (chatHostKind === 'local') void syncLocalBots();
        else void syncRemoteBots();
      } catch {
        // Ignore transient poll error
      } finally {
        polling = false;
      }
    }, 1000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [
    screen, chatBotKey, chatBotId, chatHostKind, chatProfileId, chatDeviceId, chatGeneration,
    chatConnectionKind, chatRemoteApi, chatRemoteConnected, connectionEpoch,
    chatRequestId, chatReceiptStatus, chatResumeEpoch, activeChatOwnerKey, activeChatPendingSlot,
    activeChatPending?.scopeKey, activeChatPending?.phase,
    applyFetchedHistory, getCutoff, updateBotMeta, syncLocalBots, syncRemoteBots,
  ]);

  const clearTransientUiForLaunch = () => {
    pendingChatAnchorRestoreRef.current = null;
    setLeftDrawerOpen(false);
    setRoomSettingsOpen(false);
    setActiveTaskId(null);
    setCreatingTask(false);
    setTaskInitialEditMode(false);
    setChatSearchOpen(false);
    setChatSearchQuery('');
    setEditingTurn(null);
    setHubAddMenuOpen(false);
    setHubContextMenu(null);
    setChatTopMenuOpen(false);
    setComposerMenuOpen(false);
    setBubbleActionTurn(null);
    setClearConfirmOpen(false);
    setModelTarget(null);
    setVaultTargetKey(null);
    setDmSelectedScopeId(null);
    scheduleEditSessionRef.current += 1;
    setScheduleDetail(null);
    setScheduleEditing(null);
    setScheduleDraftBaseline(null);

    setScheduleDeleteTarget(null);
    if (!action.busy) {
      action.setError('');
      setBotConfirmModal(null);
    }
    if (roomDeleteModal && !roomDeleteModal.submitting) {
      roomDeleteFetchSeqRef.current += 1;
      setRoomDeleteModal(null);
    }
  };

  const openBotChat = (bot: UnifiedBotItem, fromScreen?: 'hub' | 'board' | 'tasks' | 'files' | 'archived-bots' | 'launch') => {
    if (screen === 'chat' && nav.stackRef.current.at(-1)?.botKey !== bot.key) saveCurrentChatAnchor();
    profileLoadGeneration.current += 1;
    scheduleLoadGeneration.current += 1;
    const scopeKey = scopeForBot(bot);
    // A notification or explicit destination takes precedence over ordinary reading progress.
    if (fromScreen === 'launch' || fromScreen === 'board' || fromScreen === 'tasks' || fromScreen === 'files') {
      chatScrollAnchorsRef.current.delete(chatMemoryKey(bot, scopeKey));
      pendingChatAnchorRestoreRef.current = null;
    }
    const scopeCutoff = getCutoff(bot.key, scopeKey);
    // 同一非空 scope 且同归属重进（前台恢复/回主页再进入）保留已加载历史与实时投影；跨档案/不同 scope 清空，防跨 Bot/跨档案串状态。
    const nextSlotKey = chatPendingSlotKey(scopeKey, chatPendingOwnerKey(bot));
    const sameScope = Boolean(scopeKey) && currentChatScope.current === scopeKey && Boolean(nextSlotKey) && currentChatPendingSlot.current === nextSlotKey;
    currentChatScope.current = scopeKey;
    selectedChatTarget.current = { hostKind: bot.hostKind, hostId: bot.hostId, botId: bot.botId };
    restoreChatPending(scopeKey, bot);
    setActiveBotKey(bot.key);
    if (!sameScope) {
      // 切目标立即 fence 旧加载/观察，防旧 callback 回填新聊天；历史读取代际递进使在途旧读
      // （A→B→A 同 scope 也算）不被复用/回填。同 scopeKey 命中本会话缓存时首屏直出已读消息，避免白屏闪烁。
      chatLoadGeneration.current += 1;
      chatHistoryEpoch.current += 1;
      cancelActiveObservation();
      const cachedHistory = scopeKey
        ? filterHistoryAfterCutoff(chatHistoryCacheRef.current.get(scopeKey) ?? [], scopeCutoff)
        : [];
      chatHistoryRef.current = cachedHistory;
      setChatHistory(cachedHistory);
      setScopedChatLive(undefined);
      chatLoadErrorRef.current = '';
      chatRetryCount.current = 0;
      setChatObservationError('');
      setChatHistoryError('');
      chatLoadingScope.current = null;
      setChatHistoryLoading(Boolean(scopeKey) && cachedHistory.length === 0);
    }
    resetChatComposer(composerOwner(bot, scopeKey));
    setHubContextMenu(null);
    setHubAddMenuOpen(false);
    setComposerMenuOpen(false);
    setChatTopMenuOpen(false);
    setChatSearchOpen(false);
    setChatSearchQuery('');
    setClearNotice('');
    updateBotMeta(bot.key, { unread: false });
    if (fromScreen !== 'tasks') {
      setTaskReturnId(null);
      setJumpedTaskQuote(null);
    }
    setChatHasNewContent(false);
    if (fromScreen === 'launch') {
      clearTransientUiForLaunch();
      nav.resetTo({ screen: 'hub' }, { screen: 'chat', botKey: bot.key });
    } else if (screen === 'bot-edit') {
      nav.replaceTop({ screen: 'chat', botKey: bot.key });
    } else {
      nav.push({ screen: 'chat', botKey: bot.key });
    }
  };

  const quoteFileInChat = useCallback(
    (file: CenterFileRecord) => {
      const currentActive = activeBot && !activeBot.archivedAt ? activeBot : null;
      const targetBot =
        currentActive ??
        (primaryBot && !primaryBot.archivedAt ? primaryBot : null) ??
        allBotItems.find(b => !b.archivedAt) ??
        null;
      if (!targetBot) {
        notify({
          id: 'center-file-quote-no-bot',
          tone: 'warning',
          title: t('当前没有可引用的活跃 Bot，请先创建或恢复 Bot。',
            'No active bot available to quote this file. Create or restore a bot first.'),
        });
        return;
      }
      setPendingFileQuote(prev => ({
        seq: (prev?.seq ?? 0) + 1,
        botKey: targetBot.key,
        memoryKey: chatMemoryKey(targetBot, scopeForBot(targetBot)),
        files: [file],
      }));
      if (screenRef.current === 'chat' && activeBotKey === targetBot.key) {
        return;
      }
      openBotChat(targetBot, screenRef.current === 'files' ? 'files' : undefined);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeBot, primaryBot, allBotItems, activeBotKey, scopeAccountKey, notify, t],
  );

  const [launchTarget, setLaunchTarget] = useState<{ deviceId: string; botId: string } | null>(null);
  const launchTargetRef = useRef(launchTarget);
  launchTargetRef.current = launchTarget;
  const readLaunchTarget = useRef<() => void>(() => {});
  useEffect(() => {
    if (!getOrCreateRemoteClient) return;
    let live = true;
    let reading = false;
    let again = false;
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    const clearResumeTimer = () => {
      if (resumeTimer !== undefined) {
        clearTimeout(resumeTimer);
        resumeTimer = undefined;
      }
    };
    const read = async () => {
      if (reading) { again = true; return; }
      reading = true;
      try {
        const target = await mobileLocalRequest<{ deviceId: string; botId: string } | null>('clientLaunchTarget');
        if (live && target && typeof target.deviceId === 'string' && target.deviceId && typeof target.botId === 'string' && target.botId) setLaunchTarget(target);
      } catch { /* native may still be restoring IPC */ }
      finally { reading = false; if (live && again) { again = false; void read(); } }
    };
    const onOpenChat = () => {
      clearResumeTimer();
      void read();
    };
    const resume = () => {
      clearResumeTimer();
      if (document.hidden) return;
      resumeTimer = setTimeout(() => {
        resumeTimer = undefined;
        if (live && !document.hidden) void read();
      }, HOST_FOREGROUND_DEBOUNCE_MS);
    };
    readLaunchTarget.current = () => void read();
    void read();
    window.addEventListener('assistant-open-chat', onOpenChat);
    document.addEventListener('visibilitychange', resume);
    return () => {
      live = false;
      clearResumeTimer();
      readLaunchTarget.current = () => {};
      window.removeEventListener('assistant-open-chat', onOpenChat);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [getOrCreateRemoteClient]);
  useEffect(() => { if (connectionEpoch) readLaunchTarget.current(); }, [connectionEpoch]);

  useEffect(() => {
    if (!launchTarget || document.hidden) return;
    const bot = allBotItems.find(item => item.botId === launchTarget.botId &&
      (item.hostKind === 'remote' ? item.hostId === launchTarget.deviceId :
        (localBots.find(local => local.botId === item.botId)?.deviceId || localHost?.deviceId) === launchTarget.deviceId));
    if (!bot || (bot.hostKind === 'remote' && (!remoteIdentity || !remoteConnected))) return;
    if (screen !== 'chat' || activeBotKey !== bot.key) {
      openBotChat(bot, 'launch');
    } else {
      clearTransientUiForLaunch();
      forceChatScrollBottom();
      nav.resetTo({ screen: 'hub' }, { screen: 'chat', botKey: bot.key });
    }
    setLaunchTarget(null);
    // The target is consumed once; directory/identity changes only resolve a pending target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [launchTarget, allBotItems, localBots, localHost?.deviceId, remoteIdentity?.generation, remoteConnected, chatResumeEpoch]);

  /** Scopes 内“打开该 Bot 主聊天”入口：按稳定 (botId, deviceId) 在 allBotItems 中定位后复用 openBotChat。 */
  const handleOpenBot = useCallback((botId: string, deviceId: string) => {
    const bot = allBotItems.find(item => item.botId === botId &&
      (item.hostKind === 'remote' ? item.hostId === deviceId :
        (localBots.find(local => local.botId === item.botId)?.deviceId || localHost?.deviceId) === deviceId));
    if (bot) openBotChat(bot);
  }, [allBotItems, localBots, localHost?.deviceId, scopeAccountKey]);

  // Scopes 消息链接：与移动 Markdown 默认同一 openCenter 原生通道。
  const openScopeLink = useCallback(
    (href: string) => mobileLocalRequest('openCenter', { url: href }),
    [],
  );

  const openBotProfile = (bot: UnifiedBotItem) => {
    saveCurrentChatAnchor();
    setHubContextMenu(null);
    setChatTopMenuOpen(false);
    setComposerMenuOpen(false);
    setActiveBotKey(bot.key);
    nav.push({ screen: 'bot-profile', botKey: bot.key });
    void loadBotSoul(bot);
  };

  const openBotSchedules = (bot: UnifiedBotItem) => {
    saveCurrentChatAnchor();
    setChatTopMenuOpen(false);
    setComposerMenuOpen(false);
    setActiveBotKey(bot.key);
    scheduleEditSessionRef.current += 1;
    setScheduleDetail(null);
    setScheduleEditing(null);
    setScheduleDraftBaseline(null);

    setScheduleDeleteTarget(null);
    setScheduleFilter('all');
    nav.push({ screen: 'bot-schedules', botKey: bot.key });
  };

  // 经中心权威通道重新读取 cwd 与 CAS revision；未连中心且为本机 Bot 时直接读取本机 cwd，不报死锁错误。
  const loadEditCwd = useCallback(async (bot: UnifiedBotItem) => {
    const fetchId = ++editCwdFetchRef.current;
    const connectedCenter = Boolean(remoteConnected && remoteIdentity && remoteIdentity.kind !== 'local');
    if (bot.hostKind === 'local' && !connectedCenter) {
      const current = bot.cwd || localHostRef.current?.workspace || '';
      if (editCwdFetchRef.current !== fetchId) return false;
      if (!editCwdDirtyRef.current) setEditCwd(current);
      setEditCwdBaseline(current);
      setEditCwdRevision(null);
      setEditCwdError('');
      return true;
    }
    try {
      const api = await ensureRemoteApi();
      const identity = api?.identity;
      if (!api || !identity) throw new Error(t('中心连接不可用，无法读取工作目录；连接后可重试', 'Center unavailable; cannot load the working directory. Retry once connected'));
      const config = await api.broker(identity, 'center_bot_cwd_get', { deviceId: bot.deviceId, botId: bot.botId });
      if (editCwdFetchRef.current !== fetchId) return false;
      const current = config.value ?? bot.cwd ?? '';
      if (!editCwdDirtyRef.current) setEditCwd(current);
      setEditCwdBaseline(current);
      setEditCwdRevision(config.revision);
      setEditCwdError('');
      return true;
    } catch (error) {
      if (editCwdFetchRef.current !== fetchId) return false;
      setEditCwdRevision(null);
      setEditCwdError(t('工作目录读取失败：', 'Failed to load the working directory: ') + errorText(error));
      return false;
    }
  }, [ensureRemoteApi, remoteConnected, remoteIdentity, t]);

  // 资料页即编辑页：进入/换 Bot 时把共享编辑态预填为当前 Bot。
  const prefillBotProfileEdit = (bot: UnifiedBotItem) => {
    editCwdFetchRef.current++;
    setEditMode('edit');
    setEditMakePrimary(Boolean(bot.isPrimary));
    setEditName(bot.role);
    setEditSubtitle(bot.description ?? '');
    editCwdDirtyRef.current = false;
    const initialCwd = bot.cwd || localHost?.workspace || '';
    setEditCwd(initialCwd);
    setEditCwdBaseline(initialCwd);
    setEditCwdRevision(null);
    setEditCwdError('');
    setEditSaveErrors({});
    setEditCwdSaved(false);
    setEditAvatarPreset(resolveBotAvatarPreset(botAvatarKey(bot), bot.role, bot.isPrimary));
  };

  // 编辑期间以完整身份（设备+bot+连接 profile/generation）为键重读修订；
  // 离开表单/切 create/换目标即失效旧请求，迟到结果不写新表单。
  const editCwdIdentity = activeBot
    ? JSON.stringify([
        activeCenter, activeBot.deviceId, activeBot.botId,
        remoteIdentity?.profileId, remoteIdentity?.generation,
      ])
    : '';
  useEffect(() => {
    if (!activeBot || (screen !== 'bot-profile-manage' && !(screen === 'bot-edit' && editMode === 'edit'))) return;
    void loadEditCwd(activeBot);
    return () => {
      // 身份/表单变化：旧修订立即作废，绝不允许旧 CAS 凭据写新目标。
      editCwdFetchRef.current++;
      setEditCwdRevision(null);
    };
  }, [screen, editMode, editCwdIdentity, remoteConnected, loadEditCwd]);

  const openCreateBotPage = useCallback((forcePrimary = false) => {
    setHubAddMenuOpen(false);
    const nextPreset = forcePrimary
      ? JARVIS_AVATAR_PRESET
      : GROK_AVATAR_PRESETS[listBotItems.length % GROK_AVATAR_PRESETS.length];
    editCwdFetchRef.current++;
    editCwdDirtyRef.current = false;
    setEditMode('create');
    setEditMakePrimary(forcePrimary);
    setEditName(forcePrimary ? t('主 Bot', 'Primary Bot') : '');
    setEditSubtitle('');
    setEditCwd('');
    setEditCwdRevision(null);
    setEditCwdError('');
    setEditTargetHost('local');
    setEditModelRef('');
    setSelectedCreatePresetId(null);
    setEditAvatarPreset(nextPreset);
    setDraftAvatarsByBot(prev => {
      if (!(CREATE_AVATAR_DRAFT_KEY in prev)) return prev;
      const next = { ...prev };
      delete next[CREATE_AVATAR_DRAFT_KEY];
      return next;
    });
    setAvatarTabByBot(prev => {
      if (!(CREATE_AVATAR_DRAFT_KEY in prev)) return prev;
      const next = { ...prev };
      delete next[CREATE_AVATAR_DRAFT_KEY];
      return next;
    });
    setEditInitialSoul('');
    setBotSoulKey(null);
    setBotSoulLoading(false);
    setBotSoulError('');
    setSoulDraft('');
    setSoulDirty(false);
    setEditVoiceTone('未设置'); // i18n-ok
    setEditVoiceSpeed('1x');
    setEditVoiceLang('自动'); // i18n-ok
    nav.push({ screen: 'bot-edit' });
  }, [listBotItems.length, nav.push, t]);

  useEffect(() => {
    if (screen !== 'bot-edit' || editMode !== 'create' || !remoteConnected || !remoteIdentity || !remoteClientRef.current) {
      setCreateModelPicker(null);
      setCreateModelLoading(false);
      return;
    }
    let cancelled = false;
    setCreateModelLoading(true);
    void remoteClientRef.current.api
      .broker(remoteIdentity, 'center_model_picker_get', {})
      .then(picker => {
        if (!cancelled) setCreateModelPicker(picker);
      })
      .catch(() => {
        if (!cancelled) setCreateModelPicker(null);
      })
      .finally(() => {
        if (!cancelled) setCreateModelLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [screen, editMode, remoteConnected, remoteIdentity]);

  const presetsIdentityKey =
    remoteConnected && remoteIdentity && !centerRevoked
      ? `${remoteIdentity.profileId}:${remoteIdentity.generation}`
      : '';

  useEffect(() => {
    setCenterBotPresets([]);
    setSelectedCreatePresetId(null);
  }, [scopeAccountKey]);

  useEffect(() => {
    const needsPresets = (screen === 'bot-edit' && editMode === 'create') || screen === 'bot-soul';
    if (!needsPresets || !presetsIdentityKey || !remoteIdentity || !remoteClientRef.current) {
      return;
    }
    let cancelled = false;
    void remoteClientRef.current.api
      .broker(remoteIdentity, 'center_bot_presets_get', {})
      .then(res => {
        if (!cancelled) {
          setCenterBotPresets(Array.isArray(res?.presets) ? res.presets : []);
        }
      })
      .catch(() => {
        if (!cancelled) setCenterBotPresets([]);
      });
    return () => {
      cancelled = true;
    };
  }, [screen, editMode, presetsIdentityKey, remoteIdentity]);

  const handleSelectCreatePreset = (preset: BotPresetItem | null) => {
    const prevPreset = selectedCreatePresetId
      ? centerBotPresets.find(item => item.id === selectedCreatePresetId) ?? null
      : null;
    if (!preset) {
      setSelectedCreatePresetId(null);
      if (prevPreset) {
        if (editName === prevPreset.role) {
          setEditName(mustCreatePrimaryBot ? t('主 Bot', 'Primary Bot') : '');
        }
        if (editSubtitle === prevPreset.description) {
          setEditSubtitle('');
        }
      }
      return;
    }
    if (preset.id === selectedCreatePresetId) return;
    setSelectedCreatePresetId(preset.id);
    setEditName(preset.role);
    setEditSubtitle(preset.description);
  };

  const resolveGroupWriteApi = useCallback((deviceId: string): DesktopPanelApi | null => {
    const mapped = roomWriteTargetApiMap.get(deviceId);
    if (mapped?.transportConnected && mapped.identity) return mapped;
    const liveApi = remoteClientRef.current?.api;
    const liveIdentity = liveApi?.identity;
    if (!liveApi || !liveIdentity || !liveApi.transportConnected) return null;
    if (liveIdentity.kind === 'local' && liveIdentity.targetDeviceId !== deviceId) return null;
    const online = deviceId === localHostRef.current?.deviceId
      ? localHostRef.current?.phase === 'running'
      : remoteDevices.some(d => d.deviceId === deviceId && d.online);
    if (!online) return null;
    try {
      return targetApi(liveApi, deviceId, true);
    } catch {
      return null;
    }
  }, [roomWriteTargetApiMap, remoteDevices]);

  const createViewTarget = useMemo(() => ({ target: editTargetHost }), [editTargetHost]);
  const createViewTargetRef = useRef(createViewTarget);
  createViewTargetRef.current = createViewTarget;
  const captureCreateView = useCallback(() => {
    const scope = localBotsScopeRef.current;
    const device = localHostRef.current?.deviceId;
    const entry = nav.stackRef.current.at(-1);
    const client = remoteClientRef.current;
    const target = createViewTargetRef.current;
    const binding = centerConnectionRef.current.bindingEpoch;
    const epoch = binding?.current;
    const sameAuth = () => binding?.current === epoch && !centerConnectionRef.current.busy && localBotsMounted.current && localBotsScopeRef.current === scope &&
      (!device || device === localHostRef.current?.deviceId) &&
      (remoteIdentity ? client === remoteClientRef.current && sameBrokerTarget(remoteIdentity, client?.api.identity) : !remoteClientRef.current?.api.identity);
    const sameForm = () => localBotsMounted.current && nav.stackRef.current.at(-1) === entry && createViewTargetRef.current === target;
    return { sameAuth, sameForm, samePage: () => sameAuth() && sameForm() };
  }, [nav.stackRef, remoteIdentity]);

  const openCreateGroupPage = useCallback(() => {
    setHubAddMenuOpen(false);
    setHubContextMenu(null);
    setGroupSearchQuery('');
    if (groupCreateAttempt) {
      setGroupTitle(groupCreateAttempt.title ?? '');
      setGroupMembers(groupCreateAttempt.members);
    } else {
      setGroupTitle('');
      setGroupMembers([]);
      setGroupCreateError('');
    }
    if (getOrCreateRemoteClient) {
      void ensureRemoteApi().then(() => syncRemoteBots());
    }
    nav.push({ screen: 'group-create' });
  }, [groupCreateAttempt, getOrCreateRemoteClient, ensureRemoteApi, syncRemoteBots, nav.push]);

  const handleToggleGroupMember = useCallback((bot: MessageMember) => {
    if (groupCreating || groupCreateAttempt) return;
    setGroupCreateError('');
    setGroupMembers(prev => toggleGroupMember(prev, bot));
  }, [groupCreating, groupCreateAttempt]);

  const discardGroupCreateAttempt = useCallback(() => {
    if (groupCreating) return;
    setGroupCreateAttempt(groupAccount, null);
    setGroupCreateError('');
  }, [groupCreating, groupAccount, setGroupCreateAttempt]);

  const handleCreateGroup = useCallback(async () => {
    if (groupCreateFlight.current || groupCreating) return;
    const isCurrent = captureCreateView().samePage;
    if (!isCurrent()) return;
    const draft = groupCreateAttempt ? null : prepareGroupCreateDraft(groupMembers, groupTitle);
    if (draft && 'error' in draft) {
      setGroupCreateError(t(draft.error.zh, draft.error.en));
      return;
    }
    groupCreateFlight.current = true;
    setGroupCreating(true);
    setGroupCreateError('');
    let confirmed = false;
    try {
      if (getOrCreateRemoteClient && !remoteClientRef.current) await ensureRemoteApi();
      if (!isCurrent()) return;
      let attempt = groupCreateAttempt;
      if (draft) {
        const localId = localHostRef.current?.deviceId ?? localHost?.deviceId;
        const target = pickGroupAuthorityDeviceId(draft.members, localId, deviceId =>
          Boolean(resolveGroupWriteApi(deviceId)) || (deviceId === localId && localHostRef.current?.phase === 'running' &&
            (!getOrCreateRemoteClient || centerConn.ready)));
        if (!target) {
          setGroupCreateError(t('所选成员所在设备当前均离线或未连接中心，请至少包含一位在线设备上的 Bot。',
            'All selected bots are on offline or disconnected hosts. Include at least one bot on an online host.'));
          return;
        }
        attempt = freezeGroupCreateAttempt(draft, target, uuid());
      }
      if (!attempt) return;
      const wApi = resolveGroupWriteApi(attempt.targetDeviceId);
      const wIdentity = wApi?.identity;
      const canFallbackLocal = attempt.targetDeviceId === localHostRef.current?.deviceId &&
        localHostRef.current?.phase === 'running' && (!getOrCreateRemoteClient || centerConn.ready);
      if (!(wApi && wIdentity && wApi.transportConnected) && !canFallbackLocal) {
        setGroupCreateError(groupCreateAttempt
          ? t('目标权威节点当前未连接或离线，请恢复连接后再按原请求重试。', 'Authority host offline. Reconnect and retry the original request.')
          : t('目标节点当前未连接或离线，请恢复连接后再试。', 'Target host is offline or disconnected; reconnect and retry.'));
        return;
      }
      const input = groupCreateInput(attempt);
      setGroupCreateAttempt(groupAccount, attempt);
      const result = await dispatchCreate(async () => wApi && wIdentity && wApi.transportConnected
        ? wApi.mutateIntent(wIdentity, 'createScope', { input })
        : (await BotHost.call({ method: 'createScope', params: { input } })).result as ScopeInfo, Boolean(groupCreateAttempt));
      if (!isCurrent()) return;
      if (result.status !== 'created') {
        if (!result.mayExist) setGroupCreateAttempt(groupAccount, null);
        setGroupCreateError(describeCreateFailure(result.status, errorText(result.error), 'createScope', t, result.mayExist));
        return;
      }
      confirmed = true;
      const createdScope = result.value;
      setGroupCreateAttempt(groupAccount, null);
      setGroupCreateError('');
      setGroupTitle('');
      setGroupMembers([]);
      setGroupSearchQuery('');
      void refreshRoomConversationsRef.current();

      const localId = localHostRef.current?.deviceId;
      const readSource = attempt.targetDeviceId === localId
        ? scopeConversationSources.find(s => s.api === localScopeApi)
        : scopeConversationSources.find(s => s.identity.targetDeviceId === attempt.targetDeviceId);
      const readApi =
        readSource?.api ??
        (attempt.targetDeviceId === localId && localScopeApi ? localScopeApi : wApi);
      const fallbackIdentity: DesktopIdentity =
        wIdentity ??
        localScopeApi?.identity ?? {
          profileId: 'local',
          kind: 'local',
          generation: 0,
          targetDeviceId: attempt.targetDeviceId,
        };
      if (readApi) {
        openScopeConversation({
          key: createdScope.scope.scopeId,
          api: readApi,
          identity: readSource?.identity ?? fallbackIdentity,
          scope: createdScope,
          title: conversationTitle(createdScope.scope, knownBots),
          lastPreview: '',
          lastActivityAt: null,
        });
      } else {
        nav.resetTo({ screen: 'hub' });
      }
    } catch (err) {
      if (isCurrent()) setGroupCreateError(confirmed
        ? t(`群聊已创建，但后续操作失败：${errorText(err)}`, `Group created, but follow-up failed: ${errorText(err)}`)
        : describeCreateFailure('not-sent', errorText(err), 'createScope', t, Boolean(groupCreateAttempt)));
    } finally {
      groupCreateFlight.current = false;
      if (localBotsMounted.current) setGroupCreating(false);
    }
  }, [
    groupCreating,
    groupAccount,
    captureCreateView,
    groupCreateAttempt,
    setGroupCreateAttempt,
    groupMembers,
    groupTitle,
    getOrCreateRemoteClient,
    ensureRemoteApi,
    localHost?.deviceId,
    resolveGroupWriteApi,
    centerConn.ready,
    scopeConversationSources,
    localScopeApi,
    knownBots,
    nav.resetTo,
    t,
  ]);

  useEffect(() => {
    if (mustCreatePrimaryBot && screen === 'hub') {
      openCreateBotPage(true);
    }
  }, [mustCreatePrimaryBot, screen, openCreateBotPage]);

  const openAvatarPicker = (currentPreset: GrokAvatarPreset) => {
    const isCreateMode = screen === 'bot-edit' && editMode === 'create';
    const targetBotKey = isCreateMode ? null : (activeBot?.key ?? null);
    const draftKey = targetBotKey ?? CREATE_AVATAR_DRAFT_KEY;
    setDraftAvatarsByBot(prev =>
      prev[draftKey] ? prev : { ...prev, [draftKey]: { ...currentPreset } },
    );
    setAvatarTabByBot(prev => {
      const existing = prev[draftKey] as string | undefined;
      if (existing === 'shape' || existing === 'eyes' || existing === 'mouth') return prev;
      return { ...prev, [draftKey]: existing === 'expression' ? 'eyes' : 'shape' };
    });
    nav.push({
      screen: 'bot-avatar',
      botKey: targetBotKey,
    });
  };

  const [slashBusy, setSlashBusy] = useState<SlashCommandName>();
  const slashBusyRef = useRef(false);
  const setActionError = action.setError;
  const invalidateBoard = board.invalidate;

  // /clear 与 /compact 都先等后端成功，再用服务端边界重置本地可见历史；失败保留当前输入与原历史。
  // 返回 true 表示服务端已成功且仍在原输入会话（可清命令文本），false 表示已切走/重进后的过期结果。
  const runSlashCommand = useCallback(async (command: SlashCommandName): Promise<boolean> => {
    const bot = activeBot;
    if (!bot) throw new Error(t('请先选择一个 Bot。', 'Select a bot first.'));
    if (slashBusyRef.current) throw new Error(t('上一个命令仍在执行，请稍候。', 'The previous command is still running.'));
    if (activeChatPending && activeChatPending.phase !== 'accepted') {
      throw new Error(t('原请求尚未确认，不能清空或压缩。', 'The original request is unconfirmed; clear or compact is blocked.'));
    }
    if (bot.archivedAt) throw new Error(t('该 Bot 已归档，请先恢复后再操作。', 'This bot is archived. Unarchive it first.'));
    const scopeKey = scopeForBot(bot);
    const ownerKey = chatPendingOwnerKey(bot);
    const slotKey = chatPendingSlotKey(scopeKey, ownerKey);
    if (!scopeKey || !slotKey) throw new Error(t('目标身份尚未就绪，未发送。', 'Target identity unavailable; not sent.'));
    const preClearEntry = pendingByBot.current.get(slotKey);
    if (preClearEntry && preClearEntry.pending.phase !== 'accepted') {
      throw new Error(t('原请求尚未确认，不能清空或压缩。', 'The original request is unconfirmed; clear or compact is blocked.'));
    }
    const boardKey = botBoardKey(pinStorageScope, bot.deviceId, bot.botId);
    const capturedSession = chatComposerSessionRef.current;
    const draftSnapshot = chatDraftRef.current;
    const preClearPendingRequestId = preClearEntry?.pending.requestId;
    const preClearSubmission = chatSubmissionRef.current?.botKey === bot.key ? chatSubmissionRef.current : undefined;
    slashSession.current = { session: capturedSession, command };
    slashBusyRef.current = true;
    setSlashBusy(command);
    setClearNotice(command === '/clear'
      ? t('正在清空对话…', 'Clearing conversation…')
      : t('正在压缩上下文…', 'Compacting context…'));
    try {
      if (bot.hostKind === 'local') {
        const snap = await ensureLocalHostRunning();
        if (!snap || snap.phase !== 'running') throw new Error(t('本机服务未运行，未发送。', 'Local host is not running; not sent.'));
      } else if (!bot.remoteIdentity || !remoteClientRef.current || !remoteConnected) {
        throw new Error(t('目标离线，未发送。', 'Target offline; not sent.'));
      }
      let cleared: ClearHistoryResult | undefined;
      let compacted: CompactResult | undefined;
      try {
        if (bot.hostKind === 'local') {
          const env = await BotHost.call({ method: command === '/clear' ? 'clearHistory' : 'compact', params: { botId: bot.botId } });
          if (command === '/clear') cleared = env.result as ClearHistoryResult;
          else compacted = env.result as CompactResult;
        } else {
          const result = await remoteClientRef.current!.api.call(
            bot.remoteIdentity!,
            command === '/clear' ? 'clearHistory' : 'compact',
            { botId: bot.botId },
          );
          if (command === '/clear') cleared = result as unknown as ClearHistoryResult;
          else compacted = result as unknown as CompactResult;
        }
      } catch (rpcError) {
        if (command !== '/clear') throw rpcError;
        const kind = classifyClearError(rpcError);
        if (kind === 'busy') {
          throw makeClearError(
            t('Bot 正在执行任务，暂无法清空对话；请等待完成或先停止后再试。', 'Bot is busy with active work; conversation was not cleared. Wait for it to finish or stop it first.'),
            'RUNTIME_BUSY',
            'responded',
          );
        }
        if (kind === 'unknown') {
          // 结果未确认：绝不自动重发、不按读到新边界推断成功或清当前输入/待发，只复用现有单飞刷新核对服务端状态。
          if (currentChatScope.current === scopeKey && currentChatPendingSlot.current === slotKey) {
            chatHistoryEpoch.current += 1;
            setChatResumeEpoch(value => value + 1);
          }
          const errCode = typeof (rpcError as { code?: unknown })?.code === 'string'
            ? (rpcError as { code: string }).code
            : 'UNCONFIRMED';
          throw makeClearError(
            t('清空结果未确认，已刷新历史核实状态（未自动重发），待发记录未更改。', 'Clear outcome unconfirmed; refreshing history to verify without auto-retry. Pending records are unchanged.'),
            errCode,
            'unconfirmed',
          );
        }
        throw rpcError;
      }
      if (command === '/clear') {
        invalidateBoard(boardKey);
        applyCutoff(bot.key, scopeKey, cleared?.clearedThroughEntryId ?? 0, { recordZero: true });
        chatHistoryCacheRef.current.delete(scopeKey);
        chatScrollAnchorsRef.current.delete(chatMemoryKey(bot, scopeKey));
        if (pendingChatAnchorRestoreRef.current?.targetKey === chatMemoryKey(bot, scopeKey)) pendingChatAnchorRestoreRef.current = null;
        if (preClearPendingRequestId) removePending(scopeKey, bot, preClearPendingRequestId);
        updateBotMeta(bot.key, { lastText: '', updatedAt: 0, unread: false });
        if (currentChatScope.current !== scopeKey || currentChatPendingSlot.current !== slotKey) return false;
        if (preClearSubmission && chatSubmissionRef.current === preClearSubmission) {
          chatSubmissionRef.current = undefined;
          setChatReceipt(prev => (prev?.requestId === preClearSubmission.requestId ? undefined : prev));
        }
        setStopError('');
        setActionError('');
        setComposerMenuOpen(false);
        setChatTopMenuOpen(false);
        chatHistoryEpoch.current += 1;
        chatHistoryRef.current = [];
        setChatHistory([]);
        setScopedChatLive(prev =>
          prev && prev.scopeKey === scopeKey
            ? {
                ...prev,
                state: {
                  ...prev.state,
                  ...(prev.state.durableWaits !== undefined ? { durableWaits: [] } : {}),
                },
              }
            : prev,
        );
        setChatObservationError('');
        setChatHistoryError('');
        if (!isSameChatComposerSession(scopeKey, capturedSession)) return false;
        setEditingTurn(null);
        setLocalDraftSessionKey(v => v + 1);
        // 仅当当前输入仍是 "/clear" 命令文本且无文件芯片时清掉；保留无关输入、图片附件与文件引用。
        if (
          draftSnapshot.trim() === '/clear' &&
          chatDraftRef.current.trim() === '/clear' &&
          !hasCenterFileRefs(chatDraftBodyPartsRef.current)
        ) {
          chatDraftRef.current = '';
          chatDraftBodyPartsRef.current = [];
          setChatDraft('');
          setChatDraftBodyParts([]);
        }
        const doneText = t('已清空当前对话并重置上下文', 'Conversation cleared and context reset');
        setClearNotice(doneText);
        window.setTimeout(() => setClearNotice(prev => prev === doneText ? '' : prev), 2500);
        refreshContextStatusRef.current();
        return true;
      }
      // 切换或重进会话后只影响服务端，不改新会话的输入/UI。
      if (!isSameChatComposerSession(scopeKey, capturedSession)) return false;
      setComposerMenuOpen(false);
      setChatTopMenuOpen(false);
      // /compact 成功后才清掉实际命令文本；若等待期间已写入新文本或芯片则保留，不误删。
      if (
        draftSnapshot.trim() === command &&
        chatDraftRef.current.trim() === command &&
        !hasCenterFileRefs(chatDraftBodyPartsRef.current)
      ) {
        chatDraftRef.current = '';
        chatDraftBodyPartsRef.current = [];
        setChatDraft('');
        setChatDraftBodyParts([]);
      }
      const compactText = compacted?.compacted
        ? t('已压缩较早的上下文', 'Earlier context compacted')
        : t('没有可压缩的历史', 'Nothing to compact');
      setClearNotice(compactText);
      window.setTimeout(() => setClearNotice(prev => prev === compactText ? '' : prev), 2500);
      refreshContextStatusRef.current();
      return true;
    } catch (error) {
      // 异步完成时已切到别的会话或已重进：不向新会话写错误/提示，也不把失败当成成功。
      if (!isSameChatComposerSession(scopeKey, capturedSession)) return false;
      setClearNotice('');
      throw error;
    } finally {
      slashSession.current = null;
      slashBusyRef.current = false;
      setSlashBusy(undefined);
    }
  }, [activeBot, activeChatPending, scopeAccountKey, applyCutoff, ensureLocalHostRunning, invalidateBoard, isSameChatComposerSession, pinStorageScope, remoteConnected, removePending, setActionError, t, updateBotMeta]);

  /** 停止在途按 bot.key 去重：切换 Bot 不复用其他 Bot 的 abort Promise。 */
  const stopInFlightRef = useRef(new Map<string, Promise<unknown>>());
  const [stopping, setStopping] = useState<Set<string>>(() => new Set());

  const sendMessage = (delivery: TurnDeliveryMode = 'followUp') =>
    action.run(async () => {
      const bot = activeBot;
      if (!bot) return;
      if (bot.hostKind === 'remote') {
        setOfflineNotice({ botKey: bot.key, text: t('目标离线，未发送。', 'Target offline; not sent.') });
        return;
      }
      if (deletingBots.current.has(bot.key) || sendingReceipt) return;
      if (bot.archivedAt) throw new Error(t('该 Bot 已归档，请先恢复后再发送消息', 'This bot is archived. Unarchive it first.'));
      if (imageUploading || editSubmitting) return;
      const botScopeKey = scopeForBot(bot);
      const botLive = chatLiveForBot(bot, botScopeKey);
      const effectiveLive = isStaleLiveState(botLive, getCutoff(bot.key, botScopeKey)) ? undefined : botLive;
      const currentActivity = resolveBotActivity(effectiveLive);
      if (
        stopping.has(bot.key) ||
        currentActivity.phase === 'stopping' ||
        isBotPreLlmPhase(currentActivity.phase)
      ) {
        return;
      }
      const capturedSession = chatComposerSessionRef.current;
      const draftSnapshot = chatDraftRef.current;
      const draftBodyPartsSnapshot = chatDraftBodyPartsRef.current;
      const draftAttachmentMetas = [...chatDraftAttachmentsRef.current];
      const pastedTextsSnapshot = [...localPastedTextsRef.current];
      const quoteSnapshot = activeQuoteRef.current;
      const send = preparePrimaryChatSend({
        text: draftSnapshot,
        bodyParts: draftBodyPartsSnapshot,
        attachments: draftAttachmentMetas,
        pastedTexts: pastedTextsSnapshot,
        quoteText: quoteSnapshot?.text,
        taskPrefix: activeBotTaskPrefix,
      });
      if (!send) return;
      if (send.kind === 'command') { await runSlashCommand(send.command); return; }
      if (send.kind === 'shortcut') {
        chatDraftRef.current = '';
        chatDraftBodyPartsRef.current = [];
        setChatDraft('');
        setChatDraftBodyParts([]);
        if (send.command === '/model') handleOpenChatModelRef.current();
        else handleOpenChatContextRef.current();
        return;
      }
      if (!centerConn.ready || centerConn.status?.state === 'disconnected') {
        setOfflineNotice({ botKey: bot.key, text: t('中心离线，未发送。', 'Center offline; not sent.') });
        return;
      }
      const scopeKey = scopeForBot(bot);
      const ownerKey = chatPendingOwnerKey(bot);
      const slotKey = chatPendingSlotKey(scopeKey, ownerKey);
      if (!scopeKey || !slotKey) throw new Error(t('目标身份尚未就绪，未发送。', 'Target identity unavailable; not sent.'));
      const capturedTaskScopeKey = taskScopeKey;
      const linkedTaskSnapshot = activeBotLinkedTask;
      const { rawText: trimmed, payload } = send;
      const submission: ChatPending = {
        botKey: ownerKey, scopeKey, requestId: uuid(), ...payload,
        ...(delivery ? { delivery } : {}),
        phase: 'sending',
        submittedAt: Date.now(),
        afterEntryId: Math.max(maxHistoryEntryId(chatHistory), Number(effectiveLive?.lastEntryId) || 0, getCutoff(bot.key, scopeKey)),
      };
      chatSubmissionRef.current = submission;
      updatePending({ pending: submission }, bot, false);
      forceChatScrollBottom();
      setLocalDraftSessionKey(v => v + 1);
      chatDraftRef.current = '';
      chatDraftBodyPartsRef.current = [];
      chatDraftAttachmentsRef.current = [];
      localPastedTextsRef.current = [];
      localPastedTextCounterRef.current = 1;
      activeQuoteRef.current = null;
      setChatDraft('');
      setChatDraftBodyParts([]);
      setChatDraftAttachments([]);
      setLocalPastedTexts([]);
      setActiveQuote(null);
      setComposerImageError('');
      setComposerMenuOpen(false);
      setChatTopMenuOpen(false);
      localInFlight.current.add(submission.requestId);
      const stillOwned = () => pendingByBot.current.get(slotKey)?.pending.requestId === submission.requestId;
      const awaitingReceipt = () => stillOwned() && !pendingByBot.current.get(slotKey)?.receipt;
      const restore = () => {
        if (!awaitingReceipt()) return;
        removePending(scopeKey, bot, submission.requestId);
        if (!isSameChatComposerSession(scopeKey, capturedSession)) return;
        const newer = chatDraftRef.current;
        const newerParts = chatDraftBodyPartsRef.current;
        let restored: string;
        let restoredParts: BodyPart[];
        if (newer || hasCenterFileRefs(newerParts)) {
          if (hasCenterFileRefs(draftBodyPartsSnapshot) || hasCenterFileRefs(newerParts)) {
            const origParts = draftBodyPartsSnapshot.length > 0
              ? draftBodyPartsSnapshot
              : plainTextToBodyParts(draftSnapshot);
            const nextParts = newerParts.length > 0 ? newerParts : plainTextToBodyParts(newer);
            const groups = [origParts, nextParts].filter(group => group.length > 0);
            restoredParts = groups.length > 0 ? mergeBodyPartsList(groups, '\n') : [];
            restored = flattenBodyParts(restoredParts);
          } else {
            restored = draftSnapshot ? `${draftSnapshot}\n${newer}` : newer;
            restoredParts = plainTextToBodyParts(restored);
          }
        } else {
          restored = draftSnapshot;
          restoredParts = draftBodyPartsSnapshot.length > 0
            ? draftBodyPartsSnapshot
            : plainTextToBodyParts(draftSnapshot);
        }
        const existingAtts = chatDraftAttachmentsRef.current;
        const sameAtts = existingAtts.length === draftAttachmentMetas.length &&
          existingAtts.every((a, i) => a.id === draftAttachmentMetas[i]?.id);
        const restoredAtts = existingAtts.length > 0 && !sameAtts
          ? dedupeAttachmentMetas(existingAtts, draftAttachmentMetas, IMAGE_MAX_COUNT)
          : draftAttachmentMetas;
        chatDraftRef.current = restored;
        chatDraftBodyPartsRef.current = restoredParts;
        chatDraftAttachmentsRef.current = restoredAtts;
        setChatDraft(restored);
        setChatDraftBodyParts(restoredParts);
        setChatDraftAttachments(restoredAtts);
        if (pastedTextsSnapshot.length > 0) {
          const restoredPasted = [...pastedTextsSnapshot, ...localPastedTextsRef.current];
          localPastedTextsRef.current = restoredPasted;
          setLocalPastedTexts(restoredPasted);
        }
        if (quoteSnapshot && !activeQuoteRef.current) {
          activeQuoteRef.current = quoteSnapshot;
          setActiveQuote(quoteSnapshot);
        }
      };
      try {
        // Let React paint the optimistic turn before persistent storage or IPC.
        await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
        if (!awaitingReceipt()) return;
        if (!updatePending({ pending: submission }, bot)) { restore(); if (isSameChatComposerSession(scopeKey, capturedSession)) throw new Error(t('无法保存请求，未发送。', 'Cannot save request; not sent.')); return; }
        const snap = await ensureLocalHostRunning();
        if (!awaitingReceipt()) return;
        const center = centerConnectionRef.current;
        if (!snap || snap.phase !== 'running' || !snap.deviceId || !center.ready || center.status?.state === 'disconnected' ||
            center.bindingEpoch?.current !== bindingEpoch || scopeAccountRef.current.key !== scopeAccountKey ||
            chatStorageKey(center.saved?.url || center.url || '', snap.deviceId, bot.botId) !== scopeKey) {
          restore();
          if (isSameChatComposerSession(scopeKey, capturedSession)) setOfflineNotice({ botKey: bot.key, text: t('目标离线，未发送。', 'Target offline; not sent.') });
          return;
        }
        let receipt: HostSubmission;
        try {
          const result = await BotHost.call({
            method: 'submit',
            params: {
              botId: bot.botId,
              requestId: submission.requestId,
              ...payload,
              ...(delivery === 'steer' ? { delivery: 'steer' } : {}),
            },
          });
          receipt = result.result as HostSubmission;
        } catch (error) {
          if (!awaitingReceipt()) return;
          if (!isDefiniteSendFailure(error)) {
            updatePending({ pending: { ...submission, phase: 'recovering' } }, bot);
            return;
          }
          restore();
          if (isSameChatComposerSession(scopeKey, capturedSession)) throw error;
          return;
        }
        if (!stillOwned()) return;
        if (!applySubmissionReceipt(scopeKey, bot, receipt)) {
          if (awaitingReceipt()) updatePending({ pending: { ...submission, phase: 'recovering' } }, bot);
          return;
        }
        updateBotMeta(bot.key, { lastText: trimmed || (pastedTextsSnapshot[0]?.content.slice(0, 80) ?? ''), updatedAt: Date.now(), unread: false });
        // A haptic or linked-task failure cannot undo an already persisted acceptance.
        if (isSameChatComposerSession(scopeKey, capturedSession)) {
          mobileHaptic('tick');
          if (linkedTaskSnapshot && trimmed) handleTaskMessageAccepted(linkedTaskSnapshot, trimmed, bot, capturedTaskScopeKey);
        }
        const result = await sharedHistoryRead(
          chatHistoryFlights.current, scopeKey, chatHistoryEpoch,
          () => currentChatScope.current === scopeKey && currentChatPendingSlot.current === slotKey,
          fresh => readBotHistory(bot.botId, BotHost, fresh),
        ).catch(() => null);
        if (currentChatScope.current === scopeKey && currentChatPendingSlot.current === slotKey && stillOwned() && result) {
          applyFetchedHistory(bot.key, scopeKey, result);
        }
      } finally {
        localInFlight.current.delete(submission.requestId);
      }
    });

  const submitEditedTurn = () => {
    const bot = activeBot;
    const currentEdit = activeEditing;
    if (!bot || !currentEdit || !canEditHistoryTurn || imageUploading || action.busy ||
      deletingBots.current.has(bot.key) || editFlightRef.current === currentEdit) return;
    const scopeKey = currentEdit.scopeKey;
    const capturedSession = chatComposerSessionRef.current;
    const previousSubmission = chatSubmissionRef.current;
    const stillEditing = () => isSameChatComposerSession(scopeKey, capturedSession) &&
      editingTurnRef.current === currentEdit && chatSubmissionRef.current === previousSubmission && getCutoff(bot.key, scopeKey) < currentEdit.entryId;
    if (!stillEditing() || !editReadyRef.current) return;
    const rawEditParts = currentEdit.bodyParts && hasCenterFileRefs(currentEdit.bodyParts)
      ? currentEdit.bodyParts
      : plainTextToBodyParts(currentEdit.text);
    const trimmedEditParts = trimBodyParts(rawEditParts);
    const editHasFileRefs = hasCenterFileRefs(trimmedEditParts);
    const trimmed = editHasFileRefs ? flattenBodyParts(trimmedEditParts) : currentEdit.text.trim();
    const editBodyParts = editHasFileRefs ? trimmedEditParts : undefined;
    const attachmentIds = currentEdit.attachments.map(a => a.id);
    if (!trimmed && !editHasFileRefs && attachmentIds.length === 0) return;
    const requestId = uuid();
    const targetEntryId = currentEdit.entryId;
    const params = {
      botId: bot.botId, requestId, entryId: targetEntryId, text: trimmed,
      ...(editBodyParts ? { bodyParts: editBodyParts } : {}),
      ...(attachmentIds.length ? { attachments: attachmentIds } : {}),
    };
    editFlightRef.current = currentEdit;
    setSubmittingEdit(currentEdit);
    return action.run(async () => {
      try {
        let receipt: HostSubmission;
        if (bot.hostKind === 'local') {
          if (!centerConn.ready || centerConn.status?.state === 'disconnected') {
            setOfflineNotice({ botKey: bot.key, text: t('中心离线，编辑内容已保留。', 'Center offline; edit retained.') });
            return;
          }
          const snap = await ensureLocalHostRunning();
          if (!stillEditing()) return;
          const center = centerConnectionRef.current;
          if (snap?.phase !== 'running' || !snap.deviceId || !center.ready || center.status?.state === 'disconnected' ||
            chatStorageKey(center.saved?.url || center.url || '', snap.deviceId, bot.botId) !== scopeKey) {
            setOfflineNotice({ botKey: bot.key, text: t('目标离线，编辑内容已保留。', 'Target offline; edit retained.') });
            return;
          }
          if (!editReadyRef.current) return;
          receipt = (await BotHost.call({ method: 'editMessage', params })).result as HostSubmission;
        } else {
          if (!bot.remoteIdentity || !remoteClientRef.current || !remoteConnected || bot.online === false) {
            setOfflineNotice({ botKey: bot.key, text: t('目标离线，编辑内容已保留。', 'Target offline; edit retained.') });
            return;
          }
          receipt = await remoteClientRef.current.api.call(bot.remoteIdentity, 'editMessage', params);
        }
        if (!stillEditing()) return;
        if (!matchesComposerSubmission(receipt, params)) throw new Error(t('未收到匹配的编辑回执，请核对历史。', 'Edit receipt did not match; check history.'));
        mobileHaptic('tick');
        setEditingTurn(prev => prev === currentEdit ? null : prev);
        chatHistoryEpoch.current += 1;
        const cachedBeforeEdit = chatHistoryCacheRef.current.get(scopeKey);
        if (cachedBeforeEdit) {
          const trimmedCache = cachedBeforeEdit.filter(item => Number(item.id) < targetEntryId);
          if (trimmedCache.length > 0) chatHistoryCacheRef.current.set(scopeKey, trimmedCache);
          else chatHistoryCacheRef.current.delete(scopeKey);
        }
        const ownerKey = chatPendingOwnerKey(bot);
        const slotKey = chatPendingSlotKey(scopeKey, ownerKey);
        if (currentChatScope.current === scopeKey && slotKey && currentChatPendingSlot.current === slotKey) {
          setChatHistory(prev => prev.filter(item => Number(item.id) < targetEntryId));
          setScopedChatLive(prev =>
            prev && prev.scopeKey === scopeKey && prev.botKey === bot.key
              ? {
                  ...prev,
                  state: {
                    ...prev.state,
                    history: Array.isArray(prev.state.history)
                      ? prev.state.history.filter(item => Number(item.id) < targetEntryId)
                      : prev.state.history,
                    ...(prev.state.durableWaits !== undefined ? { durableWaits: [] } : {}),
                  },
                }
              : prev,
          );
        }
        const submission: ChatPending = {
          botKey: ownerKey || bot.key,
          scopeKey,
          requestId,
          text: trimmed,
          ...(editBodyParts ? { bodyParts: editBodyParts } : {}),
          ...(attachmentIds.length ? { attachments: attachmentIds } : {}),
          phase: 'accepted',
          submittedAt: Date.now(),
          afterEntryId: Math.max(0, targetEntryId - 1),
          admission: (receipt as TurnAdmissionCarrier).admission ?? null,
        };
        if (currentChatScope.current === scopeKey && slotKey && currentChatPendingSlot.current === slotKey) {
          chatSubmissionRef.current = submission;
        }
        if (slotKey) updatePending({ pending: submission, receipt }, bot);
        forceChatScrollBottom();
        updateBotMeta(bot.key, { lastText: trimmed, updatedAt: Date.now(), unread: false });
        const refreshCurrent = () => isSameChatComposerSession(scopeKey, capturedSession) && chatSubmissionRef.current === submission;
        const freshResult = await sharedHistoryRead(
          chatHistoryFlights.current,
          scopeKey,
          chatHistoryEpoch,
          refreshCurrent,
          async () => {
            if (bot.hostKind === 'local') return readBotHistory(bot.botId, BotHost);
            const api = remoteClientRef.current?.api;
            const identity = bot.remoteIdentity;
            return api && identity ? readBotHistory(bot.botId, { api, identity }) : null;
          },
        ).catch(() => null);
        if (freshResult && refreshCurrent()) {
          applyFetchedHistory(bot.key, scopeKey, freshResult);
        }
      } catch (error) {
        if (stillEditing()) throw error;
      } finally {
        if (editFlightRef.current === currentEdit) {
          editFlightRef.current = null;
          setSubmittingEdit(null);
        }
      }
    });
  };

  // 两种传输都显式 submit 原请求；accepted 的 outbox 记录不能再走 pending_send。
  const retryAdmission = (failedRequestId: string) => {
    const bot = activeBot;
    const scopeKey = activeChatScope;
    const ownerKey = chatPendingOwnerKey(bot);
    const slotKey = chatPendingSlotKey(scopeKey, ownerKey);
    const entry = slotKey ? pendingByBot.current.get(slotKey) : undefined;
    if (!bot || !slotKey || !entry || entry.pending.botKey !== ownerKey || retryAdmissionInFlightRef.current) return;
    const session = chatComposerSessionRef.current;
    const epoch = chatHistoryEpoch.current;
    const input = { ...entry.pending, botId: bot.botId, targetDeviceId: bot.deviceId };
    const currentAdmission = () => {
      const current = pendingByBot.current.get(slotKey);
      if (!isSameChatComposerSession(scopeKey, session) || currentChatPendingSlot.current !== slotKey ||
        chatHistoryEpoch.current !== epoch ||
        current?.pending.requestId !== failedRequestId || chatAdmissionRef.current?.requestId !== failedRequestId ||
        (current.receipt && !matchesAwaitingAdmission(current.receipt, input))) return null;
      return chatAdmissionRef.current;
    };
    if (currentAdmission()?.phase !== 'failed') return;
    retryAdmissionInFlightRef.current = true;
    return action.run(async () => {
      try {
        const api = remoteClientRef.current?.api;
        const identity = bot.remoteIdentity;
        let submit: (params: RemoteControlMethodMap['submit']['params']) => Promise<HostSubmission>;
        if (bot.hostKind === 'local') {
          if (!centerConn.ready || centerConn.status?.state === 'disconnected') {
            setOfflineNotice({ botKey: bot.key, text: t('中心离线，未发送。', 'Center offline; not sent.') });
            return;
          }
          const snap = await ensureLocalHostRunning();
          const center = centerConnectionRef.current;
          if (snap?.phase !== 'running' || !snap.deviceId || !center.ready || center.status?.state === 'disconnected' ||
            chatStorageKey(center.saved?.url || center.url || '', snap.deviceId, bot.botId) !== scopeKey) return;
          submit = async params => (await BotHost.call({ method: 'submit', params })).result as HostSubmission;
        } else {
          if (!api || !identity || !remoteConnected || bot.online === false) {
            setOfflineNotice({ botKey: bot.key, text: t('目标离线，未发送。', 'Target offline; not sent.') });
            return;
          }
          submit = params => api.call(identity, 'submit', params);
        }
        const receipt = await submitAdmissionRetry(bot.botId, entry.pending, currentAdmission, submit);
        const current = pendingByBot.current.get(slotKey);
        if (receipt && current && currentAdmission()?.requestId === receipt.requestId &&
          (current.receipt === entry.receipt || current.pending.admission?.phase === 'failed' || receipt.status !== 'queued' || receipt.submissionId !== null)) {
          applySubmissionReceipt(scopeKey, bot, receipt);
        }
      } catch (error) {
        // Retry failure (including not-sent) says nothing about the original acceptance.
        if (currentAdmission()?.phase === 'failed') throw error;
      } finally {
        retryAdmissionInFlightRef.current = false;
      }
    });
  };

  const saveAvatar = async (bot: { deviceId: string; botId: string }, value: GrokAvatarPreset | null) => {
    const api = await ensureRemoteApi();
    if (!api) throw new Error(t('请先连接中心，再保存头像', 'Connect to the center before saving an avatar'));
    await saveCentralBotAvatar(api, bot, value);
    setAvatarVersion(v => v + 1);
  };

  const leaveCreateBotForm = (localBot?: UnifiedBotItem) => {
    if (nav.stackRef.current.at(-2)?.screen === 'group-create') {
      if (!popCurrentScreen()) nav.resetTo({ screen: 'hub' });
    } else if (localBot) openBotChat(localBot);
    else nav.resetTo({ screen: 'hub' });
  };

  const createTarget = mustCreatePrimaryBot ? 'local' : editTargetHost;
  const createCenter = centerConn.saved?.url || activeCenter;
  const createOwner = useMemo(() => createBotOwner(createTarget, localHost?.deviceId, createCenter, remoteIdentity),
    [createTarget, localHost?.deviceId, createCenter, remoteIdentity]);
  const createAttempt = useMemo(() => {
    try { return readCreateBotAttempt(createOwner, localStorage); } catch { return null; }
  }, [createOwner, createRevision]);
  const offlineCreateTargets = useMemo(() => {
    if (screen !== 'bot-edit' || editMode !== 'create' || !remoteIdentity) return [];
    try {
      return remoteDevices.filter(d => !d.online && readCreateBotAttempt(
        createBotOwner(d.deviceId, localHost?.deviceId, createCenter, remoteIdentity), localStorage)).map(d => d.deviceId);
    } catch { return []; }
  }, [screen, editMode, remoteDevices, localHost?.deviceId, createCenter, remoteIdentity, createRevision]);
  const reconcileCreateAttempt = () => {
    if (action.busy || !createOwner || !createAttempt || createAttempt.createdBotId) return;
    const { target, requestId } = createAttempt;
    const view = captureCreateView();
    const samePage = target === 'local' ? view.sameForm : view.samePage;
    const { sameAuth } = view;
    if (!samePage()) return;
    void action.run(async () => {
      try {
        let bot: HostBot | null;
        if (target === 'local') {
          const snap = await BotHost.snapshot();
          if (!localBotsMounted.current || snap?.phase !== 'running' || !snap.deviceId || snap.deviceId !== localHost?.deviceId ||
              snap.deviceId !== localHostRef.current?.deviceId) throw new Error(t('原本机设备不可用。', 'Original local device unavailable.'));
          bot = (await BotHost.call({ method: 'findByRequest', params: { requestId } })).result as HostBot | null;
          if (!localBotsMounted.current || localHostRef.current?.deviceId !== snap.deviceId || (bot && bot.deviceId !== snap.deviceId)) return;
        } else {
          const api = remoteClientRef.current?.api;
          if (!api?.transportConnected || !sameAuth() || !remoteDevices.some(d => d.deviceId === target && d.online)) throw new Error(t('原连接不可用', 'Original connection unavailable'));
          const identity = api.identityForTarget(target);
          const found = await api.call(identity, 'findByRequest', { requestId });
          if (!sameAuth() || (found && (!found.botId || !await confirmFoundCreateBot(api, identity, requestId, found, sameAuth)))) return;
          bot = found;
        }
        if (!bot?.botId) throw new Error(t('尚未找到原请求，已保留原 ID', 'Original request not found yet; its ID is retained'));
        // A read proves creation only. Never replay setup writes or claim that they all completed.
        changeCreate(createOwner, requestId, { target, requestId, createdBotId: bot.botId });
      } catch (error) {
        if (samePage()) throw error;
      }
    });
  };

  // Save in Edit Bot / Create Bot (15847.jpg "完成")
  const handleSaveBotEdit = (scope: 'all' | 'profile' | 'cwd' = 'all') => {
    if (action.busy || editSaveInFlight.current) return;
    editSaveInFlight.current = true;
    const draftOwner = profileEditKeyRef.current;
    return action.run(async () => {
      const roleName = editName.trim();
      if (scope !== 'cwd' && !roleName) return;

      if (editMode === 'create') {
        const targetHost = createTarget;
        const local = targetHost === 'local';
        const api = remoteClientRef.current?.api;
        const { sameAuth, samePage: isCurrent } = captureCreateView();
        if (!isCurrent()) return;
        if (createAttempt) throw new Error(t('创建结果未确认，请按原 ID 对账', 'Creation unconfirmed; check the original request'));
        if (!local && (!remoteConnected || !remoteIdentity || !api || !remoteDevices.some(device => device.deviceId === targetHost && device.online))) {
          throw new Error(t('所选设备不可用，创建请求未发出', 'Selected device unavailable; create request not sent'));
        }
        const snap = local ? await ensureLocalHostRunning() : undefined;
        if (!isCurrent()) return;
        if (local && snap?.phase !== 'running') throw new Error(t('正在初始化运行环境，创建请求未发出', 'Runtime initializing; create request not sent'));
        const targetIdentity = local ? null : api!.identityForTarget(targetHost);
        const shouldMakePrimary = editMakePrimary || mustCreatePrimaryBot;
        const params = {
          requestId: uuid(), role: roleName, description: editSubtitle.trim(), modelRef: null,
          ...(editCwd.trim() ? { cwd: editCwd.trim() } : {}),
          ...(shouldMakePrimary ? { makePrimary: true } : {}),
        };
        const owner = createBotOwner(targetHost, snap?.deviceId, createCenter, remoteIdentity);
        const attempt = { requestId: params.requestId, target: targetHost };
        if (!owner || !changeCreate(owner, null, attempt)) throw new Error(t('原请求或设备身份待核对，未发送。', 'Check the original request or device identity before creating.'));
        const result = await dispatchCreate(async () => local
          ? (await BotHost.call({ method: 'createBot', params })).result as HostBot
          : api!.mutateIntent(targetIdentity!, 'createBot', params));
        if (result.status !== 'created') {
          if (!result.mayExist) changeCreate(owner, params.requestId, null);
          if (isCurrent()) throw new Error(describeCreateFailure(result.status, errorText(result.error), 'createBot', t));
          return;
        }

        const created = result.value;
        const deviceId = local ? snap!.deviceId : targetHost;
        if (!created?.botId || created.deviceId !== deviceId) {
          if (isCurrent()) throw new Error(t('创建回执与原设备不符，请核对原请求。', 'Create receipt did not match the device. Check the original request.'));
          return;
        }
        const authorized = () => sameAuth() && (!local || localHostRef.current?.deviceId === deviceId);
        // Keep a durable, owner-scoped partial result across interruption; clear it only after setup.
        if (!changeCreate(owner, params.requestId, { ...attempt, createdBotId: created.botId }) || !authorized()) return;
        const key = local ? `local:local:${created.botId}` : `remote:${targetIdentity!.profileId}:${targetHost}:${created.botId}`;
        let assignedModelRef = created.modelRef;
        let partial = false;
        const warn = (error: unknown) => {
          partial = true;
          if (isCurrent()) notify({ id: `bot-create-setup:${created.botId}`, tone: 'warning',
            title: t(`Bot 已创建，但后续操作失败：${errorText(error)}`, `Bot created, but follow-up failed: ${errorText(error)}`) });
        };
        try {
          if (!initializeBotAvatar(created, editAvatarPreset)) warn(t('头像已变更或无法保存。', 'Avatar changed or could not be saved.'));
          setAvatarVersion(v => v + 1);
          const selectedPreset = remoteConnected && remoteIdentity && api
            ? centerBotPresets.find(item => item.id === selectedCreatePresetId) : null;
          const centerTarget = api && remoteConnected && remoteIdentity && deviceId &&
            (remoteIdentity.kind === 'relay' || remoteIdentity.targetDeviceId === deviceId)
            ? api.identityForTarget(deviceId) : null;
          const getSoul = async () => initialBotSoul(parseBotSoul(local
            ? (await BotHost.call({ method: 'getBotSoul', params: { botId: created.botId } })).result
            : await api!.call(targetIdentity!, 'getBotSoul', { botId: created.botId })), created.role, t);
          const setSoul = async (expectedRevision: string, text: string) => {
            if (!authorized()) throw new Error(t('原连接不可用', 'Original connection unavailable'));
            const params = { botId: created.botId, input: { expectedRevision, text } };
            if (local) await BotHost.call({ method: 'setBotSoul', params });
            else await api!.call(targetIdentity!, 'setBotSoul', params);
          };
          let refreshCenter = false;
          if (selectedPreset) {
            const presetResult = await applyBotPresetAfterCreate({ preset: selectedPreset, getSoul, setSoul,
              enableSkill: async installationId => {
                if (!authorized() || !api?.transportConnected || !centerTarget) throw new Error(t('中心连接不可用', 'Center connection unavailable'));
                await api.broker(centerTarget, 'center_bot_capability_set', {
                  deviceId: centerTarget.targetDeviceId, botId: created.botId, installationId,
                  expectedRevision: 0, enabled: true, overrides: {},
                });
              }, t,
            });
            if (!authorized()) return;
            if (isCurrent()) setSelectedCreatePresetId(null);
            refreshCenter ||= presetResult.enabledSkillNames.length > 0;
            const warning = formatPresetApplyWarning(presetResult, t);
            if (presetResult.incomplete) partial = true;
            if (warning && isCurrent()) notify({ id: `bot-preset-apply:${created.botId}`, tone: 'warning', title: warning, durationMs: 7000 });
          } else if (local && soulDraft.trim()) {
            try {
              const soul = await getSoul();
              if (soul?.revision) await setSoul(soul.revision, soulDraft);
              else warn(t('未能读取人设版本', 'Could not read the SOUL revision'));
            } catch (error) { warn(error); }
          }
          if (!authorized()) return;
          const modelRef = editModelRef.trim();
          if (modelRef) {
            try {
              if (!api?.transportConnected || !centerTarget) throw new Error(t('中心连接不可用', 'Center connection unavailable'));
              const target = { deviceId: centerTarget.targetDeviceId, botId: created.botId };
              const cfg = await api.broker(centerTarget, 'center_bot_model_get', target);
              if (!authorized() || !api.transportConnected) return;
              const patch = initialBotModelPatch(cfg, modelRef, t);
              if (patch) await api.broker(centerTarget, 'center_bot_model_set', { ...target, ...patch });
              assignedModelRef = modelRef;
              refreshCenter = true;
            } catch (error) { warn(error); }
          }
          if (!authorized()) return;
          if (local) {
            if (refreshCenter) void syncRemoteBots().catch(warn);
            await syncLocalBots(snap);
          } else await syncRemoteBots();
        } catch (error) { warn(error); }
        if (partial || !authorized() || !changeCreate(owner, params.requestId, null) || !isCurrent()) return;
        try {
          leaveCreateBotForm(local ? {
            key, deviceId: created.deviceId, botId: created.botId, role: roleName,
            cwd: created.cwd, modelRef: assignedModelRef, createdAt: created.createdAt,
            isPrimary: created.isPrimary ?? shouldMakePrimary, hostKind: 'local', hostId: 'local', hostLabel: t('本机', 'Local'),
          } : undefined);
        } catch (error) {
          warn(error);
          nav.resetTo({ screen: 'hub' });
        }
      } else if (activeBot) {
        const trimmedCwd = editCwd.trim();
        const cwdChanged = scope !== 'profile' && trimmedCwd !== (scope === 'cwd' ? editCwdBaseline : activeBot.cwd ?? '');
        const profileChanged = scope !== 'cwd' && (roleName !== activeBot.role || editSubtitle.trim() !== (activeBot.description ?? ''));
        if (scope !== 'all') setEditSaveErrors(errors => ({ ...errors, [scope]: '' }));
        if (scope === 'cwd') setEditCwdSaved(false);
        const saveCwd = async () => {
          if (!cwdChanged) return;
          if (editCwdRevision === null) {
            throw new Error(t('工作目录修订尚未读取，请重新读取后再保存', 'Working directory revision not loaded; reload before saving'));
          }
          const fetchId = editCwdFetchRef.current;
          const api = await ensureRemoteApi();
          if (profileEditKeyRef.current !== draftOwner || editCwdFetchRef.current !== fetchId) return;
          const identity = activeBot.hostKind === 'local' ? api?.identity : activeBot.remoteIdentity;
          const broker = activeBot.hostKind === 'local' ? api : remoteClientRef.current?.api;
          if (!broker || !identity) {
            throw new Error(t('请先连接中心，再修改工作目录', 'Connect to the center before changing the working directory'));
          }
          try {
            const config = await broker.broker(identity, 'center_bot_cwd_set', {
              deviceId: activeBot.deviceId, botId: activeBot.botId,
              expectedRevision: editCwdRevision, value: trimmedCwd,
            });
            if (profileEditKeyRef.current !== draftOwner || editCwdFetchRef.current !== fetchId) return;
            setEditCwdRevision(config.revision);
            editCwdDirtyRef.current = false;
            setEditCwd(config.value ?? trimmedCwd);
            setEditCwdBaseline(config.value ?? trimmedCwd);
            setEditCwdError('');
            if (scope === 'cwd') setEditCwdSaved(true);
          } catch (error) {
            const code = (error as { code?: string })?.code;
            if (editCwdFetchRef.current === fetchId && (code === 'REVISION_CONFLICT' || code === 'REQUEST_CONFLICT')) {
              setEditCwdRevision(null);
              setEditCwdError(t('工作目录已被其他修改占用，请重新读取后再保存', 'Working directory was changed elsewhere; reload and save again'));
            }
            throw error;
          }
        };
        try {
          if (scope !== 'profile' && !trimmedCwd) {
            throw new Error(t('工作目录不能为空', 'Working directory cannot be empty'));
          }
          if (activeBot.hostKind === 'local') {
            if (profileChanged) await BotHost.call({ method: 'updateBotProfile', params: { botId: activeBot.botId, name: roleName, description: editSubtitle.trim() } });
            await saveCwd();
            await syncLocalBots();
          } else if (activeBot.remoteIdentity && remoteClientRef.current) {
            if (profileChanged) await remoteClientRef.current.api.call(activeBot.remoteIdentity, 'updateBotProfile', { botId: activeBot.botId, name: roleName, description: editSubtitle.trim() });
            await saveCwd();
            await syncRemoteBots();
          } else throw new Error(t('无法连接目标节点', 'Target host unavailable'));
          if (scope === 'all') await saveAvatar(activeBot, editAvatarPreset);
          if (scope !== 'cwd') updateBotMeta(activeBot.key, { customName: roleName, subtitle: editSubtitle.trim() });
        } catch (error) {
          if (scope === 'all') throw error;
          const code = (error as { code?: string })?.code;
          const cwdConflict = scope === 'cwd' && (code === 'REVISION_CONFLICT' || code === 'REQUEST_CONFLICT');
          if (profileEditKeyRef.current === draftOwner && !cwdConflict) {
            setEditSaveErrors(errors => ({ ...errors, [scope]: errorText(error) }));
          }
        }
      }
    }).finally(() => {
      editSaveInFlight.current = false;
    });
  };

  const handleSetPrimaryBot = (bot: UnifiedBotItem) =>
    action.run(async () => {
      setChatTopMenuOpen(false);
      if (bot.archivedAt) {
        throw new Error(t('已归档的 Bot 不能直接设为主 Bot，请先恢复', 'Archived bot cannot be set as primary. Unarchive it first.'));
      }
      if (bot.hostKind === 'local') {
        const snap = await ensureLocalHostRunning();
        if (!snap || snap.phase !== 'running') throw new Error(t('本机服务未运行', 'Local host not running'));
        await BotHost.call({ method: 'setPrimaryBot', params: { botId: bot.botId } });
        await syncLocalBots(snap);
      } else if (bot.remoteIdentity && remoteClientRef.current) {
        if (!remoteConnected || bot.online === false) {
          throw new Error(t('目标设备离线，已拒绝修改', 'Target device is offline; operation rejected'));
        }
        await remoteClientRef.current.api.call(bot.remoteIdentity, 'setPrimaryBot', { botId: bot.botId });
        await syncRemoteBots();
      } else {
        throw new Error(t('无法连接目标节点', 'Target host unavailable'));
      }
      if (bot.hostKind === 'local') {
        chatPins.removePin(botPinKey(bot));
      }
    });

  const requestArchiveBot = (bot: UnifiedBotItem) => {
    setHubContextMenu(null);
    setChatTopMenuOpen(false);
    if (bot.isPrimary) {
      action.setError(t('主 Bot 受保护，请先将其他 Bot 设为主 Bot 后再归档', 'Primary bot is protected. Switch primary bot before archiving.'));
      return;
    }
    action.setError('');
    setBotConfirmModal({ kind: 'archive', bot });
  };

  const handleArchiveBot = (bot: UnifiedBotItem) =>
    action.run(async () => {
      setChatTopMenuOpen(false);
      if (bot.isPrimary) {
        throw new Error(t('主 Bot 受保护，请先将其他 Bot 设为主 Bot 后再归档', 'Primary bot is protected. Switch primary bot before archiving.'));
      }
      if (bot.hostKind === 'local') {
        const snap = await ensureLocalHostRunning();
        if (!snap || snap.phase !== 'running') throw new Error(t('本机服务未运行', 'Local host not running'));
        await BotHost.call({ method: 'archiveBot', params: { botId: bot.botId } });
        await syncLocalBots(snap);
      } else if (bot.remoteIdentity && remoteClientRef.current) {
        if (!remoteConnected || bot.online === false) {
          throw new Error(t('目标设备离线，已拒绝修改', 'Target device is offline; operation rejected'));
        }
        await remoteClientRef.current.api.call(bot.remoteIdentity, 'archiveBot', { botId: bot.botId });
        await syncRemoteBots();
      } else {
        throw new Error(t('无法连接目标节点', 'Target host unavailable'));
      }
      chatPins.removePin(botPinKey(bot));
      setBotConfirmModal(null);
      if (screen !== 'hub') {
        nav.resetTo({ screen: 'hub' });
      }
    });

  const handleUnarchiveBot = (bot: UnifiedBotItem) =>
    action.run(async () => {
      setHubContextMenu(null);
      setChatTopMenuOpen(false);
      if (bot.hostKind === 'local') {
        const snap = await ensureLocalHostRunning();
        if (!snap || snap.phase !== 'running') throw new Error(t('本机服务未运行', 'Local host not running'));
        await BotHost.call({ method: 'unarchiveBot', params: { botId: bot.botId } });
        await syncLocalBots(snap);
      } else if (bot.remoteIdentity && remoteClientRef.current) {
        if (!remoteConnected || bot.online === false) {
          throw new Error(t('目标设备离线，已拒绝修改', 'Target device is offline; operation rejected'));
        }
        await remoteClientRef.current.api.call(bot.remoteIdentity, 'unarchiveBot', { botId: bot.botId });
        await syncRemoteBots();
      } else {
        throw new Error(t('无法连接目标节点', 'Target host unavailable'));
      }
    });

  const requestDeleteBot = (bot: UnifiedBotItem) => {
    setHubContextMenu(null);
    setChatTopMenuOpen(false);
    if (bot.isPrimary) {
      action.setError(t('主 Bot 受保护，不能直接删除。请先将其他 Bot 设为主 Bot。', 'Primary bot is protected. Switch primary bot before deleting.'));
      return;
    }
    action.setError('');
    setBotConfirmModal({ kind: 'delete', bot });
  };

  const handleDeleteBot = (bot: UnifiedBotItem) =>
    action.run(async () => {
      setChatTopMenuOpen(false);
      if (bot.isPrimary) {
        throw new Error(t('主 Bot 受保护，不能直接删除。请先将其他 Bot 设为主 Bot。', 'Primary bot is protected. Switch primary bot before deleting.'));
      }
      if (deletingBots.current.has(bot.key)) return;
      deletingBots.current.add(bot.key);
      if (activeBotKey === bot.key) {
        chatLoadGeneration.current += 1;
        chatHistoryEpoch.current += 1;
        profileLoadGeneration.current += 1;
        scheduleLoadGeneration.current += 1;
        scheduleEditSessionRef.current += 1;
        setScheduleDetail(null);
        cancelActiveObservation();
      }
      let deleted = false;
      try {
        if (bot.hostKind === 'local') {
          const snap = await ensureLocalHostRunning();
          if (!snap || snap.phase !== 'running') throw new Error(t('本机服务未运行', 'Local host not running'));
          await deleteBotAndVerify(
            () => BotHost.call({ method: 'deleteBot', params: { botId: bot.botId } }),
            () => BotHost.call({ method: 'getBot', params: { botId: bot.botId } }),
          );
          deleted = true;
          localBotsScopeRef.current = { ...localBotsScopeRef.current };
          await syncLocalBots(snap).catch(() => {});
          if (localBotsScopeRef.current.center === activeCenter) {
            setLocalBots(previous => previous.filter(item => item.botId !== bot.botId));
          }
        } else if (bot.remoteIdentity && remoteClientRef.current) {
          if (!remoteConnected || bot.online === false) {
            throw new Error(t('目标设备离线，已拒绝修改', 'Target device is offline; operation rejected'));
          }
          const api = remoteClientRef.current.api;
          const identity = bot.remoteIdentity;
          await deleteBotAndVerify(
            () => api.call(identity, 'deleteBot', { botId: bot.botId }),
            () => api.call(identity, 'getBot', { botId: bot.botId }),
          );
          deleted = true;
          directoryGeneration.current += 1;
          await syncRemoteBots().catch(() => {});
          if (api.identity?.profileId === identity.profileId) {
            setRemoteBots(previous => {
              const next = previous.filter(item => item.deviceId !== bot.deviceId || item.botId !== bot.botId);
              writeCachedRemoteBots(next);
              return next;
            });
          }
        } else {
          throw new Error(t('无法连接目标节点', 'Target host unavailable'));
        }
        const deletedScopeKey = scopeForBot(bot);
        if (deletedScopeKey) {
          chatHistoryCacheRef.current.delete(deletedScopeKey);
          const key = chatMemoryKey(bot, deletedScopeKey);
          chatScrollAnchorsRef.current.delete(key);
          localDrafts.current.delete(key);
        }
        chatPins.removePin(botPinKey(bot));
        setBotConfirmModal(null);
        if (activeBotKey === bot.key) {
          cancelActiveObservation();
          setScopedChatLive(undefined);
          setActiveBotKey(null);
        }
        const returnToArchived = nav.stackRef.current.some(entry => entry.screen === 'archived-bots');
        if (returnToArchived) {
          nav.push({ screen: 'archived-bots' });
        } else {
          nav.resetTo({ screen: 'hub' });
        }
      } finally {
        if (!deleted) {
          deletingBots.current.delete(bot.key);
          setChatResumeEpoch(value => value + 1);
        }
      }
    });

  // 群行直接解散删除：走 authority resolved members API，先读最新 scope 冻结 requestId / expectedRevision，
  // 二次确认后 mutateIntent('deleteScope')；未确认保留原请求可按原 ID 确认，绝不自动以新 ID 重发。
  const loadLatestRoomForDelete = useCallback(
    async (room: ScopeConversation) => {
      const scopeId = room.scope.scope.scopeId;
      const fetchSeq = ++roomDeleteFetchSeqRef.current;
      setRoomDeleteModal({
        room,
        loadingLatest: true,
        submitting: false,
        attempt: null,
        error: '',
        conflictNeedReload: false,
      });
      const authorityDeviceId = room.scope.authorityDeviceId;
      if (!authorityDeviceId) {
        setRoomDeleteModal({
          room,
          loadingLatest: false,
          submitting: false,
          attempt: null,
          error: t('该群聊缺少权威节点信息，无法解散并删除群聊。', 'Missing authority node for this group; cannot disband.'),
          conflictNeedReload: false,
        });
        return;
      }
      const wApi = resolveRoomApi(room.scope, 'members');
      const wIdentity = wApi?.identity;
      if (!wApi || !wIdentity || !wApi.transportConnected) {
        setRoomDeleteModal({
          room,
          loadingLatest: false,
          submitting: false,
          attempt: null,
          error: t('群聊权威节点当前未连接或离线，请恢复连接后再读取最新状态。', 'Authority node is offline or disconnected; reconnect and retry.'),
          conflictNeedReload: true,
        });
        return;
      }
      const sess = `${wIdentity.profileId}|${wIdentity.kind}|${wIdentity.generation}|${wIdentity.targetDeviceId}`;
      try {
        const latest = await wApi.call(wIdentity, 'getScopeState', { scopeId });
        if (roomDeleteFetchSeqRef.current !== fetchSeq) return;
        if ((latest.scope as { deletedAt?: string }).deletedAt) {
          unconfirmedRoomDeletesRef.current.delete(scopeId);
          chatPins.removePin(roomPinKey(scopeId));
          markRoomConversationDeletedRef.current(scopeId);
          if (scopeConversationTarget?.scope.scope.scopeId === scopeId) {
            setRoomSettingsOpen(false);
            setScopeConversationTarget(null);
            if (!popCurrentScreen()) nav.resetTo({ screen: 'hub' });
          }
          setRoomDeleteModal(null);
          refreshRoomConversationsRef.current();
          return;
        }
        const latestTitle =
          (latest.scope as { title?: string }).title?.trim() ||
          conversationTitle(latest.scope, knownBots) ||
          room.title;
        const attempt: RoomDeleteAttempt = {
          scopeId,
          title: latestTitle,
          authorityDeviceId: latest.authorityDeviceId ?? authorityDeviceId,
          requestId: uuid(),
          expectedRevision: latest.scope.revision,
          sessionKey: sess,
          unconfirmed: false,
        };
        setRoomDeleteModal({
          room: { ...room, scope: latest, title: latestTitle },
          loadingLatest: false,
          submitting: false,
          attempt,
          error: '',
          conflictNeedReload: false,
        });
      } catch (err) {
        if (roomDeleteFetchSeqRef.current !== fetchSeq) return;
        const errCode = (err as { code?: string })?.code;
        if (errCode === 'SCOPE_DELETED') {
          unconfirmedRoomDeletesRef.current.delete(scopeId);
          chatPins.removePin(roomPinKey(scopeId));
          markRoomConversationDeletedRef.current(scopeId);
          if (scopeConversationTarget?.scope.scope.scopeId === scopeId) {
            setRoomSettingsOpen(false);
            setScopeConversationTarget(null);
            if (!popCurrentScreen()) nav.resetTo({ screen: 'hub' });
          }
          setRoomDeleteModal(null);
          refreshRoomConversationsRef.current();
          return;
        }
        setRoomDeleteModal({
          room,
          loadingLatest: false,
          submitting: false,
          attempt: null,
          error: t('读取最新群状态失败：', 'Failed to read latest group state: ') + errorText(err),
          conflictNeedReload: true,
        });
      }
    },
    [resolveRoomApi, chatPins, roomPinKey, knownBots, scopeConversationTarget, popCurrentScreen, nav.resetTo, t],
  );

  const openRoomDeleteConfirm = useCallback(
    (room: ScopeConversation) => {
      setHubContextMenu(null);
      const scopeId = room.scope.scope.scopeId;
      const existing = unconfirmedRoomDeletesRef.current.get(scopeId);
      if (existing) {
        setRoomDeleteModal({
          room,
          loadingLatest: false,
          submitting: false,
          attempt: existing,
          error: t('上次解散请求结果未确认，已保留原请求 ID，不会自动以新 ID 重发；请按原 ID 确认。',
            'Previous disband request is unconfirmed. Original request ID is retained; confirm by original ID.'),
          conflictNeedReload: false,
        });
        return;
      }
      void loadLatestRoomForDelete(room);
    },
    [loadLatestRoomForDelete, t],
  );

  const executeRoomDelete = useCallback(async () => {
    const currentModal = roomDeleteModal;
    const attempt = currentModal?.attempt;
    if (!currentModal || !attempt || currentModal.submitting || currentModal.loadingLatest) return;
    const wApi = resolveRoomApi(currentModal.room.scope, 'members');
    const wIdentity = wApi?.identity;
    if (!wApi || !wIdentity || !wApi.transportConnected) {
      setRoomDeleteModal(prev =>
        prev
          ? {
              ...prev,
              error: t('群聊权威节点当前未连接或离线，请恢复连接后再确认。', 'Authority node is offline or disconnected; reconnect before confirming.'),
            }
          : null,
      );
      return;
    }
    setRoomDeleteModal(prev => (prev ? { ...prev, submitting: true, error: '' } : null));
    try {
      if (attempt.unconfirmed) {
        try {
          const check = await wApi.call(wIdentity, 'getScopeState', { scopeId: attempt.scopeId });
          if ((check.scope as { deletedAt?: string }).deletedAt) {
            unconfirmedRoomDeletesRef.current.delete(attempt.scopeId);
            chatPins.removePin(roomPinKey(attempt.scopeId));
            markRoomConversationDeletedRef.current(attempt.scopeId);
            if (scopeConversationTarget?.scope.scope.scopeId === attempt.scopeId) {
              setRoomSettingsOpen(false);
              setScopeConversationTarget(null);
              if (!popCurrentScreen()) nav.resetTo({ screen: 'hub' });
            }
            setRoomDeleteModal(null);
            refreshRoomConversationsRef.current();
            return;
          }
        } catch (checkErr) {
          const checkCode = (checkErr as { code?: string })?.code;
          if (checkCode === 'NOT_FOUND' || checkCode === 'SCOPE_DELETED') {
            unconfirmedRoomDeletesRef.current.delete(attempt.scopeId);
            chatPins.removePin(roomPinKey(attempt.scopeId));
            markRoomConversationDeletedRef.current(attempt.scopeId);
            if (scopeConversationTarget?.scope.scope.scopeId === attempt.scopeId) {
              setRoomSettingsOpen(false);
              setScopeConversationTarget(null);
              if (!popCurrentScreen()) nav.resetTo({ screen: 'hub' });
            }
            setRoomDeleteModal(null);
            refreshRoomConversationsRef.current();
            return;
          }
        }
      }
      await (wApi as unknown as {
        mutateIntent: (id: DesktopIdentity, method: string, params: Record<string, unknown>) => Promise<unknown>;
      }).mutateIntent(wIdentity, 'deleteScope', {
        scopeId: attempt.scopeId,
        input: {
          requestId: attempt.requestId,
          expectedRevision: attempt.expectedRevision,
        },
      });
      unconfirmedRoomDeletesRef.current.delete(attempt.scopeId);
      chatPins.removePin(roomPinKey(attempt.scopeId));
      markRoomConversationDeletedRef.current(attempt.scopeId);
      if (scopeConversationTarget?.scope.scope.scopeId === attempt.scopeId) {
        setRoomSettingsOpen(false);
        setScopeConversationTarget(null);
        if (!popCurrentScreen()) nav.resetTo({ screen: 'hub' });
      }
      setRoomDeleteModal(null);
      refreshRoomConversationsRef.current();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const outcome = (err as { outcome?: string })?.outcome;
      if (code === 'REVISION_CONFLICT' || code === 'REQUEST_CONFLICT') {
        unconfirmedRoomDeletesRef.current.delete(attempt.scopeId);
        setRoomDeleteModal(prev =>
          prev
            ? {
                ...prev,
                submitting: false,
                attempt: null,
                conflictNeedReload: true,
                error: t('群聊状态已被更新，请重新读取最新群信息后再确认解散。', 'Group state changed elsewhere; reload latest group state before confirming.'),
              }
            : null,
        );
        return;
      }
      if (outcome === 'not-sent') {
        setRoomDeleteModal(prev =>
          prev ? { ...prev, submitting: false, error: errorText(err) } : null,
        );
        return;
      }
      const frozenUnconfirmed: RoomDeleteAttempt = { ...attempt, unconfirmed: true };
      unconfirmedRoomDeletesRef.current.set(attempt.scopeId, frozenUnconfirmed);
      setRoomDeleteModal(prev =>
        prev
          ? {
              ...prev,
              submitting: false,
              attempt: frozenUnconfirmed,
              error: t(`解散结果未确认（${errorText(err)}）。已冻结原请求 ID，可按原 ID 确认，不会使用新 ID 自动重发。`,
                `Disband unconfirmed (${errorText(err)}). Original request ID frozen; confirm by original ID without auto-resending.`),
            }
          : null,
      );
    }
  }, [roomDeleteModal, resolveRoomApi, chatPins, roomPinKey, scopeConversationTarget, popCurrentScreen, nav.resetTo, t]);

  const refreshDirectoryAfterConfig = useCallback(() => {
    void syncLocalBots();
    void syncRemoteBots();
  }, [syncLocalBots, syncRemoteBots]);

  const closeModelTarget = useCallback(() => {
    setModelTarget(null);
    refreshDirectoryAfterConfig();
    refreshContextStatusRef.current();
  }, [refreshDirectoryAfterConfig]);

  const openModelPickerSheet = (tab: 'model' | 'capabilities' = 'model') => {
    if (!activeBot || !remoteIdentity || !remoteConnected || !remoteClientRef.current) return;
    const deviceId = activeBot.hostKind === 'local' ? localHost?.deviceId : activeBot.hostId;
    if (!deviceId) return;
    const api = remoteClientRef.current.api;
    setModelTarget({ botKey: activeBot.key, botId: activeBot.botId, center: activeCenter, account: scopeAccountKey, identity: api.identityForTarget(deviceId), api, tab });
  };

  useLayoutEffect(() => {
    setModelTarget(null);
  }, [activeBotKey, scopeAccountKey, screen]);
  // Keep the destination through a transport reset, but never expose the old broker to a write.
  const modelIdentity = useMemo(() => {
    if (!modelTarget || modelTarget.account !== scopeAccountKey || !remoteConnected || !remoteIdentity || activeCenter !== modelTarget.center ||
        (remoteIdentity.kind === 'local' && modelTarget.identity.targetDeviceId !== remoteIdentity.targetDeviceId) ||
        modelTarget.identity.profileId !== remoteIdentity.profileId || modelTarget.identity.kind !== remoteIdentity.kind ||
        !sameBrokerSession(modelTarget.api.identity, remoteIdentity)) return null;
    return modelTarget.api.identityForTarget(modelTarget.identity.targetDeviceId);
  }, [modelTarget, scopeAccountKey, activeCenter, remoteConnected, remoteIdentity]);
  useLayoutEffect(() => {
    setVaultTargetKey(null);
  }, [activeBotKey, activeCenter, scopeAccountKey, remoteIdentity?.generation, remoteConnected, screen, localHost?.deviceId]);

  // Save Bot Soul (CAS)
  const handleSaveSoul = () =>
    action.run(async () => {
      if (editMode === 'create' && screen === 'bot-soul') {
        setEditInitialSoul(soulDraft);
        setSoulDirty(false);
        if (!popCurrentScreen()) nav.resetTo({ screen: 'hub' });
        return;
      }
      if (!activeBot) return;
      if (soulBytes(soulDraft) > SOUL_MAX_BYTES) {
        throw new Error(t('人设文档超出 64 KiB 上限', 'Persona exceeds 64 KiB limit'));
      }
      if (activeBot.hostKind === 'local') {
        const snap = await ensureLocalHostRunning();
        if (!snap || snap.phase !== 'running') return;
        const targetBotId = activeBot.botId;
        const currentSoul =
          botSoul && botSoul.botId === targetBotId
            ? botSoul
            : parseBotSoul((await BotHost.call({ method: 'getBotSoul', params: { botId: targetBotId } })).result);
        if (!currentSoul) return;
        const savedEnv = await BotHost.call({
          method: 'setBotSoul',
          params: {
            botId: targetBotId,
            input: { expectedRevision: currentSoul.revision, text: soulDraft },
          },
        });
        const saved = parseBotSoul(savedEnv.result);
        if (saved) {
          setBotSoul(saved);
          setSoulDraft(saved.text);
          setSoulDirty(false);
        }
      } else if (activeBot.hostKind === 'remote' && activeBot.remoteIdentity && remoteClientRef.current && botSoul) {
        const res = await remoteClientRef.current.api.call(activeBot.remoteIdentity, 'setBotSoul', {
          botId: activeBot.botId,
          input: { expectedRevision: botSoul.revision, text: soulDraft },
        });
        const saved = parseBotSoul(res);
        if (saved) {
          setBotSoul(saved);
          setSoulDraft(saved.text);
          setSoulDirty(false);
        }
      }
      if (!popCurrentScreen()) nav.resetTo({ screen: 'hub' });
    });


  const openScheduleCreate = () => {
    if (action.busy) return;
    scheduleEditSessionRef.current += 1;
    setScheduleDetail(null);
    action.setError('');
    setScheduleCustomWeekdays(false);
    const initialDraft: BotScheduleDraft = {
      title: '',
      prompt: '',
      repeat: 'daily',
      time: '08:00',
      weekdays: [1, 2, 3, 4, 5],
      monthDay: 1,
      alarmMode: 'alarmClock',
      vibrate: true,
      deleteAfterRun: false,
    };
    setScheduleDraft(initialDraft);
    setScheduleDraftBaseline(initialDraft);
    setScheduleEditing('new');
  };

  const callSchedule = async (bot: UnifiedBotItem, input: Record<string, unknown>, current: () => boolean) => {
    if (bot.hostKind === 'local') {
      const snap = await ensureLocalHostRunning();
      if (!current()) return;
      if (snap?.phase !== 'running' || (bot.deviceId && snap.deviceId !== bot.deviceId)) {
        throw new Error(t('本机运行环境尚未就绪，请重试。', 'Local host runtime is not ready; retry.'));
      }
      const conversationId = bot.primaryConversationId || (await syncLocalBots(snap)).find(b => b.botId === bot.botId)?.primaryConversationId;
      if (!current()) return;
      if (!conversationId) throw new Error(t('未找到主会话标识', 'Primary conversation ID is unavailable'));
      return (await BotHost.call({ method: 'uiScheduleTask', params: { botId: bot.botId, conversationId, input } })).result;
    }
    const api = remoteClientRef.current?.api;
    if (!bot.remoteIdentity || !api?.transportConnected || !remoteConnected || bot.online === false ||
        !sameBrokerSession(api.identity, bot.remoteIdentity)) {
      throw new Error(t('目标设备离线，请在重连后重试', 'Target device is offline; reconnect and retry'));
    }
    return api.call(bot.remoteIdentity, 'scheduleTask', { botId: bot.botId, input });
  };

  const runScheduleAction = (work: (bot: UnifiedBotItem, current: () => boolean) => Promise<void>) => {
    if (!activeBot || nav.stackRef.current.at(-1)?.screen !== 'bot-schedules') return;
    const owner = scheduleContext(activeBot);
    const session = ++scheduleEditSessionRef.current;
    const current = () => session === scheduleEditSessionRef.current && owner();
    setScheduleDetail(null);
    return action.run(async () => {
      if (!current()) return;
      try { await work(activeBot, current); }
      catch (err) { if (current()) throw err; }
    });
  };

  const openScheduleEdit = async (task: BotScheduleTask) => {
    if (!activeBot || action.busy || nav.stackRef.current.at(-1)?.screen !== 'bot-schedules') return;
    const bot = activeBot;
    const owner = scheduleContext(bot);
    const session = ++scheduleEditSessionRef.current;
    const current = () => session === scheduleEditSessionRef.current && owner();
    action.setError('');
    setScheduleDetail({ session, current, loadingTaskId: task.id });
    try {
      const result = await loadScheduleEditDetail(
        task.id,
        () => callSchedule(bot, { action: 'get', id: task.id }, current),
        current,
      );
      if (result.status === 'stale') return;
      if (result.status === 'invalid') {
        setScheduleDetail({
          session,
          current,
          error: t('无法读取定时任务详情', 'Failed to load schedule details'),
        });
        return;
      }
      setScheduleCustomWeekdays(result.edit.customWeekdays);
      setScheduleDraft(result.edit.draft);
      setScheduleDraftBaseline(result.edit.baseline);
      setScheduleEditing('edit');
    } catch (err) {
      if (current()) {
        setScheduleDetail({
          session,
          current,
          error: errorText(err) || t('无法读取定时任务详情', 'Failed to load schedule details'),
        });
      }
    } finally {
      setScheduleDetail(prev => (prev?.session === session && prev.loadingTaskId ? null : prev));
    }
  };

  const writeSchedule = (input: Record<string, unknown>, done?: () => void) =>
    runScheduleAction(async (bot, current) => {
      await callSchedule(bot, input, current);
      if (!current()) return;
      done?.();
      await loadBotSchedules(bot);
    });

  const handleToggleSchedule = (task: BotScheduleTask, enabled: boolean) =>
    writeSchedule({ action: 'setEnabled', id: task.id, revision: task.revision, enabled });

  const closeScheduleEditor = () => {
    scheduleEditSessionRef.current += 1;
    setScheduleDetail(null);
    setScheduleEditing(null);
    setScheduleDraftBaseline(null);
    setScheduleDeleteTarget(null);
  };

  const handleDeleteSchedule = (task: ScheduleDeleteTarget) =>
    writeSchedule({ action: 'delete', id: task.id, revision: task.revision }, () => {
      setScheduleDeleteTarget(null);
      closeScheduleEditor();
    });

  const handleSaveSchedule = () => {
    if (!scheduleEditing) return;
    const saved = buildScheduleSaveAction(scheduleEditing, scheduleDraft, scheduleDraftBaseline);
    if (!saved.ok) { action.setError(scheduleValidationMessage(saved.issue, t)); return; }
    if (saved.input) return writeSchedule(saved.input, closeScheduleEditor);
    closeScheduleEditor();
  };

  const handleRequestExactAlarm = () => runScheduleAction(async (bot, current) => {
    if (bot.hostKind !== 'local') return;
    await BotHost.call({ method: 'uiScheduleTask', params: { botId: bot.botId,
      conversationId: bot.primaryConversationId ?? '', input: { action: 'requestExactAlarm' } } });
    if (current()) await loadBotSchedules(bot);
  });

  const scheduleTasks = botScheduleState.botKey === activeBot?.key ? botScheduleState.tasks : [];
  const scheduleError = botScheduleState.botKey === activeBot?.key ? botScheduleState.schedulingError : '';
  const activeScheduleDetail = scheduleDetail?.current() ? scheduleDetail : null;
  const scheduleOpeningId = activeScheduleDetail?.loadingTaskId ?? null;
  const scheduleDetailError = activeScheduleDetail?.error ?? '';
  const scheduleOffline = activeBot?.hostKind === 'remote' && (!remoteConnected || activeBot.online === false);
  const scheduleDraftDirty = useMemo(() => {
    return !!scheduleEditing && !!scheduleDraftBaseline && hasScheduleDraftChanges(scheduleDraft, scheduleDraftBaseline);
  }, [scheduleEditing, scheduleDraft, scheduleDraftBaseline]);

  const currentClearedAfter = !activeBot
    ? 0
    : activeChatScope && clearedMap[activeChatScope] !== undefined
      ? clearedMap[activeChatScope]
      : (clearedMap[activeBot.key] ?? 0);
  const chatLive = chatLiveForBot(activeBot, activeChatScope);
  const effectiveChatLive = isStaleLiveState(chatLive, currentClearedAfter) ? undefined : chatLive;
  const submission = chatSubmissionRef.current;
  // 用户主动停止的 unanswered 回执（reason aborted/cancelled）是已停止结算，不是配置/模型故障：
  // 既不弹“未获得回答/检查配置”卡，也不让 WorkingSlot 按 error 结算；真实 model_error 等仍显示。
  const receiptUserCancelled =
    activeChatReceipt?.status === 'unanswered' &&
    typeof activeChatReceipt.reason === 'string' &&
    /abort|cancel/i.test(activeChatReceipt.reason);
  const submissionInCurrentEpoch = Boolean(submission && submission.botKey === activeBot?.key && submission.afterEntryId >= currentClearedAfter);
  const submissionFailure = submission && submissionInCurrentEpoch && activeChatReceipt?.status === 'unanswered' && !receiptUserCancelled &&
    activeChatReceipt.requestId === submission.requestId &&
    !parseHistoryEntries(chatHistory, currentClearedAfter).some(turn => turn.error && turn.entryId > submission.afterEntryId)
      ? activeChatReceipt.reason === 'model_error'
        ? t('模型生成失败，请重试或检查模型配置。', 'Model generation failed. Retry or check the model configuration.')
        : t('本次请求未获得回答，请重试。', 'No answer was generated for this request. Please retry.')
      : undefined;

  const recoveringChat = activeChatPending?.phase === 'recovering';
  const liveGenerationAttr = effectiveChatLive?.generation?.attribution;
  const liveGeneratingText = recoveringChat ? '' : effectiveChatLive?.generation?.text ?? '';
  // generation.blocks 与 displayGeneratingText 同一过滤口径：协作生成/恢复中不传入，
  // 避免协作文本经块投影漏进普通聊天（见 allChatTurns 的 liveGeneratingBlocks）。

  // 当前会话的按轮受理状态：live 已就绪时以 effectiveChatLive.turnAdmission 为权威（null 即已离开准入阶段，不回退过期回执）；
  // 仅在 live 尚未到达前才回退提交回执/持久化 pending 上的 admission。
  const liveTurnAdmission = effectiveChatLive?.turnAdmission ?? null;
  const pendingAdmission = activeChatPending && activeChatPending.afterEntryId >= currentClearedAfter
    ? (activeChatPending.admission ?? (activeChatReceipt as TurnAdmissionCarrier | undefined)?.admission ?? null)
    : null;
  const chatTurnAdmission = effectiveChatLive !== undefined
    ? liveTurnAdmission
    : pendingAdmission;
  const failedAdmissionId = chatTurnAdmission?.phase === 'failed' ? chatTurnAdmission.requestId : null;
  chatAdmissionRef.current = !activeBot?.archivedAt && screen === 'chat' && !stopping.has(activeBot?.key ?? '') ? chatTurnAdmission : null;
  const admissionStatusText = chatTurnAdmission?.phase === 'failed'
    ? chatTurnAdmission.error?.code === 'MODEL_NO_VISION'
      ? t('当前模型不支持图片输入：请切换支持视觉的模型后重试，或恢复到输入框修改/移除图片后再发。',
          'Current model does not support image input. Switch to a vision-capable model and retry, or restore to the composer to edit or remove images.')
      : chatTurnAdmission.error?.code === 'AGY_HISTORY_CHANGED'
        ? t('跨服务商切换模型后不能继续原对话：请先输入 /clear 开启新会话，或切回原服务商模型后重试。',
            'Cannot continue this conversation after switching providers. Use /clear to start a new session, or switch back to the previous provider and retry.')
        : t('同步失败：' + (chatTurnAdmission.error?.message || chatTurnAdmission.error?.code || '') + '，消息已保留。',
            'Sync failed: ' + (chatTurnAdmission.error?.message || chatTurnAdmission.error?.code || '') + '; message retained.')
    : '';

  // 统一活动状态：新 Host 帧带 activity 则以它为准；旧 Host 缺省走 resolveBotActivity 的旧字段 fallback。
  // 未受理的发送中阶段不再伪装 queued；live 尚在连接时已受理但未失败的回执按 preparing 过渡。
  const rawBotActivity = resolveBotActivity(
    recoveringChat || (chatHostKind === 'remote' && !(chatRemoteConnected && activeBot?.online !== false))
      ? null
      : effectiveChatLive,
  );
  const isStoppingBot = Boolean(activeBot && stopping.has(activeBot.key));

  const sendingOptimistic = !recoveringChat && activeChatPending?.phase === 'sending';
  const sendingReceipt = Boolean(activeChatPending && activeChatPending.phase !== 'accepted');
  const acceptedPendingPreparing =
    !recoveringChat &&
    !isStoppingBot &&
    !isBotActivityBusy(rawBotActivity) &&
    effectiveChatLive === undefined &&
    activeChatPending?.phase === 'accepted' &&
    chatTurnAdmission !== null &&
    chatTurnAdmission.phase !== 'failed' &&
    (activeChatReceipt?.status === undefined || activeChatReceipt.status === 'queued');
  // 本地停止在途时无条件显示 stopping（覆盖 Host 尚未更新的 running）；未受理发送中保持 Host 真实态，不误标 queued。
  const botActivity: BotActivity = isStoppingBot
    ? { ...rawBotActivity, phase: 'stopping' }
    : acceptedPendingPreparing
      ? {
          ...rawBotActivity,
          phase: 'preparing',
          source: chatTurnAdmission.source ?? 'primary',
          requestId: chatTurnAdmission.requestId,
        }
      : rawBotActivity;
  const isBotBusy = isBotActivityBusy(botActivity) || Boolean(sendingOptimistic);
  // Host activity.error（phase 'failed' 附带的有界诊断）是最具体的失败原因：
  // 直接展示 message/code 原文，不加「Host」字样或身份前缀；无此字段回落原回执提示。
  const activityFailure =
    botActivity.phase === 'failed' && botActivity.error
      ? botActivity.error.code === 'CONTEXT_LIMIT'
        ? t('上下文超过模型上限，请压缩对话或调整模型的上下文窗口后重试。', 'Context limit reached. Compact the conversation or adjust the model context window, then retry.')
        : botActivity.error.code === 'MODEL_NO_VISION' || botActivity.error.code === 'AGY_HISTORY_CHANGED'
          ? `${botActivity.error.code}: ${botActivity.error.message || (botActivity.error.code === 'MODEL_NO_VISION' ? 'model does not accept image input' : 'use /clear before continuing')}`
          : botActivity.error.message || botActivity.error.code
      : undefined;
  const failureNotice = activityFailure || submissionFailure;
  const isChatTargetOnline = Boolean(
    activeBot && (activeBot.hostKind !== 'remote' || (remoteConnected && activeBot.online !== false)),
  );
  // Receipt recovery can mask the transcript activity; it does not cancel an observed Host task.
  const stopActivity = recoveringChat && !isStoppingBot ? resolveBotActivity(effectiveChatLive) : botActivity;
  const canStopBot = Boolean(
    activeBot && !activeBot.archivedAt && canStopBotActivity(stopActivity) && isChatTargetOnline &&
      (activeBot.hostKind !== 'local' || localHost?.phase === 'running'),
  );
  const stop = useBotStopConfirmation(active && screen === 'chat' && canStopBot ? chatActionOwner : null, stopActivity);
  const nativeHistoryLocked = hasAntigravityHistory(activeBot?.modelRef,
    [...chatHistory, ...array<Record<string, unknown>>(effectiveChatLive?.history)], currentClearedAfter);
  const editAvailability = historyEditAvailability({
    writableHistory: Boolean(screen === 'chat' && activeChatScope && activeBot && !activeBot.archivedAt && !nativeHistoryLocked),
    waiting: !isChatTargetOnline || (activeBot?.hostKind === 'local' && localHost?.phase !== 'running') || Boolean(slashBusy) || sendingReceipt,
    activity: botActivity, live: effectiveChatLive, admission: chatTurnAdmission,
  });
  const activeEditing = editAvailability !== 'unavailable' && editingTurn && editingTurn.botKey === activeBot?.key &&
    editingTurn.scopeKey === activeChatScope && editingTurn.entryId > currentClearedAfter ? editingTurn : null;
  const editingTurnRef = useRef(activeEditing);
  editingTurnRef.current = activeEditing;
  const editReadyRef = useRef(false);
  editReadyRef.current = editAvailability === 'ready';
  const canEditHistoryTurn = editAvailability === 'ready' && !editSubmitting;

  function startEditingTurn(turn: ChatTurn) {
    if (!activeBot || !canEditHistoryTurn || !isEditablePrimaryUserTurn(turn) || turn.entryId <= currentClearedAfter) return;
    setBubbleActionTurn(null);
    setComposerImageError('');
    setEditingTurn({
      botKey: activeBot.key, scopeKey: activeChatScope, entryId: turn.entryId, text: turn.text,
      ...(turn.bodyParts && hasCenterFileRefs(turn.bodyParts) ? { bodyParts: normalizeBodyParts(turn.bodyParts) } : {}),
      attachments: turn.attachments?.map(a => ({ ...a })) ?? [],
    });
    requestAnimationFrame(() => composerEditorRef.current?.focus());
  }
  const effectiveLocalDraft = activeEditing ? activeEditing.text : chatDraft;
  const effectiveLocalBodyParts = useMemo<BodyPart[]>(() => {
    if (activeEditing) {
      return activeEditing.bodyParts && activeEditing.bodyParts.length > 0
        ? activeEditing.bodyParts
        : plainTextToBodyParts(activeEditing.text);
    }
    return chatDraftBodyParts;
  }, [activeEditing, chatDraftBodyParts]);
  const effectiveLocalAttachments = activeEditing ? activeEditing.attachments : chatDraftAttachments;

  // 只有编辑不再属于当前可写历史时才放弃；等待中的草稿保留，自身不触发提交。
  useEffect(() => {
    if (screen !== 'chat') {
      if (bubbleActionTurn) setBubbleActionTurn(null);
      setVoicePartialText('');
      setVoiceLevel(0);
    } else if (voiceCapturing && activeBot && (activeBot.hostKind !== 'local' || voiceCapturing.botId !== activeBot.botId)) {
      setVoicePartialText('');
      setVoiceLevel(0);
    }
    if (editingTurn && !activeEditing) setEditingTurn(null);
  }, [bubbleActionTurn, voiceCapturing, editingTurn, activeEditing, screen, activeBot]);

  const localComposerAction = resolveComposerActionKind({
    phase: botActivity.phase,
    online: isChatTargetOnline,
    archived: Boolean(!activeBot || activeBot.archivedAt),
    isSending: Boolean(sendingOptimistic || sendingReceipt || editSubmitting),
    isStopping: isStoppingBot,
    pendingAdmissionWaiting: effectiveChatLive === undefined && chatTurnAdmission !== null && chatTurnAdmission.phase !== 'failed',
    hasDraft: Boolean(effectiveLocalDraft.trim()) || hasCenterFileRefs(effectiveLocalBodyParts) || effectiveLocalAttachments.length > 0,
    canStop: canStopBot,
  });
  const isStoppingChat = localComposerAction === 'stopping';
  const isPreLlmChat = localComposerAction === 'loading';
  const isLlmRunningChat = localComposerAction === 'queue' || localComposerAction === 'stop';
  const showComposerStop = shouldShowComposerStop({
    phase: stopActivity.phase,
    online: isChatTargetOnline,
    archived: Boolean(!activeBot || activeBot.archivedAt),
    isStopping: isStoppingChat,
    canStop: canStopBot,
  });

  const scopeForBotRef = useRef(scopeForBot);
  scopeForBotRef.current = scopeForBot;
  const remoteQueueEditorRef = useRef<CaptureRemoteQueueEditor | null>(null);
  const recallOwner = useMemo(() => new Set<string>(), [active, screen, activeBot?.key, activeBot?.primaryConversationId, activeBot?.archivedAt, connectionEpoch, activeChatScope, scopeSessionKey, localDraftSessionKey]);
  const recallOwnerRef = useRef<Set<string> | null>(recallOwner);
  useLayoutEffect(() => {
    recallOwnerRef.current = recallOwner;
    return () => { recallOwnerRef.current = null; };
  }, [recallOwner]);

  const manualRecallEpoch = useRef(0);
  useLayoutEffect(() => { manualRecallEpoch.current++; }, [activeEditing?.entryId]);
  function captureBotQueue(bot: UnifiedBotItem, mode: QueueRecallMode = 'manual') {
    const botId = bot.botId;
    const scopeKey = scopeForBotRef.current(bot);
    const session = chatComposerSessionRef.current;
    const draftCurrent = () => active && recallOwnerRef.current === recallOwner && !bot.archivedAt && activeBot?.key === bot.key &&
      chatComposerOwnerRef.current?.botKey === bot.key && isSameChatComposerSession(scopeKey, session);
    const edit = manualRecallEpoch.current;
    const current = () => isQueueRecallEditorCurrent(mode, draftCurrent, () => Boolean(editingTurnRef.current) || manualRecallEpoch.current !== edit);
    const onConfirmed = (id: string) => removePending(scopeKey, bot, id);
    if (bot.hostKind === 'local') {
      const editor: QueueRecallEditor = {
        current: () => current() && composerEditorRef.current !== null, handled: recallOwner, attachments: () => chatDraftAttachmentsRef.current,
        merge(texts, images, parts) {
          const next = mergeRecalledParts(chatDraftRef.current, chatDraftBodyPartsRef.current, texts, parts);
          const nextImages = dedupeAttachmentMetas(chatDraftAttachmentsRef.current, images, IMAGE_MAX_COUNT);
          chatDraftRef.current = next.text;
          chatDraftBodyPartsRef.current = next.bodyParts;
          chatDraftAttachmentsRef.current = nextImages;
          setChatDraft(next.text);
          setChatDraftBodyParts(next.bodyParts);
          setChatDraftAttachments(nextImages);
        },
      };
      return {
        target: { botId, editor, fetchAttachment: localAttachmentFetcher, onConfirmed, t },
        abort: async () => (await BotHost.call({ method: 'abort', params: { botId } })).result as AbortBotResult,
        withdraw: async (requestId: string) => (await BotHost.call({ method: 'withdrawQueued', params: { botId, requestId } })).result as WithdrawQueuedResult,
      };
    }
    const api = remoteClientRef.current?.api;
    const identity = bot.remoteIdentity;
    if (!api || !identity || !remoteConnected || bot.online === false) throw new Error(t('目标设备离线。', 'Target offline.'));
    const outbox = { api, identity, botId };
    const editor = remoteQueueEditorRef.current?.(outbox, () => current() && remoteClientRef.current?.api === api, mode) ?? null;
    return {
      target: { botId, outbox, editor, fetchAttachment: remoteAttachmentFetcher(api, identity, botId), onConfirmed, t },
      abort: () => api.call(identity, 'abort', { botId }),
      withdraw: (requestId: string) => api.call(identity, 'withdrawQueued', { botId, requestId }),
    };
  }

  function requestStopBot(bot: UnifiedBotItem): Promise<unknown> {
    const inflight = stopInFlightRef.current.get(bot.key);
    if (inflight) return inflight;
    const task = (async () => {
      const { target, abort } = captureBotQueue(bot, 'stop');
      await stopWithQueueRecall(target, abort);
    })();
    stopInFlightRef.current.set(bot.key, task);
    setStopping(prev => (prev.has(bot.key) ? prev : new Set(prev).add(bot.key)));
    const cleanup = () => {
      if (stopInFlightRef.current.get(bot.key) === task) stopInFlightRef.current.delete(bot.key);
      setStopping(prev => {
        if (!prev.has(bot.key)) return prev;
        const next = new Set(prev);
        next.delete(bot.key);
        return next;
      });
    };
    task.then(cleanup, cleanup);
    return task;
  }

  async function recallBotQueued(items: readonly QueueRecallItem[], restore = true) {
    const bot = activeBot;
    if (!bot || queueActionBusy || (restore && sendingReceipt)) return;
    const scopeKey = scopeForBotRef.current(bot);
    const session = chatComposerSessionRef.current;
    setQueueActionBusy(true);
    try {
      const { target, withdraw } = captureBotQueue(bot, 'manual');
      if (!target.editor?.current()) return;
      const confirmed = await recallQueuedSnapshot(target, items, withdraw, restore);
      if (bot.hostKind === 'local' && restore && confirmed.length && target.editor.current()) composerEditorRef.current?.focus();
    } catch (error) {
      if (isSameChatComposerSession(scopeKey, session)) action.setError(errorText(error));
    } finally {
      setQueueActionBusy(false);
    }
  }

  const canSteerLocal = canSteerBotActivity({
    activity: rawBotActivity,
    online: isChatTargetOnline,
    archived: Boolean(!activeBot || activeBot.archivedAt),
    isStopping: isStoppingBot,
  });

  const localQueuedStripItems = useMemo(() => {
    if (activeBot?.hostKind !== 'local') return [];
    const items = mergeQueuedStripItems(effectiveChatLive?.queuedItems);
    const hiddenIds = new Set<string>();
    if (chatTurnAdmission && chatTurnAdmission.phase !== 'queued') {
      hiddenIds.add(chatTurnAdmission.requestId);
    }
    if (rawBotActivity.phase === 'preparing' && rawBotActivity.requestId) {
      hiddenIds.add(rawBotActivity.requestId);
    }
    return hiddenIds.size > 0 ? items.filter(item => !hiddenIds.has(item.requestId)) : items;
  }, [activeBot?.hostKind, effectiveChatLive?.queuedItems, chatTurnAdmission, rawBotActivity.phase, rawBotActivity.requestId]);

  const steerLocalQueuedItem = useCallback(async (item: UnifiedQueuedStripItem) => {
    const bot = activeBot;
    if (!bot || bot.hostKind !== 'local' || queueActionBusy || !canSteerLocal) return;
    setQueueActionBusy(true);
    try {
      await BotHost.call({
        method: 'steerQueued',
        params: { botId: bot.botId, requestId: item.requestId },
      });
    } catch (error) {
      action.setError(errorText(error));
    } finally {
      setQueueActionBusy(false);
    }
  }, [activeBot, queueActionBusy, canSteerLocal, action]);

  /** 问卷提交走现有 callCapabilityAction；deviceId/botId 由宿主授权，不自建协议。 */
  const submitQuestionnaire = useCallback(
    async (installationId: string, input: QuestionnaireSubmitPayload) => {
      if (!activeBot) throw new Error(t('目标不可用，未提交', 'Target unavailable; not submitted'));
      if (activeBot.archivedAt) throw new Error(t('该 Bot 已归档，不能提交', 'This bot is archived; not submitted'));
      if (activeBot.hostKind === 'local') {
        const deviceId = localHost?.deviceId;
        if (localHost?.phase !== 'running' || !deviceId || activeBot.deviceId !== deviceId) {
          throw new Error(t('本机设备身份未就绪，未提交', 'Local device identity not ready; not submitted'));
        }
        const env = await BotHost.call({
          method: 'callCapabilityAction',
          params: {
            installationId,
            action: 'answerQuestionnaire',
            request: { requestId: uuid(), deviceId, botId: activeBot.botId, input },
          },
        });
        const body = env?.result as { result?: unknown } | undefined;
        return body && typeof body === 'object' && 'result' in body ? body.result : body;
      }
      const api = remoteClientRef.current?.api;
      const identity = activeBot.remoteIdentity;
      if (!api || !identity || !remoteConnected || activeBot.online === false) {
        throw new Error(t('目标设备离线，未提交', 'Target device offline; not submitted'));
      }
      const res = await api.call(identity, 'callCapabilityAction', {
        installationId,
        action: 'answerQuestionnaire',
        request: { requestId: uuid(), deviceId: identity.targetDeviceId, botId: activeBot.botId, input },
      });
      return (res as { result?: unknown })?.result;
    },
    [activeBot, localHost?.phase, localHost?.deviceId, remoteConnected, t],
  );

  const activeLiveTool = useMemo(
    () =>
      selectActiveLiveTool(array<Record<string, unknown>>(effectiveChatLive?.tools), {
        busy: Boolean(effectiveChatLive?.busy),
        generatingText: liveGeneratingText,
        lingerLastSettled: false,
        nestedPriority: true,
      }),
    [effectiveChatLive?.tools, effectiveChatLive?.busy, liveGeneratingText],
  );
  const activeLiveToolName = activeLiveTool?.name ?? null;

  const prevChatBusyRef = useRef(false);
  const caughtUpReply = useRef('');
  useEffect(() => {
    const wasBusy = prevChatBusyRef.current;
    prevChatBusyRef.current = isBotBusy;
    if (isBotBusy || screen !== 'chat' || !active || !activeBot || centerRevoked || !chatTransportReady || activeBot.online === false) return;
    // A fast turn on another device can start and finish between two idle live snapshots.
    const reply = activeBot.lastReply;
    const cursor = reply && JSON.stringify([activeChatScope, reply.lineage, reply.entryId]);
    const missed = cursor && caughtUpReply.current !== cursor && !chatHistoryLoading && !chatLoadError &&
      historyProof?.scope === activeChatScope && reply.entryId > currentClearedAfter &&
      (historyProof.lineage !== reply.lineage || maxHistoryEntryId(chatHistoryRef.current) < reply.entryId);
    if (!wasBusy && !missed) return;
    if (cursor) caughtUpReply.current = cursor;
    if (document.hidden) {
      chatNeedsResumeSyncRef.current = true;
      return;
    }
    const targetBot = activeBot;
    const scopeKey = currentChatScope.current;
    const read = (fresh: () => boolean): Promise<BotHistoryReadResult | null> => {
      if (targetBot.hostKind === 'local') return readBotHistory(targetBot.botId, BotHost, fresh);
      if (targetBot.hostKind === 'remote' && targetBot.remoteIdentity && remoteClientRef.current?.api.transportConnected) {
        const api = remoteClientRef.current.api;
        const identity = targetBot.remoteIdentity;
        return readBotHistory(targetBot.botId, { api, identity }, fresh);
      }
      return Promise.resolve(null);
    };
    const historyEpoch = chatHistoryEpoch.current;
    const scopeStillCurrent = () => currentChatScope.current === scopeKey && chatHistoryEpoch.current === historyEpoch;
    const go = () => sharedHistoryRead(chatHistoryFlights.current, scopeKey, chatHistoryEpoch, scopeStillCurrent, read);
    // 共享到更早启动的读可能错过忙期收尾追加：复用他人 flight（非本 effect 发起）时再补读一次。
    const shared = Boolean(scopeKey && chatHistoryFlights.current.get(scopeKey));
    void (!scopeKey ? Promise.resolve(null) : go())
      .then(result => {
        if (result && scopeStillCurrent()) {
          applyFetchedHistory(targetBot.key, scopeKey, result, { updateMeta: true, observedAt: targetBot.lastActivityAt });
        }
        if ((result === null || shared) && scopeStillCurrent()) {
          void go().then(follow => {
            if (follow && scopeStillCurrent()) {
              applyFetchedHistory(targetBot.key, scopeKey, follow, { updateMeta: true, observedAt: targetBot.lastActivityAt });
            }
          }).catch(() => {});
        }
      })
      .catch(error => {
        if (!scopeStillCurrent()) return;
        invalidateAccess(error);
        const t = tRef.current;
        setChatHistoryError(t('历史记录暂时无法加载，正在重试…', 'History temporarily unavailable; retrying…'));
      });
  }, [isBotBusy, screen, active, activeBot, activeChatScope, centerRevoked, chatTransportReady,
    chatHistoryLoading, chatLoadError, historyProof, currentClearedAfter, applyFetchedHistory, invalidateAccess]);

  const chatTargetOnline = Boolean(
    activeBot &&
      (activeBot.hostKind === 'local'
        ? localHost?.phase === 'running' && activeBot.deviceId === localHost?.deviceId
        : remoteConnected && activeBot.online !== false),
  );
  const activeDurableWaits =
    !activeBot || activeBot.archivedAt || recoveringChat || !chatTargetOnline || Boolean(chatObservationError)
      ? undefined
      : effectiveChatLive?.durableWaits;

  // A live snapshot may be the only transcript while the paged read is failing. On losing
  // that transport retain only history rows, never its active tools, waits or admission state.
  const liveTail = useRef<{ key: string; history: BotLiveState['history'] } | null>(null);
  const transcriptKey = activeBot ? chatMemoryKey(activeBot, activeChatScope) : '';
  useLayoutEffect(() => {
    const previous = liveTail.current;
    const history = effectiveChatLive?.history;
    liveTail.current = transcriptKey && history?.length ? { key: transcriptKey, history } : null;
    if (history || !previous || previous.key !== transcriptKey || currentChatScope.current !== activeChatScope) return;
    const retained = mergePrimaryHistoryEntries(chatHistoryRef.current, previous.history, undefined, currentClearedAfter);
    chatHistoryRef.current = retained;
    setChatHistory(retained);
  }, [transcriptKey, activeChatScope, effectiveChatLive?.history, currentClearedAfter]);

  const allChatItems = useMemo(() => {
    if (!activeBot) return [] as Array<Record<string, unknown>>;
    // 手机先按 id 合并，再从胜出的条目取 reset；同 id 的 raw 可能覆盖 live 的 reset。
    const merged = mergePrimaryHistoryEntries(chatHistory, effectiveChatLive?.history, activeDurableWaits);
    return filterHistoryAfterCutoff(merged, Math.max(currentClearedAfter, maxResetEntryId(merged)));
  }, [chatHistory, effectiveChatLive?.history, activeBot, currentClearedAfter, activeDurableWaits]);

  // generation.attribution 缺失但 tools 仍活跃时，用合并历史中最新执行来源判断当前是否群聊或隐藏私聊的后台工作。
  const chatLiveIsCollaborative = isBotBusy &&
    isHiddenLiveChannel(allChatItems, activeBot?.botId, liveGenerationAttr, hideBotDm);
  // 群聊以及隐藏态 Bot 私聊的流式文本/工具名不渲染进 1v1 聊天忙状态。
  const displayLiveTool = chatLiveIsCollaborative || hideToolOutput ? null : activeLiveTool;
  const displayLiveToolName = displayLiveTool?.name ?? null;
  const displayGeneratingText = chatLiveIsCollaborative ? '' : liveGeneratingText;
  const activeBotId = activeBot?.botId;
  const displayLiveTools = recoveringChat ? undefined : effectiveChatLive?.tools;
  const displayGeneratingBlocks = chatLiveIsCollaborative ? undefined : effectiveChatLive?.generation?.blocks;

  const allChatTurns = useMemo(() => {
    if (activeBotId === undefined) return [];
    return parseHistoryEntries(allChatItems, currentClearedAfter, {
      trackAssistantTextEntries: true,
      liveTools: displayLiveTools === undefined ? undefined : array<Record<string, unknown>>(displayLiveTools),
      isBusy: isBotBusy,
      // 群聊（room）或隐藏态 Bot 私聊（dm）生成的流式文本不进 1v1 聊天。
      liveGeneratingText: displayGeneratingText,
      // 与 displayGeneratingText 同一过滤口径：缺 attribution 的隐藏协作生成块同样不进 1v1 聊天。
      liveGeneratingBlocks: displayGeneratingBlocks,
      // 当前 Bot 为 self echo（outgoing）判定锚点；live 流式轮的 attribution 由生成帧携带。
      selfBotId: activeBotId,
      liveAttribution: liveGenerationAttr,
      knownBots,
      durableWaits: activeDurableWaits,
    });
  }, [allChatItems, activeBotId, currentClearedAfter, displayLiveTools, isBotBusy, displayGeneratingText, displayGeneratingBlocks, liveGenerationAttr, knownBots, activeDurableWaits]);


  const activeTurnStartedAt = useMemo(
    () => resolveActiveTurnStartedAt(botActivity),
    [botActivity],
  );

  const chatTurnsAfterDm = useMemo(
    () => (hideBotDm ? chatTurnsWithoutBotDm(allChatTurns) : allChatTurns),
    [allChatTurns, hideBotDm],
  );
  const displayedChatTurns = useMemo(
    () =>
      hideToolOutput
        ? chatTurnsWithoutToolOutput(chatTurnsAfterDm, { preserveBotDmSendTo: !hideBotDm })
        : chatTurnsAfterDm,
    [chatTurnsAfterDm, hideToolOutput, hideBotDm],
  );
  const chatSearchActive = chatSearchOpen && Boolean(chatSearchQuery.trim());
  // Context-preserving in-chat find: never hide non-matching turns; InChatFindBar highlights matches in place.
  const visibleTurns = displayedChatTurns;

  const markViewedBoardResult = useMarkViewedBoardResult(board, activeBoardTarget, active && screen === 'chat');
  const activeReadKey = activeBot ? botPinKey(activeBot) : '';
  const boardItem = activeBoardTarget ? board.records.get(activeBoardTarget.key)?.item : undefined;
  const boardId = boardItem && boardItem.conversationId === activeBot?.primaryConversationId
    ? boardItem.lastResult?.id : undefined;
  const proof = historyProof?.scope === activeChatScope ? historyProof : undefined;
  useVisibleReply({
    enabled: active && screen === 'chat' && chatTargetOnline && !chatSearchOpen && !chatHistoryLoading &&
      !chatLoadError && !recoveringChat && !activeBot?.archivedAt && !modelTarget && !vaultTargetKey,
    root: chatScrollRef,
    point: confirmed.has(activeReadKey) ? undefined : points.get(activeReadKey),
    cursor: activeBot?.lastReply,
    historyLineage: proof?.lineage,
    loadedAt: proof?.at,
    cutoff: currentClearedAfter,
    onRead: markViewed,
    boardId: activeBoardTarget && board.seen.get(activeBoardTarget.key) !== boardId ? boardId : undefined,
    onBoardRead: id => markViewedBoardResult([id]),
  });
  const reportedReads = useRef(new Map<string, string>());
  useEffect(() => {
    reportedReads.current.clear();
  }, [unreadNamespace]);
  useEffect(() => {
    for (const bot of allBotItems) {
      if (!bot.lastReply || !confirmed.has(botPinKey(bot))) continue;
      if (active && getOrCreateRemoteClient && bot.primaryConversationId && !centerRevoked) {
        const { entryId, lineage, clearedThroughEntryId } = bot.lastReply;
        const chat = botPinKey(bot);
        const receipt = JSON.stringify([bot.primaryConversationId, lineage, entryId]);
        const reported = reportedReads.current;
        if (reported.get(chat) !== receipt) {
          reported.set(chat, receipt);
          void mobileLocalRequest('clientChatRead', {
            deviceId: bot.deviceId, botId: bot.botId, conversationId: bot.primaryConversationId,
            historyLineage: lineage, answerEntryId: entryId, clearedThroughEntryId,
          }).catch(() => {
            if (reported.get(chat) === receipt) reported.delete(chat);
          });
        }
      }
      const key = botBoardKey(pinStorageScope, bot.deviceId, bot.botId);
      const item = board.records.get(key)?.item;
      if (item && item.conversationId === bot.primaryConversationId && item.lastResult?.id === String(bot.lastReply.entryId)) {
        board.markViewed(key, item.lastResult.id);
      }
    }
  }, [active, getOrCreateRemoteClient, centerRevoked, allBotItems, confirmed, botPinKey, pinStorageScope, board.records, board.markViewed]);

  // F6 + C4: 尺寸变化贴底完全交由 useStickToBottom(ResizeObserver)；
  // 本 effect 仅负责：返回/重挂时的锚点恢复、首次进入/切换目标贴底、未贴底且有新消息时显示「↓ 新消息」胶囊。
  const prevChatEnteredRef = useRef(false);
  const prevChatTargetKeyRef = useRef('');
  const prevChatMetricsRef = useRef<ChatScrollMetrics>({
    turnsCount: 0,
    latestTurnId: '',
    latestTurnLen: 0,
    latestTurnTools: 0,
    generatingLen: 0,
    liveToolName: '',
    failureNotice: '',
  });
  const latestDisplayedTurn = displayedChatTurns.at(-1);
  const latestDisplayedTurnId = latestDisplayedTurn?.id ?? '';
  const latestDisplayedTurnLen = latestDisplayedTurn?.text.length ?? 0;
  const latestDisplayedTurnTools = latestDisplayedTurn?.tools?.length ?? 0;
  const chatScreenScope = chatScreenBot ? scopeForBot(chatScreenBot) : '';
  const { owner: chatScreenOwnerKey, slot: chatScreenPendingSlot, pending: chatScreenPending,
    receipt: chatScreenReceipt } = pendingForView(chatScreenScope, chatScreenBot);
  const chatScreenSendingReceipt = Boolean(chatScreenPending && chatScreenPending.phase !== 'accepted');
  const chatTargetKey = chatScreenBot ? chatMemoryKey(chatScreenBot, chatScreenScope) : '';
  chatTargetKeyRef.current = chatTargetKey;
  const chatScreenMounted = Boolean(topmostChatEntry && chatScreenBot);

  useLayoutEffect(() => {
    if (screen !== 'chat') {
      pendingChatAnchorRestoreRef.current = null;
      prevChatEnteredRef.current = false;
      return;
    }
    // Back can swap the history in a preceding layout effect. Wait for its DOM commit.
    if (chatHistoryRef.current !== chatHistory) {
      prevChatEnteredRef.current = false;
      return;
    }
    const el = chatScrollRef.current;
    if (!el) return;

    const currentMetrics: ChatScrollMetrics = {
      turnsCount: displayedChatTurns.length,
      latestTurnId: latestDisplayedTurnId,
      latestTurnLen: latestDisplayedTurnLen,
      latestTurnTools: latestDisplayedTurnTools,
      generatingLen: displayGeneratingText.length,
      liveToolName: displayLiveToolName ?? '',
      failureNotice: failureNotice ?? '',
    };
    const prev = prevChatMetricsRef.current;
    const entering = !prevChatEnteredRef.current;
    const targetChanged = prevChatTargetKeyRef.current !== chatTargetKey;
    prevChatEnteredRef.current = true;
    prevChatTargetKeyRef.current = chatTargetKey;
    prevChatMetricsRef.current = currentMetrics;

    const savedAnchor = entering || targetChanged
      ? chatScrollAnchorsRef.current.get(chatTargetKey)
      : pendingChatAnchorRestoreRef.current?.targetKey === chatTargetKey
        ? pendingChatAnchorRestoreRef.current.anchor : undefined;
    pendingChatAnchorRestoreRef.current = null;
    if (savedAnchor) {
      // The live tail can arrive before the page containing the saved turn.
      const missing = !savedAnchor.atBottom && savedAnchor.turnId &&
        !displayedChatTurns.some(turn => turn.id === savedAnchor.turnId);
      if (missing && (chatHistoryLoading || chatLoadError || !displayedChatTurns.length)) {
        pendingChatAnchorRestoreRef.current = { targetKey: chatTargetKey, anchor: savedAnchor };
        chatStick.setStuck(false);
      } else if (restoreChatScrollAnchor(el, savedAnchor)) {
        chatStick.scrollToBottom({ behavior: 'auto', forceStick: true });
      } else {
        chatStick.setStuck(false);
      }
    }

    const incoming = hasIncomingChatContent(prev, currentMetrics);
    const decision = decideChatAutoScroll({
      restorePending: Boolean(savedAnchor),
      entering,
      targetChanged,
      stickToBottom: chatStick.isStuckRef.current,
      searchOpen: chatSearchOpen,
      hasIncomingContent: incoming,
      currentMetrics,
    });

    switch (decision.action) {
      case 'skip-restore':
        break;
      case 'force-bottom':
        setChatHasNewContent(false);
        chatStick.scrollToBottom({ behavior: 'auto', forceStick: true });
        break;
      case 'show-jump-pill':
        setChatHasNewContent(true);
        break;
      case 'noop':
        if (decision.nextStickToBottom !== chatStick.isStuckRef.current) {
          chatStick.setStuck(decision.nextStickToBottom);
        }
        if (displayedChatTurns.length === 0 && !displayGeneratingText) {
          setChatHasNewContent(false);
        }
        break;
    }
  }, [
    screen,
    chatScreenMounted,
    chatTargetKey,
    chatHistory,
    chatHistoryLoading,
    chatLoadError,
    displayedChatTurns.length,
    latestDisplayedTurnId,
    latestDisplayedTurnLen,
    displayGeneratingText.length,
    chatSearchOpen,
    chatStick.scrollToBottom,
    chatStick.setStuck,
  ]);

  const [hubRefreshing, setHubRefreshing] = useState(false);
  const hubRefreshRunning = useRef(false);
  const [pullDistance, setPullDistance] = useState(0);
  const hubScrollRef = useRef<HTMLDivElement | null>(null);
  const pullTouchRef = useRef<{ startY: number; startX: number; pulling: boolean } | null>(null);
  const PULL_THRESHOLD = 62;

  const triggerHubRefresh = useCallback(async () => {
    if (hubRefreshRunning.current) return;
    hubRefreshRunning.current = true;
    setHubRefreshing(true);
    try {
      const results = await Promise.allSettled([
        syncLocalBots(),
        (async () => {
          await onRefreshConnection?.();
          await ensureRemoteApi();
          await syncRemoteBots();
        })(),
        // 下拉刷新同时刷新群聊列表：await 实际读取结束才收起刷新态（静默失败由 hook 自身 error 呈现）。
        refreshRoomConversationsRef.current(),
      ]);
      if (results[1].status === 'rejected') reportDirectoryFailure(errorText(results[1].reason));
    } finally {
      hubRefreshRunning.current = false;
      setHubRefreshing(false);
      setPullDistance(0);
    }
  }, [onRefreshConnection, ensureRemoteApi, syncLocalBots, syncRemoteBots, reportDirectoryFailure]);

  const popScreen = useCallback((): boolean => {
    const currentStack = nav.stackRef.current;
    const leaving = currentStack[currentStack.length - 1];
    if (!leaving || currentStack.length <= 1) return false;
    if (leaving.screen === 'bot-profile-manage') {
      restoreProfileManageFocus.current = true;
    }
    if (leaving.screen === 'chat') {
      saveCurrentChatAnchor();
      pendingChatAnchorRestoreRef.current = null;
      chatLoadGeneration.current += 1;
      profileLoadGeneration.current += 1;
      scheduleLoadGeneration.current += 1;
      cancelActiveObservation();
      resetChatComposer(null);
      setChatTopMenuOpen(false);
    }
    if (leaving.screen === 'conversation') {
      setRoomSettingsOpen(false);
    }
    const next = nav.pop();
    if (!next) return false;
    if (next.botKey && BOT_SCOPED_SCREENS.has(next.screen)) {
      setActiveBotKey(next.botKey);
    }
    if (next.screen === 'tasks') {
      const restoredTaskId = next.taskId ?? null;
      setActiveTaskId(restoredTaskId);
      setTaskReturnId(restoredTaskId);
      setCreatingTask(false);
      setTaskInitialEditMode(false);
    } else if (leaving.screen === 'tasks') {
      setActiveTaskId(null);
      setCreatingTask(false);
      setTaskInitialEditMode(false);
    }
    if (leaving.screen === 'settings-center-admin' || leaving.screen === 'bot-skills') {
      refreshDirectoryAfterConfig();
    }
    return true;
  }, [nav.pop, nav.stackRef, cancelActiveObservation, resetChatComposer, refreshDirectoryAfterConfig, saveCurrentChatAnchor]);
  popScreenRef.current = popScreen;

  const closeActiveTaskDetail = useCallback(() => {
    setTaskBoardNotice('');
    setCreatingTask(false);
    setActiveTaskId(null);
    setTaskInitialEditMode(false);
    const currentStack = nav.stackRef.current;
    const currentNav = currentStack[currentStack.length - 1];
    const previousNav = currentStack.length > 1 ? currentStack[currentStack.length - 2] : undefined;
    if (currentStack.length > 1 && previousNav && previousNav.screen !== 'tasks') {
      popScreen();
      return;
    }
    if (currentNav?.screen === 'tasks' && currentNav.taskId) {
      nav.replaceTop({ ...currentNav, taskId: null });
    }
  }, [nav.stackRef, nav.replaceTop, popScreen]);

  const stepBackChatScreen = useCallback(() => {
    if (chatSearchOpen) {
      setChatSearchOpen(false);
      setChatSearchQuery('');
      return;
    }
    if (editingTurn) {
      if (!editSubmitting) setEditingTurn(null);
      return;
    }
    if (!popScreen()) {
      saveCurrentChatAnchor();
      nav.resetTo({ screen: 'hub' });
    }
  }, [chatSearchOpen, editingTurn, editSubmitting, popScreen, nav.resetTo, saveCurrentChatAnchor]);

  const openCenterSettings = useCallback(() => {
    saveCurrentChatAnchor();
    nav.push({ screen: 'settings', settingsPage: 'connection' });
  }, [nav.push, saveCurrentChatAnchor]);

  const openInAppCenterAdmin = useCallback((tab: CenterAdminTab = 'providers') => {
    setCenterAdminTab(tab);
    nav.push({ screen: 'settings-center-admin' });
  }, [nav.push]);

  const closeInAppCenterAdmin = useCallback(() => {
    if (!popScreen()) {
      nav.resetTo({ screen: 'settings', settingsPage: 'overview' });
      refreshDirectoryAfterConfig();
    }
  }, [popScreen, nav.resetTo, refreshDirectoryAfterConfig]);

  const closeBotProfile = useCallback(() => {
    if (!popScreen()) {
      nav.resetTo({ screen: 'hub' });
    }
  }, [popScreen, nav.resetTo]);

  const backFromSettings = useCallback(() => {
    if (!popScreen() && settingsPage !== 'overview') {
      nav.resetTo({ screen: 'settings', settingsPage: 'overview' });
    }
  }, [popScreen, settingsPage, nav.resetTo]);

  const backFromProfileManage = useCallback(() => {
    restoreProfileManageFocus.current = true;
    if (!popScreen()) {
      nav.resetTo({ screen: 'bot-profile', botKey: activeBotKey });
    }
  }, [popScreen, nav.resetTo, activeBotKey]);

  // Step-by-step Back Navigation for Android full-screen back gesture & hardware Back button:
  // 1. Modals/drawers/sheets/popovers/confirm dialogs are dismissed in LIFO order by overlayStack before reaching here.
  // 2. Dismiss in-screen non-overlay sub-states (group settings panel, DM detail, chat search/edit, task create/detail, hub search).
  // 3. Pop the unified navigation stack; at stack bottom only 'hub' (or mandatory primary-bot setup) returns false to minimize the app,
  //    while non-'hub' roots ('tasks', 'board', 'settings') return to 'hub'.
  const handleStepBack = useCallback((): boolean => {
    if (screen === 'conversation' && roomSettingsOpen) {
      setRoomSettingsOpen(false);
      return true;
    }
    if (screen === 'dm' && dmSelectedScopeId) {
      setDmSelectedScopeId(null);
      return true;
    }
    if (screen === 'chat') {
      if (chatSearchOpen) {
        setChatSearchOpen(false);
        setChatSearchQuery('');
        return true;
      }
      if (editingTurn) {
        if (!editSubmitting) setEditingTurn(null);
        return true;
      }
    }
    if (screen === 'tasks') {
      if (creatingTask) {
        if (globalTasks.createDraft.trim()) globalTasks.markDraftLeftUnpublished();
        setCreatingTask(false);
        return true;
      }
      if (activeTaskId !== null) {
        closeActiveTaskDetail();
        return true;
      }
    }
    if (screen === 'hub' && searchQuery.trim()) {
      setSearchQuery('');
      return true;
    }
    if (screen === 'group-create' && groupCreating) {
      return true;
    }
    if (screen === 'bot-edit' && mustCreatePrimaryBot && editMode === 'create') {
      const currentStack = nav.stackRef.current;
      const prev = currentStack.length > 1 ? currentStack[currentStack.length - 2] : undefined;
      if (currentStack.length <= 1 || prev?.screen === 'hub') {
        return false;
      }
    }
    if (popScreen()) {
      return true;
    }
    if (screen === 'settings' && settingsPage !== 'overview') {
      nav.resetTo({ screen: 'settings', settingsPage: 'overview' });
      return true;
    }
    if (!isExitRootScreen(screen)) {
      if (screen === 'chat') saveCurrentChatAnchor();
      nav.resetTo({ screen: 'hub' });
      return true;
    }
    return false;
  }, [
    screen,
    settingsPage,
    roomSettingsOpen,
    dmSelectedScopeId,
    chatSearchOpen,
    editingTurn,
    editSubmitting,
    creatingTask,
    activeTaskId,
    closeActiveTaskDetail,
    globalTasks.createDraft,
    globalTasks.markDraftLeftUnpublished,
    searchQuery,
    groupCreating,
    mustCreatePrimaryBot,
    saveCurrentChatAnchor,
    editMode,
    nav.stackRef,
    nav.resetTo,
    popScreen,
  ]);

  useEffect(() => {
    if (!active) return;
    const onAppBack = (ev: Event) => {
      if (ev.defaultPrevented || hasOpenOverlay()) return;
      if (handleStepBack()) {
        ev.preventDefault();
        return;
      }
      if (onBackRef.current) {
        ev.preventDefault();
        onBackRef.current();
      }
    };
    window.addEventListener('app-back', onAppBack);
    return () => window.removeEventListener('app-back', onAppBack);
  }, [active, handleStepBack]);

  // Android Pull-to-Refresh gesture on Hub Scroll Area
  const onHubScrollTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (hubRefreshing) return;
    const scrollEl = hubScrollRef.current;
    if (!scrollEl || scrollEl.scrollTop > 2) {
      pullTouchRef.current = null;
      return;
    }
    const touch = e.touches[0];
    if (!touch) return;
    pullTouchRef.current = {
      startY: touch.clientY,
      startX: touch.clientX,
      pulling: false,
    };
  };

  const onHubScrollTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const state = pullTouchRef.current;
    const scrollEl = hubScrollRef.current;
    if (!state || !scrollEl || hubRefreshing) return;
    const touch = e.touches[0];
    if (!touch) return;
    const dy = touch.clientY - state.startY;
    const dx = Math.abs(touch.clientX - state.startX);
    if (!state.pulling) {
      if (dy > 10 && dy > dx * 1.2 && scrollEl.scrollTop <= 0) {
        state.pulling = true;
      } else if (dy < -6 || dx > 28) {
        pullTouchRef.current = null;
        setPullDistance(0);
        return;
      }
    }
    if (state.pulling) {
      if (dx > dy * 1.2) {
        pullTouchRef.current = null;
        setPullDistance(0);
        return;
      }
      if (scrollEl.scrollTop > 0 || dy <= 0) {
        setPullDistance(0);
        return;
      }
      const damped = Math.min(96, Math.round(Math.pow(dy, 0.82) * 1.6));
      setPullDistance(damped);
    }
  };

  const onHubScrollTouchEnd = () => {
    const state = pullTouchRef.current;
    pullTouchRef.current = null;
    if (!state || !state.pulling) {
      if (!hubRefreshing) setPullDistance(0);
      return;
    }
    if (pullDistance >= PULL_THRESHOLD) {
      void triggerHubRefresh();
    } else {
      setPullDistance(0);
    }
  };

  /** 本机历史/发送后附件按需取图：统一走 BotHost.call getAttachment。 */
  const localAttachmentFetcher = useMemo<AttachmentFetcher | null>(() => {
    const bot = activeBot;
    if (!bot || bot.hostKind !== 'local') return null;
    return async (attachmentId) => {
      const env = await BotHost.call({
        method: 'getAttachment',
        params: { botId: bot.botId, attachmentId },
      });
      return env.result as ImageAttachmentData;
    };
  }, [activeBot]);

  /** 远端（手机远端页）历史附件按需取图：走 remote api.call 到目标 Host。 */
  const remoteAttachmentFetcher = useCallback((api: DesktopPanelApi, identity: DesktopIdentity, botId: string): AttachmentFetcher => {
    return async (attachmentId) => {
      return api.call(identity, 'getAttachment', { botId, attachmentId }) as Promise<ImageAttachmentData>;
    };
  }, []);

  /** 本机：上传走 BotHost.call uploadAttachment；归属冻结在发起时的聊天输入会话——
   *  切换、退出或 A→B→A 重进后完成的上传不再写入任何输入态。
   *  相同图片 id（content SHA-256，与 backend id 一致）去重，避免 backend duplicate 拒绝。 */
  const uploadLocalImages = useCallback(async (
    botId: string,
    scope: string,
    sources: PickedImageSource[],
    capturedSession: number,
    targetEditEntryId?: number,
  ) => {
    const isStillCurrent = () => {
      if (!isSameChatComposerSession(scope, capturedSession)) return false;
      if (targetEditEntryId !== undefined) {
        const cur = editingTurnRef.current;
        return Boolean(cur && cur.scopeKey === scope && cur.entryId === targetEditEntryId);
      }
      return true;
    };
    const getCurrentList = () => {
      if (!isStillCurrent()) return null;
      if (targetEditEntryId !== undefined) {
        return editingTurnRef.current?.attachments ?? null;
      }
      return chatDraftAttachmentsRef.current;
    };
    const initialList = getCurrentList();
    if (!initialList) return;
    const existing = new Set(initialList.map((a) => a.id));
    const queued: PickedImageSource[] = [];
    for (const source of sources) {
      const id = await attachmentIdOf(source.data);
      if (!isStillCurrent()) return;
      if (existing.has(id)) continue; // 同图重选：附件已在当前输入中，跳过上传
      existing.add(id);
      queued.push(source);
    }
    const latestList = getCurrentList();
    if (!latestList) return;
    // 去重后总数/总字节上限校验：超限整体拒绝，保留原输入（不静默丢最早附件）。
    if (latestList.length + queued.length > IMAGE_MAX_COUNT) {
      throw new ImagePickError('IMAGE_TOO_MANY', t(`最多 ${IMAGE_MAX_COUNT} 张图片，本次未上传。`, `At most ${IMAGE_MAX_COUNT} images; nothing uploaded.`));
    }
    const totalBytes = latestList.reduce((sum, a) => sum + a.size, 0)
      + queued.reduce((sum, s) => sum + s.size, 0);
    if (totalBytes > IMAGE_MAX_TOTAL_BYTES) {
      throw new ImagePickError('IMAGE_TOO_LARGE', t(`图片总大小超过 ${IMAGE_MAX_TOTAL_BYTES / 1048576}MB，本次未上传。`, `Total image size exceeds ${IMAGE_MAX_TOTAL_BYTES / 1048576}MB; nothing uploaded.`));
    }
    for (const source of queued) {
      if (!isStillCurrent()) return;
      const env = await BotHost.call({
        method: 'uploadAttachment',
        params: {
          botId,
          name: attachmentFileName(source.name, source.mimeType),
          mimeType: source.mimeType,
          data: source.data,
        },
      });
      if (!isStillCurrent()) return;
      const att = env.result as ImageAttachment;
      if (targetEditEntryId !== undefined) {
        setEditingTurn(prev =>
          prev && prev.scopeKey === scope && prev.entryId === targetEditEntryId && !prev.attachments.some(a => a.id === att.id)
            ? { ...prev, attachments: [...prev.attachments, att] }
            : prev,
        );
      } else if (!chatDraftAttachmentsRef.current.some(a => a.id === att.id)) {
        const next = [...chatDraftAttachmentsRef.current, att];
        chatDraftAttachmentsRef.current = next;
        setChatDraftAttachments(next);
      }
    }
  }, [isSameChatComposerSession, t]);

  const pickLocalImages = useCallback((source: 'photos' | 'camera', pastedFiles?: File[]) => {
    if (pastedFiles && pastedFiles.length === 0) return;
    if (imageUploading || Boolean(slashBusy) || editSubmitting || (!activeEditing && sendingReceipt)) return;
    setComposerImageError('');
    const bot = activeBot;
    if (!bot || bot.hostKind !== 'local') return;
    const botId = bot.botId;
    const botKey = bot.key;
    const scope = currentChatScope.current;
    const capturedSession = chatComposerSessionRef.current;
    const targetEditEntryId = editingTurnRef.current?.botKey === botKey ? editingTurnRef.current.entryId : undefined;
    if (!scope) { setComposerImageError(t('目标身份尚未就绪，未发送。', 'Target identity unavailable; not sent.')); return; }
    const uploadId = ++activeImageUploadIdRef.current;
    const release = () => {
      if (activeImageUploadIdRef.current === uploadId) setImageUploading(false);
    };
    const handleSources = async (sources: PickedImageSource[]) => {
      if (sources.length === 0 || !isSameChatComposerSession(scope, capturedSession)) return;
      await uploadLocalImages(botId, scope, sources, capturedSession, targetEditEntryId);
      if (isSameChatComposerSession(scope, capturedSession)) setComposerImageError('');
    };
    const handleFiles = async (files: File[]) => {
      const normalized = await Promise.all(files.map((file) => normalizeImageFile(file, file.name)));
      await handleSources(normalized);
    };
    setImageUploading(true);
    if (pastedFiles) {
      void handleFiles(pastedFiles)
        .catch((error) => { if (isSameChatComposerSession(scope, capturedSession)) setComposerImageError(errorText(error)); })
        .finally(release);
      return;
    }
    if (inTauriUi) {
      void BotHost.pickImages({ source }).then(
        (result) => handleSources(result.cancelled ? [] : result.images),
      )
        .catch((error) => { if (isSameChatComposerSession(scope, capturedSession)) setComposerImageError(errorText(error)); })
        .finally(release);
      return;
    }
    pickImagesFromInput({
      onPicked: async (files) => {
        try {
          await handleFiles(files);
        } catch (error) {
          if (isSameChatComposerSession(scope, capturedSession)) setComposerImageError(errorText(error));
        }
      },
      onSettled: release,
    });
  }, [activeBot, imageUploading, inTauriUi, isSameChatComposerSession, uploadLocalImages, slashBusy, editSubmitting, activeEditing, sendingReceipt, t]);

  const slash = useSlashAutocomplete({
    text: effectiveLocalDraft,
    allowTypedCommands: canDispatchPrimaryChatSlash({
      bodyParts: effectiveLocalBodyParts, attachments: effectiveLocalAttachments,
      pastedTexts: localPastedTexts, quoteText: activeQuote?.text,
    }),
    // 未确认/待对账的原请求、历史编辑态或存在中心文件芯片时不得用命令绕过（recovering 不意味着可以清空）。
    disabled: !activeChatScope || Boolean(slashBusy) || Boolean(activeEditing) ||
      hasCenterFileRefs(effectiveLocalBodyParts) ||
      sendingReceipt,
    onText: text => {
      const nextParts = plainTextToBodyParts(text);
      chatDraftRef.current = text;
      chatDraftBodyPartsRef.current = nextParts;
      setChatDraft(text);
      setChatDraftBodyParts(nextParts);
    },
    onRun: command => void action.run(() => runSlashCommand(command)),
    onOpenModel: () => handleOpenChatModelRef.current(),
    onOpenContext: () => handleOpenChatContextRef.current(),
  });
  const anyDrawerOpen = leftDrawerOpen;
  const botIsOffline = (bot: UnifiedBotItem) => bot.hostKind === 'local'
    ? localHost?.phase !== 'running' : !remoteConnected || bot.online === false;
  const primaryPreset = primaryBot
    ? resolveBotAvatarPreset(botAvatarKey(primaryBot), primaryBot.role, true)
    : JARVIS_AVATAR_PRESET;

  // 电脑全屏视图（Grok Bot 风格）：本机与远程 Bot 共用同一全屏组件。
  const showerBotId = activeBot ? activeBot.botId : null;
  const showerHostKind = activeBot?.hostKind;
  const showerIdentity = activeBot?.remoteIdentity;
  const showerTarget = useMemo<ShowerTarget | null>(
    () => (showerBotId ? { botId: showerBotId } : null),
    [showerBotId],
  );
  // 远程 Bot 必须与当前连接档案/设备/代一致，否则不把旧设备的帧当当前画面。
  const showerRemoteReady = Boolean(
    showerHostKind === 'remote' &&
      remoteConnected &&
      showerIdentity &&
      remoteIdentity &&
      showerIdentity.profileId === remoteIdentity.profileId &&
      showerIdentity.generation === remoteIdentity.generation &&
      remoteDevices.some(device => device.deviceId === showerIdentity.targetDeviceId && device.online),
  );
  // 复用既有 remote 面板 call（与 Host 其它调用同源），绝不发给本机 BotHost；
  // 本机 Bot 不传 call，由 adapter 默认走 BotHost.call。
  const showerCall = useMemo<ShowerCall | undefined>(() => {
    if (showerHostKind !== 'remote' || !showerRemoteReady || !showerIdentity) return undefined;
    const api = remoteClientRef.current?.api;
    if (!api) return undefined;
    const call = api.call.bind(api) as (
      identity: DesktopIdentity,
      method: string,
      params: Record<string, unknown>,
    ) => Promise<unknown>;
    return (method, params) => call(showerIdentity, method, params);
    // 远程目录每 2s 刷新会让 remoteIdentity 整体换新对象；call 只按真实身份字段稳定，换代时字段已变。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    showerHostKind,
    showerRemoteReady,
    showerIdentity?.profileId,
    showerIdentity?.targetDeviceId,
    showerIdentity?.generation,
    showerIdentity?.kind,
  ]);
  const showerConnected =
    showerHostKind === 'local' ? localHost?.phase === 'running' : showerRemoteReady;
  // 换主机/档案/设备/代/Bot 就换 key：旧画面与旧会话随卸载丢弃，不跨设备复用帧。
  const showerPreviewKey = `${showerHostKind ?? '-'}:${showerIdentity?.profileId ?? '-'}:${showerIdentity?.generation ?? '-'}:${showerIdentity?.targetDeviceId ?? '-'}:${showerBotId ?? '-'}:${showerHostKind === 'remote' ? showerRemoteReady : 'local'}`;

  const botPanelIdentityKey = JSON.stringify([activeCenter, activeBot?.key, activeBot?.deviceId,
    activeBot?.hostKind, showerIdentity?.profileId, showerIdentity?.generation, showerIdentity?.kind]);
  const botPanelConnected = Boolean(showerConnected &&
    (activeBot?.hostKind !== 'local' || activeBot.deviceId === localHost?.deviceId));
  const callBotPanel = useCallback(<M extends 'vaultControl' | 'reviewBotSkills' | 'browserControl' | typeof GOOGLE_APPROVAL_ACTION,>(
    method: M,
    params: RemoteControlMethodMap[M]['params'],
  ) => {
    if (!activeBot || !botPanelConnected) return Promise.reject({ code: 'OFFLINE' });
    if (activeBot.hostKind === 'local') {
      if (localHostRef.current?.phase !== 'running' || localHostRef.current.deviceId !== activeBot.deviceId) {
        return Promise.reject({ code: 'OFFLINE' });
      }
      return BotHost.call({ method, params: params as Record<string, unknown> }).then(envelope => envelope.result);
    }
    const api = remoteClientRef.current?.api;
    const current = api?.identity;
    if (!api || !api.transportConnected || !current || !showerIdentity ||
      current.profileId !== showerIdentity.profileId || current.generation !== showerIdentity.generation ||
      current.kind !== showerIdentity.kind) {
      return Promise.reject({ code: 'NOT_CONNECTED' });
    }
    return api.call(showerIdentity, method, params);
  }, [activeBot, botPanelConnected, showerIdentity]);
  const callVault = useCallback<VaultCall>(input => callBotPanel('vaultControl', input), [callBotPanel]);
  const callSkillReview = useCallback<SkillReviewCall>(input => {
    if (!activeBot) return Promise.reject({ code: 'NOT_CONNECTED' });
    return callBotPanel('reviewBotSkills', { botId: activeBot.botId, input });
  }, [activeBot, callBotPanel]);
  // 主密码只走当前目标的私有控制通道，不进入聊天提交或待发队列。
  const submitVaultUnlock = useCallback(
    (input: VaultUnlockSubmitPayload) => callVault({ action: 'respondUnlock', ...input }),
    [callVault],
  );
  const respondGoogleApproval = useCallback((input: GoogleApprovalSubmitPayload): Promise<unknown> => {
    if (activeBot?.archivedAt) return Promise.reject({ code: 'NOT_CONNECTED' });
    return callBotPanel(GOOGLE_APPROVAL_ACTION, input);
  }, [activeBot?.archivedAt, callBotPanel]);
  // The on-device Host keeps browser control on its local bridge.
  const browserApi = remoteClientRef.current?.api;
  const browserDeviceId = activeBot?.deviceId;
  const browserRelayProfile = activeBot?.hostKind === 'remote' ? showerIdentity : null;
  const browserViaRelay = Boolean(remoteConnected && browserRelayProfile?.kind === 'relay' && showerRemoteReady);
  const browserProfileId = browserRelayProfile?.profileId;
  const browserGeneration = browserRelayProfile?.generation;
  const browserRelayIdentity = useMemo<DesktopIdentity | null>(() => {
    if (!browserViaRelay || !browserProfileId || !browserDeviceId || browserGeneration === undefined) return null;
    return { kind: 'relay', profileId: browserProfileId, generation: browserGeneration, targetDeviceId: browserDeviceId };
  }, [browserViaRelay, browserProfileId, browserGeneration, browserDeviceId]);
  const subscribeBrowserFrames = useMemo(
    () => createBrowserFrameSubscriber(browserApi, browserRelayIdentity, showerBotId ?? undefined),
    [browserApi, browserRelayIdentity, showerBotId],
  );
  const callBrowser = useCallback<BotBrowserControlCall>(async input => {
    if (!showerBotId) throw Object.assign(new Error('No target Bot'), { code: 'OFFLINE' });
    const params = { ...input, botId: showerBotId } as RemoteControlMethodMap['browserControl']['params'];
    if (browserRelayIdentity && browserApi && botPanelConnected) {
      return await browserApi.call(browserRelayIdentity, 'browserControl', params) as unknown as Record<string, unknown>;
    }
    return (await callBotPanel('browserControl', params) ?? {}) as Record<string, unknown>;
  }, [browserApi, browserRelayIdentity, showerBotId, botPanelConnected, callBotPanel]);
  const selectGoogleAccount = useCallback(
    async (selection: {
      email: string;
      requestId?: string;
      installationId?: string;
      conversationId?: number;
      cancelled?: boolean;
    }) => {
      if (!activeBot) throw new Error(t('目标不可用，未提交', 'Target unavailable; not submitted'));
      if (!selection.cancelled && selection.email) {
        const reply = t(`请使用 Google 账号 ${selection.email} 继续处理刚才的请求。`, `Please continue using Google account ${selection.email}.`);
        if (activeBot.hostKind === 'remote' && activeBot.remoteIdentity && remoteClientRef.current) {
          setPendingRemoteQuote(prev => ({ seq: (prev?.seq ?? 0) + 1, text: reply, mode: 'append' }));
        } else {
          const prevParts =
            chatDraftBodyPartsRef.current.length > 0
              ? chatDraftBodyPartsRef.current
              : plainTextToBodyParts(chatDraftRef.current);
          const nextParts = appendTextToBodyParts(prevParts, reply, '\n');
          const nextText = flattenBodyParts(nextParts);
          chatDraftRef.current = nextText;
          chatDraftBodyPartsRef.current = nextParts;
          setChatDraft(nextText);
          setChatDraftBodyParts(nextParts);
        }
      }
      return { selected: selection.email };
    },
    [activeBot, localHost?.deviceId, remoteConnected, t],
  );
  const openBotBrowser = useCallback(() => {
    if (!activeBot) return;
    captureFullscreenTriggerFocus('bot-browser');
    saveCurrentChatAnchor();
    nav.push({ screen: 'bot-browser', botKey: activeBot.key });
  }, [activeBot, captureFullscreenTriggerFocus, nav, saveCurrentChatAnchor]);
  const mobileGoogleContext = useMemo<GoogleChatCardContext | undefined>(() => {
    if (!activeBot) return undefined;
    const brokerApi = remoteClientRef.current?.api ?? null;
    const brokerIdentity = activeBot.remoteIdentity ?? remoteIdentity ?? null;
    return {
      api: brokerApi,
      identity: brokerIdentity,
      isLocalAndroid: isLocalAndroidBot(activeBot),
      onOpenBrowser: openBotBrowser,
      onOpenCapabilities: () => {
        if (remoteConnected && remoteIdentity && (activeBot.hostKind !== 'local' || localHost?.deviceId)) {
          openModelPickerSheet('capabilities');
        } else {
          openCenterSettings();
        }
      },
      onOpenCenterAdmin: () => openInAppCenterAdmin('google'),
      onSelectGoogleAccount: selectGoogleAccount,
    };
  }, [
    activeBot,
    remoteIdentity,
    openBotBrowser,
    remoteConnected,
    localHost?.deviceId,
    openInAppCenterAdmin,
    selectGoogleAccount,
  ]);
  const browserTakeoverHint = useMemo(() => {
    if (!activeBot || activeBot.archivedAt || !botPanelConnected) return null;
    const tools = array<Record<string, unknown>>(effectiveChatLive?.tools);
    const activeTakeover = tools.find(slot => {
      const pres = slot?.presentation as Record<string, unknown> | undefined;
      return slot?.status === 'running' && pres?.kind === 'google-browser-takeover';
    });
    if (!activeTakeover) return null;
    return t('Bot 浏览器待接管 · 点击查看', 'Bot browser needs takeover · Tap to open');
  }, [activeBot, botPanelConnected, effectiveChatLive?.tools, t]);
  const toolScopeKey = JSON.stringify([botPanelIdentityKey, activeBot?.primaryConversationId, botPanelConnected]);

  useEffect(() => {
    setVaultTargetKey(null);
  }, [screen, botPanelIdentityKey]);

  // @lane-hooks:settings
  // ---
  // @lane-hooks:hub
  // 列表类型筛选：与搜索框同时生效。
  const [hubFilter, setHubFilter] = useState<'all' | 'bots' | 'rooms'>('all');
  const visibleHubItems = useMemo(
    () => hubFilter === 'all'
      ? filteredMixedHubItems
      : filteredMixedHubItems.filter(e => (hubFilter === 'rooms' ? Boolean(e.room) : Boolean(e.bot))),
    [filteredMixedHubItems, hubFilter],
  );
  // ---
  // @lane-hooks:chat
  useEffect(() => {
    setClearConfirmOpen(false);
  }, [screen, activeBotKey]);
  // Merged bottom status bar: render only the single highest-priority notice.
  // Normal pre-LLM admission phases (queued/checking/synchronizing) are reflected via the composer spinner, not text banners.
  const chatConnIssue = !centerConn.ready && Boolean(centerConn.status?.error);
  const chatLoadIssue = Boolean(chatLoadError) && !(centerConn.status?.state === 'disconnected' && centerConn.status.error);
  const chatAdmissionActive = chatTurnAdmission?.phase === 'failed' &&
    (effectiveChatLive !== undefined || (Boolean(activeChatPending) &&
      (activeChatReceipt?.status === undefined || activeChatReceipt.status === 'queued')));
  const latestTurn = chatTurnsAfterDm.at(-1);
  const latestTurnHasError = Boolean(latestTurn?.role === 'assistant' && latestTurn.error);
  const submissionHasTurnError = Boolean(
    submission &&
      activeBot &&
      submission.botKey === activeBot.key &&
      allChatTurns.some(turn => turn.role === 'assistant' && Boolean(turn.error) && turn.entryId > submission.afterEntryId),
  );
  const effectiveFailureNotice =
    activityFailure || (!submissionHasTurnError ? submissionFailure : undefined);
  const slotFailureActive =
    !isBotBusy &&
    !recoveringChat &&
    !chatAdmissionActive &&
    !latestTurnHasError &&
    (rawBotActivity.phase === 'failed' || Boolean(effectiveFailureNotice));
  const slotFailure = useMemo(
    () => (slotFailureActive ? { detail: effectiveFailureNotice || undefined } : undefined),
    [slotFailureActive, effectiveFailureNotice],
  );
  const chatStatusKind: 'admission' | 'conn' | 'load' | 'clear' | null =
    chatAdmissionActive ? 'admission'
      : chatConnIssue ? 'conn'
      : chatLoadIssue ? 'load'
      : clearNotice ? 'clear'
      : null;
  const chatAdmissionText = admissionStatusText;
  // ---
  // @lane-hooks:remote-composer
  // ---
  // @lane-hooks:bot-profile
  // 资料页即编辑页：从非资料页家族进入或换 Bot 时预填共享编辑态；
  // 从头像/灵魂/电脑等子页返回不重填，保住未保存的输入。
  useLayoutEffect(() => {
    const inFamily =
      screen === 'bot-profile' ||
      screen === 'bot-profile-manage' ||
      screen === 'bot-avatar' ||
      screen === 'bot-soul' ||
      screen === 'bot-schedules' ||
      screen === 'bot-screen' ||
      screen === 'bot-browser' ||
      screen === 'bot-skills' ||
      (screen === 'dm' && nav.previous?.screen === 'bot-profile') ||
      (screen === 'settings-center-admin' && nav.previous?.screen === 'bot-profile');
    const key = activeBot?.key ?? null;
    const previous = profileEditKeyRef.current;
    if (previous.key !== key || previous.inFamily !== inFamily) {
      profileEditKeyRef.current = { key, inFamily };
    }
    if (screen === 'bot-profile' && activeBot && (!previous.inFamily || previous.key !== key)) {
      prefillBotProfileEdit(activeBot);
    }
    if (screen === 'bot-profile' && restoreProfileManageFocus.current) {
      restoreProfileManageFocus.current = false;
      profileManageTrigger.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, activeBot?.key, nav.previous?.screen]);
  // ---
  // @lane-hooks:avatar-soul
  const soulDraftBytes = soulBytes(soulDraft);
  const soulByteRatio = soulDraftBytes / SOUL_MAX_BYTES;
  // 与 botSoul 文本一致即视为已保存；加载中（null）时先看本地脏标记。
  const soulSaved = botSoul ? soulDraft === botSoul.text : !soulDirty;
  const connectedToCenter = Boolean(centerConn.ready && remoteConnected && remoteIdentity?.kind !== 'local');
  const activeBotModelSummary = useMemo(
    () => (activeBot ? formatBotModelSummary(activeBot, { connectedToCenter, t }) : null),
    [activeBot, connectedToCenter, t],
  );
  const chatScreenModelSummary = useMemo(
    () => (chatScreenBot ? formatBotModelSummary(chatScreenBot, { connectedToCenter, t }) : null),
    [chatScreenBot, connectedToCenter, t],
  );

  const contextTargetBot = chatScreenBot ?? activeBot ?? null;
  const contextTargetBotRef = useRef<UnifiedBotItem | null>(contextTargetBot);
  contextTargetBotRef.current = contextTargetBot;
  const contextTargetBotKey = contextTargetBot?.key ?? '';
  const contextTargetBotId = contextTargetBot?.botId ?? '';
  const contextTargetHostKind = contextTargetBot?.hostKind ?? '';
  const contextTargetArchived = Boolean(contextTargetBot?.archivedAt);
  const contextTargetOnline = contextTargetBot?.online !== false;

  const refreshContextStatus = useCallback(() => {
    const bot = contextTargetBotRef.current;
    if (!bot || bot.archivedAt || screenRef.current !== 'chat') {
      setContextStatus(null);
      setContextStatusLoading(false);
      return;
    }
    const seq = ++contextStatusReqSeqRef.current;
    const applyResult = (status: ContextStatus | null) => {
      if (contextStatusReqSeqRef.current !== seq) return;
      setContextStatus(status);
      setContextStatusLoading(false);
    };
    if (bot.hostKind === 'local') {
      if (localHostRef.current?.phase !== 'running') {
        applyResult(null);
        return;
      }
      setContextStatusLoading(true);
      void BotHost.call({ method: 'contextStatus', params: { botId: bot.botId } })
        .then(env => {
          const raw = env?.result as ContextStatus | null | undefined;
          applyResult(raw && typeof raw === 'object' ? raw : null);
        })
        .catch(() => {
          applyResult(null);
        });
      return;
    }
    const api = remoteClientRef.current?.api;
    if (bot.hostKind === 'remote' && remoteConnected && bot.online !== false && bot.remoteIdentity && api) {
      setContextStatusLoading(true);
      void api
        .call(bot.remoteIdentity, 'contextStatus', { botId: bot.botId })
        .then(res => {
          const raw = res as ContextStatus | null | undefined;
          applyResult(raw && typeof raw === 'object' ? raw : null);
        })
        .catch(() => {
          applyResult(null);
        });
      return;
    }
    applyResult(null);
  }, [
    contextTargetBotKey,
    contextTargetBotId,
    contextTargetHostKind,
    contextTargetArchived,
    contextTargetOnline,
    remoteConnected,
    remoteIdentity?.generation,
    localHost?.phase,
  ]);
  refreshContextStatusRef.current = refreshContextStatus;

  useEffect(() => {
    setChatModelPopoverOpen(false);
    setChatContextPopoverOpen(false);
  }, [screen, contextTargetBotKey]);

  useEffect(() => {
    contextStatusReqSeqRef.current += 1;
    setContextStatus(null);
    setContextStatusLoading(false);
    if (screen === 'chat' && contextTargetBotKey && !contextTargetArchived) {
      refreshContextStatus();
    }
  }, [
    screen,
    contextTargetBotKey,
    contextTargetArchived,
    contextTargetOnline,
    localHost?.phase,
    remoteConnected,
    remoteIdentity?.generation,
    refreshContextStatus,
  ]);

  const prevChatBusyForContextRef = useRef(false);
  useEffect(() => {
    const wasBusy = prevChatBusyForContextRef.current;
    prevChatBusyForContextRef.current = isBotBusy;
    if (screen === 'chat' && wasBusy && !isBotBusy && contextTargetBotKey && !contextTargetArchived) {
      refreshContextStatus();
    }
  }, [screen, isBotBusy, contextTargetBotKey, contextTargetArchived, refreshContextStatus]);

  const chatModelTargetDeviceId = chatScreenBot
    ? chatScreenBot.hostKind === 'local'
      ? (localHost?.deviceId || chatScreenBot.deviceId || '')
      : chatScreenBot.hostId
    : '';
  const chatModelBrokerIdentity = useMemo<DesktopIdentity | null>(() => {
    const api = remoteClientRef.current?.api;
    if (!chatScreenBot || !api || !remoteConnected || !remoteIdentity || !chatModelTargetDeviceId) {
      return null;
    }
    try {
      return api.identityForTarget(chatModelTargetDeviceId);
    } catch {
      return null;
    }
  }, [
    chatScreenBot?.key,
    remoteConnected,
    remoteIdentity?.profileId,
    remoteIdentity?.generation,
    chatModelTargetDeviceId,
  ]);

  const openChatModelSettings = useCallback(() => {
    const target = contextTargetBotRef.current;
    if (!target) return;
    setChatModelPopoverOpen(false);
    const api = remoteClientRef.current?.api;
    if (remoteIdentity && remoteConnected && api && chatModelTargetDeviceId && target.key === activeBot?.key) {
      try {
        setModelTarget({
          botKey: target.key,
          botId: target.botId,
          center: activeCenter,
          account: scopeAccountKey,
          identity: api.identityForTarget(chatModelTargetDeviceId),
          api,
          tab: 'model',
        });
        return;
      } catch {
        // Fallback to bot profile if broker target is not addressable
      }
    }
    openBotProfile(target);
  }, [contextTargetBotKey, activeBot?.key, remoteIdentity, remoteConnected, chatModelTargetDeviceId, activeCenter, scopeAccountKey, openBotProfile]);

  const handleOpenChatModel = useCallback(() => {
    if (remoteClientRef.current?.api && chatModelBrokerIdentity && chatModelTargetDeviceId) {
      setChatModelPopoverOpen(true);
    } else {
      openChatModelSettings();
    }
  }, [chatModelBrokerIdentity, chatModelTargetDeviceId, openChatModelSettings]);
  handleOpenChatModelRef.current = handleOpenChatModel;

  const handleOpenChatContext = useCallback(() => {
    setChatContextPopoverOpen(true);
    refreshContextStatus();
  }, [refreshContextStatus]);
  handleOpenChatContextRef.current = handleOpenChatContext;

  const handleChatModelSwitched = useCallback(() => {
    refreshDirectoryAfterConfig();
    refreshContextStatus();
  }, [refreshDirectoryAfterConfig, refreshContextStatus]);

  // C4: 当保活 ChatScreen 隐藏且 activeBot 临时切去其它 Bot 资料页时，保留隐藏态原 Bot 的已渲染轮次不闪烁。
  const lastChatScreenTurnsRef = useRef<{
    botKey: string | null;
    turns: typeof visibleTurns;
  }>({
    botKey: null,
    turns: [],
  });
  if (screen === 'chat' && chatScreenBot) {
    lastChatScreenTurnsRef.current = {
      botKey: chatScreenBot.key,
      turns: visibleTurns,
    };
  }
  const useCachedHiddenChatScreen = Boolean(
    screen !== 'chat' &&
    chatScreenBot &&
    chatScreenBot.key !== activeBot?.key &&
    lastChatScreenTurnsRef.current.botKey === chatScreenBot.key,
  );
  const chatScreenVisibleTurns = useCachedHiddenChatScreen
    ? lastChatScreenTurnsRef.current.turns
    : visibleTurns;
  // C7: board.storageError 路由到 F1 浮层通知，移除文档流内 .bot-board-warning。
  useEffect(() => {
    const msg = screen === 'chat' ? board.storageError?.trim() : '';
    if (!msg) {
      dismiss(BOT_BOARD_WARNING_NOTICE_ID);
      return;
    }
    notify({
      id: BOT_BOARD_WARNING_NOTICE_ID,
      tone: 'warning',
      title: msg,
    });
  }, [screen, board.storageError, notify, dismiss]);

  useEffect(() => () => {
    dismiss(BOT_BOARD_WARNING_NOTICE_ID);
  }, [dismiss]);
  // ---
  // @lane-hooks:errors
  // ---
  // @lane-hooks:schedules
  // ---
  // @lane-hooks:scopes
  const navigateFromSidebar = (next: RootScreen | 'files') => {
    saveCurrentChatAnchor();
    pendingChatAnchorRestoreRef.current = null;
    if (screen === 'tasks' && next !== 'tasks') {
      if (globalTasks.createDraft.trim()) globalTasks.markDraftLeftUnpublished();
      setCreatingTask(false);
      setTaskInitialEditMode(false);
    }
    if (next === 'tasks' || screen === 'tasks') {
      setActiveTaskId(null);
    }
    drawerNavigatedRef.current = next !== screen;
    setLeftDrawerOpen(false);
    nav.resetTo(next === 'settings' ? { screen: 'settings', settingsPage: 'overview' } : { screen: next });
  };

  useEffect(() => {
    if (screen !== 'hub') {
      setHubAddMenuOpen(false);
    }
    if (screen !== 'chat') {
      setChatTopMenuOpen(false);
      setComposerMenuOpen(false);
    }
  }, [screen]);

  const openUpdatesFromShell = () => {
    setLeftDrawerOpen(false);
    setHubAddMenuOpen(false);
    setChatTopMenuOpen(false);
    setComposerMenuOpen(false);
    if (screen === 'settings' && settingsPage === 'updates') {
      drawerNavigatedRef.current = false;
      return;
    }
    drawerNavigatedRef.current = true;
    if (screen === 'chat') {
      saveCurrentChatAnchor();
    }
    nav.push({ screen: 'settings', settingsPage: 'updates' });
  };
  const openUpdatesFromShellRef = useRef(openUpdatesFromShell);
  openUpdatesFromShellRef.current = openUpdatesFromShell;

  useEffect(() => {
    if (!active) return;
    const handleOpenUpdate = () => openUpdatesFromShellRef.current();
    window.addEventListener(CLIENT_UPDATE_OPEN_EVENT, handleOpenUpdate);
    return () => window.removeEventListener(CLIENT_UPDATE_OPEN_EVENT, handleOpenUpdate);
  }, [active]);
  // ---

  const keepHubMounted =
    screen === 'hub' ||
    screen === 'chat' ||
    screen === 'conversation' ||
    screen === 'dm' ||
    screen === 'group-create' ||
    screen === 'bot-profile' ||
    screen === 'bot-profile-manage' ||
    screen === 'bot-edit' ||
    screen === 'bot-avatar' ||
    screen === 'bot-soul' ||
    screen === 'bot-schedules' ||
    screen === 'bot-skills';

  return (
    <div
      className={`bot-hub-shell${screen === 'bot-screen' || screen === 'bot-browser' ? ' is-fullscreen-computer' : ''}`}
    >
      <Dialog
        open={leftDrawerOpen}
        onOpenChange={setLeftDrawerOpen}
        title="PiBot"
        drawer
        className="hub-navigation"
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (drawerNavigatedRef.current) {
            drawerNavigatedRef.current = false;
            return;
          }
          const savedTrigger = lastDrawerTriggerRef.current;
          const target =
            savedTrigger && savedTrigger.isConnected && !savedTrigger.closest('.hub-hidden')
              ? savedTrigger
              : screenRef.current === 'hub'
                ? navigationTriggerRef.current
                : null;
          requestAnimationFrame(() => {
            target?.focus();
          });
        }}
      >
        <nav className="hub-left-drawer-nav" aria-label={t('主导航', 'Main navigation')}>
          {([
            { screen: 'hub', label: t('对话', 'Chats'), Icon: MessageSquare },
            { screen: 'tasks', label: t('任务', 'Tasks'), Icon: ClipboardCheck },
            { screen: 'board', label: t('看板', 'Board'), Icon: LayoutDashboard },
            { screen: 'files', label: t('文件', 'Files'), Icon: FolderOpen },
          ] as const).map(item => (
            <button
              key={item.screen}
              type="button"
              className="hub-left-nav-btn"
              aria-current={screen === item.screen ? 'page' : undefined}
              onClick={() => navigateFromSidebar(item.screen)}
            >
              <item.Icon size={20} aria-hidden />
              <span>{item.label}</span>
              {item.screen === 'tasks' && globalTasks.waitingCount > 0 ? (
                <span className="hub-left-nav-badge">
                  {t(`${globalTasks.waitingCount} 待处理`, `${globalTasks.waitingCount} waiting`)}
                </span>
              ) : null}
            </button>
          ))}
        </nav>
        <footer className="hub-left-drawer-footer">
          <ShellUpdateBanner onOpenUpdates={openUpdatesFromShell} />
          <Button
            variant="ghost"
            fullWidth
            leadingIcon={<Settings size={20} />}
            className="hub-left-settings-btn"
            aria-current={screen === 'settings' ? 'page' : undefined}
            onClick={() => navigateFromSidebar('settings')}
          >
            {t('设置', 'Settings')}
          </Button>
        </footer>
      </Dialog>
      {/* ==================== SCREEN 1: MAIN HUB (15844.jpg + PanelLeft icon) ==================== */}
      {/* 聊天/资料/新建子页打开时保持 hub DOM（隐藏不卸载）：返回来源滚动位置不丢。
          用显式 class 而非 hidden 属性，避免 author CSS display 覆盖。 */}
      {screen === 'files' && (
        <main
          className={`grok-subpage grok-page-enter hub-files${anyDrawerOpen ? ' is-scaled' : ''}`}
          aria-label={t('中心文件库', 'Center Files')}
        >
          <header className="grok-subpage-topbar">
            <button
              type="button"
              className="grok-floating-circle-btn"
              onClick={openLeftDrawer}
              aria-label={t('打开侧边栏', 'Open sidebar')}
              aria-haspopup="dialog"
              aria-expanded={leftDrawerOpen}
            >
              <PanelLeft size={20} strokeWidth={2} aria-hidden="true" />
            </button>
            <h2 className="grok-subpage-header-title">{t('文件', 'Files')}</h2>
          </header>
          <div className="grok-subpage-scroll">
            <FilesPanel
              transport={effectiveFilesTransport}
              compact
              refreshKey={centerFilesVersion}
              // HostPage 已订阅 effectiveFilesTransport.subscribeInvalidation 并转发到 centerFilesVersion。
              subscribeInvalidation={false}
              unavailableMessage={
                inTauriUi
                  ? t('请先在设置中连接中心服务后再使用中心文件库。',
                      'Connect to a Center server in Settings to use the Center file library.')
                  : t('当前浏览器预览不支持原生文件库。', 'Native file library is unavailable in browser preview.')
              }
              onQuoteInChat={quoteFileInChat}
            />
          </div>
        </main>
      )}
      {screen === 'tasks' && (
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, height: '100%' }}>
          {taskBoardNotice && (
            <ErrorNotice error={taskBoardNotice} compact onDismiss={() => setTaskBoardNotice('')} />
          )}
          <TaskBoardView
            variant="mobile"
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
              const currentNav = nav.stackRef.current[nav.stackRef.current.length - 1];
              if (currentNav?.screen === 'tasks' && currentNav.taskId) {
                nav.replaceTop({ ...currentNav, taskId: null });
              }
            }}
            onCloseCreate={() => {
              if (globalTasks.createDraft.trim()) globalTasks.markDraftLeftUnpublished();
              setCreatingTask(false);
            }}
            onSelectTask={(taskId, openInEditMode) => {
              if (taskId === null) {
                closeActiveTaskDetail();
                return;
              }
              setTaskBoardNotice('');
              setCreatingTask(false);
              setActiveTaskId(taskId);
              setTaskInitialEditMode(Boolean(openInEditMode));
              const currentNav = nav.stackRef.current[nav.stackRef.current.length - 1];
              if (currentNav?.screen === 'tasks' && (currentNav.taskId ?? null) !== taskId) {
                nav.replaceTop({ ...currentNav, taskId });
              }
            }}
            onOpenMobileDrawer={openLeftDrawer}
            onJumpToChat={({ deviceId, botId, taskId, stepId }) => {
              const hasDeviceId = Boolean(deviceId && deviceId.trim());
              const targetBot = hasDeviceId
                ? (allBotItems.find((b) => !b.archivedAt && b.deviceId === deviceId && b.botId === botId) ??
                  allBotItems.find((b) => b.deviceId === deviceId && b.botId === botId))
                : (allBotItems.find((b) => !b.archivedAt && b.botId === botId) ??
                  allBotItems.find((b) => b.botId === botId));
              if (!targetBot) {
                setTaskBoardNotice(
                  hasDeviceId
                    ? t(`目标 Bot 不可用（设备 ${deviceId} · ${botId} 不在当前目录中）`, `Target bot unavailable (${deviceId} / ${botId} not found)`)
                    : t(`目标 Bot 不可用（${botId} 不在当前目录中）`, `Target bot unavailable (${botId} not found)`),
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
              setTaskReturnId(taskId);
              const currentNav = nav.stackRef.current[nav.stackRef.current.length - 1];
              if (currentNav?.screen === 'tasks' && currentNav.taskId !== taskId) {
                nav.replaceTop({ ...currentNav, taskId });
              }
              openBotChat(targetBot, 'tasks');
            }}
          />
        </div>
      )}
      {screen === 'board' && <BotBoard
        targets={boardTargets}
        board={board}
        loading={hubRefreshing || (!localBotsLoaded && localHost?.phase === 'running')}
        error={directoryError}
        hasUpdate={hasShellUpdate}
        onRetry={() => void triggerHubRefresh()}
        onOpenMobileDrawer={openLeftDrawer}
        onBack={() => nav.resetTo({ screen: 'hub' })}
        onOpenTask={(taskId) => {
          setActiveTaskId(taskId);
          setCreatingTask(false);
          setTaskInitialEditMode(false);
          nav.push({ screen: 'tasks', taskId });
        }}
        onOpen={target => {
          const bot = allBotItems.find(bot => botBoardKey(pinStorageScope, bot.deviceId, bot.botId) === target.key);
          if (bot) openBotChat(bot, 'board');
        }}
      />}
      {keepHubMounted && (
        <HubScreen
          visible={screen === 'hub'}
          anyDrawerOpen={anyDrawerOpen}
          leftDrawerOpen={leftDrawerOpen}
          navigationTriggerRef={navigationTriggerRef}
          onOpenLeftDrawer={openLeftDrawer}
          hasUpdate={hasShellUpdate}
          connectionPhase={connectionPhase}
          connectionDetail={connectionDetail}
          ipcReconnecting={shellConnPhase.ipcReconnecting}
          hubRefreshing={hubRefreshing}
          pullDistance={pullDistance}
          pullThreshold={PULL_THRESHOLD}
          hubAddMenuOpen={screen === 'hub' && hubAddMenuOpen}
          onToggleHubAddMenu={() => setHubAddMenuOpen(v => !v)}
          onCloseHubAddMenu={() => setHubAddMenuOpen(false)}
          onOpenCreateBot={openCreateBotPage}
          onOpenCreateGroup={openCreateGroupPage}
          hubScrollRef={hubScrollRef}
          onTouchStart={onHubScrollTouchStart}
          onTouchMove={onHubScrollTouchMove}
          onTouchEnd={onHubScrollTouchEnd}
          onTouchCancel={() => { pullTouchRef.current = null; setPullDistance(0); }}
          primaryBot={primaryBot}
          primaryPreset={primaryPreset}
          onOpenPrimaryCreate={() => {
            void (async () => {
              const snap = await ensureLocalHostRunning();
              const bots = snap?.phase === 'running' ? await syncLocalBots(snap) : [];
              if (!bots.some(b => b.isPrimary && !b.archivedAt)) {
                openCreateBotPage(true);
              }
            })();
          }}
          botIsOffline={botIsOffline}
          onOpenBotChat={bot => openBotChat(bot, 'hub')}
          onOpenContextMenu={setHubContextMenu}
          hubFilter={hubFilter}
          onChangeHubFilter={setHubFilter}
          chatPinsError={chatPins.error}
          actionError={action.error}
          onOpenCenterSettings={openCenterSettings}
          onTriggerRefresh={() => void triggerHubRefresh()}
          remoteConnected={remoteConnected}
          hasLocalHost={Boolean(localHost)}
          hasConfiguredCenter={hasConfiguredCenter}
          needsPairing={inTauriUi && centerConn.initialized && !centerConn.hasSavedCenter &&
            !centerConn.displayReady && !centerConn.connecting}
          botsHydrated={botsHydrated}
          roomConversationsHydrated={roomConversationsHydrated}
          roomConversationsError={roomConversationsError}
          directoryError={directoryError || (localDirectoryFailed ? t('本机 Bot 列表暂时无法加载', 'Local bot list unavailable') : '')}
          visibleHubItems={visibleHubItems}
          visiblePinnedKeys={visiblePinnedKeys}
          onReorderPinnedKeys={handleReorderPinnedKeys}
          unreadConversationKeys={unreadConversationKeys}
          knownBots={knownBots}
          onOpenScopeConversation={openScopeConversation}
          searchQuery={searchQuery}
          onChangeSearchQuery={setSearchQuery}
        />
      )}

      {/* ==================== SCREEN 2: BOT CHAT VIEW (15845.jpg) ==================== */}
      {/* C4: 只要导航栈中存在 chat 条目即保持 ChatScreen 挂载（隐藏不卸载），返回原 Bot 聊天不丢滚动状态。 */}
      {topmostChatEntry && chatScreenBot && (
        <ChatScreen
          key={scopeAccountKey}
          visible={screen === 'chat'}
          anyDrawerOpen={anyDrawerOpen}
          activeBot={chatScreenBot}
          activeChatScope={chatScreenScope}
          hasRemoteConfigured={hasRemoteConfigured}
          remoteConnected={remoteConnected}
          connectionPhase={connectionPhase}
          connectionDetail={connectionDetail}
          ipcReconnecting={shellConnPhase.ipcReconnecting}
          onRetryConnection={() => {
            if (centerRevoked) { openCenterSettings(); return; }
            chatRetryCount.current = 0;
            if (!chatLoadingScope.current && (chatScreenBot.hostKind === 'local' || chatTargetOnline)) setChatResumeEpoch(value => value + 1);
            if (!chatTargetOnline || !centerConn.ready || shellConnPhase.ipcReconnecting) void triggerHubRefresh();
          }}
          activeBotModelSummary={chatScreenModelSummary}
          coarsePointer={coarsePointer}
          inTauriUi={inTauriUi}
          collapseToolOutput={collapseToolOutput}
          hideToolOutput={hideToolOutput}
          collapseBotDm={collapseBotDm}
          botPanelConnected={botPanelConnected}
          toolScopeKey={toolScopeKey}
          action={action}
          chatTopMenuOpen={chatTopMenuOpen}
          onToggleChatTopMenu={() => setChatTopMenuOpen(v => !v)}
          onCloseChatTopMenu={() => setChatTopMenuOpen(false)}
          onBack={stepBackChatScreen}
          onOpenBotProfile={openBotProfile}
          onOpenBotDmList={openBotDmList}
          onSetPrimaryBot={bot => void handleSetPrimaryBot(bot)}
          onRequestArchiveBot={requestArchiveBot}
          onUnarchiveBot={bot => void handleUnarchiveBot(bot)}
          onRequestDeleteBot={requestDeleteBot}
          onOpenClearConfirm={() => setClearConfirmOpen(true)}
          chatSearchOpen={chatSearchOpen}
          chatSearchQuery={chatSearchQuery}
          chatSearchActive={chatSearchActive}
          onToggleChatSearch={() => setChatSearchOpen(v => !v)}
          onChangeChatSearchQuery={setChatSearchQuery}
          onCloseChatSearch={() => {
            setChatSearchOpen(false);
            setChatSearchQuery('');
          }}
          chatScrollRef={chatScrollRef}
          chatMessagesContentRef={chatMessagesContentRef}
          onMessagesScroll={() => {
            chatStick.handleScroll();
            const el = chatScrollRef.current;
            if (screen !== 'chat' || !el || el.clientHeight <= 0 || !chatTargetKey) return;
            if (pendingChatAnchorRestoreRef.current && !displayedChatTurns.length) return;
            pendingChatAnchorRestoreRef.current = null;
            if (chatStick.isStuckRef.current) {
              rememberChatValue(chatScrollAnchorsRef.current, chatTargetKey, { atBottom: true });
            } else {
              rememberChatValue(chatScrollAnchorsRef.current, chatTargetKey, {
                atBottom: false,
                scrollTop: el.scrollTop,
              });
            }
          }}
          chatHistoryLoading={!centerRevoked && chatHistoryLoading && (chatScreenBot.hostKind === 'local' || chatTargetOnline)}
          visibleTurns={chatScreenVisibleTurns}
          latestTurn={latestTurn}
          latestTurnHasError={latestTurnHasError}
          activeEditing={activeEditing}
          canEditHistoryTurn={canEditHistoryTurn}
          isBotBusy={isBotBusy}
          rawBotActivity={rawBotActivity}
          botActivity={botActivity}
          sendingOptimistic={sendingOptimistic}
          sendingReceipt={chatScreenSendingReceipt}
          displayGeneratingText={displayGeneratingText}
          displayLiveTool={displayLiveTool}
          displayLiveToolName={displayLiveToolName}
          activityFailure={activityFailure}
          effectiveFailureNotice={effectiveFailureNotice}
          activeTurnStartedAt={activeTurnStartedAt}
          slotFailure={slotFailure}
          effectiveChatLive={effectiveChatLive}
          chatPending={chatScreenPending}
          chatReceipt={chatScreenReceipt}
          receiptUserCancelled={receiptUserCancelled}
          submissionInCurrentEpoch={submissionInCurrentEpoch}
          chatTurnAdmission={chatTurnAdmission}
          chatStatusKind={chatStatusKind}
          chatAdmissionText={chatAdmissionText}
          chatLoadError={centerRevoked ? t('请重新连接中心', 'Reconnect to the center') : chatLoadError}
          clearNotice={clearNotice}
          showJump={!chatStick.isStuck && visibleTurns.length > 0}
          chatHasNewContent={chatHasNewContent}
          onJumpToLatest={() => {
            if (chatHasNewContent && proof?.lineage === activeBot?.lastReply?.lineage &&
                jumpToUnread(chatScrollRef.current, unreadAfter.get(activeReadKey))) {
              setChatHasNewContent(false);
            } else {
              jumpToLatestMessages();
            }
          }}
          onOpenLearnedSkills={() => {
            saveCurrentChatAnchor();
            nav.push({ screen: 'bot-skills', botKey: chatScreenBot.key });
          }}
          onOpenCenterSettings={openCenterSettings}
          turnAttachmentFetcher={
            chatScreenBot.hostKind === 'remote' && chatScreenBot.remoteIdentity && remoteClientRef.current
              ? remoteAttachmentFetcher(remoteClientRef.current.api, chatScreenBot.remoteIdentity, chatScreenBot.botId)
              : localAttachmentFetcher
          }
          onStartEditTurn={startEditingTurn}
          onOpenBubbleActions={setBubbleActionTurn}
          onSubmitQuestionnaire={submitQuestionnaire}
          onSubmitVaultUnlock={submitVaultUnlock}
          onRespondGoogleApproval={respondGoogleApproval}
          googleContext={mobileGoogleContext}
          onOpenBrowser={openBotBrowser}
          browserTakeoverHint={browserTakeoverHint}
          onRequestStop={stop.request}
          canStopBot={canStopBot}
          isStoppingBot={isStoppingBot}
          queueActionBusy={queueActionBusy}
          stopError={stopError}
          onClearStopError={() => setStopError('')}
          onRetryAdmission={requestId => void retryAdmission(requestId)}
          onRestoreFailedAdmission={requestId => void recallBotQueued([{ source: 'host', requestId }])}
          onStopBot={bot => {
            const scopeKey = scopeForBotRef.current(bot);
            const capturedSession = chatComposerSessionRef.current;
            setStopError('');
            requestStopBot(bot).then(
              () => { if (isSameChatComposerSession(scopeKey, capturedSession)) setStopError(''); },
              error => { if (isSameChatComposerSession(scopeKey, capturedSession)) setStopError(errorText(error)); },
            );
          }}
          taskScopeKey={taskScopeKey}
          taskActionFailures={taskActionFailures}
          retryingTaskActionKey={retryingTaskActionKey}
          onRetryTaskChatAction={failure => void retryTaskChatAction(failure)}
          onDismissTaskChatAction={dismissTaskChatAction}
          activeBotTaskContext={activeBotTaskContext}
          taskBotOptions={taskBotOptions}
          taskBannerBusy={taskBannerBusy}
          onOpenTaskDetail={(tid, openEdit) => {
            saveCurrentChatAnchor();
            setActiveTaskId(tid);
            setCreatingTask(false);
            setTaskInitialEditMode(Boolean(openEdit));
            nav.push({ screen: 'tasks', taskId: tid });
          }}
          onConfirmTaskPlanFromTurn={async tid => {
            const target = globalTasks.tasks.find(item => item.id === tid);
            await executeTaskChatAction({
              kind: 'confirm_plan',
              scopeKey: taskScopeKey,
              botKey: `${chatScreenBot.deviceId}:${chatScreenBot.botId}`,
              taskId: tid,
              taskTitle: target?.title ?? tid,
            });
          }}
          onAnswerTaskPromptFromTurn={async (tid, answer) => {
            const target = globalTasks.tasks.find(item => item.id === tid);
            await executeTaskChatAction({
              kind: 'answer_prompt',
              scopeKey: taskScopeKey,
              botKey: `${chatScreenBot.deviceId}:${chatScreenBot.botId}`,
              taskId: tid,
              taskTitle: target?.title ?? tid,
              answer,
            });
          }}
          onConfirmTaskPlanFromBanner={async (tid, expectedRevision) => {
            setTaskBannerBusy(true);
            try {
              const target = globalTasks.tasks.find(item => item.id === tid);
              await executeTaskChatAction(
                {
                  kind: 'confirm_plan',
                  scopeKey: taskScopeKey,
                  botKey: `${chatScreenBot.deviceId}:${chatScreenBot.botId}`,
                  taskId: tid,
                  taskTitle: target?.title ?? tid,
                },
                { expectedRevision, throwOnError: true },
              );
            } finally {
              setTaskBannerBusy(false);
            }
          }}
          onAnswerTaskPromptFromBanner={async (tid, answer, expectedRevision) => {
            setTaskBannerBusy(true);
            try {
              const target = globalTasks.tasks.find(item => item.id === tid);
              await executeTaskChatAction(
                {
                  kind: 'answer_prompt',
                  scopeKey: taskScopeKey,
                  botKey: `${chatScreenBot.deviceId}:${chatScreenBot.botId}`,
                  taskId: tid,
                  taskTitle: target?.title ?? tid,
                  answer,
                },
                { expectedRevision, throwOnError: true },
              );
            } finally {
              setTaskBannerBusy(false);
            }
          }}
          onClearJumpedTaskQuote={() => setJumpedTaskQuote(null)}
          onCycleWaitingTask={() => {
            const botKey = `${chatScreenBot.deviceId}:${chatScreenBot.botId}`;
            setJumpedTaskQuote(null);
            setWaitingTaskOffsetByBot(prev => ({ ...prev, [botKey]: (prev[botKey] ?? 0) + 1 }));
          }}
          filesTransport={effectiveFilesTransport}
          filesRefreshKey={centerFilesVersion}
          pendingFileQuote={pendingFileQuote?.memoryKey === chatTargetKey ? pendingFileQuote : null}
          onConsumedFileQuote={() => setPendingFileQuote(null)}
          onQuoteFileInChat={quoteFileInChat}
          offlineNotice={offlineNotice}
          onDismissOfflineNotice={() => setOfflineNotice(undefined)}
          onShowOfflineNotice={text => setOfflineNotice({ botKey: chatScreenBot.key, text })}
          remoteApi={remoteClientRef.current?.api ?? null}
          slashBusy={slashBusy}
          composerMenuOpen={composerMenuOpen}
          onToggleComposerMenu={() => setComposerMenuOpen(v => !v)}
          onCloseComposerMenu={() => setComposerMenuOpen(false)}
          onChangeEditTurn={patch => setEditingTurn(prev => (prev ? { ...prev, ...patch } : null))}
          onCancelEditTurn={() => setEditingTurn(null)}
          onSubmitEditedTurn={() => void submitEditedTurn()}
          onRunSlashCommand={runSlashCommand}
          remoteQueueEditorRef={remoteQueueEditorRef}
          onAbortRemote={async () => {
            await requestStopBot(chatScreenBot);
          }}
          onRemoteStarted={(requestId, text, attachmentIds, delivery, bodyParts) => {
            if (!chatScreenPendingSlot || !chatScreenOwnerKey) return;
            const existing = pendingByBot.current.get(chatScreenPendingSlot);
            const old = existing?.pending;
            const pending: ChatPending = old?.requestId === requestId && old.botKey === chatScreenOwnerKey ? old : {
              botKey: chatScreenOwnerKey, scopeKey: chatScreenScope, requestId, text,
              ...(bodyParts?.length ? { bodyParts } : {}),
              ...(attachmentIds?.length ? { attachments: attachmentIds } : {}),
              ...(delivery ? { delivery } : {}),
              phase: 'sending',
              submittedAt: Date.now(),
              afterEntryId: Math.max(maxHistoryEntryId(chatHistory), Number(effectiveChatLive?.lastEntryId) || 0, getCutoff(chatScreenBot.key, chatScreenScope)),
            };
            if (currentChatScope.current === chatScreenScope && currentChatPendingSlot.current === chatScreenPendingSlot) {
              chatSubmissionRef.current = pending;
            }
            updatePending(
              { pending, receipt: existing?.pending.requestId === requestId ? existing.receipt : undefined },
              chatScreenBot,
              false,
            );
          }}
          readRemoteRecoveryEntry={() =>
            chatScreenPendingSlot &&
            currentChatScope.current === chatScreenScope &&
            currentChatPendingSlot.current === chatScreenPendingSlot &&
            !deletingBots.current.has(chatScreenBot.key)
              ? pendingByBot.current.get(chatScreenPendingSlot)
              : undefined}
          onRemotePersist={requestId => {
            const entry = chatScreenPendingSlot ? pendingByBot.current.get(chatScreenPendingSlot) : undefined;
            return Boolean(
              chatScreenScope &&
              chatScreenPendingSlot &&
              entry?.pending.requestId === requestId &&
              entry.pending.botKey === chatScreenOwnerKey &&
              updatePending(entry, chatScreenBot),
            );
          }}
          onRemoteQueued={(requestId, pendingId) => {
            const entry = chatScreenPendingSlot ? pendingByBot.current.get(chatScreenPendingSlot) : undefined;
            if (entry?.pending.requestId === requestId && entry.pending.botKey === chatScreenOwnerKey) {
              updatePending({ ...entry, pending: { ...entry.pending, pendingId } }, chatScreenBot);
            }
          }}
          onRemoteAccepted={receipt => applySubmissionReceipt(chatScreenScope, chatScreenBot, receipt)}
          onRemoteUnconfirmed={requestId => {
            const entry = chatScreenPendingSlot ? pendingByBot.current.get(chatScreenPendingSlot) : undefined;
            if (entry?.pending.requestId === requestId && entry.pending.botKey === chatScreenOwnerKey && !entry.receipt) {
              updatePending({ ...entry, pending: { ...entry.pending, phase: 'recovering' } }, chatScreenBot);
            }
          }}
          onRemoteClearPending={requestId => removePending(chatScreenScope, chatScreenBot, requestId)}
          onForceScrollBottom={forceChatScrollBottom}
          pendingRemoteQuote={pendingRemoteQuote}
          onConsumedRemoteQuote={() => setPendingRemoteQuote(null)}
          onTaskMessageSent={(rawText, capturedTaskContext) => {
            if (!rawText) return;
            handleTaskMessageAccepted(
              capturedTaskContext?.linkedTask ?? activeBotLinkedTask,
              rawText,
              {
                deviceId: capturedTaskContext?.deviceId ?? chatScreenBot.deviceId,
                botId: capturedTaskContext?.botId ?? chatScreenBot.botId,
                role: capturedTaskContext?.botRole ?? chatScreenBot.role,
              },
              capturedTaskContext?.scopeKey ?? taskScopeKey,
            );
          }}
          slash={slash}
          composerImageError={composerImageError}
          onDismissComposerImageError={() => setComposerImageError('')}
          imageUploading={imageUploading}
          onPickLocalImages={pickLocalImages}
          localQueuedStripItems={localQueuedStripItems}
          canSteerLocal={canSteerLocal}
          onRecallLocalQueuedItem={(item, mergeIntoDraft) => void recallBotQueued([item], mergeIntoDraft)}
          onRecallAllLocalQueued={snapshot => void recallBotQueued(snapshot)}
          onSteerLocalQueuedItem={item => void steerLocalQueuedItem(item)}
          editSubmitting={editSubmitting}
          effectiveLocalDraft={effectiveLocalDraft}
          effectiveLocalBodyParts={effectiveLocalBodyParts}
          effectiveLocalAttachments={effectiveLocalAttachments}
          localAttachmentFetcher={localAttachmentFetcher}
          onRemoveLocalAttachment={index => {
            if (activeEditing) {
              setEditingTurn(prev => (prev ? { ...prev, attachments: prev.attachments.filter((_, i) => i !== index) } : null));
            } else {
              const next = chatDraftAttachmentsRef.current.filter((_, i) => i !== index);
              chatDraftAttachmentsRef.current = next;
              setChatDraftAttachments(next);
            }
          }}
          onChangeLocalBodyParts={(nextParts, plainText) => {
            if (!activeEditing && sendingReceipt) return;
            if (activeEditing) {
              setEditingTurn(prev =>
                prev
                  ? {
                      ...prev,
                      text: plainText,
                      bodyParts: hasCenterFileRefs(nextParts) ? nextParts : undefined,
                    }
                  : null,
              );
            } else {
              chatDraftRef.current = plainText;
              chatDraftBodyPartsRef.current = nextParts;
              setChatDraft(plainText);
              setChatDraftBodyParts(nextParts);
            }
          }}
          composerEditorRef={composerEditorRef}
          localDraftSessionKey={localDraftSessionKey}
          voiceCapturing={voiceCapturing}
          voicePartialText={voicePartialText}
          voiceLevel={voiceLevel}
          onToggleVoiceCapture={() =>
            action.run(async () => {
              if (voiceCapturing) {
                const finishedRequestId = voiceCapturing.requestId;
                try {
                  await BotHost.finishVoice();
                } finally {
                  if (voiceCapturingRef.current?.requestId === finishedRequestId) {
                    updateVoiceCapturing(undefined);
                    setVoicePartialText('');
                    setVoiceLevel(0);
                  }
                }
              } else {
                if (chatScreenBot.hostKind !== 'local' || chatScreenSendingReceipt) return;
                const capturedScope = chatScreenScope;
                const capturedBotKey = chatScreenBot.key;
                const capturedSession = chatComposerSessionRef.current;
                const submission = {
                  botKey: capturedBotKey, voiceBotId: chatScreenBot.botId,
                  requestId: uuid(),
                  afterEntryId: Math.max(
                    maxHistoryEntryId(chatHistory),
                    Number(effectiveChatLive?.lastEntryId) || 0,
                    getCutoff(chatScreenBot.key, chatScreenScope),
                  ),
                };
                chatSubmissionRef.current = submission;
                setChatReceipt(undefined);
                const snap = await ensureLocalHostRunning();
                if (
                  !snap ||
                  snap.phase !== 'running' ||
                  chatSubmissionRef.current !== submission ||
                  !isSameChatComposerSession(capturedScope, capturedSession)
                ) {
                  return;
                }
                const targetBotId = chatScreenBot.botId;
                const cap = { botId: targetBotId, requestId: submission.requestId };
                setVoicePartialText('');
                setVoiceLevel(0);
                updateVoiceCapturing({ ...cap, botKey: capturedBotKey, session: capturedSession, scopeKey: capturedScope });
                try {
                  await BotHost.startVoice(cap);
                  // A session reset already cancels its own recording. A late start acknowledgement
                  // must not issue a second, unscoped cancel against a newer capture.
                } catch (err) {
                  if (voiceCapturingRef.current?.requestId === cap.requestId) {
                    updateVoiceCapturing(undefined);
                    setVoicePartialText('');
                    setVoiceLevel(0);
                  }
                  if (isSameChatComposerSession(capturedScope, capturedSession)) throw err;
                }
              }
            })
          }
          isPreLlmChat={isPreLlmChat}
          isStoppingChat={isStoppingChat}
          isLlmRunningChat={isLlmRunningChat}
          showComposerStop={showComposerStop}
          isDeletingActiveBot={deletingBots.current.has(chatScreenBot.key)}
          onSendMessage={delivery => void sendMessage(delivery)}
          contextStatus={contextStatus}
          contextStatusLoading={contextStatusLoading}
          onRefreshContextStatus={refreshContextStatus}
          contextPopoverOpen={chatContextPopoverOpen}
          onContextPopoverOpenChange={setChatContextPopoverOpen}
          connectedToCenter={connectedToCenter}
          modelBrokerIdentity={chatModelBrokerIdentity}
          modelTargetDeviceId={chatModelTargetDeviceId || undefined}
          modelPopoverOpen={chatModelPopoverOpen}
          onModelPopoverOpenChange={setChatModelPopoverOpen}
          onOpenChatModel={handleOpenChatModel}
          onOpenChatContext={handleOpenChatContext}
          onOpenModelSettings={openChatModelSettings}
          onModelSwitched={handleChatModelSwitched}
          activeQuote={activeQuote}
          onSetActiveQuote={updateActiveQuote}
          localPastedTexts={localPastedTexts}
          onAddLocalPastedText={addLocalPastedText}
          onRemoveLocalPastedText={removeLocalPastedText}
        />
      )}

      {/* ==================== SCREEN 3: BOT PROFILE VIEW (15867.jpg) ==================== */}
      {screen === 'bot-profile' && activeBot && (() => {
        const canOpenRemoteBotConfig = Boolean(
          getOrCreateRemoteClient &&
          remoteConnected &&
          remoteIdentity &&
          (activeBot.hostKind !== 'local' || localHost?.deviceId),
        );
        return (
          <BotProfileScreen
            activeBot={activeBot}
            editName={editName}
            onChangeEditName={setEditName}
            editSubtitle={editSubtitle}
            onChangeEditSubtitle={setEditSubtitle}
            profileError={editSaveErrors.profile}
            onDismissProfileError={() => setEditSaveErrors(errors => ({ ...errors, profile: '' }))}
            actionBusy={action.busy}
            canOpenRemoteBotConfig={canOpenRemoteBotConfig}
            connectedToCenter={connectedToCenter}
            activeBotModelSummary={activeBotModelSummary}
            scheduleCount={botMetaMap[activeBot.key]?.scheduleCount ?? 0}
            isBotBusy={isBotBusy}
            profileManageTriggerRef={profileManageTrigger}
            onBack={closeBotProfile}
            onSave={() => void handleSaveBotEdit('profile')}
            onOpenAvatarPicker={openAvatarPicker}
            onOpenBotDms={() => openBotDmList(activeBot)}
            onOpenModelSettings={() => (canOpenRemoteBotConfig ? openModelPickerSheet('model') : openCenterSettings())}
            onOpenSoul={() => {
              if (!botSoul || botSoulKey !== activeBot.key || botSoulError) {
                void loadBotSoul(activeBot);
              }
              nav.push({ screen: 'bot-soul', botKey: activeBot.key });
            }}
            onOpenSkills={() => nav.push({ screen: 'bot-skills', botKey: activeBot.key })}
            onOpenCapabilities={() => (canOpenRemoteBotConfig ? openModelPickerSheet('capabilities') : openCenterSettings())}
            onOpenSchedules={() => openBotSchedules(activeBot)}
            onOpenVault={() => setVaultTargetKey(botPanelIdentityKey)}
            onOpenComputer={() => {
              captureFullscreenTriggerFocus('bot-screen');
              nav.push({ screen: 'bot-screen', botKey: activeBot.key });
            }}
            onOpenBrowser={openBotBrowser}
            onOpenManage={() => nav.push({ screen: 'bot-profile-manage', botKey: activeBot.key })}
          />
        );
      })()}

      {screen === 'bot-profile-manage' && activeBot && (
        <BotProfileManageScreen
          activeBot={activeBot}
          connectedToCenter={connectedToCenter}
          editCwd={editCwd}
          editCwdBaseline={editCwdBaseline}
          editCwdRevision={editCwdRevision}
          editCwdError={editCwdError}
          editCwdSaved={editCwdSaved}
          cwdSaveError={editSaveErrors.cwd}
          onChangeEditCwd={val => {
            editCwdDirtyRef.current = true;
            setEditCwd(val);
            setEditCwdSaved(false);
          }}
          onDiscardEditCwd={() => {
            editCwdDirtyRef.current = false;
            setEditCwd(editCwdBaseline);
            setEditSaveErrors(errors => ({ ...errors, cwd: '' }));
          }}
          onReloadEditCwd={() => void loadEditCwd(activeBot)}
          onSaveEditCwd={() => void handleSaveBotEdit('cwd')}
          onDismissCwdSaveError={() => setEditSaveErrors(errors => ({ ...errors, cwd: '' }))}
          onOpenCenterSettings={openCenterSettings}
          action={action}
          onBack={backFromProfileManage}
          onSetPrimary={bot => void handleSetPrimaryBot(bot)}
          onRequestArchive={requestArchiveBot}
          onUnarchive={bot => void handleUnarchiveBot(bot)}
          onRequestDelete={requestDeleteBot}
        />
      )}

      {/* ==================== SCREEN 3B: FULL-SCREEN COMPUTER VIEW (15859.jpg) ==================== */}
      {screen === 'bot-screen' && activeBot && (
        <BotScreenPanel
          key={showerPreviewKey}
          botId={activeBot.botId}
          botName={activeBot.role}
          hostLabel={activeBot.hostKind === 'remote' ? `${t('远程', 'Remote')} · ${activeBot.hostLabel}` : activeBot.hostLabel}
          avatarPreset={resolveBotAvatarPreset(botAvatarKey(activeBot), activeBot.role, activeBot.isPrimary)}
          isPrimary={activeBot.isPrimary}
          hostKind={activeBot.hostKind}
          open={screen === 'bot-screen'}
          onBack={() => {
            if (!popScreen()) nav.resetTo({ screen: 'bot-profile', botKey: activeBot.key });
          }}
          showerTarget={showerTarget}
          showerCall={showerCall}
          showerConnected={showerConnected}
          onInterrupt={async () => {
            if (activeBot.hostKind === 'local') {
              await BotHost.call({ method: 'abort', params: { botId: activeBot.botId } });
            }
          }}
        />
      )}

      {/* ==================== SCREEN 3C: FULL-SCREEN BOT BROWSER VIEW ==================== */}
      {screen === 'bot-browser' && activeBot && (
        <div className="gws-mobile-browser-screen">
          <BotBrowserPanel
            key={JSON.stringify([showerPreviewKey, browserRelayIdentity, 'browser'])}
            botId={activeBot.botId}
            deviceId={activeBot.deviceId}
            botName={activeBot.role}
            mode="fullscreen"
            connected={botPanelConnected}
            request={callBrowser}
            subscribeFrames={subscribeBrowserFrames}
            nativePresenter={androidNativePresenter}
            onClose={() => {
              if (!popScreen()) nav.resetTo({ screen: 'chat', botKey: activeBot.key });
            }}
          />
        </div>
      )}

      {/* ==================== SCREEN 4: CREATE BOT VIEW (15847.jpg) ==================== */}
      {screen === 'bot-edit' && (
        <CreateBotScreen
          mustCreatePrimaryBot={mustCreatePrimaryBot}
          editMakePrimary={editMakePrimary}
          onChangeMakePrimary={setEditMakePrimary}
          editName={editName}
          onChangeName={setEditName}
          editSubtitle={editSubtitle}
          onChangeSubtitle={setEditSubtitle}
          editCwd={editCwd}
          onChangeCwd={val => {
            editCwdDirtyRef.current = true;
            setEditCwd(val);
          }}
          editTargetHost={editTargetHost}
          onChangeTargetHost={val => {
            setEditTargetHost(val);
            editCwdDirtyRef.current = false;
            setEditCwd('');
          }}
          editAvatarPreset={editAvatarPreset}
          editModelRef={editModelRef}
          onChangeModelRef={setEditModelRef}
          createAttempt={createAttempt}
          otherCreateProfile={false}
          offlineCreateTargets={offlineCreateTargets}
          onReconcileCreateAttempt={reconcileCreateAttempt}
          onClearCreateAttempt={() => { if (!action.busy && createOwner && createAttempt) changeCreate(createOwner, createAttempt.requestId, null); }}
          hasRemoteConfigured={hasRemoteConfigured}
          localDeviceId={localHost?.deviceId}
          remoteDevices={remoteDevices}
          remoteConnected={remoteConnected}
          createModelPicker={createModelPicker}
          createModelLoading={createModelLoading}
          botPresets={remoteConnected && remoteIdentity && remoteClientRef.current ? centerBotPresets : []}
          selectedPresetId={selectedCreatePresetId}
          onSelectPreset={handleSelectCreatePreset}
          action={action}
          primaryBackNotice={primaryBackNotice}
          onDismissPrimaryBackNotice={() => setPrimaryBackNotice(null)}
          onBack={() => {
            if (!popScreen()) nav.resetTo({ screen: 'hub' });
          }}
          onSave={() => void handleSaveBotEdit()}
          onOpenAvatarPicker={openAvatarPicker}
        />
      )}

      {/* ==================== SCREEN 4B: CREATE GROUP CHAT VIEW ==================== */}
      {screen === 'group-create' && (
        <CreateGroupScreen
          allBotItems={allBotItems}
          groupTitle={groupTitle}
          onChangeGroupTitle={val => {
            setGroupCreateError('');
            setGroupTitle(val);
          }}
          groupMembers={groupMembers}
          groupSearchQuery={groupSearchQuery}
          onChangeGroupSearchQuery={setGroupSearchQuery}
          groupCreating={groupCreating}
          groupCreateError={groupCreateError}
          onDismissGroupCreateError={() => setGroupCreateError('')}
          groupCreateAttempt={groupCreateAttempt}
          onDiscardGroupCreateAttempt={discardGroupCreateAttempt}
          onToggleGroupMember={handleToggleGroupMember}
          botIsOffline={botIsOffline}
          onBack={() => {
            if (!popScreen()) nav.resetTo({ screen: 'hub' });
          }}
          onCreateGroup={() => void handleCreateGroup()}
          onOpenCreateBot={() => openCreateBotPage(false)}
        />
      )}

      {/* ==================== SCREEN 5: AVATAR PICKER VIEW (15848.jpg) ==================== */}
      {screen === 'bot-avatar' && (() => {
        const currentNav = nav.current;
        const targetBotKey = currentNav.botKey === null ? null : (currentNav.botKey ?? activeBotKey);
        const draftKey = targetBotKey ?? CREATE_AVATAR_DRAFT_KEY;
        const expectedNavBotKey = currentNav.botKey ?? null;
        const targetBot = targetBotKey
          ? (allBotItems.find(b => b.key === targetBotKey) ?? (activeBot?.key === targetBotKey ? activeBot : null))
          : null;
        const fallbackAvatar: BotAvatar = targetBot
          ? resolveBotAvatarPreset(botAvatarKey(targetBot), targetBot.role, targetBot.isPrimary)
          : editAvatarPreset;
        const currentDraftAvatar: BotAvatar = draftAvatarsByBot[draftKey] ?? fallbackAvatar;
        const rawAvatarTab = avatarTabByBot[draftKey] as string | undefined;
        const currentAvatarTab: 'shape' | 'eyes' | 'mouth' =
          rawAvatarTab === 'shape' || rawAvatarTab === 'eyes' || rawAvatarTab === 'mouth'
            ? rawAvatarTab
            : rawAvatarTab === 'expression'
              ? 'eyes'
              : 'shape';
        return (
          <BotAvatarScreen
            activeBot={targetBot}
            avatarTab={currentAvatarTab}
            onChangeAvatarTab={tab => {
              setAvatarTabByBot(prev => ({ ...prev, [draftKey]: tab }));
            }}
            draftAvatar={currentDraftAvatar}
            setDraftAvatar={updater => {
              setDraftAvatarsByBot(prev => {
                const base = prev[draftKey] ?? fallbackAvatar;
                const next = typeof updater === 'function' ? updater(base) : updater;
                return { ...prev, [draftKey]: next };
              });
            }}
            action={action}
            onBack={() => {
              if (!popScreen()) nav.resetTo({ screen: 'hub' });
            }}
            onDone={() =>
              void action.run(async () => {
                const avatarToSave: BotAvatar = { ...currentDraftAvatar };
                if (nav.previous?.screen === 'bot-profile' && targetBot) {
                  await saveAvatar(targetBot, avatarToSave);
                }
                if (!targetBotKey || activeBot?.key === targetBotKey) {
                  setEditAvatarPreset(avatarToSave);
                }
                setDraftAvatarsByBot(prev => {
                  if (!(draftKey in prev)) return prev;
                  const next = { ...prev };
                  delete next[draftKey];
                  return next;
                });
                setAvatarTabByBot(prev => {
                  if (!(draftKey in prev)) return prev;
                  const next = { ...prev };
                  delete next[draftKey];
                  return next;
                });
                const latestNav = nav.stackRef.current[nav.stackRef.current.length - 1];
                if (latestNav?.screen === 'bot-avatar' && (latestNav.botKey ?? null) === expectedNavBotKey) {
                  if (!popScreen()) nav.resetTo({ screen: 'hub' });
                }
              })
            }
          />
        );
      })()}

      {/* ==================== SCREEN 6: SOUL DOCUMENT EDITOR (SOUL.md) ==================== */}
      {screen === 'bot-soul' && (() => {
        const soulBaseline =
          editMode === 'create'
            ? editInitialSoul
            : botSoul && activeBot && botSoulKey === activeBot.key
              ? botSoul.text
              : '';
        return (
          <BotSoulScreen
            activeBot={activeBot}
            soulDraft={soulDraft}
            setSoulDraft={setSoulDraft}
            soulBaseline={soulBaseline}
            soulDirty={soulDirty}
            setSoulDirty={setSoulDirty}
            soulSaved={soulSaved}
            soulDraftBytes={soulDraftBytes}
            soulByteRatio={soulByteRatio}
            soulLoading={botSoulLoading}
            soulError={botSoulError}
            botPresets={remoteConnected && remoteIdentity && remoteClientRef.current ? centerBotPresets : []}
            onRetryLoad={() => {
              if (activeBot) void loadBotSoul(activeBot);
            }}
            action={action}
            onBack={() => {
              if (!popScreen()) nav.resetTo({ screen: 'hub' });
            }}
            onDiscardAndBack={() => {
              setSoulDraft(soulBaseline);
              setSoulDirty(false);
              action.setError('');
              if (!popScreen()) nav.resetTo({ screen: 'hub' });
            }}
            onSave={() => void handleSaveSoul()}
            onReload={bot => void loadBotSoul(bot)}
          />
        );
      })()}

      {/* ==================== SCREEN 7B: BOT SCHEDULED TASKS ==================== */}
      {screen === 'bot-schedules' && activeBot && (
        <BotSchedulesScreen
          activeBot={activeBot}
          botDisplayName={botMetaMap[activeBot.key]?.customName || activeBot.role}
          botScheduleState={botScheduleState}
          scheduleTasks={scheduleTasks}
          scheduleError={scheduleError}
          schedulesLoading={botSchedulesLoading}
          schedulesLoadError={botSchedulesLoadError}
          onRetryLoad={() => void loadBotSchedules(activeBot)}
          scheduleOffline={scheduleOffline}
          scheduleFilter={scheduleFilter}
          onChangeScheduleFilter={setScheduleFilter}
          scheduleEditing={scheduleEditing}
          scheduleDirty={scheduleDraftDirty}
          onCancelEditing={closeScheduleEditor}
          scheduleDraft={scheduleDraft}
          scheduleDraftBaseline={scheduleDraftBaseline}
          setScheduleDraft={setScheduleDraft}
          scheduleCustomWeekdays={scheduleCustomWeekdays}
          setScheduleCustomWeekdays={setScheduleCustomWeekdays}
          scheduleDeleteTarget={scheduleDeleteTarget}
          setScheduleDeleteTarget={setScheduleDeleteTarget}
          scheduleOpeningId={scheduleOpeningId}
          scheduleDetailError={scheduleDetailError}
          onDismissScheduleDetailError={() => setScheduleDetail(prev => (prev?.error ? null : prev))}
          action={action}
          onBack={() => {
            if (!popScreen()) nav.resetTo({ screen: 'hub' });
          }}
          onOpenCreate={openScheduleCreate}
          onOpenEdit={openScheduleEdit}
          onSaveSchedule={() => void handleSaveSchedule()}
          onToggleSchedule={(task, next) => void handleToggleSchedule(task, next)}
          onDeleteSchedule={task => void handleDeleteSchedule(task)}
          onRequestExactAlarm={() => void handleRequestExactAlarm()}
        />
      )}

      {(screen === 'conversation' || screen === 'dm' || screen === 'pending') && (
        <ScopesSubpageScreen
          mode={screen}
          active={active}
          scopeConversationTarget={scopeConversationTarget}
          scopeConversationSources={scopeConversationSources}
          localScopeApi={localScopeApi}
          resolveRoomApi={resolveRoomApi}
          resolveMemberApi={resolveMemberApi}
          roomMemberCandidates={roomMemberCandidates}
          knownBots={knownBots}
          onMarkRoomHistoryViewed={markRoomHistoryViewed}
          onDmRows={onDmRows}
          dmUnread={unreadConversationKeys}
          roomSettingsOpen={roomSettingsOpen}
          onRoomSettingsOpenChange={setRoomSettingsOpen}
          onRoomDeleted={deletedScopeId => {
            unconfirmedRoomDeletesRef.current.delete(deletedScopeId);
            chatPins.removePin(roomPinKey(deletedScopeId));
            markRoomConversationDeletedRef.current(deletedScopeId);
            setRoomSettingsOpen(false);
            setScopeConversationTarget(null);
            if (!popScreen()) nav.resetTo({ screen: 'hub' });
            refreshRoomConversationsRef.current();
          }}
          onOpenScopeLink={openScopeLink}
          onBackFromConversation={() => {
            setRoomSettingsOpen(false);
            if (!popScreen()) nav.resetTo({ screen: 'hub' });
          }}
          onOpenBot={handleOpenBot}
          dmTarget={dmTarget}
          dmSelectedScopeId={dmSelectedScopeId}
          onSelectDmScope={setDmSelectedScopeId}
          onBackFromDm={() => {
            if (!popScreen()) nav.resetTo({ screen: 'hub' });
          }}
          onBackFromPending={() => {
            if (!popScreen()) nav.resetTo({ screen: 'settings', settingsPage: 'overview' });
          }}
          remoteApi={remoteClientRef.current?.api ?? null}
          remoteIdentity={remoteIdentity}
          remoteConnected={remoteConnected}
          remoteDevices={remoteDevices}
          allBotItems={allBotItems}
          roomConversations={roomConversations}
          onOpenCenterSettings={openCenterSettings}
        />
      )}

      {/* ==================== SCREEN 8: SETTINGS VIEW ==================== */}
      {screen === 'settings' && (
        <HubSettingsView
          page={settingsPage}
          onOpenPage={nextPage => {
            if (nextPage === 'overview') nav.resetTo({ screen: 'settings', settingsPage: 'overview' });
            else nav.push({ screen: 'settings', settingsPage: nextPage });
          }}
          onBack={backFromSettings}
          onOpenDrawer={openLeftDrawer}
          drawerOpen={leftDrawerOpen}
          ensureRemoteApi={ensureRemoteApi}
          remoteProfiles={remoteProfiles}
          remoteIdentity={remoteIdentity}
          remoteConnected={remoteConnected}
          remoteDevices={remoteDevices}
          directoryReadFailed={directoryReadFailed}
          directoryCurrent={!directoryReadFailed && remoteConnected && remoteIdentity !== null &&
            remoteDirectory.identity?.generation === remoteIdentity.generation &&
            remoteDirectory.identity.profileId === remoteIdentity.profileId}
          localDeviceId={localHost?.deviceId}
          onRemoteDevices={(devices, identity) => setRemoteDirectory({ devices, identity, failedGeneration: null })}
          onRemoteUpdated={syncRemoteBots}
          archivedCount={archivedBots.length}
          onOpenArchivedBots={() => nav.push({ screen: 'archived-bots' })}
          onOpenPending={() => nav.push({ screen: 'pending' })}
          onOpenCenterAdmin={tab => openInAppCenterAdmin(tab ?? 'providers')}
          onOpenSystemSettings={onOpenSystemSettings}
        />
      )}

      {/* ==================== SCREEN 8A: IN-APP CENTER ADMIN VIEW ==================== */}
      {screen === 'settings-center-admin' && (
        <SettingsCenterAdminScreen
          transport={mobileCenterTransport}
          filesTransport={effectiveFilesTransport}
          initialTab={centerAdminTab}
          onBack={closeInAppCenterAdmin}
          onOpenCenterSettings={openCenterSettings}
          onQuoteFileInChat={quoteFileInChat}
          onConfigureBot={(deviceId, botId) => {
            const target = allBotItems.find(item =>
              item.botId === botId &&
              (item.hostKind === 'local'
                ? (localHost?.deviceId === deviceId || item.deviceId === deviceId)
                : item.hostId === deviceId),
            );
            if (target) openBotProfile(target);
          }}
          onStartGoogleSetupWizard={() => openInAppCenterAdmin('google')}
        />
      )}

      {/* ==================== SCREEN 8C: BOT SKILLS FULL-SCREEN VIEW ==================== */}
      {screen === 'bot-skills' && activeBot && (
        <BotSkillsScreen
          activeBot={activeBot}
          activeCenter={activeCenter}
          localDeviceId={localHost?.deviceId}
          remoteConnected={remoteConnected}
          remoteIdentity={remoteIdentity}
          remoteApi={remoteClientRef.current?.api ?? null}
          botPanelIdentityKey={botPanelIdentityKey}
          botPanelConnected={botPanelConnected}
          callSkillReview={callSkillReview}
          onBack={() => {
            if (!popScreen()) {
              nav.resetTo({ screen: 'hub' });
              refreshDirectoryAfterConfig();
            }
          }}
          onOpenCenterSettings={openCenterSettings}
        />
      )}

      {/* ==================== SCREEN 8B: ARCHIVED BOTS LIST VIEW ==================== */}
      {screen === 'archived-bots' && (
        <ArchivedBotsScreen
          archivedBots={archivedBots}
          hasRemoteConfigured={hasRemoteConfigured}
          action={action}
          loading={!botsHydrated}
          onBack={() => {
            if (!popScreen()) nav.resetTo({ screen: 'settings', settingsPage: 'overview' });
          }}
          onOpenBotChat={item => openBotChat(item, 'archived-bots')}
          onOpenContextMenu={setHubContextMenu}
          onUnarchive={item => void handleUnarchiveBot(item)}
          onRequestDelete={requestDeleteBot}
        />
      )}

      {modelTarget && modelTarget.account === scopeAccountKey && activeBot?.key === modelTarget.botKey && activeBot.botId === modelTarget.botId &&
        (activeBot.hostKind === 'local' ? confirmedLocalId : activeBot.hostId) === modelTarget.identity.targetDeviceId &&
        (screen === 'chat' || screen === 'bot-profile' || screen === 'bot-profile-manage' || (screen === 'bot-edit' && editMode === 'edit')) &&
        (!modelIdentity ? (
          <SettingsSheet title={modelTarget.tab === 'model' ? t('模型设置', 'Model') : t('能力', 'Capabilities')} onClose={closeModelTarget}>
            <p role="status">{t('连接中断，正在恢复…', 'Connection interrupted; recovering…')}</p>
          </SettingsSheet>
        ) : modelTarget.tab === 'capabilities' ? (
          <CapabilitiesPage
            key={`${modelTarget.center}|${modelTarget.botKey}|${modelIdentity.generation}|capabilities`}
            api={modelTarget.api}
            identity={modelIdentity}
            deviceId={modelTarget.identity.targetDeviceId}
            botId={modelTarget.botId}
            botName={activeBot.role}
            mode="tools"
            onOpenBrowser={() => {
              setModelTarget(null);
              openBotBrowser();
            }}
            onOpenCenterAdmin={(tab = 'capabilities') => {
              setModelTarget(null);
              openInAppCenterAdmin(tab);
            }}
            onClose={closeModelTarget}
          />
        ) : (
          <MobileModelSettingsHost
            key={`${modelTarget.center}|${modelTarget.botKey}|model`}
            api={modelTarget.api}
            identity={modelIdentity}
            botId={modelTarget.botId}
            onOpenCenterAdmin={() => {
              setModelTarget(null);
              openInAppCenterAdmin('providers');
            }}
            onClose={closeModelTarget}
          />
        ))}

      {vaultTargetKey === botPanelIdentityKey && activeBot && screen === 'bot-profile' ? (
        <SettingsSheet title={t('密码凭据', 'Password Vault')} onClose={() => setVaultTargetKey(null)}>
          <VaultPanel
            identityKey={botPanelIdentityKey}
            botId={activeBot.botId}
            deviceId={activeBot.deviceId}
            hostLabel={`${activeBot.hostLabel} (${activeBot.deviceId})`}
            connected={botPanelConnected}
            call={callVault}
            onOpenGlobalVault={() => {
              setVaultTargetKey(null);
              openInAppCenterAdmin('vault');
            }}
          />
        </SettingsSheet>
      ) : null}

      {/* Hub 群聊 / Bot 长按·右键·键盘上下文菜单 */}
      <ConversationContextMenu
        position={hubContextMenu ? { x: hubContextMenu.x, y: hubContextMenu.y } : null}
        onClose={() => setHubContextMenu(null)}
        items={
          hubContextMenu?.room
            ? (() => {
                const room = hubContextMenu.room;
                const pKey = roomPinKey(room.scope.scope.scopeId);
                const pinned = chatPins.isPinned(pKey);
                return [
                  {
                    key: 'room-details',
                    label: t('查看群详情', 'Group Details'),
                    icon: <Users size={16} />,
                    onSelect: () => openScopeConversation(room, true),
                  },
                  {
                    key: 'room-pin',
                    label: pinned ? t('取消置顶', 'Unpin') : t('置顶', 'Pin'),
                    icon: pinned ? <PinOff size={16} /> : <Pin size={16} />,
                    onSelect: () => chatPins.togglePin(pKey),
                  },
                  {
                    key: 'room-delete',
                    label: t('解散并删除群聊', 'Disband & Delete Group'),
                    icon: <Trash2 size={16} />,
                    danger: true,
                    onSelect: () => openRoomDeleteConfirm(room),
                  },
                ];
              })()
            : hubContextMenu?.bot
              ? (() => {
                  const bot = hubContextMenu.bot;
                  if (bot.archivedAt) {
                    return [
                      {
                        key: 'bot-history',
                        label: t('查看只读历史', 'Read-only History'),
                        icon: <Clock size={16} />,
                        onSelect: () => openBotChat(bot, 'archived-bots'),
                      },
                      {
                        key: 'bot-profile',
                        label: t('查看资料', 'View Profile'),
                        icon: <User size={16} />,
                        onSelect: () => openBotProfile(bot),
                      },
                      {
                        key: 'bot-dm',
                        label: t('查看 Bot 私聊', 'View Bot DMs'),
                        icon: <MessageSquare size={16} />,
                        onSelect: () => openBotDmList(bot),
                      },
                      {
                        key: 'bot-unarchive',
                        label: t('恢复 Bot', 'Restore Bot'),
                        icon: <RotateCcw size={16} />,
                        onSelect: () => void handleUnarchiveBot(bot),
                      },
                      ...(!bot.isPrimary
                        ? [
                            {
                              key: 'bot-delete',
                              label: t('永久删除 Bot', 'Permanently Delete Bot'),
                              icon: <Trash2 size={16} />,
                              danger: true,
                              onSelect: () => requestDeleteBot(bot),
                            },
                          ]
                        : []),
                    ];
                  }
                  const canPin = bot.key !== primaryBot?.key;
                  const canArchiveOrDelete = !bot.isPrimary;
                  const pKey = botPinKey(bot);
                  const pinned = chatPins.isPinned(pKey);
                  return [
                    {
                      key: 'bot-profile',
                      label: t('查看资料', 'View Profile'),
                      icon: <User size={16} />,
                      onSelect: () => openBotProfile(bot),
                    },
                    ...(canPin
                      ? [
                          {
                            key: 'bot-pin',
                            label: pinned ? t('取消置顶', 'Unpin') : t('置顶', 'Pin'),
                            icon: pinned ? <PinOff size={16} /> : <Pin size={16} />,
                            onSelect: () => chatPins.togglePin(pKey),
                          },
                        ]
                      : []),
                    {
                      key: 'bot-dm',
                      label: t('查看 Bot 私聊', 'View Bot DMs'),
                      icon: <MessageSquare size={16} />,
                      onSelect: () => openBotDmList(bot),
                    },
                    ...(canArchiveOrDelete
                      ? [
                          {
                            key: 'bot-archive',
                            label: t('归档 Bot', 'Archive Bot'),
                            icon: <Archive size={16} />,
                            onSelect: () => requestArchiveBot(bot),
                          },
                          {
                            key: 'bot-delete',
                            label: t('永久删除 Bot', 'Permanently Delete Bot'),
                            icon: <Trash2 size={16} />,
                            danger: true,
                            onSelect: () => requestDeleteBot(bot),
                          },
                        ]
                      : []),
                  ];
                })()
              : undefined
        }
        onViewPrivateChats={() => {
          const bot = hubContextMenu?.bot;
          if (bot) openBotDmList(bot);
          else setHubContextMenu(null);
        }}
      />

      {/* 聊天消息气泡长按底部操作表（移动端 coarse 指针） */}
      {(() => {
        const bubbleActionItems: ActionSheetItem[] = [];
        if (bubbleActionTurn && activeBot) {
          const { turn, editable, retryRequestId } = bubbleActionTurn;
          const copyText = resolveAssistantCopyText(turn);
          const textToUse = copyText.trim();
          if (textToUse) {
            bubbleActionItems.push({
              key: 'copy',
              label: t('复制', 'Copy'),
              icon: <Copy size={18} />,
              onSelect: () => {
                void copyToClipboard(copyText).then(ok => notify({
                  id: 'chat-message-copy',
                  tone: ok ? 'success' : 'error',
                  title: ok ? t('已复制', 'Copied') : t('复制失败', 'Copy failed'),
                  durationMs: ok ? 1800 : undefined,
                }));
              },
            });
            if (!activeBot.archivedAt && !activeEditing) {
              bubbleActionItems.push({
                key: 'quote',
                label: t('引用回复', 'Quote'),
                icon: <Quote size={18} />,
                onSelect: () => {
                  bubbleSheetSkipAutoFocusRef.current = true;
                  const author = turn.role === 'user' ? t('我', 'You') : turn.attribution?.name || activeBot.role;
                  updateActiveQuote({ turnId: turn.id, text: textToUse, author });
                  if (!(activeBot.hostKind === 'remote' && activeBot.remoteIdentity && remoteClientRef.current)) {
                    requestAnimationFrame(() => composerEditorRef.current?.focus());
                  }
                },
              });
            }
          }
          if (editable && canEditHistoryTurn) {
            bubbleActionItems.push({
              key: 'edit',
              label: t('编辑', 'Edit'),
              icon: <Pencil size={18} />,
              onSelect: () => {
                bubbleSheetSkipAutoFocusRef.current = true;
                startEditingTurn(turn);
              },
            });
          }
          if (retryRequestId && retryRequestId === failedAdmissionId) {
            bubbleActionItems.push({
              key: 'retry',
              label: t('重试发送', 'Retry sending'),
              icon: <RotateCcw size={18} />,
              onSelect: () => void retryAdmission(retryRequestId),
            });
          }
        }
        return (
          <ActionSheet
            open={bubbleActionItems.length > 0}
            onOpenChange={open => {
              if (!open) setBubbleActionTurn(null);
            }}
            onCloseAutoFocus={event => {
              if (bubbleSheetSkipAutoFocusRef.current) {
                bubbleSheetSkipAutoFocusRef.current = false;
                event.preventDefault();
                if (activeBot?.hostKind !== 'remote') {
                  requestAnimationFrame(() => composerEditorRef.current?.focus());
                }
              }
            }}
            title={t('消息操作', 'Message actions')}
            items={bubbleActionItems}
          />
        );
      })()}

      <ConfirmDialog
        open={stop.open}
        danger
        title={t('停止 Bot 任务', 'Stop bot tasks')}
        description={activeBot && t(`停止「${activeBot.role}」的所有进行中和排队任务，包括其他会话和后台任务。`, `Stop all active and queued tasks for "${activeBot.role}", including other chats and background tasks.`)}
        confirmLabel={t('停止 Bot 任务', 'Stop bot tasks')}
        onCancel={stop.cancel}
        onConfirm={stop.confirm}
      />

      {/* 清空当前对话历史确认弹窗 */}
      <ConfirmDialog
        open={clearConfirmOpen}
        title={t('清空对话历史', 'Clear conversation history')}
        description={t('确定要清空当前对话记录并重置上下文吗？此操作不可撤销。', 'Clear the current conversation history and reset context? This cannot be undone.')}
        danger
        confirmLabel={t('清空对话历史', 'Clear history')}
        cancelLabel={t('取消', 'Cancel')}
        onCancel={() => setClearConfirmOpen(false)}
        onConfirm={() => {
          mobileHaptic('confirm');
          setClearConfirmOpen(false);
          const scope = activeChatScope;
          const capturedSession = chatComposerSessionRef.current;
          void runSlashCommand('/clear').catch(error => {
            if (isSameChatComposerSession(scope, capturedSession)) setClearNotice(errorText(error));
          });
        }}
      />

      {/* Bot 归档 / 永久删除 二次确认弹窗 */}
      <ConfirmDialog
        open={botConfirmModal !== null}
        title={
          botConfirmModal?.kind === 'archive'
            ? t('归档 Bot', 'Archive Bot')
            : t('永久删除 Bot', 'Permanently delete Bot')
        }
        description={
          botConfirmModal?.kind === 'archive'
            ? t(`确定要归档「${botConfirmModal.bot.role}」吗？归档后将移至「设置 · 已归档 Bot」并保留 14 天，期间可查看只读历史或随时恢复，14 天后自动清理。`, `Archive "${botConfirmModal.bot.role}"? It will move to Settings > Archived Bots for 14 days (read-only history, restorable) before auto-deletion.`)
            : botConfirmModal
              ? t(`确定要永久删除 Bot「${botConfirmModal.bot.role}」及其所有历史对话与人设文档吗？此操作不可恢复。`, `Permanently delete "${botConfirmModal.bot.role}" and all its conversation history and persona? This cannot be undone.`)
              : ''
        }
        danger={botConfirmModal?.kind === 'delete'}
        busy={action.busy}
        disabled={action.busy}
        error={action.error || null}
        confirmLabel={
          botConfirmModal?.kind === 'archive'
            ? (action.busy ? t('归档中…', 'Archiving…') : t('归档 Bot', 'Archive Bot'))
            : (action.busy ? t('删除中…', 'Deleting…') : t('永久删除 Bot', 'Delete Bot'))
        }
        cancelLabel={t('取消', 'Cancel')}
        onCancel={() => {
          if (!action.busy) {
            action.setError('');
            setBotConfirmModal(null);
          }
        }}
        onConfirm={() => {
          if (!botConfirmModal || action.busy) return;
          mobileHaptic('confirm');
          const target = botConfirmModal;
          if (target.kind === 'archive') {
            void handleArchiveBot(target.bot);
          } else {
            void handleDeleteBot(target.bot);
          }
        }}
      />

      {/* 群聊解散并删除二次确认弹窗（统一使用 ConfirmDialog，保留权威节点 revision 与原请求 ID 保护） */}
      <ConfirmDialog
        open={roomDeleteModal !== null}
        title={t('解散并删除群聊', 'Disband & delete group')}
        description={
          !roomDeleteModal
            ? ''
            : roomDeleteModal.loadingLatest
              ? t('正在从权威节点读取最新群聊信息…', 'Reading latest group state from authority node…')
              : roomDeleteModal.attempt?.unconfirmed
                ? t(`上次解散群聊「${roomDeleteModal.attempt.title || roomDeleteModal.room.title}」的结果尚未确认。请按原请求 ID 再次确认解散（避免重复请求），或取消后检查群聊状态。`, `The previous disband attempt for "${roomDeleteModal.attempt.title || roomDeleteModal.room.title}" is unconfirmed. Confirm again with the original request ID to avoid duplicate requests, or cancel to inspect group status.`)
                : t(`确定要解散并删除群聊「${roomDeleteModal.attempt?.title || roomDeleteModal.room.title}」吗？所有设备上的该群聊及全部群历史消息都将被删除，此操作不可恢复。`, `Disband and delete group "${roomDeleteModal.attempt?.title || roomDeleteModal.room.title}"? The group and all its message history across all devices will be deleted. This cannot be undone.`)
        }
        error={roomDeleteModal?.error || null}
        busy={Boolean(roomDeleteModal?.loadingLatest || roomDeleteModal?.submitting)}
        disabled={Boolean(roomDeleteModal?.loadingLatest || roomDeleteModal?.submitting)}
        danger={Boolean(roomDeleteModal?.attempt && !roomDeleteModal.loadingLatest)}
        confirmLabel={
          !roomDeleteModal
            ? t('解散并删除群聊', 'Disband & delete group')
            : roomDeleteModal.loadingLatest
              ? t('正在读取群信息…', 'Loading group…')
              : roomDeleteModal.submitting
                ? t('正在解散群聊…', 'Disbanding group…')
                : roomDeleteModal.conflictNeedReload && !roomDeleteModal.attempt?.unconfirmed
                  ? t('重新读取群信息', 'Reload group state')
                  : !roomDeleteModal.attempt
                    ? t('重试读取群信息', 'Retry loading group')
                    : roomDeleteModal.attempt.unconfirmed
                      ? t('按原 ID 确认解散', 'Confirm disband (original ID)')
                      : t('解散并删除群聊', 'Disband & delete group')
        }
        cancelLabel={t('取消', 'Cancel')}
        onCancel={() => {
          if (roomDeleteModal && !roomDeleteModal.submitting) {
            roomDeleteFetchSeqRef.current += 1;
            setRoomDeleteModal(null);
          }
        }}
        onConfirm={() => {
          if (!roomDeleteModal || roomDeleteModal.loadingLatest || roomDeleteModal.submitting) return;
          if (!roomDeleteModal.attempt || (roomDeleteModal.conflictNeedReload && !roomDeleteModal.attempt.unconfirmed)) {
            void loadLatestRoomForDelete(roomDeleteModal.room);
            return;
          }
          mobileHaptic('confirm');
          void executeRoomDelete();
        }}
      />
    </div>
  );
}
