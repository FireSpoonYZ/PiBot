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

export interface PendingPinCheckState {
  epoch: string | null;
  generation: number;
  ids: Set<string>;
}

export function createPendingPinCheckState(): PendingPinCheckState {
  return { epoch: null, generation: 0, ids: new Set() };
}

export function clearPendingPinChecks(state: PendingPinCheckState): void {
  state.epoch = null;
  state.generation += 1;
  state.ids.clear();
}

export function settlePendingPinChecks(state: PendingPinCheckState, ids: Iterable<string>): void {
  for (const id of ids) state.ids.delete(id);
}

/**
 * Records the pinned IDs absent from a reset reload's list window under the
 * Center feed `epoch`, so any transient GET failures can be retried on later
 * normal syncs without redoing the full list or re-checking confirmed pins.
 */
export function queuePendingPinChecksForReset(
  state: PendingPinCheckState,
  epoch: string,
  pinnedByGet: ReadonlyMap<string, GlobalTask>,
  listedIds: ReadonlySet<string>,
): void {
  state.epoch = epoch;
  state.generation += 1;
  state.ids = new Set(selectPinnedIdsForResetCheck(pinnedByGet, listedIds));
}

export interface ReconcilePinnedTasksOptions {
  pinnedByGet: ReadonlyMap<string, GlobalTask>;
  listedIds?: ReadonlySet<string>;
  /** Partitioned pending set for retry across normal syncs under `expectedEpoch`. */
  pendingState?: PendingPinCheckState;
  expectedEpoch?: string;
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
 * - `TASK_NOT_FOUND` (404) removes the stale pin and settles the check.
 * - Existing history/truncated tasks are retained, updated if newer, and settled.
 * - Transient failures (5xx/timeout/network/invalid payload) keep the pin intact
 *   and leave the ID in `pendingState` so the next normal sync retries only it.
 * - Scope/epoch changes and concurrent deletions/updates are guarded per item.
 */
export async function reconcilePinnedTasksAfterReset({
  pinnedByGet,
  listedIds,
  pendingState,
  expectedEpoch,
  fetchTask,
  isCurrentScope,
  getMutationSeq,
  isDeletedSince,
  onConfirmed,
  onNotFound,
  concurrency = DEFAULT_PIN_VERIFY_CONCURRENCY,
}: ReconcilePinnedTasksOptions): Promise<{ unresolvedIds: string[] }> {
  const expectedGeneration = pendingState ? pendingState.generation : 0;
  const isActiveEpoch = () =>
    isCurrentScope() &&
    (!pendingState ||
      (pendingState.generation === expectedGeneration &&
        (expectedEpoch === undefined || pendingState.epoch === expectedEpoch)));

  const candidateIds = pendingState
    ? (expectedEpoch === undefined || pendingState.epoch === expectedEpoch
        ? [...pendingState.ids]
        : [])
    : selectPinnedIdsForResetCheck(pinnedByGet, listedIds ?? new Set());

  if (candidateIds.length === 0 || !isActiveEpoch()) return { unresolvedIds: [] };

  const unresolvedIds: string[] = [];
  const workerCount = Math.max(1, Math.min(concurrency, candidateIds.length));
  let cursor = 0;

  const settleIfCurrent = (taskId: string) => {
    if (pendingState && isActiveEpoch()) pendingState.ids.delete(taskId);
  };

  const verifyOne = async (taskId: string): Promise<void> => {
    if (!isActiveEpoch()) return;
    if (pendingState && !pendingState.ids.has(taskId)) return;
    if (!pinnedByGet.has(taskId)) {
      settleIfCurrent(taskId);
      return;
    }
    const pinnedBefore = pinnedByGet.get(taskId);
    const seqAtStart = getMutationSeq();
    try {
      const fetched = await fetchTask(taskId);
      if (!isActiveEpoch()) return;
      if (isDeletedSince(taskId, seqAtStart) || !pinnedByGet.has(taskId)) {
        settleIfCurrent(taskId);
        return;
      }
      if (!fetched || fetched.id !== taskId) {
        if (!pendingState || pendingState.ids.has(taskId)) unresolvedIds.push(taskId);
        return;
      }
      onConfirmed(fetched, seqAtStart);
      settleIfCurrent(taskId);
    } catch (err) {
      if (!isActiveEpoch()) return;
      if (isDeletedSince(taskId, seqAtStart) || !pinnedByGet.has(taskId)) {
        settleIfCurrent(taskId);
        return;
      }
      if (isTaskNotFoundError(err)) {
        onNotFound(taskId, pinnedBefore);
        settleIfCurrent(taskId);
        return;
      }
      // Transient errors must never be treated as deletion; leave pending for next sync.
      if (!pendingState || pendingState.ids.has(taskId)) unresolvedIds.push(taskId);
    }
  };

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < candidateIds.length && isActiveEpoch()) {
        const nextId = candidateIds[cursor];
        cursor += 1;
        await verifyOne(nextId);
      }
    }),
  );

  return { unresolvedIds };
}
