// 桌面端合并对话流（设计 5.3）：raw 历史分页 + live 实时窗口 → 统一 ChatTurn 渲染。
// 合并语义与手机端 Host.tsx 一致：同 entry id 以 raw 历史为准（工具/思考细节更全），
// live.history 只补齐尚未分页到的新窗口，不作为全量历史覆盖；历史问卷只读。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
  RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { ArrowDown, Code2, Copy, Pencil, Quote } from 'lucide-react';
import type { BotLiveState, BotRecord, LiveTool } from '../../../host-core/index.js';
import { GOOGLE_APPROVAL_PRESENTATION_KIND } from '../../../center-contract/google-workspace.js';
import { Markdown } from '../../../web/src/Markdown';
import { ChatTurnMeta } from '../../../web/src/ChatTurnMeta';
import { selectActiveLiveTool } from '../../../web/src/liveToolActivity';
import {
  chatTurnsWithoutBotDm,
  chatTurnsWithoutToolOutput,
  hasAssistantVisibleContent,
  isBotDmTurn,
  latestEntryChannel,
  mergeHistoryWaitProjection,
  parseHistoryEntries,
  normalizeAttribution,
  resolveAssistantCopyText,
  resolveAssistantFailureDetail,
  type ChatTurn,
  type KnownBotSummary,
} from '../../../web/src/chatTurnModel';
import { BotDmFoldCard, resolveBotDmTurnSummary } from '../../../web/src/BotDmCard';
import { isWebhookAttribution, MessageAttribution as MessageAttributionBadge } from '../../../web/src/MessageAttribution';
import {
  findActiveDockableQuestionnaire,
  readToolPresentation,
  type ActiveDockableQuestionnaire,
  type GoogleApprovalSubmitPayload,
  type GoogleChatCardContext,
  type QuestionnaireSubmitPayload,
  type VaultUnlockSubmitPayload,
} from '../../../web/src/ToolPresentation';
import { AssistantTurnBody } from '../../../web/src/TurnProcessRail';
import {
  ScheduleFoldGroup,
  ScheduleRunGroup,
  groupScheduleTurnsForDisplay,
  isScheduleTriggerTurn,
} from '../../../web/src/ScheduleTurnUi';
import {
  CollapsibleUserBubble,
  InChatFindBar,
  SelectionQuotePopover,
  UserMessageRail,
  scrollTurnToTop,
  type SelectionQuotePayload,
  type UserMessageRailItem,
} from '../../../web/src/chat-enhancements';
import type { ChatDensity } from '../../../web/src/composer-enhancements';
import { useStickToBottom } from '../../../web/src/layout/useStickToBottom';
import { copyToClipboard } from '../../../web/src/center-admin/primitives';
import {
  getViewportSafeBounds,
  useTopLayerClose,
  useViewportInsetEffect,
} from '../../../web/src/components/ui/Overlay';
import {
  GrokBotEmptyHero,
  GrokBotFailureRow,
  GrokBotWorkingSlot,
  resolveBotAvatarPreset,
  type MascotTransientEvent,
} from '../../../web/src/GrokBotAvatar';
import {
  isBotActivityBusy,
  resolveActiveActivityStartedAt,
  type BotActivity,
} from '../../../web/src/botActivity';
import {
  ErrorNotice,
  useCollapseBotDm,
  useCollapseToolOutput,
  useHideBotDm,
  useHideToolOutput,
  useText,
} from '../../../web/src/ui';
import { SentAttachments, type AttachmentFetcher } from '../../../web/src/imageAttachments';
import { isEditablePrimaryUserTurn } from '../../../web/src/composerFlowControl';
import { useNotice } from '../../../web/src/notice';
import {
  FilePreviewModal,
  InlineFileBody,
  PublishedFileCard,
  extractCenterFileRefs,
  hasCenterFileRefs,
  type CenterFileRecord,
  type CenterFileRefPart,
  type CenterFilesTransport,
} from '../../../web/src/center-files';
import { toError } from './api';
import { useCenterFileResolutions } from './useCenterFilesHooks';
import './ChatTranscript.css';

export interface ChatTranscriptEntry {
  id: unknown;
  kind: string;
  model?: unknown;
  data?: unknown;
}

export interface ChatTranscriptProps {
  entries: ChatTranscriptEntry[];
  live: BotLiveState | null;
  /** 实时观察流已暂停/断流（含离线、观察结束或流错误）：保留 live.history 补缺防闪烁，但停掉旧计时与“调用中”动态态，禁用待确认交互。 */
  livePaused?: boolean;
  /** 实时观察流正在有界自动重连同步中。 */
  liveRecovering?: boolean;
  /** 已知最新重置边界（pi.reset id）；用于立即屏蔽 <= 此值的旧合并条目与旧失败投影。 */
  clearedThroughEntryId?: number;
  bot: BotRecord;
  /** 统一工作状态（含本地乐观发送/停止投影），由 BotChats 唯一口径计算后传入；
   *  缺省（预览等无父级场景）按 idle 处理，不在此处二次推导。 */
  activity?: BotActivity | null;
  awaitingAnswer?: boolean;
  awaitingSecurityApproval?: boolean;
  isUploading?: boolean;
  transientEvent?: MascotTransientEvent | null;
  /** 与 BotChats 持久化头像键一致（local:local:botId / remote:profileId:deviceId:botId）；
   *  缺省回退 deviceId:botId，仅供无持久化上下文的预览使用。 */
  avatarKey?: string;
  /** 目录侧设备平台徽标；BotRecord 无此字段，由 BotChats 从 devices 目录传入。 */
  devicePlatform?: string;
  /** 会话内搜索关键字；高亮匹配项并保留完整上下文。 */
  search: string;
  /** 是否打开上下文保留式会话内查找条。 */
  findOpen?: boolean;
  onSearchChange?: (next: string) => void;
  onCloseFind?: () => void;
  /** 对话密度（舒适 / 紧凑）。 */
  density?: ChatDensity;
  /** 已提升到 ConditionDock 展示的活跃问卷键，用于在对话流内抑制重复卡片。 */
  suppressedQuestionnaireKey?: string;
  /** 当前对话流中检测到可提升至 ConditionDock 的活跃待回答问卷时通知父级。 */
  onActiveQuestionnaireChange?: (questionnaire: ActiveDockableQuestionnaire | null) => void;
  /** 引用整条消息或选区片段到输入框。 */
  onQuoteReply?: (payload: SelectionQuotePayload) => void;
  /** 可选透出滚动容器 ref（供引用跳转等功能使用）。 */
  transcriptScrollRef?: RefObject<HTMLElement | null>;
  boardResultId?: string;
  onViewedResult?: (id: string) => void;
  questionnaireRequestId?: string;
  onQuestionnaireFocused?: (id: string) => void;
  archived: boolean;
  /** 工具交互身份含连接代与会话；不复用其他上下文的密码输入。 */
  scopeKey?: string;
  disabled?: boolean;
  onSubmitQuestionnaire: (installationId: string, input: QuestionnaireSubmitPayload) => Promise<unknown>;
  onSubmitVaultUnlock?: (input: VaultUnlockSubmitPayload) => Promise<unknown>;
  onRespondGoogleApproval?: (input: GoogleApprovalSubmitPayload) => Promise<unknown>;
  googleContext?: GoogleChatCardContext;
  /** 按 attachmentId 取图显示；null 表示当前不可读取附件（离线/无权限）。 */
  attachmentFetcher?: AttachmentFetcher | null;
  loading?: boolean;
  error?: string | null;
  hasMore?: boolean;
  onLoadMore?: () => void;
  onRetry?: () => void;
  onOpenLearnedSkills?: () => void;
  emptyActions?: ReactNode;
  knownBots?: readonly KnownBotSummary[];
  /** 仅空闲且在线未归档时允许编辑历史消息；忙碌时严格禁止。 */
  canEditTurns?: boolean;
  editingEntryId?: number | null;
  onEditTurn?: (turn: ChatTurn) => void;
  onOpenTask?: (taskId: string, openEdit?: boolean) => void;
  onConfirmTaskPlan?: (taskId: string) => Promise<void> | void;
  onAnswerTaskPrompt?: (taskId: string, answer: string) => Promise<void> | void;
  filesTransport?: CenterFilesTransport | null;
  onQuoteFileInChat?: (file: CenterFileRecord) => void;
}

