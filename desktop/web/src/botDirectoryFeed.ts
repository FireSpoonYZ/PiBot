// Bot-directory change feed: listens to payload-free Center invalidation events
// forwarded either as Tauri events (desktop bridge.rs) or window CustomEvents
// (mobile tauri-host.ts). Unopted transports, LAN-direct mode, an older broker,
// or an older Center keep the legacy 2s poll.
import type { BotDirectoryChangeFeed } from './botDirectorySync';
import { createDesktopChangeFeed } from './desktopChangeFeed.ts';

export const DESKTOP_BOT_DIRECTORY_EVENTS = {
  changed: 'pibot:bot-directory-changed',
  capabilities: 'pibot:center-capabilities',
} as const;

export function createDesktopBotDirectoryChangeFeed(): BotDirectoryChangeFeed | null {
  return createDesktopChangeFeed(DESKTOP_BOT_DIRECTORY_EVENTS);
}
