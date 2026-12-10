import { isTauri } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

type ChangeSignal = 'changed' | 'capabilities';

function hasWindowEventTarget(): boolean {
  return typeof window !== 'undefined' && typeof window.addEventListener === 'function';
}

async function unlistenQuietly(unlisten: UnlistenFn): Promise<void> {
  try {
    await unlisten();
  } catch {
    // The native bridge may already be gone at disposal.
  }
}

export function createDesktopChangeFeed(events: Readonly<Record<ChangeSignal, string>>) {
  if (!isTauri() && !hasWindowEventTarget()) return null;
  return {
    subscribe(listener: (signal: ChangeSignal) => void): () => void {
      let disposed = false;
      // DOM and Tauri can deliver the same invalidation in one microtask.
      const cooling = new Set<ChangeSignal>();
      const emit = (signal: ChangeSignal): void => {
        if (disposed || cooling.has(signal)) return;
        cooling.add(signal);
        void Promise.resolve().then(() => cooling.delete(signal));
        listener(signal);
      };

      const onChanged = (): void => emit('changed');
      const onCapabilities = (): void => emit('capabilities');
      const hasDom = hasWindowEventTarget();
      if (hasDom) {
        window.addEventListener(events.changed, onChanged);
        window.addEventListener(events.capabilities, onCapabilities);
      }

      const unlisteners: UnlistenFn[] = [];
      const attachTauri = async (name: string, handler: () => void): Promise<void> => {
        if (!isTauri()) return;
        try {
          const unlisten = await listen(name, handler);
          if (disposed) void unlistenQuietly(unlisten);
          else unlisteners.push(unlisten);
        } catch {
          // Mobile shells without plugin:event still receive DOM CustomEvents.
        }
      };
      void attachTauri(events.changed, onChanged);
      void attachTauri(events.capabilities, onCapabilities);

      return () => {
        disposed = true;
        cooling.clear();
        if (hasDom && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener(events.changed, onChanged);
          window.removeEventListener(events.capabilities, onCapabilities);
        }
        for (const unlisten of unlisteners.splice(0)) void unlistenQuietly(unlisten);
      };
    },
  };
}
