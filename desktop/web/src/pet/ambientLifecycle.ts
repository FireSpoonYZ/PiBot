import type { GrokMascotState } from '../../../../web/src/grokMascotEngine.ts';
import type { MascotAmbientState } from '../../../../web/src/mascotStateMachine.ts';

export const PET_AMBIENT_MINI_ACT_START_MS = 3 * 60 * 1000;
export const PET_AMBIENT_DROWSY_MS = 8 * 60 * 1000;
export const PET_AMBIENT_SLEEP_MS = 15 * 60 * 1000;
export const PET_AMBIENT_DND_SLEEP_MS = 30 * 1000;

export const PET_AMBIENT_MINI_ACT_DURATION_MS = 6_500;
export const PET_AMBIENT_MINI_ACT_GAP_MIN_MS = 45_000;
export const PET_AMBIENT_MINI_ACT_GAP_MAX_MS = 80_000;

export const PET_AMBIENT_MINI_ACT_STATES = [
  'humming',
  'curious',
  'playful',
  'bouncing',
  'bored',
] as const;

export const PET_RAPID_POKE_WINDOW_MS = 3_000;
export const PET_RAPID_POKE_ANGRY_COUNT = 5;
export const PET_LONG_HOVER_SHY_MS = 3_500;
export const PET_LONG_HOVER_SHY_COOLDOWN_MS = 30_000;
export const PET_REPLY_EXCITED_ELAPSED_MS = 20_000;
export const PET_REPLY_EXCITED_TOOL_COUNT = 3;
export const PET_DRAG_SHAKE_SPEED_PX_PER_MS = 1.6;
export const PET_DRAG_SHAKE_MIN_DISTANCE_PX = 24;

export const PET_BURST_DURATIONS_MS = {
  logo: 2_000,
  waking: 1_600,
  angry: 2_500,
  shy: 2_400,
  scared: 1_300,
  happy: 1_800,
  laughing: 1_800,
  playful: 4_500,
  celebrate: 2_600,
  proud: 6_000,
  excited: 2_000,
  finished: 1_500,
  approving: 1_400,
  notifying: 2_200,
  alerting: 2_500,
} as const;

export type PetAmbientMiniActState = (typeof PET_AMBIENT_MINI_ACT_STATES)[number];
export type PetAmbientBurstState = keyof typeof PET_BURST_DURATIONS_MS;
export type PetAmbientPokeAction = 'bounce' | 'spin' | 'nod';
export type PetAmbientActionKind = PetAmbientPokeAction | 'blink';

export type PetInteractionKind =
  | 'poke'
  | 'open-composer'
  | 'drag-start'
  | 'drag-shake'
  | 'drag-end'
  | 'reveal'
  | 'bot-switch'
  | 'reply-finished'
  | 'proactive-alert'
  | 'security-alert'
  | 'questionnaire-submit'
  | 'approval-submit'
  | 'drop-complete'
  | 'learning-saved'
  | 'hover'
  | 'activity';

export interface PetInteractionPayload {
  elapsedMs?: number;
  toolCount?: number;
  hasNewSkill?: boolean;
  fileCount?: number;
}

export interface PetAmbientBurst {
  state: PetAmbientBurstState;
  startedAtMs: number;
  expiresAtMs: number;
}

export interface PetAmbientMiniAct {
  state: PetAmbientMiniActState;
  startedAtMs: number;
  expiresAtMs: number;
}

export interface PetAmbientState {
  state: MascotAmbientState;
  lastInteractionMs: number;
  burst: PetAmbientBurst | null;
  activeMiniAct: PetAmbientMiniAct | null;
  nextMiniActAtMs: number | null;
  lastMiniActState: PetAmbientMiniActState | null;
  miniActQueue: readonly PetAmbientMiniActState[];
  isDragging: boolean;
  hoverStartedAtMs: number | null;
  shyCooldownUntilMs: number;
  recentPokeTimestamps: readonly number[];
  pokeCount: number;
  rngState: number;
}

