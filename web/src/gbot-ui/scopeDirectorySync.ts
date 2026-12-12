// Pure state-machine & merge helpers for scope-directory live sync and
// device/scope-bound tailCursor detail sync. Zero React/DOM dependencies so
// both web UI (useScopeConversations / Scopes) and Node regression tests execute
// the exact same convergence logic.
import type {
  MessageHistoryCursor,
  ScopeDirectoryEntry,
  ScopeDirectorySnapshotFrame,
  ScopeDirectoryUpdateFrame,
  ScopeInfo,
  ScopeMessageSummary,
} from '../../../host-core/index.js';

export type ScopeLiveMode = 'connecting' | 'live' | 'fallback' | 'revoked';

export interface SourceDirectoryState {
  deviceId: string;
  sequence: number | null;
  entries: Map<string, ScopeDirectoryEntry>;
  deletedScopeIds: Set<string>;
  truncated: boolean;
}

export interface TruncatedCatchUpState {
  dirtyVersion: number;
  syncedVersion: number;
  inFlight: boolean;
  consecutiveFailures: number;
}

export type TruncatedCatchUpFinishResult =
  | { state: TruncatedCatchUpState; applyItems: boolean; action: 'idle' }
  | { state: TruncatedCatchUpState; applyItems: false; action: 'refetch'; fetchVersion: number }
  | { state: TruncatedCatchUpState; applyItems: false; action: 'retry'; retryDelayMs: number };

export interface BoundScopeTailCursor {
  deviceId: string;
  kind: 'history';
  key: string;
  afterLocalId: number;
}

export interface ScopeDetailSyncState {
  deviceId: string;
  scopeId: string;
  revision: number | null;
  loaded: boolean;
  inFlight: boolean;
  tailCursor: BoundScopeTailCursor | null;
  observedLocalId: number | null;
  pendingReset: boolean;
  pendingCatchUp: boolean;
  deleted: boolean;
  liveMode: ScopeLiveMode;
}

export type ScopeDetailSyncAction =
  | { type: 'noop' }
  | { type: 'deleted' }
  | { type: 'reload_history' }
  | { type: 'poll_new' };

export interface MergeableScopeRecord {
  scope: ScopeInfo;
  lastPreview: string;
  /** Message UUID follows the preview; its replica-local cursor stays with the authority. */
  lastMessageId?: string | null;
  lastActivityAt: string | null | undefined;
  online?: boolean;
}

export const WATCH_OPEN_CONCURRENCY = 2;
export const LIVE_RECONNECT_INITIAL_MS = 1_500;
export const LIVE_RECONNECT_MAX_MS = 30_000;

export type ScopeSourceTransportMode = 'connecting' | 'live' | 'fallback' | 'revoked';

/**
 * Explicit discriminated per-source sync state for multi-Host session directory sync:
 * - 'connecting' / 'live' / 'retrying' / 'offline' / 'fallback' structurally carry error: null,
 *   making sticky errors and transient background congestion banners impossible.
 * - 'revoked' / 'error' carry an actionable formatted error string.
 */
export type ScopeSourceSyncState =
  | { status: 'connecting'; transport: 'connecting'; error: null }
  | { status: 'live'; transport: 'live'; error: null }
  | { status: 'retrying'; transport: 'connecting' | 'fallback'; error: null }
  | { status: 'offline'; transport: 'connecting' | 'live' | 'fallback'; error: null }
  | { status: 'fallback'; transport: 'fallback'; error: null }
  | { status: 'revoked'; transport: 'revoked'; error: string }
  | { status: 'error'; transport: 'connecting' | 'live' | 'fallback'; error: string };

export type ScopeWatchFailureOutcome =
  | { state: { status: 'revoked'; transport: 'revoked'; error: string }; action: 'revoked' }
  | { state: { status: 'fallback'; transport: 'fallback'; error: null }; action: 'fallback' }
  | {
      state:
        | { status: 'offline'; transport: 'connecting'; error: null }
        | { status: 'retrying'; transport: 'connecting'; error: null }
        | { status: 'error'; transport: 'connecting'; error: string };
      action: 'reconnect';
    };

export interface WatchOpenGate {
  acquire(start: (release: () => void) => void): () => void;
  readonly inFlight: number;
  readonly pending: number;
  dispose(): void;
}

export interface ScopeWatchObservationHandle {
  ready: Promise<void>;
  close(): Promise<void>;
}

export type ScopeWatchEvent =
  | {
      frame:
        | ScopeDirectorySnapshotFrame
        | ScopeDirectoryUpdateFrame
        | { type: 'end'; reason?: string }
        | { type: string };
    }
  | { error: unknown };

export interface ScopeWatchSourceDescriptor<
  TIdentity extends { kind: string; targetDeviceId: string } = {
    kind: string;
    targetDeviceId: string;
  },
> {
  key: string;
  identity: TIdentity;
  label: string;
  isConnected: () => boolean;
  observe: (onEvent: (event: ScopeWatchEvent) => void) => ScopeWatchObservationHandle;
}

export interface OpenScopeDirectoryWatchGroupOptions<
  TIdentity extends { kind: string; targetDeviceId: string } = {
    kind: string;
    targetDeviceId: string;
  },
