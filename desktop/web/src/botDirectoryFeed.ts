// Desktop bot-directory change feed: listens to payload-free Tauri events
// forwarded by bridge.rs from the Center SSE stream. Only the desktop Tauri
// shell provides it; injected transports, LAN-direct mode, an older broker, or
// an older Center keep BotChats' legacy 2s poll.
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { BotDirectoryChangeFeed, BotDirectoryChangeSignal } from './botDirectorySync';

export const DESKTOP_BOT_DIRECTORY_EVENTS = {
  changed: 'pibot:bot-directory-changed',
  capabilities: 'pibot:center-capabilities',
} as const;

export function createDesktopBotDirectoryChangeFeed(): BotDirectoryChangeFeed | null {
  if (!isTauri()) return null;
  return {
    subscribe(listener: (signal: BotDirectoryChangeSignal) => void): () => void {
      let disposed = false;
      const stops = [
        listen(DESKTOP_BOT_DIRECTORY_EVENTS.changed, () => {
          if (!disposed) listener('changed');
        }),
        listen(DESKTOP_BOT_DIRECTORY_EVENTS.capabilities, () => {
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
