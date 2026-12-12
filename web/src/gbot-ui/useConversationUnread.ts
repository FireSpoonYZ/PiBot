import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { DesktopPanelApi } from '../connection/types';
import type { UseChatPinsResult } from './chatPins';
import { isUnread, readPoint, ReadingState, samePoint, type ConversationRowState, type ReadPoint } from './readingState';
import { startReadingSync } from './readingSync';

export function useConversationUnread(
  namespace: string | null,
  rows: readonly ConversationRowState[],
  api: DesktopPanelApi | undefined,
  pins: UseChatPinsResult,
) {
  const state = useMemo(() => new ReadingState(namespace ?? ''), [namespace]);
  const [dm, setDm] = useState<{ state: ReadingState; rows: ConversationRowState[] }>();
  const onDmRows = useCallback((rows: ConversationRowState[]) => {
    setDm(previous => {
      if (previous?.state === state && previous.rows.length === rows.length && rows.every((row, i) =>
        row.key === previous.rows[i].key && row.messageId === previous.rows[i].messageId &&
        row.lastMessageAt === previous.rows[i].lastMessageAt)) return previous;
      return { state, rows };
    });
  }, [state]);
  const points = useMemo(() => {
    const next = new Map<string, ReadPoint>();
    for (const row of dm?.state === state ? [...rows, ...dm.rows] : rows) {
      const point = readPoint(row);
      if (point) next.set(point.key, point);
    }
    return next;
  }, [rows, dm, state]);
  const [, refresh] = useReducer(value => value + 1, 0);
  const sync = useRef<ReturnType<typeof startReadingSync> | null>(null);
  const current = useRef({ state, points, pins: pins.pinnedKeys, applyPins: pins.applySyncedPins, onRead: refresh });
  current.current = { state, points, pins: pins.pinnedKeys, applyPins: pins.applySyncedPins, onRead: refresh };
  useEffect(() => {
    if (namespace) state.baseline(points.values());
  }, [state, points, namespace]);

  const identity = api?.identity;
  useEffect(() => {
    if (!namespace || !api || identity?.kind !== 'relay' || !api.transportConnected) return;
    const connection = startReadingSync(state, () => current.current, input =>
      api.broker(identity, 'center_reading_sync', input));
    sync.current = connection;
    return () => {
      connection.stop();
      sync.current = null;
    };
  }, [state, namespace, api, api?.transportConnected, identity?.profileId, identity?.kind, identity?.generation]);

  useEffect(() => { sync.current?.flush(); }, [pins.pinnedKeys]);

  const markViewed = useCallback((point: ReadPoint) => {
    const row = current.current.points.get(point.key);
    if (!namespace || current.current.state !== state || !row || !samePoint(row, point) ||
        !point.position || document.hidden || !state.confirm(point, true)) return;
    state.save();
    refresh();
    sync.current?.flush();
  }, [namespace, state]);

  const markRoomHistoryViewed = useCallback((scopeId: string, lastMessageAt: string, messageId: string, kind: 'room' | 'dm') => {
    const key = kind + ':' + scopeId;
    const currentPoint = current.current.points.get(key);
    const point = readPoint({ key, messageId, lastMessageAt });
    if (!point || !currentPoint || !namespace || document.hidden || current.current.state !== state) return;
    // The mobile directory can be paused while the room itself advances.
    if (samePoint(currentPoint, point)) markViewed(point);
    else if (point.time >= currentPoint.time && state.confirm(point, true)) {
      state.save();
      refresh();
      sync.current?.flush();
    }
  }, [markViewed, state, namespace]);

  const unread = new Set<string>();
  const confirmed = new Set<string>();
  const unreadAfter = new Map<string, number>();
  for (const point of points.values()) {
    const previous = state.markers.get(point.key);
    if (isUnread(point, previous)) {
      unread.add(point.key);
      if (point.stream && point.stream === previous?.stream) unreadAfter.set(point.key, previous.position);
    }
    if (previous?.confirmed && samePoint(previous, point)) confirmed.add(point.key);
  }
  return { unread, unreadAfter, confirmed, points, markViewed, markRoomHistoryViewed, onDmRows };
}