export interface StepPetAmbientInput {
  nowMs: number;
  isIdle: boolean;
  dndMode: boolean;
  isHovering: boolean;
  isDragging: boolean;
  reducedMotion: boolean;
}

export interface PetInteractionResult {
  state: PetAmbientState;
  action: PetAmbientActionKind | null;
}

export interface ResolvePetMaxFrameRateInput {
  mascotState: GrokMascotState;
  busy?: boolean;
  recording?: boolean;
  transcribing?: boolean;
  speaking?: boolean;
}

const PET_POKE_REACTIONS: readonly PetAmbientBurstState[] = ['happy', 'laughing', 'playful'];
const PET_POKE_ACTIONS: readonly PetAmbientPokeAction[] = ['bounce', 'spin', 'nod'];

function hashSeed(seed: string | number | undefined): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return ((seed | 0) ^ 0x9e3779b9) >>> 0;
  }
  const text = String(seed ?? 'desktop-pet');
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash || 0x9e3779b9;
}

function nextRandom(rngState: number): { value: number; rngState: number } {
  const next = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(next ^ (next >>> 15), 1 | next);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return { value, rngState: next >>> 0 };
}

function createBurst(state: PetAmbientBurstState, nowMs: number): PetAmbientBurst {
  return {
    state,
    startedAtMs: nowMs,
    expiresAtMs: nowMs + PET_BURST_DURATIONS_MS[state],
  };
}

function resolveUnexpiredBurst(burst: PetAmbientBurst | null, nowMs: number): PetAmbientBurst | null {
  if (!burst) return null;
  return nowMs < burst.expiresAtMs ? burst : null;
}

function dequeueNextMiniAct(
  queue: readonly PetAmbientMiniActState[],
  lastState: PetAmbientMiniActState | null,
  rngState: number,
): {
  state: PetAmbientMiniActState;
  queue: readonly PetAmbientMiniActState[];
  rngState: number;
} {
  let workingQueue = queue.length > 0 ? [...queue] : [];
  let rng = rngState;

  if (workingQueue.length === 0) {
    workingQueue = [...PET_AMBIENT_MINI_ACT_STATES];
    for (let i = workingQueue.length - 1; i > 0; i -= 1) {
      const step = nextRandom(rng);
      rng = step.rngState;
      const j = Math.floor(step.value * (i + 1));
      const tmp = workingQueue[i];
      workingQueue[i] = workingQueue[j];
      workingQueue[j] = tmp;
    }
    if (lastState && workingQueue[0] === lastState && workingQueue.length > 1) {
      const swapIdx = 1;
      const tmp = workingQueue[0];
      workingQueue[0] = workingQueue[swapIdx];
      workingQueue[swapIdx] = tmp;
    }
  } else if (lastState && workingQueue[0] === lastState && workingQueue.length > 1) {
    const tmp = workingQueue[0];
    workingQueue[0] = workingQueue[1];
    workingQueue[1] = tmp;
  }

  const [picked, ...rest] = workingQueue;
  return {
    state: picked,
    queue: rest,
    rngState: rng,
  };
}

function nextMiniActGapMs(rngState: number): { gapMs: number; rngState: number } {
  const step = nextRandom(rngState);
  const span = PET_AMBIENT_MINI_ACT_GAP_MAX_MS - PET_AMBIENT_MINI_ACT_GAP_MIN_MS;
  const gapMs = PET_AMBIENT_MINI_ACT_GAP_MIN_MS + Math.round(step.value * span);
  return { gapMs, rngState: step.rngState };
}

function sameAmbientState(a: PetAmbientState, b: PetAmbientState): boolean {
  return (
    a.state === b.state &&
    a.lastInteractionMs === b.lastInteractionMs &&
    a.burst === b.burst &&
    a.activeMiniAct === b.activeMiniAct &&
    a.nextMiniActAtMs === b.nextMiniActAtMs &&
    a.lastMiniActState === b.lastMiniActState &&
    a.miniActQueue === b.miniActQueue &&
    a.isDragging === b.isDragging &&
    a.hoverStartedAtMs === b.hoverStartedAtMs &&
    a.shyCooldownUntilMs === b.shyCooldownUntilMs &&
    a.recentPokeTimestamps === b.recentPokeTimestamps &&
    a.pokeCount === b.pokeCount &&
    a.rngState === b.rngState
  );
}