> {
  sources: readonly ScopeWatchSourceDescriptor<TIdentity>[];
  states: Map<string, ScopeSourceSyncState>;
  dirs: Map<string, SourceDirectoryState>;
  settledSources: Set<string>;
  isActive?: () => boolean;
  onSnapshotApplied: (
    sourceKey: string,
    nextDir: SourceDirectoryState,
    frame: ScopeDirectorySnapshotFrame,
  ) => void;
  onUpdateApplied: (
    sourceKey: string,
    prevDir: SourceDirectoryState,
    nextDir: SourceDirectoryState,
    addedDeletedIds: string[],
    frame: ScopeDirectoryUpdateFrame,
  ) => void;
  onResetSourceCatchUp?: (sourceKey: string) => void;
  onFallbackTriggered: (sourceKey: string) => void;
  onStateChanged: (change: {
    reconcile: boolean;
    anyOnlineSucceeded: boolean;
    syncFallback: boolean;
  }) => void;
  concurrency?: number;
  initialReconnectMs?: number;
  maxReconnectMs?: number;
  randomFn?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface ScopeDirectoryWatchGroup {
  readonly gate: WatchOpenGate;
  failSource(sourceKey: string, err: unknown): void;
  dispose(): void;
}

const UNSUPPORTED_LIVE_CODES = new Set([
  'NOT_FOUND',
  'INVALID_ARGUMENT',
  'UNSUPPORTED_SCHEMA',
]);

const REVOKED_LIVE_CODES = new Set([
  'REVOKED',
  'UNAUTHORIZED',
  'CONTROL_UNAUTHORIZED',
  'OAUTH_ACCESS_REVOKED',
  'FORBIDDEN',
  'REPLACED',
  'SCOPE_FORBIDDEN',
]);

const PEER_OFFLINE_CODES = new Set([
  'OFFLINE',
  'CONTROL_UNAVAILABLE',
  'DISCONNECTED',
]);

const TRANSIENT_CONGESTION_CODES = new Set([
  'RPC_BUSY',
  'BUSY',
  'TIMEOUT',
  'NOT_CONNECTED',
  'EVENT_STREAM_CLOSED',
  'BACKPRESSURE',
  'TRANSPORT_RESET',
]);

export function errorCodeOf(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code.trim() : '';
}

export function isScopeDirectoryUnsupportedError(err: unknown): boolean {
  return UNSUPPORTED_LIVE_CODES.has(errorCodeOf(err));
}

export function isScopeLiveRevokedError(err: unknown): boolean {
  return REVOKED_LIVE_CODES.has(errorCodeOf(err));
}

export function isScopePeerOfflineError(err: unknown): boolean {
  return PEER_OFFLINE_CODES.has(errorCodeOf(err));
}

export function isScopeTransientCongestionError(err: unknown): boolean {
  return TRANSIENT_CONGESTION_CODES.has(errorCodeOf(err));
}

export function isScopeLocalBusyError(err: unknown): boolean {
  const code = errorCodeOf(err);
  return code === 'RPC_BUSY' || code === 'BUSY';
}

export function formatScopeErrorText(err: unknown): string {
  if (err && typeof err === 'object') {
    const r = err as Record<string, unknown>;
    const code = typeof r.code === 'string' ? r.code.trim() : '';
    let message = typeof r.message === 'string' ? r.message.trim() : '';
    if (code && message.startsWith(`${code}:`)) {
      message = message.slice(code.length + 1).trim();
    }
    if (
      message === code ||
      /^(unconfirmed|not-sent|responded)$/i.test(message) ||
      /^(unconfirmed|not-sent|responded):\s*[A-Z0-9_]+$/i.test(message)
    ) {
      message = '';
    }
    if (code) return message ? code + ': ' + message : code;
    if (message) return message;
  }
  return String(err);
}

export function formatScopeSourceError(label: string, err: unknown): string {
  return label + ': ' + formatScopeErrorText(err);
}

export function prioritizeScopeWatchSources<T extends { identity: { kind: string } }>(
  sources: readonly T[],
): T[] {
  const local: T[] = [];
  const remote: T[] = [];
  for (const source of sources) {
    if (source.identity.kind === 'local') local.push(source);
    else remote.push(source);
  }
  return [...local, ...remote];
}

export function computeScopeReconnectBackoff(
  backoffMs: number,
  randomFn: () => number = Math.random,
  maxMs: number = LIVE_RECONNECT_MAX_MS,
): { delayMs: number; nextBackoffMs: number } {
  const base = Math.min(Math.max(0, backoffMs), maxMs);
  const clampedRandom = Math.min(1, Math.max(0, randomFn()));
  const delayMs = Math.round(base * (0.5 + clampedRandom * 0.5));
  const nextBackoffMs = Math.min(base * 2, maxMs);
  return { delayMs, nextBackoffMs };
}

export function createWatchOpenGate(concurrency: number = WATCH_OPEN_CONCURRENCY): WatchOpenGate {
  const limit = Math.max(1, Math.floor(concurrency));
  let inFlight = 0;
  let disposed = false;
  let pumping = false;
  type QueueEntry = {
    cancelled: boolean;
    released: boolean;
    start: (release: () => void) => void;
    release: () => void;
  };
  const queue: QueueEntry[] = [];

  const pump = (): void => {
    if (pumping || disposed) return;
    pumping = true;
    try {
      while (!disposed && inFlight < limit && queue.length > 0) {
        const entry = queue.shift()!;
        if (entry.cancelled) continue;
        inFlight += 1;
        entry.start(entry.release);
      }
    } finally {
      pumping = false;
    }
  };

  return {
    acquire(start: (release: () => void) => void): () => void {
      if (disposed) return () => {};
      let started = false;
      const entry: QueueEntry = {
        cancelled: false,
        released: false,
        start: (release) => {
          started = true;
          start(release);
        },
        release: () => {
          if (entry.released) return;
          entry.released = true;
          if (!started) {
            entry.cancelled = true;
            return;
          }
          if (inFlight > 0) inFlight -= 1;
          pump();
        },
      };

      if (inFlight < limit && queue.length === 0 && !pumping) {
        inFlight += 1;
        entry.start(entry.release);
      } else {
        queue.push(entry);
        pump();
      }

      return () => {
        if (!started) {
          entry.cancelled = true;
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          return;
        }
        entry.release();
      };
    },
    get inFlight(): number {
      return inFlight;
    },
    get pending(): number {
      return queue.length;
    },
    dispose(): void {
      disposed = true;
      for (const entry of queue) {
        entry.cancelled = true;
      }
      queue.length = 0;
      inFlight = 0;
    },
  };
}

export function createScopeSourceSyncState(): ScopeSourceSyncState {
  return { status: 'connecting', transport: 'connecting', error: null };
}

export function isScopeSourceFallback(state: ScopeSourceSyncState | undefined): boolean {
  return state?.transport === 'fallback';
}

export function isScopeSourceLive(state: ScopeSourceSyncState | undefined): boolean {
  return state?.transport === 'live';
}

export function onScopeSourceWatchOpen(
  prev: ScopeSourceSyncState | undefined,
): ScopeSourceSyncState {
  if (prev?.status === 'error') {
    return { status: 'error', transport: 'connecting', error: prev.error };
  }
  if (prev?.status === 'retrying') {
    return { status: 'retrying', transport: 'connecting', error: null };
  }
  if (prev?.status === 'offline') {
    return { status: 'offline', transport: 'connecting', error: null };
  }
  return { status: 'connecting', transport: 'connecting', error: null };
}

export function onScopeSourceWatchLive(): ScopeSourceSyncState {
  return { status: 'live', transport: 'live', error: null };
}

export function onScopeSourceWatchEnd(
  reason?: string,
): { state: ScopeSourceSyncState; action: 'settled' | 'reconnect' } {
  if (reason === 'retired') {
    return {
      state: { status: 'offline', transport: 'connecting', error: null },
      action: 'settled',
    };
  }
  return {
    state: { status: 'retrying', transport: 'connecting', error: null },
    action: 'reconnect',
  };
}

export function onScopeSourceWatchFailure(
  err: unknown,
  label: string,
): ScopeWatchFailureOutcome {
  if (isScopeLiveRevokedError(err)) {
    return {
      state: {
        status: 'revoked',
        transport: 'revoked',
        error: formatScopeSourceError(label, err),
      },
      action: 'revoked',
    };
  }
  if (isScopeDirectoryUnsupportedError(err)) {
    return {
      state: { status: 'fallback', transport: 'fallback', error: null },
      action: 'fallback',
    };
  }
  if (isScopePeerOfflineError(err)) {
    return {
      state: { status: 'offline', transport: 'connecting', error: null },
      action: 'reconnect',
    };
  }
  if (isScopeTransientCongestionError(err)) {
    return {
      state: { status: 'retrying', transport: 'connecting', error: null },
      action: 'reconnect',
    };
  }
  return {
    state: {
      status: 'error',
      transport: 'connecting',
      error: formatScopeSourceError(label, err),
    },
    action: 'reconnect',
  };
}

export function shouldSuppressScopeReadError(
  err: unknown,
  options: { mode: 'all' | 'fallback'; identityKind?: string },
): boolean {
  if (isScopePeerOfflineError(err)) return true;
  if (isScopeLocalBusyError(err)) return true;
  if (options.mode === 'fallback' && isScopeTransientCongestionError(err)) return true;
  if (options.identityKind === 'local' && isScopeTransientCongestionError(err)) return true;
  return false;
}

export function onScopeSourceReadSuccess(
  prev: ScopeSourceSyncState | undefined,
  historyErrorFormatted: string | null,
): ScopeSourceSyncState {
  const transport: 'connecting' | 'live' | 'fallback' =
    prev?.transport === 'live'
      ? 'live'
      : prev?.transport === 'fallback'
        ? 'fallback'
        : 'connecting';
  if (historyErrorFormatted) {
    return { status: 'error', transport, error: historyErrorFormatted };
  }
  if (transport === 'live') {
    return { status: 'live', transport: 'live', error: null };
  }
  if (transport === 'fallback') {
    return { status: 'fallback', transport: 'fallback', error: null };
  }
  return { status: 'connecting', transport: 'connecting', error: null };
}

export function onScopeSourceReadFailure(
  prev: ScopeSourceSyncState | undefined,
  err: unknown,
  options: { label: string; mode: 'all' | 'fallback'; identityKind?: string },
): ScopeSourceSyncState {
  if (isScopeLiveRevokedError(err)) {
    return {
      status: 'revoked',
      transport: 'revoked',
      error: formatScopeSourceError(options.label, err),
    };
  }
  const transport: 'connecting' | 'live' | 'fallback' =
    prev?.transport === 'live'
      ? 'live'
      : prev?.transport === 'fallback'
        ? 'fallback'
        : 'connecting';
  if (isScopePeerOfflineError(err)) {
    return { status: 'offline', transport, error: null };
  }
  if (shouldSuppressScopeReadError(err, options)) {
    if (transport === 'live') {
      return { status: 'live', transport: 'live', error: null };
    }
    return { status: 'retrying', transport, error: null };
  }
  return {
    status: 'error',
    transport,
    error: formatScopeSourceError(options.label, err),
  };
}

export function deriveOnlineScopeError<T>(
  onlineSources: readonly T[],
  keyOf: (source: T) => string,
  states: ReadonlyMap<string, ScopeSourceSyncState>,
): string | null {
  for (const source of onlineSources) {
    const err = states.get(keyOf(source))?.error ?? null;
    if (err) return err;
  }
  return null;
}

export function openScopeDirectoryWatchGroup<
  TIdentity extends { kind: string; targetDeviceId: string },
>(options: OpenScopeDirectoryWatchGroupOptions<TIdentity>): ScopeDirectoryWatchGroup {
  const {
    sources,
    states,
    dirs,
    settledSources,
    isActive = () => true,
    onSnapshotApplied,
    onUpdateApplied,
    onResetSourceCatchUp,
    onFallbackTriggered,
    onStateChanged,
    concurrency = WATCH_OPEN_CONCURRENCY,
    initialReconnectMs = LIVE_RECONNECT_INITIAL_MS,
    maxReconnectMs = LIVE_RECONNECT_MAX_MS,
    randomFn = Math.random,
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (timer) => clearTimeout(timer),
  } = options;

  const gate = createWatchOpenGate(concurrency);
  const prioritized = prioritizeScopeWatchSources(sources);
  const cleanups: Array<() => void> = [];
  const failHandlers = new Map<string, (err: unknown) => void>();
  let disposed = false;

  const checkActive = (): boolean => !disposed && isActive();

  for (const source of prioritized) {
    const sk = source.key;
    const deviceId = source.identity.targetDeviceId;
    states.set(sk, createScopeSourceSyncState());
    dirs.set(sk, createSourceDirectoryState(deviceId));
  }

  for (const source of prioritized) {
    const sk = source.key;
    const deviceId = source.identity.targetDeviceId;
    let handle: ScopeWatchObservationHandle | null = null;
    let cancelOpen: (() => void) | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = initialReconnectMs;
    let sourceDisposed = false;
    let attemptId = 0;

    const closeHandle = (): void => {
      attemptId += 1;
      const cancel = cancelOpen;
      cancelOpen = null;
      if (cancel) cancel();
      const current = handle;
      handle = null;
      if (current) void current.close().catch(() => {});
    };

    const clearReconnect = (): void => {
      if (reconnectTimer !== null) {
        clearTimeoutFn(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = (): void => {
      if (!checkActive() || sourceDisposed || !source.isConnected()) return;
      if (reconnectTimer !== null) return;
      const next = computeScopeReconnectBackoff(backoffMs, randomFn, maxReconnectMs);
      backoffMs = next.nextBackoffMs;
      reconnectTimer = setTimeoutFn(() => {
        reconnectTimer = null;
        if (checkActive() && !sourceDisposed && source.isConnected()) {
          openWatch();
        }
      }, next.delayMs);
    };

    const handleFailure = (err: unknown): void => {
      if (!checkActive() || sourceDisposed) return;
      closeHandle();
      onResetSourceCatchUp?.(sk);
      const prevState = states.get(sk);
      const outcome = onScopeSourceWatchFailure(err, source.label);
      states.set(sk, outcome.state);
      if (outcome.action === 'revoked') {
        settledSources.add(sk);
        onStateChanged({
          reconcile: true,
          anyOnlineSucceeded: false,
          syncFallback: true,
        });
        return;
      }
      if (outcome.action === 'fallback') {
        onStateChanged({
          reconcile: Boolean(prevState?.error),
          anyOnlineSucceeded: false,
          syncFallback: true,
        });
        onFallbackTriggered(sk);
        return;
      }
      settledSources.add(sk);
      onStateChanged({
        reconcile: true,
        anyOnlineSucceeded: false,
        syncFallback: true,
      });
      scheduleReconnect();
    };

    const openWatch = (): void => {
      if (!checkActive() || sourceDisposed || !source.isConnected()) return;
      closeHandle();
      onResetSourceCatchUp?.(sk);
      states.set(sk, onScopeSourceWatchOpen(states.get(sk)));
      const myAttempt = ++attemptId;

      const cancel = gate.acquire((releasePermit) => {
        if (
          !checkActive() ||
          sourceDisposed ||
          myAttempt !== attemptId ||
          !source.isConnected()
        ) {
          releasePermit();
          return;
        }

        const onEvent = (ev: ScopeWatchEvent): void => {
          releasePermit();
          if (!checkActive() || sourceDisposed || myAttempt !== attemptId) {
            return;
          }
          if ('error' in ev) {
            handleFailure(ev.error);
            return;
          }
          const frame = ev.frame;
          if (frame.type === 'end') {
            closeHandle();
            onResetSourceCatchUp?.(sk);
            const prevState = states.get(sk);
            const ended = onScopeSourceWatchEnd(
              (frame as { type: 'end'; reason?: string }).reason,
            );
            states.set(sk, ended.state);
            if (ended.action === 'settled') {
              settledSources.add(sk);
              onStateChanged({
                reconcile: true,
                anyOnlineSucceeded: false,
                syncFallback: true,
              });
              return;
            }
            onStateChanged({
              reconcile: Boolean(prevState?.error),
              anyOnlineSucceeded: false,
              syncFallback: true,
            });
            scheduleReconnect();
            return;
          }
          if (frame.type === 'scope-snapshot') {
            const snapFrame = frame as ScopeDirectorySnapshotFrame;
            backoffMs = initialReconnectMs;
            const prevDir = dirs.get(sk) ?? createSourceDirectoryState(deviceId);
            const applied = applyScopeDirectorySnapshot(prevDir, snapFrame);
            if (!applied.ok) {
              closeHandle();
              onResetSourceCatchUp?.(sk);
              const prevState = states.get(sk);
              states.set(sk, { status: 'retrying', transport: 'connecting', error: null });
              onStateChanged({
                reconcile: Boolean(prevState?.error),
                anyOnlineSucceeded: false,
                syncFallback: true,
              });
              scheduleReconnect();
              return;
            }
            dirs.set(sk, applied.next);
            states.set(sk, onScopeSourceWatchLive());
            settledSources.add(sk);
            onSnapshotApplied(sk, applied.next, snapFrame);
            return;
          }
          if (frame.type === 'scope-update') {
            const updFrame = frame as ScopeDirectoryUpdateFrame;
            const prevDir = dirs.get(sk);
            if (!prevDir) {
              closeHandle();
              onResetSourceCatchUp?.(sk);
              const prevState = states.get(sk);
              states.set(sk, { status: 'retrying', transport: 'connecting', error: null });
              onStateChanged({
                reconcile: Boolean(prevState?.error),
                anyOnlineSucceeded: false,
                syncFallback: true,
              });
              scheduleReconnect();
              return;
            }
            const applied = applyScopeDirectoryUpdate(prevDir, updFrame);
            if (!applied.ok) {
              closeHandle();
              onResetSourceCatchUp?.(sk);
              const prevState = states.get(sk);
              states.set(sk, { status: 'retrying', transport: 'connecting', error: null });
              onStateChanged({
                reconcile: Boolean(prevState?.error),
                anyOnlineSucceeded: false,
                syncFallback: true,
              });
              scheduleReconnect();
              return;
            }
            dirs.set(sk, applied.next);
            onUpdateApplied(sk, prevDir, applied.next, applied.addedDeletedIds, updFrame);
          }
        };

        let observed: ScopeWatchObservationHandle;
        try {
          observed = source.observe(onEvent);
        } catch (err) {
          releasePermit();
          if (myAttempt === attemptId) handleFailure(err);
          return;
        }

        if (!checkActive() || sourceDisposed || myAttempt !== attemptId) {
          releasePermit();
          void observed.close().catch(() => {});
          return;
        }

        handle = observed;
        void observed.ready.then(
          () => {
            releasePermit();
          },
          (err) => {
            releasePermit();
            if (myAttempt === attemptId && handle === observed) {
              handleFailure(err);
            }
          },
        );
      });

      if (myAttempt === attemptId && !disposed && !sourceDisposed) {
        cancelOpen = cancel;
      }
    };

    failHandlers.set(sk, handleFailure);
    openWatch();
    cleanups.push(() => {
      sourceDisposed = true;
      clearReconnect();
      closeHandle();
    });
  }

  return {
    get gate(): WatchOpenGate {
      return gate;
    },
    failSource(sourceKey: string, err: unknown): void {
      failHandlers.get(sourceKey)?.(err);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      gate.dispose();
      for (const cleanup of cleanups) cleanup();
      cleanups.length = 0;
      failHandlers.clear();
    },
  };
}

export function isScopeDeletedInfo(info: ScopeInfo): boolean {
  const raw = (info.scope as { deletedAt?: unknown }).deletedAt;
  return typeof raw === 'string' && raw.trim().length > 0;
}

export function hasScopeSummary(info: ScopeInfo): info is ScopeInfo & { summary: ScopeMessageSummary } {
  const summary = (info as { summary?: unknown }).summary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return false;
  const s = summary as Record<string, unknown>;
  return (
    typeof s.lastLocalId === 'number' &&
    Number.isSafeInteger(s.lastLocalId) &&
    s.lastLocalId >= 0 &&
    typeof s.lastPreview === 'string' &&
    typeof s.previewTruncated === 'boolean' &&
    (s.lastMessageId === null || typeof s.lastMessageId === 'string') &&
    (s.lastActivityAt === null || typeof s.lastActivityAt === 'string')
  );
}

export function scopeInfoFromDirectoryEntry(entry: ScopeDirectoryEntry): ScopeInfo {
  return {
    scope: entry.scope,
    authorityDeviceId: entry.authorityDeviceId,
    isAuthority: entry.isAuthority,
    delivery: null,
    summary: entry.summary,
  };
}

export function createSourceDirectoryState(deviceId: string): SourceDirectoryState {
  return {
    deviceId,
    sequence: null,
    entries: new Map(),
    deletedScopeIds: new Set(),
    truncated: false,
  };
}

export function createTruncatedCatchUpState(): TruncatedCatchUpState {
  return {
    dirtyVersion: 0,
    syncedVersion: 0,
    inFlight: false,
    consecutiveFailures: 0,
  };
}

export function resetTruncatedCatchUpState(): TruncatedCatchUpState {
  return createTruncatedCatchUpState();
}

export function onTruncatedSourceDirty(
  state: TruncatedCatchUpState,
): { state: TruncatedCatchUpState; startFetch: boolean; fetchVersion: number } {
  const nextDirty = state.dirtyVersion + 1;
  if (state.inFlight) {
    return {
      state: { ...state, dirtyVersion: nextDirty, consecutiveFailures: 0 },
      startFetch: false,
      fetchVersion: nextDirty,
    };
  }
  return {
    state: {
      ...state,
      dirtyVersion: nextDirty,
      inFlight: true,
      consecutiveFailures: 0,
    },
    startFetch: true,
    fetchVersion: nextDirty,
  };
}

export function onTruncatedCatchUpRetryStart(
  state: TruncatedCatchUpState,
): { state: TruncatedCatchUpState; startFetch: boolean; fetchVersion: number } {
  if (state.inFlight || state.dirtyVersion <= state.syncedVersion) {
    return { state, startFetch: false, fetchVersion: state.dirtyVersion };
  }
  return {
    state: { ...state, inFlight: true },
    startFetch: true,
    fetchVersion: state.dirtyVersion,
  };
}

export function onTruncatedCatchUpFinished(
  state: TruncatedCatchUpState,
  result: {
    fetchedVersion: number;
    ok: boolean;
    stillTruncated: boolean;
    initialRetryMs?: number;
    maxRetryMs?: number;
  },
): TruncatedCatchUpFinishResult {
  if (!result.stillTruncated) {
    return {
      state: createTruncatedCatchUpState(),
      applyItems: false,
      action: 'idle',
    };
  }
  if (!result.ok) {
    const failures = state.consecutiveFailures + 1;
    const base = result.initialRetryMs ?? 1500;
    const cap = result.maxRetryMs ?? 15000;
    const retryDelayMs = Math.min(base * 2 ** (failures - 1), cap);
    return {
      state: {
        ...state,
        inFlight: false,
        consecutiveFailures: failures,
      },
      applyItems: false,
      action: 'retry',
      retryDelayMs,
    };
  }
  if (result.fetchedVersion < state.dirtyVersion) {
    // A newer live frame arrived while pagination was in-flight: do not overwrite
    // newer state with stale pages; immediately coalesce one follow-up refetch.
    return {
      state: {
        ...state,
        inFlight: true,
        consecutiveFailures: 0,
      },
      applyItems: false,
      action: 'refetch',
      fetchVersion: state.dirtyVersion,
    };
  }
  return {
    state: {
      ...state,
      syncedVersion: Math.max(state.syncedVersion, result.fetchedVersion),
      inFlight: false,
      consecutiveFailures: 0,
    },
    applyItems: true,
    action: 'idle',
  };
}

/**
 * Overlay a truncated live scope-snapshot / scope-update frame onto the source's
 * already-loaded full item list without dropping rooms outside the 200-item prefix.
 * Entries in removedScopeIds are preserved until paginated catch-up settles because
 * an item leaving the prefix may simply have shifted past slot #200.
 */
export function applyTruncatedDirectoryFrameToItems<T extends { scope: ScopeInfo }>(
  existingItems: readonly T[],
  frame: ScopeDirectorySnapshotFrame | ScopeDirectoryUpdateFrame,
  options: {
    kind?: 'room' | 'dm';
    deletedScopeIds: ReadonlySet<string>;
    toItem: (entry: ScopeDirectoryEntry) => T;
  },
): T[] {
  const byId = new Map<string, T>();
  for (const item of existingItems) {
    const sid = item.scope.scope.scopeId;
    if (options.deletedScopeIds.has(sid) || isScopeDeletedInfo(item.scope)) continue;
    if (options.kind && item.scope.scope.kind !== options.kind) continue;
    byId.set(sid, item);
  }
  for (const sid of frame.deletedScopeIds) {
    byId.delete(sid);
  }
  const entries = frame.type === 'scope-snapshot' ? frame.items : frame.upsert;
  for (const entry of entries) {
    const sid = entry.scope.scopeId;
    if (options.deletedScopeIds.has(sid) || frame.deletedScopeIds.includes(sid)) continue;
    if (options.kind && entry.scope.kind !== options.kind) continue;
    byId.set(sid, options.toItem(entry));
  }
  return [...byId.values()];
}

export function applyScopeDirectorySnapshot(
  state: SourceDirectoryState,
  frame: ScopeDirectorySnapshotFrame,
): { ok: true; next: SourceDirectoryState; addedDeletedIds: string[] } | { ok: false; reason: 'device_mismatch' } {
  if (frame.deviceId !== state.deviceId) {
    return { ok: false, reason: 'device_mismatch' };
  }
  const entries = new Map<string, ScopeDirectoryEntry>();
  for (const item of frame.items) {
    entries.set(item.scope.scopeId, item);
  }
  const deletedScopeIds = new Set<string>(frame.deletedScopeIds);
  const addedDeletedIds: string[] = [];
  for (const sid of deletedScopeIds) {
    if (!state.deletedScopeIds.has(sid)) addedDeletedIds.push(sid);
  }
  // If a previously authoritative active scope vanished from a non-truncated
  // snapshot, treat it as deleted even if tombstone list was capped.
  if (!frame.truncated) {
    for (const [sid, prevEntry] of state.entries) {
      if (
        !entries.has(sid) &&
        (prevEntry.isAuthority || prevEntry.authorityDeviceId === state.deviceId) &&
        !deletedScopeIds.has(sid)
      ) {
        deletedScopeIds.add(sid);
        if (!state.deletedScopeIds.has(sid)) addedDeletedIds.push(sid);
      }
    }
  }
  return {
    ok: true,
    next: {
      deviceId: state.deviceId,
      sequence: frame.sequence,
      entries,
      deletedScopeIds,
      truncated: frame.truncated,
    },
    addedDeletedIds,
  };
}

export function applyScopeDirectoryUpdate(
  state: SourceDirectoryState,
  frame: ScopeDirectoryUpdateFrame,
):
  | { ok: true; next: SourceDirectoryState; addedDeletedIds: string[] }
  | { ok: false; reason: 'device_mismatch' | 'sequence_gap' } {
  if (frame.deviceId !== state.deviceId) {
    return { ok: false, reason: 'device_mismatch' };
  }
  if (
    state.sequence === null ||
    frame.baseSequence !== state.sequence ||
    frame.sequence <= state.sequence
  ) {
    return { ok: false, reason: 'sequence_gap' };
  }
  const entries = new Map(state.entries);
  const deletedScopeIds = new Set(state.deletedScopeIds);
  const addedDeletedIds: string[] = [];

  for (const sid of frame.removedScopeIds) {
    entries.delete(sid);
  }
  for (const sid of frame.deletedScopeIds) {
    entries.delete(sid);
    if (!deletedScopeIds.has(sid)) addedDeletedIds.push(sid);
    deletedScopeIds.add(sid);
  }
  for (const entry of frame.upsert) {
    const sid = entry.scope.scopeId;
    deletedScopeIds.delete(sid);
    entries.set(sid, entry);
  }
  return {
    ok: true,
    next: {
      deviceId: state.deviceId,
      sequence: frame.sequence,
      entries,
      deletedScopeIds,
      truncated: frame.truncated !== undefined ? frame.truncated : state.truncated,
    },
    addedDeletedIds,
  };
}

function activityTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Multi-Host / offline-replica merge for the scope directory:
 * - Deleted tombstones always win and suppress lagging/offline replicas.
 * - Metadata (revision, title, members, api/authority) chooses higher
 *   scope.revision first, then isAuthority, then online status, then input order.
 * - Because scope.revision is NOT a message cursor, message preview/activity
 *   takes the strictly fresher valid lastActivityAt across active replicas (or
 *   fills unknown preview/activity when the metadata winner has none yet).
 */
export function mergeScopeDirectoryRecords<T extends MergeableScopeRecord>(
  list: readonly T[],
  deletedScopeIds?: ReadonlySet<string>,
): T[] {
  const merged = new Map<string, T>();
  for (const record of list) {
    const item = record.lastMessageId === undefined && record.scope.summary
      ? { ...record, lastMessageId: record.scope.summary.lastMessageId } : record;
    const scopeId = item.scope.scope.scopeId;
    if (isScopeDeletedInfo(item.scope) || deletedScopeIds?.has(scopeId)) {
      merged.delete(scopeId);
      continue;
    }
    const existing = merged.get(scopeId);
    if (!existing) {
      merged.set(scopeId, item);
      continue;
    }
    const itemRev = item.scope.scope.revision ?? 0;
    const existingRev = existing.scope.scope.revision ?? 0;
    const itemOnline = item.online !== false;
    const existingOnline = existing.online !== false;
    const itemWinsMetadata =
      itemRev > existingRev ||
      (itemRev === existingRev && item.scope.isAuthority && !existing.scope.isAuthority) ||
      (itemRev === existingRev &&
        item.scope.isAuthority === existing.scope.isAuthority &&
        itemOnline &&
        !existingOnline);

    const metaWinner = itemWinsMetadata ? item : existing;
    const other = itemWinsMetadata ? existing : item;

    const winnerMs = activityTimestampMs(metaWinner.lastActivityAt);
    const otherMs = activityTimestampMs(other.lastActivityAt);
    const winnerUnknown = metaWinner.lastActivityAt === undefined;
    const otherHasActivity = other.lastActivityAt !== undefined && otherMs > 0;
    const takeOtherPreview =
      (winnerUnknown && other.lastActivityAt !== undefined) ||
      (otherHasActivity && otherMs > winnerMs);

    if (takeOtherPreview) {
      merged.set(scopeId, {
        ...metaWinner,
        lastPreview: other.lastPreview,
        lastMessageId: other.lastMessageId ?? null,
        lastActivityAt: other.lastActivityAt,
      });
    } else {
      merged.set(scopeId, metaWinner);
    }
  }
  return [...merged.values()].sort((a, b) => {
    const at = activityTimestampMs(a.lastActivityAt);
    const bt = activityTimestampMs(b.lastActivityAt);
    return bt - at;
  });
}

// ---- Detail view (Scopes.tsx) device/scope-bound tailCursor state machine ----

export function isBoundScopeTailCursor(
  cursor: MessageHistoryCursor | null | undefined,
  deviceId: string,
  scopeId: string,
): cursor is BoundScopeTailCursor {
  if (!cursor || typeof cursor !== 'object') return false;
  return (
    cursor.kind === 'history' &&
    cursor.deviceId === deviceId &&
    cursor.key === scopeId &&
    typeof cursor.afterLocalId === 'number' &&
    Number.isSafeInteger(cursor.afterLocalId) &&
    cursor.afterLocalId >= 0
  );
}

export function createScopeDetailSyncState(
  deviceId: string,
  scopeId: string,
  revision: number | null = null,
): ScopeDetailSyncState {
  return {
    deviceId,
    scopeId,
    revision,
    loaded: false,
    inFlight: false,
    tailCursor: null,
    observedLocalId: null,
    pendingReset: false,
    pendingCatchUp: false,
    deleted: false,
    liveMode: 'connecting',
  };
}

export function onScopeDetailLiveMode(
  state: ScopeDetailSyncState,
  liveMode: ScopeLiveMode,
): ScopeDetailSyncState {
  if (state.liveMode === liveMode) return state;
  return { ...state, liveMode };
}

export function shouldPollScopeDetailLegacy(state: ScopeDetailSyncState): boolean {
  return state.liveMode === 'fallback' && !state.deleted;
}

export function onScopeDetailReadStarted(state: ScopeDetailSyncState): ScopeDetailSyncState {
  return {
    ...state,
    inFlight: true,
    pendingReset: false,
    pendingCatchUp: false,
  };
}

export function onScopeDetailHint(
  state: ScopeDetailSyncState,
  hint: {
    deleted?: boolean;
    summary?: ScopeMessageSummary | null;
    revision?: number | null;
  },
): { state: ScopeDetailSyncState; action: ScopeDetailSyncAction } {
  if (state.deleted) {
    return { state, action: { type: 'noop' } };
  }
  if (hint.deleted) {
    return {
      state: {
        ...state,
        deleted: true,
        pendingReset: false,
        pendingCatchUp: false,
      },
      action: { type: 'deleted' },
    };
  }
  const nextRevision = hint.revision !== undefined ? hint.revision : state.revision;
  if (!hint.summary) {
    return {
      state: nextRevision === state.revision ? state : { ...state, revision: nextRevision },
      action: { type: 'noop' },
    };
  }

  const nextLocalId = hint.summary.lastLocalId;
  const currentLocalId = state.tailCursor ? state.tailCursor.afterLocalId : 0;
  const baseState: ScopeDetailSyncState = {
    ...state,
    revision: nextRevision,
    observedLocalId: nextLocalId,
  };

  if (!state.loaded) {
    if (state.inFlight) {
      // Initial load is running; onScopeDetailReadFinished will compare against
      // observedLocalId and catch up only if the read missed newer messages.
      return { state: baseState, action: { type: 'noop' } };
    }
    if (nextLocalId === 0) {
      return {
        state: { ...baseState, loaded: true, tailCursor: null },
        action: { type: 'noop' },
      };
    }
    return { state: baseState, action: { type: 'reload_history' } };
  }

  if (nextLocalId === currentLocalId) {
    // Metadata-only update or reconnect with unchanged message watermark:
    // never pull message bodies.
    return { state: baseState, action: { type: 'noop' } };
  }

  if (nextLocalId < currentLocalId) {
    // Local watermark rewound (e.g., store replaced/reset): reload history cleanly.
    if (state.inFlight) {
      return {
        state: { ...baseState, pendingReset: true, pendingCatchUp: false },
        action: { type: 'noop' },
      };
    }
    return { state: baseState, action: { type: 'reload_history' } };
  }

  // nextLocalId > currentLocalId (covers both normal new messages and empty room's
  // first message where currentLocalId === 0 and nextLocalId >= 1).
  if (state.inFlight) {
    return {
      state: { ...baseState, pendingCatchUp: true },
      action: { type: 'noop' },
    };
  }
  return { state: baseState, action: { type: 'poll_new' } };
}

export function onScopeDetailReadFinished(
  state: ScopeDetailSyncState,
  result: {
    ok: boolean;
    tailCursor: MessageHistoryCursor | null;
    invalidCursor?: boolean;
    deleted?: boolean;
  },
): { state: ScopeDetailSyncState; action: ScopeDetailSyncAction } {
  if (result.deleted) {
    return {
      state: {
        ...state,
        inFlight: false,
        deleted: true,
        pendingReset: false,
        pendingCatchUp: false,
      },
      action: { type: 'deleted' },
    };
  }
  if (result.invalidCursor) {
    return {
      state: {
        ...state,
        inFlight: false,
        loaded: false,
        tailCursor: null,
        pendingReset: false,
        pendingCatchUp: false,
      },
      action: { type: 'reload_history' },
    };
  }
  if (!result.ok) {
    return {
      state: { ...state, inFlight: false },
      action: { type: 'noop' },
    };
  }

  const nextTail = isBoundScopeTailCursor(result.tailCursor, state.deviceId, state.scopeId)
    ? result.tailCursor
    : null;
  const effectiveLocalId = nextTail ? nextTail.afterLocalId : 0;
  const settled: ScopeDetailSyncState = {
    ...state,
    inFlight: false,
    loaded: true,
    tailCursor: nextTail,
    observedLocalId: state.pendingReset
      ? state.observedLocalId
      : state.observedLocalId !== null
        ? Math.max(state.observedLocalId, effectiveLocalId)
        : effectiveLocalId,
    pendingReset: false,
    pendingCatchUp: false,
  };

  if (state.pendingReset) {
    return { state: settled, action: { type: 'reload_history' } };
  }
  if (state.observedLocalId !== null && state.observedLocalId > effectiveLocalId) {
    return { state: settled, action: { type: 'poll_new' } };
  }
  if (state.pendingCatchUp && state.observedLocalId === null) {
    return { state: settled, action: { type: 'poll_new' } };
  }
  return { state: settled, action: { type: 'noop' } };
}