const asArray = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** 距离底部不足此值视为“用户正跟随最新流”；向上翻阅后新流不打断阅读。 */
const NEAR_BOTTOM_PX = 72;
const MAX_SCROLL_MEMORY_ENTRIES = 40;
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface TranscriptScrollSnapshot {
  scrollTop: number;
  stuck: boolean;
}

const transcriptScrollMemory = new Map<string, TranscriptScrollSnapshot>();

function saveTranscriptScrollSnapshot(key: string, snapshot: TranscriptScrollSnapshot): void {
  if (!key) return;
  if (transcriptScrollMemory.has(key)) {
    transcriptScrollMemory.delete(key);
  }
  transcriptScrollMemory.set(key, snapshot);
  if (transcriptScrollMemory.size > MAX_SCROLL_MEMORY_ENTRIES) {
    const oldestKey = transcriptScrollMemory.keys().next().value;
    if (oldestKey !== undefined) {
      transcriptScrollMemory.delete(oldestKey);
    }
  }
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

interface TurnContextMenuItem {
  key: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
}

interface TurnContextMenuState {
  x: number;
  y: number;
  items: TurnContextMenuItem[];
}

function TurnContextMenu({
  menu,
  onClose,
}: {
  menu: TurnContextMenuState | null;
  onClose: () => void;
}) {
  const t = useText();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);

  useTopLayerClose(Boolean(menu), {
    kind: 'floating',
    getElement: () => menuRef.current,
    onClose: () => onClose(),
  });

  const reposition = useCallback(() => {
    const el = menuRef.current;
    if (!menu || !el || typeof window === 'undefined') return;
    const bounds = getViewportSafeBounds(8);
    const rect = el.getBoundingClientRect();
    const maxLeft = Math.max(bounds.left, window.innerWidth - bounds.right - rect.width);
    const maxTop = Math.max(bounds.top, window.innerHeight - bounds.bottom - rect.height);
    const left = Math.min(Math.max(bounds.left, menu.x), maxLeft);
    const top = Math.min(Math.max(bounds.top, menu.y), maxTop);
    setCoords({ left, top });
  }, [menu]);

  useIsomorphicLayoutEffect(() => {
    if (!menu) {
      setCoords(null);
      return;
    }
    reposition();
  }, [menu, reposition]);

  useViewportInsetEffect(reposition, Boolean(menu));

  useEffect(() => {
    if (!menu || typeof window === 'undefined') return;
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current && event.target instanceof Node && menuRef.current.contains(event.target)) {
        return;
      }
      onClose();
    };
    const onWindowBlur = () => onClose();
    const onScroll = () => onClose();
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [menu, onClose]);

  useEffect(() => {
    if (!menu) return;
    const firstItem = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    firstItem?.focus({ preventScroll: true });
  }, [menu]);

  if (!menu || typeof document === 'undefined' || !document.body) return null;

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (items.length === 0) return;
    const activeIdx = items.findIndex((item) => item === document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(activeIdx + 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(activeIdx - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };

  const style: CSSProperties = {
    left: coords ? coords.left : menu.x,
    top: coords ? coords.top : menu.y,
    visibility: coords ? 'visible' : 'hidden',
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={t('消息操作', 'Message actions')}
      className="desktop-turn-context-menu"
      data-floating-ui="true"
      data-ui-dialog="open"
      style={style}
      onKeyDown={handleKeyDown}
    >
      {menu.items.map((item) => (
        <button
          key={item.key}
          type="button"
          role="menuitem"
          className="desktop-turn-context-item"
          onClick={() => {
            onClose();
            item.onSelect();
          }}
        >
          <span className="desktop-turn-context-icon" aria-hidden="true">
            {item.icon}
          </span>
          <span className="desktop-turn-context-label">{item.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}

function numericId(item: Record<string, unknown>): number {
  const id = Number(item.id);
  return Number.isFinite(id) ? id : 0;
}

export function ChatTranscript({
  entries,
  live,
  livePaused = false,
  liveRecovering = false,
  clearedThroughEntryId = 0,
  bot,
  activity = null,
  awaitingAnswer = false,
  awaitingSecurityApproval = false,
  isUploading = false,
  transientEvent = null,
  avatarKey,
  devicePlatform,
  search,
  findOpen = false,
  onSearchChange,
  onCloseFind,
  density = 'comfortable',
  suppressedQuestionnaireKey,
  onActiveQuestionnaireChange,
  onQuoteReply,
  transcriptScrollRef,
  boardResultId,
  onViewedResult,
  questionnaireRequestId,
  onQuestionnaireFocused,
  archived,
  scopeKey,
  disabled = false,
  onSubmitQuestionnaire,
  onSubmitVaultUnlock,
  onRespondGoogleApproval,
  googleContext,
  attachmentFetcher = null,
  loading = false,
  error = null,
  hasMore = false,
  onLoadMore,
  onRetry,
  onOpenLearnedSkills,
  emptyActions,
  knownBots,
  canEditTurns = false,
  editingEntryId = null,
  onEditTurn,
  onOpenTask,
  onConfirmTaskPlan,
  onAnswerTaskPrompt,
  filesTransport = null,
  onQuoteFileInChat,
}: ChatTranscriptProps) {
  const t = useText();
  const notice = useNotice();
  const [hideToolOutput] = useHideToolOutput();
  const [collapseToolOutput] = useCollapseToolOutput();
  const [hideBotDm] = useHideBotDm();
  const [collapseBotDm] = useCollapseBotDm();
  const [linkError, setLinkError] = useState('');
  const [previewFile, setPreviewFile] = useState<CenterFileRecord | null>(null);
  const [turnMenu, setTurnMenu] = useState<TurnContextMenuState | null>(null);
  const [hasUnseenBelow, setHasUnseenBelow] = useState(false);
  const botKey = avatarKey ?? `${bot.deviceId}:${bot.botId}`;
  const viewMemoryKey = `${botKey}:${bot.primaryConversationId}`;
  const effectiveClearedThrough = useMemo(() => {
    let cutoff =
      typeof clearedThroughEntryId === 'number' &&
      Number.isSafeInteger(clearedThroughEntryId) &&
      clearedThroughEntryId > 0
        ? clearedThroughEntryId
        : 0;
    for (const item of asArray<Record<string, unknown>>(live?.history)) {
      if (item?.kind === 'pi.reset') {
        const id = numericId(item);
        if (id > cutoff) cutoff = id;
      }
    }
    for (const item of entries) {
      if (item?.kind === 'pi.reset') {
        const id = numericId(item as unknown as Record<string, unknown>);
        if (id > cutoff) cutoff = id;
      }
    }
    return cutoff;
  }, [clearedThroughEntryId, live?.history, entries]);
  const effectiveLive = useMemo(() => {
    if (!live || effectiveClearedThrough <= 0) return live;
    const history = asArray<Record<string, unknown>>(live.history);
    const hasMarker = history.some((item) => item?.kind === 'pi.reset' && numericId(item) >= effectiveClearedThrough);
    if (hasMarker) return live;
    const lastId = typeof live.lastEntryId === 'number' && Number.isFinite(live.lastEntryId) ? live.lastEntryId : null;
    if (lastId !== null && lastId > effectiveClearedThrough) return live;
    return history.some((item) => numericId(item) > effectiveClearedThrough) ? live : null;
  }, [live, effectiveClearedThrough]);
  const isBusy = effectiveLive?.busy === true;
  const liveActive = isBusy && !livePaused;
  const interactionDisabled = disabled || archived || livePaused;
  const liveGeneratingText = typeof effectiveLive?.generation?.text === 'string' ? effectiveLive.generation.text : '';
  // 工作槽覆盖排队/准备/停止中/压缩阶段：Host 原生 isBusy 之外的统一口径由父级 activity 提供。
  const slotBusy = isBusy || (effectiveLive !== null && activity !== null && isBotActivityBusy(activity));

  // 桌面端无 mobile 桥：Markdown 链接统一走 desktop_open_center 原生命令（仅放行 HTTPS），失败可见化。
  const openLink = useCallback((href: string) => {
    setLinkError('');
    return invoke('desktop_open_center', { url: href }).catch((e: unknown) => {
      setLinkError(e instanceof Error ? e.message : String(e));
    });
  }, []);

  // LiveGeneration.attribution（同 id 的 raw data.attribution 已由 raw 覆盖）；
  // 仍在生成的活轮用它标记协作来源/方向，不混同普通用户答案。
  const liveAttribution = useMemo(
    () => normalizeAttribution((effectiveLive?.generation as { attribution?: unknown } | null | undefined)?.attribution),
    [effectiveLive?.generation],
  );
  const activeDurableWaits = interactionDisabled ? undefined : effectiveLive?.durableWaits;
  const mergedItems = useMemo(() => {
    // 与手机端 Host.tsx 相同：live 投影窗口先放，raw 分页后放（同 id 覆盖，细节更全），
    // 同时合入 Host 投影的 durable wait 状态（缺省 = 不支持/离线 -> 只读；[] = 已知无活跃）。
    // 断流暂停态（livePaused）下保留 live.history 补缺防闪烁，但同 id 条目完全以最新持久 raw 为准，
    // 绝不用断流前的旧 live 覆盖交互卡片状态。
    const byId = new Map<string, Record<string, unknown>>();
    for (const item of asArray<Record<string, unknown>>(effectiveLive?.history)) {
      const id = numericId(item);
      if (effectiveClearedThrough > 0 && id > 0 && id <= effectiveClearedThrough) continue;
      byId.set(String(item.id), mergeHistoryWaitProjection(item, undefined, activeDurableWaits));
    }
    for (const item of entries) {
      const rec = item as unknown as Record<string, unknown>;
      const id = numericId(rec);
      if (effectiveClearedThrough > 0 && id > 0 && id <= effectiveClearedThrough) continue;
      byId.set(
        String(item.id),
        mergeHistoryWaitProjection(rec, livePaused ? undefined : byId.get(String(item.id)), activeDurableWaits),
      );
    }
    return [...byId.values()].sort((a, b) => numericId(a) - numericId(b));
  }, [entries, effectiveLive?.history, effectiveClearedThrough, activeDurableWaits, livePaused]);

  // 群聊（room）以及用户选择隐藏时的 Bot 间私聊（dm）不向主对话页吐出流式正文与工具名。
  const liveChannel = liveAttribution?.channel ?? latestEntryChannel(mergedItems, bot.botId);
  const liveIsCollaborative = isBusy && (liveChannel === 'room' || (hideBotDm && liveChannel === 'dm'));
  const displayGeneratingText = liveIsCollaborative ? '' : liveGeneratingText;

  const allTurns = useMemo<ChatTurn[]>(() =>
    parseHistoryEntries(mergedItems, effectiveClearedThrough, {
      liveTools: asArray<Record<string, unknown>>(effectiveLive?.tools),
      isBusy,
      liveGeneratingText: displayGeneratingText,
      liveGeneratingBlocks: liveIsCollaborative ? undefined : effectiveLive?.generation?.blocks,
      selfBotId: bot.botId,
      liveAttribution,
      trackAssistantTextEntries: true,
      knownBots,
      durableWaits: activeDurableWaits,
    }),
  [mergedItems, effectiveClearedThrough, effectiveLive, isBusy, displayGeneratingText, liveAttribution, bot.botId, liveIsCollaborative, knownBots, activeDurableWaits]);

  const activeLiveTool = useMemo(() => {
    if (livePaused || liveIsCollaborative || hideToolOutput) return null;
    return selectActiveLiveTool(asArray<LiveTool>(effectiveLive?.tools), {
      busy: isBusy,
      generatingText: liveGeneratingText,
      lingerLastSettled: false,
      nestedPriority: true,
    });
  }, [effectiveLive?.tools, isBusy, liveGeneratingText, livePaused, liveIsCollaborative, hideToolOutput]);
  const activeLiveToolName = activeLiveTool?.name ?? null;

  const turnsAfterDmFilter = useMemo(
    () => (hideBotDm ? chatTurnsWithoutBotDm(allTurns) : allTurns),
    [allTurns, hideBotDm],
  );

  const visibleTurns = useMemo(
    () =>
      hideToolOutput
        ? chatTurnsWithoutToolOutput(turnsAfterDmFilter, { preserveBotDmSendTo: !hideBotDm })
        : turnsAfterDmFilter,
    [turnsAfterDmFilter, hideBotDm, hideToolOutput],
  );

  const searchQuery = search.trim();
  const displayGroups = useMemo(
    () => groupScheduleTurnsForDisplay(visibleTurns, { forceExpand: Boolean(searchQuery) }),
    [visibleTurns, searchQuery],
  );

  const userRailItems = useMemo<UserMessageRailItem[]>(() => {
    const items: UserMessageRailItem[] = [];
    for (const turn of visibleTurns) {
      if (
        turn.role !== 'user' ||
        isBotDmTurn(turn) ||
        isScheduleTriggerTurn(turn) ||
        isWebhookAttribution(turn.attribution)
      ) {
        continue;
      }
      const normalized = turn.text.replace(/\s+/g, ' ').trim();
      const preview =
        normalized ||
        (turn.attachments && turn.attachments.length > 0
          ? t('[图片附件]', '[Image]')
          : t('[消息]', '[Message]'));
      items.push({
        id: turn.id,
        text: preview,
        timestamp: turn.timestamp,
      });
    }
    return items;
  }, [visibleTurns, t]);

  const activeDockableQuestionnaire = useMemo(
    () =>
      findActiveDockableQuestionnaire(visibleTurns, {
        active: liveActive && !archived,
        disabled: interactionDisabled,
      }),
    [visibleTurns, liveActive, archived, interactionDisabled],
  );

  const onActiveQuestionnaireChangeRef = useRef(onActiveQuestionnaireChange);
  onActiveQuestionnaireChangeRef.current = onActiveQuestionnaireChange;
  const lastReportedQaRef = useRef<{
    key: string | null;
    presentation: ActiveDockableQuestionnaire['presentation'] | null;
  }>({ key: null, presentation: null });

  useEffect(() => {
    const nextKey = activeDockableQuestionnaire?.key ?? null;
    const nextPres = activeDockableQuestionnaire?.presentation ?? null;
    if (
      lastReportedQaRef.current.key === nextKey &&
      lastReportedQaRef.current.presentation === nextPres
    ) {
      return;
    }
    lastReportedQaRef.current = { key: nextKey, presentation: nextPres };
    onActiveQuestionnaireChangeRef.current?.(activeDockableQuestionnaire);
  }, [activeDockableQuestionnaire]);

  useEffect(
    () => () => {
      if (lastReportedQaRef.current.key !== null) {
        lastReportedQaRef.current = { key: null, presentation: null };
        onActiveQuestionnaireChangeRef.current?.(null);
      }
    },
    [],
  );

  const lastTurn = visibleTurns.at(-1);
  const findContentVersion = `${visibleTurns.length}:${lastTurn?.id ?? ''}:${lastTurn?.text.length ?? 0}:${lastTurn?.tools?.length ?? 0}:${displayGeneratingText.length}`;

  const onscreenFileIds = useMemo(() => {
    const ids: string[] = [];
    for (const turn of visibleTurns) {
      if (turn.bodyParts && turn.bodyParts.length > 0) {
        for (const ref of extractCenterFileRefs(turn.bodyParts)) {
          ids.push(ref.fileId);
        }
      }
      if (turn.publishedFiles && turn.publishedFiles.length > 0) {
        for (const pres of turn.publishedFiles) {
          ids.push(pres.fileId);
        }
      }
    }
    return ids;
  }, [visibleTurns]);

  const {
    libraryId: centerLibraryId,
    resolvedMap: resolvedFilesMap,
    refresh: refreshFileResolutions,
  } = useCenterFileResolutions(filesTransport, onscreenFileIds);

  const handleDownloadRecord = useCallback(
    async (file: CenterFileRecord) => {
      if (!filesTransport) {
        notice.notify({
          id: 'transcript-file-unavailable',
          tone: 'warning',
          title: t('中心文件库暂不可用', 'Center Files unavailable'),
        });
        return;
      }
      try {
        const res = await filesTransport.download(file, { saveAs: false });
        notice.notify({
          id: `transcript-file-downloaded:${file.fileId}`,
          tone: 'success',
          title: t(`已下载 ${file.name}`, `Downloaded ${file.name}`),
          detail: res.savedPath || undefined,
        });
      } catch (e) {
        const err = toError(e);
        if (err.code === 'CANCELLED') return;
        notice.notify({
          id: `transcript-file-download-err:${file.fileId}`,
          tone: 'error',
          title: t(`下载 ${file.name} 失败`, `Failed to download ${file.name}`),
          detail: err.message,
        });
      }
    },
    [filesTransport, notice, t],
  );

  const resolveOrNotifyFile = useCallback(
    async (ref: CenterFileRefPart, resolved?: CenterFileRecord): Promise<CenterFileRecord | null> => {
      const existing = resolved ?? resolvedFilesMap[ref.fileId]?.file;
      if (existing) return existing;
      if (resolvedFilesMap[ref.fileId]?.status === 'not_found') {
        notice.notify({
          id: `transcript-file-missing:${ref.fileId}`,
          tone: 'warning',
          title: t(`「${ref.nameAtInsert}」已从中心移除，不可下载`, `"${ref.nameAtInsert}" was removed from Center`),
        });
        return null;
      }
      if (!filesTransport) {
        notice.notify({
          id: 'transcript-file-unavailable',
          tone: 'warning',
          title: t('当前未连接中心文件库，暂无法读取此文件', 'Center Files unavailable'),
        });
        return null;
      }
      try {
        const res = await filesTransport.resolve([ref.fileId]);
        const item = res.items.find((entry) => entry.fileId === ref.fileId);
        if (item?.status === 'active' && item.file) return item.file;
        if (item?.status === 'not_found') {
          refreshFileResolutions();
          notice.notify({
            id: `transcript-file-missing:${ref.fileId}`,
            tone: 'warning',
            title: t(`「${ref.nameAtInsert}」已从中心移除，不可下载`, `"${ref.nameAtInsert}" was removed from Center`),
          });
          return null;
        }
      } catch (e) {
        notice.notify({
          id: `transcript-file-resolve-err:${ref.fileId}`,
          tone: 'error',
          title: t('无法读取文件状态', 'Unable to verify file status'),
          detail: toError(e).message,
        });
      }
      return null;
    },
    [filesTransport, notice, refreshFileResolutions, resolvedFilesMap, t],
  );

  const handleClickInlineFile = useCallback(
    (ref: CenterFileRefPart, resolved?: CenterFileRecord) => {
      void resolveOrNotifyFile(ref, resolved).then((record) => {
        if (record) setPreviewFile(record);
      });
    },
    [resolveOrNotifyFile],
  );

  const handleDownloadInlineFile = useCallback(
    (ref: CenterFileRefPart, resolved?: CenterFileRecord) => {
      void resolveOrNotifyFile(ref, resolved).then((record) => {
        if (record) void handleDownloadRecord(record);
      });
    },
    [handleDownloadRecord, resolveOrNotifyFile],
  );

  // 当前执行轮真实开始：共享 helper 取 Host activity.startedAt（冻结轮 frozenAt，
  // 仅忙碌相位返回），旧 Host 返回 null 由 WorkingSlot 的 observed-busy 缓存落锚，
  // 绝不回退历史用户/普通轮时间。
  const workingSlotStartedAt = resolveActiveActivityStartedAt(activity);

  // 持久失败可见化：已入历史的 assistant 失败轮统一用轮内 GrokBotFailureRow 原位展示；
  // 尚未落入历史的 failed 终态（如请求前 Host 中止）由 GrokBotWorkingSlot 融合展示，避免重复与闪跳。
  const latestTurn = turnsAfterDmFilter.at(-1);
  const latestTurnHasError = Boolean(latestTurn?.role === 'assistant' && latestTurn.error);
  const liveStale = effectiveClearedThrough > 0 && live !== null && effectiveLive === null;
  const phaseFailed = !liveStale && activity?.phase === 'failed';
  const latestAssistantToolCount = useMemo(() => {
    let turnToolCount = 0;
    if (latestTurn?.role === 'assistant') {
      if (latestTurn.tools && latestTurn.tools.length > 0) {
        turnToolCount = latestTurn.tools.length;
      } else if (latestTurn.blocks && latestTurn.blocks.length > 0) {
        for (const block of latestTurn.blocks) {
          if (block.kind === 'tools') turnToolCount += block.tools.length;
        }
      }
    }
    if (isBusy && !liveIsCollaborative) {
      const liveToolCount = asArray<LiveTool>(effectiveLive?.tools).length;
      return Math.max(turnToolCount, liveToolCount);
    }
    return turnToolCount;
  }, [latestTurn, isBusy, liveIsCollaborative, effectiveLive?.tools]);
  const hasPendingSecurityApprovalTool = useMemo(() => {
    if (interactionDisabled || liveStale || !liveActive) return false;
    const tools = asArray<LiveTool>(effectiveLive?.tools);
    for (const tool of tools) {
      if (tool?.status !== 'running' || !tool.presentation) continue;
      const pres = readToolPresentation(tool.presentation);
      if (!pres) continue;
      if (pres.kind === 'vault-unlock' && pres.status === 'pending') return true;
      if (pres.kind === GOOGLE_APPROVAL_PRESENTATION_KIND && pres.status === 'pending') return true;
      if (pres.kind === 'google-browser-takeover') return true;
    }
    return false;
  }, [interactionDisabled, liveStale, liveActive, effectiveLive?.tools]);
  const effectiveAwaitingSecurityApproval = Boolean(
    !interactionDisabled && (awaitingSecurityApproval || hasPendingSecurityApprovalTool),
  );
  const admissionError = useMemo(() => {
    const adm = effectiveLive?.turnAdmission;
    if (!adm || adm.phase !== 'failed') return null;
    const msg = adm.error?.message || adm.error?.code || '';
    return msg ? String(msg) : 'admission_failed';
  }, [effectiveLive?.turnAdmission]);
  const showFusedFailure =
    !livePaused &&
    phaseFailed &&
    !slotBusy &&
    !awaitingAnswer &&
    !effectiveAwaitingSecurityApproval &&
    !admissionError &&
    !latestTurnHasError;
  const rawActivityError =
    activity?.error?.message?.trim() || activity?.error?.code?.trim() || '';
  const fusedFailureDetail = showFusedFailure ? rawActivityError : '';
  const slotFailure = useMemo(
    () => (showFusedFailure ? { detail: fusedFailureDetail || undefined } : undefined),
    [showFusedFailure, fusedFailureDetail],
  );

  // 共享 stick-to-bottom 滚动物理（同时监听容器与内容高度）+ 每 Bot 有界阅读位置记忆。
  const scrollRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const setScrollNode = useCallback(
    (node: HTMLElement | null) => {
      scrollRef.current = node;
      if (transcriptScrollRef) {
        transcriptScrollRef.current = node;
      }
    },
    [transcriptScrollRef],
  );
  const initialSavedSnapshot = transcriptScrollMemory.get(viewMemoryKey);
  const pendingRestoreRef = useRef<{ key: string; snapshot: TranscriptScrollSnapshot } | null>(
    initialSavedSnapshot ? { key: viewMemoryKey, snapshot: initialSavedSnapshot } : null,
  );
  const latestScrollSnapshotRef = useRef<TranscriptScrollSnapshot>(
    initialSavedSnapshot ?? { scrollTop: 0, stuck: true },
  );

  const handleStickChange = useCallback((stuck: boolean) => {
    if (stuck) {
      setHasUnseenBelow(false);
    }
  }, []);

  const {
    isStuckRef,
    isStuck,
    scrollToBottom,
    setStuck,
    handleScroll,
  } = useStickToBottom(scrollRef, contentRef, {
    thresholdPx: NEAR_BOTTOM_PX,
    initialStuck: initialSavedSnapshot ? initialSavedSnapshot.stuck : true,
    onStickChange: handleStickChange,
  });

  const handleTranscriptScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (pendingRestoreRef.current?.key === viewMemoryKey && visibleTurns.length === 0) {
      return;
    }
    if (pendingRestoreRef.current?.key === viewMemoryKey) {
      pendingRestoreRef.current = null;
    }
    handleScroll();
    const snapshot: TranscriptScrollSnapshot = {
      scrollTop: el.scrollTop,
      stuck: isStuckRef.current,
    };
    latestScrollSnapshotRef.current = snapshot;
    saveTranscriptScrollSnapshot(viewMemoryKey, snapshot);
  }, [handleScroll, isStuckRef, viewMemoryKey, visibleTurns.length]);

  const prevMemoryKeyRef = useRef(viewMemoryKey);
  useIsomorphicLayoutEffect(() => {
    if (prevMemoryKeyRef.current !== viewMemoryKey) {
      prevMemoryKeyRef.current = viewMemoryKey;
      const saved = transcriptScrollMemory.get(viewMemoryKey);
      if (saved) {
        pendingRestoreRef.current = { key: viewMemoryKey, snapshot: saved };
        latestScrollSnapshotRef.current = saved;
        setStuck(saved.stuck);
      } else {
        pendingRestoreRef.current = null;
        latestScrollSnapshotRef.current = { scrollTop: 0, stuck: true };
        setStuck(true);
      }
      setHasUnseenBelow(false);
      setTurnMenu(null);
    }
  }, [viewMemoryKey, setStuck]);

  useIsomorphicLayoutEffect(() => {
    const pending = pendingRestoreRef.current;
    if (!pending || pending.key !== viewMemoryKey) return;
    if (loading && visibleTurns.length === 0) return;
    const el = scrollRef.current;
    if (!el) return;
    pendingRestoreRef.current = null;
    if (pending.snapshot.stuck) {
      scrollToBottom({ behavior: 'auto', forceStick: true });
    } else if (visibleTurns.length > 0) {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.min(Math.max(0, pending.snapshot.scrollTop), maxScroll);
      setStuck(false);
    }
  }, [viewMemoryKey, loading, visibleTurns.length, scrollToBottom, setStuck]);

  useEffect(() => {
    return () => {
      if (pendingRestoreRef.current?.key === viewMemoryKey) return;
      const el = scrollRef.current;
      const snapshot: TranscriptScrollSnapshot = el
        ? { scrollTop: el.scrollTop, stuck: isStuckRef.current }
        : latestScrollSnapshotRef.current;
      saveTranscriptScrollSnapshot(viewMemoryKey, snapshot);
    };
  }, [viewMemoryKey, isStuckRef]);

  const tailSignature = `${visibleTurns.length}:${lastTurn?.id ?? ''}:${lastTurn?.text.length ?? 0}:${lastTurn?.tools?.length ?? 0}:${lastTurn?.error ?? ''}:${displayGeneratingText.length}:${activeLiveToolName ?? ''}:${showFusedFailure ? 1 : 0}`;
  const prevTailSigRef = useRef<{ key: string; sig: string; hadTurns: boolean } | null>(null);

  useEffect(() => {
    const prev = prevTailSigRef.current;
    const hadTurns = visibleTurns.length > 0;
    prevTailSigRef.current = { key: viewMemoryKey, sig: tailSignature, hadTurns };
    if (pendingRestoreRef.current?.key === viewMemoryKey) return;
    if (isStuckRef.current) {
      scrollToBottom({ behavior: 'auto' });
      return;
    }
    if (prev && prev.key === viewMemoryKey && prev.hadTurns && prev.sig !== tailSignature && hadTurns) {
      setHasUnseenBelow(true);
    }
  }, [viewMemoryKey, tailSignature, visibleTurns.length, isStuckRef, scrollToBottom]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || !boardResultId || !onViewedResult || loading || error || disabled ||
        typeof IntersectionObserver !== 'function') return;
    const blocks = root.querySelectorAll(`[data-assistant-entry-id="${CSS.escape(boardResultId)}"]`);
    if (!blocks.length) return;
    let watching = true;
    // Report the first positive intersection even when the block initially touches the viewport edge.
    const observer = new IntersectionObserver((entries) => {
      if (!watching || document.hidden || !root.isConnected || root.dataset.boardResultId !== boardResultId) return;
      if (entries.some(({ target, intersectionRect }) =>
        intersectionRect.width > 0 && intersectionRect.height > 0 && root.contains(target),
      )) {
        observer.disconnect();
        watching = false;
        onViewedResult(boardResultId);
      }
    }, { root, threshold: [0, Number.EPSILON] });
    blocks.forEach(block => observer.observe(block));
    return () => {
      watching = false;
      observer.disconnect();
    };
  }, [boardResultId, onViewedResult, visibleTurns, loading, error, disabled]);

  useEffect(() => {
    if (!questionnaireRequestId || !onQuestionnaireFocused || interactionDisabled || loading || document.hidden) return;
    const questionnaire = scrollRef.current?.querySelector(
      `[data-active-questionnaire="${CSS.escape(questionnaireRequestId)}"]`,
    );
    if (!questionnaire) return;
    const question = questionnaire.querySelector('fieldset[data-unanswered]');
    const control = question?.querySelector<HTMLElement>('.tp-options input:enabled, summary') ??
      questionnaire.querySelector<HTMLButtonElement>('button.tp-btn-primary:enabled');
    if (!control) return;
    (question ?? control).scrollIntoView({ block: 'start', inline: 'nearest' });
    control.focus({ preventScroll: true });
    handleTranscriptScroll();
    onQuestionnaireFocused(questionnaireRequestId);
  }, [questionnaireRequestId, onQuestionnaireFocused, visibleTurns, interactionDisabled, loading, handleTranscriptScroll]);

  const handleTurnContextMenu = useCallback(
    (
      event: ReactMouseEvent<HTMLElement>,
      turn: ChatTurn,
      copyText: string,
      canEditThisTurn: boolean,
    ) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], a[href]')) {
        return;
      }

      const currentTurnEl = event.currentTarget;
      let selectedText = '';
      if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) {
          const text = sel.toString().trim();
          const anchorEl = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
          const focusEl = sel.focusNode instanceof Element ? sel.focusNode : sel.focusNode?.parentElement;
          if (text && anchorEl && focusEl && currentTurnEl.contains(anchorEl) && currentTurnEl.contains(focusEl)) {
            selectedText = text;
          }
        }
      }

      const codeCard = target?.closest('.md-code-card');
      const codeBlockText = codeCard
        ? (codeCard.querySelector('pre code')?.textContent ?? codeCard.querySelector('pre')?.textContent ?? '')
        : '';

      const items: TurnContextMenuItem[] = [];
      if (selectedText) {
        items.push({
          key: 'copy-selection',
          label: t('复制选中文本', 'Copy selection'),
          icon: <Copy size={14} />,
          onSelect: () => {
            void copyToClipboard(selectedText);
          },
        });
      }
      if (codeBlockText) {
        items.push({
          key: 'copy-code',
          label: t('复制代码块', 'Copy code block'),
          icon: <Code2 size={14} />,
          onSelect: () => {
            void copyToClipboard(codeBlockText);
          },
        });
      }
      if (copyText.trim()) {
        items.push({
          key: 'copy-message',
          label: t('复制消息', 'Copy message'),
          icon: <Copy size={14} />,
          onSelect: () => {
            void copyToClipboard(copyText);
          },
        });
      }
      if (!archived && onQuoteReply && (selectedText || copyText.trim())) {
        items.push({
          key: 'quote-reply',
          label: t('引用回复', 'Quote reply'),
          icon: <Quote size={14} />,
          onSelect: () => {
            onQuoteReply({ turnId: turn.id, text: selectedText || copyText.trim() });
          },
        });
      }
      if (canEditThisTurn && onEditTurn) {
        items.push({
          key: 'edit-turn',
          label: t('编辑消息', 'Edit message'),
          icon: <Pencil size={14} />,
          onSelect: () => {
            onEditTurn(turn);
          },
        });
      }
      if (items.length === 0) return;

      event.preventDefault();
      event.stopPropagation();
      setTurnMenu({
        x: event.clientX,
        y: event.clientY,
        items,
      });
    },
    [archived, onEditTurn, onQuoteReply, t],
  );

  const handleSelectionQuote = useCallback(
    (payload: SelectionQuotePayload) => {
      onQuoteReply?.(payload);
    },
    [onQuoteReply],
  );

  const resolvedGoogleContext = useMemo<GoogleChatCardContext | undefined>(() => {
    if (!googleContext) return undefined;
    if (googleContext.botId === bot.botId) return googleContext;
    return { ...googleContext, botId: googleContext.botId ?? bot.botId };
  }, [googleContext, bot.botId]);

  const avatarPreset = resolveBotAvatarPreset(botKey, bot.role, bot.isPrimary);
  const platformBadge = devicePlatform || 'host';
  const editingTargetIdx =
    typeof editingEntryId === 'number'
      ? visibleTurns.findIndex((item) => item.role === 'user' && item.entryId === editingEntryId)
      : -1;

  const renderSingleTurn = (turn: ChatTurn, turnIdx: number) => {
    const isLastAssistantTurn = turn.role === 'assistant' && turnIdx === visibleTurns.length - 1;
    const showTurnDuration =
      turn.role === 'assistant' &&
      typeof turn.durationMs === 'number' &&
      turn.durationMs > 0 &&
      !(isLastAssistantTurn && (isBusy || livePaused));
    const turnAttr = turn.attribution;
    const isDmTurn = isBotDmTurn(turn);
    const isEditingTarget = editingTargetIdx === turnIdx;
    const isAfterEditingTarget = editingTargetIdx !== -1 && turnIdx > editingTargetIdx;
    const canEditThisTurn = Boolean(
      canEditTurns &&
        !slotBusy &&
        !livePaused &&
        !archived &&
        !disabled &&
        onEditTurn &&
        isEditablePrimaryUserTurn(turn),
    );
    const copyText = resolveAssistantCopyText(turn);
    const isAssistantFailure = turn.role === 'assistant' && Boolean(turn.error);
    const showArticle = !isAssistantFailure || hasAssistantVisibleContent(turn);
    const failureDetail = isAssistantFailure ? resolveAssistantFailureDetail(
      turn.error === 'model_error' && turn.id === latestTurn?.id && phaseFailed && rawActivityError
        ? rawActivityError : turn.error,
      t,
    ) : '';
    const renderAssistantBody = (insideDm: boolean) => (
      <AssistantTurnBody
        turn={turn}
        isLive={isLastAssistantTurn && liveActive}
        insideDm={insideDm}
        collapseToolOutput={collapseToolOutput}
        hideToolOutput={hideToolOutput}
        collapseBotDm={collapseBotDm}
        forceExpand={Boolean(searchQuery)}
        suppressedQuestionnaireKey={suppressedQuestionnaireKey}
        scopeKey={scopeKey ?? `${botKey}:${bot.primaryConversationId}`}
        active={liveActive && !archived}
        isLatestTurn={turn.id === latestTurn?.id}
        disabled={interactionDisabled}
        variant="desktop"
        requesterName={bot.role}
        trackEntryIds
        googleContext={resolvedGoogleContext}
        onOpenLink={openLink}
        onSubmitQuestionnaire={onSubmitQuestionnaire}
        onSubmitVaultUnlock={onSubmitVaultUnlock}
        onRespondGoogleApproval={onRespondGoogleApproval}
        onOpenTask={onOpenTask}
        onConfirmTaskPlan={onConfirmTaskPlan}
        onAnswerTaskPrompt={onAnswerTaskPrompt}
        t={t}
      />
    );

    const renderPublishedFiles = () =>
      turn.role === 'assistant' && turn.publishedFiles && turn.publishedFiles.length > 0 ? (
        <div className="turn-published-files">
          {turn.publishedFiles.map((pres) => (
            <PublishedFileCard
              key={`${turn.id}:${pres.fileId}`}
              presentation={pres}
              resolved={resolvedFilesMap[pres.fileId] ?? null}
              onPreview={(file) => setPreviewFile(resolvedFilesMap[pres.fileId]?.file ?? file)}
              onDownload={(file) => void handleDownloadRecord(resolvedFilesMap[pres.fileId]?.file ?? file)}
            />
          ))}
        </div>
      ) : null;

    const renderUserTextOrBodyParts = () => {
      if (turn.bodyParts && hasCenterFileRefs(turn.bodyParts)) {
        return (
          <InlineFileBody
            text={turn.text}
            bodyParts={turn.bodyParts}
            libraryId={centerLibraryId}
            resolvedMap={resolvedFilesMap}
            onClickFile={handleClickInlineFile}
            onDownloadFile={filesTransport ? handleDownloadInlineFile : undefined}
          />
        );
      }
      return turn.text ? <Markdown text={turn.text} onOpenLink={openLink} /> : null;
    };

    const quoteHandler =
      !archived && onQuoteReply && copyText.trim()
        ? () => onQuoteReply({ turnId: turn.id, text: copyText.trim() })
        : undefined;
    const scrollToTopHandler =
      turn.role === 'assistant' && copyText.trim()
        ? () => {
            scrollTurnToTop(scrollRef.current, turn.id);
          }
        : undefined;

    if (isDmTurn) {
      const dmSummary = resolveBotDmTurnSummary(turn, visibleTurns, turnIdx, t);
      return (
        <div
          key={turn.id}
          data-turn-id={turn.id}
          className={`bot-chat-turn is-bot-dm${turn.isStreaming ? ' is-streaming' : ''}`}
          onContextMenu={(event) => handleTurnContextMenu(event, turn, dmSummary.copyText, false)}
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
            forceExpand={Boolean(searchQuery)}
          >
            {turn.role === 'assistant' ? (
              <div data-quotable-turn={turn.id}>
                {showArticle ? renderAssistantBody(true) : null}
                {renderPublishedFiles()}
                {isAssistantFailure ? (
                  <GrokBotFailureRow
                    botKey={botKey}
                    preset={avatarPreset}
                    detail={failureDetail || undefined}
                    inline
                    t={t}
                  />
                ) : null}
              </div>
            ) : (
              <>
                {turn.attachments && turn.attachments.length > 0 ? (
                  <SentAttachments attachments={turn.attachments} fetcher={attachmentFetcher} />
                ) : null}
                {renderUserTextOrBodyParts()}
              </>
            )}
            <ChatTurnMeta
              role={turn.role}
              timestamp={turn.timestamp}
              durationMs={showTurnDuration ? turn.durationMs : undefined}
              copyText={dmSummary.copyText}
              onQuoteReply={
                !archived && onQuoteReply && dmSummary.copyText.trim()
                  ? () => onQuoteReply({ turnId: turn.id, text: dmSummary.copyText.trim() })
                  : undefined
              }
              onScrollToTop={
                turn.role === 'assistant' && dmSummary.copyText.trim()
                  ? () => {
                      scrollTurnToTop(scrollRef.current, turn.id);
                    }
                  : undefined
              }
            />
          </BotDmFoldCard>
        </div>
      );
    }

    return (
      <div
        key={turn.id}
        data-turn-id={turn.id}
        className={`bot-chat-turn${turn.isStreaming ? ' is-streaming' : ''}`}
        onContextMenu={(event) => handleTurnContextMenu(event, turn, copyText, canEditThisTurn)}
      >
        {showArticle ? (
          <article
            data-quotable-turn={turn.role === 'assistant' ? turn.id : undefined}
            className={`bot-chat-bubble ${isWebhookAttribution(turnAttr) ? 'assistant' : turn.role}${turn.role === 'user' && turnAttr?.kind === 'bot' ? ' is-peer' : ''}${turn.isStreaming ? ' streaming' : ''}${isEditingTarget ? ' is-editing-target' : ''}${isAfterEditingTarget ? ' is-editing-after' : ''}`}
          >
            {turnAttr ? (
              <MessageAttributionBadge attribution={turnAttr} />
            ) : null}
            {turn.role === 'assistant' ? renderAssistantBody(false) : null}
            {renderPublishedFiles()}
            {turn.role === 'user' && turn.attachments && turn.attachments.length > 0 ? (
              <SentAttachments attachments={turn.attachments} fetcher={attachmentFetcher} />
            ) : null}
            {turn.role === 'user' ? (
              <CollapsibleUserBubble text={turn.text} forceExpand={Boolean(searchQuery)}>
                {renderUserTextOrBodyParts()}
              </CollapsibleUserBubble>
            ) : null}
          </article>
        ) : null}
        {isAssistantFailure ? (
          <GrokBotFailureRow
            botKey={botKey}
            preset={avatarPreset}
            detail={failureDetail || undefined}
            inline
            t={t}
          />
        ) : null}
        <ChatTurnMeta
          role={turn.role}
          timestamp={turn.timestamp}
          durationMs={showTurnDuration ? turn.durationMs : undefined}
          copyText={copyText}
          onEdit={canEditThisTurn ? () => onEditTurn?.(turn) : undefined}
          onQuoteReply={quoteHandler}
          onScrollToTop={scrollToTopHandler}
        />
      </div>
    );
  };

  return (
    <>
      <div className="desktop-transcript-shell" data-chat-density={density}>
        {onSearchChange && onCloseFind ? (
          <InChatFindBar
            open={findOpen}
            query={search}
            onQueryChange={onSearchChange}
            onClose={onCloseFind}
            containerRef={scrollRef}
            contentVersion={findContentVersion}
            className="desktop-transcript-find-bar"
          />
        ) : null}
        <section
          className="desktop-transcript bot-chat-messages"
          ref={setScrollNode}
          onScroll={handleTranscriptScroll}
          data-board-result-id={!loading && !error && !disabled ? boardResultId : undefined}
          aria-label={t('对话消息', 'Conversation')}
        >
          <div ref={contentRef} className="desktop-transcript-content">
            {hasMore || loading || error ? (
              <div className="desktop-transcript-pager">
                {hasMore ? (
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={loading}
                    onClick={onLoadMore}
                  >
                    {loading ? t('加载中…', 'Loading…') : t('加载更多消息', 'Load more messages')}
                  </button>
                ) : null}
                {loading && !hasMore ? (
                  <span className="desktop-transcript-pager-status">{t('加载中…', 'Loading…')}</span>
                ) : null}
                <ErrorNotice
                  compact
                  error={error ?? undefined}
                  actionLabel={error && onRetry ? t('重试', 'Retry') : undefined}
                  onAction={onRetry}
                />
              </div>
            ) : null}

            {visibleTurns.length === 0 && !displayGeneratingText ? (
              <div className="desktop-transcript-empty bot-chat-empty">
                <GrokBotEmptyHero
                  botKey={botKey}
                  preset={avatarPreset}
                  roleName={bot.role}
                  isPrimary={bot.isPrimary}
                  starBadge={bot.isPrimary}
                  platformBadge={platformBadge}
                  offline={disabled}
                  size={84}
                />
                <h2>{bot.role}</h2>
                <p>{bot.description || t('开始一段新的对话。', 'Start a new conversation.')}</p>
                {emptyActions && !loading && !error ? <div className="desktop-transcript-empty-actions">{emptyActions}</div> : null}
              </div>
            ) : (
              displayGroups.map((group) => {
                if (group.kind === 'schedule-fold-group') {
                  return (
                    <ScheduleFoldGroup
                      key={group.id}
                      id={group.id}
                      runs={group.runs}
                      forceExpand={Boolean(searchQuery)}
                      renderTriggerExtra={(triggerTurn) =>
                        triggerTurn.attachments && triggerTurn.attachments.length > 0 ? (
                          <SentAttachments attachments={triggerTurn.attachments} fetcher={attachmentFetcher} />
                        ) : null
                      }
                      renderReply={(replyTurn, replyIndex) => renderSingleTurn(replyTurn, replyIndex)}
                    />
                  );
                }
                if (group.kind === 'schedule-run') {
                  return (
                    <ScheduleRunGroup
                      key={group.id}
                      run={group}
                      forceExpandTrigger={Boolean(searchQuery)}
                      triggerExtraContent={
                        group.triggerTurn.attachments && group.triggerTurn.attachments.length > 0 ? (
                          <SentAttachments attachments={group.triggerTurn.attachments} fetcher={attachmentFetcher} />
                        ) : null
                      }
                      renderReply={(replyTurn, replyIndex) => renderSingleTurn(replyTurn, replyIndex)}
                    />
                  );
                }
                return renderSingleTurn(group.turn, group.index);
              })
            )}

            {livePaused && !liveRecovering ? (
              <div className="grok-working-slot-paused" style={{ minHeight: 36 }} aria-hidden="true" />
            ) : (
              <GrokBotWorkingSlot
                key={botKey}
                botKey={botKey}
                preset={avatarPreset}
                isBusy={livePaused ? false : slotBusy}
                isRecovering={livePaused && liveRecovering}
                activity={livePaused || liveStale ? undefined : (activity ?? undefined)}
                learning={livePaused ? null : (effectiveLive?.learning ?? null)}
                onOpenLearnedSkills={onOpenLearnedSkills}
                isStreaming={livePaused ? false : Boolean(displayGeneratingText)}
                activeTool={livePaused ? null : activeLiveTool}
                activeToolName={livePaused ? null : activeLiveToolName}
                hasThinking={
                  livePaused
                    ? false
                    : Boolean(lastTurn?.role === 'assistant' && lastTurn.thinking && !displayGeneratingText)
                }
                queuedCount={livePaused ? 0 : (effectiveLive?.queuedCount ?? 0)}
                hasError={livePaused ? false : (latestTurnHasError || phaseFailed)}
                isUploading={Boolean(isUploading)}
                isLoadingHistory={Boolean(loading && visibleTurns.length === 0)}
                awaitingResponse={livePaused ? false : Boolean(awaitingAnswer)}
                awaitingSecurityApproval={livePaused ? false : effectiveAwaitingSecurityApproval}
                toolCount={livePaused ? 0 : latestAssistantToolCount}
                transientEvent={livePaused ? null : transientEvent}
                startedAt={livePaused ? undefined : workingSlotStartedAt}
                failure={livePaused ? undefined : slotFailure}
                reserveSlot
                t={t}
              />
            )}
            <ErrorNotice error={linkError} onDismiss={() => setLinkError('')} compact />
          </div>
        </section>

        <UserMessageRail
          items={userRailItems}
          containerRef={scrollRef}
          className="desktop-transcript-rail"
        />

        {!isStuck && visibleTurns.length > 0 ? (
          <button
            type="button"
            className={`desktop-jump-latest${hasUnseenBelow ? ' has-new' : ''}`}
            onClick={() => {
              setHasUnseenBelow(false);
              scrollToBottom({
                behavior: prefersReducedMotion() ? 'auto' : 'smooth',
                forceStick: true,
              });
            }}
            aria-label={hasUnseenBelow ? t('查看最新消息', 'Jump to new messages') : t('回到底部', 'Scroll to bottom')}
          >
            <ArrowDown size={14} aria-hidden="true" />
            <span>{hasUnseenBelow ? t('新消息', 'New messages') : t('回到底部', 'Jump to latest')}</span>
          </button>
        ) : null}

        <SelectionQuotePopover
          containerRef={scrollRef}
          onQuote={handleSelectionQuote}
          disabled={archived || !onQuoteReply}
        />
      </div>
      <TurnContextMenu menu={turnMenu} onClose={() => setTurnMenu(null)} />
      <FilePreviewModal
        file={previewFile}
        transport={filesTransport}
        open={Boolean(previewFile)}
        onClose={() => setPreviewFile(null)}
        onQuoteInChat={
          onQuoteFileInChat
            ? (file) => {
                setPreviewFile(null);
                onQuoteFileInChat(file);
              }
            : undefined
        }
        onDeleted={() => {
          setPreviewFile(null);
          refreshFileResolutions();
        }}
        onRenamed={(updated) => {
          setPreviewFile(updated);
          refreshFileResolutions();
        }}
        onDownloaded={(file, res) => {
          notice.notify({
            id: `transcript-file-downloaded:${file.fileId}`,
            tone: 'success',
            title: t(`已下载 ${file.name}`, `Downloaded ${file.name}`),
            detail: res.savedPath || undefined,
          });
        }}
      />
    </>
  );
}
