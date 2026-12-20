import { BOT_GROUP_ID_RE } from '../../../center-contract/reading-sync.js';

/** Bot group layout. Nothing here changes a Host bot, a room or a read receipt. */
export const UNGROUPED = 'ungrouped';
export const INACTIVE = 'inactive';

export const UNGROUPED_LABEL = ['未分组', 'Ungrouped'] as const;
export const INACTIVE_LABEL = ['不活跃', 'Inactive'] as const;

export interface BotGroup {
  id: string;
  name: string;
  collapsed: boolean;
  keys: string[];
}

export interface BotLayout {
  groups: BotGroup[];
  rooms: string[];
  activity: Record<string, number>;
  previous: Record<string, { id: string; index: number }>;
}

export interface GroupBot {
  deviceId: string;
  botId: string;
  role: string;
  isPrimary?: boolean;
  archivedAt?: string | null;
  deviceName?: string;
  hostLabel?: string;
  lastActivityAt?: string | null;
  createdAt: string;
}

export const botChatKey = (bot: Pick<GroupBot, 'deviceId' | 'botId'>) => `bot:${bot.deviceId}:${bot.botId}`;
export const roomChatKey = (scopeId: string) => `room:${scopeId}`;
export const isCustomGroup = (group: BotGroup) => group.id !== UNGROUPED && group.id !== INACTIVE;
export const groupOf = (layout: BotLayout, key: string) => layout.groups.find(group => group.keys.includes(key));
export const canGroup = (bot: GroupBot, localDeviceId: string) =>
  !bot.archivedAt && !(bot.isPrimary && bot.deviceId === localDeviceId);

export function newCustomGroupId(taken: ReadonlySet<string>): string {
  const bytes = new Uint8Array(6);
  let id = '';
  do {
    crypto.getRandomValues(bytes);
    id = 'custom-g' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  } while (taken.has(id));
  return id;
}

export function groupNameTaken(layout: BotLayout, name: string, exceptId?: string): boolean {
  // Reserve both translations even when the current UI only displays one of them.
  const lower = name.trim().toLowerCase();
  return [...UNGROUPED_LABEL, ...INACTIVE_LABEL].some(label => label.toLowerCase() === lower) ||
    layout.groups.some(g => g.id !== exceptId && g.name.toLowerCase() === lower);
}

export function emptyLayout(): BotLayout {
  return {
    groups: [
      { id: UNGROUPED, name: '', collapsed: false, keys: [] },
      { id: INACTIVE, name: '', collapsed: true, keys: [] },
    ],
    rooms: [],
    activity: {},
    previous: {},
  };
}

export function parseLayout(raw: string): BotLayout {
  const value = JSON.parse(raw);
  const ids = new Set<string>();
  const keys = new Set<string>();
  const validKey = (key: unknown, prefix: string) => {
    if (typeof key !== 'string' || !key.startsWith(prefix) || keys.has(key)) return false;
    keys.add(key);
    return true;
  };
  if (!Array.isArray(value?.groups) || !Array.isArray(value.rooms) ||
      !value.rooms.every((key: unknown) => validKey(key, 'room:')) ||
      !value.activity || typeof value.activity !== 'object' || Array.isArray(value.activity) ||
      !value.previous || typeof value.previous !== 'object' || Array.isArray(value.previous)) {
    throw Error('Invalid conversation layout');
  }
  for (const group of value.groups) {
    if (typeof group?.id !== 'string' || !BOT_GROUP_ID_RE.test(group.id) || ids.has(group.id) ||
        typeof group.name !== 'string' || typeof group.collapsed !== 'boolean' ||
        !Array.isArray(group.keys) || !group.keys.every((key: unknown) => validKey(key, 'bot:'))) {
      throw Error('Invalid bot group');
    }
    ids.add(group.id);
  }
  if (!ids.has(UNGROUPED) || !ids.has(INACTIVE)) throw Error('Missing built-in group');
  if (Object.keys(value.activity).length !== keys.size) throw Error('Invalid activity keys');
  for (const key of keys) {
    if (!Number.isFinite(value.activity[key])) throw Error('Invalid activity');
  }
  for (const [key, origin] of Object.entries(value.previous as BotLayout['previous'])) {
    if (!keys.has(key) || typeof origin?.id !== 'string' || !Number.isSafeInteger(origin.index) || origin.index < 0) {
      throw Error('Invalid group position');
    }
  }
  return value;
}

export interface DirectoryTime {
  key: string;
  activity: number;
  created: number;
}

/** Reconcile the full directory, not the current search/filter. Absent devices keep their slots.
 * Manual moves survive refresh and restart. Only a strictly newer reply lifts an existing row. */
