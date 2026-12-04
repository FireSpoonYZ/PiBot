// Task change feed: broker `global_task_changes` (delta by cursor) plus
// payload-free Center invalidation events forwarded either as Tauri events
// (desktop bridge.rs) or window CustomEvents (mobile tauri-host.ts).
// Transports without push support, LAN-direct mode, an older broker, or an
// older Center keep useGlobalTasks' legacy poll (support is confirmed
// explicitly by the broker, never inferred from timing).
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

function hasWindowEventTarget(): boolean {
  return typeof window !== 'undefined' && typeof window.addEventListener === 'function';
}

export function createDesktopTaskChangeFeed(request: DesktopTaskChangesRequest): TaskChangeFeed | null {
  if (!isTauri() && !hasWindowEventTarget()) return null;
  return {
    async fetchChanges(cursor: TaskChangeCursor | null): Promise<TaskChangesResult> {
      const raw = await request(cursor ? { epoch: cursor.epoch, seq: cursor.seq } : {});
      // Shape is validated by useGlobalTasks; anything else counts as an error.
      return raw as TaskChangesResult;
    },
    subscribe(listener: (signal: TaskChangeSignal) => void): () => void {
      let disposed = false;
      const cooling = new Set<TaskChangeSignal>();
      const emit = (signal: TaskChangeSignal): void => {
        if (disposed || cooling.has(signal)) return;
        cooling.add(signal);
        void Promise.resolve().then(() => {
          cooling.delete(signal);
        });
        listener(signal);
      };

      const hasDom = hasWindowEventTarget();
      const onChangedDom = (): void => emit('changed');
      const onCapabilitiesDom = (): void => emit('capabilities');
      if (hasDom) {
        window.addEventListener(DESKTOP_TASK_EVENTS.changed, onChangedDom);
        window.addEventListener(DESKTOP_TASK_EVENTS.capabilities, onCapabilitiesDom);
      }

      const unlisteners: Array<() => void> = [];
      const attachTauri = (eventName: string, signal: TaskChangeSignal): void => {
        if (!isTauri()) return;
        try {
          void listen(eventName, () => {
            emit(signal);
          }).then(
            (unlisten) => {
              if (disposed) {
                try {
                  unlisten();
                } catch {
                  /* ignore */
                }
              } else {
                unlisteners.push(unlisten);
              }
            },
            () => {
              // Mobile Tauri shell may not register plugin:event; DOM CustomEvent bridge delivers signals.
            },
          );
        } catch {
          // Ignore synchronous Tauri event registration errors when plugin:event is unavailable.
        }
      };

      attachTauri(DESKTOP_TASK_EVENTS.changed, 'changed');
      attachTauri(DESKTOP_TASK_EVENTS.capabilities, 'capabilities');

      return () => {
        disposed = true;
        cooling.clear();
        if (hasDom && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener(DESKTOP_TASK_EVENTS.changed, onChangedDom);
          window.removeEventListener(DESKTOP_TASK_EVENTS.capabilities, onCapabilitiesDom);
        }
        for (const unlisten of unlisteners.splice(0)) {
          try {
            unlisten();
          } catch {
            /* ignore */
          }
        }
      };
    },
  };
}
