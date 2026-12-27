import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidSyncedBotGroups } from '../../center-contract/reading-sync.js';
import {
  botChatKey, canGroup, deleteGroup, editGroup, emptyLayout, forgetConversation, groupNameTaken, groupOf,
  INACTIVE, moveBot, parseLayout, reconcileLayout, reorderGroup, restoreBot, UNGROUPED,
} from '../src/gbot-ui/botGroups.ts';
import {
  applySyncedGroups, extractSyncedGroups, mergeSyncedGroups,
} from '../src/gbot-ui/botGroupSync.ts';

const a = botChatKey({ deviceId: 'desk', botId: 'same' });
const b = botChatKey({ deviceId: 'phone', botId: 'same' });
const c = 'bot:desk:other';
const d = 'bot:phone:extra';
const x = 'bot:tablet:unseen';
const room = 'room:one';
const entry = (key, activity, created = 0) => ({ key, activity, created });
const rows = [entry(a, 10), entry(b, 20), entry(c, 0, 15), entry(room, 30)];
const initial = () => reconcileLayout(emptyLayout(), rows, true, [a, room]);
const keys = (layout, id = UNGROUPED) => layout.groups.find(group => group.id === id).keys;
const synced = (groups, previous = {}) => ({ groups, previous });
const g = (id, name, list) => ({ id, name, keys: list });
const emptySynced = () => extractSyncedGroups(emptyLayout());

test('only the local primary and archived bots are excluded; pins seed order, rooms are not bots', () => {
  const primary = { deviceId: 'desk', isPrimary: true };
  assert.equal(canGroup(primary, 'desk'), false);
  assert.equal(canGroup(primary, 'phone'), true);
  assert.equal(canGroup({ ...primary, isPrimary: false, archivedAt: '2026-10-12' }, 'desk'), false);
  const layout = initial();
  assert.deepEqual(keys(layout), [a, b, c]);
  assert.deepEqual(layout.rooms, [room]);
  assert.equal(moveBot(layout, room, INACTIVE), layout);
  assert.equal(moveBot(layout, 'bot:desk:primary', INACTIVE), layout);
  assert.equal(layout.groups[1].collapsed, true);
});

test('group names cannot collide with either language or another group on rename', () => {
  const layout = editGroup(initial(), undefined, 'Work', new Map());
  for (const name of ['未分组', '不活跃', ' Ungrouped ', 'INACTIVE', ' work ']) {
    assert.equal(groupNameTaken(layout, name), true);
  }
  assert.equal(groupNameTaken(layout, 'Work', layout.groups[0].id), false);
});

test('manual drag survives refresh and restart; only new activity rises within the current group', () => {
  const manual = moveBot(initial(), c, UNGROUPED, a);
  const restored = parseLayout(JSON.stringify(manual));
  assert.deepEqual(keys(restored), [c, a, b]);
  assert.equal(reconcileLayout(restored, rows, true, [a]), restored);
  const fixed = reconcileLayout(restored, [entry(b, 31)], false, []);
  assert.deepEqual(keys(fixed), [c, a, b]);
  assert.equal(reconcileLayout(fixed, [entry(b, 31), entry(a, 5)], true, []), fixed);
  const active = reconcileLayout(fixed, [entry(b, 35), entry(a, 34)], true, []);
  assert.deepEqual(keys(active), [b, a, c]);
  assert.deepEqual(active.rooms, [room]);
  const custom = editGroup(active, undefined, 'Work', new Map([[b, true], [c, true]]));
  const next = reconcileLayout(custom, [entry(c, 80)], true, []);
  assert.deepEqual(groupOf(next, c).keys, [c, b]);
  assert.deepEqual(keys(next), [a]);
});

