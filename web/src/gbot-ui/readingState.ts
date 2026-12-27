import { isValidSyncedBotGroups, type SyncedBotGroups } from '../../../center-contract/reading-sync.js';

/** A host entry number has meaning only on its own history branch, after the same reset.
 * A room's local database sequence is never comparable between replicas. */
export interface ReplyCursor {
  entryId: number;
  lineage: string;
  clearedThroughEntryId: number;
}

export interface ConversationRowState {
  key: string;
  lastMessageAt?: string | null;
  primaryConversationId?: string;
  lastReply?: ReplyCursor | null;
  messageId?: string | null;
}

export interface ReadPoint {
  key: string;
  stream: string;
  position: number;
  time: number;
}

export function readPoint(row: ConversationRowState): ReadPoint | null {
  const { key, lastReply, primaryConversationId, messageId } = row;
  const time = row.lastMessageAt === null ? 0 : Date.parse(row.lastMessageAt ?? '');
  if (lastReply && primaryConversationId && lastReply.lineage &&
      Number.isSafeInteger(lastReply.entryId) && Number.isSafeInteger(lastReply.clearedThroughEntryId) &&
      lastReply.clearedThroughEntryId >= 0 && lastReply.entryId > lastReply.clearedThroughEntryId) {
    return {
      key, stream: JSON.stringify([key, primaryConversationId, lastReply.lineage, lastReply.clearedThroughEntryId]),
      position: lastReply.entryId, time: Number.isFinite(time) ? time : 0,
    };
  }
  if (!Number.isFinite(time) || time < 0) return null;
  // Individual message IDs make concurrent room tails independent, even at the same timestamp.
  if (messageId) return { key, stream: JSON.stringify([key, messageId]), position: 1, time };
  // Legacy directory timestamps are local hints, never cross-device receipts.
  return { key, stream: '', position: time, time };
}

interface Marker extends ReadPoint {
  confirmed: boolean;
}

export function isUnread(point: ReadPoint, previous?: Marker): boolean {
  if (!previous || !point.position) return false;
  if (point.stream === previous.stream) return point.position > previous.position;
  if (!point.stream || !previous.stream) return point.time > previous.time;
  return true;
}

export function samePoint(a: ReadPoint, b: ReadPoint): boolean {
  return a.key === b.key && a.stream === b.stream && a.position === b.position;
}

export class ReadingState {
  readonly markers = new Map<string, Marker>();
  readonly pending = new Map<string, number>();
  groupId = '';
  pinBase: string[] | null = null;
  groupBase: SyncedBotGroups | null = null;
  groupsDirty = false;
  private readonly storageKey: string;

  constructor(namespace: string) {
    this.storageKey = namespace ? 'gbot-reading:v2:' + namespace : '';
    if (!namespace) return;
    try {
      const saved = JSON.parse(localStorage.getItem(this.storageKey) || 'null');
      if (!saved) {
        const legacy = JSON.parse(localStorage.getItem('gbot-conversation-read:v1:' + namespace) || '{}');
        for (const [key, time] of Object.entries(legacy)) {
          if (typeof time === 'number' && Number.isFinite(time) && time >= 0) {
            this.markers.set(key, { key, stream: '', position: time, time, confirmed: false });
          }
        }
        return;
      }
      for (const item of saved.markers) {
        if (typeof item?.key === 'string' && typeof item.stream === 'string' &&
            Number.isSafeInteger(item.position) && item.position >= 0 && Number.isFinite(item.time)) {
          this.markers.set(item.key, item);
        }
      }
      if (typeof saved.groupId === 'string' && saved.groupId) {
        this.groupId = saved.groupId;
        if (Array.isArray(saved.pinBase) && saved.pinBase.every((k: unknown) => typeof k === 'string')) {
          this.pinBase = saved.pinBase;
        }
        if (isValidSyncedBotGroups(saved.groupBase)) {
          this.groupBase = { groups: saved.groupBase.groups, previous: saved.groupBase.previous };
          this.groupsDirty = saved.groupsDirty === true;
        }
        for (const [stream, position] of saved.pending) {
          if (typeof stream === 'string' && Number.isSafeInteger(position) && position > 0) this.pending.set(stream, position);
        }
      }
    } catch { /* Keep reading when storage is unavailable or contains a malformed record. */ }
  }

  save() {
    if (!this.storageKey) return;
    try {
      localStorage.setItem(this.storageKey, JSON.stringify({
        markers: [...this.markers.values()], groupId: this.groupId,
        pending: [...this.pending], pinBase: this.pinBase,
        groupBase: this.groupBase, groupsDirty: this.groupsDirty,
      }));
    } catch { /* The in-memory state still handles the current session. */ }
  }

  resetGroup(groupId = '') {
    this.groupId = groupId;
    this.pending.clear();
    this.pinBase = null;
    this.groupBase = null;
    this.groupsDirty = false;
  }

  baseline(points: Iterable<ReadPoint>) {
    let changed = false;
    for (const point of points) {
      const old = this.markers.get(point.key);
      if (!old || (!old.stream && point.stream && old.time === point.time)) {
        // First observation avoids a wall of dots on upgrade. It is NOT evidence of reading.
        this.markers.set(point.key, { ...point, confirmed: false });
        changed = true;
      }
    }
    if (changed) this.save();
  }

  confirm(point: ReadPoint, local: boolean) {
    const old = this.markers.get(point.key);
    // An initial local baseline is not a receipt and must not hide an earlier Center cursor.
    if (old?.confirmed && old.stream === point.stream && old.position >= point.position) return false;
    this.markers.set(point.key, { ...point, confirmed: true });
    if (local && this.groupId && point.stream) {
      this.pending.set(point.stream, Math.max(this.pending.get(point.stream) ?? 0, point.position));
    }
    return true;
  }
}
