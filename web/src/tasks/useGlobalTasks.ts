import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useText } from '../ui';
import {
  countWaitingTasks,
  isTaskNotFoundError,
  type GlobalTask,
  type TaskListCursor,
} from './types';
import {
  clearPendingPinChecks,
  createPendingPinCheckState,
  pickNewerTask,
  queuePendingPinChecksForReset,
  reconcilePinnedTasksAfterReset,
  settlePendingPinChecks,
  sortTasksDesc,
  upsertTaskList,
  type PendingPinCheckState,
} from './taskSyncHelpers';

export type TaskTransportFn = (input: Record<string, unknown>) => Promise<any>;

/** Opaque Center task change cursor. */
export interface TaskChangeCursor {
  epoch: string;
  seq: number;
}

/**
 * One change-feed read. `supported: false` means this connection has not
 * explicitly confirmed `tasks-changed` (older Center/broker): the hook keeps
 * its legacy poll. `reset: true` asks for one paginated reload.
 */
export type TaskChangesResult =
  | { supported: false }
  | {
      supported: true;
      epoch: string;
      seq: number;
      reset: boolean;
      tasks: GlobalTask[];
      removedIds: string[];
    };

export type TaskChangeSignal = 'changed' | 'capabilities';

/** Optional push source; callers without one keep the legacy poll unchanged. */
export interface TaskChangeFeed {
  fetchChanges: (cursor: TaskChangeCursor | null) => Promise<TaskChangesResult>;
  /** `changed`: tasks changed; `capabilities`: connection/capability state changed, re-probe. */
  subscribe: (listener: (signal: TaskChangeSignal) => void) => () => void;
}

export interface UseGlobalTasksOptions {
  transport: TaskTransportFn | null;
  enabled: boolean;
  pollIntervalMs?: number;
  draftStorageKey?: string;
  /** 隔离当前 Center/工作区任务缓存与异步响应的稳定键；默认回退为 draftStorageKey。 */
  scopeKey?: string;
  /**
   * 是否加载已完成历史（status=done）。默认 true 保持旧行为；聊天后台可传 false，
   * 仅在任务看板打开时加载一次历史。
   */
  includeHistory?: boolean;
  /** 显式确认的任务变化推送；未提供或未确认时保持旧轮询。 */
  changeFeed?: TaskChangeFeed | null;
}

export interface GlobalTasksController {
  tasks: GlobalTask[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
  waitingCount: number;
  activeTruncated?: boolean;
  historyTruncated?: boolean;
  createDraft: string;
  setCreateDraft: (value: string) => void;
  showDraftSaved: boolean;
  markDraftLeftUnpublished: () => void;
  refresh: () => Promise<GlobalTask[]>;
  getTask: (taskId: string) => Promise<GlobalTask | null>;
  createTask: (input: { text: string; title?: string }) => Promise<GlobalTask>;
  updateTask: (input: Record<string, unknown> & { taskId: string }) => Promise<GlobalTask>;
  confirmPlan: (taskId: string, expectedRevision?: number) => Promise<GlobalTask>;
  answerPrompt: (taskId: string, answer: string, expectedRevision?: number) => Promise<GlobalTask>;
  resolveAdoptionScope: (
    taskId: string,
    scope: 'keep' | 'redo',
    expectedRevision?: number,
  ) => Promise<GlobalTask>;
  dismissAdoption: (taskId: string) => Promise<GlobalTask>;
  deleteTask: (taskId: string) => Promise<void>;
}

const DEFAULT_DRAFT_STORAGE_KEY = 'pibot-global-task-draft:v1';
const DEFAULT_POLL_INTERVAL_MS = 4000;
/** Change-feed mode: an idle page only re-reads an (empty) delta this often. */
const CHANGE_FEED_SAFETY_INTERVAL_MS = 60000;
const ACTIVE_PAGE_LIMIT = 500;
const HISTORY_DONE_LIMIT = 200;
const MAX_ACTIVE_PAGES = 20;
const EMPTY_TASKS: GlobalTask[] = [];

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface ScopedTasksState {
  scopeKey: string;
  tasks: GlobalTask[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
  activeTruncated: boolean;
  historyTruncated: boolean;
}

interface ScopedDraftState {
  scopeKey: string;
  storageKey: string;
  value: string;
  showSaved: boolean;
}

/** Full reload result; `applied` is false when it was discarded (scope switch, racing mutation, error). */
interface RefreshOutcome {
  tasks: GlobalTask[];
  applied: boolean;
  /** Task IDs returned in this reload's active/done list window. */
  listedIds: Set<string>;
}

function readTaskChangesResult(raw: unknown): TaskChangesResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.supported === false) return { supported: false };
  if (value.supported !== true) return null;
  if (typeof value.epoch !== 'string' || !value.epoch || typeof value.seq !== 'number' || !Number.isSafeInteger(value.seq) || value.seq < 0) {
    return null;
  }
  if (typeof value.reset !== 'boolean') return null;
  const tasks = Array.isArray(value.tasks) ? value.tasks : [];
  const removedIds = Array.isArray(value.removedIds) ? value.removedIds : [];
  if (tasks.some(task => !task || typeof task !== 'object' || typeof (task as { id?: unknown }).id !== 'string')) return null;
  if (removedIds.some(id => typeof id !== 'string')) return null;
  return {
    supported: true,
    epoch: value.epoch,
    seq: value.seq,
    reset: value.reset,
    tasks: tasks as GlobalTask[],
    removedIds: removedIds as string[],
  };
}

