import { advancePrimaryHistoryCatchUp, readHistoryEntryId, type PrimaryHistoryCatchUpState } from '../../../web/src/history.ts';

/**
 * Where the last verified history read ended:
 * - `tail`: new Host issued an opaque `primary-history-tail` cursor carrying
 *   afterEntryId + reset epoch + fork lineage + waits digest; re-reading with
 *   it returns only strictly newer entries (even on <200-entry chats or after
 *   large chunked entries) and rejects with INVALID_ARGUMENT on clear/fork/wait
 *   transitions so the caller cleanly falls back to a full read.
 * - `page`: legacy Host fallback (no `tailCursor` in reply); re-reads from the
 *   last non-empty page's cursor and verifies the first returned entry is still
 *   `anchorId` before splicing.
 */
export type PrimaryHistoryTail =
  | {
      key: string;
      mode: 'tail';
      cursor: Record<string, unknown>;
      afterEntryId: number;
    }
  | {
      key: string;
      mode: 'page';
      cursor: Record<string, unknown>;
      anchorId: number;
    };

export function primaryHistoryTailKey(session: string, botId: string): string {
  return JSON.stringify([session, botId]);
}

export function readPrimaryHistoryTailCursor(
  value: unknown,
): { cursor: Record<string, unknown>; afterEntryId: number } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.kind !== 'primary-history-tail') return null;
  const afterEntryId = record.afterEntryId;
  if (typeof afterEntryId !== 'number' || !Number.isSafeInteger(afterEntryId) || afterEntryId < 0) {
    return null;
  }
  return { cursor: record, afterEntryId };
}

/**
 * Append entries returned from a verified `primary-history-tail` continuation
 * onto the cached history. Returns `previous` unchanged when no new entries
 * arrived, or `null` if any returned entry is not strictly newer / strictly
 * ascending (caller must fall back to a full read).
 */
export function appendPrimaryHistoryTail<T>(
  previous: readonly T[],
  added: readonly T[],
  afterEntryId: number,
  idOf: (item: T) => number,
): readonly T[] | null {
  if (added.length === 0) return previous;
  let lastId = afterEntryId;
  for (const item of previous) {
    const id = idOf(item);
    if (id > lastId) return null;
  }
  for (const item of added) {
    const id = idOf(item);
    if (!(id > lastId)) return null;
    lastId = id;
  }
  return [...previous, ...added];
}

/**
 * Legacy Host fallback: splice a fresh last-page read onto the cached history.
 * Everything from `anchorId` onward is replaced; entries before `anchorId` are
 * kept. Returns null when the tail does not start at `anchorId` or the cache no
 * longer contains it, in which case the caller must do a full read.
 */
export function mergePrimaryHistoryTail<T>(
  previous: readonly T[],
  tail: readonly T[],
  anchorId: number,
  idOf: (item: T) => number,
): T[] | null {
  if (tail.length === 0 || idOf(tail[0]!) !== anchorId) return null;
  if (!previous.some((item) => idOf(item) === anchorId)) return null;
  let lastId = -Infinity;
  for (const item of tail) {
    const id = idOf(item);
    if (!(id > lastId)) return null;
    lastId = id;
  }
  const kept = previous.filter((item) => idOf(item) < anchorId);
  return [...kept, ...tail];
}

/**
 * Detects whether cached raw history still contains an unresolved questionnaire
 * wait overlay. When true, the next refresh reads full history so a settled
 * wait presentation on an earlier page is never left stale (covers legacy Hosts
 * and new Hosts behind legacy Relays where live durableWaits is absent).
 */
export function hasPendingWaitOverlay(
  items: readonly { model?: unknown }[],
  hasLiveDurableWaits: boolean,
): boolean {
  for (const item of items) {
    if (!Array.isArray(item?.model)) continue;
    for (const msg of item.model) {
      if (!msg || typeof msg !== 'object') continue;
      const m = msg as {
        role?: unknown;
        toolName?: unknown;
        durableWait?: unknown;
        details?: { presentation?: { kind?: unknown; status?: unknown } };
      };
      if (m.role !== 'toolResult') continue;
      if (m.durableWait === true) return true;
      if (
        !hasLiveDurableWaits &&
        m.toolName === 'ask_user_question' &&
        m.details?.presentation?.kind === 'questionnaire' &&
        m.details.presentation.status === 'pending'
      ) {
        return true;
      }
    }
  }
  return false;
}

export interface LiveEntryBaseline {
  session: string;
  lastEntryId: number | null;
}

/**
 * The Bot directory only carries history-derived fields (lastActivityAt /
 * lastPreview). Token streaming, busy/activity flips, queue or tool updates and
 * reconnect snapshots therefore never justify re-reading every device; only a
 * committed entry (lastEntryId moved within the same session) does. The first
 * frame of a session just records the baseline.
 */
export function trackLiveEntryForDirectory(
  previous: LiveEntryBaseline | null,
  session: string,
  lastEntryId: unknown,
): { baseline: LiveEntryBaseline; changed: boolean } {
  const next = readHistoryEntryId(lastEntryId) ?? null;
  const changed = previous !== null && previous.session === session && previous.lastEntryId !== next;
  return { baseline: { session, lastEntryId: next }, changed };
}

export interface ChatBoardSyncState extends PrimaryHistoryCatchUpState {
  seq: number;
}

