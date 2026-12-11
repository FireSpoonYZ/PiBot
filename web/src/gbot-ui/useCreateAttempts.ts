import { useCallback, useState } from 'react';

/** Form unmounts and reconnects keep the original attempt, never in another owner's slot. */
export function useCreateAttempts<T>() {
  const [attempts, setAttempts] = useState(() => new Map<string, T>());
  const setAttempt = useCallback((owner: string, attempt: T | null, expected?: T) => {
    setAttempts(previous => {
      if (expected !== undefined && previous.get(owner) !== expected) return previous;
      const next = new Map(previous);
      if (attempt === null) next.delete(owner);
      else next.set(owner, attempt);
      return next;
    });
  }, []);
  return [attempts, setAttempt] as const;
}
