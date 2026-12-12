import type { PendingEnqueueInput } from '../../../host-core/index.js';
import type { ComposerRecordDisposition } from '../connection/composerReceipt.ts';
import type { ChatPendingEntry, ChatPending, UnifiedBotItem } from './shared';

export type RemoteRequestInput = Extract<PendingEnqueueInput, { kind: 'primary' }>;
export type RemoteRequestUpdate =
  | { start: 'sending' | 'recovering'; pendingId?: string | null }
  | { persist: true }
  | { pendingId: string }
  | { disposition: ComposerRecordDisposition | 'not-sent'; receipt?: ChatPendingEntry['receipt'] | null; recordId?: string | null };

/** A late result can advance a receipt, but cannot undo one or settle its replacement. */
export function canUpdateRemoteRequest(entry: ChatPendingEntry | undefined, scope: string, owner: string,
  requestId: string, update: RemoteRequestUpdate): entry is ChatPendingEntry {
  return !!entry && entry.pending.scopeKey === scope && entry.pending.botKey === owner && entry.pending.requestId === requestId &&
    (!entry.receipt || ('disposition' in update && update.disposition === 'accepted' && !!update.receipt && update.receipt !== entry.receipt));
}

export type ChatPendingBotOwner = Pick<UnifiedBotItem, 'key' | 'hostKind' | 'botId' | 'deviceId' | 'remoteIdentity'>;
type PendingStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function chatStorageKey(center: string, deviceId: string, botId: string): string {
  return `bot-chat-v1:${JSON.stringify([center, deviceId, botId])}`;
}

/** A directory fallback profile is not proof of ownership. Generation is not part of a durable address. */
export function chatPendingOwnerKey(bot?: ChatPendingBotOwner | null): string {
  if (!bot?.botId) return '';
  const id = bot.remoteIdentity;
  const owner = bot.hostKind === 'local' ? `local:local:${bot.botId}` :
    id?.profileId && bot.deviceId && id.targetDeviceId === bot.deviceId ? `remote:${id.profileId}:${bot.deviceId}:${bot.botId}` : '';
  return bot.key === owner ? owner : '';
}

export function chatPendingSlotKey(scope: string, owner: string): string {
  return scope && owner ? `${scope}:pending:${JSON.stringify(owner)}` : '';
}

function parse(raw: string | null, scope: string, owner: string, legacyOwner?: string): ChatPendingEntry | undefined {
  try {
    const entry = JSON.parse(raw ?? 'null') as ChatPendingEntry | null;
    const input = entry?.pending;
    if (!entry || !input || !owner || input.scopeKey !== scope || typeof input.requestId !== 'string' || !input.requestId.trim() ||
        (input.botKey !== owner && (!legacyOwner || input.botKey !== legacyOwner))) return;
    const { draft: _obsolete, ...pending } = input as ChatPending & { draft?: unknown };
    return { ...entry, pending: { ...pending, botKey: owner, phase: entry.receipt ? 'accepted' : 'recovering' } };
  } catch { return undefined; }
}

function legacyOwner(bot: ChatPendingBotOwner) {
  return bot.remoteIdentity ? `remote:${bot.remoteIdentity.profileId}:${bot.botId}` : undefined;
}

export function readChatPending(scope: string, bot: ChatPendingBotOwner, storage?: PendingStorage) {
  const owner = chatPendingOwnerKey(bot);
  const slot = chatPendingSlotKey(scope, owner);
  if (!slot) return;
  try {
    storage ??= localStorage;
    const raw = storage.getItem(slot);
    const scoped = parse(raw, scope, owner);
    const legacy = parse(storage.getItem(`${scope}:pending`), scope, owner, legacyOwner(bot));
    if (legacy && (!raw || scoped?.pending.requestId === legacy.pending.requestId)) {
      // Write and verify before retiring the sole copy. Never remove a different pending request.
      writeChatPending(scoped ?? legacy, bot, storage);
    }
    return raw ? scoped : legacy;
  } catch { return undefined; }
}

export function writeChatPending(entry: ChatPendingEntry, bot: ChatPendingBotOwner, storage?: PendingStorage): boolean {
  const { scopeKey, botKey, requestId } = entry.pending;
  const owner = chatPendingOwnerKey(bot);
  const slot = chatPendingSlotKey(scopeKey, owner);
  if (!slot || botKey !== owner || !requestId?.trim()) return false;
  try {
    storage ??= localStorage;
    const value = JSON.stringify(entry);
    storage.setItem(slot, value);
    if (storage.getItem(slot) !== value) return false;
    const legacy = `${scopeKey}:pending`;
    if (parse(storage.getItem(legacy), scopeKey, owner, legacyOwner(bot))?.pending.requestId === requestId) {
      try { storage.removeItem(legacy); } catch { /* The scoped copy is durable. */ }
    }
    return true;
  } catch { return false; }
}

export function removeChatPending(scope: string, bot: ChatPendingBotOwner, requestId: string, storage?: PendingStorage) {
  const owner = chatPendingOwnerKey(bot);
  const slot = chatPendingSlotKey(scope, owner);
  if (!slot || !requestId) return;
  try {
    storage ??= localStorage;
    for (const key of [slot, `${scope}:pending`]) {
      const row = parse(storage.getItem(key), scope, owner, key === slot ? undefined : legacyOwner(bot));
      if (row?.pending.requestId === requestId) storage.removeItem(key);
    }
  } catch { /* Retain the durable copy. */ }
}
