// Primary chat live field deltas (primary-delta-v1) across Host, relay route
// table and remote client, primary history tail continuation (tailCursor +
// lineage + waitsDigest + chunking), and desktop sync/read-mark/directory helpers.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALL_LIVE_EXTENSIONS,
  LIVE_EXT_PRIMARY_DELTA,
  NO_LIVE_EXTENSIONS,
  formatLiveExtensionsHeader,
  intersectLiveExtensions,
  normalizeLiveFrame,
  normalizeLiveUpdate,
  parseLiveExtensionsHeader,
  projectLiveUpdateForPeer,
  readLiveHostFrame,
  readLiveServerFrame,
} from '../../host-core/remote-live-protocol.js';
import { openLiveRoutes } from '../../host-core/relay-live.js';
import { createHostLiveReceiver } from '../../host-core/host-live.js';
import { installRemoteLive } from '../../host-core/remote-live-client.js';
import { liveChangesNeedSnapshot } from '../../host-core/runtime-live-projection.js';
import { readPrimaryHistory } from '../../host-core/runtime-history.js';
import { HistoryEpochChangedError, fetchBotHistoryPages, readHistoryLineage, readHistoryPage } from '../src/history.ts';
import {
  advanceChatBoardRefresh,
  appendPrimaryHistoryTail,
  durableWaitsSignature,
  hasPendingWaitOverlay,
  mergePrimaryHistoryTail,
  primaryHistoryTailKey,
  readPrimaryHistoryTailCursor,
  trackLiveEntryForDirectory,
} from '../../desktop/web/src/primaryChatSync.ts';

const BOT = 'bot-delta';
const CONV = 'conv-public-1';
const HOST = 'host-delta';
const PRIMARY = { kind: 'primary', botId: BOT };
const LEGACY_PLUS_DELTA = Object.freeze({ durableWaits: false, hostSources: true, primaryDelta: true });

function bigState(overrides = {}) {
  const history = Array.from({ length: 48 }, (_, i) => ({
    id: i + 1,
    kind: 'pi.assistant',
    messages: [{ role: 'assistant', text: `entry ${i} `.padEnd(800, 'x'), truncated: false }],
  }));
  return {
    history,
    historyTruncated: false,
    lastEntryId: 48,
    generation: null,
    tools: [],
    toolsTruncated: false,
    busy: false,
    queuedCount: 0,
    activity: { phase: 'idle', source: null, scopeId: null, requestId: null, startedAt: null },
    ...overrides,
  };
}

const RUNNING = { phase: 'running', source: 'primary', scopeId: null, requestId: null, startedAt: null };

function snapshotFrame(sequence, state = bigState()) {
  return { type: 'snapshot', botId: BOT, conversationId: CONV, sequence, state };
}

function updateFrame(sequence, baseSequence, changes) {
  return { type: 'update', botId: BOT, conversationId: CONV, sequence, baseSequence, changes };
}

// ---- protocol ----

test('primary-delta-v1 is advertised by new peers and dropped by legacy intersection', () => {
  assert.equal(LIVE_EXT_PRIMARY_DELTA, 'primary-delta-v1');
  assert.equal(ALL_LIVE_EXTENSIONS.primaryDelta, true);
  assert.match(formatLiveExtensionsHeader(ALL_LIVE_EXTENSIONS), /(^|,)primary-delta-v1(,|$)/);
  assert.equal(parseLiveExtensionsHeader('durable-waits-v1, primary-delta-v1').primaryDelta, true);
  assert.equal(Boolean(intersectLiveExtensions(ALL_LIVE_EXTENSIONS, NO_LIVE_EXTENSIONS).primaryDelta), false);
  assert.equal(intersectLiveExtensions(ALL_LIVE_EXTENSIONS, ALL_LIVE_EXTENSIONS), ALL_LIVE_EXTENSIONS);
});

