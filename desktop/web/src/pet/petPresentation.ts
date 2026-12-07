import { isBotActivityBusy, isBotPreLlmPhase } from '../../../../web/src/botActivity.ts';
import type { GrokMascotState } from '../../../../web/src/grokMascotEngine.ts';
import {
  MASCOT_DWELL,
  STREAMING_DWELL_TARGET_STATES,
} from '../../../../web/src/mascotPresenter.ts';
import type {
  MascotAmbientState,
  MascotTransientEvent,
  UnifiedMascotInput,
} from '../../../../web/src/mascotStateMachine.ts';
import type { DesktopPetSnapshot, PetMessage } from './protocol.ts';

export const STREAMING_TO_WORKING_DWELL_MS = MASCOT_DWELL.streamingExitMs;

export interface DismissedStreamState {
  /** Last committed message ID in snapshot.messages when user dismissed streaming, or '' if none. */
  anchor: string;
  /** generationId of the dismissed streaming segment, or null if unavailable. */
  generationId: string | null;
}

export type MascotTransitionPlan =
  | { kind: 'noop' }
  | { kind: 'immediate'; state: GrokMascotState }
  | { kind: 'delay'; state: GrokMascotState; delayMs: number };

export interface PetLocalMascotSignals {
  isDropUploading?: boolean;
  recording?: boolean;
  transcribing?: boolean;
  speaking?: boolean;
  hasCustomMouth?: boolean;
  busy?: boolean;
  securityAlertPulse?: boolean;
  pulseThinkingMorph?: boolean;
  reflectionReadingPhase?: boolean;
  freshFailureActive?: boolean;
  learningActive?: boolean;
  transientBurstEvent?: MascotTransientEvent | null;
  ambientState?: MascotAmbientState | null;
  reducedMotion?: boolean;
}

export type PetMascotSnapshotLike = Pick<
  DesktopPetSnapshot,
  | 'connection'
  | 'activity'
  | 'awaitingSecurityApproval'
  | 'handoff'
  | 'questionnaire'
  | 'streamingText'
  | 'activeToolName'
  | 'learning'
> & {
  activeTool?: DesktopPetSnapshot['activeTool'];
};

export function derivePetMascotInput(
  snapshot: PetMascotSnapshotLike,
  local: PetLocalMascotSignals = {},
): UnifiedMascotInput {
  const ready = snapshot.connection === 'ready';
  const busy = local.busy ?? isBotActivityBusy(snapshot.activity);
  const awaitingSecurityApproval = Boolean(snapshot.awaitingSecurityApproval || snapshot.handoff);
  const awaitingQuestionnaire = Boolean(snapshot.questionnaire?.interactive);
  const isStreamingReply = Boolean(snapshot.streamingText);
  const learningActive = local.learningActive ?? Boolean(ready && !busy && snapshot.learning?.active);
  const reducedMotion = Boolean(local.reducedMotion);
  const ambient = local.ambientState ?? 'idle';
  const interactionOverride: 'dragging' | 'scared' | null =
    !reducedMotion && (ambient === 'dragging' || ambient === 'scared') ? ambient : null;

  const recording = Boolean(local.recording);
  const transcribing = !recording && Boolean(local.transcribing);
  const speaking = !recording && !transcribing && Boolean(local.speaking);

  return {
    isStopping: ready && snapshot.activity.phase === 'stopping',
    activityPhase: ready ? snapshot.activity.phase : 'idle',
    awaitingSecurityApproval: ready && awaitingSecurityApproval,
    alertPulseActive: Boolean(local.securityAlertPulse),
    isUploading: Boolean(local.isDropUploading),
    isTranscribing: transcribing,
    isVoiceListening: recording,
    isSpeakingTts: speaking,
    hasCustomMouth: Boolean(local.hasCustomMouth),
    interactionOverride,
    awaitingResponse: ready && awaitingQuestionnaire,
    isStreaming: ready && isStreamingReply,
    isBusy: ready && busy,
    isPreLlmWaiting: ready && busy && isBotPreLlmPhase(snapshot.activity.phase),
    activeTool: ready ? (snapshot.activeTool ?? null) : null,
    activeToolName: ready ? snapshot.activeToolName : null,
    pulseThinkingMorph: Boolean(local.pulseThinkingMorph),
    transientEvent: local.transientBurstEvent ?? null,
    settlementOutcome: local.freshFailureActive ? 'failed' : null,
    learningActive,
    learningPhase: snapshot.learning?.phase ?? null,
    learningMode: snapshot.learning?.mode ?? null,
    reflectionReadingPhase: Boolean(local.reflectionReadingPhase),
    ambientState: reducedMotion ? 'idle' : ambient,
  };
}

export function captureDismissedStream(
  messages: readonly Pick<PetMessage, 'id'>[],
  generationId: string | null,
): DismissedStreamState {
  return {
    anchor: messages.length > 0 ? messages[messages.length - 1].id : '',
    generationId,
  };
}

export function reconcileDismissedStream(params: {
  dismissed: DismissedStreamState | null;
  streamingText: string;
  generationId: string | null;
  messages: readonly Pick<PetMessage, 'id' | 'role'>[];
}): { dismissed: DismissedStreamState | null; dismissSpeechId: string | null } {
  const { dismissed, streamingText, generationId, messages } = params;
  if (dismissed === null) {
    return { dismissed: null, dismissSpeechId: null };
  }
  if (Boolean(streamingText) && generationId === dismissed.generationId) {
    return { dismissed, dismissSpeechId: null };
  }

  let nextMsg: Pick<PetMessage, 'id' | 'role'> | undefined;
  if (dismissed.anchor === '') {
    nextMsg = messages[0];
  } else {
    const idx = messages.findIndex((m) => m.id === dismissed.anchor);
    if (idx === -1) {
      return { dismissed: null, dismissSpeechId: null };
    }
    nextMsg = messages[idx + 1];
  }

  if (nextMsg && nextMsg.role === 'assistant') {
    return { dismissed: null, dismissSpeechId: `speech:${nextMsg.id}` };
  }
  return { dismissed: null, dismissSpeechId: null };
}

export function canAutoShowLatestReply(params: {
  replyId: string;
  initialReplyId: string | null;
  hasPendingUserTurn: boolean;
  forcedReplyId: string | null;
  dndMode: boolean;
  dismissedIds: ReadonlySet<string>;
  suppressingStream: boolean;
}): boolean {
  if (params.dismissedIds.has(params.replyId)) {
    return false;
  }
  if (params.forcedReplyId === params.replyId) {
    return true;
  }
  if (params.suppressingStream || params.dndMode || params.hasPendingUserTurn) {
    return false;
  }
  return params.initialReplyId !== null && params.initialReplyId !== params.replyId;
}

export function planMascotTransition(params: {
  displayed: GrokMascotState;
  target: GrokMascotState;
  hasLocalOverride: boolean;
}): MascotTransitionPlan {
  if (params.displayed === params.target) {
    return { kind: 'noop' };
  }
  if (
    !params.hasLocalOverride &&
    params.displayed === 'streaming' &&
    STREAMING_DWELL_TARGET_STATES.has(params.target)
  ) {
    return { kind: 'delay', state: params.target, delayMs: STREAMING_TO_WORKING_DWELL_MS };
  }
  return { kind: 'immediate', state: params.target };
}