test('inactive is explicit, restorable and unaffected by replies, hidden members and group reordering', () => {
  const work = editGroup(initial(), undefined, 'Work', new Map([[a, true], [b, true]]));
  const id = groupOf(work, a).id;
  const away = moveBot(work, a, INACTIVE);
  const newer = reconcileLayout(away, [entry(a, 99)], true, []);
  const edited = editGroup(newer, id, 'New name', new Map([[c, true]]));
  const ordered = reorderGroup(edited, INACTIVE, 0);
  assert.deepEqual(ordered.groups.map(group => group.id), [INACTIVE, id, UNGROUPED]);
  assert.deepEqual(keys(ordered, INACTIVE), [a]);
  assert.deepEqual(keys(ordered, id), [b, c]);
  assert.deepEqual(keys(restoreBot(ordered, a), id), [a, b, c]);
  const removed = deleteGroup(ordered, id);
  assert.deepEqual(keys(removed), [b, c]);
  assert.deepEqual(keys(restoreBot(removed, a)), [b, c, a]);
  assert.equal(deleteGroup(ordered, INACTIVE), ordered);
  assert.equal(deleteGroup(ordered, UNGROUPED), ordered);
  assert.equal(editGroup(ordered, INACTIVE, 'renamed', new Map()), ordered);
  const forgotten = forgetConversation(ordered, a);
  assert.equal(groupOf(forgotten, a), undefined);
  assert.equal(forgotten.previous[a], undefined);
  assert.equal(forgotten.activity[a], undefined);
  assert.throws(() => parseLayout(JSON.stringify({ ...work, groups: [...work.groups, work.groups[0]] })));
});

test('custom group ids are random and sync extract/apply isolates local fields and autoRise baseline', () => {
  const first = editGroup(initial(), undefined, 'Work', new Map([[a, true]]));
  const firstId = groupOf(first, a).id;
  assert.match(firstId, /^custom-g[0-9a-f]{12}$/);
  const secondId = groupOf(editGroup(deleteGroup(first, firstId), undefined, 'Work', new Map([[a, true]])), a).id;
  assert.notEqual(secondId, firstId);
  assert.equal(parseLayout(JSON.stringify({
    groups: [{ id: 'custom-1', name: 'Old', collapsed: true, keys: [a] }, ...emptyLayout().groups],
    rooms: [], activity: { [a]: 5 }, previous: {},
  })).groups[0].id, 'custom-1');

  const away = moveBot(first, c, INACTIVE);
  const extracted = extractSyncedGroups(away);
  assert.equal(isValidSyncedBotGroups(extracted), true);
  assert.equal('rooms' in extracted, false);
  assert.equal('collapsed' in extracted.groups[0], false);
  const collapsed = { ...away, groups: away.groups.map(group => group.id === firstId ? { ...group, collapsed: true } : group) };
  assert.equal(applySyncedGroups(collapsed, extracted), collapsed);

  const fresh = reconcileLayout(emptyLayout(), [entry(room, 40)], true, []);
  const applied = applySyncedGroups(fresh, synced(
    [g(firstId, 'Work', [a, b, x]), g(UNGROUPED, '', []), g(INACTIVE, '', [c])],
    { [c]: { id: firstId, index: 1 } },
  ));
  assert.deepEqual(applied.rooms, [room]);
  assert.equal(applied.activity[a], -1);
  assert.deepEqual(parseLayout(JSON.stringify(applied)), applied);
  const baselined = reconcileLayout(applied, [entry(a, 10), entry(b, 50)], true, []);
  assert.deepEqual(keys(baselined, firstId), [a, b, x]);
  assert.deepEqual(keys(reconcileLayout(baselined, [entry(a, 10), entry(b, 80)], true, []), firstId), [b, a, x]);
  assert.deepEqual(keys(restoreBot(baselined, c), firstId), [a, c, b, x]);
});