test('update frames use a strict field whitelist, bounds, identity and sequence chaining', () => {
  const ok = normalizeLiveUpdate(updateFrame(3, 2, { activity: RUNNING, busy: true }), PRIMARY, { liveExtensions: ALL_LIVE_EXTENSIONS });
  assert.deepEqual(Object.keys(ok.changes).sort(), ['activity', 'busy']);
  assert.equal(ok.baseSequence, 2);
  // Empty changes stay representable so a relay can keep sequence continuity.
  assert.deepEqual(normalizeLiveUpdate(updateFrame(4, 3, {}), PRIMARY, { liveExtensions: ALL_LIVE_EXTENSIONS }).changes, {});

  const reject = (frame, options = { liveExtensions: ALL_LIVE_EXTENSIONS }, target = PRIMARY) =>
    assert.throws(() => normalizeLiveUpdate(frame, target, options));
  reject(updateFrame(3, 2, { secretDocs: 'raw' }));
  reject(updateFrame(3, 2, JSON.parse('{"__proto__":{"polluted":true}}')));
  reject(updateFrame(3, 2, { turnAdmission: undefined }));
  reject({ ...updateFrame(3, 2, { busy: true }), scopeId: 'scope-1' });
  reject({ ...updateFrame(3, 2, { busy: true }), extra: 1 });
  reject(updateFrame(3, 2, { busy: true }), { liveExtensions: NO_LIVE_EXTENSIONS });
  reject(updateFrame(3, 2, { busy: true }), { liveExtensions: ALL_LIVE_EXTENSIONS }, { kind: 'work', botId: BOT, scopeId: 's' });
  reject(updateFrame(3, 2, { busy: true }), { liveExtensions: ALL_LIVE_EXTENSIONS }, { kind: 'primary', botId: 'other' });
  reject(updateFrame(2, 2, { busy: true }));
  reject({ ...updateFrame(3, 2, { busy: true }), conversationId: null });
  reject(updateFrame(3, 2, { activity: null }));
  reject(updateFrame(3, 2, { history: [{ id: 1, kind: 'x', messages: [{ role: 'system', text: 'x', truncated: false }] }] }));
  reject(updateFrame(3, 2, { durableWaits: [] }), { liveExtensions: LEGACY_PLUS_DELTA });
  reject(updateFrame(3, 2, { googleSetupRevision: 1 }), { liveExtensions: LEGACY_PLUS_DELTA });
  assert.throws(
    () => normalizeLiveUpdate(updateFrame(3, 2, { generation: { text: 'x'.repeat(8 * 1024 * 1024), truncated: false } }), PRIMARY,
      { liveExtensions: ALL_LIVE_EXTENSIONS }),
    (err) => err.code === 'REQUEST_TOO_LARGE',
  );
  // Snapshots still go through the snapshot validator.
  assert.equal(normalizeLiveFrame(snapshotFrame(1), PRIMARY, { liveExtensions: ALL_LIVE_EXTENSIONS }).type, 'snapshot');
});

test('wire readers gate update frames and live-request delta on the negotiated extension', () => {
  const hostFrame = { type: 'live-frame', routeId: 'route-1', frame: updateFrame(2, 1, { busy: true }) };
  assert.equal(readLiveHostFrame(hostFrame, { liveExtensions: ALL_LIVE_EXTENSIONS }).frame.type, 'update');
  assert.throws(() => readLiveHostFrame(hostFrame, { liveExtensions: NO_LIVE_EXTENSIONS }));
  const clientFrame = { type: 'live-frame', watchId: 'w', targetDeviceId: HOST, frame: updateFrame(2, 1, { busy: true }) };
  assert.equal(readLiveServerFrame(clientFrame, { liveExtensions: ALL_LIVE_EXTENSIONS }).frame.type, 'update');
  assert.throws(() => readLiveServerFrame(clientFrame, { liveExtensions: NO_LIVE_EXTENSIONS }));

  const request = { type: 'live-request', routeId: 'route-1', fromDeviceId: 'client-1', target: PRIMARY, delta: true };
  assert.equal(readLiveServerFrame(request, { liveExtensions: ALL_LIVE_EXTENSIONS }).delta, true);
  assert.throws(() => readLiveServerFrame(request, { liveExtensions: NO_LIVE_EXTENSIONS }));
  assert.throws(() => readLiveServerFrame({ ...request, delta: false }, { liveExtensions: ALL_LIVE_EXTENSIONS }));
  assert.throws(() => readLiveServerFrame({ ...request, target: { kind: 'work', botId: BOT, scopeId: 's' } },
    { liveExtensions: ALL_LIVE_EXTENSIONS }));
  const { delta: _omit, ...legacyRequest } = request;
  assert.equal('delta' in readLiveServerFrame(legacyRequest, { liveExtensions: NO_LIVE_EXTENSIONS }), false);
});

test('per-peer update projection strips fields the peer did not negotiate', () => {
  const update = updateFrame(2, 1, { durableWaits: [], busy: true });
  const legacy = projectLiveUpdateForPeer(update, LEGACY_PLUS_DELTA);
  assert.deepEqual(legacy.changes, { busy: true });
  assert.equal(projectLiveUpdateForPeer(update, ALL_LIVE_EXTENSIONS), update);
  assert.deepEqual(projectLiveUpdateForPeer(updateFrame(3, 2, { durableWaits: [] }), LEGACY_PLUS_DELTA).changes, {});
});

test('runtime falls back to a snapshot when a live field disappears', () => {
  assert.equal(liveChangesNeedSnapshot({ turnAdmission: undefined, busy: true }), true);
  assert.equal(liveChangesNeedSnapshot({ busy: true, turnAdmission: null }), false);
  assert.equal(liveChangesNeedSnapshot(null), false);
});

// ---- relay route table ----

