import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopClient } from '../../desktop/web/src/api.ts';

const flushAsync = () => new Promise((resolve) => setImmediate(resolve));

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockTransport({ onRequest, onObserve } = {}) {
  const requests = [];
  const observations = new Map();
  const unobserved = [];

  const transport = {
    async request(op, params) {
      requests.push({ op, params });
      if (onRequest) {
        return await onRequest(op, params);
      }
      if (op === 'observe_ack') {
        return { acknowledged: true };
      }
      return {};
    },
    async pickFile() {
      return null;
    },
    async observe(observationId, targetDeviceId, target, onEvent) {
      const entry = { observationId, targetDeviceId, target, onEvent };
      observations.set(observationId, entry);
      if (onObserve) {
        await onObserve(entry);
      }
    },
    async unobserve(observationId) {
      unobserved.push(observationId);
    },
  };

  return { transport, requests, observations, unobserved };
}

test('observe_ack resolving { acknowledged: false } keeps subscription alive without errors', async () => {
  const mock = createMockTransport({
    onRequest: async (op) => {
      if (op === 'observe_ack') {
        return { acknowledged: false };
      }
      return {};
    },
  });
  const client = createDesktopClient(mock.transport);
  const globalErrors = [];
  client.subscribeErrors((message) => globalErrors.push(message));

  const identity = client.setIdentity({
    profileId: 'local-1',
    targetDeviceId: 'dev-1',
    kind: 'local',
  });
  assert.ok(identity);
  client.setTransportConnected(true);

  const events = [];
  const handle = client.observe(identity, { kind: 'bot', botId: 'bot-1' }, (ev) => {
    events.push(ev);
  });
  await handle.ready;

  assert.equal(mock.observations.size, 1);
  const [entry] = mock.observations.values();

  const snapshotEvent = {
    type: 'event',
    observationId: entry.observationId,
    deliveryId: 'd-1',
    frame: { type: 'snapshot', botId: 'bot-1', state: { busy: false } },
  };
  entry.onEvent(snapshotEvent);
  await flushAsync();

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], snapshotEvent);
  assert.deepEqual(mock.requests, [
    { op: 'observe_ack', params: { observationId: entry.observationId, deliveryId: 'd-1' } },
  ]);
  assert.deepEqual(mock.unobserved, []);
  assert.deepEqual(globalErrors, []);

  // Subscription must stay open for subsequent deliveries after { acknowledged: false }.
  const updateEvent = {
    type: 'event',
    observationId: entry.observationId,
    deliveryId: 'd-2',
    frame: { type: 'update', botId: 'bot-1', changes: { busy: true } },
  };
  entry.onEvent(updateEvent);
  await flushAsync();

  assert.equal(events.length, 2);
  assert.deepEqual(events[1], updateEvent);
  assert.deepEqual(mock.requests, [
    { op: 'observe_ack', params: { observationId: entry.observationId, deliveryId: 'd-1' } },
    { op: 'observe_ack', params: { observationId: entry.observationId, deliveryId: 'd-2' } },
  ]);
  assert.deepEqual(mock.unobserved, []);
  assert.deepEqual(globalErrors, []);

  await handle.close();
  assert.deepEqual(mock.unobserved, [entry.observationId]);
});

test('observe_ack reject notifies subscriber once with OBSERVE_ACK_FAILED, unobserves, avoids global banner, and ignores late events', async () => {
  const mock = createMockTransport({
    onRequest: async (op) => {
      if (op === 'observe_ack') {
        throw { code: 'BROKER_CLOSED', message: 'ipc pipe closed', outcome: 'unconfirmed' };
      }
      return {};
    },
  });
  const client = createDesktopClient(mock.transport);
  const globalErrors = [];
  client.subscribeErrors((message) => globalErrors.push(message));

  const identity = client.setIdentity({
    profileId: 'local-1',
    targetDeviceId: 'dev-1',
    kind: 'local',
  });
  assert.ok(identity);
  client.setTransportConnected(true);

  const events = [];
  const handle = client.observe(identity, { kind: 'bot', botId: 'bot-1' }, (ev) => {
    events.push(ev);
  });
  await handle.ready;

  assert.equal(mock.observations.size, 1);
  const [entry] = mock.observations.values();

  const firstEvent = {
    type: 'event',
    observationId: entry.observationId,
    deliveryId: 'd-1',
    frame: { type: 'snapshot', botId: 'bot-1', state: { busy: true } },
  };
  entry.onEvent(firstEvent);
  await flushAsync();

  assert.equal(events.length, 2);
  assert.deepEqual(events[0], firstEvent);
  assert.equal(events[1].type, 'event');
  assert.equal(events[1].observationId, entry.observationId);
  assert.equal('error' in events[1], true);
  assert.equal(events[1].error.code, 'OBSERVE_ACK_FAILED');
  assert.equal(events[1].error.outcome, 'unconfirmed');
  assert.equal(events[1].error.message, '观察确认失败，观察已关闭：BROKER_CLOSED: ipc pipe closed');
  assert.deepEqual(mock.unobserved, [entry.observationId]);
  assert.deepEqual(globalErrors, []);

  // Late wire events after closure must not re-invoke onEvent or emit duplicate errors/unobserve.
  entry.onEvent({
    type: 'event',
    observationId: entry.observationId,
    deliveryId: 'd-late',
    frame: { type: 'update', botId: 'bot-1', changes: { busy: false } },
  });
  await flushAsync();

  assert.equal(events.length, 2);
  assert.deepEqual(mock.unobserved, [entry.observationId]);
  assert.deepEqual(globalErrors, []);
  assert.deepEqual(mock.requests, [
    { op: 'observe_ack', params: { observationId: entry.observationId, deliveryId: 'd-1' } },
    { op: 'observe_ack', params: { observationId: entry.observationId, deliveryId: 'd-late' } },
  ]);
});

