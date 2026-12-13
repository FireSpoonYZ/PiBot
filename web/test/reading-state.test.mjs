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

function session(t, points, state) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  t.mock.method(performance, 'now', () => Date.now());
  globalThis.document = new EventTarget();
  globalThis.window = new EventTarget();
  const view = {
    points, pins: [], reads: [],
    onRead(point) { this.reads.push(point); },
    applyPins(keys) { this.pins = keys; },
  };
  let request = Promise.withResolvers();
  const sync = startReadingSync(state, () => view, input => new Promise(resolve => {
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
