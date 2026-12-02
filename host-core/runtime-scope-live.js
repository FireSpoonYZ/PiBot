// Scope directory live producer: watches local messages.sqlite mutations
// (in-process post-commit bus + active-watch-only PRAGMA data_version fallback
// for cross-process commits) and emits bounded scope-snapshot / scope-update
// frames filtered by scopeKind or scopeId. Never broadcasts message bodies.
import { assertId, messageError } from './message-protocol.js';
import {
  MAX_SCOPE_DIRECTORY_ITEMS,
  MAX_SCOPE_DIRECTORY_DELETED,
  MAX_SCOPE_LIVE_JSON_BYTES,
} from './scope-protocol.js';
import { onMessageStoreChange } from './message-store.js';

const DATA_VERSION_POLL_MS = 500;
const SNAPSHOT_BUDGET_BYTES = MAX_SCOPE_LIVE_JSON_BYTES - 1024;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeWatchOptions(options) {
  if (options === undefined || options === null) {
    return { scopeKind: null, scopeId: null, signal: undefined };
  }
  if (!isPlainObject(options)) {
    throw messageError('INVALID_ARGUMENT', 'watchScopes options must be an object');
  }
  for (const key of Object.keys(options)) {
    if (key !== 'scopeKind' && key !== 'scopeId' && key !== 'signal') {
      throw messageError('INVALID_ARGUMENT', `watchScopes options has unknown field: ${key}`);
    }
  }
  let scopeKind = null;
  if (options.scopeKind !== undefined && options.scopeKind !== null) {
    if (options.scopeKind !== 'room' && options.scopeKind !== 'dm') {
      throw messageError('INVALID_ARGUMENT', "scopeKind must be 'room' or 'dm'");
    }
    scopeKind = options.scopeKind;
  }
  let scopeId = null;
  if (options.scopeId !== undefined && options.scopeId !== null) {
    assertId(options.scopeId, 'scopeId');
    scopeId = options.scopeId;
  }
  if (scopeKind !== null && scopeId !== null) {
    throw messageError('INVALID_ARGUMENT', 'scopeKind and scopeId are mutually exclusive');
  }
  return { scopeKind, scopeId, signal: options.signal ?? undefined };
}

function filterKeyOf(scopeKind, scopeId) {
  if (scopeId !== null) return 'id:' + scopeId;
  if (scopeKind !== null) return 'kind:' + scopeKind;
  return 'all';
}

