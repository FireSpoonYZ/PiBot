// host-core/relay-live.js
// Module 14: bounded correlation table for relayed live observations. Stores
// only the exact client/host connection objects, watchId/routeId/
// targetDeviceId/target, the last sequence + conversationId and an opening
// deadline — never snapshots/docs/args; payload exists only on the current
// call stack while a frame is forwarded.
import { randomUUID } from 'node:crypto';
import {
  LIVE_OPEN_TIMEOUT_MS,
  LIVE_MAX_CLIENT_SUBSCRIPTIONS,
  LIVE_MAX_HOST_SUBSCRIPTIONS,
  LIVE_MAX_SUBSCRIPTIONS,
  LIVE_MAX_CLIENT_SCOPE_SUBSCRIPTIONS,
  LIVE_MAX_HOST_SCOPE_SUBSCRIPTIONS,
  LIVE_MAX_SCOPE_SUBSCRIPTIONS,
  normalizeLiveSnapshot,
  normalizeLiveUpdate,
  normalizeScopeSnapshot,
  normalizeScopeUpdate,
} from './remote-live-protocol.js';

export {
  LIVE_OPEN_TIMEOUT_MS,
  LIVE_MAX_CLIENT_SUBSCRIPTIONS,
  LIVE_MAX_HOST_SUBSCRIPTIONS,
  LIVE_MAX_SUBSCRIPTIONS,
  LIVE_MAX_CLIENT_SCOPE_SUBSCRIPTIONS,
  LIVE_MAX_HOST_SCOPE_SUBSCRIPTIONS,
  LIVE_MAX_SCOPE_SUBSCRIPTIONS,
};

function isScopeRecord(record) {
  return record.target?.kind === 'scopes';
}

