import { normalizeCenterUrlOrigin } from '../gbot-ui/scopeCache.ts';
import type { DesktopIdentity } from '../connection/types';
import type { CreateBotAttempt } from '../screens/types';

export const CREATE_ATTEMPT_KEY = 'bot-hub-create-attempt-v1';

const prefix = 'bot-hub-create-attempt-v2:';
export function createBotOwner(target: string, deviceId: string | null | undefined, center: string, id?: DesktopIdentity | null) {
  return target === 'local' ? (deviceId ? { key: prefix + JSON.stringify(['local', deviceId]), target, profileId: undefined } : null)
    : remoteCreateBotOwner(target, center, id);
}

export function remoteCreateBotOwner(target: string, center: string, id?: DesktopIdentity | null) {
  if (!target || !id?.profileId || (id.kind === 'local' ? id.targetDeviceId !== target : !center)) return null;
  return { key: prefix + JSON.stringify(['remote', normalizeCenterUrlOrigin(center), id.kind, id.profileId, target]), target, profileId: id.profileId };
}
export type CreateBotOwner = NonNullable<ReturnType<typeof createBotOwner>>;
type StorageApi = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & Partial<Pick<Storage, 'length' | 'key'>>;
type StoredAttempt = CreateBotAttempt & { legacy?: boolean };

function parsed(raw: string | null): CreateBotAttempt | null {
  try {
    const value = JSON.parse(raw ?? 'null');
    if (typeof value?.requestId !== 'string' || !value.requestId.trim() || typeof value.target !== 'string') return null;
    return { requestId: value.requestId, target: value.target, profileId: value.profileId, needsSetup: value.needsSetup === true,
      createdBotId: typeof value.createdBotId === 'string' && value.createdBotId ? value.createdBotId : undefined };
  } catch { return null; }
}

/** Early v2 builds used the raw Center spelling. Only inspect keys for this exact route, profile and device. */
function* ownerSlots(owner: CreateBotOwner, storage: StorageApi) {
  yield owner.key;
  if (!owner.profileId || !storage.key) return;
  for (let i = 0; i < (storage.length ?? 0); i++) {
    const key = storage.key(i);
    if (!key || key === owner.key || !key.startsWith(prefix) || key.endsWith(':ignored')) continue;
    try {
      const address = JSON.parse(key.slice(prefix.length));
      if (!Array.isArray(address) || address.length !== 5 || address[0] !== 'remote' || typeof address[1] !== 'string') continue;
      address[1] = normalizeCenterUrlOrigin(address[1]);
      if (prefix + JSON.stringify(address) === owner.key) yield key;
    } catch { /* Not a recognized owner address. */ }
  }
}

export function readCreateBotAttempt(owner: CreateBotOwner | null, storage: StorageApi): StoredAttempt | null {
  if (!owner) return null;
  for (const key of ownerSlots(owner, storage)) {
    const scoped = parsed(storage.getItem(key));
    if (scoped?.target === owner.target) return scoped;
  }
  const old = parsed(storage.getItem(CREATE_ATTEMPT_KEY));
  if (!old || old.target !== owner.target || (old.target !== 'local' && old.profileId !== owner.profileId) ||
      storage.getItem(owner.key + ':ignored') === old.requestId) return null;
  // The legacy local writer stored the Center profile even though it called the native Host.
  return { target: old.target, requestId: old.requestId, legacy: true };
}

/** Conditional on both owner and business ID. A legacy candidate is promoted only after findByRequest proves the target. */
export function changeCreateBotAttempt(owner: CreateBotOwner, expected: string | null, next: CreateBotAttempt | null, storage: StorageApi) {
  const current = readCreateBotAttempt(owner, storage);
  if ((current?.requestId ?? null) !== expected || (next && (next.target !== owner.target || (expected && next.requestId !== expected)))) return false;
  if (next) {
    const stored = storage.getItem(owner.key);
    if (stored !== null) {
      const row = parsed(stored);
      if (!row || row.target !== owner.target || row.requestId !== expected) return false;
    }
    const raw = JSON.stringify(next);
    storage.setItem(owner.key, raw);
    if (storage.getItem(owner.key) !== raw) throw new Error('Could not persist the create request');
    if (current?.legacy && parsed(storage.getItem(CREATE_ATTEMPT_KEY))?.requestId === current.requestId) {
      storage.removeItem(CREATE_ATTEMPT_KEY);
    }
  } else if (current?.legacy) {
    // Pre-v2 had no native device/Center address: discarding without a verified lookup affects only this owner.
    storage.setItem(owner.key + ':ignored', current.requestId);
  }
  if (expected && !current?.legacy) {
    for (const key of [...ownerSlots(owner, storage)]) {
      if (next && key === owner.key) continue;
      const row = parsed(storage.getItem(key));
      if (row?.requestId === expected && row.target === owner.target) storage.removeItem(key);
    }
  }
  return true;
}
