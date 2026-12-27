import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createControlClient } from '../../host-core/control-client.js';
import { openControlServer } from '../../host-core/control-server.js';
import { openDeviceLink } from '../../host-core/device-link.js';
import { openRelayRegistry } from '../../host-core/relay-registry.js';
import { openRelayServer } from '../../host-core/relay-server.js';
import { openRemoteControl } from '../../host-core/remote-control-client.js';
import { readClientFrame, readServerFrame } from '../../host-core/relay-protocol.js';
import { isShowerFeedback, routeShowerPacket } from '../../host-core/shower-stream-packet.js';
import { decodeMessage, encodeMessage, inputErrorMessage, inputMessage, videoEvent, videoMessage } from '../../host-core/shower-rustdesk.js';

const encoded = Buffer.from([0, 0, 0, 1, 0x65, 1]).toString('base64');

test('binary Shower packets require negotiation and valid geometry', () => {
  const options = { liveExtensions: { showerVideo: true } };
  const id = randomUUID();
  const frame = {
    seq: 1, key: true, width: 800, height: 600, imageWidth: 400, imageHeight: 300, codec: 'h264', data: encoded,
  };
  const packet = routeShowerPacket(id, videoMessage(frame));
  assert.throws(() => readClientFrame(packet, true, { liveExtensions: { browserScreencast: true } }));
  assert.equal(readServerFrame(packet, true, options).streamId, id);
  const { payload } = readClientFrame(packet, true, options);
  assert.deepEqual(decodeMessage(payload).videoFrame.h264s.frames[0].data, Buffer.from(encoded, 'base64'));
  assert.equal(isShowerFeedback(payload), false);
  assert.equal(isShowerFeedback(videoMessage({ ...frame, codec: 'jpeg' })), false);
  assert.equal(isShowerFeedback(encodeMessage({ testDelay: { lastDelay: 10 } })), true);
  assert.equal(isShowerFeedback(inputErrorMessage({ code: 'SHOWER_INPUT_FAILED' })), true);
  assert.throws(() => decodeMessage(payload.subarray(0, 5)));
  assert.throws(() => videoEvent(decodeMessage(videoMessage({ ...frame, width: 0 })), 'test'));
  const click = inputMessage({ type: 'pointer', phase: 'down', button: 'left', x: 7, y: 9 });
  assert.equal(decodeMessage(click).mouseEvent.mask, 9);
});

