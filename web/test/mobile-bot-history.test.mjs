import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const vite = await createServer({
  root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false,
  server: { middlewareMode: true, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
  esbuild: { jsx: 'automatic' },
});
test.after(() => vite.close());
const { advanceMobileHistoryCatchUp, readBotHistory, sharedHistoryRead } = await vite.ssrLoadModule('/web/src/hub/shared.tsx');

test('mobile bot history keeps the same wire options and drops stale partial reads on either source', async () => {
  const base = { botId: 'bot-1', limit: 200, googleApproval: true };
  const cursor = { after: 1 };
  const identity = { profileId: 'profile-1', targetDeviceId: 'device-2', generation: 3, kind: 'relay' };
  const expected = [{ ...base, chunked: true }, base, { ...base, limit: 100 }, { ...base, chunked: true, cursor }, { ...base, cursor }];
  for (const kind of ['local', 'remote']) {
    const sent = [];
    function page(method, params) {
      assert.equal(method, 'history');
      sent.push(params);
      if (params.chunked) throw Object.assign(new Error('legacy host'), { code: 'INVALID_ARGUMENT' });
      if (!params.cursor && params.limit > 100) throw Object.assign(new Error('too large'), { code: 'RESPONSE_TOO_LARGE' });
      return { botId: base.botId, conversationId: 'conv-1', items: [{ id: params.cursor ? 2 : 1 }], nextCursor: params.cursor ? null : cursor };
    }
    const api = {
      async call(target, method, params) {
        assert.equal(target, identity);
        return page(method, params);
      },
    };
    const source = kind === 'remote' ? { api, identity } : {
      call: async ({ method, params }) => ({ result: page(method, params) }),
    };
    assert.deepEqual(await readBotHistory(base.botId, source), { items: [{ id: 1 }, { id: 2 }] });
    assert.deepEqual(sent, expected);

    sent.length = 0;
    const flights = new Map();
    const epoch = { current: 1 };
    const read = () => sharedHistoryRead(flights, 'scope', epoch, () => sent.length < 3,
      fresh => readBotHistory(base.botId, source, fresh));
    const first = read();
    assert.equal(read(), first);
    assert.equal(await first, null);
    assert.deepEqual(sent, expected.slice(0, 3));
  }
});

test('mobile history discards ordinary pages across an edit fork even when the reset id is unchanged', async () => {
  const cursor = { after: 6 };
  const sent = [];
  const result = await readBotHistory('a', { async call({ params }) {
    sent.push(params.cursor);
    const historyLineage = sent.length === 1 ? 'before' : 'after';
    return { result: {
      historyLineage, clearedThroughEntryId: 5, nextCursor: params.cursor ? null : cursor,
      items: [{ id: params.cursor ? 7 : 6, text: historyLineage }],
    } };
  } });
  assert.deepEqual(sent, [undefined, cursor, undefined, cursor]);
  assert.deepEqual(result, { items: [{ id: 6, text: 'after' }, { id: 7, text: 'after' }], clearedThroughEntryId: 5, historyLineage: 'after' });
});

test('mobile history rejects after four unstable passes, including a missing lineage on the last page', async () => {
  let calls = 0;
  await assert.rejects(readBotHistory('a', { async call({ params }) {
    assert.ok(++calls <= 8);
    return { result: params.cursor
      ? { items: [], nextCursor: null, clearedThroughEntryId: 0 }
      : { items: [{ id: 1 }], nextCursor: { after: 1 }, clearedThroughEntryId: 0, historyLineage: 'current' } };
  } }), { code: 'HISTORY_EPOCH_CHANGED' });
  assert.equal(calls, 8);
});

test('mobile live history scopes its baseline and defers hidden changes to the foreground full read', () => {
  const target = { scopeKey: 's', botKey: 'a', epoch: 1, observation: 1 };
  const advance = (previous, busy, lastEntryId, hidden = false, change = {}) =>
    advanceMobileHistoryCatchUp(previous, { ...target, ...change }, { busy, lastEntryId }, hidden);
  const first = advance(null, false, 1);
  assert.equal(first.shouldCatchUp, false);
  const busy = advance(first.state, true, 2);
  assert.equal(busy.shouldCatchUp, false);
  assert.equal(advance(busy.state, true, 3).shouldCatchUp, false);
  const settled = advance(busy.state, false, 2);
  assert.equal(settled.shouldCatchUp, true);
  assert.equal(advance(settled.state, false, 2).shouldCatchUp, false);
  assert.equal(advance(settled.state, false, 5).shouldCatchUp, true);

  const hidden = advance(settled.state, false, 5, true);
  assert.equal(hidden.shouldCatchUp, false);
  assert.equal(hidden.state.resumeEpoch, target.epoch);
  assert.equal(advance(hidden.state, false, 6).shouldCatchUp, false); // foreground debounce
  for (const change of [{ scopeKey: 'other' }, { botKey: 'b' }, { epoch: 2 }, { observation: 2 }]) {
    assert.equal(advance(busy.state, false, 6, false, change).shouldCatchUp, false);
    const rebound = advance(hidden.state, false, 6, false, change);
    assert.equal(rebound.state.resumeEpoch, null);
    assert.equal(rebound.shouldCatchUp, false);
    assert.equal(advance(rebound.state, false, 7, false, change).shouldCatchUp, true);
  }
});

test('sharedHistoryRead coalesces overlapping live and terminal catch-ups behind one stale RPC', async () => {
  const flights = new Map();
  const epoch = { current: 1 };
  const old = Promise.withResolvers();
  const sent = [];
  const updated = { id: 8, model: [{ role: 'toolResult', durableWait: true }] };
  const source = { async call({ params }) {
    sent.push(params.cursor);
    return { result: sent.length === 1 ? await old.promise : { items: [updated], clearedThroughEntryId: 7 } };
  } };
  const read = catchUp => sharedHistoryRead(flights, 'a', epoch, () => true,
    fresh => readBotHistory('a', source, fresh), catchUp);
  const first = read();
  await Promise.resolve();
  assert.equal(read(true), first);
  assert.equal(read(true), first);
  assert.equal(sent.length, 1);
  old.resolve({ items: [{ id: 1 }], nextCursor: { after: 1 } });
  assert.deepEqual(await first, { items: [updated], clearedThroughEntryId: 7 });
  assert.deepEqual(sent, [undefined, undefined]); // no stale continuation or third full read
  assert.equal(flights.size, 0);
});

test('sharedHistoryRead drops dirty pre-clear reads without reusing or evicting their replacement', async () => {
  const flights = new Map();
  const epoch = { current: 1 };
  const old = Promise.withResolvers();
  const replacement = Promise.withResolvers();
  let calls = 0;
  const read = catchUp => sharedHistoryRead(flights, 'a', epoch, () => true,
    () => ++calls === 1 ? old.promise : replacement.promise, catchUp);
  const first = read();
  await Promise.resolve();
  assert.equal(read(true), first);
  epoch.current++;
  const next = read(true);
  assert.notEqual(next, first);
  assert.equal(read(true), next); // same tick, before the new RPC starts
  old.resolve('old');
  assert.equal(await first, null);
  assert.equal(read(), next);
  replacement.resolve('new');
  assert.equal(await next, 'new');
  assert.equal(calls, 2);
  assert.equal(flights.size, 0);
});