test('relay accepts updates only on delta routes, after a snapshot, chained to the last sequence', () => {
  const routes = openLiveRoutes();
  const client = {};
  const host = {};
  const options = { liveExtensions: ALL_LIVE_EXTENSIONS };
  const record = routes.open(client, 'watch-1', host, HOST, PRIMARY, true);
  assert.equal(record.delta, true);
  assert.equal(routes.applyFrame(record, updateFrame(1, 0, { busy: true }), options).ok, false, 'missing baseline');
  assert.equal(routes.applyFrame(record, snapshotFrame(1), options).ok, true);
  const applied = routes.applyFrame(record, updateFrame(2, 1, { activity: RUNNING }), options);
  assert.equal(applied.ok, true);
  assert.equal(applied.snapshot.type, 'update');
  assert.equal('history' in applied.snapshot.changes, false);
  assert.equal(routes.applyFrame(record, updateFrame(4, 3, { busy: true }), options).ok, false, 'dropped frame');
  assert.equal(routes.applyFrame(record, { ...updateFrame(3, 2, { busy: true }), conversationId: 'forked' }, options).ok, false);
  // A fresh snapshot re-bases the route.
  assert.equal(routes.applyFrame(record, snapshotFrame(5), options).ok, true);
  assert.equal(routes.applyFrame(record, updateFrame(6, 5, { busy: true }), options).ok, true);
  // Payload never stays in the route record.
  assert.equal(JSON.stringify(record).includes('entry 0'), false);

  const legacy = routes.open({}, 'watch-2', host, HOST, PRIMARY, false);
  assert.equal(routes.applyFrame(legacy, snapshotFrame(1), options).ok, true);
  assert.equal(routes.applyFrame(legacy, updateFrame(2, 1, { busy: true }), options).ok, false, 'legacy route');
  const work = routes.open({}, 'watch-3', host, HOST, { kind: 'work', botId: BOT, scopeId: 'scope-1' }, true);
  assert.equal(work.delta, false);
});

// ---- Host receiver ----

function liveSource() {
  const queue = [];
  const waiters = [];
  let ended = false;
  const finish = () => {
    ended = true;
    while (waiters.length) waiters.shift()({ value: undefined, done: true });
  };
  return {
    push(frame) {
      if (waiters.length) waiters.shift()({ value: frame, done: false });
      else queue.push(frame);
    },
    observe(_target, { signal }) {
      signal.addEventListener('abort', finish, { once: true });
      const iterator = {
        next() {
          if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => waiters.push(resolve));
        },
        return() {
          finish();
          return Promise.resolve({ value: undefined, done: true });
        },
        [Symbol.asyncIterator]() { return iterator; },
      };
      return iterator;
    },
  };
}

async function waitUntil(predicate) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition not reached');
}

function startReceiver({ delta, liveExtensions = ALL_LIVE_EXTENSIONS, sendImpl }) {
  const source = liveSource();
  const sent = [];
  const receiver = createHostLiveReceiver({
    deviceId: HOST,
    observe: source.observe,
    send: sendImpl ?? ((frame) => { sent.push(frame); return true; }),
    liveExtensions,
  });
  receiver.handle({
    type: 'live-request', routeId: 'route-1', fromDeviceId: 'client-1', target: PRIMARY, ...(delta ? { delta: true } : {}),
  });
  return { source, sent, receiver };
}

test('Host sends one full snapshot then small field updates on a delta route', async () => {
  const { source, sent, receiver } = startReceiver({ delta: true });
  try {
    source.push({ type: 'snapshot', botId: BOT, conversationId: CONV, sequence: 1, state: bigState() });
    await waitUntil(() => sent.length === 1);
    assert.equal(sent[0].frame.type, 'snapshot');
    assert.ok(JSON.stringify(sent[0]).length > 30_000);

    source.push({ type: 'update', botId: BOT, conversationId: CONV, sequence: 2, changes: { activity: RUNNING, busy: true } });
    await waitUntil(() => sent.length === 2);
    const update = sent[1].frame;
    assert.equal(update.type, 'update');
    assert.equal(update.baseSequence, 1);
    assert.deepEqual(Object.keys(update.changes).sort(), ['activity', 'busy']);
    assert.ok(JSON.stringify(sent[1]).length < 1024, 'small field change must not resend history');

    // A local reset snapshot (e.g. after SSE backpressure or edit-fork rebind) is forwarded whole and re-bases.
    source.push({ type: 'snapshot', botId: BOT, conversationId: CONV, sequence: 5, state: bigState({ busy: true }) });
    source.push({ type: 'update', botId: BOT, conversationId: CONV, sequence: 6, changes: { busy: false } });
    await waitUntil(() => sent.length === 4);
    assert.equal(sent[2].frame.type, 'snapshot');
    assert.equal(sent[3].frame.type, 'update');
    assert.equal(sent[3].frame.baseSequence, 5);
  } finally {
    await receiver.close();
  }
});