test('Center routes video and control to the same authorized Shower viewer', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pibot-shower-'));
  const dataRoot = join(root, 'host');
  const relayRoot = join(root, 'relay');
  const controlToken = randomBytes(24).toString('base64url');
  const actions = [];
  let started = 0;
  let refreshing = false;
  let pending = false;
  let control, relay, link, viewerA, viewerB;
  t.after(async () => {
    viewerA?.close();
    viewerB?.close();
    await link?.close();
    await relay?.close();
    await control?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  control = await openControlServer({
    dataRoot, token: controlToken, port: 0, deferResume: true,
    nativeBridge: async ({ tool, arguments: args }, { signal } = {}) => {
      assert.equal(tool, 'shower_surface');
      const response = { sessionId: args.sessionId, width: 800, height: 600, phase: 'ready' };
      if (args.action === 'nextVideo') {
        if (args.options.after === 0) started++;
        if (args.options.refresh) refreshing = true;
        await delay(15, undefined, { signal });
        if (pending && !args.options.refresh) return { ...response, pending: true };
        return { ...response, key: !args.options.after || args.options.refresh,
          seq: args.options.after + 1, data: encoded };
      }
      if (args.action === 'frame') {
        return { ...response, data: '/9j/2Q==', mimeType: 'image/jpeg', imageWidth: 400, imageHeight: 300 };
      }
      if (args.action === 'input') {
        actions.push(args.input.phase ?? args.input.key ?? args.input.text ?? args.input.type);
        if (args.input.phase === 'down') await delay(25);
      }
      return response;
    },
    centerRuntime: {
      snapshot: { protocol: 1 },
      centerUrl: 'https://center.example.test',
      installer: {},
      getClient: () => ({ providerAuth: async () => ({ auth: { apiKey: 'fixture' }, source: 'center' }) }),
    },
  });
  await control.applyCenterSnapshot({
    protocol: 1, deviceId: control.deviceId, revision: 1, providers: [], models: {}, bots: [],
  });
  await control.setCenterOnline(true);
  await control.restoreTurns();
  control.resume();
  const local = createControlClient({ url: control.url, token: controlToken });
  const { botId } = await local.createBot({ requestId: 'create-fixture', role: 'Shower fixture', cwd: root });
  const registry = openRelayRegistry({ dataRoot: relayRoot });
  const hostToken = randomBytes(24).toString('base64url');
  const devices = ['desktop-viewer', 'android-viewer'].map(deviceId => ({
    deviceId, token: randomBytes(24).toString('base64url'),
  }));
  try {
    registry.register({ deviceId: control.deviceId, token: hostToken });
    for (const device of devices) registry.register(device);
  } finally {
    registry.close();
  }
  relay = await openRelayServer({ dataRoot: relayRoot, port: 0 });
  link = await openDeviceLink({ dataRoot, url: relay.url, token: hostToken, control: { url: control.url, token: controlToken } });
  const until = AbortSignal.timeout(5000);
  while (link.getStatus().phase !== 'online') await delay(20, undefined, { signal: until });
  viewerA = await openRemoteControl({ url: relay.url, ...devices[0] });
  viewerB = await openRemoteControl({ url: relay.url, ...devices[1] });

  const call = (viewer, method, params) => viewer.call(control.deviceId, method, { botId, ...params });
  const { sessionId } = await call(viewerA, 'createShowerSession', {});
  const viewId = randomUUID();
  const target = { kind: 'shower', botId, sessionId, viewId, codec: 'h264', fps: 30 };
  const watch = viewerA.live(control.deviceId, target);
  const { value } = await watch.next();
  assert.equal(value.type, 'shower-frame');
  assert.equal(value.frame.sessionId, sessionId);
  assert.equal(value.frame.data, encoded);
  // A static screen has no delta to prompt a refresh when another viewer joins.
  pending = true;
  // All nine viewers read the same native encoder without taking chat slots.
  const others = Array.from({ length: 8 }, () => viewerA.live(control.deviceId, { ...target, viewId: randomUUID() }));
  const joined = await Promise.all(others.map(other => other.next()));
  assert.ok(joined.every(({ value }) => value.frame.key && value.frame.codec === 'h264'));
  assert.equal(started, 1);
  assert.equal(refreshing, true);
  pending = false;
  await Promise.all(others.map(other => other.return()));
  const jpeg = viewerB.live(control.deviceId, { ...target, viewId: randomUUID(), codec: 'jpeg' });
  assert.equal((await jpeg.next()).value.frame.codec, 'jpeg');
  await jpeg.return();
  const input = {
    type: 'pointer', x: 2, y: 1, width: 800, height: 600, phase: 'down',
    button: 'left', viewId, gestureId: randomUUID(),
  };
  const denied = { code: 'SHOWER_SESSION_MISMATCH' };
  await assert.rejects(call(viewerA, 'sendShowerInput', { sessionId, input }), denied);
  await assert.rejects(call(viewerB, 'takeoverShower', { sessionId, viewId }), denied);
  await call(viewerA, 'takeoverShower', { sessionId, viewId });
  await assert.rejects(call(viewerB, 'sendShowerInput', { sessionId, input }), denied);
  const key = { sessionId, viewId, input: { type: 'key', key: 'ENTER' } };
  await assert.rejects(call(viewerB, 'sendShowerInput', key), denied);
  await assert.rejects(call(viewerA, 'sendShowerInput', {
    sessionId, input: { ...input, phase: 'hover' },
  }), { code: 'SHOWER_UNSUPPORTED' });
  await assert.rejects(call(viewerB, 'sendShowerInput', { sessionId, input: key.input }), denied);
  const untilInput = AbortSignal.timeout(3000);
  // No RPC receipts between events; the Host observes the same order even if
  // dispatching the first down is slower than the rest of the gesture.
  for (let n = 0; n < 6; n++) {
    const gestureId = randomUUID();
    watch.send({ ...input, gestureId });
    watch.send({ ...input, gestureId, phase: 'up' });
  }
  watch.send(key.input);
  watch.send({ type: 'text', text: 'PiBot' });
  watch.send(input);
  while (actions.length < 15) await delay(10, undefined, { signal: untilInput });
  assert.ok((await watch.next()).value.frame.seq > value.frame.seq);
  pending = true;
  watch.send({ type: 'video', jpeg: true });
  let event;
  do {
    event = (await watch.next()).value;
    assert.equal(event.type, 'shower-frame');
  } while (event.frame.codec !== 'jpeg');
  watch.send({ ...input, phase: 'move', x: 12 });
  while (actions.length < 16) await delay(10, undefined, { signal: untilInput });
  await watch.return();
  const deadline = AbortSignal.timeout(2000);
  while (actions.length < 17) await delay(10, undefined, { signal: deadline });
  assert.deepEqual(actions, [...Array(6).fill(['down', 'up']).flat(), 'ENTER', 'PiBot', 'down', 'move', 'cancel']);
  assert.throws(() => watch.send(input), { code: 'DISCONNECTED' });
  await assert.rejects(call(viewerA, 'sendShowerInput', key), denied);
  await assert.rejects(call(viewerA, 'sendShowerInput', { sessionId, input }), denied);
});
