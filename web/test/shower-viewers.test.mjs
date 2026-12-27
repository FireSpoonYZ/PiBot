import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createShowerManager } from '../../host-core/shower-manager.js';
import { normalizeControlCall } from '../../host-core/remote-control-protocol.js';

const actor = { deviceId: 'device', botId: 'bot', kind: 'primary', conversationId: 'conversation' };
const caller = { transport: 'relay', clientId: 'relay:viewer' };
const human = { source: 'human', caller };
const size = { width: 800, height: 600 };

function fixture() {
  const events = [];
  const backend = {
    platform: 'linux',
    async ensure({ sessionId }) {
      return { sessionId, ...size, phase: 'ready', capabilities: {}, updatedAt: new Date().toISOString() };
    },
    async *video(record, { signal, codec }) {
      try {
        for (;;) {
          signal.throwIfAborted();
          yield { codec, ...size, key: true, imageWidth: 400, imageHeight: 300, data: '/9j/2Q==' };
        }
      } finally {
        events.push('stopped');
      }
    },
    async input(record, value) {
      events.push(value.phase);
      return { type: value.type, sessionId: record.sessionId };
    },
    async release() { return { phase: 'closed' }; },
    async status() {}, async frame() {}, async launch() {}, async secretInput() {}, async close() {},
  };
  return { manager: createShowerManager({ backend }), events };
}

test('Shower pointer events require the active peer, successful takeover and current geometry', async t => {
  const { manager, events } = fixture();
  t.after(() => manager.close());
  const { sessionId } = await manager.ensure(actor);
  const viewId = randomUUID();
  const stream = manager.video(actor, { sessionId, viewId, codec: 'jpeg', fps: 15 }, { caller });
  const point = { type: 'pointer', x: 799, y: 1, ...size, button: 'left', viewId, gestureId: randomUUID() };
  const input = (phase, patch = {}, options = human) =>
    manager.input(actor, sessionId, { ...point, phase, ...patch }, options);
  const mismatch = { code: 'SHOWER_SESSION_MISMATCH' };
  const first = (await stream.next()).value;
  assert.equal(first.frame.seq, 1);
  assert.equal(first.frame.sessionId, sessionId);
  await assert.rejects(input('down'), mismatch);
  assert.throws(() => manager.cancel(actor, sessionId, { viewId, caller: { ...caller, clientId: 'other' } }), mismatch);
  const grant = manager.cancel(actor, sessionId, { viewId, caller });
  await assert.rejects(input('down'), mismatch);
  grant();
  await assert.rejects(input('down', {}, { ...human, source: 'agent' }), mismatch);
  await assert.rejects(input('down', {}, { ...human, caller: { ...caller, transport: 'local' } }), mismatch);
  await assert.rejects(input('down', { x: 800 }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => normalizeControlCall('sendShowerInput', {
    botId: actor.botId, sessionId, input: { ...point, phase: 'down', caller },
  }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(events, []);
  await input('hover');
  await input('down');
  await assert.rejects(input('hover'), mismatch);
  await assert.rejects(input('move', { gestureId: randomUUID() }), mismatch);
  await input('move');
  await assert.rejects(input('up', { width: 801 }), mismatch);
  await assert.rejects(input('up'), mismatch);
  await input('down');
  await input('up');
  await input('down');
  await stream.return();
  await setImmediate();
  assert.deepEqual(events, ['hover', 'down', 'move', 'cancel', 'down', 'up', 'down', 'stopped', 'cancel']);
  await assert.rejects(input('up'), mismatch);
});

test('a static view, a long press and an in-place codec change keep the same controller', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const { manager, events } = fixture();
  t.after(() => manager.close());
  const { sessionId } = await manager.ensure(actor);
  const viewId = randomUUID();
  const channel = {};
  const stream = manager.video(actor, { sessionId, viewId, codec: 'h264', fps: 30 }, { caller, channel });
  assert.equal((await stream.next()).value.frame.codec, 'h264');
  manager.cancel(actor, sessionId, { viewId, caller })();
  const pointer = { type: 'pointer', x: 100, y: 80, ...size, viewId, gestureId: randomUUID(), button: 'left' };
  const input = phase => manager.input(actor, sessionId, { ...pointer, phase }, human);
  t.mock.timers.tick(5000);
  await input('down');
  t.mock.timers.tick(301000);
  await setImmediate();
  assert.deepEqual(events, ['down']);
  channel.refresh(true);
  const { frame } = (await stream.next()).value;
  assert.equal(frame.codec, 'jpeg');
  assert.equal(frame.seq, 2);
  await input('move');
  await input('up');
  await stream.return();
  assert.deepEqual(events, ['down', 'stopped', 'move', 'up', 'stopped']);
});

test('Shower stream cancellation and replacement cannot authorize stale viewers', async t => {
  const { manager, events } = fixture();
  t.after(() => manager.close());
  const { sessionId } = await manager.ensure(actor);
  const viewId = randomUUID();
  const opts = { sessionId, viewId, codec: 'jpeg', fps: 15 };
  const abort = new AbortController();
  const first = manager.video(actor, opts, { caller, signal: abort.signal });
  await first.next();
  const grant = manager.cancel(actor, sessionId, { viewId, caller });
  await assert.rejects(manager.video({ ...actor, botId: 'other' }, opts, { caller }).next(),
    { code: 'SHOWER_SESSION_MISMATCH' });
  await assert.rejects(manager.video(actor, opts, { caller }).next(), { code: 'SHOWER_BUSY' });
  abort.abort();
  await first.return();
  const stream = manager.video(actor, opts, { caller });
  await stream.next();
  assert.throws(grant, { code: 'SHOWER_SESSION_MISMATCH' });
  manager.cancel(actor, sessionId, { caller, viewId })();
  await manager.input(actor, sessionId, {
    type: 'pointer', phase: 'down', ...size, x: 0, y: 0, button: 'left', viewId, gestureId: randomUUID(),
  }, human);
  await manager.release(actor, sessionId, human);
  await stream.return();
  assert.deepEqual(events, ['stopped', 'down', 'cancel', 'stopped']);
  await assert.rejects(manager.video(actor, opts, { caller }).next(), { code: 'SHOWER_SESSION_NOT_FOUND' });
});
