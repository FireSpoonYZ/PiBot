import type { SyncedBotGroups } from '../../../host-core/desktop-client.js';
import { INACTIVE, newCustomGroupId, UNGROUPED, type BotGroup, type BotLayout } from './botGroups.ts';

export type { SyncedBotGroups };

const sameKeys = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((key, i) => key === b[i]);

const sameOrigin = (
  a?: { id: string; index: number },
  b?: { id: string; index: number },
) => a === b || Boolean(a && b && a.id === b.id && a.index === b.index);

export function extractSyncedGroups(layout: SyncedBotGroups): SyncedBotGroups {
  const inactive = new Set(layout.groups.find(group => group.id === INACTIVE)?.keys ?? []);
  const ids = new Set(layout.groups.map(group => group.id));
  const previous: SyncedBotGroups['previous'] = {};
  for (const [key, origin] of Object.entries(layout.previous)) {
    if (inactive.has(key) && origin.id !== INACTIVE && ids.has(origin.id)) {
      previous[key] = { id: origin.id, index: origin.index };
    }
  }
  return {
    groups: layout.groups.map(({ id, name, keys }) => ({ id, name, keys: [...keys] })),
    previous,
  };
}

export function sameSyncedGroups(a: SyncedBotGroups, b: SyncedBotGroups): boolean {
  if (a.groups.length !== b.groups.length) return false;
  for (let i = 0; i < a.groups.length; i++) {
    const x = a.groups[i];
    const y = b.groups[i];
    if (x.id !== y.id || x.name !== y.name || !sameKeys(x.keys, y.keys)) return false;
  }
  const keys = Object.keys(a.previous);
  return keys.length === Object.keys(b.previous).length &&
    keys.every(key => sameOrigin(a.previous[key], b.previous[key]));
}

/** Merge two already-filtered unique lists (same reorder rule as mergePinOrder). */
function mergeOrder(
  remote: readonly string[],
  base: readonly string[] | null,
  current: readonly string[],
): string[] {
  const added = current.filter(id => !remote.includes(id));
  if (!base || sameKeys(base.filter(id => current.includes(id)), current.filter(id => base.includes(id)))) {
    return [...remote, ...added];
  }
  const ordered = current.filter(id => remote.includes(id));
  let i = 0;
  return [...remote.map(id => current.includes(id) ? ordered[i++] : id), ...added];
}

function mapLocations(synced: SyncedBotGroups, idMap?: Map<string, string>): Map<string, string> {
  const loc = new Map<string, string>();
  for (const group of synced.groups) {
    const id = idMap ? (idMap.get(group.id) ?? group.id) : group.id;
    for (const key of group.keys) loc.set(key, id);
  }
  return loc;
}

