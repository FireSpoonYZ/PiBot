import type { HistoryEntryChunk } from '../../../host-core/index.js';

type Cursor = Record<string, unknown> | null;
export interface HistoryPage<T> {
  items: readonly T[];
  nextCursor: Cursor;
  entryChunk?: HistoryEntryChunk;
  clearedThroughEntryId?: number;
  historyLineage?: string;
  tailCursor?: Cursor;
}

export class HistoryEpochChangedError extends Error {
  readonly code = 'HISTORY_EPOCH_CHANGED';
  constructor(message = 'History reset epoch changed during read') {
    super(message);
    this.name = 'HistoryEpochChangedError';
  }
}

function readClearedThroughEntryId(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function readHistoryLineage(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** 一次返回完整条目；传输中的分片不进入聊天状态，也不截断原文。 */
export async function readHistoryPage<T>(
  fetchPage: (cursor: Cursor, limit: number, chunked: boolean) => Promise<HistoryPage<T> | null>,
  cursor: Cursor = null,
  limit = 200,
): Promise<HistoryPage<T> | null> {
  const chunks: string[] = [];
  let entryId: number | undefined;
  let offset = 0;
  let chunked = true;
  let seenCleared = false;
  let clearedThroughEntryId: number | undefined;
  let seenLineage = false;
  let historyLineage: string | undefined;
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
    const pageCleared = readClearedThroughEntryId(page.clearedThroughEntryId);
    if (!seenCleared && chunks.length === 0) {
      seenCleared = true;
      clearedThroughEntryId = pageCleared;
    } else if (pageCleared !== clearedThroughEntryId) {
      throw new HistoryEpochChangedError();
    }
    const pageLineage = readHistoryLineage(page.historyLineage);
    if (!seenLineage && chunks.length === 0) {
      seenLineage = true;
      historyLineage = pageLineage;
    } else if (pageLineage !== historyLineage) {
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
