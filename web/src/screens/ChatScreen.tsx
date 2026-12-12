import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject, type UIEvent } from 'react';
import {
  Archive,
  ArrowLeft,
  ChevronUp,
  Globe,
  ListPlus,
  MessageSquare,
  Mic,
  Minimize2,
  MoreHorizontal,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Star,
  Trash2,
  User,
  Zap,
} from 'lucide-react';
import type {
  BodyPart,
  CenterFileRecord,
  CenterFileRefPart,
  CenterFileResolveItem,
} from '../../../center-contract/index.js';
import { GOOGLE_APPROVAL_PRESENTATION_KIND } from '../../../center-contract/google-workspace.js';
import type { HostSubmission, TurnDeliveryMode } from '../native';
import type { ActiveLiveTool } from '../liveToolActivity';
import { mobileHaptic } from '../native/tauri-host';
import { useCenterConnection } from '../native/CenterGate';
import { ConnectionStatusPopover, type ConnectionPhase } from '../connection';
import { useNotice } from '../notice';
import { SmoothExpand, useBottomChromeMeasure } from '../layout';
import {
  ConditionDock,
  PopoverMenu,
  type ConditionDockItem,
  type PopoverMenuItem,
} from '../components/ui';
import { ComposerPlusMenu, ComposerSlashPopover } from '../components/ComposerPopovers';
import {
  FileMentionEditor,
  FilePreviewModal,
  InlineFileBody,
  PublishedFileCard,
  UploadProgressStrip,
  createCenterFileRefPart,
  extractCenterFileRefs,
  flattenBodyParts,
  hasCenterFileRefs,
  normalizeBodyParts,
  type CenterFileUploadProgress,
  type CenterFilesTransport,
  type FileMentionEditorHandle,
} from '../center-files';
import type { DesktopIdentity, DesktopPanelApi } from '../connection/types.ts';
import type { BotLiveState, ContextStatus, ImageAttachment } from '../../../host-core/index.js';
import { isWebhookAttribution, MessageAttribution } from '../MessageAttribution';
import { Markdown } from '../Markdown';
import type { FormattedBotModel } from '../bot-settings/modelDisplay';
import {
  GrokBotAvatar,
  GrokBotEmptyHero,
  GrokBotFailureRow,
  GrokBotWorkingSlot,
  resolveBotAvatarPreset,
  type GrokWorkingSlotNotice,
  type GrokWorkingSlotNoticeAction,
  type MascotTransientEvent,
} from '../GrokBotAvatar';
import { botAvatarKey } from '../botAvatarSync';
import { isBotActivityBusy, type BotActivity } from '../botActivity';
import { ChatTurnMeta } from '../ChatTurnMeta';
import {
  hasAssistantVisibleContent,
  isBotDmTurn,
  resolveAssistantCopyText,
  resolveAssistantFailureDetail,
  type ChatToolCallItem,
  type ChatTurn,
} from '../chatTurnModel';
import { AssistantTurnBody } from '../TurnProcessRail';
import { BotDmFoldCard, resolveBotDmTurnSummary } from '../BotDmCard';
import {
  isEditablePrimaryUserTurn,
  type UnifiedQueuedStripItem,
} from '../composerFlowControl';
import { ComposerEditBanner, PendingQueueStrip, QuoteReplyBanner, type QuoteReplyItem } from '../ComposerFlowStrips';
import {
  QuestionnaireCard,
  findActiveDockableQuestionnaire,
  readToolPresentation,
  type GoogleApprovalSubmitPayload,
  type GoogleChatCardContext,
  type QuestionnaireSubmitPayload,
  type VaultUnlockSubmitPayload,
} from '../ToolPresentation';
import {
  ScheduleFoldGroup,
  ScheduleRunGroup,
  groupScheduleTurnsForDisplay,
} from '../ScheduleTurnUi';
import {
  CollapsibleUserBubble,
  InChatFindBar,
  SelectionQuotePopover,
  jumpToTurnElement,
  scrollTurnToTop,
  useInChatFindShortcut,
} from '../chat-enhancements';
import {
  ContextUsageMeter,
  QuickModelEffortPopover,
  TextAttachmentPills,
  getSteerModifierLabel,
  shouldConvertPasteToTextPill,
  useChatDensity,
  useModifierSteerPreview,
  type PastedTextAttachment,
} from '../composer-enhancements';
import {
  IMAGE_MAX_COUNT,
  ImageAttachmentThumb,
  SentAttachments,
  type AttachmentFetcher,
} from '../imageAttachments';
import { errorText, humanizeError, useText } from '../ui';
import { SendButtonIcon } from '../SendButtonIcon';
import {
  TaskChatPromptBanner,
  isTaskWaitingForBot,
  type BotChatTaskContextResult,
  type TaskBotOption,
} from '../tasks';
import {
  PlatformLogoIcon,
  formatArchivedRemainingDays,
  parseSlashCommand,
  parseUiSlashCommand,
  type SlashCommandName,
  type TurnAdmissionStatus,
  type useSlashAutocomplete,
} from '../hub/shared';
import { RemotePendingComposer } from './RemotePendingComposer';
import type { CaptureRemoteQueueEditor } from '../queuedRecall';
import {
  type ActionController,
  type ActiveEditingTurn,
  type BubbleActionTurnState,
  type ChatPending,
  type ChatPendingEntry,
  type MobileBotItem,
  type PendingTaskChatAction,
  type RemoteTaskContext,
} from './types';

const CHAT_CONN_NOTICE_ID = 'chat-conn-issue';
const CHAT_LOAD_NOTICE_ID = 'chat-load-issue';
const CHAT_COMPOSER_ERROR_NOTICE_ID = 'chat-composer-error';
const CHAT_IMAGE_ERROR_NOTICE_ID = 'chat-image-error';
const CHAT_TASK_ACTION_ERROR_NOTICE_ID = 'chat-task-action-error';
const CHAT_OFFLINE_NOTICE_ID = 'chat-offline-notice';
const EMPTY_DOCK_ITEMS: readonly ConditionDockItem[] = [];
const TRANSIENT_MASCOT_EVENT_MS = 1600;

function collectTurnTools(turn: ChatTurn): readonly ChatToolCallItem[] {
  if (turn.tools && turn.tools.length > 0) return turn.tools;
  if (!turn.blocks || turn.blocks.length === 0) return [];
  const out: ChatToolCallItem[] = [];
  for (const block of turn.blocks) {
    if (block.kind === 'tools') out.push(...block.tools);
  }
  return out;
}

function countToolsInList(tools: readonly ChatToolCallItem[]): number {
  let total = 0;
  for (const tool of tools) {
    if (tool.name === 'codemode' && tool.children && tool.children.length > 0) {
      total += tool.children.length;
    } else {
      total += 1;
    }
  }
  return total;
}

function hasActiveSecurityApprovalInTools(
  tools: readonly ChatToolCallItem[],
  parentRunning: boolean,
): boolean {
  if (!parentRunning) return false;
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i];
    if (!tool || tool.status !== 'running') continue;
    if (tool.children && tool.children.length > 0 && hasActiveSecurityApprovalInTools(tool.children, true)) {
      return true;
    }
    const parsed = readToolPresentation(tool.presentation);
    if (!parsed) continue;
    if (tool.presentationLive === true) {
      if (parsed.kind === 'vault-unlock' && parsed.status === 'pending') return true;
      if (
        parsed.kind === GOOGLE_APPROVAL_PRESENTATION_KIND &&
        (parsed.status === 'pending' || parsed.status === 'submitting')
      ) {
        return true;
      }
    }
    if (parsed.kind === 'google-browser-takeover') {
      const phase = parsed.phase ?? '';
      if (phase !== 'done' && phase !== 'completed' && phase !== 'closed' && phase !== 'cancelled') {
        return true;
      }
    }
  }
  return false;
}

export interface ChatScreenProps {
  visible: boolean;
  anyDrawerOpen: boolean;
  activeBot: MobileBotItem;
  activeChatScope: string;
  hasRemoteConfigured: boolean;
  remoteConnected: boolean;
  connectionPhase: ConnectionPhase;
  connectionDetail: string;
  ipcReconnecting: boolean;
  onRetryConnection(): void;
  activeBotModelSummary?: FormattedBotModel | null;
  coarsePointer: boolean;
  inTauriUi: boolean;
  collapseToolOutput: boolean;
  hideToolOutput: boolean;
  collapseBotDm: boolean;
  botPanelConnected: boolean;
  toolScopeKey: string;
  action: ActionController;

  // Header & menu
  chatTopMenuOpen: boolean;
  onToggleChatTopMenu(): void;
  onCloseChatTopMenu(): void;
  onBack(): void;
  onOpenBotProfile(bot: MobileBotItem): void;
  onOpenBotDmList(bot: MobileBotItem): void;
  onSetPrimaryBot(bot: MobileBotItem): void;
  onRequestArchiveBot(bot: MobileBotItem): void;
  onUnarchiveBot(bot: MobileBotItem): void;
  onRequestDeleteBot(bot: MobileBotItem): void;
  onOpenClearConfirm(): void;

  // Search
  chatSearchOpen: boolean;
  chatSearchQuery: string;
  chatSearchActive: boolean;
  onToggleChatSearch(): void;
  onChangeChatSearchQuery(next: string): void;
  onCloseChatSearch(): void;

  // Messages & scroll
  chatScrollRef: RefObject<HTMLDivElement | null>;
  chatMessagesContentRef: RefObject<HTMLDivElement | null>;
  onMessagesScroll(e: UIEvent<HTMLElement>): void;
  onCancelJumpToBottom?(): void;
  chatHistoryLoading: boolean;
  visibleTurns: ChatTurn[];
  latestTurn: ChatTurn | undefined;
  latestTurnHasError: boolean;
  activeEditing: ActiveEditingTurn | null;
  canEditHistoryTurn: boolean;
  isBotBusy: boolean;
  rawBotActivity: BotActivity;
  botActivity: BotActivity;
  sendingOptimistic: boolean;
  sendingReceipt: boolean;
  displayGeneratingText: string;
  displayLiveTool?: ActiveLiveTool | null;
  displayLiveToolName: string | null | undefined;
  activityFailure: string | undefined;
  effectiveFailureNotice: string | undefined;
  activeTurnStartedAt: number | null | undefined;
  slotFailure: { detail?: string } | undefined;
  effectiveChatLive: BotLiveState | undefined;
  chatPending: ChatPending | undefined;
  chatReceipt: HostSubmission | undefined;
  receiptUserCancelled: boolean;
  submissionInCurrentEpoch: boolean;
  chatTurnAdmission: TurnAdmissionStatus | null;
  chatStatusKind: 'admission' | 'conn' | 'load' | 'clear' | null;
  chatAdmissionText: string;
  chatLoadError: string;
  clearNotice: string;
  chatHasNewContent: boolean;
  onJumpToLatest(): void;
  onOpenLearnedSkills(): void;
  onOpenCenterSettings(): void;

  // Turn actions & attachments
  turnAttachmentFetcher: AttachmentFetcher | null;
  onStartEditTurn(turn: ChatTurn): void;
  onOpenBubbleActions(state: BubbleActionTurnState): void;
  onSubmitQuestionnaire(installationId: string, input: QuestionnaireSubmitPayload): Promise<unknown>;
  onSubmitVaultUnlock(input: VaultUnlockSubmitPayload): Promise<unknown>;
  onRespondGoogleApproval(input: GoogleApprovalSubmitPayload): Promise<unknown>;
  googleContext?: GoogleChatCardContext;
  onOpenBrowser?: () => void;
  browserTakeoverHint?: string | null;

  // Admission & stop actions
  onRequestStop(stop: () => void): void;
  canStopBot: boolean;
  isStoppingBot: boolean;
  queueActionBusy: boolean;
  stopError: string;
  onClearStopError(): void;
  onRetryAdmission(requestId: string): void;
  onRestoreFailedAdmission(requestId: string): void;
  onStopBot(bot: MobileBotItem): void;

  // Tasks integration
  taskScopeKey: string;
  taskActionFailures: Record<string, PendingTaskChatAction>;
  retryingTaskActionKey: string | null;
  onRetryTaskChatAction(failure: PendingTaskChatAction): void;
  onDismissTaskChatAction(failure: PendingTaskChatAction): void;
  activeBotTaskContext: BotChatTaskContextResult;
  taskBotOptions: TaskBotOption[];
  taskBannerBusy: boolean;
  onOpenTaskDetail(taskId: string, openEdit?: boolean): void;
  onConfirmTaskPlanFromTurn(taskId: string): Promise<void>;
  onAnswerTaskPromptFromTurn(taskId: string, answer: string): Promise<void>;
  onConfirmTaskPlanFromBanner(taskId: string, expectedRevision?: number): Promise<void>;
  onAnswerTaskPromptFromBanner(taskId: string, answer: string, expectedRevision?: number): Promise<void>;
  onClearJumpedTaskQuote(): void;
  onCycleWaitingTask(): void;

  // Center Files integration
  filesTransport?: CenterFilesTransport | null;
  filesRefreshKey?: number;
  pendingFileQuote?: { seq: number; botKey: string; files: CenterFileRecord[] } | null;
  onConsumedFileQuote?(): void;
  onQuoteFileInChat?(file: CenterFileRecord): void;

  // Composer (shared + remote + local)
  offlineNotice: { botKey: string; text: string } | undefined;
  onDismissOfflineNotice(): void;
  onShowOfflineNotice(text: string): void;
  remoteApi: DesktopPanelApi | null;
  slashBusy: SlashCommandName | undefined;
  composerMenuOpen: boolean;
  onToggleComposerMenu(): void;
  onCloseComposerMenu(): void;
  onChangeEditTurn(patch: Partial<Pick<ActiveEditingTurn, 'text' | 'bodyParts' | 'attachments'>>): void;
  onCancelEditTurn(): void;
  onSubmitEditedTurn(): void;
  onRunSlashCommand(command: SlashCommandName): Promise<boolean>;
  onAbortRemote(): Promise<unknown>;
  remoteQueueEditorRef: RefObject<CaptureRemoteQueueEditor | null>;
  onRemoteStarted(
    requestId: string,
    text: string,
    attachmentIds: string[] | undefined,
    delivery?: TurnDeliveryMode,
    bodyParts?: BodyPart[],
  ): void;
  readRemoteRecoveryEntry(): ChatPendingEntry | undefined;
  onRemotePersist(requestId: string): boolean;
  onRemoteQueued(requestId: string, pendingId: string): void;
  onRemoteAccepted(receipt: HostSubmission): void;
  onRemoteUnconfirmed(requestId: string): void;
  onRemoteClearPending(requestId: string): void;
  onForceScrollBottom(): void;
  pendingRemoteQuote: { seq: number; text: string; mode?: 'quote' | 'append' } | null;
  onConsumedRemoteQuote(): void;
  onTaskMessageSent(rawText: string, capturedContext?: RemoteTaskContext): void;

