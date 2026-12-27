import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { ReadingState, isUnread, readPoint } from '../src/gbot-ui/readingState.ts';
import { mergePinOrder, startReadingSync } from '../src/gbot-ui/readingSync.ts';

const primary = (entryId, lineage = 'main', clearedThroughEntryId = 0) => readPoint({
  key: 'bot:phone:private-bot', primaryConversationId: 'conversation',
  lastMessageAt: '2026-05-01T02:03:04Z', lastReply: { entryId, lineage, clearedThroughEntryId },
});

test('same-time messages, forks and resets are distinct; first observation and legacy timestamps are not receipts', () => {
  const state = new ReadingState('');
  const first = primary(5);
  state.baseline([first]);
  const baseline = state.markers.get(first.key);
  assert.equal(baseline.confirmed, false);
  assert.equal(isUnread(first, baseline), false);
  for (const point of [primary(7), primary(1, 'fork'), primary(7, 'main', 6)]) {
    assert.equal(isUnread(point, baseline), true);
  }
  const legacy = readPoint({ key: 'old', lastMessageAt: '2026-05-01T02:03:04Z' });
  state.groupId = 'trusted';
  state.confirm(legacy, true);
  assert.equal(state.pending.size, 0);
  assert.equal(state.confirm(primary(7), true), true);
  assert.equal(state.confirm(first, true), false);
  assert.equal(state.pending.get(first.stream), 7);
  const room = { key: 'room:one', messageId: 'first', lastMessageAt: '2026-05-01T02:03:04Z' };
  assert.ok(isUnread(readPoint({ ...room, messageId: 'second' }), readPoint(room)));
});

test('pin edits preserve unseen devices and do not undo unrelated concurrent changes', () => {
  assert.deepEqual(mergePinOrder(['b', 'x', 'a'], ['a', 'b'], ['a', 'b', 'c']), ['b', 'x', 'a', 'c']);
  assert.deepEqual(mergePinOrder(['a', 'x', 'b'], ['a', 'b'], ['b', 'a']), ['b', 'x', 'a']);
  assert.deepEqual(mergePinOrder(['x', 'b'], ['a', 'b'], ['a', 'c']), ['x', 'c']);
});

function session(t, points, state, groups) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  t.mock.method(performance, 'now', () => Date.now());
  globalThis.document = new EventTarget();
  globalThis.window = new EventTarget();
  const view = {
    points, pins: [], reads: [], groups,
    onRead(point) { view.reads.push(point); },
    applyPins(keys) { view.pins = keys; },
  };
  let request = Promise.withResolvers();
  const sync = startReadingSync(state, () => ({
    ...view,
    groups: view.groups && { ...view.groups },
  }), input => new Promise(resolve => {
    request.resolve({ input, resolve });
  }));
  t.after(() => {
    sync.stop();
    delete globalThis.document;
    delete globalThis.window;
  });
  return {
    view,
    sync,
    async next(ms = 0) {
      t.mock.timers.tick(ms);
      const pending = await request.promise;
      request = Promise.withResolvers();
      return pending;
    },
  };
}

const response = { enabled: true, groupId: 'group', positions: {}, pins: { revision: 0, keys: [] } };

test('first membership check includes reads made during the check, not previous local history or baselines', async t => {
  const state = new ReadingState('');
  const point = primary(7);
  const old = readPoint({ key: 'room:one', messageId: 'old', lastMessageAt: '2026-05-01T02:03:04Z' });
  state.confirm(old, true);
  const { next } = session(t, new Map([[point.key, point]]), state);
  const handshake = await next();
  assert.deepEqual(handshake.input, { keys: [] });
  state.baseline([readPoint({ key: 'room:two', messageId: 'unseen', lastMessageAt: '2026-05-01T02:03:04Z' })]);
  state.confirm(point, true);
  assert.equal(state.pending.size, 0);
  handshake.resolve(response);
  const first = await next();
  assert.deepEqual(first.input.updates?.map(update => update.position), [7]);
  assert.equal(state.pending.get(point.stream), 7);
  first.resolve({ ...response, positions: { [first.input.updates[0].key]: 7 } });
  await setImmediate();
  assert.equal(state.pending.size, 0);
});

