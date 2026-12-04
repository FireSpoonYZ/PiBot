// Bot-directory change feed: listens to payload-free Center invalidation events
// forwarded either as Tauri events (desktop bridge.rs) or window CustomEvents
// (mobile tauri-host.ts). Unopted transports, LAN-direct mode, an older broker,
// or an older Center keep the legacy 2s poll.
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { BotDirectoryChangeFeed, BotDirectoryChangeSignal } from './botDirectorySync';

export const DESKTOP_BOT_DIRECTORY_EVENTS = {
  changed: 'pibot:bot-directory-changed',
  capabilities: 'pibot:center-capabilities',
} as const;

function hasWindowEventTarget(): boolean {
  return typeof window !== 'undefined' && typeof window.addEventListener === 'function';
}

export function createDesktopBotDirectoryChangeFeed(): BotDirectoryChangeFeed | null {
  if (!isTauri() && !hasWindowEventTarget()) return null;
  return {
    subscribe(listener: (signal: BotDirectoryChangeSignal) => void): () => void {
      let disposed = false;
      const cooling = new Set<BotDirectoryChangeSignal>();
      const emit = (signal: BotDirectoryChangeSignal): void => {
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
        window.addEventListener(DESKTOP_BOT_DIRECTORY_EVENTS.changed, onChangedDom);
        window.addEventListener(DESKTOP_BOT_DIRECTORY_EVENTS.capabilities, onCapabilitiesDom);
      }

      const unlisteners: Array<() => void> = [];
      const attachTauri = (eventName: string, signal: BotDirectoryChangeSignal): void => {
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

      attachTauri(DESKTOP_BOT_DIRECTORY_EVENTS.changed, 'changed');
      attachTauri(DESKTOP_BOT_DIRECTORY_EVENTS.capabilities, 'capabilities');

      return () => {
        disposed = true;
        cooling.clear();
        if (hasDom && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener(DESKTOP_BOT_DIRECTORY_EVENTS.changed, onChangedDom);
          window.removeEventListener(DESKTOP_BOT_DIRECTORY_EVENTS.capabilities, onCapabilitiesDom);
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