  // Local composer specifics
  slash: ReturnType<typeof useSlashAutocomplete>;
  composerImageError: string;
  onDismissComposerImageError(): void;
  imageUploading: boolean;
  onPickLocalImages(source: 'photos' | 'camera', pastedFiles?: File[]): void;
  localQueuedStripItems: UnifiedQueuedStripItem[];
  canSteerLocal: boolean;
  onRecallLocalQueuedItem(item: UnifiedQueuedStripItem, mergeIntoDraft: boolean): void;
  onRecallAllLocalQueued(snapshot: readonly UnifiedQueuedStripItem[]): void;
  onSteerLocalQueuedItem(item: UnifiedQueuedStripItem): void;
  editSubmitting: boolean;
  effectiveLocalDraft: string;
  effectiveLocalBodyParts: BodyPart[];
  effectiveLocalAttachments: ImageAttachment[];
  localAttachmentFetcher: AttachmentFetcher | null;
  onRemoveLocalAttachment(index: number): void;
  onChangeLocalBodyParts(nextParts: BodyPart[], plainText: string): void;
  composerEditorRef: RefObject<FileMentionEditorHandle | null>;
  localDraftSessionKey?: number;
  voiceCapturing: { botId: string; requestId: string } | undefined;
  voicePartialText: string;
  voiceLevel: number;
  onToggleVoiceCapture(): void;
  isPreLlmChat: boolean;
  isStoppingChat: boolean;
  isLlmRunningChat: boolean;
  showComposerStop: boolean;
  isDeletingActiveBot: boolean;
  onSendMessage(delivery: TurnDeliveryMode): void;

  // Context usage, quick model/effort switcher, quote reply, long paste pills
  contextStatus?: ContextStatus | null;
  contextStatusLoading?: boolean;
  onRefreshContextStatus?: () => void;
  contextPopoverOpen?: boolean;
  onContextPopoverOpenChange?: (open: boolean) => void;
  connectedToCenter?: boolean;
  modelBrokerIdentity?: DesktopIdentity | null;
  modelTargetDeviceId?: string;
  modelPopoverOpen?: boolean;
  onModelPopoverOpenChange?: (open: boolean) => void;
  onOpenChatModel?: () => void;
  onOpenChatContext?: () => void;
  onOpenModelSettings?: () => void;
  onModelSwitched?: (prevName: string, nextName: string) => void;
  activeQuote?: QuoteReplyItem | null;
  onSetActiveQuote?: (quote: QuoteReplyItem | null) => void;
  localPastedTexts?: readonly PastedTextAttachment[];
  onAddLocalPastedText?: (text: string) => void;
  onRemoveLocalPastedText?: (id: string) => void;
}