test('remote progress between two replies advances the unread boundary without reading the latest reply', async t => {
  const state = new ReadingState('');
  const point = primary(11);
  state.confirm(primary(5), true);
  const { next } = session(t, new Map([[point.key, point]]), state);
  (await next()).resolve(response);
  const page = await next();
  page.resolve({ ...response, positions: { [page.input.keys[0]]: 9 } });
  await setImmediate();
  const marker = state.markers.get(point.key);
  assert.equal(marker.position, 9);
  assert.equal(isUnread(point, marker), true);
  assert.equal(state.pending.size, 0);
});

test('a fresh cache restores a Center read cursor below the current reply', async t => {
  const state = new ReadingState('');
  const point = primary(11);
  state.baseline([point]);
  const { next } = session(t, new Map([[point.key, point]]), state);
  (await next()).resolve(response);
  const page = await next();
  page.resolve({ ...response, positions: { [page.input.keys[0]]: 9 } });
  await setImmediate();
  assert.equal(state.markers.get(point.key).position, 9);
  assert.equal(isUnread(point, state.markers.get(point.key)), true);
  assert.equal(state.pending.size, 0);
});

test('late replies cannot clear a newer message; offline reads survive until acknowledged and revocation discards the old group', async t => {
  const state = new ReadingState('');
  state.groupId = response.groupId;
  const first = primary(7);
  state.confirm(primary(5), true);
  const points = new Map([[first.key, first]]);
  const { view, next, sync } = session(t, points, state);
  const handshake = await next();
  assert.deepEqual(handshake.input, { keys: [] });
  handshake.resolve(response);
  const initial = await next();
  const [digest] = initial.input.keys;
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(initial.input.updates, [{ key: digest, position: 5 }]);
  assert.ok(!JSON.stringify(initial.input).includes('private-bot'));
  points.set(first.key, primary(9));
  state.confirm(primary(9), true);
  initial.resolve({ ...response, positions: { [digest]: 7 } });
  await setImmediate();
  assert.deepEqual(view.reads, []);
  assert.equal(state.pending.get(first.stream), 9);
  sync.flush();
  const retry = await next(550);
  assert.deepEqual(retry.input.updates, [{ key: digest, position: 9 }]);
  retry.resolve({ ...response, positions: { [digest]: 9 } });
  await setImmediate();
  assert.equal(state.pending.size, 0);
  state.confirm(primary(11), true);
  sync.flush();
  (await next(550)).resolve({ enabled: false });
  await setImmediate();
  assert.equal(state.groupId, '');
  assert.equal(state.pending.size, 0);
  assert.equal(state.markers.get(first.key).position, 11);
});

test('a large directory rotates bounded pages and a second pin edit survives its in-flight predecessor', async t => {
  const state = new ReadingState('');
  const points = new Map(Array.from({ length: 300 }, (_, i) => {
    const key = 'room:' + i;
    return [key, readPoint({ key, messageId: 'id-' + i, lastMessageAt: '2026-05-01T02:03:04Z' })];
  }));
  const { view, next } = session(t, points, state);
  view.pins = ['room:5'];
  (await next()).resolve(response);
  const first = await next();
  assert.equal(first.input.keys.length, 256);
  view.pins = [];
  first.resolve({ ...response, pins: { revision: 1, keys: first.input.pins.keys } });
  await setImmediate();
  const second = await next(550);
  assert.equal(second.input.keys.length, 44);
  assert.equal(new Set([...first.input.keys, ...second.input.keys]).size, 300);
  assert.deepEqual(second.input.pins, { revision: 1, keys: [] });
  second.resolve({ ...response, pins: { revision: 2, keys: [] }, positions: { [second.input.keys[0]]: 1 } });
  await setImmediate();
  assert.equal(view.reads.length, 1);
  assert.deepEqual(view.pins, []);
});

const groupsOf = (custom = [], ungrouped = [], inactive = [], previous = {}) => ({
  groups: [...custom, { id: 'ungrouped', name: '', keys: ungrouped }, { id: 'inactive', name: '', keys: inactive }],
  previous,
});
const withGroups = (revision, data) => ({ ...response, botGroups: { revision, ...data } });