function finalizeState(prev: PetAmbientState, next: PetAmbientState): PetAmbientState {
  return sameAmbientState(prev, next) ? prev : next;
}

export function createPetAmbientState(nowMs: number, seed: string | number = 'desktop-pet'): PetAmbientState {
  const burst = createBurst('logo', nowMs);
  return {
    state: burst.state,
    lastInteractionMs: nowMs,
    burst,
    activeMiniAct: null,
    nextMiniActAtMs: null,
    lastMiniActState: null,
    miniActQueue: [],
    isDragging: false,
    hoverStartedAtMs: null,
    shyCooldownUntilMs: 0,
    recentPokeTimestamps: [],
    pokeCount: 0,
    rngState: hashSeed(seed),
  };
}

export function stepPetAmbient(prev: PetAmbientState, input: StepPetAmbientInput): PetAmbientState {
  const { nowMs, isIdle, dndMode, isHovering, isDragging, reducedMotion } = input;

  if (reducedMotion) {
    const hoverStartedAtMs = isHovering ? (prev.hoverStartedAtMs ?? nowMs) : null;
    return finalizeState(prev, {
      ...prev,
      state: 'idle',
      burst: null,
      activeMiniAct: null,
      nextMiniActAtMs: null,
      isDragging,
      hoverStartedAtMs,
    });
  }

  const activeBurst = resolveUnexpiredBurst(prev.burst, nowMs);

  if (isDragging) {
    const scaredBurst = activeBurst?.state === 'scared' ? activeBurst : null;
    return finalizeState(prev, {
      ...prev,
      state: scaredBurst ? 'scared' : 'dragging',
      lastInteractionMs: Math.max(prev.lastInteractionMs, nowMs),
      burst: scaredBurst,
      activeMiniAct: null,
      nextMiniActAtMs: null,
      isDragging: true,
      hoverStartedAtMs: null,
    });
  }

  const lastInteractionMs = prev.isDragging
    ? Math.max(prev.lastInteractionMs, nowMs)
    : prev.lastInteractionMs;

  if (!isIdle) {
    return finalizeState(prev, {
      ...prev,
      state: activeBurst ? activeBurst.state : 'idle',
      lastInteractionMs: Math.max(lastInteractionMs, nowMs),
      burst: activeBurst,
      activeMiniAct: null,
      nextMiniActAtMs: null,
      isDragging: false,
      hoverStartedAtMs: null,
    });
  }

  const idleMs = Math.max(0, nowMs - lastInteractionMs);
  const wouldSleep = (dndMode && idleMs >= PET_AMBIENT_DND_SLEEP_MS) || idleMs >= PET_AMBIENT_SLEEP_MS;
  const wouldDrowsy = !wouldSleep && idleMs >= PET_AMBIENT_DROWSY_MS;
  const isRestingAsleep =
    activeBurst === null &&
    (prev.state === 'sleeping' || prev.state === 'drowsy' || wouldSleep || wouldDrowsy);

  const hoverStartedAtMs =
    isHovering && !isRestingAsleep
      ? (prev.hoverStartedAtMs ?? nowMs)
      : null;

  if (activeBurst) {
    return finalizeState(prev, {
      ...prev,
      state: activeBurst.state,
      lastInteractionMs,
      burst: activeBurst,
      isDragging: false,
      hoverStartedAtMs,
    });
  }

  if (
    isHovering &&
    !isRestingAsleep &&
    hoverStartedAtMs !== null &&
    nowMs - hoverStartedAtMs >= PET_LONG_HOVER_SHY_MS &&
    nowMs >= prev.shyCooldownUntilMs
  ) {
    const shyBurst = createBurst('shy', nowMs);
    return finalizeState(prev, {
      ...prev,
      state: 'shy',
      lastInteractionMs: nowMs,
      burst: shyBurst,
      activeMiniAct: null,
      nextMiniActAtMs: null,
      isDragging: false,
      hoverStartedAtMs: nowMs,
      shyCooldownUntilMs: nowMs + PET_LONG_HOVER_SHY_COOLDOWN_MS,
    });
  }

  if (wouldSleep) {
    return finalizeState(prev, {
      ...prev,
      state: 'sleeping',
      lastInteractionMs,
      burst: null,
      activeMiniAct: null,
      nextMiniActAtMs: null,
      isDragging: false,
      hoverStartedAtMs: null,
    });
  }

  if (wouldDrowsy) {
    return finalizeState(prev, {
      ...prev,
      state: 'drowsy',
      lastInteractionMs,
      burst: null,
      activeMiniAct: null,
      nextMiniActAtMs: null,
      isDragging: false,
      hoverStartedAtMs: null,
    });
  }

  if (idleMs >= PET_AMBIENT_MINI_ACT_START_MS) {
    if (prev.activeMiniAct) {
      if (nowMs < prev.activeMiniAct.expiresAtMs) {
        return finalizeState(prev, {
          ...prev,
          state: prev.activeMiniAct.state,
          lastInteractionMs,
          burst: null,
          isDragging: false,
          hoverStartedAtMs,
        });
      }
      const { gapMs, rngState } = nextMiniActGapMs(prev.rngState);
      return finalizeState(prev, {
        ...prev,
        state: 'idle',
        lastInteractionMs,
        burst: null,
        activeMiniAct: null,
        nextMiniActAtMs: nowMs + gapMs,
        isDragging: false,
        hoverStartedAtMs,
        rngState,
      });
    }

    if (prev.nextMiniActAtMs === null || nowMs >= prev.nextMiniActAtMs) {
      const picked = dequeueNextMiniAct(prev.miniActQueue, prev.lastMiniActState, prev.rngState);
      const miniAct: PetAmbientMiniAct = {
        state: picked.state,
        startedAtMs: nowMs,
        expiresAtMs: nowMs + PET_AMBIENT_MINI_ACT_DURATION_MS,
      };
      return finalizeState(prev, {
        ...prev,
        state: picked.state,
        lastInteractionMs,
        burst: null,
        activeMiniAct: miniAct,
        nextMiniActAtMs: null,
        lastMiniActState: picked.state,
        miniActQueue: picked.queue,
        isDragging: false,
        hoverStartedAtMs,
        rngState: picked.rngState,
      });
    }

    return finalizeState(prev, {
      ...prev,
      state: 'idle',
      lastInteractionMs,
      burst: null,
      activeMiniAct: null,
      isDragging: false,
      hoverStartedAtMs,
    });
  }

  return finalizeState(prev, {
    ...prev,
    state: 'idle',
    lastInteractionMs,
    burst: null,
    activeMiniAct: null,
    nextMiniActAtMs: null,
    isDragging: false,
    hoverStartedAtMs,
  });
}

