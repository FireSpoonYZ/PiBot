import { useCallback, useEffect, useMemo, useState } from 'react';

export type ChatDensity = 'comfortable' | 'compact';

export const CHAT_DENSITY_STORAGE_KEY = 'pibot-chat-density:v1';
const CHAT_DENSITY_CHANGE_EVENT = `${CHAT_DENSITY_STORAGE_KEY}:change`;

export interface UseChatDensityResult {
  density: ChatDensity;
  setDensity: (next: ChatDensity) => void;
  toggleDensity: () => void;
  dataAttr: { readonly 'data-chat-density': ChatDensity };
}

function normalizeDensity(raw: unknown): ChatDensity {
  return raw === 'compact' ? 'compact' : 'comfortable';
}

export function readStoredChatDensity(): ChatDensity {
  try {
    if (typeof localStorage === 'undefined') return 'comfortable';
    return normalizeDensity(localStorage.getItem(CHAT_DENSITY_STORAGE_KEY));
  } catch {
    return 'comfortable';
  }
}

/**
 * Persists chat transcript density (`'comfortable' | 'compact'`) in `localStorage`
 * and stays synchronized across multiple mounted hooks and browser tabs.
 */
export function useChatDensity(): UseChatDensityResult {
  const [density, setDensityState] = useState<ChatDensity>(readStoredChatDensity);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onCustomChange = (event: Event) => {
      const detail = (event as CustomEvent<ChatDensity>).detail;
      setDensityState(detail === 'compact' || detail === 'comfortable' ? detail : readStoredChatDensity());
    };
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === CHAT_DENSITY_STORAGE_KEY) {
        setDensityState(readStoredChatDensity());
      }
    };
    window.addEventListener(CHAT_DENSITY_CHANGE_EVENT, onCustomChange);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(CHAT_DENSITY_CHANGE_EVENT, onCustomChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setDensity = useCallback((next: ChatDensity) => {
    const normalized = normalizeDensity(next);
    try {
      localStorage.setItem(CHAT_DENSITY_STORAGE_KEY, normalized);
    } catch {
      // Keep the preference in memory when storage is restricted.
    }
    setDensityState(normalized);
    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(new CustomEvent<ChatDensity>(CHAT_DENSITY_CHANGE_EVENT, { detail: normalized }));
      } catch {
        // Local state is already updated.
      }
    }
  }, []);

  const toggleDensity = useCallback(() => {
    setDensity(density === 'compact' ? 'comfortable' : 'compact');
  }, [density, setDensity]);

  const dataAttr = useMemo(
    () => ({ 'data-chat-density': density }) as const,
    [density],
  );

  return {
    density,
    setDensity,
    toggleDensity,
    dataAttr,
  };
}
