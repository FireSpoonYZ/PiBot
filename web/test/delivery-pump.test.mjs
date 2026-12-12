import assert from 'node:assert/strict';
import test from 'node:test';
import { createMessageDelivery } from '../../host-core/message-delivery.js';
import { digest } from '../../host-core/message-protocol.js';
import { createScopeDelivery } from '../../host-core/scope-delivery.js';

const targetDeviceId = 'peer';
const message = { messageId: 'm' };
const record = { scope: { scopeId: 's', revision: 2 } };
const outbox = () => ({ items: [{ targetDeviceId, message }], nextCursor: null });
const scopeOffers = () => ({ items: [{ targetDeviceId, record, digest: digest(record) }], nextCursor: null });
const ack = { recipientDeviceId: targetDeviceId, messageId: 'm', digest: digest(message) };
const scopeAck = { ...record.scope, digest: digest(record) };
const clock = (t) => t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });

test('send failure backs off only scope; synchronous ACKs see their own registered flight', (t) => {
  clock(t);
  const writes = [];
  const messageLog = {
    outbox, scopeOffers,
    acknowledge: () => writes.push('message'),
    acknowledgeScope: () => writes.push('scope'),
  };
  const messageFrame = { type: 'ack', fromDeviceId: targetDeviceId, ack };
  const scopeFrame = { type: 'scope-ack', fromDeviceId: targetDeviceId, ack: scopeAck };
  let messages = 0;
  let scopes = 0;
  const delivery = createMessageDelivery({
    messageLog,
    send() {
      if (++messages === 1) return false;
      delivery.handle(messageFrame);
      return true;
    },
  });
  const scope = createScopeDelivery({
    messageLog,
    send() {
      if (++scopes === 1) throw new Error('offline');
      scope.handle(scopeFrame);
      return true;
    },
  });
  assert.equal(delivery.handle(messageFrame), undefined);
  assert.equal(scope.handle(scopeFrame), true);
  assert.equal(scope.handle(messageFrame), false);
  assert.deepEqual(writes, ['message']);
  delivery.setOnline(true);
  scope.setOnline(true);
  t.mock.timers.tick(1);
  delivery.wake();
  delivery.wake();
  scope.wake();
  t.mock.timers.tick(1);
  assert.deepEqual([messages, scopes], [2, 1]);
  assert.deepEqual(delivery.getStatus(), { inFlight: 0, lastProblem: null });
  delivery.close();
  scope.setOnline(false);
  scope.setOnline(true);
  t.mock.timers.tick(1);
  assert.deepEqual(writes, ['message', 'message', 'scope']);
  assert.deepEqual(scope.getStatus(), { online: true, inFlight: 0, lastProblem: null });
  scope.close();
});

test('one flight per target, 16 total; cursor rotates even at capacity and resets offline', (t) => {
  clock(t);
  const pages = [];
  const sent = [];
  const items = Array.from({ length: 18 }, (_, i) => ({ targetDeviceId: String(i), message }));
  items.unshift(items[0]);
  const delivery = createMessageDelivery({
    messageLog: {
      outbox(options) {
        pages.push(options);
        return { items, nextCursor: pages.length };
      },
    },
    send: (frame) => sent.push(frame.targetDeviceId),
  });
  delivery.setOnline(true);
  delivery.setOnline(true);
  t.mock.timers.tick(1);
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  assert.deepEqual(sent, Array.from({ length: 16 }, (_, i) => String(i)));
  delivery.setOnline(false);
  delivery.setOnline(true);
  t.mock.timers.tick(1);
  assert.deepEqual(pages, [null, 1, 2, null].map((cursor) => ({ limit: 200, cursor })));
  assert.equal(sent.length, 32);
  delivery.close();
  delivery.close();
  delivery.setOnline(true);
  t.mock.timers.tick(5000);
  assert.equal(pages.length, 4);
});

test('failed ACK storage keeps the flight; late ACK commits without clearing a newer message', (t) => {
  clock(t);
  let current = message;
  const writes = [];
  const delivery = createMessageDelivery({
    messageLog: {
      outbox: () => ({ items: [{ targetDeviceId, message: current }], nextCursor: null }),
      acknowledge(_, value) {
        if (current === message) throw new Error('write failed');
        writes.push(value);
      },
    },
    send: () => true,
  });
  delivery.setOnline(true);
  t.mock.timers.tick(1);
  const frame = { type: 'ack', fromDeviceId: targetDeviceId, ack };
  delivery.handle(frame);
  assert.equal(delivery.getStatus().lastProblem.code, 'STORE_FAILED');
  t.mock.timers.tick(4998);
  assert.equal(delivery.getStatus().inFlight, 1);
  current = { messageId: 'next' };
  t.mock.timers.tick(2);
  delivery.wake();
  t.mock.timers.tick(1);
  assert.equal(delivery.getStatus().inFlight, 0);
  assert.equal(delivery.getStatus().lastProblem.code, 'ACK_TIMEOUT');
  t.mock.timers.tick(1000);
  delivery.wake();
  t.mock.timers.tick(1);
  delivery.handle(frame);
  assert.deepEqual(writes, [ack]);
  assert.equal(delivery.getStatus().inFlight, 1);
  delivery.close();
});

test('only matching scope failures record diagnostics; a failed diagnostic still backs off', (t) => {
  clock(t);
  const errors = [];
  const scope = createScopeDelivery({
    messageLog: {
      scopeOffers,
      recordScopeError(...args) {
        errors.push(args);
        throw new Error('write failed');
      },
    },
    send: () => true,
  });
  scope.setOnline(true);
  t.mock.timers.tick(1);
  scope.handle({ type: 'scope-reject', fromDeviceId: targetDeviceId, ack: { ...scopeAck, revision: 1 } });
  scope.handle({ type: 'scope-unavailable', targetDeviceId, ack: { ...scopeAck, digest: 'stale' } });
  assert.equal(scope.getStatus().inFlight, 1);
  const code = 'OFFLINE';
  scope.handle({ type: 'scope-unavailable', targetDeviceId, ack: scopeAck, code });
  scope.wake();
  t.mock.timers.tick(1);
  assert.deepEqual(errors, [[{ deviceId: targetDeviceId }, scopeAck, code]]);
  assert.deepEqual(scope.getStatus(), {
    online: true, inFlight: 0, lastProblem: { scopeId: 's', targetDeviceId, code },
  });
  scope.setOnline(false);
  assert.deepEqual(scope.getStatus(), { online: false, inFlight: 0, lastProblem: null });
  scope.close();
});
