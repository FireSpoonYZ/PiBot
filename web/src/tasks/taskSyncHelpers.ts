import { isTaskNotFoundError, type GlobalTask } from './types.ts';

export function pickNewerTask(existing: GlobalTask | undefined, incoming: GlobalTask): GlobalTask {
  if (!existing) return incoming;
  if (incoming.revision !== existing.revision) {
    return incoming.revision > existing.revision ? incoming : existing;
  }
  return incoming.updatedAt >= existing.updatedAt ? incoming : existing;
}

export function sortTasksDesc(tasks: GlobalTask[]): GlobalTask[] {
  return tasks.slice().sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    if (a.id === b.id) return 0;
    return a.id < b.id ? 1 : -1;
  });
}

export function upsertTaskList(list: GlobalTask[], task: GlobalTask): GlobalTask[] {
  const index = list.findIndex(item => item.id === task.id);
  if (index === -1) return [task, ...list];
  const merged = pickNewerTask(list[index], task);
  if (merged === list[index]) return list;
  const next = list.slice();
  next[index] = merged;
  return next;
}

/**
 * Returns pinned task IDs absent from the latest full-refresh window.
 * Only these need targeted verification after a confirmed change-feed reset;
 * tasks already present in `listedIds` were refreshed by the list itself.
 */
export function selectPinnedIdsForResetCheck(
  pinnedByGet: ReadonlyMap<string, GlobalTask>,
  listedIds: ReadonlySet<string>,
): string[] {
  const missing: string[] = [];
  for (const id of pinnedByGet.keys()) {
    if (!listedIds.has(id)) missing.push(id);
  }
  return missing;
}

export interface ReconcilePinnedTasksOptions {
  pinnedByGet: ReadonlyMap<string, GlobalTask>;
  listedIds: ReadonlySet<string>;
  fetchTask: (taskId: string) => Promise<GlobalTask | null | undefined>;
  isCurrentScope: () => boolean;
  getMutationSeq: () => number;
  isDeletedSince: (taskId: string, seqAtStart: number) => boolean;
  onConfirmed: (task: GlobalTask, seqAtStart: number) => void;
  onNotFound: (taskId: string, pinnedBefore: GlobalTask | undefined) => void;
  concurrency?: number;
}

const DEFAULT_PIN_VERIFY_CONCURRENCY = 4;

/**
 * Targeted post-reset verification for pinned tasks outside the refreshed list
 * window:
 * - `TASK_NOT_FOUND` (404) removes the stale pin and task entry.
 * - Existing history/truncated tasks are retained and updated if newer.
 * - Any other failure (network/5xx/malformed payload) preserves the pin.
 * - Scope changes and concurrent deletions/updates are guarded per item.
 */
export async function reconcilePinnedTasksAfterReset({
  pinnedByGet,
  listedIds,
  fetchTask,
  isCurrentScope,
  getMutationSeq,
  isDeletedSince,
  onConfirmed,
  onNotFound,
  concurrency = DEFAULT_PIN_VERIFY_CONCURRENCY,
}: ReconcilePinnedTasksOptions): Promise<void> {
  const candidateIds = selectPinnedIdsForResetCheck(pinnedByGet, listedIds);
  if (candidateIds.length === 0 || !isCurrentScope()) return;

  const workerCount = Math.max(1, Math.min(concurrency, candidateIds.length));
  let cursor = 0;

  const verifyOne = async (taskId: string): Promise<void> => {
    if (!isCurrentScope() || !pinnedByGet.has(taskId)) return;
    const pinnedBefore = pinnedByGet.get(taskId);
    const seqAtStart = getMutationSeq();
    try {
      const fetched = await fetchTask(taskId);
      if (!isCurrentScope()) return;
      if (!fetched || fetched.id !== taskId) return;
      if (isDeletedSince(taskId, seqAtStart)) return;
      if (!pinnedByGet.has(taskId)) return;
      onConfirmed(fetched, seqAtStart);
    } catch (err) {
      if (!isCurrentScope()) return;
      if (isTaskNotFoundError(err)) {
        onNotFound(taskId, pinnedBefore);
      }
      // Transient errors must never be treated as deletion.
    }
  };

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < candidateIds.length && isCurrentScope()) {
        const nextId = candidateIds[cursor];
        cursor += 1;
        await verifyOne(nextId);
      }
    }),
  );
}