export function createScopeLive({ host, runMessageOperation }) {
  const watches = new Set();
  const inflight = new Set();
  let closed = false;
  let unsubscribeStore = null;
  let dataVersionTimer = null;
  let lastDataVersion = null;
  let refreshing = false;
  let refreshQueued = false;
  let pollingVersion = false;

  const track = (promise) => {
    inflight.add(promise);
    const cleanup = () => { inflight.delete(promise); };
    promise.then(cleanup, cleanup);
    return promise;
  };

  function teardownBacking() {
    if (unsubscribeStore) {
      try { unsubscribeStore(); } catch { /* ignore */ }
      unsubscribeStore = null;
    }
    if (dataVersionTimer) {
      clearInterval(dataVersionTimer);
      dataVersionTimer = null;
    }
    lastDataVersion = null;
  }

  function ensureBacking() {
    if (closed || watches.size === 0) return;
    if (!unsubscribeStore) {
      unsubscribeStore = onMessageStoreChange(host.dataRoot, () => {
        scheduleRefresh();
      });
    }
    if (!dataVersionTimer) {
      dataVersionTimer = setInterval(() => {
        if (closed || watches.size === 0 || refreshing || pollingVersion) return;
        pollingVersion = true;
        track(
          runMessageOperation((log) => log.getDataVersion())
            .then((version) => {
              if (closed || watches.size === 0) return;
              if (lastDataVersion === null) {
                lastDataVersion = version;
              } else if (version !== lastDataVersion) {
                lastDataVersion = version;
                scheduleRefresh();
              }
            })
            .catch(() => { /* runtime closing or transient read failure */ })
            .finally(() => {
              pollingVersion = false;
            })
        );
      }, DATA_VERSION_POLL_MS);
      dataVersionTimer.unref();
    }
  }

  function scheduleRefresh() {
    if (closed || watches.size === 0) return;
    if (refreshing) {
      refreshQueued = true;
      return;
    }
    refreshing = true;
    queueMicrotask(() => {
      if (closed || watches.size === 0) {
        refreshing = false;
        refreshQueued = false;
        return;
      }
      track(runRefreshPump());
    });
  }

  async function runRefreshPump() {
    try {
      while (!closed && watches.size > 0) {
        refreshQueued = false;
        const groups = new Map();
        for (const watch of watches) {
          let group = groups.get(watch._filterKey);
          if (!group) {
            group = { scopeKind: watch._scopeKind, scopeId: watch._scopeId, watches: [] };
            groups.set(watch._filterKey, group);
          }
          group.watches.push(watch);
        }
        if (groups.size === 0) break;

        let result;
        try {
          result = await runMessageOperation((log) => {
            const snapshots = new Map();
            for (const [key, group] of groups) {
              const snapshot = log.readScopeDirectorySnapshot({
                scopeKind: group.scopeKind,
                scopeId: group.scopeId,
                maxItems: MAX_SCOPE_DIRECTORY_ITEMS,
                maxDeleted: MAX_SCOPE_DIRECTORY_DELETED,
                maxBytes: SNAPSHOT_BUDGET_BYTES,
              });
              const watermark = snapshot.truncated && group.scopeId === null
                ? log.readScopeDirectoryWatermark(group.scopeKind)
                : null;
              snapshots.set(key, { snapshot, watermark });
            }
            return { dataVersion: log.getDataVersion(), snapshots };
          });
        } catch {
          if (closed) break;
          // 瞬态读错不破坏已有连接；下一次 store 变更或 data_version 检查重试。
          break;
        }

        if (closed) break;
        lastDataVersion = result.dataVersion;
        for (const [key, group] of groups) {
          const entry = result.snapshots.get(key);
          if (!entry) continue;
          for (const watch of group.watches) {
            if (!watches.has(watch)) continue;
            watch._applySnapshot(entry.snapshot, entry.watermark);
          }
        }
        if (!refreshQueued) break;
      }
    } finally {
      refreshing = false;
      if (refreshQueued && !closed && watches.size > 0) {
        refreshQueued = false;
        scheduleRefresh();
      }
    }
  }

  function createWatch(initialSnapshot, { scopeKind, scopeId, signal }, initialWatermark = null) {
    let sequence = 0;
    let currentMap = new Map();
    for (const entry of initialSnapshot.items) {
      currentMap.set(entry.scope.scopeId, { entry, fingerprint: JSON.stringify(entry) });
    }
    let currentDeleted = new Set(initialSnapshot.deletedScopeIds);
    let currentTruncated = Boolean(initialSnapshot.truncated);
    let currentWatermark = currentTruncated ? initialWatermark : null;

    let started = false;
    let ended = false;
    let listener = null;
    let removeAbort = null;
    let resolveClosed;
    const closedPromise = new Promise((resolve) => {
      resolveClosed = resolve;
    });

    const filterFields = () => ({
      ...(scopeKind !== null ? { scopeKind } : {}),
      ...(scopeId !== null ? { scopeId } : {}),
    });

    const sortedDeleted = () => [...currentDeleted].sort(compareCodeUnit);

    const buildSnapshotFrame = () => ({
      type: 'scope-snapshot',
      deviceId: host.deviceId,
      sequence,
      ...filterFields(),
      items: [...currentMap.values()].map((item) => item.entry),
      deletedScopeIds: sortedDeleted(),
      truncated: currentTruncated,
    });

    const end = (reason) => {
      if (ended) return;
      ended = true;
      listener = null;
      if (removeAbort) {
        try { removeAbort(); } catch { /* ignore */ }
        removeAbort = null;
      }
      watches.delete(watch);
      if (watches.size === 0) teardownBacking();
      resolveClosed({ reason });
    };

    const deliver = (frame) => {
      if (ended || !started || !listener) return;
      try {
        listener(frame);
      } catch {
        end('listener_error');
      }
    };

    const applySnapshot = (nextSnapshot, nextWatermark = null) => {
      if (ended) return;
      const nextMap = new Map();
      const upsert = [];
      for (const entry of nextSnapshot.items) {
        const fingerprint = JSON.stringify(entry);
        const sid = entry.scope.scopeId;
        nextMap.set(sid, { entry, fingerprint });
        const prev = currentMap.get(sid);
        if (!prev || prev.fingerprint !== fingerprint) {
          upsert.push(entry);
        }
      }
      const nextDeleted = new Set(nextSnapshot.deletedScopeIds);
      const deletedScopeIds = [];
      for (const sid of nextDeleted) {
        if (!currentDeleted.has(sid)) deletedScopeIds.push(sid);
      }
      deletedScopeIds.sort(compareCodeUnit);

      const removedScopeIds = [];
      for (const sid of currentMap.keys()) {
        if (!nextMap.has(sid) && !nextDeleted.has(sid)) {
          removedScopeIds.push(sid);
        }
      }
      removedScopeIds.sort(compareCodeUnit);

      const nextTruncated = Boolean(nextSnapshot.truncated);
      const effectiveNextWatermark = nextTruncated ? nextWatermark : null;
      const truncatedChanged = nextTruncated !== currentTruncated;
      // 仅截断目录（>200 项或字节受限）比较持久化目录水位，窗口外有真实变更时发无正文轻量化失效；
      // 未截断目录与无关 SQLite 写（ACK/outbox/其它 kind）不触发重传。
      const truncatedWatermarkChanged =
        nextTruncated &&
        currentTruncated &&
        effectiveNextWatermark !== null &&
        effectiveNextWatermark !== currentWatermark;
      if (
        upsert.length === 0 &&
        removedScopeIds.length === 0 &&
        deletedScopeIds.length === 0 &&
        !truncatedChanged &&
        !truncatedWatermarkChanged
      ) {
        return;
      }

      const baseSequence = sequence;
      sequence += 1;
      currentMap = nextMap;
      currentDeleted = nextDeleted;
      currentTruncated = nextTruncated;
      currentWatermark = effectiveNextWatermark;

      if (!started) return;

      const includeTruncated = truncatedChanged || nextTruncated;
      const updateFrame = {
        type: 'scope-update',
        deviceId: host.deviceId,
        sequence,
        baseSequence,
        ...filterFields(),
        upsert,
        removedScopeIds,
        deletedScopeIds,
        ...(includeTruncated ? { truncated: nextTruncated } : {}),
      };
      if (Buffer.byteLength(JSON.stringify(updateFrame), 'utf8') > MAX_SCOPE_LIVE_JSON_BYTES) {
        deliver(buildSnapshotFrame());
      } else {
        deliver(updateFrame);
      }
    };

    const watch = {
      _scopeKind: scopeKind,
      _scopeId: scopeId,
      _filterKey: filterKeyOf(scopeKind, scopeId),
      _applySnapshot: applySnapshot,
      get value() {
        return {
          deviceId: host.deviceId,
          sequence,
          scopeKind,
          scopeId,
          items: [...currentMap.values()].map((item) => item.entry),
          deletedScopeIds: sortedDeleted(),
          truncated: currentTruncated,
        };
      },
      snapshotFrame: buildSnapshotFrame,
      closed: closedPromise,
      start(onFrame) {
        if (typeof onFrame !== 'function') {
          throw messageError('INVALID_ARGUMENT', 'watch listener must be a function');
        }
        if (started) {
          throw messageError('INVALID_STATE', 'watch has already been started');
        }
        started = true;
        if (ended) return;
        listener = onFrame;
        deliver(buildSnapshotFrame());
      },
      async stop() {
        end('stopped');
      },
      _shutdown(reason) {
        end(reason);
      },
    };

    if (signal) {
      const onAbort = () => end('cancelled');
      if (signal.aborted) {
        end('cancelled');
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
        removeAbort = () => signal.removeEventListener('abort', onAbort);
      }
    }

    return watch;
  }

  function watchScopes(options = {}) {
    return track((async () => {
      const norm = normalizeWatchOptions(options);
      if (closed) {
        const w = createWatch(
          { deviceId: host.deviceId, items: [], deletedScopeIds: [], truncated: false },
          norm
        );
        w._shutdown('session_closed');
        return w;
      }
      // 先准备监听（即使尚未有 watch 也先记住版本号），再读初始快照，避免首帧与监听间漏变更。
      let initialChanged = false;
      const preUnsub = onMessageStoreChange(host.dataRoot, () => {
        initialChanged = true;
      });
      let initial;
      try {
        initial = await runMessageOperation((log) => {
          const snapshot = log.readScopeDirectorySnapshot({
            scopeKind: norm.scopeKind,
            scopeId: norm.scopeId,
            maxItems: MAX_SCOPE_DIRECTORY_ITEMS,
            maxDeleted: MAX_SCOPE_DIRECTORY_DELETED,
            maxBytes: SNAPSHOT_BUDGET_BYTES,
          });
          const watermark = snapshot.truncated && norm.scopeId === null
            ? log.readScopeDirectoryWatermark(norm.scopeKind)
            : null;
          return { snapshot, watermark, dataVersion: log.getDataVersion() };
        });
      } finally {
        preUnsub();
      }
      const watch = createWatch(initial.snapshot, norm, initial.watermark);
      if (closed) {
        watch._shutdown('session_closed');
        return watch;
      }
      if (norm.signal?.aborted) {
        watch._shutdown('cancelled');
        return watch;
      }
      watches.add(watch);
      lastDataVersion = initial.dataVersion;
      ensureBacking();
      if (initialChanged) scheduleRefresh();
      return watch;
    })());
  }

  async function close() {
    if (closed) return;
    closed = true;
    teardownBacking();
    for (const watch of [...watches]) {
      watch._shutdown('session_closed');
    }
    watches.clear();
    await Promise.allSettled([...inflight]);
  }

  return {
    watchScopes,
    close,
  };
}
