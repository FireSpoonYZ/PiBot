import { useEffect, useRef, useState } from 'react';
import {
  MASCOT_DWELL,
  initMascotPresenter,
  stepMascotPresenter,
  type MascotDwellConfig,
  type MascotPresenterState,
} from './mascotPresenter.ts';
import type { MascotDecision } from './mascotStateMachine.ts';

function readNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function useMascotPresenter(
  decision: MascotDecision,
  resetKey: string,
  dwell: MascotDwellConfig = MASCOT_DWELL,
): MascotDecision {
  const latestDecisionRef = useRef<MascotDecision>(decision);
  latestDecisionRef.current = decision;

  const stateRef = useRef<{
    resetKey: string;
    presenter: MascotPresenterState;
    wakeAt: number | null;
  } | null>(null);

  if (stateRef.current === null || stateRef.current.resetKey !== resetKey) {
    stateRef.current = {
      resetKey,
      presenter: initMascotPresenter(decision, readNowMs(), dwell),
      wakeAt: null,
    };
  } else {
    const stepped = stepMascotPresenter(stateRef.current.presenter, decision, readNowMs(), dwell);
    stateRef.current = {
      resetKey,
      presenter: stepped.state,
      wakeAt: stepped.wakeAt,
    };
  }

  const [, setTick] = useState(0);
  const currentWakeAt = stateRef.current.wakeAt;

  useEffect(() => {
    const cur = stateRef.current;
    if (!cur || cur.wakeAt === null) return undefined;
    const delayMs = Math.max(0, Math.ceil(cur.wakeAt - readNowMs()));
    const timer = window.setTimeout(() => {
      const active = stateRef.current;
      if (!active || active.resetKey !== resetKey) return;
      const stepped = stepMascotPresenter(
        active.presenter,
        latestDecisionRef.current,
        readNowMs(),
        dwell,
      );
      stateRef.current = {
        resetKey,
        presenter: stepped.state,
        wakeAt: stepped.wakeAt,
      };
      setTick((v) => v + 1);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [currentWakeAt, resetKey, dwell]);

  return stateRef.current.presenter.displayed;
}
