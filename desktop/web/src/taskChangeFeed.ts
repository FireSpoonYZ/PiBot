// Desktop task change feed: broker `global_task_changes` (delta by cursor) plus
// the payload-free Tauri events the bridge forwards from the Center stream.
// Only the desktop Tauri shell provides it; any other transport, LAN-direct
// mode, an older broker or an older Center keeps useGlobalTasks' legacy poll
// (support is confirmed explicitly by the broker, never inferred from timing).
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  TaskChangeCursor,
  TaskChangeFeed,
  TaskChangeSignal,
  TaskChangesResult,
} from '../../../web/src/tasks';

export const DESKTOP_TASK_EVENTS = {
  changed: 'pibot:tasks-changed',
  capabilities: 'pibot:center-capabilities',
} as const;

export type DesktopTaskChangesRequest = (params: { epoch?: string; seq?: number }) => Promise<unknown>;

export function createDesktopTaskChangeFeed(request: DesktopTaskChangesRequest): TaskChangeFeed | null {
  if (!isTauri()) return null;
  return {
    async fetchChanges(cursor: TaskChangeCursor | null): Promise<TaskChangesResult> {
      const raw = await request(cursor ? { epoch: cursor.epoch, seq: cursor.seq } : {});
      // Shape is validated by useGlobalTasks; anything else counts as an error.
      return raw as TaskChangesResult;
    },
    subscribe(listener: (signal: TaskChangeSignal) => void): () => void {
      let disposed = false;
      const stops = [
        listen(DESKTOP_TASK_EVENTS.changed, () => {
          if (!disposed) listener('changed');
        }),
        listen(DESKTOP_TASK_EVENTS.capabilities, () => {
          if (!disposed) listener('capabilities');
        }),
      ];
      return () => {
        disposed = true;
        for (const stop of stops) void stop.then((unlisten) => unlisten()).catch(() => {});
      };
    },
  };
}