/**
 * On-demand refresh trigger for the selected chat's authoritative lastResult.id:
 * - Initial mount / bot switch / reconnect triggers one read via `useBotBoard`
 *   signature change (`seq = 0`), and the first live snapshot only seeds the
 *   baseline (avoiding a duplicate immediate read).
 * - While `busy === true` (turn start, token streaming, tool calls), `seq`
 *   never advances.
 * - When a turn settles (`busy: true -> false`) or `lastEntryId` moves while
 *   idle (coalesced fast turn, clear, background reply), `seq` increments once.
 */
export function advanceChatBoardRefresh(
  previous: ChatBoardSyncState | null,
  key: string,
  live: { busy?: unknown; lastEntryId?: unknown } | null | undefined,
): ChatBoardSyncState {
  const { state, shouldCatchUp } = advancePrimaryHistoryCatchUp(previous, key, live);
  const seq = previous?.key === key ? previous.seq : 0;
  return { ...state, seq: shouldCatchUp ? seq + 1 : seq };
}

/** Stable identity of the active questionnaire set; null when the Host omits it. */
export function durableWaitsSignature(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const keys = value.map((item) => {
    const wait = item as { installationId?: unknown; conversationId?: unknown; requestId?: unknown } | null;
    return JSON.stringify([wait?.installationId ?? null, wait?.conversationId ?? null, wait?.requestId ?? null]);
  });
  keys.sort();
  return JSON.stringify(keys);
}

export const PRIMARY_LIVE_MAX_AUTO_RETRIES = 3;
export const PRIMARY_LIVE_RETRY_BASE_MS = 1_000;
export const PRIMARY_LIVE_STABLE_RESET_MS = 10_000;

const PERMANENT_PRIMARY_LIVE_ERROR_CODES = new Set<string>([
  'BOT_NOT_FOUND',
  'REVOKED',
  'UNAUTHORIZED',
  'CONTROL_UNAUTHORIZED',
  'OAUTH_ACCESS_REVOKED',
  'FORBIDDEN',
  'SCOPE_FORBIDDEN',
  'REPLACED',
  'INVALID_ARGUMENT',
  'UNSUPPORTED_SCHEMA',
  'CONTROL_IDENTITY_MISMATCH',
  'CERTIFICATE_ERROR',
]);

export function isPermanentPrimaryLiveErrorCode(code: string | null | undefined): boolean {
  const trimmed = typeof code === 'string' ? code.trim() : '';
  return trimmed.length > 0 && PERMANENT_PRIMARY_LIVE_ERROR_CODES.has(trimmed);
}

export interface PrimaryLiveRecoveryState {
  attempts: number;
  healthySinceMs: number | null;
  lastFailureAtMs: number | null;
  exhausted: boolean;
}

export function createPrimaryLiveRecoveryState(): PrimaryLiveRecoveryState {
  return {
    attempts: 0,
    healthySinceMs: null,
    lastFailureAtMs: null,
    exhausted: false,
  };
}

/**
 * Records arrival of a healthy live snapshot. Keeps prior retry budget intact
 * until at least `PRIMARY_LIVE_STABLE_RESET_MS` has elapsed since the last
 * failure so a tight `snapshot -> end` loop cannot reset retries indefinitely.
 */
export function onPrimaryLiveSnapshot(
  state: PrimaryLiveRecoveryState,
  nowMs: number,
): PrimaryLiveRecoveryState {
  const healthySinceMs = state.healthySinceMs ?? nowMs;
  const shouldResetBudget =
    state.lastFailureAtMs === null || nowMs - state.lastFailureAtMs >= PRIMARY_LIVE_STABLE_RESET_MS;
  return {
    attempts: shouldResetBudget ? 0 : state.attempts,
    healthySinceMs,
    lastFailureAtMs: shouldResetBudget ? null : state.lastFailureAtMs,
    exhausted: false,
  };
}

/**
 * Transitions recovery state when the live observation stream terminates with
 * an `end` frame (`code` empty/null/undefined) or an error code.
 * Returns `retryDelayMs: null` when automatic retries are disallowed (permanent
 * error) or the bounded retry budget is exhausted.
 */
export function onPrimaryLiveDisconnected(
  state: PrimaryLiveRecoveryState,
  input: { code?: string | null; nowMs: number },
): { state: PrimaryLiveRecoveryState; retryDelayMs: number | null } {
  const { code, nowMs } = input;
  if (isPermanentPrimaryLiveErrorCode(code)) {
    return {
      state: {
        attempts: state.attempts,
        healthySinceMs: null,
        lastFailureAtMs: nowMs,
        exhausted: true,
      },
      retryDelayMs: null,
    };
  }
  const wasStable =
    state.healthySinceMs !== null && nowMs - state.healthySinceMs >= PRIMARY_LIVE_STABLE_RESET_MS;
  const priorAttempts = wasStable ? 0 : state.attempts;
  if (priorAttempts >= PRIMARY_LIVE_MAX_AUTO_RETRIES) {
    return {
      state: {
        attempts: priorAttempts,
        healthySinceMs: null,
        lastFailureAtMs: nowMs,
        exhausted: true,
      },
      retryDelayMs: null,
    };
  }
  const nextAttempts = priorAttempts + 1;
  const retryDelayMs = PRIMARY_LIVE_RETRY_BASE_MS * (2 ** (nextAttempts - 1));
  return {
    state: {
      attempts: nextAttempts,
      healthySinceMs: null,
      lastFailureAtMs: nowMs,
      exhausted: false,
    },
    retryDelayMs,
  };
}
