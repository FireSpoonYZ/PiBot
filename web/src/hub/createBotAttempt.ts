import { normalizeCenterUrlOrigin } from '../gbot-ui/scopeCache.ts';
import type { DesktopIdentity } from '../connection/types';
import type { CreateBotAttempt } from '../screens/types';

export const CREATE_ATTEMPT_KEY = 'bot-hub-create-attempt-v1';

export function createBotOwner(target: string, deviceId: string | null | undefined, center: string, id?: DesktopIdentity | null) {
  const prefix = 'bot-hub-create-attempt-v2:';
  if (target === 'local') return deviceId ? { key: prefix + JSON.stringify(['local', deviceId]), target, profileId: undefined } : null;
  if (!target || !id?.profileId || (id.kind === 'local' ? id.targetDeviceId !== target : !center)) return null;
  return { key: prefix + JSON.stringify(['remote', normalizeCenterUrlOrigin(center), id.kind, id.profileId, target]), target, profileId: id.profileId };
}
type Owner = NonNullable<ReturnType<typeof createBotOwner>>;
type StorageApi = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type StoredAttempt = CreateBotAttempt & { legacy?: boolean };

function parsed(raw: string | null): CreateBotAttempt | null {
  try {
    const value = JSON.parse(raw ?? 'null');
    if (typeof value?.requestId !== 'string' || !value.requestId.trim() || typeof value.target !== 'string') return null;
    return { requestId: value.requestId, target: value.target, profileId: value.profileId,
      createdBotId: typeof value.createdBotId === 'string' && value.createdBotId ? value.createdBotId : undefined };
  } catch { return null; }
}

export function readCreateBotAttempt(owner: Owner | null, storage: StorageApi): StoredAttempt | null {
  if (!owner) return null;
  const scoped = parsed(storage.getItem(owner.key));
  if (scoped?.target === owner.target) return scoped;
  const old = parsed(storage.getItem(CREATE_ATTEMPT_KEY));
  if (!old || old.target !== owner.target || (old.target !== 'local' && old.profileId !== owner.profileId) ||
      storage.getItem(owner.key + ':ignored') === old.requestId) return null;
  // The legacy local writer stored the Center profile even though it called the native Host.
  return { target: old.target, requestId: old.requestId, legacy: true };
}

/** Conditional on both owner and business ID. A legacy candidate is promoted only after findByRequest proves the target. */
export function changeCreateBotAttempt(owner: Owner, expected: string | null, next: CreateBotAttempt | null, storage: StorageApi) {
  const current = readCreateBotAttempt(owner, storage);
  if ((current?.requestId ?? null) !== expected || (next && (next.target !== owner.target || (expected && next.requestId !== expected)))) return false;
  if (next) {
    if ((!current || current.legacy) && storage.getItem(owner.key) !== null) return false;
    const raw = JSON.stringify(next);
    storage.setItem(owner.key, raw);
    if (storage.getItem(owner.key) !== raw) throw new Error('Could not persist the create request');
    if (current?.legacy && parsed(storage.getItem(CREATE_ATTEMPT_KEY))?.requestId === current.requestId) {
      storage.removeItem(CREATE_ATTEMPT_KEY);
    }
  } else if (current?.legacy) {
    // Pre-v2 had no native device/Center address: discarding without a verified lookup affects only this owner.
    storage.setItem(owner.key + ':ignored', current.requestId);
  } else {
    storage.removeItem(owner.key);
  }
  return true;
}
