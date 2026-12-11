import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { nextBotStopTarget, type BotActivity, type BotStopTarget } from './botActivity';

type RequestedStop = { target: BotStopTarget; stop(): void };

export function useBotStopConfirmation(owner: string | null, activity: BotActivity) {
  const current = useRef<BotStopTarget | null>(null);
  const target = nextBotStopTarget(current.current, owner, activity);
  const [pending, setPending] = useState<RequestedStop | null>(null);
  const requested = useRef<RequestedStop | null>(null);
  useLayoutEffect(() => {
    current.current = target;
    setPending(null);
    return () => { current.current = null; requested.current = null; };
  }, [target]);

  const request = useCallback((stop: () => void) => {
    if (!target || target !== current.current) return;
    if (!target.requiresConfirmation) { stop(); return; }
    requested.current = { target, stop };
    setPending(requested.current);
  }, [target]);
  const cancel = () => {
    requested.current = null;
    setPending(null);
  };
  const confirm = () => {
    if (!pending || pending !== requested.current || pending.target !== current.current) return;
    cancel();
    pending.stop();
  };
  return { request, cancel, confirm, open: pending !== null && pending.target === target };
}