async function startGroupSync(t, initial, remote, { state = new ReadingState(''), points = new Map() } = {}) {
  const groups = {
    scope: 'test', editSeq: 0, current: initial, applied: [],
    apply(next) { groups.applied.push(next); groups.current = next; },
    edit(next) { groups.current = next; groups.editSeq += 1; },
  };
  const run = session(t, points, state, groups);
  (await run.next()).resolve(remote ? withGroups(remote.revision, remote) : response);
  return { ...run, state, groups };
}

test('old Center and oversized local groups skip group sync without blocking read receipts', async t => {
  const state = new ReadingState('');
  const first = primary(7);
  state.groupId = response.groupId;
  state.confirm(first, true);
  const points = new Map([[first.key, first]]);
  const local = groupsOf([{ id: 'custom-1', name: 'Work', keys: ['bot:desk:a'] }]);
  const { next, groups } = await startGroupSync(t, local, null, { state, points });

  const oldCenter = await next();
  assert.equal('botGroups' in oldCenter.input, false);
  assert.deepEqual(oldCenter.input.updates?.map(u => u.position), [7]);
  // Center starts returning botGroups while local exceeds the 256-group wire limit.
  const remote = groupsOf([{ id: 'custom-1', name: 'Remote', keys: ['bot:desk:a'] }]);
  groups.current = groupsOf(Array.from({ length: 255 }, (_, i) => ({ id: `custom-${i + 1}`, name: `G${i + 1}`, keys: [] })));
  const newer = primary(9);
  points.set(newer.key, newer);
  state.confirm(newer, true);
  oldCenter.resolve({ ...withGroups(1, remote), positions: { [oldCenter.input.updates[0].key]: 7 } });
  await setImmediate();

  const oversized = await next(550);
  assert.equal(oversized.input.botGroups, undefined);
  assert.deepEqual(oversized.input.updates?.map(u => u.position), [9]);
  oversized.resolve({ ...withGroups(1, remote), positions: { [oversized.input.updates[0].key]: 9 } });
  await setImmediate();
  assert.equal(state.pending.size, 0);
  assert.equal(state.groupBase, null);
  assert.deepEqual(groups.applied, []);
});

test('bot groups adopt remote on empty client, stay quiet on routine reorder, and apply remote updates', async t => {
  const remote = groupsOf([{ id: 'custom-1', name: 'Work', keys: ['bot:desk:a'] }], ['bot:phone:b', 'bot:phone:c']);
  const { next, state, groups } = await startGroupSync(t, groupsOf(), { revision: 1, ...remote });

  const adopt = await next();
  assert.equal(adopt.input.botGroups, undefined);
  adopt.resolve(withGroups(1, remote));
  await setImmediate();
  assert.deepEqual(groups.applied, [remote]);
  assert.deepEqual(state.groupBase, remote);

  // Local autoRise reorders ungrouped without bumping editSeq or groupsDirty.
  groups.current = groupsOf([{ id: 'custom-1', name: 'Work', keys: ['bot:desk:a'] }], ['bot:phone:c', 'bot:phone:b']);
  const quiet = await next(1200);
  assert.equal(quiet.input.botGroups, undefined);
  quiet.resolve(withGroups(1, remote));
  await setImmediate();
  assert.equal(groups.applied.length, 1);

  // The layout cache can be lost separately from the persisted reading-sync base.
  groups.current = groupsOf([], ['bot:desk:a', 'bot:phone:b', 'bot:phone:c']);
  const recover = await next(1200);
  assert.equal(recover.input.botGroups, undefined);
  recover.resolve(withGroups(1, remote));
  await setImmediate();
  assert.deepEqual(groups.current, remote);

  const updated = groupsOf([{ id: 'custom-2', name: 'Ops', keys: ['bot:phone:b'] }], ['bot:desk:a', 'bot:phone:c']);
  const pull = await next(1200);
  assert.equal(pull.input.botGroups, undefined);
  pull.resolve(withGroups(2, updated));
  await setImmediate();
  assert.deepEqual(groups.applied, [remote, remote, updated]);
  assert.deepEqual(state.groupBase, updated);
});

