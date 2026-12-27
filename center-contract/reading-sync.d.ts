export interface SyncedBotGroup {
  id: string;
  name: string;
  keys: string[];
}

export interface SyncedBotGroups {
  groups: SyncedBotGroup[];
  previous: Record<string, { id: string; index: number }>;
}

export type ReadingBotGroups = SyncedBotGroups & { revision: number };

export declare const BOT_GROUP_NAME_MAX: 24;
export declare const MAX_SYNCED_BOT_GROUPS: 256;
export declare const MAX_SYNCED_BOT_GROUP_KEYS: 1024;
export declare const BOT_KEY_MAX: 512;
export declare const BOT_GROUP_ID_RE: RegExp;

export declare function isValidSyncedBotGroups(value: unknown): value is SyncedBotGroups;
export declare function isValidReadingBotGroups(value: unknown): value is ReadingBotGroups;
