// Upgrade compatibility only. Older clients still sync pin keys via reading-sync.
// Never share local group names, membership, or manual ordering on this channel.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useText } from '../ui';
import { normalizePartitionKey } from './scopeCache';

const STORAGE_KEY_PREFIX = 'gbot-chat-pins:v1:';

export interface LegacyPins {
  pinnedKeys: string[];
  applySyncedPins: (keys: string[]) => void;
  removePin: (key: string) => void;
  error: string | null;
}

function storageKeyForScope(scope: string): string {
  return `${STORAGE_KEY_PREFIX}${scope}`;
}

function normalizePinKey(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function normalizePinKeys(input: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    const key = normalizePinKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

type PinTextFn = (zh: string, en: string) => string;

function defaultPinText(zh: string, en: string): string {
  const lang = typeof document !== 'undefined' && document.documentElement.lang
    ? document.documentElement.lang
    : (typeof navigator !== 'undefined' ? navigator.language : 'zh');
  return lang.toLowerCase().startsWith('zh') ? zh : en;
}

function formatStorageError(action: string, error: unknown, t: PinTextFn): string {
  const detail =
    error instanceof Error && error.message ? error.message : String(error ?? 'unknown error');
  return `${action}${t('：', ': ')}${detail}`;
}

// 内存态按分区缓存：当 localStorage 不可用或写入配额失败时，不丢失已有的顺序。
const memoryByScope = new Map<string, string[]>();
const dirtyMemoryScopes = new Set<string>();
const errorByScope = new Map<string, string>();

interface ScopedPinState {
  scope: string;
  keys: string[];
  error: string | null;
}

function readScopePins(scope: string, t: PinTextFn = defaultPinText): ScopedPinState {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      const fallback = memoryByScope.get(scope) ?? [];
      const err = t('本地存储不可用 (localStorage unavailable)', 'Local storage unavailable');
      errorByScope.set(scope, err);
      return { scope, keys: [...fallback], error: err };
    }
    const raw = window.localStorage.getItem(storageKeyForScope(scope));
    if (dirtyMemoryScopes.has(scope) && memoryByScope.has(scope)) {
      return {
        scope,
        keys: [...memoryByScope.get(scope)!],
        error: errorByScope.get(scope) ?? null,
      };
    }
    if (raw === null) {
      memoryByScope.set(scope, []);
      errorByScope.delete(scope);
      return { scope, keys: [], error: null };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      const fallback = memoryByScope.get(scope) ?? [];
      const err = t('读取旧版置顶状态失败：存储数据格式无效', 'Failed to read pins: invalid stored data format');
      errorByScope.set(scope, err);
      return { scope, keys: [...fallback], error: err };
    }
    const keys = normalizePinKeys(parsed);
    memoryByScope.set(scope, keys);
    errorByScope.delete(scope);
    return { scope, keys, error: null };
  } catch (err) {
    const fallback = memoryByScope.get(scope) ?? [];
    const message = formatStorageError(t('读取旧版置顶状态失败', 'Failed to read pins'), err, t);
    errorByScope.set(scope, message);
    return { scope, keys: [...fallback], error: message };
  }
}

function writeScopePins(scope: string, keys: readonly string[], t: PinTextFn = defaultPinText): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return t('本地存储不可用 (localStorage unavailable)', 'Local storage unavailable');
    }
    window.localStorage.setItem(storageKeyForScope(scope), JSON.stringify(keys));
    return null;
  } catch (err) {
    return formatStorageError(t('保存旧版置顶状态失败', 'Failed to save pins'), err, t);
  }
}

export function useLegacyPins(storageScope: string): LegacyPins {
  const t = useText();
  const tRef = useRef<PinTextFn>(t);
  tRef.current = t;
  const scope = useMemo(() => normalizePartitionKey(storageScope), [storageScope]);
  const [state, setState] = useState<ScopedPinState>(() => readScopePins(scope, tRef.current));

  // 分区切换时当拍同步按新分区读取，不经过写 effect，杜绝把旧分区状态写进新分区。
  const activeState = useMemo<ScopedPinState>(
    () => (state.scope === scope ? state : readScopePins(scope, tRef.current)),
    [state, scope],
  );
  const activeRef = useRef<ScopedPinState>(activeState);
  activeRef.current = activeState;

  useEffect(() => {
    if (state.scope !== scope) {
      setState(readScopePins(scope, tRef.current));
    }
  }, [scope, state.scope]);

  const applyMutation = useCallback((computeNext: (currentKeys: string[]) => string[]) => {
    const current = activeRef.current;
    if (current.scope !== scope) return;
    const targetScope = current.scope;
    const nextKeys = normalizePinKeys(computeNext(current.keys));
    if (sameKeys(current.keys, nextKeys) && current.error === null) {
      return;
    }
    memoryByScope.set(targetScope, nextKeys);
    const writeError = writeScopePins(targetScope, nextKeys, tRef.current);
    if (writeError !== null) {
      dirtyMemoryScopes.add(targetScope);
      errorByScope.set(targetScope, writeError);
    } else {
      dirtyMemoryScopes.delete(targetScope);
      errorByScope.delete(targetScope);
    }
    const nextState: ScopedPinState = {
      scope: targetScope,
      keys: nextKeys,
      error: writeError,
    };
    activeRef.current = nextState;
    setState(nextState);
  }, [scope]);

  const applySyncedPins = useCallback((keys: string[]) => applyMutation(() => keys), [applyMutation]);

  const removePin = useCallback(
    (key: string): void => {
      const normalized = normalizePinKey(key);
      if (!normalized) return;
      applyMutation((prev) =>
        prev.includes(normalized) ? prev.filter((item) => item !== normalized) : prev,
      );
    },
    [applyMutation],
  );

  return {
    pinnedKeys: activeState.keys,
    removePin,
    applySyncedPins,
    error: activeState.error,
  };
}