test('multiple concurrent observe_ack rejections emit OBSERVE_ACK_FAILED and unobserve only once', async () => {
  const ack1 = createDeferred();
  const ack2 = createDeferred();
  const mock = createMockTransport({
    onRequest: (op, params) => {
      if (op === 'observe_ack') {
        if (params.deliveryId === 'd-1') return ack1.promise;
        if (params.deliveryId === 'd-2') return ack2.promise;
      }
      return Promise.resolve({});
    },
  });
  const client = createDesktopClient(mock.transport);
  const globalErrors = [];
  client.subscribeErrors((message) => globalErrors.push(message));

  const identity = client.setIdentity({
    profileId: 'local-1',
    targetDeviceId: 'dev-1',
    kind: 'local',
  });
  assert.ok(identity);
  client.setTransportConnected(true);

  const events = [];
  const handle = client.observe(identity, { kind: 'bot', botId: 'bot-1' }, (ev) => {
    events.push(ev);
  });
  await handle.ready;

  const [entry] = mock.observations.values();
  entry.onEvent({
    type: 'event',
    observationId: entry.observationId,
    deliveryId: 'd-1',
    frame: { type: 'snapshot', botId: 'bot-1', state: { busy: true } },
  });
  entry.onEvent({
    type: 'event',
    observationId: entry.observationId,
    deliveryId: 'd-2',
    frame: { type: 'update', botId: 'bot-1', changes: { busy: false } },
  });

  ack1.reject(new Error('first failure'));
  ack2.reject(new Error('second failure'));
  await flushAsync();

  const errorEvents = events.filter((ev) => 'error' in ev);
  assert.equal(errorEvents.length, 1);
  assert.equal(errorEvents[0].error.code, 'OBSERVE_ACK_FAILED');
  assert.equal(errorEvents[0].error.outcome, 'unconfirmed');
  assert.match(errorEvents[0].error.message, /first failure/);
  assert.deepEqual(mock.unobserved, [entry.observationId]);
  assert.deepEqual(globalErrors, []);
});

test('callback error while handling OBSERVE_ACK_FAILED is reported without skipping unobserve', async () => {
  const mock = createMockTransport({
    onRequest: async (op) => {
      if (op === 'observe_ack') {
        throw new Error('ack transport broken');
      }
      return {};
    },
  });
  const client = createDesktopClient(mock.transport);
  const globalErrors = [];
  client.subscribeErrors((message) => globalErrors.push(message));

  const identity = client.setIdentity({
    profileId: 'local-1',
    targetDeviceId: 'dev-1',
    kind: 'local',
  });
  assert.ok(identity);
  client.setTransportConnected(true);

  const handle = client.observe(identity, { kind: 'bot', botId: 'bot-1' }, (ev) => {
    if ('error' in ev) {
      throw new Error('subscriber failed');
    }
  });
  await handle.ready;

  const [entry] = mock.observations.values();
  entry.onEvent({
    type: 'event',
    observationId: entry.observationId,
    deliveryId: 'd-1',
    frame: { type: 'snapshot', botId: 'bot-1', state: { busy: true } },
  });
  await flushAsync();

  assert.deepEqual(mock.unobserved, [entry.observationId]);
  assert.equal(globalErrors.length, 1);
  assert.match(globalErrors[0], /subscriber failed/);
  assert.doesNotMatch(globalErrors[0], /OBSERVE_ACK_FAILED/);
});

test('relay connectionWatch still disconnects transport when observe_ack rejects', async () => {
  const mock = createMockTransport({
    onRequest: async (op) => {
      if (op === 'observe_ack') {
        throw new Error('connection ack failed');
      }
      return {};
    },
  });
  const client = createDesktopClient(mock.transport);
  const globalErrors = [];
  client.subscribeErrors((message) => globalErrors.push(message));

  client.setIdentity({
    profileId: 'relay-1',
    targetDeviceId: 'dev-1',
    kind: 'relay',
  });
  client.setTransportConnected(true);
  await flushAsync();

  assert.equal(client.transportConnected, true);
  assert.equal(mock.observations.size, 1);
  const [watchEntry] = mock.observations.values();
  assert.deepEqual(watchEntry.target, { kind: 'connection' });

  watchEntry.onEvent({
    type: 'event',
    observationId: watchEntry.observationId,
    deliveryId: 'conn-1',
    frame: { type: 'snapshot', botId: 'bot-1', state: { busy: false } },
  });
  await flushAsync();

  assert.equal(client.transportConnected, false);
  assert.deepEqual(mock.unobserved, [watchEntry.observationId]);
  assert.deepEqual(globalErrors, []);
});