test('bot groups push initial layout, persist offline edits, replay CAS and in-flight edits, and clear on revocation', async t => {
  const store = new Map();
  t.mock.getter(globalThis, 'localStorage', () => ({
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, String(value)); },
  }));
  const initial = groupsOf([{ id: 'custom-1', name: 'Work', keys: ['bot:desk:a'] }], ['bot:desk:b']);
  const { next, sync, state, groups } = await startGroupSync(
    t, initial, { revision: 0, ...groupsOf() }, { state: new ReadingState('acct') },
  );

  // Fresh Center accepts existing local layout without redundant apply.
  const push = await next();
  assert.deepEqual(push.input.botGroups, { revision: 0, ...initial });
  push.resolve(withGroups(1, initial));
  await setImmediate();
  assert.deepEqual(groups.applied, []);
  assert.deepEqual(state.groupBase, initial);

  // Persist pending offline edit across restart, then hit a CAS conflict at rev 2.
  const offlineEdit = groupsOf(
    [{ id: 'custom-1', name: 'Proj', keys: ['bot:desk:a'] }],
    [], ['bot:desk:b'], { 'bot:desk:b': { id: 'ungrouped', index: 0 } },
  );
  state.groupsDirty = true;
  state.save();
  const reloaded = new ReadingState('acct');
  assert.deepEqual(reloaded.groupBase, initial);
  assert.equal(reloaded.groupsDirty, true);

  groups.current = offlineEdit;
  const remoteConcurrent = groupsOf([
    { id: 'custom-1', name: 'Work', keys: ['bot:desk:a'] },
    { id: 'custom-2', name: 'Ops', keys: ['bot:phone:c'] },
  ], ['bot:desk:b']);
  const conflict = await next(1200);
  assert.deepEqual(conflict.input.botGroups, { revision: 1, ...offlineEdit });
  conflict.resolve(withGroups(2, remoteConcurrent));
  await setImmediate();
  assert.equal(state.groupsDirty, true);
  assert.deepEqual(state.groupBase, initial);

  // Replay merged rev 2 while deleting Proj in flight, then verify Ops survives on rev 4.
  const replay = await next(550);
  assert.equal(replay.input.botGroups?.revision, 2);
  assert.deepEqual(replay.input.botGroups?.groups.map(g => g.name), ['Proj', 'Ops', '', '']);
  const mergedRev3 = { groups: replay.input.botGroups.groups, previous: replay.input.botGroups.previous };
  groups.edit(groupsOf([], ['bot:desk:a'], ['bot:desk:b'], { 'bot:desk:b': { id: 'ungrouped', index: 0 } }));
  replay.resolve(withGroups(3, mergedRev3));
  await setImmediate();
  assert.deepEqual(state.groupBase, offlineEdit);
  assert.equal(state.groupsDirty, true);

  const followUp = await next(550);
  assert.equal(followUp.input.botGroups?.revision, 3);
  assert.deepEqual(followUp.input.botGroups?.groups, [
    { id: 'custom-2', name: 'Ops', keys: ['bot:phone:c'] },
    { id: 'ungrouped', name: '', keys: ['bot:desk:a'] },
    { id: 'inactive', name: '', keys: ['bot:desk:b'] },
  ]);
  const rev4 = { groups: followUp.input.botGroups.groups, previous: followUp.input.botGroups.previous };
  followUp.resolve(withGroups(4, rev4));
  await setImmediate();
  assert.equal(state.groupsDirty, false);
  assert.deepEqual(state.groupBase, rev4);
  assert.deepEqual(groups.current, rev4);

  // Revocation clears sync metadata while leaving local groups untouched.
  sync.flush();
  (await next(550)).resolve({ enabled: false });
  await setImmediate();
  assert.equal(state.groupId, '');
  assert.equal(state.groupBase, null);
  assert.equal(state.groupsDirty, false);
  assert.deepEqual(groups.current, rev4);
});
