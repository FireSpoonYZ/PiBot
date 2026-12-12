import type { BotLiveState, HistoryEntryChunk } from '../../host-core/index.js';

type Cursor = Record<string, unknown> | null;
interface HistoryBoundary {
  clearedThroughEntryId?: number;
  historyLineage?: string;
}

export interface HistoryPage<T> extends HistoryBoundary {
  items: readonly T[];
  nextCursor: Cursor;
  entryChunk?: HistoryEntryChunk;
  tailCursor?: Cursor;
}

type FetchHistoryPage<T> = (cursor: Cursor, limit: number, chunked: boolean) => Promise<HistoryPage<T> | null>;

export class HistoryEpochChangedError extends Error {
  readonly code = 'HISTORY_EPOCH_CHANGED';
  readonly clearedThroughEntryId?: number;
  constructor(message = 'History reset epoch changed during read', clearedThroughEntryId?: number) {
    super(message);
    this.name = 'HistoryEpochChangedError';
    this.clearedThroughEntryId = clearedThroughEntryId;
  }
}

export function readHistoryEntryId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function readHistoryLineage(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** 一次返回完整条目；传输中的分片不进入聊天状态，也不截断原文。 */
export async function readHistoryPage<T>(
  fetchPage: FetchHistoryPage<T>,
  cursor: Cursor = null,
  limit = 200,
  boundary?: HistoryBoundary,
): Promise<HistoryPage<T> | null> {
  const chunks: string[] = [];
  let entryId: number | undefined;
  let offset = 0;
  let chunked = true;
  for (;;) {
    let page: HistoryPage<T> | null;
    try {
      page = await fetchPage(cursor, limit, chunked);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      // 兼容尚未更新的远端 Host；新 Host 的大条目仍由无损分片处理。
      // primary-history-tail 仅由新 Host 签发，其 INVALID_ARGUMENT 表示尾游标已过期，直接上抛走全量回退。
      if (chunked && code === 'INVALID_ARGUMENT' && chunks.length === 0 && cursor?.kind !== 'primary-history-tail') {
        chunked = false;
        continue;
      }
      if (!chunked && code === 'RESPONSE_TOO_LARGE' && limit > 1) {
        limit = Math.max(1, Math.floor(limit / 2));
        continue;
      }
      throw error;
    }
    if (!page) return null;
    // 整轮以首个响应为准，旧 Host 缺字段也算一种边界；单页读取则只核对其分片。
    const clearedThroughEntryId = readHistoryEntryId(page.clearedThroughEntryId);
    const historyLineage = readHistoryLineage(page.historyLineage);
    boundary ??= { clearedThroughEntryId, historyLineage };
    if (clearedThroughEntryId !== boundary.clearedThroughEntryId) {
      throw new HistoryEpochChangedError(undefined, clearedThroughEntryId);
    }
    if (historyLineage !== boundary.historyLineage) {
      throw new HistoryEpochChangedError('History lineage changed during read');
    }
    const chunk = page.entryChunk;
    if (!chunk && chunks.length === 0) return page;
    if (!chunk || typeof chunk.json !== 'string' || chunk.json.length === 0 ||
        typeof chunk.complete !== 'boolean' || !Number.isSafeInteger(chunk.entryId) ||
        chunk.offset !== offset || (entryId !== undefined && chunk.entryId !== entryId)) {
      throw new Error('Invalid history entry chunk');
    }
    entryId = chunk.entryId;
    chunks.push(chunk.json);
    offset += chunk.json.length;
    if (chunk.complete) {
      const entry = JSON.parse(chunks.join(''));
      if (entry?.id !== entryId) throw new Error('History entry chunk identity mismatch');
      return {
        items: [entry as T],
        nextCursor: page.nextCursor,
        ...(clearedThroughEntryId !== undefined ? { clearedThroughEntryId } : {}),
        ...(historyLineage !== undefined ? { historyLineage } : {}),
        ...(page.tailCursor !== undefined ? { tailCursor: page.tailCursor } : {}),
      };
    }
    if (!page.nextCursor) throw new Error('Incomplete history entry');
    cursor = page.nextCursor;
  }
}

export function numericRawEntryId(item: { id?: unknown } | null | undefined): number {
  const id = Number(item?.id);
  return Number.isFinite(id) ? id : 0;
}

export function maxResetEntryId(items: unknown): number {
  if (!Array.isArray(items)) return 0;
  let max = 0;
  for (const item of items) {
    if (item?.kind !== 'pi.reset') continue;
    const id = numericRawEntryId(item);
    if (Number.isSafeInteger(id) && id > max) max = id;
  }
  return max;
}

export function isStaleLiveState(state: BotLiveState | null | undefined, cutoff: number): boolean {
  if (!state || cutoff <= 0) return false;
  const history = Array.isArray(state.history) ? state.history : [];
  if (history.some(item => item?.kind === 'pi.reset' && numericRawEntryId(item) >= cutoff)) return false;
  const lastId = state.lastEntryId;
  if (typeof lastId === 'number' && Number.isFinite(lastId) && lastId > cutoff) return false;
  return !history.some(item => numericRawEntryId(item) > cutoff);
}

export function filterHistoryAfterCutoff<T extends Record<string, unknown>>(items: readonly T[], cutoff: number): T[] {
  return items.filter(item => item.kind !== 'pi.reset' && (cutoff <= 0 || numericRawEntryId(item) > cutoff));
}

export interface BotHistoryReadResult<T = Record<string, unknown>> extends HistoryBoundary {
  items: T[];
}

/** 手机从头重读；桌面自行调度全量回退，逐页处理清空和续读锚点。只交付完整的一轮。 */
export async function fetchBotHistoryPages<T extends Record<string, unknown>>(
  fetchPage: FetchHistoryPage<T>,
  { cursor: start = null, cutoff = 0, maxAttempts = 4, onPage }: {
    cursor?: Cursor;
    cutoff?: number;
    maxAttempts?: number;
    onPage?: (page: HistoryPage<T> & { cursor: Cursor; first: boolean; resetEntryId: number }) => boolean;
  } = {},
): Promise<BotHistoryReadResult<T> | null> {
  for (let attempt = 1; ; attempt++) {
    let cursor: Cursor = start;
    let boundary: HistoryBoundary | undefined;
    const all: T[] = [];
    let observedReset = 0;
    try {
      for (;;) {
        const page: HistoryPage<T> | null = await readHistoryPage(fetchPage, cursor, 200, boundary);
        if (!page) return null;
        const items = Array.isArray(page.items) ? page.items : [];
        const clearedThroughEntryId = readHistoryEntryId(page.clearedThroughEntryId);
        const resetEntryId = maxResetEntryId(items);
        if (onPage && !onPage({ ...page, items, cursor, first: !boundary, clearedThroughEntryId, resetEntryId })) return null;
        boundary ??= { clearedThroughEntryId, historyLineage: readHistoryLineage(page.historyLineage) };
        observedReset = Math.max(observedReset, resetEntryId);
        all.push(...items);
        const next = page.nextCursor;
        if (!items.length || !next || typeof next !== 'object' || Array.isArray(next)) break;
        cursor = next;
      }
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (attempt < maxAttempts && (code === 'HISTORY_EPOCH_CHANGED' || (cursor && code === 'INVALID_ARGUMENT'))) continue;
      throw error;
    }
    const epoch = boundary.clearedThroughEntryId;
    const effectiveCutoff = observedReset > 0 ? Math.max(epoch ?? 0, observedReset) : epoch;
    return {
      items: filterHistoryAfterCutoff(all, Math.max(cutoff, effectiveCutoff ?? 0)),
      ...(effectiveCutoff !== undefined ? { clearedThroughEntryId: effectiveCutoff } : {}),
      ...(boundary.historyLineage !== undefined ? { historyLineage: boundary.historyLineage } : {}),
    };
  }
}

export interface PrimaryHistoryCatchUpState {
  key: string;
  seenLive: boolean;
  wasBusy: boolean;
  lastEntryId: number | null;
}

/** 首帧只建基线。重连、忙转闲、空闲时水位变化均须补读，流式更新本身不触发读取。 */
export function advancePrimaryHistoryCatchUp(
  previous: PrimaryHistoryCatchUpState | null,
  key: string,
  live: { busy?: unknown; lastEntryId?: unknown } | null | undefined,
  options?: { reconnected?: boolean },
): { state: PrimaryHistoryCatchUpState; shouldCatchUp: boolean } {
  const base = previous?.key === key ? previous : { key, seenLive: false, wasBusy: false, lastEntryId: null };
  if (!live) return { state: base, shouldCatchUp: false };
  const busy = live.busy === true;
  const lastEntryId = readHistoryEntryId(live.lastEntryId) ?? null;
  const settled = base.seenLive && !busy && (base.wasBusy || lastEntryId !== base.lastEntryId);
  return {
    state: { key, seenLive: true, wasBusy: busy, lastEntryId },
    shouldCatchUp: options?.reconnected === true || settled,
  };
}
