import assert from 'node:assert/strict';
import test from 'node:test';
import {
  botChatKey, canGroup, deleteGroup, editGroup, emptyLayout, forgetConversation, groupNameTaken, groupOf,
  INACTIVE, moveBot, parseLayout, reconcileLayout, reorderGroup, restoreBot, UNGROUPED,
} from '../src/gbot-ui/botGroups.ts';

const a = botChatKey({ deviceId: 'desk', botId: 'same' });
const b = botChatKey({ deviceId: 'phone', botId: 'same' });
const c = 'bot:desk:other';
const room = 'room:one';
const entry = (key, activity, created = 0) => ({ key, activity, created });
const rows = [entry(a, 10), entry(b, 20), entry(c, 0, 15), entry(room, 30)];
const initial = () => reconcileLayout(emptyLayout(), rows, true, [a, room]);
const keys = (layout, id = UNGROUPED) => layout.groups.find(group => group.id === id).keys;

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