export function reconcileLayout(
  layout: BotLayout, directory: DirectoryTime[], autoRise: boolean, legacyPins: readonly string[],
): BotLayout {
  const added: DirectoryTime[] = [];
  const changed = new Set<string>();
  const times = { ...layout.activity };
  let baselined = false;
  for (const item of directory) {
    const { key, activity } = item;
    if (times[key] === undefined) added.push(item);
    else if (times[key] < 0) baselined = true;
    else if (activity <= times[key]) continue;
    else changed.add(key);
    times[key] = activity;
  }
  if (!added.length && !changed.size) return baselined ? { ...layout, activity: times } : layout;

  // Seed the initial order from existing pins; never copy group data into the pin protocol.
  const rank = new Map(legacyPins.map((key, index) => [key, index]));
  added.sort((a, b) => (rank.get(a.key) ?? Infinity) - (rank.get(b.key) ?? Infinity) ||
    (b.activity || b.created) - (a.activity || a.created) || a.key.localeCompare(b.key));
  function refresh(keys: string[], destination: string) {
    const rooms = destination === 'rooms';
    const incoming = rooms || destination === UNGROUPED
      ? added.filter(item => item.key.startsWith(rooms ? 'room:' : 'bot:')).map(item => item.key)
      : [];
    if (!autoRise && !rooms) return incoming.length ? [...keys, ...incoming] : keys;
    const advanced = keys.filter(key => changed.has(key));
    if (!advanced.length && !incoming.length) return keys;
    advanced.sort((a, b) => times[b] - times[a]);
    return [...advanced, ...incoming, ...keys.filter(key => !changed.has(key))];
  }
  return {
    ...layout,
    activity: times,
    groups: layout.groups.map(group => ({ ...group, keys: refresh(group.keys, group.id) })),
    rooms: refresh(layout.rooms, 'rooms'),
  };
}

export function moveBot(layout: BotLayout, key: string, destination: string, before?: string): BotLayout {
  const source = groupOf(layout, key);
  const target = layout.groups.find(group => group.id === destination);
  if (!source || !target || before === key || (before && !target.keys.includes(before))) return layout;
  const keys = target.keys.filter(item => item !== key);
  keys.splice(before ? keys.indexOf(before) : keys.length, 0, key);
  if (source === target && keys.every((item, index) => target.keys[index] === item)) return layout;
  const previous = { ...layout.previous };
  if (source !== target) {
    if (destination === INACTIVE) previous[key] = { id: source.id, index: source.keys.indexOf(key) };
    else delete previous[key];
  }
  return {
    ...layout, previous,
    groups: layout.groups.map(group => {
      if (group === target) return { ...group, keys, collapsed: destination === INACTIVE && group.collapsed };
      if (group === source) return { ...group, keys: group.keys.filter(item => item !== key) };
      return group;
    }),
  };
}

export function restoreBot(layout: BotLayout, key: string): BotLayout {
  const origin = layout.previous[key];
  const target = origin && layout.groups.find(group => group.id === origin.id);
  return moveBot(layout, key, target?.id ?? UNGROUPED, target?.keys[origin.index]);
}

export function reorderGroup(layout: BotLayout, id: string, to: number): BotLayout {
  const groups = [...layout.groups];
  const from = groups.findIndex(group => group.id === id);
  if (from < 0 || !groups[to] || from === to) return layout;
  groups.splice(to, 0, ...groups.splice(from, 1));
  return { ...layout, groups };
}

export function editGroup(
  layout: BotLayout, id: string | undefined, name: string, changes: ReadonlyMap<string, boolean>,
): BotLayout {
  let groups = [...layout.groups];
  if (!id) {
    id = newCustomGroupId(new Set(groups.map(group => group.id)));
    const last = groups.filter(isCustomGroup).at(-1);
    groups.splice(last ? groups.indexOf(last) + 1 : 0, 0, { id, name, collapsed: false, keys: [] });
  } else {
    if (!groups.some(group => group.id === id && isCustomGroup(group))) return layout;
    groups = groups.map(group => group.id === id ? { ...group, name, collapsed: false } : group);
  }
  // Apply only explicit checkbox changes: a missing/filtered bot must not be evicted.
  let next = { ...layout, groups };
  for (const [key, checked] of changes) {
    if (checked) next = moveBot(next, key, id);
    else if (groupOf(next, key)?.id === id) next = moveBot(next, key, UNGROUPED);
  }
  return next;
}

export function deleteGroup(layout: BotLayout, id: string): BotLayout {
  const removed = layout.groups.find(group => group.id === id && isCustomGroup(group));
  if (!removed) return layout;
  const previous = { ...layout.previous };
  for (const [key, origin] of Object.entries(previous)) {
    if (origin.id === id) delete previous[key];
  }
  const groups = layout.groups.filter(group => group !== removed).map(group =>
    group.id === UNGROUPED && removed.keys.length
      ? { ...group, collapsed: false, keys: [...group.keys, ...removed.keys] } : group);
  return { ...layout, groups, previous };
}

export function forgetConversation(layout: BotLayout, key: string): BotLayout {
  if (layout.activity[key] === undefined) return layout;
  const { [key]: _time, ...activity } = layout.activity;
  const { [key]: _origin, ...previous } = layout.previous;
  return {
    activity, previous,
    groups: layout.groups.map(group => ({ ...group, keys: group.keys.filter(item => item !== key) })),
    rooms: layout.rooms.filter(item => item !== key),
  };
}