export function ChatScreen({
  visible,
  anyDrawerOpen,
  activeBot,
  activeChatScope,
  hasRemoteConfigured,
  remoteConnected,
  connectionPhase,
  connectionDetail,
  ipcReconnecting,
  onRetryConnection,
  coarsePointer,
  inTauriUi,
  collapseToolOutput,
  hideToolOutput,
  collapseBotDm,
  botPanelConnected,
  toolScopeKey,
  action,
  chatTopMenuOpen,
  onToggleChatTopMenu,
  onCloseChatTopMenu,
  onBack,
  onOpenBotProfile,
  onOpenBotDmList,
  onSetPrimaryBot,
  onRequestArchiveBot,
  onUnarchiveBot,
  onRequestDeleteBot,
  onOpenClearConfirm,
  chatSearchOpen,
  chatSearchQuery,
  chatSearchActive,
  onToggleChatSearch,
  onChangeChatSearchQuery,
  onCloseChatSearch,
  chatScrollRef,
  chatMessagesContentRef,
  onMessagesScroll,
  onCancelJumpToBottom,
  chatHistoryLoading,
  visibleTurns,
  latestTurn,
  latestTurnHasError,
  activeEditing,
  canEditHistoryTurn,
  isBotBusy,
  rawBotActivity,
  botActivity,
  sendingOptimistic,
  sendingReceipt,
  displayGeneratingText,
  displayLiveTool,
  displayLiveToolName,
  activityFailure,
  effectiveFailureNotice,
  activeTurnStartedAt,
  slotFailure,
  effectiveChatLive,
  chatPending,
  chatReceipt,
  receiptUserCancelled,
  submissionInCurrentEpoch,
  chatTurnAdmission,
  chatStatusKind,
  chatAdmissionText,
  chatLoadError,
  clearNotice,
  chatHasNewContent,
  onJumpToLatest,
  onOpenLearnedSkills,
  onOpenCenterSettings,
  turnAttachmentFetcher,
  onStartEditTurn,
  onOpenBubbleActions,
  onSubmitQuestionnaire,
  onSubmitVaultUnlock,
  onRespondGoogleApproval,
  googleContext,
  onOpenBrowser,
  browserTakeoverHint,
  onRequestStop,
  canStopBot,
  isStoppingBot,
  queueActionBusy,
  stopError,
  onRetryAdmission,
  onRestoreFailedAdmission,
  onStopBot,
  taskScopeKey,
  taskActionFailures,
  retryingTaskActionKey,
  onRetryTaskChatAction,
  activeBotTaskContext,
  taskBotOptions,
  taskBannerBusy,
  onOpenTaskDetail,
  onConfirmTaskPlanFromTurn,
  onAnswerTaskPromptFromTurn,
  onConfirmTaskPlanFromBanner,
  onAnswerTaskPromptFromBanner,
  onClearJumpedTaskQuote,
  onCycleWaitingTask,
  filesTransport = null,
  filesRefreshKey = 0,
  pendingFileQuote = null,
  onConsumedFileQuote,
  onQuoteFileInChat,
  offlineNotice,
  onShowOfflineNotice,
  remoteApi,
  slashBusy,
  composerMenuOpen,
  onToggleComposerMenu,
  onCloseComposerMenu,
  onChangeEditTurn,
  onCancelEditTurn,
  onSubmitEditedTurn,
  onRunSlashCommand,
  onAbortRemote,
  remoteQueueEditorRef,
  onRemoteStarted,
  readRemoteRecoveryEntry,
  onRemotePersist,
  onRemoteQueued,
  onRemoteAccepted,
  onRemoteUnconfirmed,
  onRemoteClearPending,
  onForceScrollBottom,
  pendingRemoteQuote,
  onConsumedRemoteQuote,
  onTaskMessageSent,
  slash,
  composerImageError,
  imageUploading,
  onPickLocalImages,
  localQueuedStripItems,
  canSteerLocal,
  onRecallLocalQueuedItem,
  onRecallAllLocalQueued,
  onSteerLocalQueuedItem,
  editSubmitting,
  effectiveLocalDraft,
  effectiveLocalBodyParts,
  effectiveLocalAttachments,
  localAttachmentFetcher,
  onRemoveLocalAttachment,
  onChangeLocalBodyParts,
  composerEditorRef,
  localDraftSessionKey = 0,
  voiceCapturing,
  voicePartialText,
  voiceLevel,
  onToggleVoiceCapture,
  isPreLlmChat,
  isStoppingChat,
  isLlmRunningChat,
  showComposerStop,
  isDeletingActiveBot,
  onSendMessage,
  contextStatus = null,
  contextStatusLoading = false,
  onRefreshContextStatus,
  contextPopoverOpen,
  onContextPopoverOpenChange,
  connectedToCenter = false,
  modelBrokerIdentity = null,
  modelTargetDeviceId,
  modelPopoverOpen,
  onModelPopoverOpenChange,
  onOpenChatModel,
  onOpenChatContext,
  onOpenModelSettings,
  onModelSwitched,
  activeQuote = null,
  onSetActiveQuote,
  localPastedTexts = [],
  onAddLocalPastedText,
  onRemoveLocalPastedText,
}: ChatScreenProps) {
  const t = useText();
  const centerConn = useCenterConnection();
  const { notify, dismiss } = useNotice();
  const { density, toggleDensity } = useChatDensity();
  const [remoteDockState, setRemoteDockState] = useState<{ botKey: string; items: ConditionDockItem[] }>({
    botKey: '',
    items: [],
  });
  const onRemoteDockItemsChange = useCallback(
    (items: ConditionDockItem[]) => {
      const targetKey = activeBot.key;
      setRemoteDockState(prev => {
        if (items.length === 0 && prev.botKey && prev.botKey !== targetKey) {
          return prev;
        }
        return { botKey: targetKey, items };
      });
    },
    [activeBot.key],
  );

  const composerAreaRef = useRef<HTMLElement | null>(null);
  const localComposerRowRef = useRef<HTMLDivElement | null>(null);
  const voiceTextRef = useRef<HTMLSpanElement | null>(null);
  useBottomChromeMeasure(composerAreaRef, visible);

  const tRef = useRef(t);
  tRef.current = t;
  const actionsRef = useRef({
    onOpenCenterSettings,
    onRetryTaskChatAction,
  });
  actionsRef.current = {
    onOpenCenterSettings,
    onRetryTaskChatAction,
  };

  const bubbleLongPressRef = useRef<{ timer: number | null; startX: number; startY: number }>({
    timer: null,
    startX: 0,
    startY: 0,
  });

  const cancelBubbleLongPress = useCallback(() => {
    if (bubbleLongPressRef.current.timer !== null) {
      window.clearTimeout(bubbleLongPressRef.current.timer);
      bubbleLongPressRef.current.timer = null;
    }
  }, []);

  useEffect(() => {
    if (!visible) cancelBubbleLongPress();
  }, [visible, cancelBubbleLongPress]);

  useEffect(() => () => {
    cancelBubbleLongPress();
  }, [cancelBubbleLongPress]);

  const mountedRef = useRef(true);
  const activeBotKeyRef = useRef(activeBot.key);
  activeBotKeyRef.current = activeBot.key;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [transientMascot, setTransientMascot] = useState<{
    botKey: string;
    event: MascotTransientEvent;
  } | null>(null);
  const transientMascotTimerRef = useRef<number | null>(null);

  const clearTransientMascot = useCallback(() => {
    if (transientMascotTimerRef.current !== null) {
      window.clearTimeout(transientMascotTimerRef.current);
      transientMascotTimerRef.current = null;
    }
    setTransientMascot(null);
  }, []);

  const triggerTransientMascot = useCallback((event: MascotTransientEvent) => {
    if (!mountedRef.current) return;
    const targetBotKey = activeBotKeyRef.current;
    if (transientMascotTimerRef.current !== null) {
      window.clearTimeout(transientMascotTimerRef.current);
    }
    setTransientMascot({ botKey: targetBotKey, event });
    transientMascotTimerRef.current = window.setTimeout(() => {
      transientMascotTimerRef.current = null;
      if (mountedRef.current) {
        setTransientMascot(prev => (prev?.botKey === targetBotKey ? null : prev));
      }
    }, TRANSIENT_MASCOT_EVENT_MS);
  }, []);

  useEffect(() => {
    clearTransientMascot();
  }, [activeBot.key, clearTransientMascot]);

  useEffect(() => () => {
    if (transientMascotTimerRef.current !== null) {
      window.clearTimeout(transientMascotTimerRef.current);
      transientMascotTimerRef.current = null;
    }
  }, []);

  const activeTransientEvent: MascotTransientEvent | null =
    transientMascot && transientMascot.botKey === activeBot.key ? transientMascot.event : null;

  // C7: conn 系统提示走 F1 浮层通知，不插入消息流。
  useEffect(() => {
    const err = visible && chatStatusKind === 'conn' ? centerConn.error.trim() : '';
    if (!err) {
      dismiss(CHAT_CONN_NOTICE_ID);
      return;
    }
    const t = tRef.current;
    const humanized = humanizeError(err, t);
    const title = humanized?.title || t('中心连接异常', 'Center connection error');
    const detailParts = [humanized?.description, humanized?.detail].filter(Boolean);
    notify({
      id: CHAT_CONN_NOTICE_ID,
      tone: 'error',
      title,
      detail: detailParts.length > 0 ? detailParts.join('\n') : err,
      action: {
        label: t('去连接', 'Connect'),
        onClick: () => actionsRef.current.onOpenCenterSettings(),
      },
    });
  }, [visible, chatStatusKind, centerConn.error, activeBot.key, notify, dismiss]);

  // C7: load 系统提示走 F1 浮层通知，不插入消息流。
  const chatLoadMessage = useMemo(() => {
    if (!visible || chatStatusKind !== 'load') return '';
    if (activeBot.online === false) {
      return remoteConnected
        ? t('目标节点离线，上线后自动恢复。', 'Target offline; restoring when it returns.')
        : t('连接已中断，远端设备状态待确认。', 'Connection interrupted; remote device status is unknown.');
    }
    return chatLoadError.trim();
  }, [visible, chatStatusKind, activeBot.online, remoteConnected, chatLoadError, t]);

  useEffect(() => {
    if (!chatLoadMessage) {
      dismiss(CHAT_LOAD_NOTICE_ID);
      return;
    }
    notify({
      id: CHAT_LOAD_NOTICE_ID,
      tone: 'warning',
      title: chatLoadMessage,
    });
  }, [chatLoadMessage, activeBot.key, notify, dismiss]);

  // C6: 本机输入区异步错误（stopError / action.error）走 F1 浮层。
  const isRemoteComposer =
    !activeBot.archivedAt &&
    activeBot.hostKind === 'remote' &&
    Boolean(activeBot.remoteIdentity) &&
    Boolean(remoteApi);
  const composerAsyncError =
    visible && !activeBot.archivedAt && !isRemoteComposer
      ? (stopError || action.error).trim()
      : '';

  const prevComposerAsyncErrorRef = useRef('');
  useEffect(() => {
    if (!composerAsyncError) {
      prevComposerAsyncErrorRef.current = '';
      dismiss(CHAT_COMPOSER_ERROR_NOTICE_ID);
      return;
    }
    if (prevComposerAsyncErrorRef.current !== composerAsyncError) {
      prevComposerAsyncErrorRef.current = composerAsyncError;
      triggerTransientMascot('confused');
    }
    const humanized = humanizeError(composerAsyncError, tRef.current);
    const title = humanized?.title || composerAsyncError;
    const detailParts = [humanized?.description, humanized?.detail].filter(Boolean);
    notify({
      id: CHAT_COMPOSER_ERROR_NOTICE_ID,
      tone: 'error',
      title,
      detail: detailParts.length > 0 ? detailParts.join('\n') : undefined,
    });
  }, [composerAsyncError, activeBot.key, notify, dismiss, triggerTransientMascot]);

  // C6: 本机图片上传/选图错误走 F1 浮层。
  const activeImageError =
    visible && !activeBot.archivedAt && !isRemoteComposer ? composerImageError.trim() : '';

  const prevActiveImageErrorRef = useRef('');
  useEffect(() => {
    if (!activeImageError) {
      prevActiveImageErrorRef.current = '';
      dismiss(CHAT_IMAGE_ERROR_NOTICE_ID);
      return;
    }
    if (prevActiveImageErrorRef.current !== activeImageError) {
      prevActiveImageErrorRef.current = activeImageError;
      triggerTransientMascot('confused');
    }
    const humanized = humanizeError(activeImageError, tRef.current);
    const title = humanized?.title || activeImageError;
    const detailParts = [humanized?.description, humanized?.detail].filter(Boolean);
    notify({
      id: CHAT_IMAGE_ERROR_NOTICE_ID,
      tone: 'error',
      title,
      detail: detailParts.length > 0 ? detailParts.join('\n') : undefined,
    });
  }, [activeImageError, activeBot.key, notify, dismiss, triggerTransientMascot]);

  // C6: 任务联动动作失败走 F1 浮层，保留「仅重试任务动作」操作并支持同 Bot 多条未解失败队列。
  const taskFailurePrefix = `${taskScopeKey}|${activeBot.deviceId}:${activeBot.botId}`;
  const botTaskFailureEntries = useMemo(() => {
    if (!visible || activeBot.archivedAt) return [] as Array<[string, PendingTaskChatAction]>;
    return Object.entries(taskActionFailures).filter(
      ([key]) => key === taskFailurePrefix || key.startsWith(`${taskFailurePrefix}|`),
    );
  }, [visible, activeBot.archivedAt, taskActionFailures, taskFailurePrefix]);
  const activeTaskFailureEntry = botTaskFailureEntries[0];
  const activeTaskFailureKey = activeTaskFailureEntry?.[0] ?? null;
  const taskFailure = activeTaskFailureEntry?.[1];
  const totalTaskFailures = botTaskFailureEntries.length;
  const isRetryingTaskFailure = Boolean(activeTaskFailureKey && retryingTaskActionKey === activeTaskFailureKey);
  const taskFailureRef = useRef(taskFailure);
  taskFailureRef.current = taskFailure;

  useEffect(() => {
    if (!taskFailure) {
      dismiss(CHAT_TASK_ACTION_ERROR_NOTICE_ID);
      return;
    }
    const t = tRef.current;
    const baseTitle =
      taskFailure.kind === 'answer_prompt'
        ? t(`任务「${taskFailure.taskTitle}」澄清答复未同步`, `Clarification sync failed for "${taskFailure.taskTitle}"`)
        : taskFailure.kind === 'confirm_plan'
          ? t(`任务「${taskFailure.taskTitle}」确认计划失败`, `Plan confirmation failed for "${taskFailure.taskTitle}"`)
          : t(`任务「${taskFailure.taskTitle}」任务备注未同步`, `Task note sync failed for "${taskFailure.taskTitle}"`);
    const title = totalTaskFailures > 1 ? `${baseTitle} (1/${totalTaskFailures})` : baseTitle;
    const detail =
      taskFailure.kind === 'confirm_plan'
        ? taskFailure.error
        : t(`聊天消息已发送，请仅重试任务动作（勿重发聊天）：${taskFailure.error}`, `Chat message was already sent; retry task action only: ${taskFailure.error}`);
    notify({
      id: CHAT_TASK_ACTION_ERROR_NOTICE_ID,
      tone: 'error',
      title,
      detail,
      sticky: true,
      action: {
        label: isRetryingTaskFailure ? t('重试中…', 'Retrying…') : t('仅重试任务动作', 'Retry Task Action'),
        onClick: () => {
          const latest = taskFailureRef.current;
          if (!latest || isRetryingTaskFailure) return;
          actionsRef.current.onRetryTaskChatAction(latest);
        },
      },
    });
  }, [
    activeTaskFailureKey,
    taskFailure?.kind,
    taskFailure?.taskId,
    taskFailure?.taskTitle,
    taskFailure?.error,
    totalTaskFailures,
    isRetryingTaskFailure,
    activeBot.key,
    notify,
    dismiss,
  ]);

  // C6: offlineNotice 走 F1 浮层。
  const activeOfflineNoticeText =
    visible && offlineNotice?.botKey === activeBot.key ? offlineNotice.text.trim() : '';

  useEffect(() => {
    if (!activeOfflineNoticeText) {
      dismiss(CHAT_OFFLINE_NOTICE_ID);
      return;
    }
    notify({
      id: CHAT_OFFLINE_NOTICE_ID,
      tone: 'warning',
      title: activeOfflineNoticeText,
      durationMs: 3000,
    });
  }, [activeOfflineNoticeText, activeBot.key, notify, dismiss]);

  useEffect(() => () => {
    dismiss(CHAT_CONN_NOTICE_ID);
    dismiss(CHAT_LOAD_NOTICE_ID);
    dismiss(CHAT_COMPOSER_ERROR_NOTICE_ID);
    dismiss(CHAT_IMAGE_ERROR_NOTICE_ID);
    dismiss(CHAT_TASK_ACTION_ERROR_NOTICE_ID);
    dismiss(CHAT_OFFLINE_NOTICE_ID);
  }, [dismiss]);

  const activeBotPreset = resolveBotAvatarPreset(
    botAvatarKey(activeBot),
    activeBot.role,
    activeBot.isPrimary,
  );
  const activeBotBannerTask = activeBotTaskContext.linkedTask;
  const activeBotFocusedStep = activeBotTaskContext.focusedStep;
  const scopedEditing =
    activeEditing &&
    activeEditing.botKey === activeBot.key &&
    (!activeChatScope || activeEditing.scopeKey === activeChatScope)
      ? activeEditing
      : null;
  const localDraftLocked = !activeChatScope || Boolean(slashBusy) || editSubmitting || (!scopedEditing && sendingReceipt);
  const hasLocalPastedTexts = !scopedEditing && localPastedTexts.length > 0;
  const hasLocalDraft =
    Boolean(effectiveLocalDraft.trim()) ||
    hasCenterFileRefs(effectiveLocalBodyParts) ||
    effectiveLocalAttachments.length > 0 ||
    hasLocalPastedTexts;
  const isVoiceActive = Boolean(voiceCapturing);
  const isLocalVoiceActive = Boolean(voiceCapturing && voiceCapturing.botId === activeBot.botId);

  // Center Files: onscreen file resolution, preview, 1-click download, and local upload state.
  const [resolvedFileMap, setResolvedFileMap] = useState<Map<string, CenterFileResolveItem>>(() => new Map());
  const [currentLibraryId, setCurrentLibraryId] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<CenterFileRecord | null>(null);
  const [localUploadState, setLocalUploadState] = useState<{ botKey: string; items: CenterFileUploadProgress[] }>({
    botKey: '',
    items: [],
  });
  const localUploadItems = localUploadState.botKey === activeBot.key ? localUploadState.items : [];
  const [localFileUploadBotKey, setLocalFileUploadBotKey] = useState<string | null>(null);
  const localFileUploading = localFileUploadBotKey !== null;
  const [remoteFileUploadBotKey, setRemoteFileUploadBotKey] = useState<string | null>(null);
  const remoteFilesTransport = useMemo<CenterFilesTransport | null>(() => {
    if (!filesTransport?.pickAndUpload) return filesTransport;
    const origPickAndUpload = filesTransport.pickAndUpload.bind(filesTransport);
    return {
      ...filesTransport,
      pickAndUpload: async onProgress => {
        const capturedBotKey = activeBotKeyRef.current;
        setRemoteFileUploadBotKey(capturedBotKey);
        try {
          return await origPickAndUpload(onProgress);
        } catch (err) {
          if (mountedRef.current && activeBotKeyRef.current === capturedBotKey) {
            triggerTransientMascot('confused');
          }
          throw err;
        } finally {
          if (mountedRef.current) {
            setRemoteFileUploadBotKey(prev => (prev === capturedBotKey ? null : prev));
          }
        }
      },
    };
  }, [filesTransport, triggerTransientMascot]);
  const isUploading = Boolean(
    localFileUploadBotKey === activeBot.key ||
      remoteFileUploadBotKey === activeBot.key ||
      localUploadItems.some(item => item.status === 'uploading') ||
      (!isRemoteComposer && imageUploading),
  );
  const localDraftSessionRef = useRef(0);
  const effectiveLocalBodyPartsRef = useRef(effectiveLocalBodyParts);
  effectiveLocalBodyPartsRef.current = effectiveLocalBodyParts;
  const scopedEditingRef = useRef(scopedEditing);
  scopedEditingRef.current = scopedEditing;
  const isRemoteComposerRef = useRef(isRemoteComposer);
  isRemoteComposerRef.current = isRemoteComposer;
  const activeChatScopeRef = useRef(activeChatScope);
  activeChatScopeRef.current = activeChatScope;
  const activeBotArchivedRef = useRef(Boolean(activeBot.archivedAt));
  activeBotArchivedRef.current = Boolean(activeBot.archivedAt);

  useEffect(() => {
    localDraftSessionRef.current += 1;
  }, [
    activeBot.key,
    activeChatScope,
    scopedEditing?.botKey,
    scopedEditing?.scopeKey,
    scopedEditing?.entryId,
    localDraftSessionKey,
  ]);

  useEffect(() => {
    setPreviewFile(null);
  }, [activeBot.key]);

  useEffect(() => {
    if (!filesTransport) {
      setResolvedFileMap(new Map());
      setCurrentLibraryId(null);
    }
  }, [filesTransport]);

  const currentLibraryIdRef = useRef<string | null>(null);
  currentLibraryIdRef.current = currentLibraryId;

  const referencedFileIds = useMemo(() => {
    const ids = new Set<string>();
    for (const turn of visibleTurns) {
      if (turn.bodyParts && turn.bodyParts.length > 0) {
        for (const ref of extractCenterFileRefs(turn.bodyParts)) {
          if (ref.fileId) ids.add(ref.fileId);
        }
      }
      if (turn.publishedFiles && turn.publishedFiles.length > 0) {
        for (const pres of turn.publishedFiles) {
          if (pres.fileId) ids.add(pres.fileId);
        }
      }
    }
    return [...ids].sort();
  }, [visibleTurns]);
  const referencedFileIdsSig = referencedFileIds.join(',');

  useEffect(() => {
    if (!visible || !filesTransport || referencedFileIds.length === 0) return;
    let alive = true;
    void filesTransport
      .resolve(referencedFileIds)
      .then(res => {
        if (!alive) return;
        const switchedLibrary = Boolean(
          res.libraryId && currentLibraryIdRef.current && res.libraryId !== currentLibraryIdRef.current,
        );
        if (res.libraryId) setCurrentLibraryId(res.libraryId);
        setResolvedFileMap(prev => {
          const next = switchedLibrary ? new Map<string, CenterFileResolveItem>() : new Map(prev);
          for (const item of res.items) {
            next.set(item.fileId, item);
          }
          return next;
        });
        setPreviewFile(prev => {
          if (!prev) return null;
          const updated = res.items.find(item => item.fileId === prev.fileId);
          return updated?.status === 'active' && updated.file ? updated.file : prev;
        });
      })
      .catch(() => {
        // Offline / auth / transient failure: never fabricate `not_found`.
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, filesTransport, referencedFileIdsSig, filesRefreshKey]);

  const notifyDownloadSuccess = useCallback(
    (file: CenterFileRecord, res: { savedPath?: string; opened?: boolean }) => {
      mobileHaptic('confirm');
      const savedPath = res.savedPath;
      const openDownloaded = filesTransport?.openDownloaded;
      notify({
        id: `center-file-download:${file.fileId}`,
        tone: 'success',
        title: t(`已保存「${file.name}」到下载目录`, `Saved "${file.name}" to Downloads`),
        durationMs: 6000,
        action:
          savedPath && openDownloaded
            ? {
                label: t('用其他应用打开', 'Open with another app'),
                onClick: () => {
                  void openDownloaded(savedPath).catch(err => {
                    notify({
                      id: `center-file-open-err:${file.fileId}`,
                      tone: 'error',
                      title: t('无法打开文件', 'Unable to open file'),
                      detail: errorText(err),
                    });
                  });
                },
              }
            : undefined,
      });
    },
    [filesTransport, notify, t],
  );

  const handleDownloadCenterFile = useCallback(
    async (file: CenterFileRecord) => {
      if (!filesTransport) {
        notify({
          id: 'center-file-unavailable',
          tone: 'warning',
          title: t('请先连接中心后再下载文件', 'Connect to Center before downloading files'),
        });
        return;
      }
      try {
        const res = await filesTransport.download(file);
        notifyDownloadSuccess(file, res);
      } catch (err) {
        notify({
          id: `center-file-download-err:${file.fileId}`,
          tone: 'error',
          title: t('下载文件失败', 'Failed to download file'),
          detail: errorText(err),
        });
      }
    },
    [filesTransport, notify, notifyDownloadSuccess, t],
  );

  const resolveSingleCenterFile = useCallback(
    async (ref: CenterFileRefPart, resolved?: CenterFileRecord): Promise<CenterFileRecord | null> => {
      if (currentLibraryId && ref.libraryId && ref.libraryId !== currentLibraryId) {
        notify({
          id: `center-file-other-lib:${ref.fileId}`,
          tone: 'warning',
          title: t('该文件属于其他中心，当前不可访问', 'This file belongs to another Center and is unavailable here'),
        });
        return null;
      }
      if (resolved) return resolved;
      const cached = resolvedFileMap.get(ref.fileId);
      if (cached?.status === 'active' && cached.file) return cached.file;
      if (cached?.status === 'not_found') {
        notify({
          id: `center-file-missing:${ref.fileId}`,
          tone: 'warning',
          title: t('该文件已删除或不可用', 'This file was deleted or is unavailable'),
        });
        return null;
      }
      if (!filesTransport) {
        notify({
          id: 'center-file-unavailable',
          tone: 'warning',
          title: t('请先连接中心后再查看文件', 'Connect to Center to view files'),
        });
        return null;
      }
      try {
        const res = await filesTransport.resolve([ref.fileId]);
        if (res.libraryId) setCurrentLibraryId(res.libraryId);
        if (res.libraryId && ref.libraryId && ref.libraryId !== res.libraryId) {
          notify({
            id: `center-file-other-lib:${ref.fileId}`,
            tone: 'warning',
            title: t('该文件属于其他中心，当前不可访问', 'This file belongs to another Center and is unavailable here'),
          });
          return null;
        }
        const item = res.items.find(entry => entry.fileId === ref.fileId);
        if (item) {
          setResolvedFileMap(prev => {
            const next = new Map(prev);
            next.set(item.fileId, item);
            return next;
          });
          if (item.status === 'active' && item.file) return item.file;
          if (item.status === 'not_found') {
            notify({
              id: `center-file-missing:${ref.fileId}`,
              tone: 'warning',
              title: t('该文件已删除或不可用', 'This file was deleted or is unavailable'),
            });
            return null;
          }
        }
        return null;
      } catch (err) {
        notify({
          id: `center-file-resolve-err:${ref.fileId}`,
          tone: 'error',
          title: t('无法读取文件信息', 'Failed to load file details'),
          detail: errorText(err),
        });
        return null;
      }
    },
    [currentLibraryId, resolvedFileMap, filesTransport, notify, t],
  );

  const openFilePreviewFromRef = useCallback(
    (ref: CenterFileRefPart, resolved?: CenterFileRecord) => {
      void resolveSingleCenterFile(ref, resolved).then(file => {
        if (file && mountedRef.current) setPreviewFile(file);
      });
    },
    [resolveSingleCenterFile],
  );

  const handleDownloadFromRef = useCallback(
    (ref: CenterFileRefPart, resolved?: CenterFileRecord) => {
      void resolveSingleCenterFile(ref, resolved).then(file => {
        if (file && mountedRef.current) void handleDownloadCenterFile(file);
      });
    },
    [resolveSingleCenterFile, handleDownloadCenterFile],
  );

  const handleChangeRemoteEditTurn = useCallback(
    (patch: Partial<Pick<ActiveEditingTurn, 'text' | 'bodyParts' | 'attachments'>>) => {
      if (!scopedEditingRef.current) return;
      onChangeEditTurn(patch);
    },
    [onChangeEditTurn],
  );

  const handlePickLocalCenterFiles = useCallback(async () => {
    if (localDraftLocked || !filesTransport?.pickAndUpload || localFileUploading) return;
    const capturedBotKey = activeBot.key;
    const capturedScope = activeChatScope;
    const capturedSession = localDraftSessionRef.current;
    const capturedEdit = scopedEditingRef.current
      ? {
          botKey: scopedEditingRef.current.botKey,
          scopeKey: scopedEditingRef.current.scopeKey,
          entryId: scopedEditingRef.current.entryId,
        }
      : null;
    setLocalFileUploadBotKey(capturedBotKey);
    try {
      const uploaded = await filesTransport.pickAndUpload(progress => {
        if (!mountedRef.current) return;
        setLocalUploadState(prev => {
          const prevItems = prev.botKey === capturedBotKey ? prev.items : [];
          const idx = prevItems.findIndex(item => item.taskId === progress.taskId);
          const nextItems =
            idx === -1
              ? [...prevItems, progress]
              : prevItems.map((item, i) => (i === idx ? progress : item));
          return { botKey: capturedBotKey, items: nextItems };
        });
      });
      if (!mountedRef.current) return;
      setLocalUploadState(prev =>
        prev.botKey === capturedBotKey
          ? { botKey: prev.botKey, items: prev.items.filter(item => item.status !== 'done') }
          : prev,
      );
      if (uploaded.length === 0) return;
      const curEdit = scopedEditingRef.current;
      const stillSameSession =
        !isRemoteComposerRef.current &&
        activeBotKeyRef.current === capturedBotKey &&
        activeChatScopeRef.current === capturedScope &&
        !activeBotArchivedRef.current &&
        localDraftSessionRef.current === capturedSession &&
        curEdit?.entryId === capturedEdit?.entryId &&
        curEdit?.botKey === capturedEdit?.botKey &&
        curEdit?.scopeKey === capturedEdit?.scopeKey;
      if (stillSameSession) {
        if (composerEditorRef.current) {
          composerEditorRef.current.insertFileChips(uploaded);
        } else {
          const base = effectiveLocalBodyPartsRef.current;
          const refs = uploaded.map(createCenterFileRefPart);
          const nextParts = normalizeBodyParts([
            ...base,
            ...(base.length > 0 ? [{ type: 'text' as const, text: ' ' }] : []),
            ...refs,
          ]);
          onChangeLocalBodyParts(nextParts, flattenBodyParts(nextParts));
        }
      } else {
        notify({
          id: `local-file-not-inserted:${capturedBotKey}`,
          tone: 'info',
          title: t(`已入库 ${uploaded.length} 个文件，未插入当前输入框`,
            `Uploaded ${uploaded.length} file(s) to Center; not inserted into current input`),
          durationMs: 4000,
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        if (activeBotKeyRef.current === capturedBotKey) {
          triggerTransientMascot('confused');
        }
        notify({
          id: `local-file-upload-error:${capturedBotKey}`,
          tone: 'error',
          title: t('上传中心文件失败', 'Failed to upload file to Center'),
          detail: errorText(err),
        });
      }
    } finally {
      if (mountedRef.current) {
        setLocalFileUploadBotKey(prev => (prev === capturedBotKey ? null : prev));
      }
    }
  }, [localDraftLocked, filesTransport, localFileUploading, composerEditorRef, onChangeLocalBodyParts, notify, activeBot.key, activeChatScope, t, triggerTransientMascot]);

  useEffect(() => {
    if (
      !visible ||
      isRemoteComposer ||
      activeBot.archivedAt ||
      localDraftLocked ||
      !pendingFileQuote ||
      pendingFileQuote.botKey !== activeBot.key ||
      pendingFileQuote.files.length === 0
    ) {
      return;
    }
    if (composerEditorRef.current) {
      composerEditorRef.current.insertFileChips(pendingFileQuote.files);
      requestAnimationFrame(() => composerEditorRef.current?.focus());
    } else {
      const base = effectiveLocalBodyPartsRef.current;
      const refs = pendingFileQuote.files.map(createCenterFileRefPart);
      const nextParts = normalizeBodyParts([
        ...base,
        ...(base.length > 0 ? [{ type: 'text' as const, text: ' ' }] : []),
        ...refs,
      ]);
      onChangeLocalBodyParts(nextParts, flattenBodyParts(nextParts));
    }
    onConsumedFileQuote?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, isRemoteComposer, activeBot.key, activeBot.archivedAt, activeChatScope, localDraftLocked, pendingFileQuote?.seq]);

  useEffect(() => {
    if (!isLocalVoiceActive) return;
    const el = voiceTextRef.current;
    if (!el) return;
    el.scrollLeft = el.scrollWidth;
  }, [isLocalVoiceActive, voicePartialText]);

  const requestBotStop = useCallback(() => onRequestStop(() => onStopBot(activeBot)), [onRequestStop, onStopBot, activeBot]);
  const retryableAdmissionId = chatTurnAdmission?.phase === 'failed' && chatPending?.botKey === activeBot.key &&
    chatPending.scopeKey === activeChatScope && chatPending.requestId === chatTurnAdmission.requestId
    ? chatTurnAdmission.requestId : null;

  // D2 + C7: admission 失败与 clear 提示放进常驻 44px GrokBotWorkingSlot 槽内就地淡入淡出。
  const workingSlotNotice = useMemo<GrokWorkingSlotNotice | null>(() => {
    if (chatStatusKind === 'admission') {
      const text = `${chatAdmissionText}${chatTurnAdmission?.source === 'background' ? t(' · 后台', ' · background') : ''}`;
      if (!text.trim()) return null;
      const actions: GrokWorkingSlotNoticeAction[] = [];
      if (chatTurnAdmission?.phase === 'failed') {
        if (retryableAdmissionId) {
          actions.push({
            label: action.busy ? t('重试中…', 'Retrying…') : t('重试发送', 'Retry sending'),
            disabled: action.busy || isStoppingBot || queueActionBusy,
            onClick: () => onRetryAdmission(retryableAdmissionId),
          });
        }
        if (chatTurnAdmission.error?.code === 'MODEL_NO_VISION') {
          actions.push({
            label: t('模型设置', 'Model Settings'),
            onClick: () => onOpenBotProfile(activeBot),
          });
        }
        actions.push({
          label: t('恢复编辑', 'Restore to edit'),
          disabled: isStoppingBot || queueActionBusy,
          onClick: () => onRestoreFailedAdmission(chatTurnAdmission.requestId),
        });
        if (canStopBot) {
          actions.push({
            label: t('取消', 'Cancel'),
            tone: 'danger',
            disabled: isStoppingBot,
            onClick: requestBotStop,
          });
        }
      }
      return {
        id: `admission-${chatTurnAdmission?.requestId ?? 'failed'}`,
        tone: 'danger',
        text,
        actions,
      };
    }
    if (chatStatusKind === 'clear' && clearNotice.trim()) {
      return {
        id: 'chat-clear-notice',
        tone: 'info',
        text: clearNotice,
      };
    }
    return null;
  }, [
    chatStatusKind,
    chatAdmissionText,
    chatTurnAdmission,
    retryableAdmissionId,
    action.busy,
    clearNotice,
    activeBot,
    onRetryAdmission,
    onOpenBotProfile,
    onRestoreFailedAdmission,
    canStopBot,
    isStoppingBot,
    queueActionBusy,
    requestBotStop,
    t,
  ]);

  const offlineLabel = hasRemoteConfigured && activeBot.online === false ? t('离线', 'Offline') : '';
  const deviceLabel = activeBot.hostKind === 'remote' && activeBot.hostLabel === activeBot.deviceId.slice(0, 10)
    ? t('远程设备', 'Remote device')
    : activeBot.hostLabel;

  const showSkeletonState = visibleTurns.length === 0 && chatHistoryLoading && !displayGeneratingText;
  const showBotEmptyState = visibleTurns.length === 0 && !showSkeletonState && !displayGeneratingText;
  const showEmptyOverlay = showSkeletonState || showBotEmptyState;

  const isArchived = Boolean(activeBot.archivedAt);
  const activeDockedQa = useMemo(
    () =>
      findActiveDockableQuestionnaire(visibleTurns, {
        active: isBotBusy && !activeBot.archivedAt,
        disabled: Boolean(activeBot.archivedAt) || !botPanelConnected,
      }),
    [visibleTurns, isBotBusy, activeBot.archivedAt, botPanelConnected],
  );
  const awaitingResponse = Boolean(activeDockedQa);
  const awaitingSecurityApproval = useMemo(() => {
    if (isArchived || !botPanelConnected) return false;
    if (browserTakeoverHint) return true;
    const liveTools = effectiveChatLive?.tools;
    if (Array.isArray(liveTools)) {
      for (let i = liveTools.length - 1; i >= 0; i -= 1) {
        const slot = liveTools[i];
        if (!slot || slot.status !== 'running') continue;
        const parsed = readToolPresentation(slot.presentation);
        if (!parsed) continue;
        if (parsed.kind === 'vault-unlock' && parsed.status === 'pending') return true;
        if (
          parsed.kind === GOOGLE_APPROVAL_PRESENTATION_KIND &&
          (parsed.status === 'pending' || parsed.status === 'submitting')
        ) {
          return true;
        }
        if (parsed.kind === 'google-browser-takeover') {
          const phase = parsed.phase ?? '';
          if (phase !== 'done' && phase !== 'completed' && phase !== 'closed' && phase !== 'cancelled') {
            return true;
          }
        }
      }
    }
    if (!isBotBusy) return false;
    for (let i = visibleTurns.length - 1; i >= 0; i -= 1) {
      const turn = visibleTurns[i];
      if (!turn || turn.role !== 'assistant') continue;
      const tools = collectTurnTools(turn);
      if (tools.length > 0 && hasActiveSecurityApprovalInTools(tools, true)) {
        return true;
      }
    }
    return false;
  }, [isArchived, botPanelConnected, browserTakeoverHint, effectiveChatLive?.tools, isBotBusy, visibleTurns]);

  const latestTurnToolCount = useMemo(() => {
    const assistantTurn =
      latestTurn?.role === 'assistant'
        ? latestTurn
        : !isBotBusy && visibleTurns[visibleTurns.length - 1]?.role === 'assistant'
          ? visibleTurns[visibleTurns.length - 1]
          : undefined;
    const turnToolsCount = assistantTurn ? countToolsInList(collectTurnTools(assistantTurn)) : 0;
    const liveTools = effectiveChatLive?.tools;
    let liveToolsCount = 0;
    if (isBotBusy && Array.isArray(liveTools) && liveTools.length > 0) {
      const parentIdsWithChildren = new Set<string>();
      for (const slot of liveTools) {
        if (slot?.parentCallId) parentIdsWithChildren.add(slot.parentCallId);
      }
      for (const slot of liveTools) {
        if (!slot) continue;
        if (slot.name === 'codemode' && parentIdsWithChildren.has(slot.callId)) continue;
        liveToolsCount += 1;
      }
    }
    return Math.max(turnToolsCount, liveToolsCount);
  }, [latestTurn, visibleTurns, isBotBusy, effectiveChatLive?.tools]);

  const handleSubmitQuestionnaire = useCallback(
    async (installationId: string, input: QuestionnaireSubmitPayload) => {
      const capturedBotKey = activeBotKeyRef.current;
      const result = await onSubmitQuestionnaire(installationId, input);
      if (!input.cancelled && activeBotKeyRef.current === capturedBotKey) {
        triggerTransientMascot('approving');
      }
      return result;
    },
    [onSubmitQuestionnaire, triggerTransientMascot],
  );

  const handleSubmitVaultUnlock = useCallback(
    async (input: VaultUnlockSubmitPayload) => {
      const capturedBotKey = activeBotKeyRef.current;
      const result = await onSubmitVaultUnlock(input);
      if (input.cancelled !== true && activeBotKeyRef.current === capturedBotKey) {
        const status =
          result && typeof result === 'object' && 'status' in result
            ? (result as { status?: unknown }).status
            : undefined;
        if (status === undefined || status === 'unlocked') {
          triggerTransientMascot('approving');
        }
      }
      return result;
    },
    [onSubmitVaultUnlock, triggerTransientMascot],
  );

  const handleRespondGoogleApproval = useCallback(
    async (input: GoogleApprovalSubmitPayload) => {
      const capturedBotKey = activeBotKeyRef.current;
      const result = await onRespondGoogleApproval(input);
      if (input.cancelled !== true && activeBotKeyRef.current === capturedBotKey) {
        triggerTransientMascot('approving');
      }
      return result;
    },
    [onRespondGoogleApproval, triggerTransientMascot],
  );

  const handleConfirmTaskPlanFromTurn = useCallback(
    async (taskId: string) => {
      const capturedBotKey = activeBotKeyRef.current;
      await onConfirmTaskPlanFromTurn(taskId);
      if (activeBotKeyRef.current === capturedBotKey) {
        triggerTransientMascot('approving');
      }
    },
    [onConfirmTaskPlanFromTurn, triggerTransientMascot],
  );

  const handleAnswerTaskPromptFromTurn = useCallback(
    async (taskId: string, answer: string) => {
      const capturedBotKey = activeBotKeyRef.current;
      await onAnswerTaskPromptFromTurn(taskId, answer);
      if (activeBotKeyRef.current === capturedBotKey) {
        triggerTransientMascot('approving');
      }
    },
    [onAnswerTaskPromptFromTurn, triggerTransientMascot],
  );

  const handleConfirmTaskPlanFromBanner = useCallback(
    async (taskId: string, expectedRevision?: number) => {
      const capturedBotKey = activeBotKeyRef.current;
      await onConfirmTaskPlanFromBanner(taskId, expectedRevision);
      if (activeBotKeyRef.current === capturedBotKey) {
        triggerTransientMascot('approving');
      }
    },
    [onConfirmTaskPlanFromBanner, triggerTransientMascot],
  );

  const handleAnswerTaskPromptFromBanner = useCallback(
    async (taskId: string, answer: string, expectedRevision?: number) => {
      const capturedBotKey = activeBotKeyRef.current;
      await onAnswerTaskPromptFromBanner(taskId, answer, expectedRevision);
      if (activeBotKeyRef.current === capturedBotKey) {
        triggerTransientMascot('approving');
      }
    },
    [onAnswerTaskPromptFromBanner, triggerTransientMascot],
  );

  const handleRunSlashCommand = useCallback(
    async (command: SlashCommandName): Promise<boolean> => {
      const capturedBotKey = activeBotKeyRef.current;
      try {
        return await onRunSlashCommand(command);
      } catch (err) {
        if (activeBotKeyRef.current === capturedBotKey) {
          triggerTransientMascot('confused');
        }
        throw err;
      }
    },
    [onRunSlashCommand, triggerTransientMascot],
  );

  const handleSendLocalMessage = useCallback(
    (delivery: TurnDeliveryMode) => {
      if (localDraftLocked || isPreLlmChat || isStoppingChat) return;
      if (scopedEditing) {
        if (canEditHistoryTurn && !localFileUploading) onSubmitEditedTurn();
        return;
      }
      const trimmed = effectiveLocalDraft.trim();
      const hasOnlyText =
        !hasCenterFileRefs(effectiveLocalBodyParts) &&
        effectiveLocalAttachments.length === 0 &&
        !hasLocalPastedTexts;
      if (
        hasOnlyText &&
        /^\/[a-zA-Z0-9_-]+$/.test(trimmed) &&
        !parseSlashCommand(trimmed) &&
        !parseUiSlashCommand(trimmed) &&
        slash.matches.length === 0
      ) {
        triggerTransientMascot('confused');
      }
      onSendMessage(delivery);
    },
    [
      localDraftLocked, isPreLlmChat, isStoppingChat, scopedEditing, canEditHistoryTurn, localFileUploading, onSubmitEditedTurn,
      effectiveLocalDraft,
      effectiveLocalBodyParts,
      effectiveLocalAttachments.length,
      hasLocalPastedTexts,
      slash.matches.length,
      onSendMessage,
      triggerTransientMascot,
    ],
  );
  const displayGroups = useMemo(
    () => groupScheduleTurnsForDisplay(visibleTurns, { forceExpand: chatSearchActive }),
    [visibleTurns, chatSearchActive],
  );
  const lastVisibleTurn = visibleTurns[visibleTurns.length - 1];
  const findContentVersion = `${activeBot.key}:${visibleTurns.length}:${lastVisibleTurn?.id ?? ''}:${lastVisibleTurn?.text.length ?? 0}:${displayGeneratingText.length}`;
  useInChatFindShortcut({
    enabled: visible && !anyDrawerOpen,
    onOpen: () => {
      if (!chatSearchOpen) onToggleChatSearch();
    },
  });
  const localSteerPreviewActive =
    visible &&
    !isRemoteComposer &&
    !coarsePointer &&
    !scopedEditing &&
    !isVoiceActive &&
    canSteerLocal &&
    hasLocalDraft &&
    !isPreLlmChat &&
    !isStoppingChat &&
    !sendingReceipt &&
    !editSubmitting &&
    Boolean(activeChatScope) &&
    !action.busy &&
    !slashBusy &&
    !imageUploading &&
    !isDeletingActiveBot;
  const localSteerModifierHeld = useModifierSteerPreview(localSteerPreviewActive);
  const steerModifierLabel = useMemo(() => getSteerModifierLabel(), []);
  const handleQuoteSelection = useCallback(
    (payload: { turnId: string; text: string }) => {
      if (activeBot.archivedAt || scopedEditing || !onSetActiveQuote) return;
      const matched = visibleTurns.find(item => item.id === payload.turnId);
      const author = matched?.role === 'user' ? t('我', 'You') : matched?.attribution?.name || activeBot.role;
      onSetActiveQuote({ turnId: payload.turnId, text: payload.text, author });
      if (!isRemoteComposer) {
        requestAnimationFrame(() => composerEditorRef.current?.focus());
      }
    },
    [activeBot.archivedAt, activeBot.role, scopedEditing, onSetActiveQuote, visibleTurns, isRemoteComposer, composerEditorRef, t],
  );
  const activeRemoteDockItems =
    !isArchived && isRemoteComposer && remoteDockState.botKey === activeBot.key
      ? remoteDockState.items
      : EMPTY_DOCK_ITEMS;
  const showBrowserStrip = Boolean(
    !isArchived &&
      botPanelConnected &&
      browserTakeoverHint &&
      onOpenBrowser,
  );
  const showLocalQueueStrip =
    !isArchived &&
    !isRemoteComposer &&
    !scopedEditing &&
    localQueuedStripItems.length > 0;
  const hasTaskPrompt = Boolean(
    !isArchived &&
      activeBotBannerTask &&
      isTaskWaitingForBot(activeBotBannerTask, activeBot.deviceId, activeBot.botId) &&
      activeBotBannerTask.pendingPrompt,
  );
  const hasTaskQuote = !isArchived && !hasTaskPrompt && Boolean(activeBotTaskContext.showQuoteStrip && activeBotBannerTask);

  const chatTopMenuItems = useMemo<PopoverMenuItem[]>(() => {
    const items: PopoverMenuItem[] = [
      {
        key: 'profile',
        label: t('查看资料', 'View Profile'),
        icon: <User size={18} aria-hidden="true" />,
        onSelect: () => onOpenBotProfile(activeBot),
      },
      {
        key: 'dms',
        label: t('查看 Bot 私聊', 'View Bot DMs'),
        icon: <MessageSquare size={18} aria-hidden="true" />,
        onSelect: () => onOpenBotDmList(activeBot),
      },
    ];
    if (onOpenBrowser) {
      items.push({
        key: 'browser',
        label: t('Bot 浏览器', 'Bot Browser'),
        icon: <Globe size={18} aria-hidden="true" />,
        onSelect: () => onOpenBrowser(),
      });
    }
    items.push({
      key: 'search',
      label: t('在聊天中查找', 'Search in Chat'),
      icon: <Search size={18} aria-hidden="true" />,
      onSelect: () => onToggleChatSearch(),
    });
    items.push({
      key: 'density',
      label: t('紧凑视图', 'Compact view'),
      icon: <Minimize2 size={18} aria-hidden="true" />,
      checked: density === 'compact',
      onSelect: toggleDensity,
    });
    if (!activeBot.isPrimary && !activeBot.archivedAt) {
      items.push({
        key: 'primary',
        label: t('设为主 Bot', 'Set as Primary Bot'),
        icon: <Star size={18} aria-hidden="true" />,
        onSelect: () => onSetPrimaryBot(activeBot),
      });
      items.push({
        key: 'archive',
        label: t('归档 Bot', 'Archive Bot'),
        icon: <Archive size={18} aria-hidden="true" />,
        onSelect: () => onRequestArchiveBot(activeBot),
      });
    }
    if (Boolean(activeBot.archivedAt)) {
      items.push({
        key: 'unarchive',
        label: t('恢复 Bot', 'Unarchive Bot'),
        icon: <RotateCcw size={18} aria-hidden="true" />,
        onSelect: () => onUnarchiveBot(activeBot),
      });
    }
    if (!activeBot.isPrimary) {
      items.push({
        key: 'delete',
        label: t('永久删除 Bot', 'Permanently Delete Bot'),
        icon: <Trash2 size={18} aria-hidden="true" />,
        danger: true,
        onSelect: () => onRequestDeleteBot(activeBot),
      });
    }
    if (!activeBot.archivedAt) {
      items.push({
        key: 'clear',
        label: t('清空当前对话', 'Clear History'),
        icon: <Trash2 size={18} aria-hidden="true" />,
        danger: true,
        separatorBefore: true,
        onSelect: () => onOpenClearConfirm(),
      });
    }
    return items;
  }, [
    activeBot,
    onOpenBotProfile,
    onOpenBotDmList,
    onOpenBrowser,
    onToggleChatSearch,
    density,
    toggleDensity,
    onSetPrimaryBot,
    onRequestArchiveBot,
    onUnarchiveBot,
    onRequestDeleteBot,
    onOpenClearConfirm,
    t,
  ]);

  const dockItems = useMemo<ConditionDockItem[]>(() => {
    if (isArchived) return [];
    const items: ConditionDockItem[] = [];

    if (activeRemoteDockItems.length > 0) {
      items.push(...activeRemoteDockItems);
    }

    if (activeDockedQa) {
      items.push({
        id: 'active-questionnaire',
        priority: 90,
        tone: 'info',
        label: t('待回答问题', 'Questions'),
        collapsible: false,
        render: () => (
          <QuestionnaireCard
            key={activeDockedQa.key}
            presentation={activeDockedQa.presentation}
            active
            docked
            collapsible
            disabled={Boolean(activeBot.archivedAt) || !botPanelConnected}
            onSubmit={input => handleSubmitQuestionnaire(activeDockedQa.presentation.installationId, input)}
            t={t}
          />
        ),
      });
    }

    if (showBrowserStrip && onOpenBrowser && browserTakeoverHint) {
      items.push({
        id: 'browser-takeover',
        priority: 85,
        tone: 'attention',
        label: t('浏览器接管', 'Browser takeover'),
        defaultExpanded: true,
        render: () => (
          <button
            type="button"
            className="gws-browser-strip"
            onClick={onOpenBrowser}
            aria-label={t('打开 Bot 浏览器接管页面', 'Open Bot browser to take over')}
          >
            <span className="gws-browser-strip-left">
              <Globe size={16} aria-hidden="true" />
              <span>{browserTakeoverHint}</span>
            </span>
            <ChevronUp size={16} aria-hidden="true" />
          </button>
        ),
      });
    }

    if (hasTaskPrompt && activeBotBannerTask?.pendingPrompt) {
      const promptKind = activeBotBannerTask.pendingPrompt.kind;
      items.push({
        id: 'task-prompt',
        priority: 80,
        tone: 'attention',
        label: promptKind === 'plan' ? t('待确认安排', 'Confirm plan') : t('待你回应', 'Awaiting reply'),
        badge:
          activeBotTaskContext.waitingTasks.length > 1
            ? `${activeBotTaskContext.waitingIndex + 1}/${activeBotTaskContext.waitingTasks.length}`
            : undefined,
        defaultExpanded: true,
        render: () => (
          <TaskChatPromptBanner
            variant="mobile"
            embeddedInDock
            botDeviceId={activeBot.deviceId}
            botId={activeBot.botId}
            task={activeBotBannerTask}
            focusedStep={activeBotFocusedStep}
            showQuoteStrip={activeBotTaskContext.showQuoteStrip}
            waitingTasksCount={activeBotTaskContext.waitingTasks.length}
            waitingTaskIndex={activeBotTaskContext.waitingIndex}
            bots={taskBotOptions}
            busy={taskBannerBusy}
            onClearQuote={onClearJumpedTaskQuote}
            onCycleWaitingTask={onCycleWaitingTask}
            onConfirmPlan={handleConfirmTaskPlanFromBanner}
            onOpenTaskDetail={onOpenTaskDetail}
            onAnswerPrompt={handleAnswerTaskPromptFromBanner}
          />
        ),
      });
    }

    if (scopedEditing) {
      items.push({
        id: 'edit-turn',
        priority: 45,
        tone: 'info',
        label: t('编辑消息', 'Editing'),
        collapsible: false,
        render: () => (
          <ComposerEditBanner
            disabled={editSubmitting || !scopedEditing}
            onCancel={onCancelEditTurn}
            tr={t}
          />
        ),
      });
    }

    if (activeQuote && !scopedEditing) {
      items.push({
        id: 'quote-reply',
        priority: 40,
        tone: 'info',
        label: t('引用回复', 'Quote reply'),
        collapsible: false,
        render: () => (
          <QuoteReplyBanner
            quote={activeQuote}
            disabled={editSubmitting}
            onJump={turnId => jumpToTurnElement(chatScrollRef.current, turnId)}
            onCancel={() => onSetActiveQuote?.(null)}
            tr={t}
          />
        ),
      });
    }

    if (showLocalQueueStrip) {
      items.push({
        id: 'local-queue',
        priority: 30,
        tone: 'neutral',
        label: t('排队消息', 'Queue'),
        badge: localQueuedStripItems.length,
        defaultExpanded: true,
        render: () => (
          <PendingQueueStrip
            items={localQueuedStripItems}
            disabled={queueActionBusy || isStoppingBot}
            canSteer={canSteerLocal}
            onRecall={item => onRecallLocalQueuedItem(item, true)}
            onRecallAll={onRecallAllLocalQueued}
            onDiscard={item => onRecallLocalQueuedItem(item, false)}
            onSteer={canSteerLocal ? onSteerLocalQueuedItem : undefined}
            tr={t}
          />
        ),
      });
    }

    if (hasTaskQuote && activeBotBannerTask) {
      items.push({
        id: 'task-quote',
        priority: 10,
        tone: 'neutral',
        label: t('关联任务', 'Linked task'),
        defaultExpanded: true,
        render: () => (
          <TaskChatPromptBanner
            variant="mobile"
            embeddedInDock
            botDeviceId={activeBot.deviceId}
            botId={activeBot.botId}
            task={activeBotBannerTask}
            focusedStep={activeBotFocusedStep}
            showQuoteStrip={activeBotTaskContext.showQuoteStrip}
            waitingTasksCount={activeBotTaskContext.waitingTasks.length}
            waitingTaskIndex={activeBotTaskContext.waitingIndex}
            bots={taskBotOptions}
            busy={taskBannerBusy}
            onClearQuote={onClearJumpedTaskQuote}
            onCycleWaitingTask={onCycleWaitingTask}
            onConfirmPlan={handleConfirmTaskPlanFromBanner}
            onOpenTaskDetail={onOpenTaskDetail}
            onAnswerPrompt={handleAnswerTaskPromptFromBanner}
          />
        ),
      });
    }

    return items;
  }, [
    isArchived,
    activeRemoteDockItems,
    activeDockedQa,
    activeBot.archivedAt,
    botPanelConnected,
    handleSubmitQuestionnaire,
    showBrowserStrip,
    onOpenBrowser,
    browserTakeoverHint,
    hasTaskPrompt,
    hasTaskQuote,
    activeBot.deviceId,
    activeBot.botId,
    activeBotBannerTask,
    activeBotFocusedStep,
    activeBotTaskContext.showQuoteStrip,
    activeBotTaskContext.waitingTasks.length,
    activeBotTaskContext.waitingIndex,
    taskBotOptions,
    taskBannerBusy,
    onClearJumpedTaskQuote,
    onCycleWaitingTask,
    handleConfirmTaskPlanFromBanner,
    onOpenTaskDetail,
    handleAnswerTaskPromptFromBanner,
    scopedEditing,
    editSubmitting,
    onCancelEditTurn,
    activeQuote,
    chatScrollRef,
    onSetActiveQuote,
    showLocalQueueStrip,
    localQueuedStripItems,
    queueActionBusy,
    isStoppingBot,
    canSteerLocal,
    onRecallLocalQueuedItem,
    onRecallAllLocalQueued,
    onSteerLocalQueuedItem,
    t,
  ]);


  const handleTopBarBack = useCallback(() => {
    if (chatSearchOpen) {
      onCloseChatSearch();
      return;
    }
    if (scopedEditing) {
      if (!editSubmitting) onCancelEditTurn();
      return;
    }
    onBack();
  }, [chatSearchOpen, onCloseChatSearch, scopedEditing, editSubmitting, onCancelEditTurn, onBack]);

  const sendLabel = scopedEditing ? t('保存并重发', 'Save & resend')
    : isLlmRunningChat ? t('排队发送', 'Queue message') : t('发送', 'Send');
  const composerOptions = !isLocalVoiceActive ? (
    <div className="grok-composer-meta-row">
      <QuickModelEffortPopover
        api={remoteApi && modelBrokerIdentity ? remoteApi : undefined}
        identity={modelBrokerIdentity}
        deviceId={modelTargetDeviceId}
        botId={activeBot.botId}
        fallbackBot={activeBot}
        connectedToCenter={connectedToCenter}
        disabled={isArchived}
        open={modelPopoverOpen}
        onOpenChange={onModelPopoverOpenChange}
        onOpenFullSettings={onOpenModelSettings}
        onModelSwitched={onModelSwitched}
        align="start"
        side="top"
      />
      <ContextUsageMeter
        status={contextStatus}
        loading={contextStatusLoading}
        onOpen={onRefreshContextStatus}
        onCompact={() => handleRunSlashCommand('/compact')}
        compactDisabled={
          isArchived ||
          !botPanelConnected ||
          Boolean(slashBusy) ||
          (activeBot.hostKind === 'remote' && (!remoteConnected || activeBot.online === false))
        }
        compacting={slashBusy === '/compact'}
        open={contextPopoverOpen}
        onOpenChange={onContextPopoverOpenChange}
        align="end"
        side="top"
      />
    </div>
  ) : null;

  return (
    <main
      className={`bot-chat-view grok-page-enter${anyDrawerOpen ? ' is-scaled' : ''}${chatSearchActive ? ' is-searching' : ''}`}
      data-chat-density={density}
      aria-hidden={!visible || undefined}
      style={visible ? undefined : { display: 'none' }}
    >
      {/* Floating Top Header Bar: single 44px identity trigger + ConnectionStatusPopover + PopoverMenu */}
      <header className="grok-chat-floating-header">
        <button
          type="button"
          className="grok-floating-circle-btn grok-chat-header-back"
          aria-label={t('返回', 'Back')}
          onClick={handleTopBarBack}
        >
          <ArrowLeft size={20} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="grok-chat-center-pill grok-chat-identity-btn"
          onClick={() => onOpenBotProfile(activeBot)}
          aria-label={[activeBot.role, offlineLabel, deviceLabel, t('查看资料与设定', 'View profile & settings')].filter(Boolean).join(' ')}
        >
          <GrokBotAvatar
            preset={activeBotPreset}
            isPrimary={activeBot.isPrimary}
            platformBadge={<PlatformLogoIcon platform={activeBot.platform} size={11} />}
            busy={isBotBusy}
            reflecting={Boolean(effectiveChatLive?.learning?.active)}
            offline={activeBot.online === false}
            size={36}
          />
          <span className="grok-chat-pill-meta">
            <span className="grok-chat-pill-name" title={activeBot.role}>{activeBot.role}</span>
            <span className="grok-chat-pill-sub">
              {offlineLabel ? <span className="is-danger">{offlineLabel}</span> : null}
              <span className="grok-chat-pill-sub-text" title={deviceLabel}>{deviceLabel}</span>
            </span>
          </span>
        </button>

        <ConnectionStatusPopover
          phase={connectionPhase}
          reason={connectionDetail.trim() || centerConn.error.trim() || null}
          compact
          align="end"
          side="bottom"
          onRetry={onRetryConnection}
          retrying={ipcReconnecting}
          onOpenSettings={onOpenCenterSettings}
        />

        <PopoverMenu
          open={visible && chatTopMenuOpen}
          onOpenChange={next => {
            if (next) {
              if (!chatTopMenuOpen) onToggleChatTopMenu();
            } else if (chatTopMenuOpen) {
              onCloseChatTopMenu();
            }
          }}
          align="end"
          side="bottom"
          ariaLabel={t('更多选项', 'More options')}
          items={chatTopMenuItems}
          trigger={({ triggerProps }) => (
            <button
              {...triggerProps}
              type="button"
              className="grok-floating-circle-btn grok-chat-header-more"
              aria-label={t('更多选项', 'More options')}
            >
              <MoreHorizontal size={20} aria-hidden="true" />
            </button>
          )}
        />
      </header>

      <InChatFindBar
        open={visible && chatSearchOpen}
        query={chatSearchQuery}
        onQueryChange={onChangeChatSearchQuery}
        onClose={onCloseChatSearch}
        containerRef={chatScrollRef}
        contentVersion={findContentVersion}
        className="grok-chat-find-bar"
      />

      <section
        className="bot-chat-messages"
        ref={chatScrollRef}
        onScroll={onMessagesScroll}
        onWheel={onCancelJumpToBottom}
        onTouchStart={onCancelJumpToBottom}
        onClick={() => {
          if (composerMenuOpen) onCloseComposerMenu();
          if (chatTopMenuOpen) onCloseChatTopMenu();
        }}
      >
        {/* C7: 骨架屏、搜索无结果与空态统一放在同一绝对定位层内交叉淡入淡出，零布局位移 */}
        <div
          className={`bot-chat-empty-overlay${showEmptyOverlay ? ' is-visible' : ''}`}
          aria-hidden={!showEmptyOverlay || undefined}
        >
          <div
            className={`bot-chat-state-layer${showSkeletonState ? ' is-active' : ''}`}
            role={showSkeletonState ? 'status' : undefined}
            aria-label={showSkeletonState ? t('正在加载历史消息…', 'Loading message history…') : undefined}
            aria-hidden={!showSkeletonState || undefined}
          >
            <div className="bot-chat-skeleton">
              <div className="bot-chat-skeleton-bar is-short" aria-hidden="true" />
              <div className="bot-chat-skeleton-bar is-wide" aria-hidden="true" />
              <div className="bot-chat-skeleton-bar is-medium" aria-hidden="true" />
            </div>
          </div>

          <div
            className={`bot-chat-state-layer is-interactive${showBotEmptyState ? ' is-active' : ''}`}
            aria-hidden={!showBotEmptyState || undefined}
          >
            <div className="bot-chat-empty">
              <GrokBotEmptyHero
                botKey={activeBot.key}
                roleName={activeBot.role}
                preset={activeBotPreset}
                isPrimary={activeBot.isPrimary}
                starBadge={activeBot.isPrimary}
                platformBadge={<PlatformLogoIcon platform={activeBot.platform} size={11} />}
                offline={activeBot.online === false}
                size={76}
                isActive={visible && showBotEmptyState}
                tabIndex={visible && showBotEmptyState ? 0 : -1}
              />
              <h2>{activeBot.role}</h2>
              <p>
                {activeBot.description ||
                  t('点击顶部名称可管理头像、人设、定时任务与电脑屏幕。', 'Tap the top pill to manage avatar, persona, schedules, and computer screen.')}
              </p>
              <button
                type="button"
                className="grok-profile-edit-pill"
                style={{ marginTop: 4 }}
                tabIndex={visible && showBotEmptyState ? 0 : -1}
                aria-label={t(`查看资料：${activeBot.role}`, `View profile: ${activeBot.role}`)}
                onClick={() => onOpenBotProfile(activeBot)}
              >
                {t('查看资料', 'View profile')}
              </button>
            </div>
          </div>
        </div>

        <div ref={chatMessagesContentRef} className="bot-chat-messages-content">
          <div className="bot-chat-turns-list">
            {(() => {
              const editingTargetIdx = scopedEditing
                ? visibleTurns.findIndex(item => item.role === 'user' && item.entryId === scopedEditing.entryId)
                : -1;
              const renderScheduleTriggerExtra = (triggerTurn: ChatTurn) =>
                triggerTurn.attachments && triggerTurn.attachments.length > 0 ? (
                  <SentAttachments attachments={triggerTurn.attachments} fetcher={turnAttachmentFetcher} />
                ) : null;
              const renderTurn = (turn: ChatTurn, turnIdx: number) => {
                const isLastTurn = turnIdx === visibleTurns.length - 1;
                const isLastAssistantTurn = turn.role === 'assistant' && isLastTurn;
                const isStreamingTurn =
                  Boolean(turn.isStreaming) || (isLastTurn && (isBotBusy || Boolean(displayGeneratingText)));
                const showTurnDuration =
                  turn.role === 'assistant' &&
                  typeof turn.durationMs === 'number' &&
                  turn.durationMs > 0 &&
                  !(isLastAssistantTurn && isBotBusy);
                const attribution = turn.attribution;
                const isDmTurn = isBotDmTurn(turn);
                const isEditingTarget = editingTargetIdx === turnIdx;
                const isAfterEditingTarget = editingTargetIdx !== -1 && turnIdx > editingTargetIdx;
                const turnEditable = canEditHistoryTurn && isEditablePrimaryUserTurn(turn);
                const copyText = resolveAssistantCopyText(turn);
                const isAssistantFailure = turn.role === 'assistant' && Boolean(turn.error);
                const retryRequestId = isLastTurn ? retryableAdmissionId : null;
                const showArticle =
                  !isAssistantFailure ||
                  hasAssistantVisibleContent(turn) ||
                  Boolean(turn.publishedFiles?.length);
                const failureDetail = isAssistantFailure ? resolveAssistantFailureDetail(
                  turn.error === 'model_error' && turn.id === latestTurn?.id && activityFailure
                    ? activityFailure : turn.error,
                  t,
                ) : '';
                const hasBubbleActions = Boolean(copyText.trim() || turnEditable || retryRequestId);
                const canQuoteTurn = Boolean(!activeBot.archivedAt && !scopedEditing && onSetActiveQuote && copyText.trim());
                const openMessageActions = () => {
                  if (composerMenuOpen) onCloseComposerMenu();
                  if (chatTopMenuOpen) onCloseChatTopMenu();
                  onOpenBubbleActions({ turn, editable: turnEditable, retryRequestId });
                };
                const showActionSheet = coarsePointer && hasBubbleActions;
                const handleQuoteTurn = (textToQuote: string) => {
                  if (activeBot.archivedAt || scopedEditing || !onSetActiveQuote || !textToQuote.trim()) return;
                  const author = turn.role === 'user' ? t('我', 'You') : turn.attribution?.name || activeBot.role;
                  onSetActiveQuote({ turnId: turn.id, text: textToQuote.trim(), author });
                  if (!isRemoteComposer) {
                    requestAnimationFrame(() => composerEditorRef.current?.focus());
                  }
                };
                const renderUserText = () =>
                  turn.bodyParts && hasCenterFileRefs(turn.bodyParts) ? (
                    <InlineFileBody
                      text={turn.text}
                      bodyParts={turn.bodyParts}
                      libraryId={currentLibraryId}
                      resolvedMap={resolvedFileMap}
                      onClickFile={openFilePreviewFromRef}
                      onDownloadFile={handleDownloadFromRef}
                    />
                  ) : turn.text ? (
                    <Markdown text={turn.text} />
                  ) : null;
                const renderPublishedFiles = () =>
                  turn.role === 'assistant' && turn.publishedFiles && turn.publishedFiles.length > 0 ? (
                    <div
                      className="cf-published-cards"
                      style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}
                    >
                      {turn.publishedFiles.map(pres => (
                        <PublishedFileCard
                          key={pres.fileId}
                          presentation={pres}
                          resolved={resolvedFileMap.get(pres.fileId) ?? null}
                          onPreview={file => setPreviewFile(file)}
                          onDownload={file => void handleDownloadCenterFile(file)}
                        />
                      ))}
                    </div>
                  ) : null;
                const renderAssistantBody = (insideDm: boolean) => (
                  <AssistantTurnBody
                    trackEntryIds
                    turn={turn}
                    isLive={isLastAssistantTurn && (isBotBusy || Boolean(displayGeneratingText))}
                    insideDm={insideDm}
                    collapseToolOutput={collapseToolOutput}
                    hideToolOutput={hideToolOutput}
                    collapseBotDm={collapseBotDm}
                    forceExpand={chatSearchActive}
                    scopeKey={toolScopeKey}
                    active={isBotBusy && !activeBot.archivedAt}
                    isLatestTurn={isLastTurn}
                    disabled={Boolean(activeBot.archivedAt) || !botPanelConnected}
                    variant="mobile"
                    suppressedQuestionnaireKey={activeDockedQa?.key}
                    googleContext={googleContext}
                    onSubmitQuestionnaire={handleSubmitQuestionnaire}
                    onSubmitVaultUnlock={handleSubmitVaultUnlock}
                    onRespondGoogleApproval={visible ? handleRespondGoogleApproval : undefined}
                    onOpenTask={onOpenTaskDetail}
                    onConfirmTaskPlan={handleConfirmTaskPlanFromTurn}
                    onAnswerTaskPrompt={handleAnswerTaskPromptFromTurn}
                    t={t}
                  />
                );

                if (isDmTurn) {
                  const dmSummary = resolveBotDmTurnSummary(turn, visibleTurns, turnIdx, t);
                  const canQuoteDm = Boolean(!activeBot.archivedAt && !scopedEditing && onSetActiveQuote && dmSummary.copyText.trim());
                  return (
                    <div
                      key={turn.id}
                      data-turn-id={turn.id}
                      className={`bot-chat-turn is-bot-dm${isStreamingTurn ? ' is-streaming' : ''}`}
                    >
                      <BotDmFoldCard
                        direction={dmSummary.direction}
                        peerLabel={dmSummary.peerLabel}
                        tag={dmSummary.tag}
                        preview={dmSummary.preview}
                        meta={dmSummary.meta}
                        status={dmSummary.status}
                        silent={dmSummary.silent}
                        defaultCollapsed={collapseBotDm}
                        forceExpand={chatSearchActive}
                      >
                        {turn.role === 'assistant' ? (
                          <>
                            {showArticle ? (
                              <div className="bot-chat-quotable" data-quotable-turn={turn.id}>
                                {renderAssistantBody(true)}
                                {renderPublishedFiles()}
                              </div>
                            ) : null}
                            {isAssistantFailure ? (
                              <GrokBotFailureRow
                                botKey={activeBot.key}
                                preset={activeBotPreset}
                                detail={failureDetail || undefined}
                                inline
                                t={t}
                              />
                            ) : null}
                          </>
                        ) : (
                          <>
                            {turn.attachments && turn.attachments.length > 0 ? (
                              <SentAttachments
                                attachments={turn.attachments}
                                fetcher={turnAttachmentFetcher}
                              />
                            ) : null}
                            <CollapsibleUserBubble text={turn.text} forceExpand={chatSearchActive}>
                              {renderUserText()}
                            </CollapsibleUserBubble>
                          </>
                        )}
                        <ChatTurnMeta
                          role={turn.role}
                          timestamp={turn.timestamp}
                          durationMs={showTurnDuration ? turn.durationMs : undefined}
                          copyText={dmSummary.copyText}
                          onQuoteReply={canQuoteDm ? () => handleQuoteTurn(dmSummary.copyText) : undefined}
                          onScrollToTop={!coarsePointer ? () => scrollTurnToTop(chatScrollRef.current, turn.id) : undefined}
                        />
                      </BotDmFoldCard>
                    </div>
                  );
                }

                return (
                  <div
                    key={turn.id}
                    data-turn-id={turn.id}
                    className={`bot-chat-turn${isStreamingTurn ? ' is-streaming' : ''}`}
                  >
                    {showArticle ? (
                      <article
                        className={`bot-chat-bubble ${isWebhookAttribution(attribution) ? 'assistant' : turn.role}${turn.role === 'user' && attribution?.kind === 'bot' ? ' is-peer' : ''}${turn.isStreaming ? ' streaming' : ''}${isEditingTarget ? ' is-editing-target' : ''}${isAfterEditingTarget ? ' is-editing-after' : ''}`}
                        onPointerDown={coarsePointer && hasBubbleActions ? e => {
                          if (e.button !== 0 && e.pointerType === 'mouse') return;
                          if ((e.target as HTMLElement | null)?.closest('a, button, input, textarea, select, details, summary, img, .cf-body-chip, .cf-inline-chip, .cf-published-card')) return;
                          cancelBubbleLongPress();
                          bubbleLongPressRef.current.startX = e.clientX;
                          bubbleLongPressRef.current.startY = e.clientY;
                          bubbleLongPressRef.current.timer = window.setTimeout(() => {
                            bubbleLongPressRef.current.timer = null;
                            if (typeof window !== 'undefined' && window.getSelection()?.toString()) return;
                            mobileHaptic('longPress');
                            openMessageActions();
                          }, 450);
                        } : undefined}
                        onPointerMove={coarsePointer && hasBubbleActions ? e => {
                          if (bubbleLongPressRef.current.timer === null) return;
                          if (Math.hypot(e.clientX - bubbleLongPressRef.current.startX, e.clientY - bubbleLongPressRef.current.startY) > 10) {
                            cancelBubbleLongPress();
                          }
                        } : undefined}
                        onPointerUp={coarsePointer && hasBubbleActions ? cancelBubbleLongPress : undefined}
                        onPointerCancel={coarsePointer && hasBubbleActions ? cancelBubbleLongPress : undefined}
                        onPointerLeave={coarsePointer && hasBubbleActions ? cancelBubbleLongPress : undefined}
                      >
                        {attribution && (
                          <MessageAttribution
                            attribution={attribution}
                            className="bot-chat-attribution"
                          />
                        )}
                        {turn.role === 'assistant' ? (
                          <div className="bot-chat-quotable" data-quotable-turn={turn.id}>
                            {renderAssistantBody(false)}
                            {renderPublishedFiles()}
                          </div>
                        ) : null}
                        {turn.role === 'user' && turn.attachments && turn.attachments.length > 0 ? (
                          <SentAttachments
                            attachments={turn.attachments}
                            fetcher={turnAttachmentFetcher}
                          />
                        ) : null}
                        {turn.role === 'user' ? (
                          <CollapsibleUserBubble text={turn.text} forceExpand={chatSearchActive}>
                            {renderUserText()}
                          </CollapsibleUserBubble>
                        ) : null}
                      </article>
                    ) : null}
                    {isAssistantFailure ? (
                      <GrokBotFailureRow
                        botKey={activeBot.key}
                        preset={activeBotPreset}
                        detail={failureDetail || undefined}
                        inline
                        t={t}
                      />
                    ) : null}
                    <ChatTurnMeta
                      role={turn.role}
                      timestamp={turn.timestamp}
                      durationMs={showTurnDuration ? turn.durationMs : undefined}
                      copyText={showActionSheet ? undefined : copyText}
                      onEdit={turnEditable && !coarsePointer ? () => onStartEditTurn(turn) : undefined}
                      onQuoteReply={canQuoteTurn && !showActionSheet ? () => handleQuoteTurn(copyText) : undefined}
                      onMore={showActionSheet ? openMessageActions : undefined}
                      onScrollToTop={!coarsePointer ? () => scrollTurnToTop(chatScrollRef.current, turn.id) : undefined}
                    />
                  </div>
                );
              };

              return displayGroups.map(group => {
                if (group.kind === 'schedule-fold-group') {
                  return (
                    <ScheduleFoldGroup
                      key={group.id}
                      id={group.id}
                      runs={group.runs}
                      forceExpand={chatSearchActive}
                      renderReply={(replyTurn, replyIdx) => renderTurn(replyTurn, replyIdx)}
                      renderTriggerExtra={triggerTurn => renderScheduleTriggerExtra(triggerTurn)}
                    />
                  );
                }
                if (group.kind === 'schedule-run') {
                  return (
                    <ScheduleRunGroup
                      key={group.id}
                      run={group}
                      forceExpandTrigger={chatSearchActive}
                      renderReply={(replyTurn, replyIdx) => renderTurn(replyTurn, replyIdx)}
                      triggerExtraContent={renderScheduleTriggerExtra(group.triggerTurn)}
                    />
                  );
                }
                return renderTurn(group.turn, group.index);
              });
            })()}
          </div>
          <SelectionQuotePopover
            containerRef={chatScrollRef}
            onQuote={handleQuoteSelection}
            disabled={!visible || Boolean(activeBot.archivedAt) || Boolean(scopedEditing) || !onSetActiveQuote}
          />
          <GrokBotWorkingSlot
            key={activeBot.key}
            botKey={activeBot.key}
            preset={activeBotPreset}
            isBusy={isBotActivityBusy(botActivity) || Boolean(sendingOptimistic)}
            isSending={Boolean(sendingOptimistic) && !isBotActivityBusy(rawBotActivity)}
            isRecovering={chatPending?.botKey === activeBot.key && (!activeChatScope || chatPending.scopeKey === activeChatScope) && chatPending.phase === 'recovering'}
            isUploading={isUploading}
            isVoiceListening={!isRemoteComposer && isLocalVoiceActive}
            voiceLevel={voiceLevel}
            awaitingResponse={awaitingResponse}
            awaitingSecurityApproval={awaitingSecurityApproval}
            toolCount={latestTurnToolCount}
            transientEvent={activeTransientEvent}
            isStreaming={Boolean(displayGeneratingText)}
            activeTool={displayLiveTool}
            activeToolName={displayLiveToolName}
            hasThinking={Boolean(
              visibleTurns[visibleTurns.length - 1]?.role === 'assistant' &&
                visibleTurns[visibleTurns.length - 1]?.thinking &&
                !displayGeneratingText,
            )}
            queuedCount={effectiveChatLive?.queuedCount ?? 0}
            activity={botActivity}
            learning={effectiveChatLive?.learning ?? null}
            onOpenLearnedSkills={onOpenLearnedSkills}
            hasError={latestTurnHasError || rawBotActivity.phase === 'failed' || Boolean(effectiveFailureNotice) || (chatReceipt?.status === 'unanswered' && !receiptUserCancelled && submissionInCurrentEpoch)}
            startedAt={activeTurnStartedAt}
            failure={slotFailure}
            slotNotice={workingSlotNotice}
            reserveSlot
            t={t}
          />
        </div>
      </section>

      <footer ref={composerAreaRef} className="grok-chat-composer-area">
        {/* Floating jump-to-latest pill when scrolled away from bottom */}
        <div className="grok-composer-floating-dock">
          {chatHasNewContent && !chatSearchOpen ? (
            <div className="bot-chat-jump-anchor">
              <button
                type="button"
                className="bot-chat-jump-latest"
                aria-label={t('跳到最新消息', 'Jump to latest')}
                onClick={onJumpToLatest}
              >
                <span aria-hidden="true">↓</span>
                <span>{t('新消息', 'New messages')}</span>
              </button>
            </div>
          ) : null}
        </div>

        {/* Unified priority-ordered ConditionDock above composer */}
        <ConditionDock key={activeBot.key} items={dockItems} className="chat-condition-dock" />

        {!visible ? null : activeBot.archivedAt ? (
          <div className="grok-card-group composer-archived-banner" role="status">
            <span className="composer-archived-banner-text">
              {t(`该 Bot 已归档（14 天保留期剩余 ${formatArchivedRemainingDays(activeBot.archivedAt)} 天），当前为只读历史`, `Archived (${formatArchivedRemainingDays(activeBot.archivedAt)}d left of 14d retention) · Read-only history`)}
            </span>
            <div className="composer-archived-banner-actions">
              <button
                type="button"
                className="grok-done-pill-btn"
                disabled={action.busy}
                onClick={() => onUnarchiveBot(activeBot)}
              >
                {t('立即恢复', 'Restore')}
              </button>
              {!activeBot.isPrimary && (
                <button
                  type="button"
                  className="hub-outline-btn danger"
                  disabled={action.busy}
                  onClick={() => onRequestDeleteBot(activeBot)}
                >
                  {t('永久删除 Bot', 'Permanently Delete')}
                </button>
              )}
            </div>
          </div>
        ) : isRemoteComposer && activeBot.remoteIdentity && remoteApi ? (
          <RemotePendingComposer
            key={activeBot.key}
            composerOptions={composerOptions}
            editorSession={localDraftSessionKey}
            queueEditorRef={remoteQueueEditorRef}
            api={remoteApi}
            identity={activeBot.remoteIdentity}
            botId={activeBot.botId}
            conversationId={activeBot.primaryConversationId}
            botRole={activeBot.role}
            activity={botActivity}
            turnAdmission={chatTurnAdmission}
            liveQueuedItems={effectiveChatLive?.queuedItems}
            editingTurn={scopedEditing}
            canSubmitEdit={canEditHistoryTurn}
            editSubmitting={editSubmitting}
            onChangeEditTurn={handleChangeRemoteEditTurn}
            onCancelEditTurn={onCancelEditTurn}
            onSubmitEditTurn={onSubmitEditedTurn}
            online={remoteConnected && activeBot.online !== false}
            onOffline={() => onShowOfflineNotice(t('目标离线，请恢复连接后再试。', 'Target offline; try again after reconnecting.'))}
            composerMenuOpen={visible && composerMenuOpen}
            onToggleComposerMenu={onToggleComposerMenu}
            onRunCommand={handleRunSlashCommand}
            commandBusy={Boolean(slashBusy)}
            canStop={canStopBot}
            stopping={isStoppingBot}
            showComposerStop={showComposerStop}
            onRequestStop={onRequestStop}
            onAbort={onAbortRemote}
            pending={activeChatScope && chatPending?.scopeKey === activeChatScope && chatPending.botKey === activeBot.key ? chatPending : undefined}
            readRecoveryEntry={readRemoteRecoveryEntry}
            blocked={sendingReceipt && (!chatPending || (chatPending.scopeKey === activeChatScope && chatPending.botKey === activeBot.key))}
            onStarted={onRemoteStarted}
            onPersist={onRemotePersist}
            onQueued={onRemoteQueued}
            onAccepted={onRemoteAccepted}
            onUnconfirmed={onRemoteUnconfirmed}
            onClearPending={onRemoteClearPending}
            onUserSend={onForceScrollBottom}
            pendingQuote={pendingRemoteQuote}
            onConsumedQuote={onConsumedRemoteQuote}
            pendingFileQuote={
              visible && pendingFileQuote && pendingFileQuote.botKey === activeBot.key
                ? { seq: pendingFileQuote.seq, files: pendingFileQuote.files }
                : null
            }
            onConsumedFileQuote={onConsumedFileQuote}
            filesTransport={remoteFilesTransport}
            onPreviewFile={openFilePreviewFromRef}
            taskContext={{
              scopeKey: taskScopeKey,
              botKey: activeBot.key,
              deviceId: activeBot.deviceId,
              botId: activeBot.botId,
              botRole: activeBot.role,
              linkedTask: activeBotTaskContext.linkedTask,
              prefix: activeBotTaskContext.taskPrefix,
            }}
            onTaskMessageSent={onTaskMessageSent}
            onDockItemsChange={onRemoteDockItemsChange}
            hideInlineEditBanner
            activeQuote={activeQuote}
            onClearQuote={() => onSetActiveQuote?.(null)}
            onRestoreQuote={quote => onSetActiveQuote?.(quote)}
            onOpenModel={onOpenChatModel}
            onOpenContext={onOpenChatContext}
          />
        ) : activeBot.hostKind === 'remote' ? (
          <p className="hint" role="status">{t('连接目标设备后可输入消息。', 'Connect to the device to enter a message.')}</p>
        ) : (
          <>
            <ComposerSlashPopover
              open={visible && slash.open}
              query={effectiveLocalDraft}
              listboxId={slash.listboxId}
              matches={slash.matches}
              activeIndex={slash.activeIndex}
              optionProps={slash.optionProps}
              anchorRef={localComposerRowRef}
            />

            <div className="grok-composer-previews">
            <SmoothExpand open={localUploadItems.length > 0}>
              {localUploadItems.length > 0 ? (
                <div style={{ marginBottom: 6 }}>
                  <UploadProgressStrip
                    items={localUploadItems}
                    onCancel={
                      filesTransport?.cancelUpload
                        ? taskId => void filesTransport.cancelUpload!(taskId).catch(() => {})
                        : undefined
                    }
                    onDismiss={taskId =>
                      setLocalUploadState(prev =>
                        prev.botKey === activeBot.key
                          ? { botKey: prev.botKey, items: prev.items.filter(item => item.taskId !== taskId) }
                          : prev,
                      )
                    }
                  />
                </div>
              ) : null}
            </SmoothExpand>

            <SmoothExpand open={hasLocalPastedTexts}>
              {hasLocalPastedTexts ? (
                <TextAttachmentPills
                  attachments={localPastedTexts}
                  disabled={localDraftLocked}
                  onRemove={id => onRemoveLocalPastedText?.(id)}
                />
              ) : null}
            </SmoothExpand>

            <SmoothExpand open={effectiveLocalAttachments.length > 0}>
              {effectiveLocalAttachments.length > 0 ? (
                <div className="attachments" role="group" aria-label={t('附件', 'Attachments')}>
                  {effectiveLocalAttachments.map((att, index) => (
                    <ImageAttachmentThumb
                      key={`${activeBot.key}:${att.id}`}
                      attachment={att}
                      fetcher={localAttachmentFetcher}
                      disabled={localDraftLocked}
                      onRemove={() => onRemoveLocalAttachment(index)}
                      t={t}
                    />
                  ))}
                </div>
              ) : null}
            </SmoothExpand>

            </div>

            <SmoothExpand open={isLocalVoiceActive}>
              {isLocalVoiceActive ? (
                <div
                  className="composer-voice-bar"
                  role="status"
                  aria-live="polite"
                  style={{ '--voice-level': String(voiceLevel) } as CSSProperties}
                >
                  <span className="composer-voice-wave" aria-hidden="true">
                    <span className="composer-voice-bar-col" />
                    <span className="composer-voice-bar-col" />
                    <span className="composer-voice-bar-col" />
                    <span className="composer-voice-bar-col" />
                    <span className="composer-voice-bar-col" />
                  </span>
                  <span
                    ref={voiceTextRef}
                    className={`composer-voice-text${voicePartialText ? '' : ' is-placeholder'}`}
                  >
                    {voicePartialText || t('正在聆听…', 'Listening…')}
                  </span>
                  <button
                    type="button"
                    className="composer-voice-stop-btn"
                    aria-label={t('停止语音输入', 'Stop voice input')}
                    onClick={onToggleVoiceCapture}
                  >
                    <Square size={14} aria-hidden="true" />
                    <span>{t('停止', 'Stop')}</span>
                  </button>
                </div>
              ) : null}
            </SmoothExpand>

            <div ref={localComposerRowRef} className={`grok-composer-row${scopedEditing ? ' is-editing' : ''}`}>
              <div className="grok-composer-pill">
                <div className="grok-composer-editor">
                  <FileMentionEditor
                    key={activeBot.key}
                    editorRef={composerEditorRef}
                    valueParts={effectiveLocalBodyParts}
                    onChange={onChangeLocalBodyParts}
                    transport={filesTransport}
                    disabled={localDraftLocked}
                    placeholder={
                      !activeChatScope
                        ? t('正在读取目标身份…', 'Loading target identity…')
                        : scopedEditing
                          ? t('修改消息内容…', 'Edit message…')
                          : activeBot.role.length > 8
                            ? t('发消息…', 'Message…')
                            : t(`向 ${activeBot.role} 发消息…`, `Message ${activeBot.role}…`)
                    }
                    ariaLabel={t('消息', 'Message')}
                    slashActive={slash.open}
                    submitOnEnter={!coarsePointer}
                    onSubmit={() => handleSendLocalMessage('followUp')}
                    onPickUpload={filesTransport?.pickAndUpload ? () => void handlePickLocalCenterFiles() : undefined}
                    onClickFile={openFilePreviewFromRef}
                    onPasteImages={files => onPickLocalImages('photos', files)}
                    onPaste={e => {
                      if (scopedEditing || localDraftLocked || !onAddLocalPastedText) return;
                      const items = e.clipboardData?.items;
                      if (items && Array.from(items).some(item => item.type.startsWith('image/'))) return;
                      const plain = e.clipboardData?.getData('text/plain') ?? '';
                      if (!plain || !shouldConvertPasteToTextPill(plain)) return;
                      e.preventDefault();
                      onAddLocalPastedText(plain);
                    }}
                    onKeyDown={e => {
                      if (localDraftLocked || e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Escape' && scopedEditing && !editSubmitting) {
                        e.preventDefault();
                        onCancelEditTurn();
                        return;
                      }
                      if (e.altKey && e.key === 'ArrowUp' && !scopedEditing && localQueuedStripItems.length > 0 && !queueActionBusy) {
                        e.preventDefault();
                        onRecallLocalQueuedItem(localQueuedStripItems[localQueuedStripItems.length - 1], true);
                        return;
                      }
                      if (slash.onKeyDown(e)) return;
                      if (e.key === 'Escape' && !scopedEditing && activeQuote) {
                        e.preventDefault();
                        onSetActiveQuote?.(null);
                        return;
                      }
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        handleSendLocalMessage(canSteerLocal ? 'steer' : 'followUp');
                      }
                    }}
                  />
                </div>

                {!isVoiceActive && filesTransport?.pickAndUpload ? (
                  <button
                    type="button"
                    className="grok-composer-mic-inline"
                    aria-label={t('上传中心文件', 'Upload file to Center')}
                    title={coarsePointer ? undefined : t('上传中心文件', 'Upload file to Center')}
                    disabled={localDraftLocked || localFileUploading}
                    onClick={() => void handlePickLocalCenterFiles()}
                  >
                    <Paperclip size={18} aria-hidden="true" />
                  </button>
                ) : null}

              </div>
              <div className="grok-composer-toolbar">
                <ComposerPlusMenu
                  open={visible && composerMenuOpen}
                  onOpenChange={next => {
                    if (next) {
                      if (!composerMenuOpen) onToggleComposerMenu();
                    } else if (composerMenuOpen) {
                      onCloseComposerMenu();
                    }
                  }}
                  inTauriUi={inTauriUi}
                  imageDisabled={localDraftLocked || effectiveLocalAttachments.length >= IMAGE_MAX_COUNT || imageUploading}
                  onPickPhotos={() => onPickLocalImages('photos')}
                  onPickCamera={() => onPickLocalImages('camera')}
                  clearDisabled={localDraftLocked || Boolean(scopedEditing)}
                  onRequestClear={onOpenClearConfirm}
                />
                {composerOptions}
                {!scopedEditing && !isLocalVoiceActive && (isVoiceActive || (!hasLocalDraft && !showComposerStop && !isStoppingChat)) && (
                  <button
                    type="button"
                    className={`grok-composer-mic-inline${isVoiceActive ? ' recording' : ''}`}
                    aria-label={isVoiceActive ? t('完成语音', 'Finish voice') : t('语音输入', 'Voice input')}
                    disabled={!isVoiceActive && (localDraftLocked || isPreLlmChat || isStoppingChat)}
                    onClick={onToggleVoiceCapture}
                  >
                    <Mic size={19} aria-hidden="true" />
                  </button>
                )}

                <div className="grok-composer-actions">
                  {isStoppingChat ? (
                    <button
                      type="button"
                      className="grok-composer-action-pill stop"
                      aria-label={t('正在停止…', 'Stopping…')}
                      disabled
                    >
                      <RefreshCw size={14} className="grok-spin" />
                    </button>
                  ) : (
                    <>
                      {!isVoiceActive && !(isPreLlmChat || sendingReceipt || editSubmitting) && hasLocalDraft ? (
                        <>
                          {!scopedEditing && canSteerLocal ? (
                            <button
                              type="button"
                              className={`grok-composer-steer-btn${localSteerModifierHeld ? ' is-steer-preview' : ''}`}
                              data-steer-preview={localSteerModifierHeld ? 'true' : undefined}
                              aria-label={t('打断并立即发送', 'Interrupt & send immediately')}
                              title={coarsePointer ? undefined : t(`打断并立即发送 (${steerModifierLabel}+Enter)`, `Interrupt & send immediately (${steerModifierLabel}+Enter)`)}
                              disabled={!activeChatScope || sendingReceipt || action.busy || Boolean(slashBusy) || imageUploading || isDeletingActiveBot}
                              onClick={() => handleSendLocalMessage('steer')}
                            >
                              <Zap size={16} />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="grok-composer-action-pill send"
                            aria-label={sendLabel}
                            title={coarsePointer ? undefined : `${sendLabel} (Enter)`}
                            aria-busy={imageUploading || undefined}
                            disabled={!activeChatScope || (Boolean(scopedEditing) && (!canEditHistoryTurn || localFileUploading)) || sendingReceipt || editSubmitting || action.busy || Boolean(slashBusy) || imageUploading || isDeletingActiveBot}
                            onClick={() => handleSendLocalMessage('followUp')}
                          >
                            {!scopedEditing && isLlmRunningChat && !imageUploading
                              ? <ListPlus size={20} aria-hidden="true" />
                              : <SendButtonIcon busy={imageUploading} size={20} />}
                          </button>
                        </>
                      ) : null}
                      {showComposerStop ? (
                        <button
                          type="button"
                          className="grok-composer-action-pill stop"
                          aria-label={t('停止此 Bot', 'Stop this bot')}
                          onClick={requestBotStop}
                        >
                          <Square size={15} />
                        </button>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </footer>

      <FilePreviewModal
        file={previewFile}
        transport={filesTransport}
        open={Boolean(visible && previewFile)}
        onClose={() => setPreviewFile(null)}
        onQuoteInChat={
          !activeBot.archivedAt && onQuoteFileInChat
            ? file => {
                setPreviewFile(null);
                onQuoteFileInChat(file);
              }
            : undefined
        }
        onDeleted={fileId => {
          setPreviewFile(null);
          setResolvedFileMap(prev => {
            const next = new Map(prev);
            next.set(fileId, { fileId, status: 'not_found' });
            return next;
          });
        }}
        onRenamed={updated => {
          setPreviewFile(updated);
          setResolvedFileMap(prev => {
            const next = new Map(prev);
            next.set(updated.fileId, { fileId: updated.fileId, status: 'active', file: updated });
            return next;
          });
        }}
        onDownloaded={notifyDownloadSuccess}
      />
    </main>
  );
}
