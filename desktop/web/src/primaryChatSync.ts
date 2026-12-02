// Pure helpers for the desktop primary chat: history continuation after a
// completed turn, on-demand read-mark refresh and directory-refresh gating.
// No React, no transport; BotChats owns the side effects.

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

export function readHistoryLineage(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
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

function readLastEntryId(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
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
  const next = readLastEntryId(lastEntryId);
  const changed = previous !== null && previous.session === session && previous.lastEntryId !== next;
  return { baseline: { session, lastEntryId: next }, changed };
}

export interface ChatBoardSyncState {
  key: string;
  seq: number;
  seenLive: boolean;
  wasBusy: boolean;
  lastEntryId: number | null;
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
  const sameScope = previous !== null && previous.key === key;
  const base: ChatBoardSyncState = sameScope
    ? previous
    : { key, seq: 0, seenLive: false, wasBusy: false, lastEntryId: null };
  if (!live) return base;
  const busy = live.busy === true;
  const lastEntryId = readLastEntryId(live.lastEntryId);
  if (!base.seenLive) {
    return { key, seq: base.seq, seenLive: true, wasBusy: busy, lastEntryId };
  }
  const settled = base.wasBusy && !busy;
  const entryMovedWhileIdle = !busy && lastEntryId !== base.lastEntryId;
  const seq = settled || entryMovedWhileIdle ? base.seq + 1 : base.seq;
  return { key, seq, seenLive: true, wasBusy: busy, lastEntryId };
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
