// Shared wire validation for Bot groups carried inside POST /api/host/reading-sync.
// Keep in sync with center-contract/reading-sync.d.ts.

export const BOT_GROUP_NAME_MAX = 24;
export const MAX_SYNCED_BOT_GROUPS = 256;
export const MAX_SYNCED_BOT_GROUP_KEYS = 1024;
export const BOT_KEY_MAX = 512;
export const BOT_GROUP_ID_RE = /^(?:ungrouped|inactive|custom-[a-z0-9]{1,32})$/;

const RESERVED_GROUP_NAMES = new Set(['未分组', 'ungrouped', '不活跃', 'inactive']);

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasExactKeys(value, expected) {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

export function isValidSyncedBotGroups(value) {
  if (!isPlainObject(value) || !Array.isArray(value.groups) || !isPlainObject(value.previous)) return false;
  if (!Object.keys(value).every(key => key === 'groups' || key === 'previous' || key === 'revision')) return false;
  if (Object.hasOwn(value, 'revision') && (!Number.isSafeInteger(value.revision) || value.revision < 0)) return false;
  if (value.groups.length < 2 || value.groups.length > MAX_SYNCED_BOT_GROUPS) return false;

  const ids = new Set();
  const names = new Set(RESERVED_GROUP_NAMES);
  const allKeys = new Set();
  let inactiveKeys = null;
  for (const group of value.groups) {
    if (!isPlainObject(group) || !hasExactKeys(group, ['id', 'name', 'keys'])) return false;
    if (typeof group.id !== 'string' || !BOT_GROUP_ID_RE.test(group.id) || ids.has(group.id)) return false;
    if (typeof group.name !== 'string' || !Array.isArray(group.keys)) return false;
    if (group.id === 'ungrouped' || group.id === 'inactive') {
      if (group.name !== '') return false;
    } else {
      if (!group.name.length || group.name.length > BOT_GROUP_NAME_MAX || group.name !== group.name.trim()) return false;
      const lower = group.name.toLowerCase();
      if (names.has(lower)) return false;
      names.add(lower);
    }
    ids.add(group.id);
    const target = group.id === 'inactive' ? (inactiveKeys = new Set()) : null;
    for (const key of group.keys) {
      if (typeof key !== 'string' || !key.startsWith('bot:') || key.length <= 4 || key.length > BOT_KEY_MAX ||
          allKeys.has(key)) return false;
      allKeys.add(key);
      if (allKeys.size > MAX_SYNCED_BOT_GROUP_KEYS) return false;
      target?.add(key);
    }
  }
  if (!ids.has('ungrouped') || !inactiveKeys) return false;

  for (const [key, origin] of Object.entries(value.previous)) {
    if (!inactiveKeys.has(key) || !isPlainObject(origin) || !hasExactKeys(origin, ['id', 'index'])) return false;
    if (typeof origin.id !== 'string' || origin.id === 'inactive' || !ids.has(origin.id)) return false;
    if (!Number.isSafeInteger(origin.index) || origin.index < 0) return false;
  }
  return true;
}

export function isValidReadingBotGroups(value) {
  return isPlainObject(value) && Object.hasOwn(value, 'revision') && isValidSyncedBotGroups(value);
}