export function onPetInteraction(
  prev: PetAmbientState,
  kind: PetInteractionKind,
  nowMs: number,
  payload?: PetInteractionPayload,
): PetInteractionResult {
  const wasSleepingOrDrowsy = prev.state === 'sleeping' || prev.state === 'drowsy';

  if (kind === 'hover') {
    if (!wasSleepingOrDrowsy) {
      return { state: prev, action: null };
    }
    const waking = createBurst('waking', nowMs);
    return {
      state: {
        ...prev,
        state: 'waking',
        lastInteractionMs: nowMs,
        burst: waking,
        activeMiniAct: null,
        nextMiniActAtMs: null,
        hoverStartedAtMs: nowMs,
      },
      action: null,
    };
  }

  if (kind === 'activity') {
    if (wasSleepingOrDrowsy) {
      const waking = createBurst('waking', nowMs);
      return {
        state: {
          ...prev,
          state: 'waking',
          lastInteractionMs: nowMs,
          burst: waking,
          activeMiniAct: null,
          nextMiniActAtMs: null,
        },
        action: null,
      };
    }
    const activeBurst = resolveUnexpiredBurst(prev.burst, nowMs);
    return {
      state: finalizeState(prev, {
        ...prev,
        state: activeBurst ? activeBurst.state : 'idle',
        lastInteractionMs: nowMs,
        burst: activeBurst,
        activeMiniAct: null,
        nextMiniActAtMs: null,
      }),
      action: null,
    };
  }

  if (kind === 'reveal' || kind === 'bot-switch') {
    const logo = createBurst('logo', nowMs);
    return {
      state: {
        ...prev,
        state: 'logo',
        lastInteractionMs: nowMs,
        burst: logo,
        activeMiniAct: null,
        nextMiniActAtMs: null,
        isDragging: false,
        hoverStartedAtMs: null,
        recentPokeTimestamps: kind === 'bot-switch' ? [] : prev.recentPokeTimestamps,
      },
      action: null,
    };
  }

  if (kind === 'drag-start') {
    return {
      state: {
        ...prev,
        state: 'dragging',
        lastInteractionMs: nowMs,
        burst: null,
        activeMiniAct: null,
        nextMiniActAtMs: null,
        isDragging: true,
        hoverStartedAtMs: null,
      },
      action: null,
    };
  }

  if (kind === 'drag-shake') {
    const scared = createBurst('scared', nowMs);
    return {
      state: {
        ...prev,
        state: 'scared',
        lastInteractionMs: nowMs,
        burst: scared,
        activeMiniAct: null,
        nextMiniActAtMs: null,
        isDragging: true,
        hoverStartedAtMs: null,
      },
      action: null,
    };
  }

  if (kind === 'drag-end') {
    const scaredBurst =
      prev.burst && prev.burst.state === 'scared' && nowMs < prev.burst.expiresAtMs
        ? prev.burst
        : null;
    return {
      state: {
        ...prev,
        state: scaredBurst ? 'scared' : 'idle',
        lastInteractionMs: nowMs,
        burst: scaredBurst,
        activeMiniAct: null,
        nextMiniActAtMs: null,
        isDragging: false,
        hoverStartedAtMs: null,
      },
      action: 'bounce',
    };
  }

  if (kind === 'open-composer') {
    if (wasSleepingOrDrowsy) {
      const waking = createBurst('waking', nowMs);
      return {
        state: {
          ...prev,
          state: 'waking',
          lastInteractionMs: nowMs,
          burst: waking,
          activeMiniAct: null,
          nextMiniActAtMs: null,
        },
        action: 'nod',
      };
    }
    const activeBurst = resolveUnexpiredBurst(prev.burst, nowMs);
    return {
      state: {
        ...prev,
        state: activeBurst ? activeBurst.state : 'idle',
        lastInteractionMs: nowMs,
        burst: activeBurst,
        activeMiniAct: null,
        nextMiniActAtMs: null,
      },
      action: 'nod',
    };
  }

  if (kind === 'poke') {
    const recentPokes = [
      ...prev.recentPokeTimestamps.filter((ts) => nowMs - ts >= 0 && nowMs - ts <= PET_RAPID_POKE_WINDOW_MS),
      nowMs,
    ];
    const nextPokeCount = prev.pokeCount + 1;
    const pokeAction = PET_POKE_ACTIONS[prev.pokeCount % PET_POKE_ACTIONS.length];

    if (recentPokes.length >= PET_RAPID_POKE_ANGRY_COUNT) {
      const angry = createBurst('angry', nowMs);
      return {
        state: {
          ...prev,
          state: 'angry',
          lastInteractionMs: nowMs,
          burst: angry,
          activeMiniAct: null,
          nextMiniActAtMs: null,
          recentPokeTimestamps: recentPokes,
          pokeCount: nextPokeCount,
        },
        action: 'bounce',
      };
    }

    if (wasSleepingOrDrowsy) {
      const waking = createBurst('waking', nowMs);
      return {
        state: {
          ...prev,
          state: 'waking',
          lastInteractionMs: nowMs,
          burst: waking,
          activeMiniAct: null,
          nextMiniActAtMs: null,
          recentPokeTimestamps: recentPokes,
          pokeCount: nextPokeCount,
        },
        action: pokeAction,
      };
    }

    const reactionState = PET_POKE_REACTIONS[prev.pokeCount % PET_POKE_REACTIONS.length];
    const reactionBurst = createBurst(reactionState, nowMs);
    return {
      state: {
        ...prev,
        state: reactionState,
        lastInteractionMs: nowMs,
        burst: reactionBurst,
        activeMiniAct: null,
        nextMiniActAtMs: null,
        recentPokeTimestamps: recentPokes,
        pokeCount: nextPokeCount,
      },
      action: pokeAction,
    };
  }

  if (kind === 'reply-finished') {
    const elapsedMs = payload?.elapsedMs ?? 0;
    const toolCount = payload?.toolCount ?? 0;
    const burstState: PetAmbientBurstState =
      elapsedMs >= PET_REPLY_EXCITED_ELAPSED_MS || toolCount >= PET_REPLY_EXCITED_TOOL_COUNT
        ? 'excited'
        : 'finished';
    const burst = createBurst(burstState, nowMs);
    return {
      state: {
        ...prev,
        state: burstState,
        lastInteractionMs: nowMs,
        burst,
        activeMiniAct: null,
        nextMiniActAtMs: null,
      },
      action: null,
    };
  }

  if (kind === 'proactive-alert') {
    const notifying = createBurst('notifying', nowMs);
    return {
      state: {
        ...prev,
        state: 'notifying',
        lastInteractionMs: nowMs,
        burst: notifying,
        activeMiniAct: null,
        nextMiniActAtMs: null,
      },
      action: null,
    };
  }

  if (kind === 'security-alert') {
    const alerting = createBurst('alerting', nowMs);
    return {
      state: {
        ...prev,
        state: 'alerting',
        lastInteractionMs: nowMs,
        burst: alerting,
        activeMiniAct: null,
        nextMiniActAtMs: null,
      },
      action: null,
    };
  }

  if (kind === 'questionnaire-submit' || kind === 'approval-submit') {
    const approving = createBurst('approving', nowMs);
    return {
      state: {
        ...prev,
        state: 'approving',
        lastInteractionMs: nowMs,
        burst: approving,
        activeMiniAct: null,
        nextMiniActAtMs: null,
      },
      action: null,
    };
  }

  if (kind === 'drop-complete') {
    const fileCount = payload?.fileCount ?? 1;
    const burstState: PetAmbientBurstState = fileCount >= 3 ? 'excited' : 'approving';
    const burst = createBurst(burstState, nowMs);
    return {
      state: {
        ...prev,
        state: burstState,
        lastInteractionMs: nowMs,
        burst,
        activeMiniAct: null,
        nextMiniActAtMs: null,
      },
      action: null,
    };
  }

  if (kind === 'learning-saved') {
    const burstState: PetAmbientBurstState = payload?.hasNewSkill ? 'celebrate' : 'proud';
    const burst = createBurst(burstState, nowMs);
    return {
      state: {
        ...prev,
        state: burstState,
        lastInteractionMs: nowMs,
        burst,
        activeMiniAct: null,
        nextMiniActAtMs: null,
      },
      action: null,
    };
  }

  return { state: prev, action: null };
}

export function isRapidDragMotion(dx: number, dy: number, dtMs: number): boolean {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dtMs) || dtMs <= 0) {
    return false;
  }
  const distance = Math.hypot(dx, dy);
  if (distance < PET_DRAG_SHAKE_MIN_DISTANCE_PX) {
    return false;
  }
  return distance / dtMs >= PET_DRAG_SHAKE_SPEED_PX_PER_MS;
}

export function resolvePetMaxFrameRate(input: ResolvePetMaxFrameRateInput): 12 | 15 | 18 | 30 {
  if (input.busy || input.recording || input.transcribing || input.speaking) {
    return 30;
  }
  if (input.mascotState === 'sleeping') {
    return 12;
  }
  if (input.mascotState === 'drowsy') {
    return 15;
  }
  if (input.mascotState === 'idle') {
    return 18;
  }
  return 30;
}
