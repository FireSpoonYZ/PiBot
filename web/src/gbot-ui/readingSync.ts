import { isValidReadingBotGroups, isValidSyncedBotGroups, type ReadingBotGroups } from '../../../center-contract/reading-sync.js';
import type { ReadingPins, ReadingSyncRequest, ReadingSyncResponse, SyncedBotGroups } from '../../../host-core/desktop-client.js';
import { mergeSyncedGroups, sameSyncedGroups } from './botGroupSync.ts';
import { type ReadPoint, ReadingState, samePoint } from './readingState.ts';

interface GroupSnapshot {
  scope: string;
  editSeq: number;
  current: SyncedBotGroups;
  apply(synced: SyncedBotGroups): void;
}

interface Snapshot {
  points: Map<string, ReadPoint>;
  pins: string[];
  applyPins(keys: string[]): void;
  onRead(point: ReadPoint): void;
  groups?: GroupSnapshot;
}

const equal = (a: string[], b: string[]) => a.length === b.length && a.every((key, i) => key === b[i]);

/** Replay local edits over a new CAS revision without dropping pins on devices absent here. */
export function mergePinOrder(remote: string[], base: string[] | null, current: string[]): string[] {
  if (base && equal(base, current)) return remote;
  if (!base) return [...new Set([...remote, ...current])];
  const kept = current.filter(key => !base.includes(key) || remote.includes(key));
  const merged = remote.filter(key => !base.includes(key) || current.includes(key));
  // Adding or removing a pin doesn't implicitly undo a concurrent reorder.
  if (equal(base.filter(key => current.includes(key)), current.filter(key => base.includes(key)))) {
    return [...merged, ...kept.filter(key => !remote.includes(key))];
  }
  const ordered = kept.filter(key => remote.includes(key));
  let i = 0;
  return [...merged.map(key => ordered.includes(key) ? ordered[i++] : key),
    ...kept.filter(key => !remote.includes(key))];
}

function validPins(pins: ReadingPins): boolean {
  return Number.isSafeInteger(pins?.revision) && pins.revision >= 0 && Array.isArray(pins.keys) &&
    pins.keys.length <= 128 && new Set(pins.keys).size === pins.keys.length && pins.keys.every(key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key));
}

const syncedOf = ({ groups, previous }: ReadingBotGroups): SyncedBotGroups => ({ groups, previous });

