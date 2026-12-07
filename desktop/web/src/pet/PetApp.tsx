import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { emitTo, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  ArrowUp,
  Bell,
  CheckCircle2,
  ExternalLink,
  FileText,
  FolderOpen,
  History,
  Mic,
  RefreshCw,
  SendHorizontal,
  Settings2,
  ShieldAlert,
  Sparkles,
  Square,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  BodyPart,
  CenterFilePublishedPresentation,
  CenterFileRecord,
} from '../../../../center-contract/index.js';
import type { QuestionnairePresentation } from '../../../../host-core/index.js';
import {
  InlineFileBody,
  PublishedFileCard,
  createCenterFileRefPart,
  flattenBodyParts,
  hasCenterFileRefs,
  type CenterFileUploadProgress,
} from '../../../../web/src/center-files';
import {
  GrokBotAnimatedMark,
  getDefaultBotAvatarPreset,
  normalizeMouthStyle,
  resolveBotAvatarPreset,
  useReducedMotion,
  type GrokAnimatedMarkActionSignal,
} from '../../../../web/src/GrokBotAvatar';
import {
  isBotActivityBusy,
  isBotPreLlmPhase,
  parseBotActivityStartedAt,
} from '../../../../web/src/botActivity';
import type { GrokMascotState } from '../../../../web/src/grokMascotEngine';
import {
  resolveUnifiedMascotState,
  type MascotTransientEvent,
} from '../../../../web/src/mascotStateMachine';
import { classifyMarkdownLink } from '../../../../web/src/markdownLink';
import {
  ToolPresentationCard,
  type QuestionnaireSubmitPayload,
} from '../../../../web/src/ToolPresentation';
import { useText } from '../../../../web/src/ui';
import {
  INITIAL_PET_SNAPSHOT,
  PET_EVENTS,
  type DesktopPetAction,
  type DesktopPetDropAction,
  type DesktopPetResult,
  type DesktopPetSnapshot,
  type DesktopPetWindowState,
  type PetFileDropEvent,
  type PetFileDropFeedback,
  type PetProactiveAlert,
  type PetWindowHitRect,
} from './protocol';
import {
  PET_LAYOUT_CONSTANTS,
  ackComposerOpenNative,
  beginComposerClose,
  beginComposerOpen,
  canCommitComposerOpen,
  closeContextMenuFocus,
  commitComposerOpen,
  completeComposerClose,
  createInitialComposerState,
  createInitialContextMenuFocusState,
  doesViewportMatchLayout,
  evaluateComposerFocusEvent,
  evaluateContextMenuFocusEvent,
  forceCloseComposer,
  mergePetOrientation,
  openContextMenuFocus,
  planComposerCloseLayout,
  planComposerOpenLayout,
  shouldHoldOrientationUpdate,
  shouldRenderComposer,
  shouldSyncNormalNativeLayout,
  type ComposerPhase,
  type ComposerState,
  type ContextMenuFocusEvent,
  type ContextMenuFocusState,
  type PetOrientation,
  type ViewportSize,
} from './composerLayout';
import {
  consumePetSendResult,
  resolvePetVoiceTranscript,
  type PetComposerFlight,
  type PetVoiceRecordingState,
} from './composerInput';
import {
  INITIAL_RESOLVED_PET_AVATAR_STATE,
  resolvePetAvatarState,
  type ResolvedPetAvatarState,
} from './avatarReady';
import {
  captureDismissedStream,
  reconcileDismissedStream,
  canAutoShowLatestReply,
  planMascotTransition,
  type DismissedStreamState,
} from './petPresentation';
import {
  createPetAmbientState,
  isRapidDragMotion,
  onPetInteraction,
  resolvePetMaxFrameRate,
  stepPetAmbient,
  type PetAmbientActionKind,
  type PetAmbientState,
  type PetInteractionKind,
  type PetInteractionPayload,
} from './ambientLifecycle';
import { resolvePetTheme } from './theme';
import { createPetVoice, voiceError, type PetVoiceStatus } from './voice';
import { VoiceSettings } from './VoiceSettings';
import { onPetPrePlacement, petSurfaceWidth, petWindow } from './windowApi';

const AUTO_READ_KEY = 'pibot-desktop-pet-auto-read:v1';
const AUTO_FADE_KEY = 'pibot-desktop-pet-auto-fade:v1';
const DND_KEY = 'pibot-desktop-pet-dnd:v1';
const AVATAR_CONFIG_STORE_KEY = 'bot-hub-avatar-config-v2';
const AUTO_FADE_MS = 10_000;
const PROACTIVE_AUTO_TUCK_MS = 15_000;

function layoutRectRelativeTo(node: HTMLElement, ancestor: HTMLElement) {
  let left = 0;
  let top = 0;
  let el: HTMLElement | null = node;
  while (el && el !== ancestor) {
    left += el.offsetLeft - el.scrollLeft;
    top += el.offsetTop - el.scrollTop;
    el = el.offsetParent as HTMLElement | null;
  }
  return { left, top, width: node.offsetWidth, height: node.offsetHeight };
}

const targetKey = (state: DesktopPetSnapshot) =>
  state.deviceId && state.botId ? state.deviceId + ':' + state.botId : '';

function readLocal(key: string): string {
  try { return localStorage.getItem(key) ?? ''; } catch { return ''; }
}
function writeLocal(key: string, text: string): void {
  try {
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
  } catch { /* Preferences remain usable when local storage is unavailable. */ }
}

const postAction = (action: DesktopPetAction) => emitTo('main', PET_EVENTS.action, action);

const PET_AVATAR_RESOLVER = {
  resolvePreset: resolveBotAvatarPreset,
  getDefaultPreset: getDefaultBotAvatarPreset,
};

