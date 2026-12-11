import { changeCreateBotAttempt, type CreateBotOwner } from '../hub/createBotAttempt';
import type { CreateBotAttempt } from '../screens/types';
import { useCallback, useEffect, useState } from 'react';

/** Form unmounts and reconnects keep the original attempt, never in another owner's slot. */
export function useCreateAttempts<T>() {
  const [attempts, setAttempts] = useState(() => new Map<string, T>());
  const setAttempt = useCallback((owner: string, attempt: T | null, expected?: (current: T | undefined) => boolean) => {
    setAttempts(previous => {
      if (expected && !expected(previous.get(owner))) return previous;
      const next = new Map(previous);
      if (attempt === null) next.delete(owner);
      else next.set(owner, attempt);
      return next;
    });
  }, []);
  return [attempts, setAttempt] as const;
}

/** Same-window completion can outlive the form; storage events also cover another window. */
export function useCreateBotAttempts() {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const refresh = () => setRevision(n => n + 1);
    window.addEventListener('pibot:create-attempt', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener('pibot:create-attempt', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);
  return [revision, commitAttempt] as const;
}

function commitAttempt(owner: CreateBotOwner, expected: string | null, next: CreateBotAttempt | null) {
  const changed = changeCreateBotAttempt(owner, expected, next, localStorage);
  if (changed) window.dispatchEvent(new Event('pibot:create-attempt'));
  return changed;
}
