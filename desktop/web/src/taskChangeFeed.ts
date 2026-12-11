// Task change feed: broker `global_task_changes` (delta by cursor) plus
// payload-free Center invalidation events forwarded either as Tauri events
// (desktop bridge.rs) or window CustomEvents (mobile tauri-host.ts).
// Transports without push support, LAN-direct mode, an older broker, or an
// older Center keep useGlobalTasks' legacy poll (support is confirmed
// explicitly by the broker, never inferred from timing).
import type {
  TaskChangeCursor,
  TaskChangeFeed,
  TaskChangesResult,
} from '../../../web/src/tasks';
import { createDesktopChangeFeed } from './desktopChangeFeed.ts';

export const DESKTOP_TASK_EVENTS = {
  changed: 'pibot:tasks-changed',
  capabilities: 'pibot:center-capabilities',
} as const;

export type DesktopTaskChangesRequest = (params: { epoch?: string; seq?: number }) => Promise<unknown>;

export function createDesktopTaskChangeFeed(request: DesktopTaskChangesRequest): TaskChangeFeed | null {
  const feed = createDesktopChangeFeed(DESKTOP_TASK_EVENTS);
  if (!feed) return null;
  return {
    async fetchChanges(cursor: TaskChangeCursor | null): Promise<TaskChangesResult> {
      const raw = await request(cursor ? { epoch: cursor.epoch, seq: cursor.seq } : {});
      // Shape is validated by useGlobalTasks; anything else counts as an error.
      return raw as TaskChangesResult;
    },
    subscribe: feed.subscribe,
  };
}