test('first sync preserves local organization, merges same-named groups and separates colliding legacy ids', () => {
  const localOnly = synced([g(INACTIVE, '', [c]), g('custom-1', 'Work', [b, a]), g(UNGROUPED, '', [d])], { [c]: { id: 'custom-1', index: 0 } });
  assert.deepEqual(mergeSyncedGroups(emptySynced(), null, localOnly), localOnly);

  const remote = synced([g('custom-1', 'Work', [a]), g(UNGROUPED, '', [b, c]), g(INACTIVE, '', [])]);
  const local = synced(
    [g('custom-1', 'Personal', [b]), g('custom-2', 'work', [d]), g(UNGROUPED, '', [a]), g(INACTIVE, '', [c])],
    { [c]: { id: 'custom-1', index: 0 } },
  );
  const merged = mergeSyncedGroups(remote, null, local);
  assert.equal(isValidSyncedBotGroups(merged), true);
  const personal = merged.groups.find(group => group.name === 'Personal');
  assert.match(personal.id, /^custom-g[0-9a-f]{12}$/);
  assert.deepEqual(merged.groups.map(group => [group.id, group.keys]), [
    ['custom-1', [a, d]], [personal.id, [b]], [UNGROUPED, []], [INACTIVE, [c]],
  ]);
  assert.deepEqual(merged.previous, { [c]: { id: personal.id, index: 0 } });
});

test('three-way merge prevents deleted group resurrection, preserves unseen bots and replays local edits', () => {
  const g1 = 'custom-gaaaaaaaaaaaa';
  const g2 = 'custom-gbbbbbbbbbbbb';
  const gR = 'custom-g222222222222';
  const gL = 'custom-g333333333333';
  const base = synced([g(g1, 'Work', [a, b]), g(g2, 'Ops', [c]), g(UNGROUPED, '', [d]), g(INACTIVE, '', [])]);
  const delG1 = synced([g(g2, 'Ops', [c]), g(UNGROUPED, '', [d, a, b]), g(INACTIVE, '', [])]);
  const localEdit = synced([g(g1, 'Work v2', [a, b]), g(g2, 'Ops', [c, d]), g(UNGROUPED, '', []), g(INACTIVE, '', [])]);

  const afterRDel = mergeSyncedGroups(delG1, base, localEdit);
  assert.equal(isValidSyncedBotGroups(afterRDel), true);
  assert.deepEqual(afterRDel.groups.map(group => [group.id, group.keys]), [[g2, [c, d]], [UNGROUPED, [a, b]], [INACTIVE, []]]);

  const remoteUnseen = synced(
    [g(g1, 'Work v2', [b, x]), g(g2, 'Ops', [c]), g(UNGROUPED, '', [d]), g(INACTIVE, '', [a])],
    { [a]: { id: g1, index: 0 } },
  );
  const afterLDel = mergeSyncedGroups(remoteUnseen, base, delG1);
  assert.equal(isValidSyncedBotGroups(afterLDel), true);
  assert.deepEqual(afterLDel.groups.map(group => [group.id, group.keys]), [[g2, [c]], [UNGROUPED, [d, b, x]], [INACTIVE, [a]]]);
  assert.deepEqual(afterLDel.previous, {});

  const rConc = synced([g(g1, 'Work', [a, x, b]), g(g2, 'Ops', [c]), g(gR, 'Remote', []), g(UNGROUPED, '', [d]), g(INACTIVE, '', [])]);
  const lConc = synced(
    [g(g1, 'Team', [b, a, d]), g(g2, 'Ops', []), g(gL, 'Local', []), g(UNGROUPED, '', []), g(INACTIVE, '', [c])],
    { [c]: { id: g2, index: 0 } },
  );
  const conc = mergeSyncedGroups(rConc, base, lConc);
  assert.equal(isValidSyncedBotGroups(conc), true);
  assert.deepEqual(conc.groups.map(group => [group.id, group.name]), [
    [g1, 'Team'], [g2, 'Ops'], [gR, 'Remote'], [gL, 'Local'], [UNGROUPED, ''], [INACTIVE, ''],
  ]);
  assert.deepEqual(conc.groups[0].keys, [b, x, a, d]);
  assert.deepEqual(conc.previous, { [c]: { id: g2, index: 0 } });
});
