import type { BotRef, BotSyncResponse } from '../center-contract/index.js';
import type { BotDirectoryEntry, DevicesDirectoryItem } from './index.js';

export function botDirectoryKey(deviceId: string, botId: string): string;
export function toBotDirectoryEntry(
  bot: BotRef, device?: Pick<DevicesDirectoryItem, 'displayName' | 'platform'>, online?: boolean,
): BotDirectoryEntry;

export function createBotSyncState(): {
  readonly epoch: string | null;
  readonly hasSnapshot: boolean;
  readonly hasAuthoritativeDevices: boolean;
  getCursor(): { epoch?: string; sinceSeq?: number };
  apply(response: BotSyncResponse): { ok: false; needsSnapshot: true } | {
    ok: true;
    mode: 'snapshot' | 'diff';
    changedDeviceIds: Set<string>;
    removedDeviceIds: Set<string>;
  };
  getBots(): BotRef[];
};
