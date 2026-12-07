import { useEffect, useState } from 'react';

export const THINKING_PULSE_PERIOD_MS = 4200;
export const REFLECTION_PHASE_PERIOD_MS = 4500;
export const SECURITY_ALERT_PULSE_MS = 2500;

export function alternatingPhaseAt(
  since: number | null,
  now: number,
  periodMs: number,
): { on: boolean; nextFlipAt: number | null } {
  if (since === null || !Number.isFinite(since) || !Number.isFinite(periodMs) || periodMs <= 0) {
    return { on: false, nextFlipAt: null };
  }
  const elapsed = Math.max(0, now - since);
  const step = Math.floor(elapsed / periodMs);
  return {
    on: step % 2 === 1,
    nextFlipAt: since + (step + 1) * periodMs,
  };
}

export interface OneShotPulseTrack {
  readonly key: string | null;
  readonly startedAt: number | null;
}

export function syncOneShotPulseTrack(
  prev: OneShotPulseTrack | null,
  key: string | null | undefined,
  now: number,
): OneShotPulseTrack {
  const normalizedKey = typeof key === 'string' && key.length > 0 ? key : null;
  if (normalizedKey === null) {
    return { key: null, startedAt: null };
  }
  if (prev && prev.key === normalizedKey) {
    return prev;
  }
  return { key: normalizedKey, startedAt: now };
}

export function oneShotPulseAt(
  track: OneShotPulseTrack | null,
  now: number,
  durationMs: number,
): { on: boolean; expiresAt: number | null } {
  if (
    !track ||
    track.key === null ||
    track.startedAt === null ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    return { on: false, expiresAt: null };
  }
  const expiresAt = track.startedAt + durationMs;
  if (now >= expiresAt) {
    return { on: false, expiresAt: null };
  }
  return { on: true, expiresAt };
}

function readNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function useAlternatingPulse(active: boolean, periodMs: number): boolean {
  const [since, setSince] = useState<number | null>(() => (active ? readNowMs() : null));
  const [, setTick] = useState(0);

  if (active && since === null) {
    setSince(readNowMs());
  } else if (!active && since !== null) {
    setSince(null);
  }

  const effectiveSince = active ? (since ?? readNowMs()) : null;
  const phase = alternatingPhaseAt(effectiveSince, readNowMs(), periodMs);

  useEffect(() => {
    if (!active || effectiveSince === null) return undefined;
    const current = alternatingPhaseAt(effectiveSince, readNowMs(), periodMs);
    if (current.nextFlipAt === null) return undefined;
    const delayMs = Math.max(16, Math.ceil(current.nextFlipAt - readNowMs()));
    const timer = window.setTimeout(() => {
      setTick((v) => v + 1);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [active, effectiveSince, periodMs, phase.on]);

  return active ? phase.on : false;
}

export function useOneShotPulse(
  key: string | null | undefined,
  durationMs: number,
  enabled = true,
): boolean {
  const effectiveKey = enabled && typeof key === 'string' && key.length > 0 ? key : null;
  const [trackState, setTrackState] = useState<{ key: string | null; expired: boolean }>(() => ({
    key: effectiveKey,
    expired: false,
  }));

  // Render-phase synchronous key comparison avoids a 1-frame wrong-state flash when key switches.
  if (trackState.key !== effectiveKey) {
    setTrackState({ key: effectiveKey, expired: false });
  }

  const isPulsing =
    effectiveKey !== null && (trackState.key !== effectiveKey ? true : !trackState.expired);

  useEffect(() => {
    if (effectiveKey === null || !isPulsing) return undefined;
    const timer = window.setTimeout(() => {
      setTrackState((cur) =>
        cur.key === effectiveKey ? { key: effectiveKey, expired: true } : cur,
      );
    }, durationMs);
    return () => window.clearTimeout(timer);
  }, [durationMs, effectiveKey, isPulsing]);

  return isPulsing;
}

export interface UseMascotPulsesInput {
  readonly thinkingEligible: boolean;
  readonly reflectionEligible: boolean;
  readonly securityKey: string | null | undefined;
  readonly enabled?: boolean;
  readonly securityEnabled?: boolean;
}

export interface MascotPulseSignals {
  readonly pulseThinkingMorph: boolean;
  readonly reflectionReadingPhase: boolean;
  readonly securityAlertPulse: boolean;
}

export function useMascotPulses({
  thinkingEligible,
  reflectionEligible,
  securityKey,
  enabled = true,
  securityEnabled = enabled,
}: UseMascotPulsesInput): MascotPulseSignals {
  const pulseThinkingMorph = useAlternatingPulse(
    Boolean(enabled && thinkingEligible),
    THINKING_PULSE_PERIOD_MS,
  );
  const reflectionReadingPhase = useAlternatingPulse(
    Boolean(enabled && reflectionEligible),
    REFLECTION_PHASE_PERIOD_MS,
  );
  const securityAlertPulse = useOneShotPulse(
    securityKey,
    SECURITY_ALERT_PULSE_MS,
    securityEnabled,
  );

  return {
    pulseThinkingMorph,
    reflectionReadingPhase,
    securityAlertPulse,
  };
}