function readDraftStorage(key: string): string {
  try {
    if (typeof localStorage === 'undefined') return '';
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeDraftStorage(key: string, value: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function parseListCursor(raw: unknown): TaskListCursor | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { updatedAt?: unknown; id?: unknown };
  if (
    typeof obj.updatedAt === 'number' &&
    Number.isFinite(obj.updatedAt) &&
    typeof obj.id === 'string' &&
    obj.id.length > 0
  ) {
    return { updatedAt: obj.updatedAt, id: obj.id };
  }
  return null;
}

function errorMessageOf(error: unknown, t: (zh: string, en: string) => string): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || t('操作失败', 'Operation failed'));
}

export function useGlobalTasks({
  transport,
  enabled,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  draftStorageKey = DEFAULT_DRAFT_STORAGE_KEY,
  scopeKey,
  includeHistory = true,
  changeFeed = null,
}: UseGlobalTasksOptions): GlobalTasksController {
  const t = useText();
  const tRef = useRef(t);
  tRef.current = t;
  const effectiveScopeKey = scopeKey ?? draftStorageKey;
  const hasTransport = Boolean(transport);

  const [scopedState, setScopedState] = useState<ScopedTasksState>(() => ({
    scopeKey: effectiveScopeKey,
    tasks: EMPTY_TASKS,
    loading: false,
    loaded: false,
    error: null,
    activeTruncated: false,
    historyTruncated: false,
  }));

  const [draftState, setDraftState] = useState<ScopedDraftState>(() => {
    const stored = readDraftStorage(draftStorageKey);
    return {
      scopeKey: effectiveScopeKey,
      storageKey: draftStorageKey,
      value: stored,
      showSaved: stored.trim().length > 0,
    };
  });

  const [visible, setVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : !document.hidden,
  );

  const scopeMatches = scopedState.scopeKey === effectiveScopeKey;
  const exposedTasks = scopeMatches ? scopedState.tasks : EMPTY_TASKS;
  const exposedLoading = scopeMatches ? scopedState.loading : false;
  const exposedLoaded = scopeMatches ? scopedState.loaded : false;
  const exposedError = scopeMatches ? scopedState.error : null;
  const exposedActiveTruncated = scopeMatches ? scopedState.activeTruncated : false;
  const exposedHistoryTruncated = scopeMatches ? scopedState.historyTruncated : false;

  const draftMatches =
    draftState.scopeKey === effectiveScopeKey && draftState.storageKey === draftStorageKey;
  const exposedCreateDraft = draftMatches ? draftState.value : readDraftStorage(draftStorageKey);
  const exposedShowDraftSaved = draftMatches
    ? draftState.showSaved
    : exposedCreateDraft.trim().length > 0;

  const transportRef = useRef(transport);
  transportRef.current = transport;
  const tasksRef = useRef(exposedTasks);
  tasksRef.current = exposedTasks;
  const activeScopeRef = useRef(effectiveScopeKey);
  const draftStorageKeyRef = useRef(draftStorageKey);
  draftStorageKeyRef.current = draftStorageKey;
  const scopeEpochRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const inFlightRefreshRef = useRef<{
    scopeKey: string;
    epoch: number;
    withHistory: boolean;
    promise: Promise<RefreshOutcome>;
  } | null>(null);
  const pinnedByGetRef = useRef<Map<string, GlobalTask>>(new Map());
  const pendingPinChecksRef = useRef<PendingPinCheckState>(createPendingPinCheckState());
  const deletedAtSeqRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);
  const includeHistoryRef = useRef(includeHistory);
  includeHistoryRef.current = includeHistory;
  /** Change-feed cursor of the data currently held for this scope (null: none yet). */
  const feedCursorRef = useRef<TaskChangeCursor | null>(null);
  /** Whether the current scope has completed at least one authoritative load. */
  const loadedRef = useRef(false);
  /** Whether the done-history page is merged into the current list. */
  const historyLoadedRef = useRef(false);
  const historyInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isCurrentScope = useCallback((expectedScope: string, expectedEpoch: number) => {
    return (
      mountedRef.current &&
      activeScopeRef.current === expectedScope &&
      scopeEpochRef.current === expectedEpoch
    );
  }, []);

  useIsomorphicLayoutEffect(() => {
    activeScopeRef.current = effectiveScopeKey;
    inFlightRefreshRef.current = null;
    pinnedByGetRef.current.clear();
    clearPendingPinChecks(pendingPinChecksRef.current);
    deletedAtSeqRef.current.clear();
    feedCursorRef.current = null;
    loadedRef.current = false;
    historyLoadedRef.current = false;
    historyInFlightRef.current = false;
    setScopedState({
      scopeKey: effectiveScopeKey,
      tasks: EMPTY_TASKS,
      loading: false,
      loaded: false,
      error: null,
      activeTruncated: false,
      historyTruncated: false,
    });
    return () => {
      scopeEpochRef.current += 1;
      inFlightRefreshRef.current = null;
      pinnedByGetRef.current.clear();
      clearPendingPinChecks(pendingPinChecksRef.current);
      deletedAtSeqRef.current.clear();
      feedCursorRef.current = null;
      loadedRef.current = false;
      historyLoadedRef.current = false;
      historyInFlightRef.current = false;
    };
  }, [effectiveScopeKey]);

  useEffect(() => {
    const stored = readDraftStorage(draftStorageKey);
    setDraftState({
      scopeKey: effectiveScopeKey,
      storageKey: draftStorageKey,
      value: stored,
      showSaved: stored.trim().length > 0,
    });
  }, [effectiveScopeKey, draftStorageKey]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  const setCreateDraft = useCallback(
    (value: string) => {
      writeDraftStorage(draftStorageKey, value);
      setDraftState(prev => ({
        scopeKey: effectiveScopeKey,
        storageKey: draftStorageKey,
        value,
        showSaved:
          prev.scopeKey === effectiveScopeKey && prev.storageKey === draftStorageKey
            ? prev.showSaved
            : false,
      }));
    },
    [effectiveScopeKey, draftStorageKey],
  );

  const markDraftLeftUnpublished = useCallback(() => {
    const hasText = readDraftStorage(draftStorageKey).trim().length > 0;
    setDraftState(prev => ({
      scopeKey: effectiveScopeKey,
      storageKey: draftStorageKey,
      value:
        prev.scopeKey === effectiveScopeKey && prev.storageKey === draftStorageKey
          ? prev.value
          : readDraftStorage(draftStorageKey),
      showSaved: hasText,
    }));
  }, [effectiveScopeKey, draftStorageKey]);

  const runRefresh = useCallback(async (withHistory: boolean): Promise<RefreshOutcome> => {
    const fn = transportRef.current;
    if (!fn) return { tasks: tasksRef.current, applied: false, listedIds: new Set() };

    const scopeAtStart = effectiveScopeKey;
    const epochAtStart = scopeEpochRef.current;
    if (
      inFlightRefreshRef.current &&
      inFlightRefreshRef.current.scopeKey === scopeAtStart &&
      inFlightRefreshRef.current.epoch === epochAtStart &&
      (inFlightRefreshRef.current.withHistory || !withHistory)
    ) {
      return inFlightRefreshRef.current.promise;
    }

    const seqAtStart = mutationSeqRef.current;
    setScopedState(prev =>
      prev.scopeKey === scopeAtStart ? { ...prev, loading: true } : prev,
    );

    let settled = false;
    let flightEntry: {
      scopeKey: string;
      epoch: number;
      withHistory: boolean;
      promise: Promise<RefreshOutcome>;
    } | null = null;

    const promise = (async (): Promise<RefreshOutcome> => {
      try {
        // Center keyset pagination contract:
        // list input: { status, limit, cursor?: { updatedAt: number, id: string } | null }
        // list response: { tasks: GlobalTask[], serverTime: number, nextCursor?: { updatedAt: number, id: string } | null }
        const fetchAllActivePages = async (): Promise<{
          tasks: GlobalTask[];
          truncated: boolean;
        }> => {
          const collected: GlobalTask[] = [];
          let cursor: TaskListCursor | null = null;
          let truncated = false;
          for (let page = 0; page < MAX_ACTIVE_PAGES; page += 1) {
            if (!isCurrentScope(scopeAtStart, epochAtStart)) {
              return { tasks: EMPTY_TASKS, truncated: false };
            }
            const res = await fn({
              action: 'list',
              status: 'active',
              limit: ACTIVE_PAGE_LIMIT,
              ...(cursor ? { cursor } : {}),
            });
            if (!isCurrentScope(scopeAtStart, epochAtStart)) {
              return { tasks: EMPTY_TASKS, truncated: false };
            }
            const pageTasks: GlobalTask[] = Array.isArray(res?.tasks) ? res.tasks : [];
            collected.push(...pageTasks);
            const nextCursor = parseListCursor(res?.nextCursor);
            if (!nextCursor) {
              truncated = false;
              break;
            }
            if (
              cursor &&
              cursor.updatedAt === nextCursor.updatedAt &&
              cursor.id === nextCursor.id
            ) {
              truncated = true;
              break;
            }
            cursor = nextCursor;
            if (page === MAX_ACTIVE_PAGES - 1) {
              truncated = true;
            }
          }
          return { tasks: collected, truncated };
        };

        const historyPromise = withHistory
          ? fn({
              action: 'list',
              status: 'done',
              limit: HISTORY_DONE_LIMIT,
            })
          : Promise.resolve(null);

        const [activeResult, doneRes] = await Promise.all([
          fetchAllActivePages(),
          historyPromise,
        ]);

        if (!isCurrentScope(scopeAtStart, epochAtStart)) {
          return { tasks: EMPTY_TASKS, applied: false, listedIds: new Set() };
        }

        const doneTasks: GlobalTask[] = Array.isArray(doneRes?.tasks) ? doneRes.tasks : [];
        const historyTruncated = !withHistory
          ? false
          : doneRes && typeof doneRes === 'object' && 'nextCursor' in doneRes
            ? Boolean((doneRes as { nextCursor?: unknown }).nextCursor)
            : doneTasks.length >= HISTORY_DONE_LIMIT;

        if (mutationSeqRef.current !== seqAtStart) {
          return { tasks: tasksRef.current, applied: false, listedIds: new Set() };
        }

        const listedIds = new Set<string>();
        for (const task of activeResult.tasks) {
          if (task && task.id) listedIds.add(task.id);
        }
        for (const task of doneTasks) {
          if (task && task.id) listedIds.add(task.id);
        }

        const buildMergedTasks = (baseTasks: GlobalTask[]): GlobalTask[] => {
          const byId = new Map<string, GlobalTask>();
          const mergeIncoming = (incoming: GlobalTask) => {
            if (!incoming || !incoming.id) return;
            const deletedSeq = deletedAtSeqRef.current.get(incoming.id);
            if (deletedSeq !== undefined && seqAtStart <= deletedSeq) return;
            byId.set(incoming.id, pickNewerTask(byId.get(incoming.id), incoming));
          };

          for (const task of activeResult.tasks) mergeIncoming(task);
          for (const task of doneTasks) mergeIncoming(task);

          // 保留先前同一 scope 内已经出现更高 revision 的本地更新，避免较旧快照回写
          for (const existing of baseTasks) {
            const listed = byId.get(existing.id);
            if (listed) {
              byId.set(existing.id, pickNewerTask(existing, listed));
            }
          }

          // 已通过 getTask 独立拉取的历史/超页任务，不能被后续 list(done=200) 刷掉
          for (const [pinnedId, pinnedTask] of pinnedByGetRef.current.entries()) {
            const deletedSeq = deletedAtSeqRef.current.get(pinnedId);
            if (deletedSeq !== undefined && seqAtStart <= deletedSeq) continue;
            const merged = pickNewerTask(byId.get(pinnedId), pinnedTask);
            byId.set(pinnedId, merged);
            pinnedByGetRef.current.set(pinnedId, merged);
          }

          return sortTasksDesc([...byId.values()]);
        };

        const returnedTasks = buildMergedTasks(tasksRef.current);
        settlePendingPinChecks(pendingPinChecksRef.current, listedIds);
        loadedRef.current = true;
        historyLoadedRef.current = withHistory;
        setScopedState(prev => {
          if (prev.scopeKey !== scopeAtStart || !isCurrentScope(scopeAtStart, epochAtStart)) {
            return prev;
          }
          return {
            scopeKey: scopeAtStart,
            tasks: buildMergedTasks(prev.tasks),
            loading: prev.loading,
            loaded: true,
            error: null,
            activeTruncated: activeResult.truncated,
            historyTruncated,
          };
        });
        return { tasks: returnedTasks, applied: true, listedIds };
      } catch (err) {
        if (isCurrentScope(scopeAtStart, epochAtStart) && mutationSeqRef.current === seqAtStart) {
          setScopedState(prev =>
            prev.scopeKey === scopeAtStart ? { ...prev, error: errorMessageOf(err, tRef.current) } : prev,
          );
        }
        return { tasks: tasksRef.current, applied: false, listedIds: new Set() };
      } finally {
        settled = true;
        if (flightEntry && inFlightRefreshRef.current === flightEntry) {
          inFlightRefreshRef.current = null;
        }
        if (isCurrentScope(scopeAtStart, epochAtStart)) {
          setScopedState(prev =>
            prev.scopeKey === scopeAtStart ? { ...prev, loading: false } : prev,
          );
        }
      }
    })();

    if (!settled) {
      flightEntry = { scopeKey: scopeAtStart, epoch: epochAtStart, withHistory, promise };
      inFlightRefreshRef.current = flightEntry;
    }
    return promise;
  }, [effectiveScopeKey, isCurrentScope]);

  const refresh = useCallback(
    async (): Promise<GlobalTask[]> => (await runRefresh(includeHistoryRef.current)).tasks,
    [runRefresh],
  );

  /** Merges changed tasks / deletions from the change feed into the current scope. */
  const applyTaskChanges = useCallback(
    (
      changed: GlobalTask[],
      removedIds: string[],
      scopeAtStart: string,
      epochAtStart: number,
      seqAtStart: number,
    ) => {
      if (!isCurrentScope(scopeAtStart, epochAtStart)) return;
      const removed = new Set(removedIds);
      if (removed.size > 0) {
        // Remote deletion: any older in-flight list must not resurrect it,
        // while subsequent requests start with seq > deleteSeq.
        const deleteSeq = (mutationSeqRef.current += 1);
        for (const id of removed) {
          pinnedByGetRef.current.delete(id);
          deletedAtSeqRef.current.set(id, deleteSeq);
        }
        settlePendingPinChecks(pendingPinChecksRef.current, removed);
        mutationSeqRef.current += 1;
      }
      const incoming = changed.filter(task => {
        if (!task || !task.id || removed.has(task.id)) return false;
        const deletedSeq = deletedAtSeqRef.current.get(task.id);
        return deletedSeq === undefined || seqAtStart > deletedSeq;
      });
      for (const task of incoming) {
        if (pinnedByGetRef.current.has(task.id)) {
          pinnedByGetRef.current.set(task.id, pickNewerTask(pinnedByGetRef.current.get(task.id), task));
        }
      }
      if (incoming.length > 0) {
        settlePendingPinChecks(pendingPinChecksRef.current, incoming.map(task => task.id));
      }
      if (!removed.size && !incoming.length) return;
      setScopedState(prev => {
        if (prev.scopeKey !== scopeAtStart || !isCurrentScope(scopeAtStart, epochAtStart)) return prev;
        let next = removed.size ? prev.tasks.filter(item => !removed.has(item.id)) : prev.tasks;
        for (const task of incoming) next = upsertTaskList(next, task);
        return next === prev.tasks ? prev : { ...prev, tasks: sortTasksDesc(next), error: null };
      });
    },
    [isCurrentScope],
  );

  /** One done-history page, merged without dropping active tasks (board open). */
  const loadHistory = useCallback(async (): Promise<void> => {
    const fn = transportRef.current;
    if (!fn || historyInFlightRef.current) return;
    const scopeAtStart = effectiveScopeKey;
    const epochAtStart = scopeEpochRef.current;
    const seqAtStart = mutationSeqRef.current;
    historyInFlightRef.current = true;
    try {
      const doneRes = await fn({ action: 'list', status: 'done', limit: HISTORY_DONE_LIMIT });
      if (!isCurrentScope(scopeAtStart, epochAtStart)) return;
      const doneTasks: GlobalTask[] = Array.isArray(doneRes?.tasks) ? doneRes.tasks : [];
      const historyTruncated =
        doneRes && typeof doneRes === 'object' && 'nextCursor' in doneRes
          ? Boolean((doneRes as { nextCursor?: unknown }).nextCursor)
          : doneTasks.length >= HISTORY_DONE_LIMIT;
      const incoming = doneTasks.filter(task => {
        if (!task || !task.id) return false;
        const deletedSeq = deletedAtSeqRef.current.get(task.id);
        return deletedSeq === undefined || seqAtStart > deletedSeq;
      });
      historyLoadedRef.current = true;
      if (incoming.length > 0) {
        settlePendingPinChecks(pendingPinChecksRef.current, incoming.map(task => task.id));
      }
      setScopedState(prev => {
        if (prev.scopeKey !== scopeAtStart || !isCurrentScope(scopeAtStart, epochAtStart)) return prev;
        let next = prev.tasks;
        for (const task of incoming) next = upsertTaskList(next, task);
        return { ...prev, tasks: next === prev.tasks ? prev.tasks : sortTasksDesc(next), historyTruncated };
      });
    } catch {
      // History stays unloaded; the next board open or refresh retries.
    } finally {
      if (isCurrentScope(scopeAtStart, epochAtStart)) historyInFlightRef.current = false;
    }
  }, [effectiveScopeKey, isCurrentScope]);

  const getTask = useCallback(
    async (taskId: string): Promise<GlobalTask | null> => {
      const fn = transportRef.current;
      if (!fn) {
        throw new Error(tRef.current('当前未连接中心服务，无法加载任务详情', 'Not connected to Center; unable to load task details'));
      }
      const scopeAtStart = effectiveScopeKey;
      const epochAtStart = scopeEpochRef.current;
      const seqAtStart = mutationSeqRef.current;
      try {
        const res = await fn({ action: 'get', taskId });
        if (!isCurrentScope(scopeAtStart, epochAtStart)) {
          return null;
        }
        const task = res?.task as GlobalTask | undefined;
        if (!task || !task.id) {
          throw new Error(tRef.current('任务响应缺少有效的任务数据', 'Task response is missing valid task data'));
        }
        const deletedSeq = deletedAtSeqRef.current.get(task.id);
        if (deletedSeq !== undefined && seqAtStart <= deletedSeq) {
          return null;
        }
        const winner = pickNewerTask(pinnedByGetRef.current.get(task.id), task);
        pinnedByGetRef.current.set(task.id, winner);
        settlePendingPinChecks(pendingPinChecksRef.current, [winner.id]);
        setScopedState(prev => {
          if (prev.scopeKey !== scopeAtStart || !isCurrentScope(scopeAtStart, epochAtStart)) {
            return prev;
          }
          return {
            ...prev,
            tasks: upsertTaskList(prev.tasks, winner),
          };
        });
        return winner;
      } catch (err) {
        if (isTaskNotFoundError(err)) {
          if (isCurrentScope(scopeAtStart, epochAtStart)) {
            const hadLocal =
              pinnedByGetRef.current.has(taskId) ||
              tasksRef.current.some(item => item.id === taskId);
            if (hadLocal) {
              const deleteSeq = (mutationSeqRef.current += 1);
              deletedAtSeqRef.current.set(taskId, deleteSeq);
              mutationSeqRef.current += 1;
            } else {
              const known = deletedAtSeqRef.current.get(taskId);
              if (known === undefined || known < seqAtStart) {
                deletedAtSeqRef.current.set(taskId, seqAtStart);
              }
            }
            pinnedByGetRef.current.delete(taskId);
            settlePendingPinChecks(pendingPinChecksRef.current, [taskId]);
            setScopedState(prev => {
              if (prev.scopeKey !== scopeAtStart || !isCurrentScope(scopeAtStart, epochAtStart)) return prev;
              if (!prev.tasks.some(item => item.id === taskId)) return prev;
              return {
                ...prev,
                tasks: prev.tasks.filter(item => item.id !== taskId),
              };
            });
          }
          return null;
        }
        throw err;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [effectiveScopeKey, hasTransport, isCurrentScope],
  );

  /**
   * Targeted post-reset check for unresolved pinned tasks missing from the
   * reloaded list window under `feedEpoch`: confirms real history/truncated
   * pins and drops offline-deleted ones (404 TASK_NOT_FOUND only). Transient
   * failures leave only the failed IDs pending for the next normal sync; empty
   * pending set performs zero reads in steady state.
   */
  const reconcilePendingPins = useCallback(
    async (feedEpoch: string, scopeAtStart: string, epochAtStart: number): Promise<void> => {
      const fn = transportRef.current;
      if (
        !fn ||
        pendingPinChecksRef.current.epoch !== feedEpoch ||
        pendingPinChecksRef.current.ids.size === 0
      ) {
        return;
      }
      await reconcilePinnedTasksAfterReset({
        pinnedByGet: pinnedByGetRef.current,
        pendingState: pendingPinChecksRef.current,
        expectedEpoch: feedEpoch,
        fetchTask: async (taskId) => {
          const res = await fn({ action: 'get', taskId });
          return (res?.task as GlobalTask | undefined) ?? null;
        },
        isCurrentScope: () => isCurrentScope(scopeAtStart, epochAtStart),
        getMutationSeq: () => mutationSeqRef.current,
        isDeletedSince: (taskId, seqAtStart) => {
          const deletedSeq = deletedAtSeqRef.current.get(taskId);
          return deletedSeq !== undefined && seqAtStart <= deletedSeq;
        },
        onConfirmed: (fetched) => {
          const winner = pickNewerTask(pinnedByGetRef.current.get(fetched.id), fetched);
          pinnedByGetRef.current.set(fetched.id, winner);
          setScopedState(prev => {
            if (prev.scopeKey !== scopeAtStart || !isCurrentScope(scopeAtStart, epochAtStart)) {
              return prev;
            }
            const next = upsertTaskList(prev.tasks, winner);
            return next === prev.tasks ? prev : { ...prev, tasks: sortTasksDesc(next) };
          });
        },
        onNotFound: (taskId, pinnedBefore) => {
          const currentPin = pinnedByGetRef.current.get(taskId);
          if (
            currentPin &&
            pinnedBefore &&
            (currentPin.revision > pinnedBefore.revision ||
              (currentPin.revision === pinnedBefore.revision &&
                currentPin.updatedAt > pinnedBefore.updatedAt))
          ) {
            return;
          }
          const deleteSeq = (mutationSeqRef.current += 1);
          deletedAtSeqRef.current.set(taskId, deleteSeq);
          mutationSeqRef.current += 1;
          pinnedByGetRef.current.delete(taskId);
          setScopedState(prev => {
            if (prev.scopeKey !== scopeAtStart || !isCurrentScope(scopeAtStart, epochAtStart)) {
              return prev;
            }
            if (!prev.tasks.some(item => item.id === taskId)) return prev;
            return {
              ...prev,
              tasks: prev.tasks.filter(item => item.id !== taskId),
            };
          });
        },
      });
    },
    [isCurrentScope],
  );

  /**
   * One change-feed step. 'synced': the feed is explicitly confirmed and the
   * list is current; 'unsupported': not confirmed (older Center/broker), use
   * the legacy poll; 'error': transient failure, fall back for this round.
   */
  const syncViaFeed = useCallback(
    async (feed: TaskChangeFeed): Promise<'synced' | 'unsupported' | 'error'> => {
      const scopeAtStart = effectiveScopeKey;
      const epochAtStart = scopeEpochRef.current;
      const seqAtStart = mutationSeqRef.current;
      let result: TaskChangesResult | null;
      try {
        result = readTaskChangesResult(await feed.fetchChanges(feedCursorRef.current));
      } catch {
        return 'error';
      }
      if (!isCurrentScope(scopeAtStart, epochAtStart) || !result) return 'error';
      if (!result.supported) {
        feedCursorRef.current = null;
        clearPendingPinChecks(pendingPinChecksRef.current);
        return 'unsupported';
      }
      if (result.reset) {
        // First load / Center restart / stale cursor: one paginated reload. The
        // cursor predates it, so changes racing with it arrive next round.
        const outcome = await runRefresh(includeHistoryRef.current);
        if (!outcome.applied || !isCurrentScope(scopeAtStart, epochAtStart)) return 'error';
        queuePendingPinChecksForReset(
          pendingPinChecksRef.current,
          result.epoch,
          pinnedByGetRef.current,
          outcome.listedIds,
        );
        await reconcilePendingPins(result.epoch, scopeAtStart, epochAtStart);
        if (!isCurrentScope(scopeAtStart, epochAtStart)) return 'error';
      } else {
        applyTaskChanges(result.tasks, result.removedIds, scopeAtStart, epochAtStart, seqAtStart);
        if (
          pendingPinChecksRef.current.epoch === result.epoch &&
          pendingPinChecksRef.current.ids.size > 0
        ) {
          await reconcilePendingPins(result.epoch, scopeAtStart, epochAtStart);
          if (!isCurrentScope(scopeAtStart, epochAtStart)) return 'error';
        }
      }
      feedCursorRef.current = { epoch: result.epoch, seq: result.seq };
      return 'synced';
    },
    [effectiveScopeKey, isCurrentScope, runRefresh, reconcilePendingPins, applyTaskChanges],
  );

  useEffect(() => {
    if (!enabled || !transport || !visible) return;
    let disposed = false;
    let running = false;
    let rerun = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const interval = Math.max(1000, pollIntervalMs);
    const feed = changeFeed;

    // Legacy: full poll every `interval`. Change feed (explicitly confirmed):
    // pull only deltas on `changed`, re-probe on `capabilities`, and re-read an
    // (empty) delta at a low safety interval. Becoming visible again restarts
    // this effect, which catches up from the stored cursor.
    const run = async () => {
      if (disposed) return;
      if (running) {
        rerun = true;
        return;
      }
      running = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      let next = interval;
      try {
        const outcome = feed ? await syncViaFeed(feed) : 'unsupported';
        if (disposed) return;
        if (outcome === 'synced') {
          next = CHANGE_FEED_SAFETY_INTERVAL_MS;
          if (includeHistoryRef.current && !historyLoadedRef.current) void loadHistory();
        } else if (outcome === 'unsupported' || !loadedRef.current) {
          if (outcome === 'unsupported') {
            feedCursorRef.current = null;
            clearPendingPinChecks(pendingPinChecksRef.current);
          }
          await refresh();
        }
      } finally {
        running = false;
      }
      if (disposed) return;
      if (rerun) {
        rerun = false;
        void run();
        return;
      }
      timer = setTimeout(() => {
        void run();
      }, next);
    };

    const unsubscribe = feed ? feed.subscribe(() => { void run(); }) : undefined;
    void run();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      unsubscribe?.();
    };
  }, [enabled, transport, visible, pollIntervalMs, refresh, changeFeed, syncViaFeed, loadHistory]);

  // Done history only when asked for (e.g. task board open), once per load.
  // Skips the initial mount when runRefresh(true) is already starting; runs
  // immediately when switching from chat background to task board.
  useEffect(() => {
    if (!includeHistory || !enabled || !transport || !visible) return;
    if (
      !historyLoadedRef.current &&
      !inFlightRefreshRef.current?.withHistory &&
      (feedCursorRef.current !== null || loadedRef.current)
    ) {
      void loadHistory();
    }
  }, [includeHistory, enabled, transport, visible, loadHistory]);

  const runTaskAction = useCallback(
    async (
      input: Record<string, unknown>,
      scopeAtStart = effectiveScopeKey,
      epochAtStart = scopeEpochRef.current,
    ): Promise<GlobalTask> => {
      const fn = transportRef.current;
      if (!fn) {
        throw new Error(tRef.current('当前未连接中心服务，无法同步任务', 'Not connected to Center; unable to sync task'));
      }
      if (!isCurrentScope(scopeAtStart, epochAtStart)) {
        throw new Error(tRef.current('当前任务上下文已切换，请重试', 'Task context changed; please retry'));
      }
      const mySeq = (mutationSeqRef.current += 1);
      const res = await fn(input);
      const task = res?.task as GlobalTask | undefined;
      if (!task || !task.id) {
        throw new Error(tRef.current('任务响应缺少有效的任务数据', 'Task response is missing valid task data'));
      }
      if (!isCurrentScope(scopeAtStart, epochAtStart)) {
        return task;
      }
      const deletedSeq = deletedAtSeqRef.current.get(task.id);
      if (deletedSeq !== undefined && mySeq <= deletedSeq) {
        return task;
      }
      if (pinnedByGetRef.current.has(task.id)) {
        pinnedByGetRef.current.set(
          task.id,
          pickNewerTask(pinnedByGetRef.current.get(task.id), task),
        );
      }
      settlePendingPinChecks(pendingPinChecksRef.current, [task.id]);
      setScopedState(prev => {
        if (prev.scopeKey !== scopeAtStart) return prev;
        return {
          ...prev,
          tasks: upsertTaskList(prev.tasks, task),
          loaded: true,
          error: null,
        };
      });
      return task;
    },
    [effectiveScopeKey, isCurrentScope],
  );

  const resolveExpectedRevision = useCallback(
    async (
      taskId: string,
      explicitRevision: number | undefined,
      scopeAtStart: string,
      epochAtStart: number,
    ): Promise<number> => {
      if (typeof explicitRevision === 'number' && Number.isFinite(explicitRevision)) {
        return explicitRevision;
      }
      const cached =
        tasksRef.current.find(item => item.id === taskId) ?? pinnedByGetRef.current.get(taskId);
      if (cached) {
        return cached.revision;
      }
      const fetched = await getTask(taskId);
      if (!isCurrentScope(scopeAtStart, epochAtStart)) {
        throw new Error(tRef.current('当前任务上下文已切换，请重试', 'Task context changed; please retry'));
      }
      if (!fetched) {
        throw new Error(tRef.current('任务不存在或已删除', 'Task does not exist or has been deleted'));
      }
      return fetched.revision;
    },
    [getTask, isCurrentScope],
  );

  const createTask = useCallback(
    async (input: { text: string; title?: string }): Promise<GlobalTask> => {
      const scopeAtStart = effectiveScopeKey;
      const epochAtStart = scopeEpochRef.current;
      const draftKeyAtStart = draftStorageKeyRef.current;
      const text = input.text.trim();
      const title = input.title?.trim();
      const task = await runTaskAction(
        {
          action: 'create',
          text,
          ...(title ? { title } : {}),
          origin: { kind: 'ui', label: '' },
        },
        scopeAtStart,
        epochAtStart,
      );
      if (isCurrentScope(scopeAtStart, epochAtStart)) {
        writeDraftStorage(draftKeyAtStart, '');
        if (draftStorageKeyRef.current === draftKeyAtStart) {
          setDraftState({
            scopeKey: scopeAtStart,
            storageKey: draftKeyAtStart,
            value: '',
            showSaved: false,
          });
        }
      }
      return task;
    },
    [effectiveScopeKey, isCurrentScope, runTaskAction],
  );

  const updateTask = useCallback(
    (input: Record<string, unknown> & { taskId: string }) =>
      runTaskAction({ ...input, action: 'update' }),
    [runTaskAction],
  );

  const confirmPlan = useCallback(
    async (taskId: string, expectedRevision?: number): Promise<GlobalTask> => {
      const scopeAtStart = effectiveScopeKey;
      const epochAtStart = scopeEpochRef.current;
      const rev = await resolveExpectedRevision(
        taskId,
        expectedRevision,
        scopeAtStart,
        epochAtStart,
      );
      return runTaskAction(
        { action: 'confirm_plan', taskId, expectedRevision: rev },
        scopeAtStart,
        epochAtStart,
      );
    },
    [effectiveScopeKey, resolveExpectedRevision, runTaskAction],
  );

  const answerPrompt = useCallback(
    async (taskId: string, answer: string, expectedRevision?: number): Promise<GlobalTask> => {
      const scopeAtStart = effectiveScopeKey;
      const epochAtStart = scopeEpochRef.current;
      const rev = await resolveExpectedRevision(
        taskId,
        expectedRevision,
        scopeAtStart,
        epochAtStart,
      );
      return runTaskAction(
        { action: 'answer_prompt', taskId, answer, expectedRevision: rev },
        scopeAtStart,
        epochAtStart,
      );
    },
    [effectiveScopeKey, resolveExpectedRevision, runTaskAction],
  );

  const resolveAdoptionScope = useCallback(
    async (
      taskId: string,
      scope: 'keep' | 'redo',
      expectedRevision?: number,
    ): Promise<GlobalTask> => {
      const scopeAtStart = effectiveScopeKey;
      const epochAtStart = scopeEpochRef.current;
      const rev = await resolveExpectedRevision(
        taskId,
        expectedRevision,
        scopeAtStart,
        epochAtStart,
      );
      return runTaskAction(
        { action: 'resolve_adoption_scope', taskId, scope, expectedRevision: rev },
        scopeAtStart,
        epochAtStart,
      );
    },
    [effectiveScopeKey, resolveExpectedRevision, runTaskAction],
  );

  const dismissAdoption = useCallback(
    (taskId: string) => runTaskAction({ action: 'dismiss_adoption', taskId }),
    [runTaskAction],
  );

  const deleteTask = useCallback(
    async (taskId: string): Promise<void> => {
      const fn = transportRef.current;
      if (!fn) {
        throw new Error(tRef.current('当前未连接中心服务，无法删除任务', 'Not connected to Center; unable to delete task'));
      }
      const scopeAtStart = effectiveScopeKey;
      const epochAtStart = scopeEpochRef.current;
      const mySeq = (mutationSeqRef.current += 1);
      await fn({ action: 'delete', taskId });
      if (!isCurrentScope(scopeAtStart, epochAtStart)) {
        return;
      }
      deletedAtSeqRef.current.set(taskId, mySeq);
      // Requests started after delete completes use seq > mySeq; older in-flight ones stay <= mySeq.
      mutationSeqRef.current += 1;
      pinnedByGetRef.current.delete(taskId);
      settlePendingPinChecks(pendingPinChecksRef.current, [taskId]);
      setScopedState(prev =>
        prev.scopeKey === scopeAtStart
          ? {
              ...prev,
              tasks: prev.tasks.filter(item => item.id !== taskId),
              error: null,
            }
          : prev,
      );
    },
    [effectiveScopeKey, isCurrentScope],
  );

  const waitingCount = useMemo(() => countWaitingTasks(exposedTasks), [exposedTasks]);

  return useMemo(
    () => ({
      tasks: exposedTasks,
      loading: exposedLoading,
      loaded: exposedLoaded,
      error: exposedError,
      waitingCount,
      activeTruncated: exposedActiveTruncated,
      historyTruncated: exposedHistoryTruncated,
      createDraft: exposedCreateDraft,
      setCreateDraft,
      showDraftSaved: exposedShowDraftSaved,
      markDraftLeftUnpublished,
      refresh,
      getTask,
      createTask,
      updateTask,
      confirmPlan,
      answerPrompt,
      resolveAdoptionScope,
      dismissAdoption,
      deleteTask,
    }),
    [
      exposedTasks,
      exposedLoading,
      exposedLoaded,
      exposedError,
      waitingCount,
      exposedActiveTruncated,
      exposedHistoryTruncated,
      exposedCreateDraft,
      setCreateDraft,
      exposedShowDraftSaved,
      markDraftLeftUnpublished,
      refresh,
      getTask,
      createTask,
      updateTask,
      confirmPlan,
      answerPrompt,
      resolveAdoptionScope,
      dismissAdoption,
      deleteTask,
    ],
  );
}