test('Host ends a delta route with BACKPRESSURE rather than dropping an update, and reset blocks stale generation', async () => {
  let rejectSecond = false;
  const sent = [];
  const { source, receiver } = startReceiver({
    delta: true,
    sendImpl: (frame) => {
      sent.push(frame);
      if (rejectSecond && frame.type === 'live-frame') return false;
      return true;
    },
  });
  try {
    source.push({ type: 'snapshot', botId: BOT, conversationId: CONV, sequence: 1, state: bigState() });
    await waitUntil(() => sent.length === 1);
    rejectSecond = true;
    source.push({ type: 'update', botId: BOT, conversationId: CONV, sequence: 2, changes: { busy: true } });
    await waitUntil(() => sent.some((f) => f.type === 'live-end'));
    const end = sent.find((f) => f.type === 'live-end');
    assert.equal(end.reason, 'error');
    assert.equal(end.code, 'BACKPRESSURE');
    // Further updates on the failed route must never be sent.
    const countAfterEnd = sent.length;
    source.push({ type: 'update', botId: BOT, conversationId: CONV, sequence: 3, changes: { busy: false } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sent.length, countAfterEnd);
  } finally {
    await receiver.close();
  }

  // New generation via reset() stops old-generation updates from reaching the socket.
  const gen = startReceiver({ delta: true });
  try {
    gen.source.push({ type: 'snapshot', botId: BOT, conversationId: CONV, sequence: 1, state: bigState() });
    await waitUntil(() => gen.sent.length === 1);
    gen.receiver.reset();
    gen.source.push({ type: 'update', botId: BOT, conversationId: CONV, sequence: 2, changes: { busy: true } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(gen.sent.length, 1);
  } finally {
    await gen.receiver.close();
  }
});

test('Host keeps baseSequence on the last sent frame when a projected update is empty', async () => {
  const { source, sent, receiver } = startReceiver({ delta: true, liveExtensions: LEGACY_PLUS_DELTA });
  try {
    source.push({ type: 'snapshot', botId: BOT, conversationId: CONV, sequence: 1, state: bigState() });
    await waitUntil(() => sent.length === 1);
    source.push({ type: 'update', botId: BOT, conversationId: CONV, sequence: 2, changes: { durableWaits: [] } });
    source.push({ type: 'update', botId: BOT, conversationId: CONV, sequence: 3, changes: { busy: true } });
    await waitUntil(() => sent.length === 2);
    assert.equal(sent[1].frame.type, 'update');
    assert.equal(sent[1].frame.baseSequence, 1);
    assert.deepEqual(sent[1].frame.changes, { busy: true });
  } finally {
    await receiver.close();
  }
});

test('Host keeps legacy full snapshots when the relay did not mark the route as delta', async () => {
  for (const options of [{ delta: false }, { delta: true, liveExtensions: { ...LEGACY_PLUS_DELTA, primaryDelta: false } }]) {
    const { source, sent, receiver } = startReceiver(options);
    try {
      source.push({ type: 'snapshot', botId: BOT, conversationId: CONV, sequence: 1, state: bigState() });
      source.push({ type: 'update', botId: BOT, conversationId: CONV, sequence: 2, changes: { busy: true } });
      await waitUntil(() => sent.length === 2);
      assert.equal(sent[1].frame.type, 'snapshot');
      assert.equal(sent[1].frame.state.busy, true);
      assert.equal(sent[1].frame.state.history.length, 48);
    } finally {
      await receiver.close();
    }
  }
});

// ---- remote client ----

function remoteHarness(liveExtensions = ALL_LIVE_EXTENSIONS) {
  const sent = [];
  let violations = 0;
  const client = { closed: false, violated: false, liveExtensions };
  const remote = installRemoteLive(client, {
    error: (code, outcome) => Object.assign(new Error(code), { code, outcome }),
    send: (frame) => { sent.push(frame); return { ok: true }; },
    violate: () => { violations += 1; },
  });
  const open = (options) => {
    const iterator = remote.live(HOST, PRIMARY, options);
    const watchId = sent.filter((frame) => frame.type === 'live-open').at(-1).watchId;
    const deliver = (frame) => remote.handleFrame({ type: 'live-frame', watchId, targetDeviceId: HOST, frame });
    const deliverEnd = (reason = 'stopped') =>
      remote.handleFrame({ type: 'live-end', watchId, targetDeviceId: HOST, reason });
    return { iterator, deliver, deliverEnd };
  };
  return { open, get violations() { return violations; } };
}

test('remote client yields merged updates to delta consumers and never drops accumulated changes', async () => {
  const harness = remoteHarness();
  const { iterator, deliver, deliverEnd } = harness.open({ deltas: true });
  try {
    deliver(snapshotFrame(1));
    assert.equal((await iterator.next()).value.type, 'snapshot');

    // Slow consumer: multiple updates arrive before the next pull and merge associatively.
    deliver(updateFrame(2, 1, { activity: RUNNING, busy: true }));
    deliver(updateFrame(3, 2, { busy: false, queuedCount: 1 }));
    const merged = (await iterator.next()).value;
    assert.equal(merged.type, 'update');
    assert.equal(merged.sequence, 3);
    assert.deepEqual(merged.changes, { activity: RUNNING, busy: false, queuedCount: 1 });
    assert.equal('history' in merged.changes, false);

    // Pending snapshot + later update collapse into one rebuilt snapshot.
    deliver(snapshotFrame(4, bigState({ lastEntryId: 49 })));
    deliver(updateFrame(5, 4, { busy: true }));
    const rebuilt = (await iterator.next()).value;
    assert.equal(rebuilt.type, 'snapshot');
    assert.equal(rebuilt.sequence, 5);
    assert.equal(rebuilt.state.busy, true);
    assert.equal(rebuilt.state.lastEntryId, 49);
    assert.equal(rebuilt.state.history.length, 48);

    // Pending update superseded by a reset snapshot collapses to the reset snapshot.
    deliver(updateFrame(6, 5, { queuedCount: 2 }));
    deliver(snapshotFrame(7, bigState({ busy: false, lastEntryId: 50 })));
    const resetSnap = (await iterator.next()).value;
    assert.equal(resetSnap.type, 'snapshot');
    assert.equal(resetSnap.sequence, 7);
    assert.equal(resetSnap.state.lastEntryId, 50);

    // Pending update followed by normal end delivers the update before end.
    deliver(updateFrame(8, 7, { busy: false, queuedCount: 0 }));
    deliverEnd('stopped');
    const finalUpdate = (await iterator.next()).value;
    assert.equal(finalUpdate.type, 'update');
    assert.equal(finalUpdate.sequence, 8);
    assert.deepEqual((await iterator.next()).value, { type: 'end', reason: 'stopped' });
    assert.equal(harness.violations, 0);
  } finally {
    await iterator.return();
  }
});

test('remote client expands updates to full snapshots for consumers that did not opt in', async () => {
  const harness = remoteHarness();
  const { iterator, deliver } = harness.open();
  try {
    deliver(snapshotFrame(1));
    await iterator.next();
    deliver(updateFrame(2, 1, { busy: true }));
    const expanded = (await iterator.next()).value;
    assert.equal(expanded.type, 'snapshot');
    assert.equal(expanded.state.busy, true);
    assert.equal(expanded.state.history.length, 48);
  } finally {
    await iterator.return();
  }
});

test('remote client rejects updates without baseline, with gaps, or without the extension', async () => {
  const noBase = remoteHarness();
  const first = noBase.open({ deltas: true });
  first.deliver(updateFrame(2, 1, { busy: true }));
  assert.equal(noBase.violations, 1);
  await first.iterator.return();

  const gap = remoteHarness();
  const second = gap.open({ deltas: true });
  second.deliver(snapshotFrame(1));
  second.deliver(updateFrame(3, 2, { busy: true }));
  assert.equal(gap.violations, 1);
  await second.iterator.return();

  const legacy = remoteHarness({ ...LEGACY_PLUS_DELTA, primaryDelta: false });
  const third = legacy.open({ deltas: true });
  third.deliver(snapshotFrame(1));
  third.deliver(updateFrame(2, 1, { busy: true }));
  assert.equal(legacy.violations, 1);
  await third.iterator.return();
});

// ---- primary history tailCursor, chunking, clear, fork & wait overlays ----

function makeMockConversation(initialId, initialEntries) {
  let id = initialId;
  let entries = [...initialEntries];
  const calls = [];
  const conv = {
    get id() { return id; },
    setConversation(nextId, nextEntries) {
      id = nextId;
      entries = [...nextEntries];
    },
    push(...more) {
      entries.push(...more);
    },
    calls,
    async entries(query, limit, cursor) {
      calls.push({ id, query, limit, cursor });
      if (query?.order === 'descending') {
        const reversed = [...entries].reverse();
        const start = cursor?.index ?? 0;
        const items = reversed.slice(start, start + limit);
        const next = start + items.length < reversed.length ? { index: start + items.length } : null;
        return { items, next };
      }
      const minId = query?.minEntryId ?? 0;
      const filtered = entries.filter((e) => e.id >= minId);
      let start = 0;
      if (cursor && typeof cursor.after === 'number') {
        start = filtered.findIndex((e) => e.id > cursor.after);
        if (start === -1) start = filtered.length;
      }
      const items = filtered.slice(start, start + limit);
      const hasMore = start + items.length < filtered.length;
      const next = hasMore ? { after: items[items.length - 1].id, order: 'ascending' } : null;
      return { items, next };
    },
  };
  return conv;
}

function makeTextEntry(id, text) {
  return {
    id,
    kind: 'pi.assistant',
    model: [{ role: 'assistant', content: [{ type: 'text', text }] }],
  };
}

test('readPrimaryHistory tailCursor fetches only newly appended entries, handles empty tail and large chunked entries', async () => {
  const conv = makeMockConversation(10, [makeTextEntry(1, 'first'), makeTextEntry(2, 'second')]);
  const initial = await readPrimaryHistory(conv, { limit: 200, chunked: true }, {}, { afterReset: true, botId: BOT });
  assert.deepEqual(initial.items.map((e) => e.id), [1, 2]);
  assert.equal(initial.nextCursor, null);
  assert.equal(initial.clearedThroughEntryId, 0);
  assert.ok(readHistoryLineage(initial.historyLineage));
  const tail1 = readPrimaryHistoryTailCursor(initial.tailCursor);
  assert.ok(tail1);
  assert.equal(tail1.afterEntryId, 2);

  // Empty tail: no new entries returns [] and preserves afterEntryId.
  const emptyTail = await readPrimaryHistory(conv, { limit: 200, chunked: true, cursor: tail1.cursor }, {}, { afterReset: true, botId: BOT });
  assert.deepEqual(emptyTail.items, []);
  assert.equal(emptyTail.nextCursor, null);
  assert.equal(readPrimaryHistoryTailCursor(emptyTail.tailCursor)?.afterEntryId, 2);

  // Normal turn appends entries 3 and 4: tail read queries minEntryId=3 and never resends 1..2.
  conv.push(makeTextEntry(3, 'third'), makeTextEntry(4, 'fourth'));
  const added = await readPrimaryHistory(conv, { limit: 200, chunked: true, cursor: tail1.cursor }, {}, { afterReset: true, botId: BOT });
  assert.deepEqual(added.items.map((e) => e.id), [3, 4]);
  const tail2 = readPrimaryHistoryTailCursor(added.tailCursor);
  assert.equal(tail2?.afterEntryId, 4);

  // Oversized chunked entry at the tail reassembles cleanly via readHistoryPage and advances tailCursor past it.
  const hugeText = 'Z'.repeat(300 * 1024);
  conv.push(makeTextEntry(5, hugeText));
  const chunked = await readHistoryPage(
    (c, limit, isChunked) => readPrimaryHistory(conv, { limit, cursor: c, chunked: isChunked }, {}, { afterReset: true, botId: BOT }),
    tail2.cursor,
    200,
  );
  assert.equal(chunked.items.length, 1);
  assert.equal(chunked.items[0].id, 5);
  assert.equal(chunked.items[0].model[0].content[0].text.length, hugeText.length);
  assert.equal(chunked.nextCursor, null);
  const tail3 = readPrimaryHistoryTailCursor(chunked.tailCursor);
  assert.equal(tail3?.afterEntryId, 5);

  // Next turn after the huge entry fetches only entry 6 without re-chunking entry 5.
  conv.push(makeTextEntry(6, 'after-huge'));
  const afterHuge = await readPrimaryHistory(conv, { limit: 200, chunked: true, cursor: tail3.cursor }, {}, { afterReset: true, botId: BOT });
  assert.deepEqual(afterHuge.items.map((e) => e.id), [6]);
});

test('readPrimaryHistory invalidates tailCursor on /clear, edit fork (new native conversation), wait change, or work history', async () => {
  let activeWaits = [];
  const waits = {
    async list() { return activeWaits; },
    async getPresentation(_botId, details) {
      return { details, live: details?.status === 'pending', status: details?.status ?? 'answered' };
    },
  };
  const conv = makeMockConversation(20, [makeTextEntry(1, 'a'), makeTextEntry(2, 'b')]);
  const initial = await readPrimaryHistory(conv, { limit: 200, chunked: true }, {}, { afterReset: true, botId: BOT, waits });
  const tail = initial.tailCursor;
  assert.ok(tail);

  // 1) /clear appends pi.reset -> stale tailCursor rejected with INVALID_ARGUMENT.
  conv.push({ id: 3, kind: 'pi.reset', model: [] }, makeTextEntry(4, 'fresh'));
  await assert.rejects(
    () => readPrimaryHistory(conv, { limit: 200, chunked: true, cursor: tail }, {}, { afterReset: true, botId: BOT, waits }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );

  // 2) Edit fork switches native conversation.id (public conversationId unchanged) -> lineage changes -> rejected.
  const afterClear = await readPrimaryHistory(conv, { limit: 200, chunked: true }, {}, { afterReset: true, botId: BOT, waits });
  assert.equal(afterClear.clearedThroughEntryId, 3);
  conv.setConversation(21, [makeTextEntry(1, 'a'), makeTextEntry(5, 'edited')]);
  await assert.rejects(
    () => readPrimaryHistory(conv, { limit: 200, chunked: true, cursor: afterClear.tailCursor }, {}, { afterReset: true, botId: BOT, waits }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
  const afterFork = await readPrimaryHistory(conv, { limit: 200, chunked: true }, {}, { afterReset: true, botId: BOT, waits });
  assert.notEqual(afterFork.historyLineage, afterClear.historyLineage);

  // 3) Questionnaire wait overlay transition changes waitsDigest -> stale tailCursor rejected.
  activeWaits = [{ waitId: 'w1', conversationId: 21, status: 'pending', details: { status: 'pending' } }];
  const withWait = await readPrimaryHistory(conv, { limit: 200, chunked: true }, {}, { afterReset: true, botId: BOT, waits });
  activeWaits = [];
  await assert.rejects(
    () => readPrimaryHistory(conv, { limit: 200, chunked: true, cursor: withWait.tailCursor }, {}, { afterReset: true, botId: BOT, waits }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );

  // 4) Work history (afterReset: false) neither emits nor accepts primary-history-tail cursors.
  const workPage = await readPrimaryHistory(conv, { limit: 200 }, {}, { afterReset: false, botId: BOT });
  assert.equal(workPage.tailCursor, undefined);
  assert.equal(workPage.historyLineage, undefined);
  await assert.rejects(
    () => readPrimaryHistory(conv, { limit: 200, cursor: withWait.tailCursor }, {}, { afterReset: false, botId: BOT }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
  // Extra fields on a forged tailCursor are rejected.
  await assert.rejects(
    () => readPrimaryHistory(conv, { limit: 200, cursor: { ...withWait.tailCursor, extra: 1 } }, {}, { afterReset: true, botId: BOT, waits }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
});

test('readHistoryPage detects mid-chunk lineage change and does not retry chunked:false for stale tail cursors', async () => {
  let fetchCount = 0;
  await assert.rejects(
    () => readHistoryPage(async () => {
      fetchCount += 1;
      const err = new Error('stale tail cursor');
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }, { kind: 'primary-history-tail', afterEntryId: 5, clearedThroughEntryId: 0, lineage: 'abc', waitsDigest: '' }, 200),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );
  assert.equal(fetchCount, 1, 'stale tail cursor must not waste a chunked:false retry');

  let chunkCall = 0;
  await assert.rejects(
    () => readHistoryPage(async () => {
      chunkCall += 1;
      return {
        items: [],
        clearedThroughEntryId: 0,
        historyLineage: chunkCall === 1 ? 'lineage-a' : 'lineage-b',
        entryChunk: { entryId: 10, offset: chunkCall === 1 ? 0 : 4, json: '{"id', complete: false },
        nextCursor: { kind: 'history-entry-chunk', position: null, entryId: 10, offset: 4 },
      };
    }, null, 200),
    HistoryEpochChangedError,
  );
});

test('desktop single-pass history reports a new cutoff without retrying its stale cursor', async () => {
  const tail = { kind: 'primary-history-tail', afterEntryId: 5 };
  const next = { after: 6 };
  const sent = [];
  await assert.rejects(fetchBotHistoryPages(async cursor => {
    sent.push(cursor);
    return cursor === tail
      ? { items: [{ id: 6 }], nextCursor: next, clearedThroughEntryId: 0 }
      : { items: [], nextCursor: null, clearedThroughEntryId: 7 };
  }, { cursor: tail, maxAttempts: 1 }), { code: 'HISTORY_EPOCH_CHANGED', clearedThroughEntryId: 7 });
  assert.deepEqual(sent, [tail, next]);
});

// ---- desktop helpers ----

const idOf = (item) => item.id;

test('history tail append and legacy anchor merge guard against forks, clears, duplicates and pending waits', () => {
  const prev = [1, 2, 3, 4, 5].map((id) => ({ id, v: 'old' }));
  // New Host tail append: empty preserves reference, valid newer entries append, non-monotonic rejects.
  assert.equal(appendPrimaryHistoryTail(prev, [], 5, idOf), prev);
  assert.deepEqual(
    appendPrimaryHistoryTail(prev, [{ id: 6, v: 'new' }, { id: 7, v: 'new' }], 5, idOf).map((e) => e.id),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.equal(appendPrimaryHistoryTail(prev, [{ id: 5, v: 'dup' }], 5, idOf), null);
  assert.equal(appendPrimaryHistoryTail(prev, [{ id: 7 }, { id: 6 }], 5, idOf), null);
  assert.equal(appendPrimaryHistoryTail(prev, [{ id: 6 }], 3, idOf), null, 'stale afterEntryId behind cache');

  // Legacy Host page merge: replaces from anchor onward; rejects fork/clear anchor mismatch.
  const merged = mergePrimaryHistoryTail(prev, [{ id: 4, v: 'new' }, { id: 5, v: 'new' }, { id: 6, v: 'new' }], 4, idOf);
  assert.deepEqual(merged.map((item) => `${item.id}:${item.v}`), ['1:old', '2:old', '3:old', '4:new', '5:new', '6:new']);
  assert.deepEqual(mergePrimaryHistoryTail(prev, [{ id: 4 }, { id: 7 }], 4, idOf).map(idOf), [1, 2, 3, 4, 7]);
  assert.equal(mergePrimaryHistoryTail(prev, [{ id: 9 }, { id: 10 }], 4, idOf), null);
  assert.equal(mergePrimaryHistoryTail(prev, [], 4, idOf), null);
  assert.equal(mergePrimaryHistoryTail(prev.slice(0, 3), [{ id: 4 }], 4, idOf), null);
  assert.equal(mergePrimaryHistoryTail(prev, [{ id: 4 }, { id: 4 }], 4, idOf), null);
  assert.notEqual(primaryHistoryTailKey('s1', 'b'), primaryHistoryTailKey('s2', 'b'));

  // Pending wait overlay detection (new Host durableWait + legacy Host/Relay fallback).
  const pendingLive = [{ model: [{ role: 'toolResult', toolName: 'ask_user_question', durableWait: true }] }];
  const settledEntry = [{
    model: [{ role: 'toolResult', toolName: 'ask_user_question', durableWait: false, details: { presentation: { kind: 'questionnaire', status: 'answered' } } }],
  }];
  const legacyPending = [{
    model: [{ role: 'toolResult', toolName: 'ask_user_question', details: { presentation: { kind: 'questionnaire', status: 'pending' } } }],
  }];
  assert.equal(hasPendingWaitOverlay(pendingLive, true), true);
  assert.equal(hasPendingWaitOverlay(settledEntry, true), false);
  assert.equal(hasPendingWaitOverlay(settledEntry, false), false);
  assert.equal(hasPendingWaitOverlay(legacyPending, false), true);
  assert.equal(hasPendingWaitOverlay(legacyPending, true), false);
});

test('directory refresh only follows committed entries, not tokens, busy flips or reconnect snapshots', () => {
  const first = trackLiveEntryForDirectory(null, 'k', 10);
  assert.equal(first.changed, false);
  assert.equal(trackLiveEntryForDirectory(first.baseline, 'k', 10).changed, false);
  assert.equal(trackLiveEntryForDirectory(first.baseline, 'k', 11).changed, true);
  assert.equal(trackLiveEntryForDirectory(first.baseline, 'other', 11).changed, false);
});

test('selected chat reads the board on mount and settle/result transitions only, never while streaming', () => {
  const s0 = advanceChatBoardRefresh(null, 's1:bot', null);
  assert.equal(s0.seq, 0);
  // First live snapshot seeds the baseline without triggering a duplicate mount read.
  const s1 = advanceChatBoardRefresh(s0, 's1:bot', { busy: false, lastEntryId: 5 });
  assert.equal(s1.seq, 0);
  // Turn start and streaming updates while busy never trigger getBotBoard.
  const s2 = advanceChatBoardRefresh(s1, 's1:bot', { busy: true, lastEntryId: 6 });
  assert.equal(s2.seq, 0);
  const s3 = advanceChatBoardRefresh(s2, 's1:bot', { busy: true, lastEntryId: 7 });
  assert.equal(s3.seq, 0);
  // Turn settles (busy true -> false): triggers exactly one authoritative read.
  const s4 = advanceChatBoardRefresh(s3, 's1:bot', { busy: false, lastEntryId: 7 });
  assert.equal(s4.seq, 1);
  // Idle updates without a new entry do not re-read.
  const s5 = advanceChatBoardRefresh(s4, 's1:bot', { busy: false, lastEntryId: 7 });
  assert.equal(s5.seq, 1);
  // Coalesced fast turn or clear while idle moves lastEntryId: triggers one read.
  const s6 = advanceChatBoardRefresh(s5, 's1:bot', { busy: false, lastEntryId: 9 });
  assert.equal(s6.seq, 2);
  // Switching Bot or reconnecting resets seq to 0 (signature change drives mount read).
  const s7 = advanceChatBoardRefresh(s6, 's2:bot', { busy: false, lastEntryId: 9 });
  assert.equal(s7.seq, 0);
});

test('questionnaire wait set identity is order-insensitive and absent on old Hosts', () => {
  const a = { installationId: 'i', conversationId: 1, requestId: 'r1' };
  const b = { installationId: 'i', conversationId: 1, requestId: 'r2' };
  assert.equal(durableWaitsSignature([a, b]), durableWaitsSignature([b, a]));
  assert.notEqual(durableWaitsSignature([a]), durableWaitsSignature([a, b]));
  assert.equal(durableWaitsSignature(undefined), null);
});
