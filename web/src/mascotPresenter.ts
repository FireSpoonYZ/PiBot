import { isGrokMorphState, type GrokMascotState } from './grokMascotEngine.ts';
import type { MascotDecision, MascotRung } from './mascotStateMachine.ts';

export const MASCOT_DWELL = {
  faceToolMs: 650,
  morphToolMs: 800,
  swapMs: 450,
  streamingExitMs: 450,
} as const;

export interface MascotDwellConfig {
  readonly faceToolMs: number;
  readonly morphToolMs: number;
  readonly swapMs: number;
  readonly streamingExitMs: number;
}

const PREEMPT_RUNGS: ReadonlySet<MascotRung> = new Set<MascotRung>([
  'stopping',
  'security',
  'danger',
  'upload',
  'voice',
  'interaction',
  'questionnaire',
  'streaming',
  'transient',
  'settlement',
]);

const BUSY_RUNGS: ReadonlySet<MascotRung> = new Set<MascotRung>([
  'busy-phase',
  'busy-tool',
  'busy-codemode',
  'busy-spawning',
  'busy-thinking',
  'busy-idle',
]);

export const STREAMING_DWELL_TARGET_STATES: ReadonlySet<GrokMascotState> = new Set<GrokMascotState>([
  'working',
  'running',
  'searching',
  'writing',
  'reading',
  'progress',
  'uploading',
  'sending',
  'receiving',
  'spawning',
  'waiting',
  'coding',
  'computing',
  'controlling',
]);

export interface MascotPresenterState {
  readonly displayed: MascotDecision;
  readonly displayedAt: number;
  readonly holdUntil: number;
  readonly streamingExitAt: number | null;
}

function dwellFor(state: GrokMascotState, dwell: MascotDwellConfig): number {
  return isGrokMorphState(state) ? dwell.morphToolMs : dwell.faceToolMs;
}

function commitDecision(
  target: MascotDecision,
  now: number,
  dwell: MascotDwellConfig,
): { state: MascotPresenterState; wakeAt: number | null } {
  return {
    state: {
      displayed: target,
      displayedAt: now,
      holdUntil: target.rung === 'busy-tool' ? now + dwellFor(target.state, dwell) : 0,
      streamingExitAt: null,
    },
    wakeAt: null,
  };
}

export function initMascotPresenter(
  decision: MascotDecision,
  now: number,
  dwell: MascotDwellConfig = MASCOT_DWELL,
): MascotPresenterState {
  return {
    displayed: decision,
    displayedAt: now,
    holdUntil: decision.rung === 'busy-tool' ? now + dwellFor(decision.state, dwell) : 0,
    streamingExitAt: null,
  };
}

export function stepMascotPresenter(
  prev: MascotPresenterState,
  target: MascotDecision,
  now: number,
  dwell: MascotDwellConfig = MASCOT_DWELL,
): { state: MascotPresenterState; wakeAt: number | null } {
  // R1: Same visual state — coalesce consecutive same-category tools, except when holding an
  // active generic `busy-tool` (`working`) and the incoming target drops to `busy-idle` (`working` without tool).
  if (target.state === prev.displayed.state) {
    const isDroppingHeldGenericTool =
      prev.displayed.rung === 'busy-tool' &&
      target.rung !== 'busy-tool' &&
      BUSY_RUNGS.has(target.rung) &&
      prev.holdUntil > now;

    if (!isDroppingHeldGenericTool) {
      let nextHoldUntil = target.rung === 'busy-tool' ? prev.holdUntil : 0;
      let nextDisplayedAt = prev.displayedAt;
      if (target.rung === 'busy-tool' && target.toolKey !== prev.displayed.toolKey) {
        nextHoldUntil = Math.max(prev.holdUntil, now + dwellFor(target.state, dwell));
        if (prev.displayed.rung !== 'busy-tool') {
          nextDisplayedAt = now;
        }
      }
      if (
        prev.displayed === target &&
        prev.displayedAt === nextDisplayedAt &&
        prev.holdUntil === nextHoldUntil &&
        prev.streamingExitAt === null
      ) {
        return { state: prev, wakeAt: null };
      }
      return {
        state: {
          displayed: target,
          displayedAt: nextDisplayedAt,
          holdUntil: nextHoldUntil,
          streamingExitAt: null,
        },
        wakeAt: null,
      };
    }
  }

  // R2: High-priority preemptive rungs or non-busy rungs commit immediately with zero tail.
  if (PREEMPT_RUNGS.has(target.rung) || !BUSY_RUNGS.has(target.rung)) {
    return commitDecision(target, now, dwell);
  }

  // R3: Streaming -> work/tool state keeps a brief 450ms settle dwell before leaving streaming.
  if (prev.displayed.state === 'streaming' && STREAMING_DWELL_TARGET_STATES.has(target.state)) {
    const exitAt = prev.streamingExitAt ?? now + dwell.streamingExitMs;
    if (now < exitAt) {
      const nextState =
        prev.streamingExitAt === exitAt ? prev : { ...prev, streamingExitAt: exitAt };
      return { state: nextState, wakeAt: exitAt };
    }
    return commitDecision(target, now, dwell);
  }

  // R4: Active tool dwell hold — cross-category tool swaps cap wait at `swapMs` (450ms),
  // while background rungs (`busy-codemode`, `busy-thinking`, `busy-idle`) wait until `holdUntil`.
  if (prev.holdUntil > now) {
    const earliest =
      target.rung === 'busy-tool'
        ? Math.min(prev.holdUntil, prev.displayedAt + dwell.swapMs)
        : prev.holdUntil;
    if (now < earliest) {
      const nextState =
        prev.streamingExitAt === null ? prev : { ...prev, streamingExitAt: null };
      return { state: nextState, wakeAt: earliest };
    }
  }

  // R5: Commit transition.
  return commitDecision(target, now, dwell);
}
