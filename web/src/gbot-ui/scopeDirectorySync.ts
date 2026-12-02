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
  lastActivityAt: string | null | undefined;
  online?: boolean;
}

const UNSUPPORTED_LIVE_CODES = new Set([
  'CONTROL_UNAVAILABLE',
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
  for (const item of list) {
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