/** Poll only while visible. A missing/old Center never blocks local reads. */
export function startReadingSync(
  state: ReadingState,
  snapshot: () => Snapshot,
  exchange: (input: ReadingSyncRequest) => Promise<ReadingSyncResponse>,
) {
  let disposed = false;
  let running = false;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let remotePins: ReadingPins | undefined;
  let remoteGroups: ReadingBotGroups | undefined;
  let nextOffset = 0;
  let nextRequestAt = 0;
  const hashes = new Map<string, string>();
  const hash = async (key: string) => {
    const cached = hashes.get(key);
    if (cached) return cached;
    const bytes = new TextEncoder().encode(JSON.stringify(['pibot-reading-v1', state.groupId, key]));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const result = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    hashes.set(key, result);
    return result;
  };
  const cycle = async () => {
    // Always negotiate membership before sharing even a digest with a newly selected Center.
    if (!remotePins) {
      const beforeJoin = state.groupId ? null : new Map(state.markers);
      const initial = await exchange({ keys: [] });
      if (disposed) return;
      if (initial.enabled === false) {
        if (state.groupId) {
          state.resetGroup();
          state.save();
        }
        return;
      }
      if (!initial.enabled || !initial.groupId || !validPins(initial.pins)) throw Error('Reading sync unavailable');
      if (initial.groupId !== state.groupId) {
        state.resetGroup(initial.groupId);
        // Only receipts made during this successful handshake belong to the new group.
        if (beforeJoin) {
          for (const [key, marker] of state.markers) {
            if (marker.confirmed && marker.stream && marker !== beforeJoin.get(key)) {
              state.pending.set(marker.stream, marker.position);
            }
          }
        }
        state.save();
      }
      remotePins = initial.pins;
      remoteGroups = isValidReadingBotGroups(initial.botGroups) ? initial.botGroups : undefined;
    }
    const { points, pins, groups } = snapshot();
    const groupId = state.groupId;
    const ids = new Map<string, string>();
    const queries = new Map<string, ReadPoint>();
    const base = state.pinBase;
    const pinIds = new Set([...points.keys(), ...pins, ...(base ?? [])]);
    await Promise.all([...pinIds].map(async key => ids.set(await hash(key), key)));
    const encode = (list: string[]) => list.map(key => hashes.get(key)!);
    const proposed = mergePinOrder(remotePins.keys, base && encode(base), encode(pins));
    // One bounded page per exchange; even a large directory must stay below 120 requests/min.
    const candidates = [...points.values()].filter(point => {
      const marker = state.markers.get(point.key);
      return point.stream && !(marker?.confirmed && samePoint(marker, point));
    });
    if (nextOffset >= candidates.length) nextOffset = 0;
    const page = candidates.slice(nextOffset, nextOffset + 256);
    await Promise.all(page.map(async point => queries.set(await hash(point.stream), point)));
    const changes = [...state.pending].slice(0, 256);
    const updates = await Promise.all(changes.map(async ([stream, position]) => ({ key: await hash(stream), position })));
    if (disposed || document.hidden) return;
    const sendPins = proposed.length <= 128 && !equal(proposed, remotePins.keys);
    const remoteGroupValue = remoteGroups ? syncedOf(remoteGroups) : undefined;
    const proposedGroups = remoteGroupValue && groups && (!state.groupBase || state.groupsDirty)
      ? mergeSyncedGroups(remoteGroupValue, state.groupBase, groups.current) : undefined;
    const groupsValid = !proposedGroups || isValidSyncedBotGroups(proposedGroups);
    const sendGroups = Boolean(
      proposedGroups && remoteGroupValue && groupsValid && !sameSyncedGroups(proposedGroups, remoteGroupValue),
    );
    nextRequestAt = performance.now() + 550;
    const result = await exchange({
      groupId, keys: [...queries.keys()],
      ...(updates.length ? { updates } : {}),
      ...(sendPins ? { pins: { revision: remotePins.revision, keys: proposed } } : {}),
      ...(sendGroups ? { botGroups: { revision: remoteGroups!.revision, ...proposedGroups! } } : {}),
    });
    if (disposed) return;
    if (result.enabled !== false && (!result.enabled || !result.groupId || !validPins(result.pins))) {
      throw Error('Invalid reading sync response');
    }
    if (!result.enabled || result.groupId !== groupId) {
      remotePins = undefined;
      remoteGroups = undefined;
      hashes.clear();
      state.resetGroup();
      state.save();
      dirty = result.enabled;
      return;
    }
    remotePins = result.pins;
    remoteGroups = isValidReadingBotGroups(result.botGroups) ? result.botGroups : undefined;
    nextOffset = nextOffset + page.length < candidates.length ? nextOffset + page.length : 0;
    const live = snapshot();
    let changed = false;
    for (const [key, position] of Object.entries(result.positions)) {
      const point = queries.get(key);
      if (!point || !Number.isSafeInteger(position) || position <= 0) continue;
      const current = live.points.get(point.key);
      if (!current || !samePoint(current, point)) continue;
      // Advance the jump-to-unread boundary even if another device only read part of a burst.
      let receipt = point;
      if (position < point.position) {
        const previous = state.markers.get(point.key);
        if (previous?.stream !== point.stream) continue;
        receipt = { ...previous, position };
      }
      if (state.confirm(receipt, false)) {
        changed = true;
        live.onRead(receipt);
      }
    }
    updates.forEach(({ key }, i) => {
      const [stream, sent] = changes[i];
      if (state.pending.get(stream) === sent && Number.isSafeInteger(result.positions[key]) && result.positions[key] >= sent) {
        state.pending.delete(stream);
        changed = true;
      }
    });
    if (sendPins && !equal(proposed, remotePins.keys)) {
      dirty = true; // Concurrent edit: replay on top of its revision on the next pass.
    } else if (proposed.length <= 128 && equal(live.pins, pins)) {
      const next = remotePins.keys.flatMap(key => ids.get(key) ?? []);
      if (!equal(pins, next)) live.applyPins(next);
      if (!state.pinBase || !equal(state.pinBase, next)) {
        state.pinBase = next;
        changed = true;
      }
    } else if (sendPins) {
      // An acknowledged pin may already have been unpinned again while awaiting this response.
      state.pinBase = pins;
      changed = true;
      dirty = true;
    }
    if (remoteGroups && groups && groupsValid) {
      const remoteValue = syncedOf(remoteGroups);
      if (!remoteGroupValue || (sendGroups && !sameSyncedGroups(proposedGroups!, remoteValue))) {
        dirty = true; // Newly enabled or concurrent edit: replay on top of its revision next pass.
      } else if (live.groups && live.groups.scope === groups.scope && live.groups.editSeq === groups.editSeq) {
        const baseChanged = !state.groupBase || !sameSyncedGroups(state.groupBase, remoteValue);
        // A lost layout cache can leave the sync base intact. Ignore local auto-sort and new bots.
        const needsRestore = baseChanged || remoteValue.groups.some(group => {
          const local = groups.current.groups.find(item => item.id === group.id);
          return !local || local.name !== group.name || group.keys.some(key => !local.keys.includes(key));
        });
        if (needsRestore && !sameSyncedGroups(groups.current, remoteValue)) live.groups.apply(remoteValue);
        if (baseChanged) {
          state.groupBase = remoteValue;
          changed = true;
        }
        if (state.groupsDirty) {
          state.groupsDirty = false;
          changed = true;
        }
      } else if (live.groups && live.groups.scope === groups.scope) {
        // An explicit edit landed while this request was in flight.
        if (sendGroups || (!state.groupBase && sameSyncedGroups(groups.current, remoteValue))) {
          state.groupBase = groups.current;
          changed = true;
        }
        if (state.groupBase && !state.groupsDirty) {
          state.groupsDirty = true;
          changed = true;
        }
        dirty = true;
      }
    }
    if (changed) state.save();
    if (candidates.length > 256 || state.pending.size > 0) dirty = true;
  };

  const run = async () => {
    if (disposed || document.hidden) return;
    if (running) { dirty = true; return; }
    const remaining = nextRequestAt - performance.now();
    if (remaining > 0) {
      timer = setTimeout(run, Math.min(remaining, 550));
      return;
    }
    running = true;
    dirty = false;
    try {
      await cycle();
      failures = 0;
    } catch {
      failures++;
    } finally {
      running = false;
      if (!disposed && !document.hidden) {
        const retry = Math.min(60_000, 2000 * 2 ** Math.min(5, failures));
        timer = setTimeout(run, failures ? retry : dirty ? 550 : remotePins ? 1200 : 60_000);
      }
    }
  };
  const wake = () => {
    clearTimeout(timer);
    if (!document.hidden) void run();
  };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
  void run();
  return {
    flush: () => { if (remotePins) wake(); },
    stop: () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    },
  };
}