type SendFlight = PetComposerFlight & { assistantIds: Set<string> };
type Recording = PetVoiceRecordingState & { start: Promise<void>; released: boolean };
type PendingRpc = { resolve: (result: DesktopPetResult) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

type PetDropUiState =
  | { phase: 'enter'; dropAction: DesktopPetDropAction }
  | {
      phase: 'uploading';
      batchId: string;
      dropAction: DesktopPetDropAction;
      fileName?: string;
      percent?: number;
    }
  | {
      phase: 'done' | 'error';
      batchId: string;
      dropAction: DesktopPetDropAction;
      files: CenterFileRecord[];
      skipped: string[];
      error?: string;
      feedback?: PetFileDropFeedback | null;
      manualSent?: boolean;
      manualSending?: boolean;
    };

type BubbleDescriptor =
  | { kind: 'menu'; id: 'menu' }
  | { kind: 'settings'; id: 'settings' }
  | { kind: 'voice'; id: string; text: string }
  | { kind: 'file-drop'; id: string; drop: PetDropUiState }
  | {
      kind: 'question';
      id: string;
      presentation: QuestionnairePresentation;
      interactive: boolean;
      interrupted?: boolean;
      settledReceipt?: boolean;
    }
  | {
      kind: 'handoff';
      id: string;
      title: string;
      detail: string;
      tone: 'attention' | 'info' | 'danger';
      badge: string;
      actionLabel?: string;
      showRefresh?: boolean;
    }
  | {
      kind: 'speech';
      id: string;
      text: string;
      streaming: boolean;
      promptQuote?: string;
      promptBodyParts?: BodyPart[];
      publishedFiles?: CenterFilePublishedPresentation[];
      messageId?: string;
    }
  | { kind: 'proactive-alert'; id: string; alert: PetProactiveAlert };

const PetMarkdown = memo(function PetMarkdown({
  text,
  onCopyLink,
}: {
  text: string;
  onCopyLink: (value: string, kind: 'web' | 'host-path') => void;
}) {
  return (
    <div className="pet-md">
      <ReactMarkdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => {
            const link = classifyMarkdownLink(href);
            if (!link) return <>{children}</>;
            const value = link.kind === 'web' ? link.href : link.path;
            return (
              <button
                type="button"
                className="pet-md-link"
                title={value}
                onClick={() => onCopyLink(value, link.kind)}
              >
                {children}
              </button>
            );
          },
          img: ({ alt }) => <span className="pet-md-img">{alt || ''}</span>,
          pre: ({ children }) => <pre tabIndex={0}>{children}</pre>,
          table: ({ children }) => <div className="pet-md-table"><table>{children}</table></div>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

export function PetApp() {
  const t = useText();
  const [snapshot, setSnapshot] = useState(INITIAL_PET_SNAPSHOT);
  const snapshotRef = useRef(snapshot);
  const [avatarState, setAvatarState] = useState<ResolvedPetAvatarState>(INITIAL_RESOLVED_PET_AVATAR_STATE);
  const avatarStateRef = useRef<ResolvedPetAvatarState>(INITIAL_RESOLVED_PET_AVATAR_STATE);
  const windowRevealedRef = useRef(false);
  const [windowStatusReady, setWindowStatusReady] = useState(false);
  const resolvedAvatar = avatarState.avatar;
  const hasResolvedAvatar = resolvedAvatar !== null;
  const [layout, setLayout] = useState<PetOrientation>({
    dockSide: 'right',
    panelSide: 'top',
    composerAbove: false,
    composited: true,
  });
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const nativeAppliedSizeRef = useRef<{
    requestedW: number;
    requestedH: number;
    appliedW: number;
    appliedH: number;
  } | null>(null);
  const [composerPhase, setComposerPhase] = useState<ComposerPhase>('closed');
  const composerStateRef = useRef<ComposerState>(
    createInitialComposerState({
      domFocused: typeof document !== 'undefined' ? document.hasFocus() : false,
    }),
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [ctxMenuOpen, setCtxMenuOpen] = useState(false);
  const ctxMenuFocusRef = useRef<ContextMenuFocusState>(
    createInitialContextMenuFocusState({
      domFocused: typeof document !== 'undefined' ? document.hasFocus() : false,
    }),
  );
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const [hoveringDock, setHoveringDock] = useState(false);
  const [hoveringAvatar, setHoveringAvatar] = useState(false);
  const hoveringAvatarRef = useRef(false);
  const [hoveringBubble, setHoveringBubble] = useState(false);
  const [bubbleFocused, setBubbleFocused] = useState(false);
  const reducedMotion = useReducedMotion();
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const [composerText, setComposerText] = useState('');
  const composerTextRef = useRef('');
  const composerInputRevisionRef = useRef(0);
  const windowVisibleRef = useRef(true);
  const [notice, setNotice] = useState('');
  const [sendFlight, setSendFlight] = useState<SendFlight | null>(null);
  const sendFlightRef = useRef<SendFlight | null>(null);
  const [autoRead, setAutoRead] = useState(() => readLocal(AUTO_READ_KEY) === 'true');
  const [autoFade, setAutoFade] = useState(() => readLocal(AUTO_FADE_KEY) === 'true');
  const [dndMode, setDndMode] = useState(() => readLocal(DND_KEY) === 'true');
  const [replyToRead, setReplyToRead] = useState<SendFlight | null>(null);
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const speakTokenRef = useRef(0);
  const [voiceStatus, setVoiceStatus] = useState<PetVoiceStatus>({ phase: 'idle' });
  const [voice] = useState(() => createPetVoice({ onState: setVoiceStatus }));
  const recordingRef = useRef<Recording | null>(null);
  const [pageVisible, setPageVisible] = useState(!document.hidden);
  const windowDropActionRef = useRef<DesktopPetDropAction>('libraryOnly');
  const [dropState, setDropState] = useState<PetDropUiState | null>(null);
  const pendingDropFeedbackRef = useRef<Map<string, PetFileDropFeedback>>(new Map());

  // Bubble visibility & settlement tracking
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const [dismissedStream, setDismissedStream] = useState<DismissedStreamState | null>(null);
  const dismissedStreamRef = useRef<DismissedStreamState | null>(null);
  const [tuckedProactiveIds, setTuckedProactiveIds] = useState<Set<string>>(() => new Set());
  const [revealedProactiveId, setRevealedProactiveId] = useState<string | null>(null);
  const [forcedReplyId, setForcedReplyId] = useState<string | null>(null);
  const [recentQuestionId, setRecentQuestionId] = useState<string | null>(null);
  const initialReplyCapturedRef = useRef<string | null>(null);
  const pendingRpcRef = useRef<Map<string, PendingRpc>>(new Map());
  const [displayedMascotState, setDisplayedMascotState] = useState<GrokMascotState>(INITIAL_PET_SNAPSHOT.mascotState);
  const displayedMascotStateRef = useRef<GrokMascotState>(INITIAL_PET_SNAPSHOT.mascotState);
  const pendingMascotDwellStateRef = useRef<GrokMascotState | null>(null);
  const mascotDwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mascotTargetKeyRef = useRef<string>(targetKey(INITIAL_PET_SNAPSHOT));
  const [ambientState, setAmbientState] = useState<PetAmbientState>(() =>
    createPetAmbientState(Date.now(), 'desktop-pet'),
  );
  const ambientStateRef = useRef<PetAmbientState>(ambientState);
  const [actionSignal, setActionSignal] = useState<GrokAnimatedMarkActionSignal | null>(null);
  const actionSignalSeqRef = useRef(0);
  const [securityAlertPulse, setSecurityAlertPulse] = useState(false);
  const [freshFailureActive, setFreshFailureActive] = useState(false);
  const [reflectionReadingPhase, setReflectionReadingPhase] = useState(false);
  const [pulseThinkingMorph, setPulseThinkingMorph] = useState(false);
  const isDraggingRef = useRef(false);
  const dragEndTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScreenPosRef = useRef<{ x: number; y: number; ts: number } | null>(null);
  const isPetAmbientIdleRef = useRef(true);
  const dndModeRef = useRef(dndMode);
  dndModeRef.current = dndMode;
  const wasBusyRef = useRef(false);
  const busyStartedAtRef = useRef<number | null>(null);
  const busyPeakToolCountRef = useRef(0);
  const busyTargetKeyRef = useRef<string>(targetKey(INITIAL_PET_SNAPSHOT));
  const seenProactiveAlertIdRef = useRef<string | null>(null);
  const seenLearningOutcomeSeqRef = useRef<number | null>(null);
  const failureTargetKeyRef = useRef<string>(targetKey(INITIAL_PET_SNAPSHOT));
  const lastActivityPhaseRef = useRef(INITIAL_PET_SNAPSHOT.activity.phase);

  const stageRef = useRef<HTMLElement | null>(null);
  const envelopeRef = useRef<HTMLDivElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const composerAreaRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const pointerRef = useRef<{
    id: number;
    x: number;
    y: number;
    ts: number;
    lastX: number;
    lastY: number;
    lastTs: number;
  } | null>(null);
  const avatarPressValidRef = useRef(false);
  const lastLayoutKeyRef = useRef('');
  const focusPendingRef = useRef(false);
  const activeBubbleRef = useRef<BubbleDescriptor | null>(null);
  const canRecallReplyRef = useRef(false);
  const openReadyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openIpcTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeRafRef = useRef<number | null>(null);
  const avatarPressResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const avatarRightPressRef = useRef(false);
  const avatarRightPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showComposer = shouldRenderComposer(composerPhase, settingsOpen);
  const composerRequested = composerPhase === 'opening' || composerPhase === 'open';
  const dockCompact = composerPhase === 'open' || composerPhase === 'closing';

  const report = useCallback((error: unknown) => setNotice(voiceError(error)), []);

  const clearMascotDwellTimer = useCallback(() => {
    if (mascotDwellTimerRef.current !== null) {
      clearTimeout(mascotDwellTimerRef.current);
      mascotDwellTimerRef.current = null;
    }
    pendingMascotDwellStateRef.current = null;
  }, []);

  const clearDragEndTimer = useCallback(() => {
    if (dragEndTimerRef.current !== null) {
      clearTimeout(dragEndTimerRef.current);
      dragEndTimerRef.current = null;
    }
  }, []);

  const emitActionSignal = useCallback((kind: PetAmbientActionKind) => {
    if (reducedMotionRef.current) return;
    actionSignalSeqRef.current += 1;
    setActionSignal({ id: actionSignalSeqRef.current, kind });
  }, []);

  const triggerInteraction = useCallback((kind: PetInteractionKind, payload?: PetInteractionPayload) => {
    const result = onPetInteraction(ambientStateRef.current, kind, Date.now(), payload);
    if (result.state !== ambientStateRef.current) {
      ambientStateRef.current = result.state;
      setAmbientState(result.state);
    }
    if (result.action) {
      emitActionSignal(result.action);
    }
  }, [emitActionSignal]);

  const stepAmbientNow = useCallback((nowMs: number = Date.now()) => {
    const next = stepPetAmbient(ambientStateRef.current, {
      nowMs,
      isIdle: isPetAmbientIdleRef.current,
      dndMode: dndModeRef.current,
      isHovering: hoveringAvatarRef.current,
      isDragging: isDraggingRef.current,
      reducedMotion: reducedMotionRef.current,
    });
    if (next !== ambientStateRef.current) {
      ambientStateRef.current = next;
      setAmbientState(next);
    }
  }, []);

  const endPetDrag = useCallback(() => {
    clearDragEndTimer();
    lastScreenPosRef.current = null;
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    triggerInteraction('drag-end');
  }, [clearDragEndTimer, triggerInteraction]);

  const clearDismissedStream = useCallback(() => {
    dismissedStreamRef.current = null;
    setDismissedStream(null);
  }, []);

  const stopBotTask = useCallback(() => {
    const state = snapshotRef.current;
    if (state.deviceId && state.botId) {
      void postAction({
        id: crypto.randomUUID(),
        kind: 'stop',
        deviceId: state.deviceId,
        botId: state.botId,
      }).catch(report);
    }
  }, [report]);

  const clearAvatarPressResetTimer = useCallback(() => {
    if (avatarPressResetTimerRef.current !== null) {
      clearTimeout(avatarPressResetTimerRef.current);
      avatarPressResetTimerRef.current = null;
    }
  }, []);

  const clearAvatarRightPressTimer = useCallback(() => {
    if (avatarRightPressTimerRef.current !== null) {
      clearTimeout(avatarRightPressTimerRef.current);
      avatarRightPressTimerRef.current = null;
    }
  }, []);

  const scheduleAvatarPressReset = useCallback(() => {
    clearAvatarPressResetTimer();
    avatarPressResetTimerRef.current = setTimeout(() => {
      avatarPressResetTimerRef.current = null;
      if (!pointerRef.current) {
        avatarPressValidRef.current = false;
      }
    }, 0);
  }, [clearAvatarPressResetTimer]);

  const scheduleAvatarRightPressReset = useCallback(() => {
    clearAvatarRightPressTimer();
    avatarRightPressTimerRef.current = setTimeout(() => {
      avatarRightPressTimerRef.current = null;
      avatarRightPressRef.current = false;
    }, 0);
  }, [clearAvatarRightPressTimer]);

  const updateComposerState = useCallback((next: ComposerState) => {
    const prev = composerStateRef.current;
    composerStateRef.current = next;
    if (prev.phase !== next.phase) {
      setComposerPhase(next.phase);
    }
  }, []);

  const clearComposerTimers = useCallback(() => {
    if (openReadyTimerRef.current !== null) {
      clearTimeout(openReadyTimerRef.current);
      openReadyTimerRef.current = null;
    }
    if (openIpcTimerRef.current !== null) {
      clearTimeout(openIpcTimerRef.current);
      openIpcTimerRef.current = null;
    }
    if (closeRafRef.current !== null) {
      cancelAnimationFrame(closeRafRef.current);
      closeRafRef.current = null;
    }
  }, []);

  const resetStageScroll = useCallback(() => {
    const stage = stageRef.current;
    if (stage) {
      if (stage.scrollLeft !== 0) stage.scrollLeft = 0;
      if (stage.scrollTop !== 0) stage.scrollTop = 0;
    }
    const env = envelopeRef.current;
    if (env) {
      if (env.scrollLeft !== 0) env.scrollLeft = 0;
      if (env.scrollTop !== 0) env.scrollTop = 0;
    }
    if (typeof document !== 'undefined') {
      const scrolling = document.scrollingElement;
      if (scrolling) {
        if (scrolling.scrollLeft !== 0) scrolling.scrollLeft = 0;
        if (scrolling.scrollTop !== 0) scrolling.scrollTop = 0;
      }
      if (document.documentElement.scrollLeft !== 0) document.documentElement.scrollLeft = 0;
      if (document.documentElement.scrollTop !== 0) document.documentElement.scrollTop = 0;
      if (document.body) {
        if (document.body.scrollLeft !== 0) document.body.scrollLeft = 0;
        if (document.body.scrollTop !== 0) document.body.scrollTop = 0;
      }
    }
    if (typeof window !== 'undefined' && (window.scrollX !== 0 || window.scrollY !== 0)) {
      window.scrollTo(0, 0);
    }
  }, []);

  const focusComposerNoScroll = useCallback(() => {
    const el = composerRef.current;
    if (!el || el.disabled) return;
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
    resetStageScroll();
  }, [resetStageScroll]);

  const closeContextMenu = useCallback((options?: { restoreComposerFocus?: boolean }) => {
    ctxMenuFocusRef.current = closeContextMenuFocus(ctxMenuFocusRef.current);
    setCtxMenuOpen(false);
    if (options?.restoreComposerFocus && composerStateRef.current.phase === 'open') {
      requestAnimationFrame(() => {
        if (composerStateRef.current.phase === 'open') {
          focusComposerNoScroll();
        }
      });
    }
  }, [focusComposerNoScroll]);

  const toggleContextMenu = useCallback(() => {
    if (ctxMenuFocusRef.current.open) {
      closeContextMenu({ restoreComposerFocus: true });
      return;
    }
    const domFocused = typeof document !== 'undefined' ? document.hasFocus() : false;
    ctxMenuFocusRef.current = openContextMenuFocus(ctxMenuFocusRef.current, domFocused);
    setCtxMenuOpen(true);
  }, [closeContextMenu]);

  const dispatchContextMenuFocusEvent = useCallback((event: ContextMenuFocusEvent) => {
    const result = evaluateContextMenuFocusEvent(ctxMenuFocusRef.current, event);
    ctxMenuFocusRef.current = result.state;
    if (result.shouldDismiss) {
      setCtxMenuOpen(false);
      return;
    }
    if (result.needsStatusProbe) {
      const probeToken = result.state.token;
      void petWindow('status')
        .then((status) => {
          if (typeof status.focused !== 'boolean') return;
          const probed = evaluateContextMenuFocusEvent(ctxMenuFocusRef.current, {
            kind: 'native-status-probe',
            token: probeToken,
            focused: status.focused,
          });
          ctxMenuFocusRef.current = probed.state;
          if (probed.shouldDismiss) {
            setCtxMenuOpen(false);
          }
        })
        .catch(() => {});
    }
  }, []);

  const readViewportSize = useCallback((): ViewportSize => {
    const stage = stageRef.current;
    if (stage && stage.clientWidth > 0 && stage.clientHeight > 0) {
      return { width: stage.clientWidth, height: stage.clientHeight };
    }
    return {
      width: typeof window !== 'undefined' ? window.innerWidth : PET_LAYOUT_CONSTANTS.COLLAPSED_W,
      height: typeof window !== 'undefined' ? window.innerHeight : PET_LAYOUT_CONSTANTS.COLLAPSED_H,
    };
  }, []);

  const measureNonComposerContent = useCallback(() => {
    const env = envelopeRef.current;
    if (!env) {
      return { baseContentWidth: 0, baseContentHeight: PET_LAYOUT_CONSTANTS.DOCK_HEIGHT };
    }
    let maxW = 0;
    let totalH = 0;
    for (let i = 0; i < env.children.length; i += 1) {
      const child = env.children[i] as HTMLElement;
      if (child.classList.contains('pet-composer-area')) continue;
      if (child.offsetWidth > maxW) maxW = child.offsetWidth;
      const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(child)
        : null;
      const marginTop = style ? parseFloat(style.marginTop) || 0 : 0;
      const marginBottom = style ? parseFloat(style.marginBottom) || 0 : 0;
      totalH += child.offsetHeight + marginTop + marginBottom;
    }
    return {
      baseContentWidth: maxW,
      baseContentHeight: Math.max(PET_LAYOUT_CONSTANTS.DOCK_HEIGHT, Math.ceil(totalH)),
    };
  }, []);

  const applyWindowState = useCallback((state: DesktopPetWindowState, forceOrientation = false) => {
    if (!forceOrientation && shouldHoldOrientationUpdate(composerStateRef.current.phase)) {
      return;
    }
    setLayout((prev) => mergePetOrientation(prev, state));
  }, []);

  const stopReading = useCallback(() => {
    speakTokenRef.current += 1;
    setSpeakingMessageId(null);
    voice.stopSpeaking();
  }, [voice]);

  const clearComposerInput = useCallback(() => {
    composingRef.current = false;
    composerInputRevisionRef.current += 1;
    if (composerTextRef.current !== '') {
      composerTextRef.current = '';
      setComposerText('');
    }
  }, []);

  const changeComposerText = useCallback((text: string) => {
    setNotice('');
    composerInputRevisionRef.current += 1;
    composerTextRef.current = text;
    setComposerText(text);
  }, []);

  const cancelRecording = useCallback(() => {
    recordingRef.current = null;
    voice.cancelRecording();
  }, [voice]);

  const tryCommitComposerOpen = useCallback((timedOut = false): boolean => {
    const current = composerStateRef.current;
    const viewport = readViewportSize();
    const check = canCommitComposerOpen(current, viewport, timedOut);
    if (!check.ready) return false;

    clearComposerTimers();
    const domFocused = typeof document !== 'undefined' ? document.hasFocus() : false;
    const { state: nextState, orientation } = commitComposerOpen(current, Date.now(), domFocused);
    flushSync(() => {
      if (orientation) {
        setLayout((prev) => mergePetOrientation(prev, orientation));
      }
      updateComposerState(nextState);
    });
    resetStageScroll();
    return true;
  }, [clearComposerTimers, readViewportSize, resetStageScroll, updateComposerState]);

  const requestOpenComposer = useCallback((options?: { ignoreCurrentBubble?: boolean }) => {
    const current = composerStateRef.current;
    if (current.phase === 'opening' || current.phase === 'open') return;

    clearComposerTimers();
    const { baseContentWidth, baseContentHeight } = options?.ignoreCurrentBubble
      ? { baseContentWidth: 0, baseContentHeight: PET_LAYOUT_CONSTANTS.DOCK_HEIGHT }
      : measureNonComposerContent();
    const target = planComposerOpenLayout({
      baseContentWidth,
      baseContentHeight,
      canRecallReply: canRecallReplyRef.current,
      draft: composerTextRef.current,
    });

    const next = beginComposerOpen(current, target);
    const token = next.token;
    updateComposerState(next);
    lastLayoutKeyRef.current = '';

    openIpcTimerRef.current = setTimeout(() => {
      if (composerStateRef.current.token === token && composerStateRef.current.phase === 'opening') {
        tryCommitComposerOpen(true);
      }
    }, PET_LAYOUT_CONSTANTS.OPEN_IPC_TIMEOUT_MS);

    void petWindow('set-layout', undefined, {
      width: target.width,
      height: target.height,
      composerHeight: target.composerHeight,
      focus: true,
      hitRects: [],
    })
      .then((nextWindowState) => {
        if (typeof nextWindowState.width === 'number' && typeof nextWindowState.height === 'number') {
          nativeAppliedSizeRef.current = {
            requestedW: petSurfaceWidth(target.width),
            requestedH: target.height,
            appliedW: nextWindowState.width,
            appliedH: nextWindowState.height,
          };
        }
        if (composerStateRef.current.token !== token || composerStateRef.current.phase !== 'opening') {
          return;
        }
        if (typeof nextWindowState.composerAbove === 'boolean') {
          setLayout((prev) => mergePetOrientation(prev, { composerAbove: nextWindowState.composerAbove }));
        }
        const acked = ackComposerOpenNative(composerStateRef.current, token, nextWindowState);
        updateComposerState(acked);

        if (tryCommitComposerOpen(false)) return;

        if (openReadyTimerRef.current !== null) clearTimeout(openReadyTimerRef.current);
        openReadyTimerRef.current = setTimeout(() => {
          if (composerStateRef.current.token === token && composerStateRef.current.phase === 'opening') {
            tryCommitComposerOpen(true);
          }
        }, PET_LAYOUT_CONSTANTS.OPEN_READY_TIMEOUT_MS);
      })
      .catch(() => {
        if (composerStateRef.current.token === token && composerStateRef.current.phase === 'opening') {
          tryCommitComposerOpen(true);
        }
      });
  }, [clearComposerTimers, measureNonComposerContent, tryCommitComposerOpen, updateComposerState]);

  const requestCloseComposer = useCallback((options?: { immediate?: boolean }) => {
    clearComposerInput();
    const current = composerStateRef.current;
    if (current.phase === 'closed') return;
    if (current.phase === 'closing' && !options?.immediate) return;

    clearComposerTimers();
    cancelRecording();

    if (options?.immediate) {
      updateComposerState(forceCloseComposer(current));
      lastLayoutKeyRef.current = '';
      return;
    }

    const next = beginComposerClose(current);
    const token = next.token;
    updateComposerState(next);
    lastLayoutKeyRef.current = '';

    // Wait one paint frame so `.pet-composer-area` unmounts cleanly before shrinking native window.
    closeRafRef.current = requestAnimationFrame(() => {
      closeRafRef.current = null;
      if (composerStateRef.current.token !== token || composerStateRef.current.phase !== 'closing') {
        return;
      }
      const hasBubble = Boolean(activeBubbleRef.current);
      const { baseContentWidth, baseContentHeight } = measureNonComposerContent();
      const target = planComposerCloseLayout({
        hasBubble,
        baseContentWidth,
        baseContentHeight,
      });
      lastLayoutKeyRef.current = JSON.stringify([target.width, target.height, 0, false, []]);

      void petWindow('set-layout', undefined, {
        width: target.width,
        height: target.height,
        composerHeight: 0,
        focus: false,
        hitRects: [],
      })
        .then((nextWindowState) => {
          if (typeof nextWindowState.width === 'number' && typeof nextWindowState.height === 'number') {
            nativeAppliedSizeRef.current = {
              requestedW: petSurfaceWidth(target.width),
              requestedH: target.height,
              appliedW: nextWindowState.width,
              appliedH: nextWindowState.height,
            };
          }
          if (composerStateRef.current.token !== token || composerStateRef.current.phase !== 'closing') {
            return;
          }
          lastLayoutKeyRef.current = '';
          setLayout((prev) => mergePetOrientation(prev, nextWindowState));
          resetStageScroll();
          updateComposerState(completeComposerClose(composerStateRef.current, token));
        })
        .catch(() => {
          if (composerStateRef.current.token === token && composerStateRef.current.phase === 'closing') {
            lastLayoutKeyRef.current = '';
            resetStageScroll();
            updateComposerState(completeComposerClose(composerStateRef.current, token));
          }
        });
    });
  }, [cancelRecording, clearComposerInput, clearComposerTimers, measureNonComposerContent, resetStageScroll, updateComposerState]);

  const speakMessage = useCallback((id: string, text: string) => {
    cancelRecording();
    setReplyToRead(null);
    stopReading();
    const token = ++speakTokenRef.current;
    setSpeakingMessageId(id);
    void voice.speak(text)
      .catch(report)
      .finally(() => {
        if (speakTokenRef.current === token) setSpeakingMessageId(null);
      });
  }, [cancelRecording, report, stopReading, voice]);

  const copyMarkdownLink = useCallback((value: string, kind: 'web' | 'host-path') => {
    const doneMessage = kind === 'web'
      ? t('已复制链接，可在浏览器打开。', 'Link copied to clipboard.')
      : t('已复制 Host 路径。', 'Host path copied to clipboard.');
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).then(
        () => setNotice(doneMessage),
        () => setNotice(value),
      );
    } else {
      setNotice(value);
    }
  }, [t]);

  const dismissBubble = useCallback((id: string) => {
    if (id.startsWith('stream:')) {
      const next = captureDismissedStream(
        snapshotRef.current.messages,
        snapshotRef.current.generationId,
      );
      dismissedStreamRef.current = next;
      setDismissedStream(next);
      return;
    }
    setDismissedIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    if (forcedReplyId === id) setForcedReplyId(null);
    if (id.startsWith('q:')) setRecentQuestionId(null);
    if (id === 'notice') setNotice('');
  }, [forcedReplyId]);

  const sendActionAwait = useCallback((action: DesktopPetAction): Promise<DesktopPetResult> => {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpcRef.current.delete(action.id);
        reject(new Error(t('操作超时，请检查主窗口状态。', 'Action timed out. Check the main window.')));
      }, 30_000);
      pendingRpcRef.current.set(action.id, { resolve, reject, timer });
      void postAction(action).catch((error) => {
        const entry = pendingRpcRef.current.get(action.id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingRpcRef.current.delete(action.id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }, [t]);

  // Listen to host state/result/window events
  useEffect(() => {
    let disposed = false;
    const unsubscribe: Array<() => void> = [];
    let repositionTimer: ReturnType<typeof setTimeout> | undefined;
    const install = async () => {
      const stateListener = await listen<DesktopPetSnapshot>(PET_EVENTS.state, ({ payload }) => {
        if (disposed) return;
        const previousKey = targetKey(snapshotRef.current);
        const previousSession = snapshotRef.current.hostSessionId;
        const sessionChanged = Boolean(previousSession && payload.hostSessionId && previousSession !== payload.hostSessionId);
        const nextKey = targetKey(payload);
        snapshotRef.current = payload;

        if (payload.questionnaire?.presentation.requestId) {
          setRecentQuestionId(payload.questionnaire.presentation.requestId);
        }

        if (previousKey !== nextKey) {
          clearDismissedStream();
          cancelRecording();
          stopReading();
          setReplyToRead(null);
          setRecentQuestionId(null);
          setForcedReplyId(null);
          initialReplyCapturedRef.current = null;
          seenLearningOutcomeSeqRef.current = null;
          clearComposerInput();
          if (previousKey && nextKey) {
            triggerInteraction('bot-switch');
          }
        }

        // Capture existing latest assistant message ID on the first ready snapshot for each
        // target bot so opening the pet stays calm & ambient instead of popping old history.
        if (initialReplyCapturedRef.current === null && payload.connection === 'ready') {
          const lastAsst = [...payload.messages].reverse().find((m) => m.role === 'assistant');
          initialReplyCapturedRef.current = lastAsst ? `speech:${lastAsst.id}` : '';
        }
        if (sessionChanged) {
          clearDismissedStream();
          cancelRecording();
          stopReading();
          setReplyToRead(null);
          const flight = sendFlightRef.current;
          if (flight) {
            sendFlightRef.current = null;
            setSendFlight(null);
            setNotice(t('主窗口已重新加载，请先在发送记录核实这条消息。', 'The main window reloaded. Check Send Records before resending this message.'));
          }
        }

        const reconciled = reconcileDismissedStream({
          dismissed: dismissedStreamRef.current,
          streamingText: payload.streamingText,
          generationId: payload.generationId,
          messages: payload.messages,
        });
        if (reconciled.dismissed !== dismissedStreamRef.current) {
          dismissedStreamRef.current = reconciled.dismissed;
          setDismissedStream(reconciled.dismissed);
        }
        if (reconciled.dismissSpeechId) {
          const speechId = reconciled.dismissSpeechId;
          setDismissedIds((prev) => {
            if (prev.has(speechId)) return prev;
            const next = new Set(prev);
            next.add(speechId);
            return next;
          });
        }

        const nextAvatarState = resolvePetAvatarState(payload, avatarStateRef.current, PET_AVATAR_RESOLVER);
        if (nextAvatarState !== avatarStateRef.current) {
          avatarStateRef.current = nextAvatarState;
          setAvatarState(nextAvatarState);
        }
        setSnapshot(payload);
      });
      if (disposed) { stateListener(); return; }
      unsubscribe.push(stateListener);

      const resultListener = await listen<DesktopPetResult>(PET_EVENTS.result, ({ payload }) => {
        if (disposed) return;
        const rpc = pendingRpcRef.current.get(payload.id);
        if (rpc) {
          clearTimeout(rpc.timer);
          pendingRpcRef.current.delete(payload.id);
          if (payload.ok) rpc.resolve(payload);
          else rpc.reject(new Error(payload.message || t('操作未完成，请打开主窗口查看。', 'Action failed. Check the main window.')));
        }
        const flight = sendFlightRef.current;
        const consumed = consumePetSendResult(flight, payload, {
          open: composerStateRef.current.phase === 'open',
          key: targetKey(snapshotRef.current),
          text: composerTextRef.current,
          revision: composerInputRevisionRef.current,
          composing: composingRef.current,
        });
        if (consumed.matched && flight) {
          sendFlightRef.current = null;
          setSendFlight(null);
          if (consumed.shouldClearInput) requestCloseComposer();
          if (consumed.shouldReadReply) {
            setReplyToRead(flight);
          }
        }
        if (!rpc) {
          if (payload.message) setNotice(payload.message);
          else if (!payload.ok) setNotice(t('操作未完成，请打开主窗口查看。', 'Open the main window to check this action.'));
        }
      });
      if (disposed) { resultListener(); return; }
      unsubscribe.push(resultListener);

      const windowListener = await listen<DesktopPetWindowState>(PET_EVENTS.window, ({ payload }) => {
        if (disposed) return;
        windowVisibleRef.current = payload.visible;
        if (payload.dropAction === 'libraryOnly' || payload.dropAction === 'sendToPetBot') {
          windowDropActionRef.current = payload.dropAction;
        }
        applyWindowState(payload);
        if (typeof payload.focused === 'boolean') {
          const docFocused = typeof document !== 'undefined' ? document.hasFocus() : false;
          dispatchContextMenuFocusEvent({
            kind: 'window-state-snapshot',
            focused: payload.focused,
            documentHasFocus: docFocused,
          });
          const result = evaluateComposerFocusEvent(composerStateRef.current, {
            kind: 'native-focus',
            focused: payload.focused,
            documentHasFocus: docFocused,
            now: Date.now(),
            isRecording: Boolean(recordingRef.current),
            isAvatarPressing: Boolean(avatarPressValidRef.current || pointerRef.current || avatarRightPressRef.current),
          });
          updateComposerState(result.state);
          if (result.shouldDismiss) {
            requestCloseComposer();
          }
        }
        if (!payload.visible) {
          windowRevealedRef.current = false;
          clearDragEndTimer();
          isDraggingRef.current = false;
          lastScreenPosRef.current = null;
          hoveringAvatarRef.current = false;
          setHoveringAvatar(false);
          cancelRecording();
          stopReading();
          requestCloseComposer({ immediate: true });
          setSettingsOpen(false);
          closeContextMenu();
          setDropState(null);
        }
      });
      if (disposed) { windowListener(); return; }
      unsubscribe.push(windowListener);

      const focusChangedListener = await getCurrentWindow().onFocusChanged(({ payload: focused }) => {
        if (disposed) return;
        dispatchContextMenuFocusEvent({
          kind: 'tauri-focus-changed',
          focused,
          documentHasFocus: typeof document !== 'undefined' ? document.hasFocus() : false,
        });
      });
      if (disposed) { focusChangedListener(); return; }
      unsubscribe.push(focusChangedListener);

      const moved = await listen(PET_EVENTS.reposition, () => {
        if (disposed) return;
        if (isDraggingRef.current) {
          const nowMs = Date.now();
          const screenX = typeof window.screenX === 'number' ? window.screenX : 0;
          const screenY = typeof window.screenY === 'number' ? window.screenY : 0;
          const prevPos = lastScreenPosRef.current;
          if (prevPos) {
            const dx = screenX - prevPos.x;
            const dy = screenY - prevPos.y;
            const dtMs = Math.max(1, nowMs - prevPos.ts);
            if (isRapidDragMotion(dx, dy, dtMs)) {
              triggerInteraction('drag-shake');
            }
          }
          lastScreenPosRef.current = { x: screenX, y: screenY, ts: nowMs };
          clearDragEndTimer();
          dragEndTimerRef.current = setTimeout(() => {
            dragEndTimerRef.current = null;
            endPetDrag();
          }, 320);
        }
        clearTimeout(repositionTimer);
        repositionTimer = setTimeout(() => {
          lastLayoutKeyRef.current = '';
          syncNativeLayoutRef.current();
        }, 160);
      });
      if (disposed) { moved(); return; }
      unsubscribe.push(moved);

      const fileDropListener = await listen<PetFileDropEvent>(PET_EVENTS.fileDrop, ({ payload }) => {
        if (disposed) return;
        const effectiveAction = payload.dropAction ?? windowDropActionRef.current;
        if (payload.phase === 'enter') {
          setDropState({ phase: 'enter', dropAction: effectiveAction });
          return;
        }
        if (payload.phase === 'leave') {
          setDropState((prev) => (prev?.phase === 'enter' ? null : prev));
          return;
        }
        if (payload.phase === 'uploading') {
          setDropState({
            phase: 'uploading',
            batchId: payload.batchId ?? '',
            dropAction: effectiveAction,
          });
          return;
        }
        if (payload.phase === 'done' || payload.phase === 'error') {
          const batchId = payload.batchId ?? '';
          const cachedFeedback = batchId ? pendingDropFeedbackRef.current.get(batchId) ?? null : null;
          if (batchId) pendingDropFeedbackRef.current.delete(batchId);
          const uploadedFiles = Array.isArray(payload.files) ? payload.files : [];
          setDropState((prev) => ({
            phase: payload.phase === 'done' ? 'done' : 'error',
            batchId,
            dropAction:
              payload.dropAction ??
              (prev && 'dropAction' in prev ? prev.dropAction : windowDropActionRef.current),
            files: uploadedFiles,
            skipped: Array.isArray(payload.skipped) ? payload.skipped : [],
            error: payload.error,
            feedback: cachedFeedback,
          }));
          if (payload.phase === 'done' && uploadedFiles.length > 0 && !payload.error) {
            triggerInteraction('drop-complete', { fileCount: uploadedFiles.length });
          }
        }
      });
      if (disposed) { fileDropListener(); return; }
      unsubscribe.push(fileDropListener);

      const uploadProgressListener = await listen<CenterFileUploadProgress>(
        'pibot:files-upload-progress',
        ({ payload }) => {
          if (disposed) return;
          const pct =
            typeof payload.totalBytes === 'number' && payload.totalBytes > 0
              ? Math.min(100, Math.max(0, Math.round((payload.loadedBytes / payload.totalBytes) * 100)))
              : undefined;
          setDropState((prev) => {
            if (!prev || prev.phase !== 'uploading') return prev;
            return {
              ...prev,
              fileName: payload.fileName || prev.fileName,
              percent: pct,
            };
          });
        },
      );
      if (disposed) { uploadProgressListener(); return; }
      unsubscribe.push(uploadProgressListener);

      const dropFeedbackListener = await listen<PetFileDropFeedback>(
        PET_EVENTS.dropFeedback,
        ({ payload }) => {
          if (disposed) return;
          if (payload.batchId) {
            pendingDropFeedbackRef.current.set(payload.batchId, payload);
          }
          setDropState((prev) => {
            if (!prev || (prev.phase !== 'done' && prev.phase !== 'error')) return prev;
            if (payload.batchId && prev.batchId && payload.batchId !== prev.batchId) return prev;
            if (payload.batchId) pendingDropFeedbackRef.current.delete(payload.batchId);
            return { ...prev, feedback: payload };
          });
        },
      );
      if (disposed) { dropFeedbackListener(); return; }
      unsubscribe.push(dropFeedbackListener);

      const windowState = await petWindow('status');
      if (disposed) return;
      windowVisibleRef.current = windowState.visible;
      if (windowState.dropAction === 'libraryOnly' || windowState.dropAction === 'sendToPetBot') {
        windowDropActionRef.current = windowState.dropAction;
      }
      applyWindowState(windowState, true);
      setWindowStatusReady(true);
      if (typeof windowState.focused === 'boolean') {
        composerStateRef.current = {
          ...composerStateRef.current,
          nativeFocused: windowState.focused,
        };
        dispatchContextMenuFocusEvent({
          kind: 'window-state-snapshot',
          focused: windowState.focused,
          documentHasFocus: typeof document !== 'undefined' ? document.hasFocus() : false,
        });
      }
      await postAction({ id: crypto.randomUUID(), kind: 'ready' });
    };
    void install().catch(report);
    return () => {
      disposed = true;
      clearTimeout(repositionTimer);
      unsubscribe.forEach((stop) => stop());
      pendingRpcRef.current.forEach((entry) => {
        clearTimeout(entry.timer);
        entry.reject(new Error('Disposed'));
      });
      pendingRpcRef.current.clear();
    };
  }, [applyWindowState, cancelRecording, clearComposerInput, clearDismissedStream, clearDragEndTimer, closeContextMenu, dispatchContextMenuFocusEvent, endPetDrag, report, requestCloseComposer, stopReading, t, triggerInteraction, updateComposerState]);

  useEffect(() => () => {
    clearComposerTimers();
    clearAvatarPressResetTimer();
    clearAvatarRightPressTimer();
    clearMascotDwellTimer();
    clearDragEndTimer();
    voice.dispose();
    windowVisibleRef.current = false;
  }, [clearAvatarPressResetTimer, clearAvatarRightPressTimer, clearComposerTimers, clearDragEndTimer, clearMascotDwellTimer, voice]);

  // Theme, local avatar fallback & page visibility sync
  useEffect(() => {
    const visibility = () => setPageVisible(!document.hidden);
    const mql = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
    const syncTheme = () => {
      const stored = readLocal('desktop-theme') || readLocal('pibot.ui-theme.v1');
      const { theme, resolved } = resolvePetTheme(stored || null, Boolean(mql?.matches));
      document.documentElement.dataset.theme = theme;
      document.documentElement.style.colorScheme = resolved;
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === 'desktop-theme' || event.key === 'pibot.ui-theme.v1') {
        syncTheme();
      }
      if (event.key === null || event.key === AVATAR_CONFIG_STORE_KEY) {
        const current = snapshotRef.current;
        const hasCenterRevision = typeof current.avatarRevision === 'number' && current.avatarRevision > 0;
        if (current.avatarReady && !current.avatar && !hasCenterRevision) {
          const nextAvatarState = resolvePetAvatarState(current, avatarStateRef.current, PET_AVATAR_RESOLVER);
          if (nextAvatarState !== avatarStateRef.current) {
            avatarStateRef.current = nextAvatarState;
            setAvatarState(nextAvatarState);
          }
        }
      }
    };
    syncTheme();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('storage', onStorage);
    if (mql?.addEventListener) mql.addEventListener('change', syncTheme);
    else if (mql?.addListener) mql.addListener(syncTheme);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('storage', onStorage);
      if (mql?.removeEventListener) mql.removeEventListener('change', syncTheme);
      else if (mql?.removeListener) mql.removeListener(syncTheme);
    };
  }, []);

  // Esc dismisses active transient layer cleanly
  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (recordingRef.current || voiceStatus.phase === 'transcribing') cancelRecording();
      else if (voiceStatus.phase === 'speaking') stopReading();
      else if (ctxMenuOpen) closeContextMenu({ restoreComposerFocus: true });
      else if (settingsOpen) setSettingsOpen(false);
      else if (composerPhase === 'open' || composerPhase === 'opening') requestCloseComposer();
      else if (dropState && (dropState.phase === 'done' || dropState.phase === 'error')) setDropState(null);
      else if (revealedProactiveId) {
        const tuckedId = revealedProactiveId;
        setRevealedProactiveId(null);
        setTuckedProactiveIds((prev) => {
          if (prev.has(tuckedId)) return prev;
          const next = new Set(prev);
          next.add(tuckedId);
          return next;
        });
      }
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [cancelRecording, closeContextMenu, composerPhase, ctxMenuOpen, dropState, requestCloseComposer, revealedProactiveId, settingsOpen, stopReading, voiceStatus.phase]);

  // Auto-focus composer textarea without scrolling overflow-clipped containers
  useEffect(() => {
    if (!showComposer) return;
    focusComposerNoScroll();
    const raf = requestAnimationFrame(() => {
      if (composerStateRef.current.phase === 'open' && document.activeElement !== composerRef.current) {
        focusComposerNoScroll();
      }
    });
    const timer = setTimeout(() => {
      if (composerStateRef.current.phase === 'open' && document.activeElement !== composerRef.current) {
        focusComposerNoScroll();
      }
    }, 40);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [focusComposerNoScroll, showComposer]);

  // Dismiss quick composer automatically when the pet window genuinely loses OS focus
  useEffect(() => {
    const onWindowFocus = () => {
      if (isDraggingRef.current) {
        endPetDrag();
      }
      dispatchContextMenuFocusEvent({ kind: 'window-focus' });
      const result = evaluateComposerFocusEvent(composerStateRef.current, {
        kind: 'window-focus',
        now: Date.now(),
      });
      updateComposerState(result.state);
    };
    const onWindowPointerUp = () => {
      if (isDraggingRef.current) {
        endPetDrag();
      }
    };
    const onWindowBlur = () => {
      const docFocused = typeof document !== 'undefined' ? document.hasFocus() : false;
      dispatchContextMenuFocusEvent({
        kind: 'window-blur',
        documentHasFocus: docFocused,
      });
      const result = evaluateComposerFocusEvent(composerStateRef.current, {
        kind: 'window-blur',
        documentHasFocus: docFocused,
        now: Date.now(),
        isRecording: Boolean(recordingRef.current),
        isAvatarPressing: Boolean(avatarPressValidRef.current || pointerRef.current || avatarRightPressRef.current),
      });
      updateComposerState(result.state);
      if (result.shouldDismiss) {
        requestCloseComposer();
      }
    };
    window.addEventListener('focus', onWindowFocus);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('pointerup', onWindowPointerUp);
    return () => {
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('pointerup', onWindowPointerUp);
    };
  }, [dispatchContextMenuFocusEvent, endPetDrag, requestCloseComposer, updateComposerState]);

  // Auto-grow composer textarea (1–3 lines) before layout measurement
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, PET_LAYOUT_CONSTANTS.COMPOSER_TEXTAREA_MAX_HEIGHT) + 'px';
  }, [composerText, showComposer]);

  // Close context menu when clicking outside
  useEffect(() => {
    if (!ctxMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.button === 2 && target?.closest('.pet-avatar')) return;
      if (!target?.closest('.pet-ctx-menu')) {
        closeContextMenu({ restoreComposerFocus: true });
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [closeContextMenu, ctxMenuOpen]);

  // Apply vertical flip (`composerAbove` / collapsed `panelSide`) before native GTK/compositor resize
  // so upward-opening transitional frames keep the mascot anchored to the bottom of the growing surface.
  useEffect(() => {
    return onPetPrePlacement((placement) => {
      const phase = composerStateRef.current.phase;
      if (phase === 'opening') {
        const patch: Partial<PetOrientation> = {
          composerAbove: placement.composerAbove,
          ...(activeBubbleRef.current ? {} : { panelSide: placement.panelSide }),
        };
        flushSync(() => {
          setLayout((prev) => mergePetOrientation(prev, patch));
        });
        return;
      }
      if (phase === 'closed' && placement.dockSide === layoutRef.current.dockSide) {
        const viewport = readViewportSize();
        if (viewport.height <= PET_LAYOUT_CONSTANTS.COLLAPSED_H + PET_LAYOUT_CONSTANTS.VIEWPORT_SIZE_TOLERANCE) {
          flushSync(() => {
            setLayout((prev) => mergePetOrientation(prev, { panelSide: placement.panelSide }));
          });
        }
      }
    });
  }, [readViewportSize]);

  const sendText = useCallback(async (
    text: string,
    expectedKey = targetKey(snapshotRef.current),
    options: { fromComposer?: boolean; inputRevision?: number | null } = {},
  ) => {
    const state = snapshotRef.current;
    if (!text.trim() || sendFlightRef.current) return;
    if (expectedKey !== targetKey(state) || !state.deviceId || !state.botId || state.connection !== 'ready') {
      setNotice(t('连接状态已变化，消息未发送。', 'The connection changed. The message was not sent.'));
      return;
    }
    const fromComposer = options.fromComposer ?? true;
    const flight: SendFlight = {
      id: crypto.randomUUID(),
      key: expectedKey,
      text,
      source: fromComposer ? 'composer' : 'voice',
      inputRevision: fromComposer ? (options.inputRevision ?? composerInputRevisionRef.current) : null,
      assistantIds: new Set(state.messages.filter((item) => item.role === 'assistant').map((item) => item.id)),
    };
    sendFlightRef.current = flight;
    setSendFlight(flight);
    setNotice('');
    setForcedReplyId(null);
    clearDismissedStream();
    stopReading();
    triggerInteraction('activity');
    try {
      await postAction({
        id: flight.id,
        kind: 'send',
        text,
        deviceId: state.deviceId,
        botId: state.botId,
      });
    } catch (error) {
      if (sendFlightRef.current === flight) { sendFlightRef.current = null; setSendFlight(null); }
      report(error);
    }
  }, [clearDismissedStream, report, stopReading, t, triggerInteraction]);

  const submitQuestionnaire = useCallback(async (input: QuestionnaireSubmitPayload): Promise<unknown> => {
    const state = snapshotRef.current;
    const activeQ = state.questionnaire;
    if (!state.deviceId || !state.botId || !activeQ) {
      throw new Error(t('问卷已失效或主助手尚未连接。', 'Questionnaire is no longer active.'));
    }
    const result = await sendActionAwait({
      id: crypto.randomUUID(),
      kind: 'answer-questionnaire',
      deviceId: state.deviceId,
      botId: state.botId,
      installationId: activeQ.presentation.installationId,
      input,
    });
    triggerInteraction(input.cancelled ? 'activity' : 'questionnaire-submit');
    return result.data;
  }, [sendActionAwait, t, triggerInteraction]);

  const openFilesInMain = useCallback((fileId?: string) => {
    void postAction({
      id: crypto.randomUUID(),
      kind: 'open-files',
      ...(fileId ? { fileId } : {}),
    }).catch(report);
  }, [report]);

  const downloadFileViaMain = useCallback(async (fileId: string, name: string) => {
    try {
      const result = await sendActionAwait({
        id: crypto.randomUUID(),
        kind: 'download-file',
        fileId,
        name,
      });
      if (result.message) setNotice(result.message);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg) setNotice(msg);
    }
  }, [sendActionAwait]);

  const sendDroppedFiles = useCallback(async (files: CenterFileRecord[], batchId: string) => {
    const state = snapshotRef.current;
    if (files.length === 0) return;
    if (!state.deviceId || !state.botId || state.connection !== 'ready') {
      setDropState((prev) =>
        prev && (prev.phase === 'done' || prev.phase === 'error') && prev.batchId === batchId
          ? {
              ...prev,
              manualSending: false,
              feedback: {
                batchId,
                status: 'saved-not-sent',
                message: t(
                  '已入库，未发送（本机主助手尚未连接）。',
                  'Saved to Center Files, not sent (local main bot offline).',
                ),
              },
            }
          : prev,
      );
      return;
    }
    const bodyParts: BodyPart[] = [];
    files.forEach((file, idx) => {
      if (idx > 0) bodyParts.push({ type: 'text', text: ' ' });
      bodyParts.push(createCenterFileRefPart(file));
    });
    const text = flattenBodyParts(bodyParts);
    setDropState((prev) =>
      prev && (prev.phase === 'done' || prev.phase === 'error') && prev.batchId === batchId
        ? { ...prev, manualSending: true }
        : prev,
    );
    try {
      await sendActionAwait({
        id: crypto.randomUUID(),
        kind: 'send',
        text,
        bodyParts,
        source: 'file-drop',
        deviceId: state.deviceId,
        botId: state.botId,
      });
      setForcedReplyId(null);
      clearDismissedStream();
      triggerInteraction('drop-complete', { fileCount: files.length });
      setDropState((prev) =>
        prev && (prev.phase === 'done' || prev.phase === 'error') && prev.batchId === batchId
          ? {
              ...prev,
              manualSending: false,
              manualSent: true,
              feedback: {
                batchId,
                status: 'sent',
                message: t(`已发送给 ${state.botName}`, `Sent to ${state.botName}`),
                botName: state.botName,
              },
            }
          : prev,
      );
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      setDropState((prev) =>
        prev && (prev.phase === 'done' || prev.phase === 'error') && prev.batchId === batchId
          ? {
              ...prev,
              manualSending: false,
              feedback: {
                batchId,
                status: 'saved-not-sent',
                message: t(`已入库，未发送：${errMsg}`, `Saved, not sent: ${errMsg}`),
              },
            }
          : prev,
      );
    }
  }, [clearDismissedStream, sendActionAwait, t, triggerInteraction]);

  // Dismiss completed "sent" drop bubble automatically once the bot starts streaming or after a brief pause
  useEffect(() => {
    if (!dropState || dropState.phase !== 'done') return;
    const isSent = dropState.manualSent || dropState.feedback?.status === 'sent';
    if (!isSent) return;
    if (snapshot.streamingText) {
      setDropState(null);
      return;
    }
    if (hoveringBubble || bubbleFocused) return;
    const timer = setTimeout(() => setDropState(null), 4000);
    return () => clearTimeout(timer);
  }, [bubbleFocused, dropState, hoveringBubble, snapshot.streamingText]);

  // Auto-read TTS for completed replies initiated from pet
  useEffect(() => {
    if (!replyToRead) return;
    if (!autoRead || targetKey(snapshot) !== replyToRead.key) { setReplyToRead(null); return; }
    if (snapshot.connection !== 'ready' || isBotActivityBusy(snapshot.activity) || snapshot.streamingText ||
        voiceStatus.phase === 'recording' || voiceStatus.phase === 'transcribing') return;
    const reply = [...snapshot.messages].reverse().find((item) =>
      item.role === 'assistant' && item.text.trim() && !replyToRead.assistantIds.has(item.id),
    );
    if (reply) {
      setReplyToRead(null);
      speakMessage(reply.id, reply.text);
    }
  }, [autoRead, replyToRead, snapshot, speakMessage, voiceStatus.phase]);

  const beginRecording = (fromComposer: boolean) => {
    if (recordingRef.current || sendFlightRef.current || snapshotRef.current.connection !== 'ready') return;
    if (fromComposer && composerStateRef.current.phase !== 'open') return;
    setNotice('');
    setReplyToRead(null);
    stopReading();
    triggerInteraction('activity');
    const recording: Recording = {
      key: targetKey(snapshotRef.current),
      fromComposer,
      inputRevision: composerInputRevisionRef.current,
      start: voice.startRecording(),
      released: false,
    };
    recordingRef.current = recording;
    void recording.start.catch((error: unknown) => {
      if (recordingRef.current === recording) { recordingRef.current = null; report(error); }
    });
  };

  const finishRecording = async () => {
    const recording = recordingRef.current;
    if (!recording || recording.released) return;
    recording.released = true;
    try {
      await recording.start;
      if (recordingRef.current !== recording) return;
      const text = (await voice.finishRecording()).trim();
      const stillActive = recordingRef.current === recording;
      if (stillActive) recordingRef.current = null;
      const decision = resolvePetVoiceTranscript(recording, text, {
        key: targetKey(snapshotRef.current),
        windowVisible: windowVisibleRef.current,
        open: composerStateRef.current.phase === 'open',
        text: composerTextRef.current,
        revision: composerInputRevisionRef.current,
        composing: composingRef.current,
        stillActive,
      });
      if (decision.kind === 'drop') return;
      if (decision.updateComposer) {
        changeComposerText(decision.text);
        await sendText(decision.text, recording.key, {
          fromComposer: true,
          inputRevision: composerInputRevisionRef.current,
        });
      } else {
        await sendText(decision.text, recording.key, { fromComposer: false });
      }
    } catch (error) {
      if (recordingRef.current === recording) { recordingRef.current = null; report(error); }
    }
  };

  const busy = isBotActivityBusy(snapshot.activity);
  const recording = voiceStatus.phase === 'recording';
  const transcribing = voiceStatus.phase === 'transcribing';
  const speaking = voiceStatus.phase === 'speaking';
  const canSend = snapshot.connection === 'ready' && !sendFlight && !snapshot.sending && !recording && !transcribing;

  const latestReply = useMemo(() => {
    for (let i = snapshot.messages.length - 1; i >= 0; i -= 1) {
      const item = snapshot.messages[i];
      if (
        item.role === 'assistant' &&
        (item.text.trim() || (item.publishedFiles && item.publishedFiles.length > 0))
      ) {
        const prevMsg = i > 0 && snapshot.messages[i - 1]?.role === 'user' ? snapshot.messages[i - 1] : undefined;
        return {
          message: item,
          promptQuote: prevMsg?.text,
          promptBodyParts: prevMsg?.bodyParts,
        };
      }
    }
    return null;
  }, [snapshot.messages]);

  const latestUserMessage = useMemo(() => {
    for (let i = snapshot.messages.length - 1; i >= 0; i -= 1) {
      const item = snapshot.messages[i];
      if (item.role === 'user' && (item.text.trim() || hasCenterFileRefs(item.bodyParts))) {
        return item;
      }
    }
    return undefined;
  }, [snapshot.messages]);

  // Clear temporary settled questionnaire receipt automatically once Bot moves on or after 2.6s
  const matchingSettledQuestion = useMemo(() => {
    if (!recentQuestionId || snapshot.questionnaire) return null;
    if (snapshot.settledQuestionnaire?.requestId === recentQuestionId) {
      return snapshot.settledQuestionnaire;
    }
    return null;
  }, [recentQuestionId, snapshot.questionnaire, snapshot.settledQuestionnaire]);

  useEffect(() => {
    if (!matchingSettledQuestion) return;
    if (snapshot.streamingText) {
      setRecentQuestionId(null);
      return;
    }
    const timer = setTimeout(() => setRecentQuestionId(null), 2600);
    return () => clearTimeout(timer);
  }, [matchingSettledQuestion, snapshot.streamingText]);

  // Polymorphic bubble priority arbitration (single clean bubble at a time)
  const activeBubble = useMemo<BubbleDescriptor | null>(() => {
    if (!hasResolvedAvatar) {
      return null;
    }
    if (ctxMenuOpen) {
      return { kind: 'menu', id: 'menu' };
    }
    if (settingsOpen) {
      return { kind: 'settings', id: 'settings' };
    }
    if (recording) {
      return { kind: 'voice', id: 'voice:rec', text: t('正在听你说话…松开发送', 'Listening… release to send') };
    }
    if (transcribing) {
      return { kind: 'voice', id: 'voice:stt', text: t('正在转写语音…', 'Transcribing…') };
    }
    if (dropState) {
      const dropKey =
        dropState.phase === 'enter'
          ? 'drop:enter'
          : `drop:${dropState.phase}:${dropState.batchId}`;
      return { kind: 'file-drop', id: dropKey, drop: dropState };
    }

    // Priority 1: Active pending questionnaire (always pops up, even in DND)
    if (snapshot.questionnaire) {
      const qId = `q:${snapshot.questionnaire.presentation.requestId}`;
      if (!dismissedIds.has(qId)) {
        return {
          kind: 'question',
          id: qId,
          presentation: snapshot.questionnaire.presentation,
          interactive: snapshot.questionnaire.interactive,
          interrupted: snapshot.questionnaire.interrupted,
        };
      }
    }

    // Priority 1b: Brief settled receipt right after answering (in pet or main window)
    if (matchingSettledQuestion) {
      const qId = `q-done:${matchingSettledQuestion.requestId}`;
      if (!dismissedIds.has(qId)) {
        return {
          kind: 'question',
          id: qId,
          presentation: matchingSettledQuestion,
          interactive: false,
          settledReceipt: true,
        };
      }
    }

    // Priority 2: Security / browser / account handoff card (always pops up)
    if (snapshot.handoff && !dismissedIds.has(`handoff:${snapshot.handoff.id}`)) {
      const h = snapshot.handoff;
      return {
        kind: 'handoff',
        id: `handoff:${h.id}`,
        title: h.title,
        detail: h.detail,
        tone: h.tone,
        badge: h.kind === 'vault-unlock' ? t('安全接力', 'Security') : t('主窗口接力', 'Handoff'),
        actionLabel: h.actionLabel,
      };
    }

    // Priority 2b: Local error notice, or offline/unconfigured state after user clicks mascot
    const connError = snapshot.connection === 'ready' || showComposer ? snapshot.error : null;
    const errText = notice || voiceStatus.error || connError;
    if (errText && !dismissedIds.has(`err:${errText}`)) {
      return {
        kind: 'handoff',
        id: `err:${errText}`,
        title: snapshot.connection === 'offline'
          ? t('本机主助手离线', 'Local main bot offline')
          : snapshot.connection === 'unconfigured'
            ? t('请先连接本机主助手', 'Connect local main bot')
            : t('提示', 'Notice'),
        detail: errText,
        tone: snapshot.connection === 'ready' ? 'attention' : 'danger',
        badge: snapshot.connection === 'ready' ? t('提示', 'Notice') : t('连接状态', 'Connection'),
        actionLabel: t('打开主窗口', 'Open main window'),
        showRefresh: snapshot.connection !== 'ready',
      };
    }

    const suppressingCurrentStream = Boolean(
      dismissedStream && snapshot.streamingText && snapshot.generationId === dismissedStream.generationId,
    );

    // Priority 3: Live streaming reply
    if (snapshot.streamingText && !dndMode && !suppressingCurrentStream) {
      return {
        kind: 'speech',
        id: `stream:${snapshot.generationId ?? 'live'}`,
        text: snapshot.streamingText,
        streaming: true,
        promptQuote: latestUserMessage?.text,
        promptBodyParts: latestUserMessage?.bodyParts,
      };
    }

    // Priority 4: Latest assistant reply (only for newly arrived replies or user-recalled reply)
    if (latestReply) {
      const rid = `speech:${latestReply.message.id}`;
      if (
        canAutoShowLatestReply({
          replyId: rid,
          initialReplyId: initialReplyCapturedRef.current,
          hasPendingUserTurn: snapshot.hasPendingUserTurn,
          forcedReplyId,
          dndMode,
          dismissedIds,
          suppressingStream: suppressingCurrentStream,
        })
      ) {
        return {
          kind: 'speech',
          id: rid,
          text: latestReply.message.text,
          streaming: false,
          promptQuote: latestReply.promptQuote,
          promptBodyParts: latestReply.promptBodyParts,
          publishedFiles: latestReply.message.publishedFiles,
          messageId: latestReply.message.id,
        };
      }
    }

    // Priority 5: Proactive Google assistant Board alert (below all active chat/handoff/speech bubbles)
    if (snapshot.proactiveAlert) {
      const alert = snapshot.proactiveAlert;
      const isRevealed = revealedProactiveId === alert.resultId;
      const isTucked = tuckedProactiveIds.has(alert.resultId);
      if (isRevealed || (!dndMode && !isTucked)) {
        return {
          kind: 'proactive-alert',
          id: `proactive:${alert.resultId}`,
          alert,
        };
      }
    }

    return null;
  }, [
    ctxMenuOpen,
    dismissedIds,
    dismissedStream,
    dndMode,
    dropState,
    forcedReplyId,
    hasResolvedAvatar,
    latestReply,
    latestUserMessage,
    matchingSettledQuestion,
    notice,
    recording,
    revealedProactiveId,
    settingsOpen,
    showComposer,
    snapshot,
    t,
    transcribing,
    tuckedProactiveIds,
    voiceStatus.error,
  ]);
  activeBubbleRef.current = activeBubble;

  // Clear revealed proactive alert state when alert clears or rotates to a newer resultId
  useEffect(() => {
    if (revealedProactiveId && snapshot.proactiveAlert?.resultId !== revealedProactiveId) {
      setRevealedProactiveId(null);
    }
  }, [revealedProactiveId, snapshot.proactiveAlert]);

  useEffect(() => {
    if (!activeBubble) setBubbleFocused(false);
  }, [activeBubble]);

  // Auto-fade completed speech bubbles when user enabled auto-fade
  const autoFadeSpeechId =
    activeBubble?.kind === 'speech' && !activeBubble.streaming ? activeBubble.id : null;
  useEffect(() => {
    if (!autoFade || !autoFadeSpeechId || busy || hoveringBubble || speaking) return;
    const timer = setTimeout(() => dismissBubble(autoFadeSpeechId), AUTO_FADE_MS);
    return () => clearTimeout(timer);
  }, [autoFade, autoFadeSpeechId, busy, dismissBubble, hoveringBubble, speaking]);

  // Auto-tuck auto-opened proactive alert back into the mascot badge after 15s without hover/focus.
  // Auto-tuck is NOT dismissal: never dispatch dismiss-proactive-alert here.
  const activeProactiveAlertId =
    activeBubble?.kind === 'proactive-alert' ? activeBubble.alert.resultId : null;
  useEffect(() => {
    if (!activeProactiveAlertId) return;
    if (revealedProactiveId === activeProactiveAlertId || hoveringBubble || bubbleFocused) return;
    const timer = setTimeout(() => {
      setTuckedProactiveIds((prev) => {
        if (prev.has(activeProactiveAlertId)) return prev;
        const next = new Set(prev);
        next.add(activeProactiveAlertId);
        return next;
      });
    }, PROACTIVE_AUTO_TUCK_MS);
    return () => clearTimeout(timer);
  }, [activeProactiveAlertId, bubbleFocused, hoveringBubble, revealedProactiveId]);

  // Measure visible stage envelope & hit-test rectangles and sync to Rust native window.
  const syncNativeLayoutRef = useRef<() => void>(() => {});
  const syncNativeLayout = useCallback(() => {
    if (!avatarStateRef.current.avatar || !windowStatusReady) return;
    if (!shouldSyncNormalNativeLayout(composerStateRef.current.phase)) return;
    const env = envelopeRef.current;
    const stage = stageRef.current;
    if (!env || !stage) return;
    resetStageScroll();

    // Use unscaled offset dimensions (immune to CSS transform animations and LTR left-overflow).
    let contentW = env.offsetWidth;
    const contentH = env.offsetHeight;
    for (let i = 0; i < env.children.length; i += 1) {
      const child = env.children[i] as HTMLElement;
      if (child.offsetWidth > contentW) contentW = child.offsetWidth;
    }

    const envW = Math.ceil(contentW + PET_LAYOUT_CONSTANTS.STAGE_PAD * 2);
    const envH = Math.ceil(contentH + PET_LAYOUT_CONSTANTS.STAGE_PAD * 2);
    const hasOverlay = Boolean(activeBubble || showComposer || ctxMenuOpen);
    const width = hasOverlay
      ? Math.min(PET_LAYOUT_CONSTANTS.MAX_STAGE_W, Math.max(PET_LAYOUT_CONSTANTS.COLLAPSED_W, envW))
      : PET_LAYOUT_CONSTANTS.COLLAPSED_W;
    const height = hasOverlay
      ? Math.min(PET_LAYOUT_CONSTANTS.MAX_STAGE_H, Math.max(PET_LAYOUT_CONSTANTS.COLLAPSED_H, envH))
      : PET_LAYOUT_CONSTANTS.COLLAPSED_H;
    const composerEl = composerAreaRef.current;
    const composerHeight = showComposer && composerEl
      ? Math.ceil(composerEl.offsetHeight + PET_LAYOUT_CONSTANTS.COMPOSER_GAP)
      : 0;

    // Only include hit-rects once the viewport has caught up to the target size,
    // preventing stale clipped regions while the window is still growing.
    const surfaceWidth = petSurfaceWidth(width);
    const capped = nativeAppliedSizeRef.current;
    const expectedWidth = capped && capped.requestedW === surfaceWidth
      ? Math.min(surfaceWidth, capped.appliedW)
      : surfaceWidth;
    const expectedHeight = capped && capped.requestedH === height
      ? Math.min(height, capped.appliedH)
      : height;
    const sizeMatches = doesViewportMatchLayout(
      { width: stage.clientWidth, height: stage.clientHeight },
      { width: expectedWidth, height: expectedHeight },
    );

    const hitRects: PetWindowHitRect[] = [];
    if (sizeMatches) {
      const nodes = stage.querySelectorAll<HTMLElement>('[data-pet-hit="true"]');
      nodes.forEach((node) => {
        const r = layoutRectRelativeTo(node, stage);
        if (r.width <= 1 || r.height <= 1) return;
        const pad = Number(node.dataset.petHitPad ?? '6');
        const radius = Number(node.dataset.petHitRadius ?? '16');
        const x = Math.max(0, Math.floor(r.left - pad));
        const y = Math.max(0, Math.floor(r.top - pad));
        const right = Math.min(stage.clientWidth, Math.ceil(r.left + r.width + pad));
        const bottom = Math.min(stage.clientHeight, Math.ceil(r.top + r.height + pad));
        if (right > x && bottom > y) {
          hitRects.push({ x, y, width: right - x, height: bottom - y, radius });
        }
      });
    }

    const shouldFocus = focusPendingRef.current;
    focusPendingRef.current = false;

    const key = JSON.stringify([
      width,
      height,
      composerHeight,
      shouldFocus,
      hitRects.map((r) => [r.x, r.y, r.width, r.height]),
    ]);
    if (key === lastLayoutKeyRef.current) return;
    lastLayoutKeyRef.current = key;

    void petWindow('set-layout', undefined, { width, height, composerHeight, focus: shouldFocus, hitRects })
      .then((nextState) => {
        if (typeof nextState.width === 'number' && typeof nextState.height === 'number') {
          nativeAppliedSizeRef.current = {
            requestedW: surfaceWidth,
            requestedH: height,
            appliedW: nextState.width,
            appliedH: nextState.height,
          };
        }
        applyWindowState(nextState);
        if (!sizeMatches && shouldSyncNormalNativeLayout(composerStateRef.current.phase)) {
          requestAnimationFrame(() => syncNativeLayoutRef.current());
        }
      })
      .catch(() => { /* Window may be closing */ });
  }, [activeBubble, applyWindowState, ctxMenuOpen, resetStageScroll, showComposer, windowStatusReady]);

  syncNativeLayoutRef.current = syncNativeLayout;

  useLayoutEffect(() => {
    if (!hasResolvedAvatar) return;
    if (!shouldSyncNormalNativeLayout(composerStateRef.current.phase)) return;
    syncNativeLayout();
  }, [syncNativeLayout, hasResolvedAvatar, hoveringDock, activeBubble, dropState, composerPhase, ctxMenuOpen, settingsOpen, composerText, layout.dockSide, layout.panelSide, layout.composerAbove]);

  // Keep the native pet window hidden until the real avatar has been resolved
  // and mounted into the DOM (child GrokBotAnimatedMark useEffect runs first).
  useEffect(() => {
    if (!hasResolvedAvatar || !windowStatusReady || windowRevealedRef.current) return;
    let cancelled = false;
    void petWindow('reveal')
      .then((nextState) => {
        if (cancelled) return;
        windowRevealedRef.current = true;
        windowVisibleRef.current = nextState.visible;
        applyWindowState(nextState);
        setPageVisible(!document.hidden);
        triggerInteraction('reveal');
        lastLayoutKeyRef.current = '';
        syncNativeLayoutRef.current();
      })
      .catch(() => { /* Window may be closing */ });
    return () => {
      cancelled = true;
    };
  }, [applyWindowState, hasResolvedAvatar, triggerInteraction, windowStatusReady]);

  useEffect(() => {
    const env = envelopeRef.current;
    const stage = stageRef.current;
    if (!env || typeof ResizeObserver !== 'function') return;
    let raf = 0;
    const handleViewportOrContentChange = () => {
      if (composerStateRef.current.phase === 'opening') {
        tryCommitComposerOpen(false);
        return;
      }
      if (!shouldSyncNormalNativeLayout(composerStateRef.current.phase)) return;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => syncNativeLayoutRef.current());
    };
    const observer = new ResizeObserver(handleViewportOrContentChange);
    observer.observe(env);
    if (stage) observer.observe(stage);
    window.addEventListener('resize', handleViewportOrContentChange);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      window.removeEventListener('resize', handleViewportOrContentChange);
    };
  }, [tryCommitComposerOpen]);

  const currentTargetKey = targetKey(snapshot);
  const hasCustomMouth = normalizeMouthStyle(resolvedAvatar?.mouthStyle) !== 'none';
  const isDropUploading = dropState?.phase === 'uploading';
  const awaitingSecurityApproval = Boolean(snapshot.awaitingSecurityApproval || snapshot.handoff);
  const securityAlertKey = snapshot.handoff?.id ?? (snapshot.awaitingSecurityApproval ? 'security' : '');
  const awaitingQuestionnaire = Boolean(snapshot.questionnaire?.interactive);
  const isStreamingReply = Boolean(snapshot.streamingText);
  const learningActive = Boolean(snapshot.connection === 'ready' && !busy && snapshot.learning?.active);
  const isPhaseLed =
    busy &&
    (isBotPreLlmPhase(snapshot.activity.phase) ||
      snapshot.activity.phase === 'queued' ||
      snapshot.activity.phase === 'preparing' ||
      snapshot.activity.phase === 'compacting' ||
      snapshot.activity.phase === 'interrupting' ||
      snapshot.activity.phase === 'stopping');

  // Security handoff/approval: 2.5s alerting ('bang') burst then calm vigilant 'suspicious'.
  useEffect(() => {
    if (!securityAlertKey || snapshot.connection !== 'ready' || reducedMotion) {
      setSecurityAlertPulse(false);
      return undefined;
    }
    setSecurityAlertPulse(true);
    const timer = window.setTimeout(() => setSecurityAlertPulse(false), 2500);
    return () => window.clearTimeout(timer);
  }, [reducedMotion, securityAlertKey, snapshot.connection]);

  // Brief failure expression when a turn newly settles into 'failed' (so idle life stays interactive afterward).
  useEffect(() => {
    if (failureTargetKeyRef.current !== currentTargetKey) {
      failureTargetKeyRef.current = currentTargetKey;
      lastActivityPhaseRef.current = snapshot.activity.phase;
      setFreshFailureActive(false);
      return undefined;
    }
    const prevPhase = lastActivityPhaseRef.current;
    lastActivityPhaseRef.current = snapshot.activity.phase;
    if (snapshot.connection !== 'ready') {
      setFreshFailureActive(false);
      return undefined;
    }
    if (snapshot.activity.phase === 'failed' && prevPhase !== 'failed') {
      setFreshFailureActive(true);
      const timer = window.setTimeout(() => setFreshFailureActive(false), 3500);
      return () => window.clearTimeout(timer);
    }
    if (snapshot.activity.phase !== 'failed') {
      setFreshFailureActive(false);
    }
    return undefined;
  }, [currentTargetKey, snapshot.activity.phase, snapshot.connection]);

  // New proactive board alert triggers a 2.2s 'notifying' burst (unless DND suppresses popups).
  useEffect(() => {
    const resultId = snapshot.proactiveAlert?.resultId ?? null;
    if (!resultId) return;
    if (seenProactiveAlertIdRef.current === resultId) return;
    seenProactiveAlertIdRef.current = resultId;
    if (!dndMode) {
      triggerInteraction('proactive-alert');
    }
  }, [dndMode, snapshot.proactiveAlert?.resultId, triggerInteraction]);

  // Track busy -> idle successful turn settlement for 'finished' vs 'excited' burst.
  useEffect(() => {
    const parsedStartedAt = parseBotActivityStartedAt(snapshot.activity);
    if (busyTargetKeyRef.current !== currentTargetKey) {
      busyTargetKeyRef.current = currentTargetKey;
      wasBusyRef.current = busy;
      busyStartedAtRef.current = busy ? (parsedStartedAt ?? Date.now()) : null;
      busyPeakToolCountRef.current = busy ? snapshot.toolCount : 0;
      return;
    }
    if (busy) {
      if (!wasBusyRef.current) {
        busyStartedAtRef.current = parsedStartedAt ?? Date.now();
        busyPeakToolCountRef.current = snapshot.toolCount;
      } else {
        busyPeakToolCountRef.current = Math.max(busyPeakToolCountRef.current, snapshot.toolCount);
        if (busyStartedAtRef.current === null && parsedStartedAt !== null) {
          busyStartedAtRef.current = parsedStartedAt;
        }
      }
      wasBusyRef.current = true;
      return;
    }
    if (wasBusyRef.current) {
      wasBusyRef.current = false;
      if (
        snapshot.connection === 'ready' &&
        snapshot.activity.phase !== 'failed' &&
        snapshot.activity.phase !== 'stopped'
      ) {
        const elapsedMs = busyStartedAtRef.current !== null
          ? Math.max(0, Date.now() - busyStartedAtRef.current)
          : 0;
        const peakToolCount = Math.max(busyPeakToolCountRef.current, snapshot.toolCount);
        triggerInteraction('reply-finished', { elapsedMs, toolCount: peakToolCount });
      }
      busyStartedAtRef.current = null;
      busyPeakToolCountRef.current = 0;
    }
  }, [busy, currentTargetKey, snapshot.activity, snapshot.connection, snapshot.toolCount, triggerInteraction]);

  // Silent self-learning reflection: alternate 'curious' / 'reading' every 4.5s unless writing.
  useEffect(() => {
    if (!learningActive || snapshot.learning?.phase === 'writing' || !pageVisible || reducedMotion) {
      setReflectionReadingPhase(false);
      return undefined;
    }
    const timer = window.setInterval(() => {
      setReflectionReadingPhase((prev) => !prev);
    }, 4500);
    return () => window.clearInterval(timer);
  }, [learningActive, pageVisible, reducedMotion, snapshot.learning?.phase]);

  // Fresh meaningful self-learning outcome triggers 'celebrate' (new/updated skill) or 'proud'.
  useEffect(() => {
    const outcome = snapshot.learning?.lastOutcome ?? null;
    if (!outcome) return;
    if (seenLearningOutcomeSeqRef.current === outcome.seq) return;
    seenLearningOutcomeSeqRef.current = outcome.seq;
    if (busy || snapshot.connection !== 'ready') return;
    const hasMeaningfulSave =
      outcome.status === 'completed' &&
      ((outcome.updatedSkills?.length ?? 0) > 0 ||
        (outcome.archivedSkills?.length ?? 0) > 0 ||
        outcome.memoryUpdated === true);
    if (!hasMeaningfulSave) return;
    const finishedMs = Date.parse(outcome.finishedAt);
    const isFresh = Number.isFinite(finishedMs) ? Date.now() - finishedMs <= 12_000 : true;
    if (!isFresh) return;
    triggerInteraction('learning-saved', { hasNewSkill: (outcome.updatedSkills?.length ?? 0) > 0 });
  }, [busy, snapshot.connection, snapshot.learning?.lastOutcome, triggerInteraction]);

  // Long reasoning pause (busy, no streaming, no active tool) alternates 'working' / 'thinking' ('dots') every 4.2s.
  useEffect(() => {
    if (
      !busy ||
      isStreamingReply ||
      Boolean(snapshot.activeToolName) ||
      isPhaseLed ||
      !pageVisible ||
      reducedMotion
    ) {
      setPulseThinkingMorph(false);
      return undefined;
    }
    const timer = window.setInterval(() => {
      setPulseThinkingMorph((prev) => !prev);
    }, 4200);
    return () => window.clearInterval(timer);
  }, [busy, isPhaseLed, isStreamingReply, pageVisible, reducedMotion, snapshot.activeToolName]);

  const isPetAmbientIdle =
    !busy &&
    !isStreamingReply &&
    !recording &&
    !transcribing &&
    !speaking &&
    !isDropUploading &&
    !awaitingSecurityApproval &&
    !awaitingQuestionnaire &&
    !learningActive &&
    !freshFailureActive &&
    !showComposer &&
    !ctxMenuOpen &&
    !settingsOpen;
  isPetAmbientIdleRef.current = isPetAmbientIdle;

  // Single lightweight 1s ambient lifecycle tick while visible and motion is allowed.
  useEffect(() => {
    if (!pageVisible || reducedMotion) {
      if (reducedMotion) {
        stepAmbientNow();
      }
      return undefined;
    }
    stepAmbientNow();
    const timer = window.setInterval(() => {
      stepAmbientNow();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [pageVisible, reducedMotion, stepAmbientNow]);

  useEffect(() => {
    stepAmbientNow();
  }, [dndMode, isPetAmbientIdle, stepAmbientNow]);

  const localMascotOverride: GrokMascotState | null = isDropUploading
    ? 'uploading'
    : recording
      ? 'listening'
      : transcribing
        ? 'thinking'
        : speaking
          ? (hasCustomMouth ? 'streaming' : 'dictating')
          : !reducedMotion && (ambientState.state === 'dragging' || ambientState.state === 'scared')
            ? ambientState.state
            : null;

  const activeAmbientBurst = ambientState.burst?.state ?? null;
  const transientBurstEvent: MascotTransientEvent | null =
    !reducedMotion && activeAmbientBurst && activeAmbientBurst !== 'proud'
      ? activeAmbientBurst
      : null;

  const unifiedMascotState: GrokMascotState = resolveUnifiedMascotState({
    isStopping: snapshot.connection === 'ready' && snapshot.activity.phase === 'stopping',
    activityPhase: snapshot.connection === 'ready' ? snapshot.activity.phase : 'idle',
    awaitingSecurityApproval: snapshot.connection === 'ready' && awaitingSecurityApproval,
    alertPulseActive: securityAlertPulse,
    isUploading: isDropUploading,
    isTranscribing: transcribing,
    isVoiceListening: recording,
    isSpeakingTts: speaking,
    hasCustomMouth,
    awaitingResponse: snapshot.connection === 'ready' && awaitingQuestionnaire,
    isStreaming: snapshot.connection === 'ready' && isStreamingReply,
    isBusy: snapshot.connection === 'ready' && busy,
    isPreLlmWaiting: snapshot.connection === 'ready' && busy && isBotPreLlmPhase(snapshot.activity.phase),
    activeToolName: snapshot.connection === 'ready' ? snapshot.activeToolName : null,
    pulseThinkingMorph,
    transientEvent: transientBurstEvent,
    settlementOutcome: freshFailureActive ? 'failed' : null,
    learningActive,
    learningPhase: snapshot.learning?.phase ?? null,
    learningMode: snapshot.learning?.mode ?? null,
    reflectionReadingPhase,
    ambientState: reducedMotion ? 'idle' : ambientState.state,
  });

  const rawMascotState: GrokMascotState =
    snapshot.connection === 'ready' && (snapshot.activity.phase === 'stopping' || awaitingSecurityApproval)
      ? unifiedMascotState
      : (localMascotOverride ?? unifiedMascotState);
  const hasLocalMascotOverride = localMascotOverride !== null;

  useEffect(() => {
    if (mascotTargetKeyRef.current !== currentTargetKey) {
      mascotTargetKeyRef.current = currentTargetKey;
      clearMascotDwellTimer();
      if (displayedMascotStateRef.current !== rawMascotState) {
        displayedMascotStateRef.current = rawMascotState;
        setDisplayedMascotState(rawMascotState);
      }
      return;
    }

    const plan = planMascotTransition({
      displayed: displayedMascotStateRef.current,
      target: rawMascotState,
      hasLocalOverride: hasLocalMascotOverride,
    });

    if (plan.kind === 'noop') {
      clearMascotDwellTimer();
      return;
    }

    if (plan.kind === 'immediate') {
      clearMascotDwellTimer();
      displayedMascotStateRef.current = plan.state;
      setDisplayedMascotState(plan.state);
      return;
    }

    pendingMascotDwellStateRef.current = plan.state;
    if (mascotDwellTimerRef.current === null) {
      mascotDwellTimerRef.current = setTimeout(() => {
        mascotDwellTimerRef.current = null;
        const committed = pendingMascotDwellStateRef.current ?? plan.state;
        pendingMascotDwellStateRef.current = null;
        displayedMascotStateRef.current = committed;
        setDisplayedMascotState(committed);
      }, plan.delayMs);
    }
  }, [clearMascotDwellTimer, currentTargetKey, hasLocalMascotOverride, rawMascotState]);
  const showDotBadge =
    hasResolvedAvatar && (
      snapshot.connection !== 'ready' ||
      recording ||
      Boolean(snapshot.questionnaire?.interactive) ||
      Boolean(snapshot.handoff) ||
      Boolean(snapshot.proactiveAlert)
    );
  const dotTone = recording || snapshot.connection === 'offline'
    ? 'danger'
    : snapshot.questionnaire?.interactive
      ? 'primary'
      : 'attention';

  const petMaxFrameRate = resolvePetMaxFrameRate({
    mascotState: displayedMascotState,
    busy,
    recording,
    transcribing,
    speaking,
  });
  const isPetTalking = displayedMascotState === 'streaming' || (speaking && hasCustomMouth);
  const canRecallReply = Boolean(latestReply && (!activeBubble || activeBubble.kind !== 'speech'));
  canRecallReplyRef.current = canRecallReply;
  const dropActive = dropState?.phase === 'enter' || dropState?.phase === 'uploading';

  return (
    <main
      ref={stageRef}
      className="pet-stage"
      data-avatar-ready={hasResolvedAvatar ? 'true' : 'false'}
      data-dock-side={layout.dockSide}
      data-panel-side={layout.panelSide}
      data-composer-above={layout.composerAbove ? 'true' : 'false'}
      data-composer-open={showComposer ? 'true' : 'false'}
      data-composer-phase={composerPhase}
      data-composited={layout.composited ? 'true' : 'false'}
      data-drop-active={dropActive ? 'true' : 'false'}
      aria-label={t('PiBot 桌宠', 'PiBot desktop pet')}
    >
      <div className="pet-envelope" ref={envelopeRef}>
        {/* 1. POLYMORPHIC BUBBLE SLOT */}
        {activeBubble ? (
          <div
            className="pet-bubble-wrap"
            onPointerEnter={() => setHoveringBubble(true)}
            onPointerLeave={() => setHoveringBubble(false)}
            onFocus={() => setBubbleFocused(true)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setBubbleFocused(false);
              }
            }}
          >
            <section
              className="pet-bubble"
              data-variant={activeBubble.kind}
              data-tone={activeBubble.kind === 'handoff' ? activeBubble.tone : undefined}
              data-pet-hit="true"
              data-pet-hit-pad={activeBubble.kind === 'voice' ? '18' : '14'}
              data-pet-hit-radius={activeBubble.kind === 'voice' ? '24' : '18'}
              aria-label={t('桌宠气泡', 'Pet bubble')}
            >
              {activeBubble.kind === 'menu' ? (
                <div
                  ref={ctxMenuRef}
                  className="pet-ctx-menu"
                  role="menu"
                  onMouseDown={(event) => {
                    // Keep DOM focus in the composer textarea when clicking menu items
                    // so toggling options never wipes an in-progress draft or double-toggles.
                    event.preventDefault();
                  }}
                >
                  {snapshot.canStop ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="pet-ctx-item is-danger"
                      onClick={() => {
                        closeContextMenu({ restoreComposerFocus: true });
                        stopBotTask();
                      }}
                    >
                      <span>{t('停止当前任务', 'Stop current task')}</span>
                      <Square size={10} fill="currentColor" aria-hidden="true" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    className="pet-ctx-item"
                    onClick={() => {
                      const shouldClosePrompt =
                        composerRequested ||
                        composerStateRef.current.phase === 'open' ||
                        composerStateRef.current.phase === 'opening';
                      closeContextMenu();
                      triggerInteraction('open-composer');
                      if (shouldClosePrompt) {
                        requestCloseComposer();
                      } else {
                        setSettingsOpen(false);
                        requestOpenComposer({ ignoreCurrentBubble: true });
                      }
                    }}
                  >
                    <span>{composerRequested ? t('收起输入条', 'Close prompt') : t('唤出输入条', 'Quick prompt')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="pet-ctx-item"
                    onClick={() => {
                      closeContextMenu({ restoreComposerFocus: true });
                      triggerInteraction('poke');
                    }}
                  >
                    <span>{t('逗一逗', 'Play with pet')}</span>
                    <Sparkles size={12} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="pet-ctx-item"
                    onClick={() => {
                      closeContextMenu();
                      void petWindow('show-main').catch(report);
                    }}
                  >
                    <span>{t('打开主窗口', 'Open main window')}</span>
                    <ExternalLink size={12} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="pet-ctx-item"
                    onClick={() => {
                      closeContextMenu();
                      openFilesInMain();
                    }}
                  >
                    <span>{t('打开中心文件库', 'Open Center Files')}</span>
                    <FolderOpen size={12} aria-hidden="true" />
                  </button>
                  <div className="pet-ctx-sep" />
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={autoRead}
                    className="pet-ctx-item"
                    onClick={() => {
                      const next = !autoRead;
                      setAutoRead(next);
                      writeLocal(AUTO_READ_KEY, String(next));
                      if (!next) stopReading();
                      closeContextMenu({ restoreComposerFocus: true });
                    }}
                  >
                    <span>{t('自动朗读回复', 'Auto-read replies')}</span>
                    <span className="pet-ctx-val">{autoRead ? t('开', 'On') : t('关', 'Off')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={autoFade}
                    className="pet-ctx-item"
                    onClick={() => {
                      const next = !autoFade;
                      setAutoFade(next);
                      writeLocal(AUTO_FADE_KEY, String(next));
                      closeContextMenu({ restoreComposerFocus: true });
                    }}
                  >
                    <span>{t('回复 10 秒自动淡出', 'Auto-fade replies (10s)')}</span>
                    <span className="pet-ctx-val">{autoFade ? t('开', 'On') : t('关', 'Off')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={dndMode}
                    className="pet-ctx-item"
                    onClick={() => {
                      const next = !dndMode;
                      setDndMode(next);
                      writeLocal(DND_KEY, String(next));
                      triggerInteraction('activity');
                      closeContextMenu({ restoreComposerFocus: true });
                    }}
                  >
                    <span>{t('勿扰（暂停主动冒泡）', 'Quiet mode')}</span>
                    <span className="pet-ctx-val">{dndMode ? t('开', 'On') : t('关', 'Off')}</span>
                  </button>
                  <div className="pet-ctx-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="pet-ctx-item"
                    onClick={() => {
                      closeContextMenu();
                      cancelRecording();
                      stopReading();
                      requestCloseComposer({ immediate: true });
                      focusPendingRef.current = true;
                      setSettingsOpen(true);
                    }}
                  >
                    <span>{t('语音设置…', 'Voice settings…')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="pet-ctx-item is-danger"
                    onClick={() => {
                      closeContextMenu();
                      cancelRecording();
                      stopReading();
                      requestCloseComposer({ immediate: true });
                      void petWindow('hide').catch(report);
                    }}
                  >
                    <span>{t('隐藏桌宠', 'Hide pet')}</span>
                  </button>
                </div>
              ) : activeBubble.kind === 'settings' ? (
                <div className="pet-bubble-settings">
                  <VoiceSettings onClose={() => setSettingsOpen(false)} />
                </div>
              ) : activeBubble.kind === 'voice' ? (
                <div className="pet-thought-row">
                  <span className="pet-thought-dots" aria-hidden="true">
                    <span /><span /><span />
                  </span>
                  <span className="pet-thought-text">{activeBubble.text}</span>
                </div>
              ) : activeBubble.kind === 'file-drop' ? (
                (() => {
                  const drop = activeBubble.drop;
                  if (drop.phase === 'enter') {
                    const willAutoSend = drop.dropAction === 'sendToPetBot' && snapshot.connection === 'ready';
                    return (
                      <div className="pet-drop-pill">
                        <Upload size={14} className="pet-drop-icon" aria-hidden="true" />
                        <span className="pet-thought-text">
                          {willAutoSend
                            ? t(`松手上传并交给 ${snapshot.botName}`, `Drop to upload & send to ${snapshot.botName}`)
                            : t('松手上传到中心文件库', 'Drop to upload to Center Files')}
                        </span>
                      </div>
                    );
                  }
                  if (drop.phase === 'uploading') {
                    return (
                      <div className="pet-drop-uploading">
                        <div className="pet-thought-row">
                          <span className="pet-thought-dots" aria-hidden="true">
                            <span /><span /><span />
                          </span>
                          <span className="pet-thought-text">
                            {drop.fileName
                              ? t(`正在上传 ${drop.fileName}…`, `Uploading ${drop.fileName}…`)
                              : t('正在上传到中心文件库…', 'Uploading to Center Files…')}
                          </span>
                          {typeof drop.percent === 'number' ? (
                            <span className="pet-drop-pct">{drop.percent}%</span>
                          ) : null}
                        </div>
                        <div className="pet-drop-bar" aria-hidden="true">
                          <div
                            className={`pet-drop-bar-fill${typeof drop.percent === 'number' ? '' : ' is-indeterminate'}`}
                            style={typeof drop.percent === 'number' ? { width: `${drop.percent}%` } : undefined}
                          />
                        </div>
                      </div>
                    );
                  }
                  const uploadedCount = drop.files.length;
                  const skippedCount = drop.skipped.length;
                  const isSent = Boolean(drop.manualSent || drop.feedback?.status === 'sent');
                  const hasFailure = drop.phase === 'error' || Boolean(drop.error) || skippedCount > 0;
                  const previewNames = drop.files.slice(0, 3).map((f) => f.name);
                  const remainingCount = Math.max(0, uploadedCount - previewNames.length);
                  const badgeTone =
                    uploadedCount === 0
                      ? 'danger'
                      : hasFailure || drop.feedback?.status === 'saved-not-sent'
                        ? 'attention'
                        : 'info';
                  const badgeText =
                    uploadedCount === 0
                      ? t('上传失败', 'Upload failed')
                      : isSent
                        ? t(`已发送 ${uploadedCount} 个文件`, `Sent ${uploadedCount} file(s)`)
                        : hasFailure
                          ? t(`已入库 ${uploadedCount} 个（部分异常）`, `Saved ${uploadedCount} (partial)`)
                          : t(`已上传 ${uploadedCount} 个文件`, `Uploaded ${uploadedCount} file(s)`);
                  return (
                    <div className="pet-drop-card">
                      <div className="pet-handoff-head">
                        <span className={`pet-handoff-badge is-${badgeTone}`}>
                          {badgeTone === 'danger' ? (
                            <AlertTriangle size={12} aria-hidden="true" />
                          ) : isSent ? (
                            <CheckCircle2 size={12} aria-hidden="true" />
                          ) : (
                            <FileText size={12} aria-hidden="true" />
                          )}
                          <span>{badgeText}</span>
                        </span>
                        <button
                          type="button"
                          className="pet-mini-icon"
                          title={t('收起', 'Dismiss')}
                          aria-label={t('收起', 'Dismiss')}
                          onClick={() => setDropState(null)}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </div>
                      {previewNames.length > 0 ? (
                        <ul className="pet-drop-file-list">
                          {previewNames.map((name, idx) => (
                            <li key={`${drop.files[idx]?.fileId ?? idx}`} className="pet-drop-file-item" title={name}>
                              <FileText size={12} aria-hidden="true" />
                              <span>{name}</span>
                            </li>
                          ))}
                          {remainingCount > 0 ? (
                            <li className="pet-drop-file-more">
                              {t(`等共 ${uploadedCount} 个文件`, `+${remainingCount} more (${uploadedCount} total)`)}
                            </li>
                          ) : null}
                        </ul>
                      ) : null}
                      {skippedCount > 0 ? (
                        <p className="pet-drop-note is-warn">
                          {t(
                            `已跳过 ${skippedCount} 个不支持的项目（仅支持普通文件）。`,
                            `Skipped ${skippedCount} unsupported item(s) (regular files only).`,
                          )}
                        </p>
                      ) : null}
                      {drop.error ? (
                        <p className="pet-drop-note is-danger">{drop.error}</p>
                      ) : null}
                      {drop.feedback?.message ? (
                        <p
                          className={`pet-drop-note${
                            drop.feedback.status === 'saved-not-sent'
                              ? ' is-warn'
                              : drop.feedback.status === 'error'
                                ? ' is-danger'
                                : ' is-ok'
                          }`}
                        >
                          {drop.feedback.message}
                        </p>
                      ) : null}
                      <div className="pet-drop-actions">
                        {uploadedCount > 0 && !isSent ? (
                          <button
                            type="button"
                            className="pet-handoff-primary"
                            disabled={
                              drop.manualSending ||
                              snapshot.connection !== 'ready' ||
                              !snapshot.deviceId ||
                              !snapshot.botId
                            }
                            onClick={() => {
                              void sendDroppedFiles(drop.files, drop.batchId);
                            }}
                          >
                            <SendHorizontal size={12} aria-hidden="true" />
                            <span>
                              {drop.manualSending
                                ? t('发送中…', 'Sending…')
                                : t('发给当前助手', 'Send to bot')}
                            </span>
                          </button>
                        ) : null}
                        {uploadedCount > 0 ? (
                          <button
                            type="button"
                            className="pet-handoff-ghost"
                            onClick={() => {
                              openFilesInMain(drop.files[0].fileId);
                              setDropState(null);
                            }}
                          >
                            <span>{t('查看文件', 'View file')}</span>
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="pet-handoff-ghost"
                          onClick={() => {
                            openFilesInMain();
                            setDropState(null);
                          }}
                        >
                          <FolderOpen size={12} aria-hidden="true" />
                          <span>{t('打开文件库', 'Open Files')}</span>
                        </button>
                      </div>
                    </div>
                  );
                })()
              ) : activeBubble.kind === 'question' ? (
                <ToolPresentationCard
                  key={`${activeBubble.presentation.requestId}:${activeBubble.presentation.status}`}
                  presentation={activeBubble.presentation}
                  active={activeBubble.interactive}
                  disabled={snapshot.connection !== 'ready'}
                  questionnaireInterrupted={activeBubble.interrupted}
                  variant="pet-bubble"
                  onSubmit={activeBubble.interactive ? submitQuestionnaire : undefined}
                  onDismissBubble={() => dismissBubble(activeBubble.id)}
                />
              ) : activeBubble.kind === 'handoff' ? (
                <div className="pet-handoff-wrap">
                  <div className="pet-handoff-head">
                    <span className={`pet-handoff-badge is-${activeBubble.tone}`}>
                      {activeBubble.tone === 'danger'
                        ? <AlertTriangle size={12} aria-hidden="true" />
                        : <ShieldAlert size={12} aria-hidden="true" />}
                      <span>{activeBubble.badge}</span>
                    </span>
                    <button
                      type="button"
                      className="pet-mini-icon"
                      title={t('收起', 'Dismiss')}
                      aria-label={t('收起', 'Dismiss')}
                      onClick={() => dismissBubble(activeBubble.id)}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                  <div className="pet-handoff-title">{activeBubble.title}</div>
                  <p className="pet-handoff-desc">{activeBubble.detail}</p>
                  <div className="pet-handoff-actions">
                    {activeBubble.showRefresh ? (
                      <button
                        type="button"
                        className="pet-handoff-ghost"
                        onClick={() => void postAction({ id: crypto.randomUUID(), kind: 'refresh' }).catch(report)}
                      >
                        <RefreshCw size={12} aria-hidden="true" />
                        <span>{t('刷新', 'Refresh')}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="pet-handoff-ghost"
                        onClick={() => dismissBubble(activeBubble.id)}
                      >
                        {t('稍后', 'Later')}
                      </button>
                    )}
                    {activeBubble.actionLabel ? (
                      <button
                        type="button"
                        className="pet-handoff-primary"
                        onClick={() => {
                          void petWindow('show-main').catch(report);
                          dismissBubble(activeBubble.id);
                        }}
                      >
                        <span>{activeBubble.actionLabel}</span>
                        <ExternalLink size={12} aria-hidden="true" />
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : activeBubble.kind === 'proactive-alert' ? (
                <div className="pet-proactive-wrap">
                  <div
                    className="pet-proactive-line"
                    title={`${activeBubble.alert.botName} · ${activeBubble.alert.summary}`}
                  >
                    <span className="pet-proactive-icon" aria-hidden="true">
                      <Bell size={13} />
                    </span>
                    <span className="pet-proactive-bot">{activeBubble.alert.botName}</span>
                    <span className="pet-proactive-sep" aria-hidden="true">·</span>
                    <span className="pet-proactive-summary">{activeBubble.alert.summary}</span>
                  </div>
                  <div className="pet-proactive-actions">
                    <button
                      type="button"
                      className="pet-handoff-ghost"
                      onClick={() => {
                        const alert = activeBubble.alert;
                        setRevealedProactiveId(null);
                        void postAction({
                          id: crypto.randomUUID(),
                          kind: 'dismiss-proactive-alert',
                          resultId: alert.resultId,
                        }).catch(report);
                      }}
                    >
                      {t('忽略', 'Dismiss')}
                    </button>
                    <button
                      type="button"
                      className="pet-handoff-primary"
                      onClick={() => {
                        const alert = activeBubble.alert;
                        setRevealedProactiveId(null);
                        void postAction({
                          id: crypto.randomUUID(),
                          kind: 'open-bot',
                          deviceId: alert.deviceId,
                          botId: alert.botId,
                        }).catch(report);
                        void petWindow('show-main').catch(report);
                      }}
                    >
                      <span>{t('查看', 'View')}</span>
                      <ExternalLink size={12} aria-hidden="true" />
                    </button>
                  </div>
                  {revealedProactiveId !== activeBubble.alert.resultId && !hoveringBubble && !bubbleFocused ? (
                    <div className="pet-autofade-bar" aria-hidden="true">
                      <div className="pet-autofade-fill is-proactive" />
                    </div>
                  ) : null}
                </div>
              ) : (
                /* Speech reply bubble */
                <div className="pet-speech-wrap">
                  {activeBubble.promptQuote || hasCenterFileRefs(activeBubble.promptBodyParts) ? (
                    hasCenterFileRefs(activeBubble.promptBodyParts) ? (
                      <div className="pet-speech-quote pet-speech-quote-files">
                        <span>{t('你：', 'You: ')}</span>
                        <InlineFileBody
                          text={activeBubble.promptQuote ?? ''}
                          bodyParts={activeBubble.promptBodyParts}
                          onClickFile={(ref) => openFilesInMain(ref.fileId)}
                          onDownloadFile={(ref, resolved) => {
                            void downloadFileViaMain(ref.fileId, resolved?.name ?? ref.nameAtInsert);
                          }}
                        />
                      </div>
                    ) : (
                      <div className="pet-speech-quote" title={activeBubble.promptQuote}>
                        <span>{t('你：', 'You: ')}{activeBubble.promptQuote}</span>
                      </div>
                    )
                  ) : null}
                  <div className={`pet-speech-body${activeBubble.streaming ? ' pet-streaming' : ''}`}>
                    {activeBubble.text.trim() ? (
                      <PetMarkdown text={activeBubble.text} onCopyLink={copyMarkdownLink} />
                    ) : null}
                    {activeBubble.publishedFiles && activeBubble.publishedFiles.length > 0 ? (
                      <div className="pet-speech-files">
                        {activeBubble.publishedFiles.map((pub) => (
                          <PublishedFileCard
                            key={pub.fileId}
                            presentation={pub}
                            onPreview={(file) => openFilesInMain(file.fileId)}
                            onDownload={(file) => {
                              void downloadFileViaMain(file.fileId, file.name);
                            }}
                          />
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <div className="pet-bubble-foot">
                    <span className="pet-bubble-meta">
                      {activeBubble.streaming ? t('正在回复…', 'Replying…') : snapshot.botName}
                    </span>
                    <div className="pet-bubble-actions">
                      {!activeBubble.streaming && activeBubble.messageId && activeBubble.text.trim() ? (
                        <button
                          type="button"
                          className={`pet-mini-btn${speaking && speakingMessageId === activeBubble.messageId ? ' is-active' : ''}`}
                          title={speaking && speakingMessageId === activeBubble.messageId ? t('停止朗读', 'Stop reading') : t('朗读', 'Read aloud')}
                          onClick={() => {
                            if (speaking && speakingMessageId === activeBubble.messageId) stopReading();
                            else speakMessage(activeBubble.messageId!, activeBubble.text);
                          }}
                        >
                          {speaking && speakingMessageId === activeBubble.messageId
                            ? <VolumeX size={12} aria-hidden="true" />
                            : <Volume2 size={12} aria-hidden="true" />}
                          <span>{speaking && speakingMessageId === activeBubble.messageId ? t('停读', 'Mute') : t('朗读', 'Read')}</span>
                        </button>
                      ) : null}
                      {snapshot.canStop ? (
                        <button
                          type="button"
                          className="pet-thought-stop"
                          title={t('停止当前任务', 'Stop current task')}
                          onClick={stopBotTask}
                        >
                          <Square size={9} fill="currentColor" aria-hidden="true" />
                          <span>{t('停止', 'Stop')}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="pet-mini-btn"
                        title={t('在主窗口继续', 'Continue in main window')}
                        onClick={() => void petWindow('show-main').catch(report)}
                      >
                        <ExternalLink size={12} aria-hidden="true" />
                        <span>{t('主窗口', 'Main')}</span>
                      </button>
                      <button
                        type="button"
                        className="pet-mini-icon"
                        title={t('收起气泡', 'Dismiss bubble')}
                        aria-label={t('收起气泡', 'Dismiss bubble')}
                        onClick={() => dismissBubble(activeBubble.id)}
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                  {autoFade && !activeBubble.streaming && !busy && !hoveringBubble && !speaking ? (
                    <div className="pet-autofade-bar" aria-hidden="true">
                      <div className="pet-autofade-fill" />
                    </div>
                  ) : null}
                </div>
              )}

              <span className="pet-bubble-tail" aria-hidden="true" />
            </section>
          </div>
        ) : null}

        {/* 2. MASCOT ACTOR DOCK */}
        <div
          ref={dockRef}
          className={`pet-dock${dockCompact ? ' is-composer-open' : ''}`}
          onPointerEnter={() => setHoveringDock(true)}
          onPointerLeave={() => setHoveringDock(false)}
        >
          {/* Hover micro action rail (hidden when idle; zero permanent clutter) */}
          {!dockCompact ? (
            <div
              className={`pet-hover-rail${hoveringDock && composerPhase === 'closed' ? ' is-shown' : ''}`}
              data-pet-hit={hoveringDock && composerPhase === 'closed' ? 'true' : undefined}
              data-pet-hit-pad="6"
              data-pet-hit-radius="16"
              aria-label={t('桌宠快捷操作', 'Quick pet actions')}
            >
              <button
                type="button"
                className={`pet-rail-btn${recording ? ' is-recording' : ''}`}
                disabled={!canSend && !recording}
                title={t('按住直接说话', 'Hold to talk')}
                aria-label={t('按住直接说话', 'Hold to talk')}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.preventDefault();
                  event.currentTarget.setPointerCapture(event.pointerId);
                  beginRecording(false);
                }}
                onPointerUp={(event) => {
                  if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                    event.currentTarget.releasePointerCapture(event.pointerId);
                  }
                  void finishRecording();
                }}
                onPointerCancel={cancelRecording}
              >
                <Mic size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="pet-rail-btn"
                title={t('打开主窗口', 'Open main window')}
                aria-label={t('打开主窗口', 'Open main window')}
                onClick={() => void petWindow('show-main').catch(report)}
              >
                <ExternalLink size={12.5} aria-hidden="true" />
              </button>
              {snapshot.canStop ? (
                <button
                  type="button"
                  className="pet-rail-btn is-stop"
                  title={t('停止当前任务', 'Stop current task')}
                  aria-label={t('停止当前任务', 'Stop current task')}
                  onClick={stopBotTask}
                >
                  <Square size={10} fill="currentColor" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  className="pet-rail-btn"
                  title={t('语音设置', 'Voice settings')}
                  aria-label={t('语音设置', 'Voice settings')}
                  onClick={() => {
                    cancelRecording();
                    stopReading();
                    requestCloseComposer({ immediate: true });
                    focusPendingRef.current = true;
                    setSettingsOpen((v) => !v);
                  }}
                >
                  <Settings2 size={12.5} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                className="pet-rail-btn"
                title={t('隐藏桌宠', 'Hide pet')}
                aria-label={t('隐藏桌宠', 'Hide pet')}
                onClick={() => {
                  cancelRecording();
                  stopReading();
                  requestCloseComposer({ immediate: true });
                  void petWindow('hide').catch(report);
                }}
              >
                <X size={12.5} aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {/* Mascot Avatar Button */}
          <button
            type="button"
            className="pet-avatar"
            data-drop-active={dropActive ? 'true' : 'false'}
            data-dragging={ambientState.isDragging ? 'true' : 'false'}
            data-pet-hit="true"
            data-pet-hit-pad="10"
            data-pet-hit-radius="26"
            aria-expanded={showComposer}
            aria-label={t('单击对话，双击逗宠，拖动移动，右键菜单', 'Click to chat, double-click to play, drag to move, right-click for menu') + ' · ' + snapshot.botName}
            onPointerEnter={() => {
              hoveringAvatarRef.current = true;
              setHoveringAvatar(true);
              triggerInteraction('hover');
            }}
            onPointerLeave={() => {
              hoveringAvatarRef.current = false;
              setHoveringAvatar(false);
              stepAmbientNow();
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              scheduleAvatarRightPressReset();
              triggerInteraction('activity');
              focusPendingRef.current = true;
              toggleContextMenu();
            }}
            onPointerDown={(event) => {
              if (event.button === 2) {
                clearAvatarRightPressTimer();
                avatarRightPressRef.current = true;
                return;
              }
              if (event.button !== 0) return;
              closeContextMenu({ restoreComposerFocus: true });
              clearAvatarPressResetTimer();
              avatarPressValidRef.current = true;
              const nowMs = Date.now();
              pointerRef.current = {
                id: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                ts: nowMs,
                lastX: event.clientX,
                lastY: event.clientY,
                lastTs: nowMs,
              };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              const pointer = pointerRef.current;
              if (!pointer || pointer.id !== event.pointerId) return;
              const nowMs = Date.now();
              if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 6) {
                pointer.lastX = event.clientX;
                pointer.lastY = event.clientY;
                pointer.lastTs = nowMs;
                return;
              }
              const stepDx = event.clientX - pointer.lastX;
              const stepDy = event.clientY - pointer.lastY;
              const stepDtMs = Math.max(1, nowMs - pointer.lastTs);
              const totalDx = event.clientX - pointer.x;
              const totalDy = event.clientY - pointer.y;
              const totalDtMs = Math.max(1, nowMs - pointer.ts);
              clearAvatarPressResetTimer();
              pointerRef.current = null;
              avatarPressValidRef.current = false;
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
              isDraggingRef.current = true;
              lastScreenPosRef.current = {
                x: typeof window.screenX === 'number' ? window.screenX : 0,
                y: typeof window.screenY === 'number' ? window.screenY : 0,
                ts: nowMs,
              };
              if (
                isRapidDragMotion(stepDx, stepDy, stepDtMs) ||
                isRapidDragMotion(totalDx, totalDy, totalDtMs)
              ) {
                triggerInteraction('drag-shake');
              } else {
                triggerInteraction('drag-start');
              }
              void petWindow('drag')
                .then(() => {
                  if (!isDraggingRef.current) return;
                  clearDragEndTimer();
                  dragEndTimerRef.current = setTimeout(() => {
                    dragEndTimerRef.current = null;
                    endPetDrag();
                  }, 260);
                })
                .catch((error) => {
                  endPetDrag();
                  report(error);
                });
            }}
            onPointerUp={() => {
              pointerRef.current = null;
              scheduleAvatarPressReset();
              scheduleAvatarRightPressReset();
              if (isDraggingRef.current) {
                endPetDrag();
              }
            }}
            onPointerCancel={() => {
              clearAvatarPressResetTimer();
              clearAvatarRightPressTimer();
              pointerRef.current = null;
              avatarPressValidRef.current = false;
              avatarRightPressRef.current = false;
              if (isDraggingRef.current) {
                endPetDrag();
              }
            }}
            onLostPointerCapture={() => {
              pointerRef.current = null;
              scheduleAvatarPressReset();
            }}
            onClick={(event) => {
              if (event.detail > 0 && !avatarPressValidRef.current) return;
              clearAvatarPressResetTimer();
              avatarPressValidRef.current = false;
              if (event.detail >= 2) {
                if (
                  composerStateRef.current.phase === 'open' ||
                  composerStateRef.current.phase === 'opening'
                ) {
                  requestCloseComposer();
                }
                return;
              }
              triggerInteraction('open-composer');
              if (settingsOpen) {
                setSettingsOpen(false);
                return;
              }
              const pendingAlert = snapshotRef.current.proactiveAlert;
              const alertHidden = Boolean(
                pendingAlert &&
                (dndMode || tuckedProactiveIds.has(pendingAlert.resultId)) &&
                revealedProactiveId !== pendingAlert.resultId,
              );
              if (alertHidden && pendingAlert && !activeBubble) {
                setTuckedProactiveIds((prev) => {
                  if (!prev.has(pendingAlert.resultId)) return prev;
                  const next = new Set(prev);
                  next.delete(pendingAlert.resultId);
                  return next;
                });
                setRevealedProactiveId(pendingAlert.resultId);
                focusPendingRef.current = true;
                return;
              }
              const isOpenOrOpening =
                composerStateRef.current.phase === 'open' || composerStateRef.current.phase === 'opening';
              if (!isOpenOrOpening) {
                if (snapshotRef.current.connection !== 'ready') {
                  setDismissedIds((prev) => {
                    const cleaned = new Set<string>();
                    prev.forEach((item) => { if (!item.startsWith('err:')) cleaned.add(item); });
                    return cleaned;
                  });
                }
                void postAction({ id: crypto.randomUUID(), kind: 'refresh' }).catch(() => {});
                requestOpenComposer();
              } else {
                requestCloseComposer();
              }
            }}
            onDoubleClick={(event) => {
              event.preventDefault();
              if (isDraggingRef.current || settingsOpen) return;
              if (
                composerStateRef.current.phase === 'open' ||
                composerStateRef.current.phase === 'opening'
              ) {
                requestCloseComposer();
              }
              triggerInteraction('poke');
            }}
          >
            {resolvedAvatar ? (
              <GrokBotAnimatedMark
                seedId={avatarState.seedKey || targetKey(snapshot) || 'desktop-pet'}
                shape={resolvedAvatar.shape}
                color={resolvedAvatar.color}
                eyeStyle={resolvedAvatar.eyeStyle}
                mouthStyle={resolvedAvatar.mouthStyle}
                allowSemanticEyeOverride={true}
                state={displayedMascotState}
                size={88}
                maxFrameRate={petMaxFrameRate}
                isPlaying={pageVisible}
                isStatic={reducedMotion}
                isEmphasized={hoveringAvatar}
                isTalking={isPetTalking}
                isFollowingPointer={pageVisible}
                actionSignal={actionSignal}
              />
            ) : null}
            {showDotBadge ? <span className={`pet-badge-dot is-${dotTone}`} aria-hidden="true" /> : null}
          </button>
        </div>

        {/* 3. FLOATING QUICK COMPOSER PILL (DIRECTLY BELOW MASCOT) */}
        {showComposer ? (
          <div
            className="pet-composer-area"
            ref={composerAreaRef}
            onFocus={() => {
              const result = evaluateComposerFocusEvent(composerStateRef.current, {
                kind: 'composer-focus',
                now: Date.now(),
              });
              updateComposerState(result.state);
            }}
            onBlur={(event) => {
              if (recordingRef.current) return;
              const next = event.relatedTarget as Node | null;
              if (next && event.currentTarget.contains(next)) return;
              if (next && dockRef.current?.contains(next)) return;
              const targetInMenu = Boolean(next && ctxMenuRef.current?.contains(next));
              if (next) {
                const result = evaluateComposerFocusEvent(composerStateRef.current, {
                  kind: 'composer-blur',
                  targetInComposer: false,
                  targetInDock: false,
                  targetInMenu,
                  hasRelatedTarget: true,
                  documentHasFocus: typeof document !== 'undefined' ? document.hasFocus() : false,
                  now: Date.now(),
                  isRecording: Boolean(recordingRef.current),
                  isAvatarPressing: Boolean(avatarPressValidRef.current || pointerRef.current || avatarRightPressRef.current),
                });
                updateComposerState(result.state);
                if (result.shouldDismiss) requestCloseComposer();
                return;
              }
              requestAnimationFrame(() => {
                if (composerStateRef.current.phase !== 'open' || recordingRef.current) return;
                if (avatarPressValidRef.current || pointerRef.current || avatarRightPressRef.current) return;
                const active = document.activeElement;
                const targetInComposer = Boolean(
                  composerAreaRef.current && active && composerAreaRef.current.contains(active),
                );
                const targetInDock = Boolean(active && dockRef.current?.contains(active));
                const activeInMenu = Boolean(active && ctxMenuRef.current?.contains(active));
                const result = evaluateComposerFocusEvent(composerStateRef.current, {
                  kind: 'composer-blur',
                  targetInComposer,
                  targetInDock,
                  targetInMenu: activeInMenu,
                  hasRelatedTarget: false,
                  documentHasFocus: typeof document !== 'undefined' ? document.hasFocus() : false,
                  now: Date.now(),
                  isRecording: Boolean(recordingRef.current),
                  isAvatarPressing: Boolean(avatarPressValidRef.current || pointerRef.current || avatarRightPressRef.current),
                });
                updateComposerState(result.state);
                if (result.shouldDismiss) requestCloseComposer();
              });
            }}
          >
            <form
              className="pet-composer-pill"
              data-pet-hit="true"
              data-pet-hit-pad="12"
              data-pet-hit-radius="24"
              onMouseDown={(event) => {
                const target = event.target as HTMLElement | null;
                if (target && target.closest('textarea, button')) return;
                event.preventDefault();
                focusComposerNoScroll();
              }}
              onSubmit={(event) => {
                event.preventDefault();
                if (canSend && !composingRef.current) void sendText(composerText);
              }}
            >
              <textarea
                key={targetKey(snapshot)}
                ref={composerRef}
                rows={1}
                className="pet-composer-input"
                value={composerText}
                aria-label={t('发送给本机主助手的消息', 'Message to the local main bot')}
                placeholder={snapshot.connection === 'ready'
                  ? t(`和 ${snapshot.botName} 说点什么…`, `Ask ${snapshot.botName}…`)
                  : t('本机主助手未连接…', 'Local main bot offline…')}
                disabled={!snapshot.botId}
                onChange={(event) => changeComposerText(event.target.value)}
                onCompositionStart={() => {
                  composingRef.current = true;
                  composerInputRevisionRef.current += 1;
                }}
                onCompositionEnd={() => { composingRef.current = false; }}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !composingRef.current &&
                    !event.nativeEvent.isComposing &&
                    event.nativeEvent.keyCode !== 229
                  ) {
                    event.preventDefault();
                    if (canSend) void sendText(composerText);
                  }
                }}
              />
              <button
                type="button"
                className={`pet-pill-mic${recording ? ' is-listening' : ''}`}
                disabled={!canSend && !recording}
                title={t('按住说话，松开发送；Esc 取消', 'Hold to speak, release to send; Esc cancels')}
                aria-label={t('按住说话，松开发送', 'Hold to speak, release to send')}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.preventDefault();
                  event.currentTarget.setPointerCapture(event.pointerId);
                  beginRecording(true);
                }}
                onPointerUp={(event) => {
                  if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                    event.currentTarget.releasePointerCapture(event.pointerId);
                  }
                  void finishRecording();
                }}
                onPointerCancel={cancelRecording}
                onBlur={() => { if (recordingRef.current && !recordingRef.current.released) cancelRecording(); }}
              >
                <Mic size={15} aria-hidden="true" />
              </button>
              {snapshot.canStop && !composerText.trim() ? (
                <button
                  type="button"
                  className="pet-pill-stop"
                  title={t('停止当前任务', 'Stop task')}
                  aria-label={t('停止当前任务', 'Stop task')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    stopBotTask();
                    focusComposerNoScroll();
                  }}
                >
                  <Square size={11} fill="currentColor" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="submit"
                  className="pet-pill-send"
                  disabled={!canSend || !composerText.trim()}
                  title={t('发送', 'Send')}
                  aria-label={t('发送', 'Send')}
                  onMouseDown={(event) => event.preventDefault()}
                >
                  <ArrowUp size={16} aria-hidden="true" />
                </button>
              )}
            </form>
            {canRecallReply ? (
              <div className="pet-composer-sub" data-pet-hit="true" data-pet-hit-pad="4" data-pet-hit-radius="12">
                <button
                  type="button"
                  className="pet-recall-chip"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (!latestReply) return;
                    const rid = `speech:${latestReply.message.id}`;
                    setDismissedIds((prev) => {
                      const next = new Set(prev);
                      next.delete(rid);
                      return next;
                    });
                    setForcedReplyId(rid);
                    focusComposerNoScroll();
                  }}
                >
                  <History size={11} aria-hidden="true" />
                  <span>{t('查看上一条回复', 'Last reply')}</span>
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </main>
  );
}