export function openLiveRoutes() {
  // No per-client index: reads scan the bounded byRouteId table like
  // controlRoutes, so no per-connection map survives a disconnect.
  // Scope directory routes use an isolated bounded quota so they never starve
  // primary / work / browser live subscriptions.
  const byRouteId = new Map();

  // Video shares an encoder and has no chat snapshot. Keep the global
  // route budget, without consuming primary/work/browser observation slots.
  function usesChatSlot(record) {
    return !isScopeRecord(record) && record.target?.kind !== 'shower';
  }

  function countClient(client) {
    let n = 0;
    for (const record of byRouteId.values()) {
      if (usesChatSlot(record) && record.client === client) n += 1;
    }
    return n;
  }

  function countHost(host) {
    let n = 0;
    for (const record of byRouteId.values()) {
      if (usesChatSlot(record) && record.host === host) n += 1;
    }
    return n;
  }

  function countClientScopes(client) {
    let n = 0;
    for (const record of byRouteId.values()) {
      if (isScopeRecord(record) && record.client === client) n += 1;
    }
    return n;
  }

  function countHostScopes(host) {
    let n = 0;
    for (const record of byRouteId.values()) {
      if (isScopeRecord(record) && record.host === host) n += 1;
    }
    return n;
  }

  function size() {
    let n = 0;
    for (const record of byRouteId.values()) {
      if (!isScopeRecord(record)) n += 1;
    }
    return n;
  }

  function scopeSize() {
    let n = 0;
    for (const record of byRouteId.values()) {
      if (isScopeRecord(record)) n += 1;
    }
    return n;
  }

  return {
    open(client, watchId, host, targetDeviceId, target, delta = false) {
      const isScope = target?.kind === 'scopes';
      if (isScope) {
        if (
          scopeSize() >= LIVE_MAX_SCOPE_SUBSCRIPTIONS ||
          countClientScopes(client) >= LIVE_MAX_CLIENT_SCOPE_SUBSCRIPTIONS ||
          countHostScopes(host) >= LIVE_MAX_HOST_SCOPE_SUBSCRIPTIONS
        ) {
          return null;
        }
      } else if (
        size() >= LIVE_MAX_SUBSCRIPTIONS ||
        (target?.kind !== 'shower' && (countClient(client) >= LIVE_MAX_CLIENT_SUBSCRIPTIONS ||
          countHost(host) >= LIVE_MAX_HOST_SUBSCRIPTIONS))
      ) {
        return null;
      }
      const record = {
        client,
        watchId,
        host,
        targetDeviceId,
        target,
        // true only when both hops negotiated primary-delta-v1 on a primary
        // route; the Host is told so in live-request and may then send updates.
        delta: delta === true && target?.kind === 'primary',
        routeId: randomUUID(),
        seq: null,
        conversationId: null,
        opening: true,
        openingDeadline: Date.now() + LIVE_OPEN_TIMEOUT_MS,
      };
      byRouteId.set(record.routeId, record);
      return record;
    },
    findByRoute(routeId) {
      return byRouteId.get(routeId);
    },
    findByClientWatch(client, watchId) {
      for (const record of byRouteId.values()) {
        if (record.client === client && record.watchId === watchId) return record;
      }
      return undefined;
    },
    remove(routeId) {
      const record = byRouteId.get(routeId);
      if (record !== undefined) byRouteId.delete(routeId);
      return record;
    },
    listForClient(client) {
      return [...byRouteId.values()].filter((record) => record.client === client);
    },
    listForHost(host) {
      return [...byRouteId.values()].filter((record) => record.host === host);
    },
    countClient,
    countHost,
    countClientScopes,
    countHostScopes,
    size,
    scopeSize,
    expiredOpening(now) {
      return [...byRouteId.values()].filter(
        (record) => record.opening && record.openingDeadline <= now
      );
    },
    // Validate a host-supplied snapshot/update against the stored target and
    // per-route monotonic sequence / conversationId transition rules. Returns
    // the normalized frame on success; on violation the caller closes the host
    // and nothing is forwarded. No payload is retained in the record: an update
    // is only accepted on a delta route, after a snapshot, and when its
    // baseSequence is exactly the last forwarded sequence (ordered hop, so any
    // gap is a Host protocol error, never something to patch up here).
    applyFrame(record, frame, options) {
      if (isScopeRecord(record)) {
        if (frame !== null && typeof frame === 'object' && frame.type === 'scope-update') {
          let update;
          try {
            update = normalizeScopeUpdate(frame, record.target, options);
          } catch {
            return { ok: false };
          }
          if (
            update.deviceId !== record.targetDeviceId ||
            record.seq === null ||
            update.baseSequence !== record.seq
          ) {
            return { ok: false };
          }
          record.seq = update.sequence;
          return { ok: true, snapshot: update };
        }
        let snapshot;
        try {
          snapshot = normalizeScopeSnapshot(frame, record.target, options);
        } catch {
          return { ok: false };
        }
        if (snapshot.deviceId !== record.targetDeviceId) {
          return { ok: false };
        }
        if (record.seq !== null && snapshot.sequence <= record.seq) {
          return { ok: false };
        }
        record.seq = snapshot.sequence;
        if (record.opening) {
          record.opening = false;
          delete record.openingDeadline;
        }
        return { ok: true, snapshot };
      }
      if (frame !== null && typeof frame === 'object' && frame.type === 'update') {
        let update;
        try {
          update = normalizeLiveUpdate(frame, record.target, options);
        } catch {
          return { ok: false };
        }
        if (
          !record.delta ||
          record.seq === null ||
          record.conversationId === null ||
          update.baseSequence !== record.seq ||
          update.conversationId !== record.conversationId
        ) {
          return { ok: false };
        }
        record.seq = update.sequence;
        return { ok: true, snapshot: update };
      }
      let snapshot;
      try {
        snapshot = normalizeLiveSnapshot(frame, record.target, options);
      } catch {
        return { ok: false };
      }
      if (record.seq !== null && snapshot.sequence <= record.seq) {
        return { ok: false };
      }
      if (
        record.conversationId !== null &&
        (snapshot.conversationId === null ||
          snapshot.conversationId !== record.conversationId)
      ) {
        return { ok: false };
      }
      record.seq = snapshot.sequence;
      if (record.conversationId === null) {
        record.conversationId = snapshot.conversationId;
      }
      if (record.opening) {
        record.opening = false;
        delete record.openingDeadline;
      }
      return { ok: true, snapshot };
    },
    clear() {
      byRouteId.clear();
    },
  };
}