/** Apply local edits relative to base onto remote, or union both sides on first sync (base === null). */
export function mergeSyncedGroups(
  remote: SyncedBotGroups,
  base: SyncedBotGroups | null,
  current: SyncedBotGroups,
): SyncedBotGroups {
  if (base && sameSyncedGroups(base, current)) return extractSyncedGroups(remote);
  if (base && sameSyncedGroups(base, remote)) return extractSyncedGroups(current);
  const remoteEmpty = remote.groups.length === 2 && remote.groups[0].id === UNGROUPED &&
    remote.groups[1].id === INACTIVE && !remote.groups[0].keys.length && !remote.groups[1].keys.length;
  if (!base && remoteEmpty) return extractSyncedGroups(current);

  const rById = new Map(remote.groups.map(group => [group.id, group]));
  const bById = base ? new Map(base.groups.map(group => [group.id, group])) : null;
  const cById = new Map(current.groups.map(group => [group.id, group]));
  const names = new Map<string, string>();
  const idMap = new Map<string, string>([[UNGROUPED, UNGROUPED], [INACTIVE, INACTIVE]]);
  const findByName = (name: string) => {
    const lower = name.trim().toLowerCase();
    for (const [id, existing] of names) {
      if (existing && existing.trim().toLowerCase() === lower) return id;
    }
  };

  for (const group of remote.groups) {
    if (group.id === UNGROUPED || group.id === INACTIVE) {
      names.set(group.id, '');
    } else if (!bById?.has(group.id) || cById.has(group.id)) {
      names.set(group.id, group.name);
    }
  }
  for (const group of current.groups) {
    if (group.id === UNGROUPED || group.id === INACTIVE) continue;
    if (bById?.has(group.id) && !rById.has(group.id)) continue;
    const match = findByName(group.name);
    if (bById?.has(group.id) && names.has(group.id)) {
      idMap.set(group.id, group.id);
      const bName = bById.get(group.id)!.name;
      if (group.name !== bName && rById.get(group.id)!.name === bName && (!match || match === group.id)) {
        names.set(group.id, group.name);
      }
    } else if (match) {
      idMap.set(group.id, match);
    } else {
      const id = names.has(group.id) ? newCustomGroupId(new Set([...names.keys(), ...cById.keys()])) : group.id;
      idMap.set(group.id, id);
      names.set(id, group.name);
    }
  }

  const rOrder = remote.groups.map(group => group.id).filter(id => names.has(id));
  const bOrder = base ? base.groups.map(group => group.id).filter(id => names.has(id)) : null;
  const cOrder = [...new Set(current.groups.map(group => idMap.get(group.id)).filter((id): id is string => Boolean(id)))];
  const groupOrder = mergeOrder(rOrder, bOrder, cOrder.filter(id => rById.has(id)));
  const at = groupOrder.indexOf(UNGROUPED);
  groupOrder.splice(at < 0 ? groupOrder.length : at, 0, ...cOrder.filter(id => !rById.has(id)));

  const rLoc = mapLocations(remote);
  const bLoc = base ? mapLocations(base) : null;
  const cLoc = mapLocations(current, idMap);
  const survive = (id: string) => names.has(id) ? id : UNGROUPED;
  const members = new Map<string, Set<string>>(groupOrder.map(id => [id, new Set<string>()]));

  for (const key of new Set([...rLoc.keys(), ...cLoc.keys()])) {
    const b = bLoc?.get(key);
    const r = rLoc.get(key);
    const c = cLoc.get(key);
    if (b && (!r || !c)) continue;
    let target: string;
    if (!r) target = c!;
    else if (!c) target = r;
    else if (!b) target = survive(r) === UNGROUPED ? c : r;
    else target = c !== b && r === b ? c : r;
    members.get(survive(target))!.add(key);
  }

  const groups = groupOrder.map(id => {
    const allowed = members.get(id)!;
    const rKeys = (rById.get(id)?.keys ?? []).filter(key => allowed.has(key));
    const bKeys = base ? (bById!.get(id)?.keys ?? []).filter(key => allowed.has(key)) : null;
    const cKeys = current.groups
      .flatMap(group => idMap.get(group.id) === id ? group.keys : [])
      .filter(key => allowed.has(key));
    const keys = mergeOrder(rKeys, bKeys, cKeys);
    for (const key of allowed) {
      if (!keys.includes(key)) keys.push(key);
    }
    return { id, name: names.get(id)!, keys };
  });

  const originOf = (synced: SyncedBotGroups, key: string, map?: Map<string, string>) => {
    const origin = synced.previous[key];
    const id = origin && (map?.get(origin.id) ?? origin.id);
    return id && id !== INACTIVE && names.has(id) ? { id, index: origin.index } : undefined;
  };
  const previous: SyncedBotGroups['previous'] = {};
  for (const key of members.get(INACTIVE)!) {
    const rPrev = originOf(remote, key);
    const cPrev = originOf(current, key, idMap);
    const origin = base && sameOrigin(remote.previous[key], base.previous[key])
      ? cPrev
      : (rPrev ?? cPrev);
    if (origin) previous[key] = origin;
  }
  return { groups, previous };
}

/** Apply synced groups into local layout while preserving local collapsed state, rooms and activity. */
export function applySyncedGroups(layout: BotLayout, synced: SyncedBotGroups): BotLayout {
  const clean = extractSyncedGroups(synced);
  if (sameSyncedGroups(layout, clean)) return layout;
  const collapsed = new Map(layout.groups.map(group => [group.id, group.collapsed]));
  const groups: BotGroup[] = clean.groups.map(({ id, name, keys }) => ({
    id,
    name,
    collapsed: collapsed.get(id) ?? (id === INACTIVE),
    keys,
  }));
  const activity: Record<string, number> = {};
  for (const key of layout.rooms) {
    activity[key] = layout.activity[key] ?? 0;
  }
  for (const group of groups) {
    for (const key of group.keys) activity[key] = layout.activity[key] ?? -1;
  }
  return { groups, rooms: [...layout.rooms], activity, previous: clean.previous };
}
