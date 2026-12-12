import type { ReadingPins, ReadingSyncRequest, ReadingSyncResponse } from '../../../host-core/desktop-client.js';
import { type ReadPoint, ReadingState, samePoint } from './readingState.ts';

interface Snapshot {
  points: Map<string, ReadPoint>;
  pins: string[];
  applyPins(keys: string[]): void;
  onRead(point: ReadPoint): void;
}

const equal = (a: string[], b: string[]) => a.length === b.length && a.every((key, i) => key === b[i]);

/** Replay local edits over a new CAS revision without dropping pins on devices absent here. */
export function mergePinOrder(remote: string[], base: string[] | null, current: string[]): string[] {
  if (base && equal(base, current)) return remote;
  if (!base) return [...new Set([...remote, ...current])];
  const kept = current.filter(key => !base.includes(key) || remote.includes(key));
  const merged = remote.filter(key => !base.includes(key) || current.includes(key));
  const ordered = kept.filter(key => remote.includes(key));
  let i = 0;
  return [...merged.map(key => ordered.includes(key) ? ordered[i++] : key),
    ...kept.filter(key => !remote.includes(key))];
}

function validPins(pins: ReadingPins): boolean {
  return Number.isSafeInteger(pins?.revision) && pins.revision >= 0 && Array.isArray(pins.keys) &&
    pins.keys.length <= 128 && pins.keys.every(key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key));
}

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
    const { points, pins } = snapshot();
    // Always negotiate membership before sharing even a digest with a newly selected Center.
    if (!remotePins) {
      const initial = await exchange({ keys: [] });
      if (disposed) return;
      if (initial.enabled === false) {
        if (state.groupId) {
          state.groupId = '';
          state.pending.clear();
          state.pinBase = null;
          state.save();
        }
        return;
      }
      if (!initial.enabled || !initial.groupId || !validPins(initial.pins)) throw Error('Reading sync unavailable');
      if (initial.groupId !== state.groupId) {
        state.pending.clear();
        state.pinBase = null;
        state.groupId = initial.groupId;
        state.save();
      }
      remotePins = initial.pins;
    }
    const groupId = state.groupId;
    const ids = new Map<string, string>();
    const queries = new Map<string, ReadPoint>();
    const base = state.pinBase;
    const pinIds = new Set([...points.keys(), ...pins, ...(base ?? [])]);
    await Promise.all([...pinIds].map(async key => {
      const point = points.get(key);
      if (point?.stream) queries.set(await hash(point.stream), point);
      ids.set(await hash(key), key);
    }));
    const encode = (list: string[]) => {
      const lookup = new Map([...ids].map(([digest, key]) => [key, digest]));
      return list.map(key => lookup.get(key)!);
    };
    const proposed = mergePinOrder(remotePins.keys, base && encode(base), encode(pins));
    const changes = [...state.pending];
    const updates = await Promise.all(changes.map(async ([stream, position]) => ({ key: await hash(stream), position })));
    const keys = [...queries.keys()];
    for (let offset = 0; offset < Math.max(1, keys.length, updates.length); offset += 256) {
      if (disposed || document.hidden) return;
      const sendPins = offset === 0 && proposed.length <= 128 && !equal(proposed, remotePins.keys);
      const batch = updates.slice(offset, offset + 256);
      const result = await exchange({
        groupId, keys: keys.slice(offset, offset + 256),
        ...(batch.length ? { updates: batch } : {}),
        ...(sendPins ? { pins: { revision: remotePins.revision, keys: proposed } } : {}),
      });
      if (disposed) return;
      if (!result.enabled || result.groupId !== groupId || !validPins(result.pins)) {
        remotePins = undefined;
        hashes.clear();
        dirty = true;
        return;
      }
      remotePins = result.pins;
      const live = snapshot();
      let changed = false;
      for (const [key, position] of Object.entries(result.positions)) {
        const point = queries.get(key);
        if (!point || !Number.isSafeInteger(position) || position < point.position) continue;
        const current = live.points.get(point.key);
        if (current && samePoint(current, point) && state.confirm(point, false)) {
          changed = true;
          live.onRead(point);
        }
      }
      batch.forEach(({ key }, i) => {
        const [stream, sent] = changes[offset + i];
        if (state.pending.get(stream) === sent && result.positions[key] >= sent) {
          state.pending.delete(stream);
          changed = true;
        }
      });
      if (offset === 0 && equal(live.pins, pins)) {
        if (sendPins && !equal(proposed, remotePins.keys)) {
          dirty = true; // Concurrent edit: replay on top of its revision on the next pass.
        } else if (proposed.length <= 128) {
          const next = remotePins.keys.flatMap(key => ids.get(key) ?? []);
          if (!equal(pins, next)) live.applyPins(next);
          if (!state.pinBase || !equal(state.pinBase, next)) {
            state.pinBase = next;
            changed = true;
          }
        }
      }
      if (changed) state.save();
    }
  };

  const run = async () => {
    if (disposed || document.hidden) return;
    if (running) { dirty = true; return; }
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
        timer = setTimeout(run, failures ? retry : dirty ? 150 : remotePins ? 1500 : 60_000);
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
