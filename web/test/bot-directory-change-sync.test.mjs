import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

import {
  CENTER_BOT_DIRECTORY_CHANGED_EVENT,
  CENTER_HOST_ADVERTISED_EVENTS,
  CENTER_HOST_CAPABILITIES_EVENT,
  CENTER_TASKS_CHANGED_EVENT,
  isKnownCenterChangeEvent,
} from '../../center-contract/host-events.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerAuth } from '../../center-server/auth.js';
import { registerRoutes } from '../../center-server/routes.js';
import { PAIRING_CODE_PREFIX } from '../../center-server/pairing.js';
import { errorStatus } from '../../center-server/server.js';
import { createBotSyncState } from '../../host-core/bot-directory-sync.js';
import { connectCenter } from '../../host-core/center-client.js';
import { createControlClient } from '../../host-core/control-client.js';
import { openControlServer } from '../../host-core/control-server.js';
import { hostDevicePlatform } from '../../host-core/device-metadata.js';
import { openDeviceLink } from '../../host-core/device-link.js';
import { openDesktopClient } from '../../host-core/desktop-client.js';
import { createTaskDispatchConsumer } from '../../host-core/host-tasks.js';
import { openRelayRegistry } from '../../host-core/relay-registry.js';
import { openRelayServer } from '../../host-core/relay-server.js';
import {
  createBotDirectorySyncScheduler,
  DIRECTORY_POLL_INTERVAL_MS,
  DIRECTORY_PUSH_SAFETY_INTERVAL_MS,
  mergeBotDirectoryEntries,
} from '../../desktop/web/src/botDirectorySync.ts';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const wsModule = createRequire(new URL('../../host-core/package.json', import.meta.url))('ws');
const WebSocket = wsModule.default ?? wsModule;

const PASSWORD = 'owner-password-for-bot-directory-change-sync-tests';
const PUBLIC_URL = 'https://center.example.test';

function ownerPasswordHash(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
}

function removeDirSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function cookieOf(res, previous = '') {
  const raw = res.headers['set-cookie'];
  const cookies = (Array.isArray(raw) ? raw : [raw]).filter(Boolean).map((value) => value.split(';')[0]);
  return cookies.length ? cookies.join('; ') : previous;
}

function decodePairingSecret(code) {
  assert.ok(code.startsWith(PAIRING_CODE_PREFIX));
  const payload = JSON.parse(Buffer.from(code.slice(PAIRING_CODE_PREFIX.length), 'base64url').toString('utf8'));
  return payload.c;
}

function openRawSseStream(baseUrl, device) {
  const frames = [];
  let buffer = '';
  let req;
  let resRef = null;
  let connectedResolve;
  const connected = new Promise((resolve) => {
    connectedResolve = resolve;
  });
  const url = new URL('/api/host/events', baseUrl);
  req = http.request(url, {
    method: 'GET',
    agent: false,
    headers: {
      accept: 'text/event-stream',
      authorization: `Bearer ${device.deviceToken}`,
      'x-device-id': device.deviceId,
    },
  }, (res) => {
    resRef = res;
    res.setEncoding('utf8');
    res.on('error', () => {});
    connectedResolve({ statusCode: res.statusCode });
    res.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const sep = buffer.slice(idx).startsWith('\r\n\r\n') ? 4 : 2;
        frames.push(buffer.slice(0, idx));
        buffer = buffer.slice(idx + sep);
      }
    });
  });
  req.on('error', () => {});
  req.end();
  return {
    connected,
    frames,
    close() {
      try { req.destroy(); } catch { /* ignore */ }
      try { resRef?.destroy(); } catch { /* ignore */ }
    },
  };
}

async function openRawRelayPeer(relayUrl, hello) {
  const ws = new WebSocket(relayUrl);
  const ready = await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    const onClose = (code) => reject(new Error(`relay closed early: ${code}`));
    ws.once('error', onError);
    ws.once('close', onClose);
    ws.once('open', () => {
      ws.send(JSON.stringify({ type: 'hello', protocolVersion: 1, ...hello }));
    });
    ws.once('message', (data) => {
      ws.off('error', onError);
      ws.off('close', onClose);
      resolve(JSON.parse(data.toString('utf8')));
    });
  });
  assert.equal(ready.type, 'ready');
  ws.on('error', () => {});
  return {
    ws,
    ready,
    send(frame) {
      ws.send(JSON.stringify(frame));
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise((resolve) => {
        ws.once('close', resolve);
        try { ws.close(); } catch { resolve(); }
      });
    },
  };
}

// Network-layer probe on outbound WebSocket client frames: records ONLY
// `{ method, target }` for `control-call` frames and counts `devices-list`
// frames, never logging frame params/body or credentials.
function startRelayWireTrace() {
  const origSend = WebSocket.prototype.send;
  const controlCalls = [];
  let devicesListCalls = 0;
  WebSocket.prototype.send = function tracedSend(data, ...rest) {
    if (!this._isServer && typeof data === 'string') {
      try {
        const frame = JSON.parse(data);
        if (frame && frame.type === 'control-call') {
          controlCalls.push({ method: frame.method, target: frame.targetDeviceId });
        } else if (frame && frame.type === 'devices-list') {
          devicesListCalls += 1;
        }
      } catch {
        /* ignore non-JSON frames */
      }
    }
    return origSend.call(this, data, ...rest);
  };
  return {
    takeControlCalls() {
      return controlCalls.splice(0, controlCalls.length);
    },
    takeDevicesListCalls() {
      const count = devicesListCalls;
      devicesListCalls = 0;
      return count;
    },
    stop() {
      WebSocket.prototype.send = origSend;
    },
  };
}

async function createCenterFixture(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pibot-${prefix}-`));
  const store = openCenterStore({ dataRoot: root, encryptionKey: randomBytes(32) });
  const relay = await openRelayServer({ dataRoot: root, port: 0 });
  const bridge = openHostBridge({ dataRoot: root, store, relay });
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    let code = error.code;
    if (code === 'FST_CSRF_INVALID_TOKEN' || code === 'FST_CSRF_MISSING_SECRET') code = 'CSRF_INVALID';
    else if (error.statusCode === 429) code = 'RATE_LIMITED';
    else if (error.statusCode === 400 && !errorStatus[code]) code = 'INVALID_ARGUMENT';
    if (!errorStatus[code]) code = 'INTERNAL_ERROR';
    reply.code(errorStatus[code] || 500).send({ error: { code } });
  });
  await registerAuth(app, { sessionKey: randomBytes(32), ownerPasswordHash: ownerPasswordHash(PASSWORD) });
  const routes = registerRoutes(app, {
    store,
    packages: { reconcileDevice: async () => {} },
    bridge,
    execution: {},
    oauth: {},
    linkUrl: relay.url,
    turns: {},
    catalog: { status: () => ({ source: 'test' }), apply: async () => {} },
    publicUrl: PUBLIC_URL,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  async function loginOwner() {
    let res = await app.inject({ method: 'GET', url: '/api/session' });
    let cookie = cookieOf(res);
    res = await app.inject({
      method: 'POST',
      url: '/api/session',
      headers: { cookie, 'x-csrf-token': res.json().csrfToken },
      payload: { password: PASSWORD },
    });
    assert.equal(res.statusCode, 200);
    cookie = cookieOf(res, cookie);
    res = await app.inject({ method: 'GET', url: '/api/session', headers: { cookie } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().authenticated, true);
    return { cookie: cookieOf(res, cookie), csrf: res.json().csrfToken };
  }

  function registerDevice(deviceId, displayName, platform = 'linux') {
    const deviceToken = randomBytes(32).toString('base64url');
    bridge.registry.register({ deviceId, token: deviceToken, displayName });
    bridge.registry.updateMetadata(deviceId, { platform });
    store.ensureDeviceOAuthGrant(deviceId);
    return { deviceId, deviceToken, displayName, platform };
  }

  return {
    root,
    store,
    relay,
    bridge,
    app,
    routes,
    baseUrl,
    loginOwner,
    registerDevice,
    async close() {
      routes.close?.();
      app.server.closeAllConnections?.();
      await app.close().catch(() => {});
      await relay.close().catch(() => {});
      bridge.close?.();
      store.close?.();
      removeDirSafe(root);
    },
  };
}

async function createHostControl(hostDataRoot, centerUrl) {
  const controlToken = randomBytes(32).toString('base64url');
  let statusCenterUrl = centerUrl;
  const control = await openControlServer({
    dataRoot: hostDataRoot,
    token: controlToken,
    port: 0,
    deferResume: true,
    nativeBridge: async () => ({}),
    getServiceStatus: () => ({ center: { state: 'ready', centerUrl: statusCenterUrl } }),
    centerRuntime: {
      snapshot: { protocol: 1 },
      centerUrl,
      installer: {},
      getClient: () => ({ providerAuth: async () => ({ auth: { apiKey: 'fixture' }, source: 'center' }) }),
    },
  });
  await control.applyCenterSnapshot({
    protocol: 1,
    deviceId: control.deviceId,
    revision: 1,
    providers: [],
    models: {},
    bots: [],
  });
  await control.setCenterOnline(true);
  await control.restoreTurns();
  control.resume();
  const localControl = createControlClient({ url: control.url, token: controlToken });
  return {
    control,
    controlToken,
    localControl,
    setStatusCenterUrl: (url) => { statusCenterUrl = url; },
  };
}

test('center-contract/host-events and host-core/bot-directory-sync handle snapshot, diff add/delete, online-only updates, rename, revocation, and reject unanchored/malformed diffs', () => {
  assert.equal(CENTER_BOT_DIRECTORY_CHANGED_EVENT, 'bot-directory-changed');
  assert.equal(CENTER_HOST_ADVERTISED_EVENTS.includes('bot-directory-changed'), true);
  assert.equal(isKnownCenterChangeEvent('bot-directory-changed'), true);

  const state = createBotSyncState();
  assert.deepEqual(state.getCursor(), {});

  // 1. NEVER accept an unanchored diff as a full directory replacement.
  const unanchored = state.apply({
    epoch: 'ep-1',
    seq: 2,
    mode: 'diff',
    devices: [{ deviceId: 'dev-a', name: 'Host A', online: true }],
    events: [{ seq: 2, deviceId: 'dev-a', botId: 'b1', op: 'upsert', bot: { deviceId: 'dev-a', botId: 'b1', name: 'Bot 1' } }],
  });
  assert.deepEqual(unanchored, { ok: false, needsSnapshot: true });
  assert.equal(state.hasSnapshot, false);
  assert.deepEqual(state.getBots(), []);

  // 2. Initial snapshot anchors epoch/seq and filters bots to authoritative devices.
  const snap = state.apply({
    epoch: 'ep-1',
    seq: 2,
    mode: 'snapshot',
    devices: [
      { deviceId: 'dev-a', name: 'Host A', platform: 'linux', online: true, controlProtocol: 2, scopeProtocol: 1, hostSessionSeq: 1 },
      { deviceId: 'dev-b', name: 'Host B', platform: 'macos', online: false, controlProtocol: 0, scopeProtocol: 0, hostSessionSeq: 0 },
    ],
    bots: [
      { deviceId: 'dev-a', botId: 'b1', name: 'Alpha', primaryConversationId: 'c1', cwd: '/work/a', cwdRevision: 2, avatar: { version: 1, style: 'svg' }, avatarRevision: 1, resolvedModel: { effectiveModelRef: 'openai/gpt-5', effectiveModelName: 'GPT-5', source: 'bot', available: true }, online: true },
      { deviceId: 'dev-b', botId: 'b2', name: 'Beta', primaryConversationId: 'c2', online: false },
      { deviceId: 'dev-stale', botId: 'b-orphan', name: 'Orphan', online: true },
    ],
  });
  assert.equal(snap.ok, true);
  assert.equal(snap.mode, 'snapshot');
  assert.deepEqual(state.getCursor(), { epoch: 'ep-1', sinceSeq: 2 });
  assert.deepEqual(state.getBots().map((b) => `${b.deviceId}:${b.botId}:${b.online}`).sort(), [
    'dev-a:b1:true',
    'dev-b:b2:false',
  ]);

  // 3. Diff upsert adds new bot and preserves existing bots (never replaces full directory).
  const addDiff = state.apply({
    epoch: 'ep-1',
    seq: 3,
    mode: 'diff',
    devices: [
      { deviceId: 'dev-a', name: 'Host A', platform: 'linux', online: true, controlProtocol: 2, scopeProtocol: 1, hostSessionSeq: 1 },
      { deviceId: 'dev-b', name: 'Host B', platform: 'macos', online: false, controlProtocol: 0, scopeProtocol: 0, hostSessionSeq: 0 },
    ],
    events: [
      { seq: 3, deviceId: 'dev-a', botId: 'b3', op: 'upsert', bot: { deviceId: 'dev-a', botId: 'b3', name: 'Gamma', primaryConversationId: 'c3', cwd: '/work/g', cwdRevision: 1 } },
    ],
  });
  assert.equal(addDiff.ok, true);
  assert.equal(addDiff.mode, 'diff');
  assert.deepEqual(state.getCursor(), { epoch: 'ep-1', sinceSeq: 3 });
  assert.equal(state.getBots().length, 3);

  // 4. Online-only diff: bot seq is UNCHANGED and events is [], yet devices.online flips!
  const offlineDiff = state.apply({
    epoch: 'ep-1',
    seq: 3,
    mode: 'diff',
    devices: [
      { deviceId: 'dev-a', name: 'Host A Renamed', platform: 'linux', online: false, controlProtocol: 0, scopeProtocol: 0, hostSessionSeq: 0 },
      { deviceId: 'dev-b', name: 'Host B', platform: 'macos', online: true, controlProtocol: 2, scopeProtocol: 1, hostSessionSeq: 4 },
    ],
    events: [],
  });
  assert.equal(offlineDiff.ok, true);
  assert.deepEqual(state.getCursor(), { epoch: 'ep-1', sinceSeq: 3 });
  assert.equal(offlineDiff.changedDeviceIds.has('dev-a'), true);
  assert.equal(offlineDiff.changedDeviceIds.has('dev-b'), true);
  const afterFlip = new Map(state.getBots().map((b) => [`${b.deviceId}:${b.botId}`, b]));
  assert.equal(afterFlip.get('dev-a:b1').online, false);
  assert.equal(afterFlip.get('dev-a:b1').deviceName, 'Host A Renamed');
  assert.equal(afterFlip.get('dev-a:b1').cwd, '/work/a');
  assert.equal(afterFlip.get('dev-a:b1').avatarRevision, 1);
  assert.equal(afterFlip.get('dev-a:b1').resolvedModel.effectiveModelRef, 'openai/gpt-5');
  assert.equal(afterFlip.get('dev-a:b3').online, false);
  assert.equal(afterFlip.get('dev-b:b2').online, true);

  // 5. Diff delete removes a bot; device removal prunes all bots of revoked device.
  const delAndRevoke = state.apply({
    epoch: 'ep-1',
    seq: 4,
    mode: 'diff',
    devices: [
      { deviceId: 'dev-a', name: 'Host A Renamed', platform: 'linux', online: false, controlProtocol: 0, scopeProtocol: 0, hostSessionSeq: 0 },
    ],
    events: [
      { seq: 4, deviceId: 'dev-a', botId: 'b3', op: 'delete', bot: null },
    ],
  });
  assert.equal(delAndRevoke.ok, true);
  assert.equal(delAndRevoke.removedDeviceIds.has('dev-b'), true);
  assert.deepEqual(state.getBots().map((b) => `${b.deviceId}:${b.botId}`), ['dev-a:b1']);

  // 6. Epoch mismatch, regressed seq, sequence gaps, out-of-order/duplicate/missing ev.seq,
  //    rawSeq/events length mismatch, malformed events, and upsert bot identity mismatch
  //    all return needsSnapshot without mutating prior cursor, devices, or bots.
  const devicesBeforeReject = state.getDevices();
  const botsBeforeReject = state.getBots();
  const rejectedDiffs = [
    // Epoch mismatch
    { epoch: 'ep-2', seq: 1, mode: 'diff', devices: [], events: [] },
    // Regressed seq
    { epoch: 'ep-1', seq: 2, mode: 'diff', devices: [], events: [] },
    // Advanced rawSeq with empty events (missed events / missed delete)
    { epoch: 'ep-1', seq: 5, mode: 'diff', devices: [], events: [] },
    // Unchanged rawSeq with non-empty events
    { epoch: 'ep-1', seq: 4, mode: 'diff', devices: [], events: [{ seq: 4, deviceId: 'dev-a', botId: 'b1', op: 'delete', bot: null }] },
    // Sequence gap (missed delete at seq 5)
    {
      epoch: 'ep-1',
      seq: 6,
      mode: 'diff',
      devices: [],
      events: [{ seq: 6, deviceId: 'dev-a', botId: 'b4', op: 'upsert', bot: { deviceId: 'dev-a', botId: 'b4', name: 'Skip' } }],
    },
    // Gap with matching count (seq 5 then seq 7 when rawSeq=6)
    {
      epoch: 'ep-1',
      seq: 6,
      mode: 'diff',
      devices: [],
      events: [
        { seq: 5, deviceId: 'dev-a', botId: 'b1', op: 'delete', bot: null },
        { seq: 7, deviceId: 'dev-a', botId: 'b4', op: 'upsert', bot: { deviceId: 'dev-a', botId: 'b4', name: 'Jump' } },
      ],
    },
    // Out-of-order events (seq 6 before seq 5)
    {
      epoch: 'ep-1',
      seq: 6,
      mode: 'diff',
      devices: [],
      events: [
        { seq: 6, deviceId: 'dev-a', botId: 'b4', op: 'upsert', bot: { deviceId: 'dev-a', botId: 'b4', name: 'OOB' } },
        { seq: 5, deviceId: 'dev-a', botId: 'b1', op: 'delete', bot: null },
      ],
    },
    // Duplicate event seq (5, 5)
    {
      epoch: 'ep-1',
      seq: 6,
      mode: 'diff',
      devices: [],
      events: [
        { seq: 5, deviceId: 'dev-a', botId: 'b1', op: 'delete', bot: null },
        { seq: 5, deviceId: 'dev-a', botId: 'b4', op: 'upsert', bot: { deviceId: 'dev-a', botId: 'b4', name: 'Dup' } },
      ],
    },
    // Missing ev.seq
    {
      epoch: 'ep-1',
      seq: 5,
      mode: 'diff',
      devices: [],
      events: [{ deviceId: 'dev-a', botId: 'b1', op: 'delete', bot: null }],
    },
    // Malformed upsert payload
    {
      epoch: 'ep-1',
      seq: 6,
      mode: 'diff',
      devices: [],
      events: [
        { seq: 5, deviceId: 'dev-a', botId: 'b1', op: 'delete', bot: null },
        { seq: 6, deviceId: 'dev-a', botId: 'bad', op: 'upsert', bot: null },
      ],
    },
    // Upsert bot.deviceId !== ev.deviceId
    {
      epoch: 'ep-1',
      seq: 5,
      mode: 'diff',
      devices: [],
      events: [{ seq: 5, deviceId: 'dev-a', botId: 'b1', op: 'upsert', bot: { deviceId: 'dev-other', botId: 'b1', name: 'Wrong Dev' } }],
    },
    // Upsert bot.botId !== ev.botId
    {
      epoch: 'ep-1',
      seq: 5,
      mode: 'diff',
      devices: [],
      events: [{ seq: 5, deviceId: 'dev-a', botId: 'b1', op: 'upsert', bot: { deviceId: 'dev-a', botId: 'b-other', name: 'Wrong Bot' } }],
    },
  ];
  for (const badDiff of rejectedDiffs) {
    assert.deepEqual(state.apply(badDiff), { ok: false, needsSnapshot: true });
  }
  // Prior cursor, devices, and bots remain completely intact after rejected diffs.
  assert.deepEqual(state.getCursor(), { epoch: 'ep-1', sinceSeq: 4 });
  assert.deepEqual(state.getDevices(), devicesBeforeReject);
  assert.deepEqual(state.getBots(), botsBeforeReject);

  // 7. Empty diff at unchanged seq=4 still validly updates device online status.
  const emptyOnlineDiff = state.apply({
    epoch: 'ep-1',
    seq: 4,
    mode: 'diff',
    devices: [
      { deviceId: 'dev-a', name: 'Host A Renamed', platform: 'linux', online: true, controlProtocol: 2, scopeProtocol: 1, hostSessionSeq: 9 },
    ],
    events: [],
  });
  assert.equal(emptyOnlineDiff.ok, true);
  assert.deepEqual(state.getCursor(), { epoch: 'ep-1', sinceSeq: 4 });
  assert.equal(state.getBots()[0].online, true);
});

test('Center bot-directory-changed covers store commit/rollback, registration, pairing, rename, revocation, bot CRUD, Host online/offline/replacement/protocol changes, bot-seq-unchanged offline diff, window expiry, and full-table bots-sync', { timeout: 20_000 }, async () => {
  const center = await createCenterFixture('bot-dir-center');
  let viewerClient;
  let unwiredClient;
  let rawStream;
  let revokedStream;
  let hostPeer1;
  let hostPeer2;
  let clientOnlyPeer;

  try {
    const { cookie, csrf } = await center.loginOwner();
    const viewer = center.registerDevice('dev-viewer', 'Viewer', 'windows');
    const hostDev = center.registerDevice('dev-host-1', 'Workstation One', 'linux');
    const zeroBotDev = center.registerDevice('dev-zero-bot', 'Zero Bot Phone', 'android');
    const revokedDev = center.registerDevice('dev-revoked', 'Revoked Device', 'linux');
    // Prototype-key device IDs stay strictly offline when not connected to Relay.
    const protoCtorDev = center.registerDevice('constructor', 'Offline Ctor Device', 'linux');
    const protoToStringDev = center.registerDevice('toString', 'Offline ToString Device', 'macos');

    // Verify store commit vs rollback & silent no-op replaceDeviceBots.
    const storeEvents = [];
    const stopStoreSub = center.store.onBotDirectoryChanged((ev) => storeEvents.push(ev));
    assert.throws(() => {
      center.store.putBotCwd(hostDev.deviceId, 'missing-bot', 99, '/tmp/should-rollback');
    });
    assert.equal(storeEvents.length, 0, 'failed/rolled-back write must not emit bot-directory-changed');
    center.store.replaceDeviceBots(hostDev.deviceId, [
      { deviceId: hostDev.deviceId, botId: 'bot-a', name: 'Bot A', primaryConversationId: 'conv-a', isPrimary: true },
    ]);
    assert.equal(storeEvents.length, 1);
    center.store.replaceDeviceBots(hostDev.deviceId, [
      { deviceId: hostDev.deviceId, botId: 'bot-a', name: 'Bot A', primaryConversationId: 'conv-a', isPrimary: true },
    ]);
    assert.equal(storeEvents.length, 1, 'identical replaceDeviceBots must not emit spurious change');
    stopStoreSub();

    let dirChangedCount = 0;
    let configChangedCount = 0;
    let capabilitiesReceived = null;

    viewerClient = await connectCenter({
      centerUrl: center.baseUrl,
      deviceId: viewer.deviceId,
      deviceToken: viewer.deviceToken,
      onChange: () => { configChangedCount += 1; },
      onBotDirectoryChanged: () => { dirChangedCount += 1; },
      onCapabilities: (caps) => { capabilitiesReceived = caps; },
    });
    unwiredClient = await connectCenter({
      centerUrl: center.baseUrl,
      deviceId: zeroBotDev.deviceId,
      deviceToken: zeroBotDev.deviceToken,
    });
    rawStream = openRawSseStream(center.baseUrl, viewer);
    revokedStream = openRawSseStream(center.baseUrl, revokedDev);
    await rawStream.connected;
    await revokedStream.connected;

    await waitFor(() => viewerClient.supportsEvent(CENTER_BOT_DIRECTORY_CHANGED_EVENT), {
      label: 'viewerClient bot-directory-changed capabilities handshake',
    });
    assert.deepEqual(capabilitiesReceived, {
      protocol: 1,
      events: ['tasks-changed', 'bot-directory-changed'],
    });
    assert.equal(unwiredClient.supportsEvent(CENTER_BOT_DIRECTORY_CHANGED_EVENT), false);

    // Unauthenticated & revoked devices rejected on /api/host/bot-directory.
    assert.equal(
      (await center.app.inject({ method: 'GET', url: '/api/host/bot-directory' })).statusCode,
      401,
    );

    // 1. Read-only queries & client-only Relay connection must stay silent.
    const countBeforeSilent = dirChangedCount;
    assert.equal((await center.app.inject({ method: 'GET', url: '/api/devices', headers: { cookie } })).statusCode, 200);
    assert.equal((await center.app.inject({ method: 'GET', url: '/api/bot-sync', headers: { cookie } })).statusCode, 200);
    await viewerClient.getBotSync({});
    clientOnlyPeer = await openRawRelayPeer(center.relay.url, {
      deviceId: viewer.deviceId,
      token: viewer.deviceToken,
      role: 'client',
      controlProtocol: 2,
    });
    await clientOnlyPeer.close();
    clientOnlyPeer = null;
    // Sentinel config-changed confirms prior frames flushed cleanly.
    center.routes.notifyAll();
    await waitFor(() => configChangedCount >= 1, { label: 'sentinel config-changed after read-only/client ops' });
    assert.equal(dirChangedCount, countBeforeSilent, 'read-only routes and client-role relay sessions must not fire bot-directory-changed');

    // GET /api/devices preserves its exact public shape (no controlProtocol/scopeProtocol/hostSessionSeq).
    const publicDevices = (await center.app.inject({ method: 'GET', url: '/api/devices', headers: { cookie } })).json();
    const publicHost = publicDevices.find((d) => d.deviceId === hostDev.deviceId);
    assert.deepEqual(Object.keys(publicHost).sort(), ['deviceId', 'name', 'oauthAdminEnabled', 'online', 'platform']);

    // 2. Legacy full-table POST /api/host/bots-sync replaces the device's full bot list.
    const beforeSync = dirChangedCount;
    const syncRes1 = await center.app.inject({
      method: 'POST',
      url: '/api/host/bots-sync',
      headers: { authorization: `Bearer ${hostDev.deviceToken}`, 'x-device-id': hostDev.deviceId },
      payload: {
        deviceId: hostDev.deviceId,
        bots: [
          { deviceId: hostDev.deviceId, botId: 'bot-a', name: 'Bot A', primaryConversationId: 'conv-a', isPrimary: true },
          { deviceId: hostDev.deviceId, botId: 'bot-b', name: 'Bot B', primaryConversationId: 'conv-b' },
        ],
      },
    });
    assert.equal(syncRes1.statusCode, 200);
    await waitFor(() => dirChangedCount > beforeSync, { label: 'bots-sync add emits bot-directory-changed' });
    await waitFor(
      () => rawStream.frames.some((f) => f.includes('event: bot-directory-changed')),
      { label: 'rawStream receives bot-directory-changed frame' },
    );
    // Payload-free SSE frame check (no bot metadata/secrets in event frame).
    const dirFrames = rawStream.frames.filter((f) => f.includes('event: bot-directory-changed'));
    assert.equal(dirFrames[dirFrames.length - 1], 'event: bot-directory-changed\ndata: {}');

    // Second bots-sync with only [bot-a] deletes bot-b (full-table replacement preserved).
    const beforeDelete = dirChangedCount;
    const syncRes2 = await center.app.inject({
      method: 'POST',
      url: '/api/host/bots-sync',
      headers: { authorization: `Bearer ${hostDev.deviceToken}`, 'x-device-id': hostDev.deviceId },
      payload: {
        deviceId: hostDev.deviceId,
        bots: [
          { deviceId: hostDev.deviceId, botId: 'bot-a', name: 'Bot A', primaryConversationId: 'conv-a', isPrimary: true },
        ],
      },
    });
    assert.equal(syncRes2.statusCode, 200);
    await waitFor(() => dirChangedCount > beforeDelete, { label: 'bots-sync delete emits bot-directory-changed' });

    // 3. Initial snapshot + verify internal center-* relay client is excluded,
    //    existing listOwnerDevices fields (oauthAdminEnabled) are preserved on
    //    /api/host/bot-directory, and prototype-named offline IDs stay offline.
    const onlineHostsMap = center.relay.getOnlineHosts();
    assert.equal(onlineHostsMap instanceof Map, true);
    assert.equal(onlineHostsMap.has(protoCtorDev.deviceId), false);
    assert.equal(onlineHostsMap.has(protoToStringDev.deviceId), false);

    const initialSnap = await viewerClient.getBotSync({});
    assert.equal(initialSnap.mode, 'snapshot');
    assert.equal(initialSnap.devices.some((d) => d.deviceId === center.bridge.deviceId), false);
    assert.deepEqual(initialSnap.bots.map((b) => b.botId), ['bot-a']);
    const snapHostDev = initialSnap.devices.find((d) => d.deviceId === hostDev.deviceId);
    assert.equal(typeof snapHostDev.oauthAdminEnabled, 'boolean', '/api/host/bot-directory must preserve existing listOwnerDevices fields');
    assert.equal(snapHostDev.controlProtocol, 0);
    assert.equal(snapHostDev.scopeProtocol, 0);
    for (const protoId of [protoCtorDev.deviceId, protoToStringDev.deviceId]) {
      const entry = initialSnap.devices.find((d) => d.deviceId === protoId);
      assert.ok(entry, `Expected offline prototype-key device ${protoId}`);
      assert.equal(entry.online, false, `Offline device ${protoId} must not falsely appear online`);
      assert.equal(entry.controlProtocol, 0);
      assert.equal(entry.scopeProtocol, 0);
      assert.equal(entry.hostSessionSeq, 0);
    }
    const cursorEpoch = initialSnap.epoch;
    const seqBeforeOnline = initialSnap.seq;

    // 4. Host comes online (controlProtocol: 1, scopeProtocol: 0) -> bot-directory-changed, bot seq unchanged!
    const beforeOnline = dirChangedCount;
    hostPeer1 = await openRawRelayPeer(center.relay.url, {
      deviceId: hostDev.deviceId,
      token: hostDev.deviceToken,
      role: 'host',
      controlProtocol: 1,
    });
    await waitFor(() => dirChangedCount > beforeOnline, { label: 'host online emits bot-directory-changed' });
    const diffOnline = await viewerClient.getBotSync({ epoch: cursorEpoch, sinceSeq: seqBeforeOnline });
    assert.equal(diffOnline.mode, 'diff');
    assert.equal(diffOnline.seq, seqBeforeOnline, 'Host online does not advance bot seq');
    assert.deepEqual(diffOnline.events, []);
    const devOnline1 = diffOnline.devices.find((d) => d.deviceId === hostDev.deviceId);
    assert.equal(devOnline1.online, true);
    assert.equal(devOnline1.controlProtocol, 1);
    assert.equal(devOnline1.scopeProtocol, 0);
    assert.ok(Number.isSafeInteger(devOnline1.hostSessionSeq) && devOnline1.hostSessionSeq >= 1);
    const firstSessionSeq = devOnline1.hostSessionSeq;

    // 5. Host replacement + protocol capability upgrade (controlProtocol: 2, scopeProtocol: 1) -> emits & advances hostSessionSeq!
    const beforeReplace = dirChangedCount;
    hostPeer2 = await openRawRelayPeer(center.relay.url, {
      deviceId: hostDev.deviceId,
      token: hostDev.deviceToken,
      role: 'host',
      controlProtocol: 2,
      scopeProtocol: 1,
    });
    await waitFor(() => dirChangedCount > beforeReplace, { label: 'host replacement emits bot-directory-changed' });
    const diffReplaced = await viewerClient.getBotSync({ epoch: cursorEpoch, sinceSeq: seqBeforeOnline });
    assert.equal(diffReplaced.mode, 'diff');
    const devReplaced = diffReplaced.devices.find((d) => d.deviceId === hostDev.deviceId);
    assert.equal(devReplaced.online, true);
    assert.equal(devReplaced.controlProtocol, 2);
    assert.equal(devReplaced.scopeProtocol, 1);
    assert.ok(devReplaced.hostSessionSeq > firstSessionSeq, 'hostSessionSeq must advance on host replacement');

    // 6. Host goes offline -> KNOWN FACT: bot seq stays unchanged while devices.online flips true -> false!
    const beforeOffline = dirChangedCount;
    await hostPeer2.close();
    hostPeer2 = null;
    hostPeer1 = null;
    await waitFor(() => dirChangedCount > beforeOffline, { label: 'host offline emits bot-directory-changed' });
    const diffOffline = await viewerClient.getBotSync({ epoch: cursorEpoch, sinceSeq: seqBeforeOnline });
    assert.equal(diffOffline.mode, 'diff');
    assert.equal(diffOffline.seq, seqBeforeOnline, 'Host offline must leave bot seq unchanged');
    assert.deepEqual(diffOffline.events, []);
    const devOffline = diffOffline.devices.find((d) => d.deviceId === hostDev.deviceId);
    assert.equal(devOffline.online, false);
    assert.equal(devOffline.controlProtocol, 0);
    assert.equal(devOffline.scopeProtocol, 0);

    // 7. Device registration (POST /api/devices), pairing redeem, 0-bot rename, Relay rename, and 0-bot revocation all emit.
    const beforeRegister = dirChangedCount;
    const regRes = await center.app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { displayName: 'New Registered Laptop', platform: 'macos' },
    });
    assert.equal(regRes.statusCode, 201);
    const registeredId = regRes.json().deviceId;
    await waitFor(() => dirChangedCount > beforeRegister, { label: 'device registration emits bot-directory-changed' });

    const beforePairing = dirChangedCount;
    const codeRes = await center.app.inject({
      method: 'POST',
      url: '/api/pairing-codes',
      headers: { cookie, 'x-csrf-token': csrf },
      payload: {},
    });
    assert.equal(codeRes.statusCode, 201);
    const redeemRes = await center.app.inject({
      method: 'POST',
      url: '/api/pairing/redeem',
      payload: {
        code: decodePairingSecret(codeRes.json().code),
        deviceId: 'dev-paired-1',
        deviceToken: randomBytes(32).toString('base64url'),
        displayName: 'Paired Tablet',
        platform: 'android',
      },
    });
    assert.equal(redeemRes.statusCode, 201);
    await waitFor(() => dirChangedCount > beforePairing, { label: 'pairing redeem emits bot-directory-changed' });

    const beforeRename = dirChangedCount;
    const renameRes = await center.app.inject({
      method: 'PATCH',
      url: `/api/devices/${zeroBotDev.deviceId}`,
      headers: { cookie, 'x-csrf-token': csrf },
      payload: { name: 'Renamed Zero Bot Phone' },
    });
    assert.equal(renameRes.statusCode, 200);
    await waitFor(() => dirChangedCount > beforeRename, { label: '0-bot device rename emits bot-directory-changed' });

    const beforeRelayRename = dirChangedCount;
    clientOnlyPeer = await openRawRelayPeer(center.relay.url, {
      deviceId: viewer.deviceId,
      token: viewer.deviceToken,
      role: 'client',
      controlProtocol: 2,
    });
    clientOnlyPeer.send({
      type: 'device-rename',
      callId: 'rename-1',
      deviceId: registeredId,
      displayName: 'Relay Renamed Laptop',
    });
    await waitFor(() => dirChangedCount > beforeRelayRename, { label: 'relay device-rename emits bot-directory-changed' });
    await clientOnlyPeer.close();
    clientOnlyPeer = null;

    // Revoke revokedDev (0-bot device) -> emits to active viewer, revoked device gets 401 and no post-revoke events.
    const revokedFramesBefore = revokedStream.frames.length;
    const beforeRevoke = dirChangedCount;
    const delRes = await center.app.inject({
      method: 'DELETE',
      url: `/api/devices/${revokedDev.deviceId}`,
      headers: { cookie, 'x-csrf-token': csrf },
    });
    assert.equal(delRes.statusCode, 204);
    await waitFor(() => dirChangedCount > beforeRevoke, { label: '0-bot device revoke emits bot-directory-changed' });
    assert.equal(
      (await center.app.inject({
        method: 'GET',
        url: '/api/host/bot-directory',
        headers: { authorization: `Bearer ${revokedDev.deviceToken}`, 'x-device-id': revokedDev.deviceId },
      })).statusCode,
      401,
    );
    assert.equal(revokedStream.frames.length, revokedFramesBefore, 'revoked stream must not receive post-revocation bot-directory-changed');

    // 8. Window expiry, epoch mismatch, and invalid sinceSeq query parameter fall back cleanly to snapshot.
    const wrongEpoch = await viewerClient.getBotSync({ epoch: 'stale-epoch', sinceSeq: 1 });
    assert.equal(wrongEpoch.mode, 'snapshot');
    const aheadSeq = await viewerClient.getBotSync({ epoch: cursorEpoch, sinceSeq: seqBeforeOnline + 99 });
    assert.equal(aheadSeq.mode, 'snapshot');
    const badQuery = await center.app.inject({
      method: 'GET',
      url: `/api/host/bot-directory?epoch=${encodeURIComponent(cursorEpoch)}&sinceSeq=not-a-number`,
      headers: { authorization: `Bearer ${viewer.deviceToken}`, 'x-device-id': viewer.deviceId },
    });
    assert.equal(badQuery.statusCode, 200);
    assert.equal(badQuery.json().mode, 'snapshot');
  } finally {
    await clientOnlyPeer?.close?.().catch(() => {});
    await hostPeer2?.close?.().catch(() => {});
    await hostPeer1?.close?.().catch(() => {});
    rawStream?.close?.();
    revokedStream?.close?.();
    await viewerClient?.close?.().catch(() => {});
    await unwiredClient?.close?.().catch(() => {});
    await center.close();
  }
});

test('createTaskDispatchConsumer stops full directory pulls on empty polls, stays independent from tasks-changed, handles add/delete/online-only/reconnect/window-expiry, and keeps old Center fallback', { timeout: 10_000 }, async () => {
  const deviceId = 'dev-host-tasks';
  let serverEpoch = 'dir-ep-1';
  let serverSeq = 1;
  let serverDevices = [
    { deviceId, name: 'Host One', platform: 'linux', online: true, controlProtocol: 2, scopeProtocol: 1 },
    { deviceId: 'dev-peer', name: 'Peer Two', platform: 'macos', online: true, controlProtocol: 2, scopeProtocol: 1 },
  ];
  let serverBots = new Map([
    [`${deviceId}:b1`, { deviceId, botId: 'b1', name: 'Main', primaryConversationId: 'c1', online: true }],
    ['dev-peer:b2', { deviceId: 'dev-peer', botId: 'b2', name: 'Helper', primaryConversationId: 'c2', online: true }],
  ]);
  let eventLog = [];
  let minKeptSeq = 1;
  let pollCalls = 0;
  let taskChangesCalls = 0;
  let taskListCalls = 0;
  const botSyncCalls = [];
  const syncedBotsHistory = [];
  const syncedTasksHistory = [];

  const makeClient = ({ supportsDirFeed, supportsTaskFeed }) => ({
    supportsEvent: (name) =>
      (supportsDirFeed && name === CENTER_BOT_DIRECTORY_CHANGED_EVENT) ||
      (supportsTaskFeed && name === CENTER_TASKS_CHANGED_EVENT),
    async pollTaskDispatches() {
      pollCalls += 1;
      return { items: [], nextCursor: null };
    },
    async globalTasks() {
      taskListCalls += 1;
      return { tasks: [], nextCursor: null };
    },
    async globalTaskChanges(body) {
      taskChangesCalls += 1;
      if (body.epoch !== 'task-ep-1' || typeof body.seq !== 'number') {
        return { epoch: 'task-ep-1', seq: 1, reset: true, tasks: [], removedIds: [] };
      }
      return { epoch: 'task-ep-1', seq: 1, reset: false, tasks: [], removedIds: [] };
    },
    async getBotSync(cursor = {}) {
      botSyncCalls.push({ ...cursor });
      const wantsDiff =
        cursor.epoch === serverEpoch &&
        Number.isSafeInteger(cursor.sinceSeq) &&
        cursor.sinceSeq >= minKeptSeq - 1 &&
        cursor.sinceSeq <= serverSeq;
      if (!wantsDiff) {
        return {
          epoch: serverEpoch,
          seq: serverSeq,
          mode: 'snapshot',
          devices: serverDevices.map((d) => ({ ...d })),
          bots: [...serverBots.values()].map((b) => ({ ...b })),
        };
      }
      return {
        epoch: serverEpoch,
        seq: serverSeq,
        mode: 'diff',
        devices: serverDevices.map((d) => ({ ...d })),
        events: eventLog.filter((ev) => ev.seq > cursor.sinceSeq),
      };
    },
  });

  let currentClient = makeClient({ supportsDirFeed: true, supportsTaskFeed: true });
  const consumer = createTaskDispatchConsumer({
    getClient: () => currentClient,
    getDeviceId: () => deviceId,
    isReady: () => Boolean(currentClient),
    runtime: {},
    onTasksSynced: (payload) => {
      if (payload.bots !== undefined) syncedBotsHistory.push(payload.bots);
      if (payload.tasks !== undefined) syncedTasksHistory.push(payload.tasks);
    },
    onTaskChanges: () => {},
  });

  try {
    // 1. Initial wake downloads initial snapshot once and establishes directory cursor.
    consumer.wake();
    await waitFor(() => syncedBotsHistory.length === 1 && syncedTasksHistory.length === 1, {
      label: 'initial snapshot sync',
    });
    assert.equal(consumer.isDirectoryFeedActive(), true);
    assert.equal(botSyncCalls.length, 1);
    assert.deepEqual(botSyncCalls[0], {});

    // 2. Subsequent empty dispatch polls do NOT pull bot directory at all.
    const pollsBefore = pollCalls;
    consumer.wake();
    await waitFor(() => pollCalls > pollsBefore, { label: 'second empty dispatch poll' });
    consumer.wake();
    await waitFor(() => pollCalls > pollsBefore + 1, { label: 'third empty dispatch poll' });
    assert.equal(botSyncCalls.length, 1, 'empty dispatch polls must not fetch bot directory when feed is confirmed');

    // 3. Independence: tasks-changed never pulls bot directory; bot-directory-changed never pulls tasks.
    const taskChangesBefore = taskChangesCalls;
    const taskListBefore = taskListCalls;
    consumer.notifyTasksChanged({ epoch: 'task-ep-1', seq: 2 });
    await waitFor(() => taskChangesCalls > taskChangesBefore, { label: 'tasks-changed synced' });
    assert.equal(botSyncCalls.length, 1, 'tasks-changed must not trigger bot directory sync');

    // 4. Online-only change (bot seq unchanged, devices.online flipped) updates cached bots via diff.
    serverDevices = serverDevices.map((d) => (d.deviceId === 'dev-peer' ? { ...d, online: false, controlProtocol: 0, scopeProtocol: 0 } : d));
    consumer.notifyBotDirectoryChanged();
    await waitFor(() => botSyncCalls.length === 2, { label: 'online-only directory diff' });
    assert.deepEqual(botSyncCalls[1], { epoch: 'dir-ep-1', sinceSeq: 1 });
    assert.equal(taskChangesCalls, taskChangesBefore + 1, 'bot-directory-changed must not trigger task sync');
    assert.equal(taskListCalls, taskListBefore);
    const peerBotOffline = syncedBotsHistory.at(-1).find((b) => b.deviceId === 'dev-peer' && b.botId === 'b2');
    assert.equal(peerBotOffline.online, false);

    // 5. Diff add & delete apply incrementally.
    serverSeq = 2;
    const bot3 = { deviceId: 'dev-peer', botId: 'b3', name: 'New Peer Bot', primaryConversationId: 'c3' };
    serverBots.set('dev-peer:b3', bot3);
    eventLog.push({ seq: 2, deviceId: 'dev-peer', botId: 'b3', op: 'upsert', bot: bot3 });
    serverSeq = 3;
    serverBots.delete('dev-peer:b2');
    eventLog.push({ seq: 3, deviceId: 'dev-peer', botId: 'b2', op: 'delete', bot: null });
    consumer.notifyBotDirectoryChanged();
    await waitFor(() => botSyncCalls.length === 3, { label: 'add/delete directory diff' });
    assert.deepEqual(botSyncCalls[2], { epoch: 'dir-ep-1', sinceSeq: 1 });
    assert.deepEqual(
      syncedBotsHistory.at(-1).map((b) => `${b.deviceId}:${b.botId}`).sort(),
      [`${deviceId}:b1`, 'dev-peer:b3'],
    );

    // 6. Reconnect + window expiry falls back to snapshot cleanly.
    serverSeq = 10;
    minKeptSeq = 8;
    const bot4 = { deviceId: 'dev-peer', botId: 'b4', name: 'Window Reload Bot', primaryConversationId: 'c4' };
    serverBots.set('dev-peer:b4', bot4);
    currentClient = makeClient({ supportsDirFeed: true, supportsTaskFeed: true });
    consumer.notifyCapabilities();
    await waitFor(() => botSyncCalls.length === 4, { label: 'reconnect window-expired catch-up' });
    assert.deepEqual(botSyncCalls[3], { epoch: 'dir-ep-1', sinceSeq: 3 });
    assert.equal(
      syncedBotsHistory.at(-1).some((b) => b.deviceId === 'dev-peer' && b.botId === 'b4'),
      true,
      'window-expired catch-up must reload snapshot and include post-eviction bot',
    );

    // A failed snapshot repair must not clear the Host's last good cursor or publish an empty directory.
    const healthyRead = currentClient.getBotSync;
    const rejectedCursors = [];
    const publishedBefore = syncedBotsHistory.length;
    currentClient.getBotSync = async (cursor) => {
      rejectedCursors.push(cursor);
      return { mode: 'diff', epoch: serverEpoch, seq: serverSeq + 1, devices: [], events: [] };
    };
    consumer.notifyBotDirectoryChanged();
    await waitFor(() => rejectedCursors.length === 2, { label: 'single snapshot repair attempt' });
    assert.deepEqual(rejectedCursors, [{ epoch: serverEpoch, sinceSeq: serverSeq }, {}]);
    assert.equal(syncedBotsHistory.length, publishedBefore);
    assert.equal(consumer.isDirectoryFeedActive(), true);
    currentClient.getBotSync = healthyRead;
    consumer.notifyBotDirectoryChanged();
    await waitFor(() => syncedBotsHistory.length > publishedBefore, { label: 'healthy read after failed repair' });
    assert.deepEqual(botSyncCalls.at(-1), { epoch: serverEpoch, sinceSeq: serverSeq });

    // 7. Old Center (no bot-directory-changed): falls back to legacy uncursored syncDirectory on wake.
    currentClient = makeClient({ supportsDirFeed: false, supportsTaskFeed: true });
    const countBeforeLegacy = botSyncCalls.length;
    consumer.wake();
    await waitFor(() => botSyncCalls.length > countBeforeLegacy, { label: 'old Center legacy directory fallback' });
    assert.equal(consumer.isDirectoryFeedActive(), false);
    assert.deepEqual(botSyncCalls.at(-1), {});
  } finally {
    await consumer.close();
  }
});

test('openDesktopClient uses incremental bot_directory push without relay/Host fan-out, probes incomplete Hosts targetedly with auth checks, recovers on lost event + SSE reconnect, and preserves old/local boundaries', { timeout: 25_000 }, async () => {
  const center = await createCenterFixture('desktop-dir-push');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-desktop-dir-work-'));
  const completeHostRoot = path.join(root, 'host-complete');
  const incompleteHostRoot = path.join(root, 'host-incomplete');
  const clientDataRoot = path.join(root, 'client');
  fs.mkdirSync(completeHostRoot, { recursive: true });
  fs.mkdirSync(incompleteHostRoot, { recursive: true });
  fs.mkdirSync(clientDataRoot, { recursive: true });

  let completeHost;
  let incompleteHost;
  let completeLink;
  let incompleteLink;
  let desktop;
  let oldServer;
  let wireTrace;
  const oldSseStreams = [];

  try {
    wireTrace = startRelayWireTrace();
    completeHost = await createHostControl(completeHostRoot, center.baseUrl);
    incompleteHost = await createHostControl(incompleteHostRoot, center.baseUrl);

    const completeBot = await completeHost.localControl.createBot({
      requestId: 'req-complete-bot',
      role: 'Complete Bot',
      cwd: completeHostRoot,
    });
    const incompleteBot = await incompleteHost.localControl.createBot({
      requestId: 'req-incomplete-bot',
      role: 'Incomplete Bot',
      cwd: incompleteHostRoot,
    });

    const viewer = center.registerDevice('dev-desktop-client', 'Desktop Client', 'windows');
    const completeCred = center.registerDevice(completeHost.control.deviceId, 'Complete Host', hostDevicePlatform());
    const incompleteCred = center.registerDevice(incompleteHost.control.deviceId, 'Incomplete Host', hostDevicePlatform());
    const offlineCred = center.registerDevice('dev-offline-host', 'Offline Laptop', 'macos');

    // Complete Host reports full record (including primaryConversationId) + cwd + avatar.
    const completeCwd = path.join(completeHostRoot, 'center-cwd');
    center.store.replaceDeviceBots(completeCred.deviceId, [
      {
        deviceId: completeCred.deviceId,
        botId: completeBot.botId,
        name: 'Complete Bot',
        description: 'Synced cleanly',
        primaryConversationId: completeBot.primaryConversationId,
        createdAt: completeBot.createdAt,
        isPrimary: true,
        deviceName: 'Complete Host',
        platform: hostDevicePlatform(),
      },
    ]);
    center.store.putBotCwd(completeCred.deviceId, completeBot.botId, 0, completeCwd);
    center.store.putBotAvatar(completeCred.deviceId, completeBot.botId, 0, { version: 1, style: 'svg', seed: 'complete' });

    // Incomplete Host lacks primaryConversationId in Center (legacy Host report) -> requires targeted listBots probe.
    center.store.replaceDeviceBots(incompleteCred.deviceId, [
      {
        deviceId: incompleteCred.deviceId,
        botId: incompleteBot.botId,
        name: 'Incomplete Bot',
        isPrimary: true,
        deviceName: 'Incomplete Host',
        platform: hostDevicePlatform(),
      },
    ]);

    // Offline Host has a historical cached bot.
    center.store.replaceDeviceBots(offlineCred.deviceId, [
      {
        deviceId: offlineCred.deviceId,
        botId: 'bot-offline-1',
        name: 'Offline Bot',
        primaryConversationId: 'conv-offline-1',
        isPrimary: true,
        deviceName: 'Offline Laptop',
        platform: 'macos',
      },
    ]);

    completeLink = await openDeviceLink({
      dataRoot: completeHostRoot,
      url: center.relay.url,
      token: completeCred.deviceToken,
      control: { url: completeHost.control.url, token: completeHost.controlToken },
    });
    incompleteLink = await openDeviceLink({
      dataRoot: incompleteHostRoot,
      url: center.relay.url,
      token: incompleteCred.deviceToken,
      control: { url: incompleteHost.control.url, token: incompleteHost.controlToken },
    });
    await waitFor(
      () =>
        completeLink.getStatus().phase === 'online' &&
        incompleteLink.getStatus().phase === 'online' &&
        center.relay.getStatus().onlineDeviceIds.includes(completeCred.deviceId) &&
        center.relay.getStatus().onlineDeviceIds.includes(incompleteCred.deviceId),
      { timeoutMs: 6000, label: 'both Hosts online on relay' },
    );

    const events = [];
    desktop = openDesktopClient({
      dataRoot: clientDataRoot,
      persistCenterCredentials: false,
      onEvent: (ev) => events.push(ev),
    });
    const ready = await desktop.request('center_connect', {
      url: center.baseUrl,
      deviceId: viewer.deviceId,
      deviceToken: viewer.deviceToken,
    });
    assert.equal(ready.state, 'ready');
    await waitFor(
      () => events.some((ev) => ev.type === 'center_event' && ev.event === CENTER_HOST_CAPABILITIES_EVENT),
      { label: 'desktop broker capabilities ready' },
    );

    // Independent bot_sync preserves existing Center device fields (including oauthAdminEnabled)
    // alongside incremental protocol metadata, while bot_directory strips oauthAdminEnabled.
    const rawBotSync = await desktop.request('bot_sync', {});
    const rawCompleteDev = rawBotSync.devices.find((d) => d.deviceId === completeCred.deviceId);
    assert.equal(typeof rawCompleteDev?.oauthAdminEnabled, 'boolean');
    assert.equal(rawCompleteDev.controlProtocol, 2);
    assert.equal(rawCompleteDev.scopeProtocol, 1);

    // 1. First bot_directory (measured on outbound client WebSocket control-call frames):
    //    - returns changeFeed: 'push'
    //    - excludes internal center-* relay peer
    //    - preserves offline device/bot + cwd/avatar metadata
    //    - sends ZERO Relay devices-list calls
    //    - sends ZERO control-calls to complete online Host
    //    - sends EXACTLY 1 getServiceStatus + 1 listBots to incomplete online Host
    wireTrace.takeControlCalls();
    wireTrace.takeDevicesListCalls();
    const dir1 = await desktop.request('bot_directory', {});
    assert.equal(dir1.changeFeed, 'push');
    assert.deepEqual(dir1.errors, []);
    assert.equal(dir1.devices.some((d) => d.deviceId === center.bridge.deviceId), false);
    assert.equal('oauthAdminEnabled' in dir1.devices[0], false);
    assert.equal(wireTrace.takeDevicesListCalls(), 0, 'Center-supplied protocols must avoid Relay devices-list calls');
    assert.deepEqual(
      wireTrace.takeControlCalls(),
      [
        { method: 'getServiceStatus', target: incompleteCred.deviceId },
        { method: 'listBots', target: incompleteCred.deviceId },
      ],
      'first read must probe only the incomplete Host with 1 getServiceStatus + 1 listBots, and 0 on complete Host',
    );

    const completeEntry = dir1.bots.find((b) => b.deviceId === completeCred.deviceId && b.botId === completeBot.botId);
    assert.ok(completeEntry);
    assert.equal(completeEntry.online, true);
    assert.equal(completeEntry.cwd, completeCwd);
    assert.equal(completeEntry.cwdRevision, 1);
    assert.equal(completeEntry.avatarRevision, 1);
    assert.equal(completeEntry.primaryConversationId, completeBot.primaryConversationId);

    const incompleteEntry = dir1.bots.find((b) => b.deviceId === incompleteCred.deviceId && b.botId === incompleteBot.botId);
    assert.ok(incompleteEntry);
    assert.equal(incompleteEntry.primaryConversationId, incompleteBot.primaryConversationId);

    const offlineEntry = dir1.bots.find((b) => b.deviceId === offlineCred.deviceId && b.botId === 'bot-offline-1');
    assert.ok(offlineEntry);
    assert.equal(offlineEntry.online, false);

    // 2. Steady-state repeat bot_directory sends 0 remote Host control-calls and 0 devices-list calls.
    const dir2 = await desktop.request('bot_directory', {});
    assert.equal(dir2.changeFeed, 'push');
    assert.deepEqual(wireTrace.takeControlCalls(), [], 'steady state must send 0 remote Host control-calls');
    assert.equal(wireTrace.takeDevicesListCalls(), 0);

    // 3. Targeted Host probe NEVER skips identity/auth readiness: if Center URL mismatches,
    //    host reconnect invalidates cached probe and requireTargetReady rejects on getServiceStatus
    //    before listBots is ever called (and unrelated complete Host still gets 0 calls).
    incompleteHost.setStatusCenterUrl('https://wrong-center.example.test');
    const dirEventsBeforeOfflineInc = events.filter((e) => e.event === CENTER_BOT_DIRECTORY_CHANGED_EVENT).length;
    await incompleteLink.close();
    await waitFor(
      () =>
        !center.relay.getStatus().onlineDeviceIds.includes(incompleteCred.deviceId) &&
        events.filter((e) => e.event === CENTER_BOT_DIRECTORY_CHANGED_EVENT).length > dirEventsBeforeOfflineInc,
      { timeoutMs: 6000, label: 'incomplete Host offline event' },
    );
    const dirEventsBeforeOnlineInc = events.filter((e) => e.event === CENTER_BOT_DIRECTORY_CHANGED_EVENT).length;
    incompleteLink = await openDeviceLink({
      dataRoot: incompleteHostRoot,
      url: center.relay.url,
      token: incompleteCred.deviceToken,
      control: { url: incompleteHost.control.url, token: incompleteHost.controlToken },
    });
    await waitFor(
      () =>
        incompleteLink.getStatus().phase === 'online' &&
        center.relay.getStatus().onlineDeviceIds.includes(incompleteCred.deviceId) &&
        events.filter((e) => e.event === CENTER_BOT_DIRECTORY_CHANGED_EVENT).length > dirEventsBeforeOnlineInc,
      { timeoutMs: 6000, label: 'incomplete Host back online event' },
    );
    wireTrace.takeControlCalls();
    wireTrace.takeDevicesListCalls();
    const dirAuthFail = await desktop.request('bot_directory', {});
    assert.equal(dirAuthFail.errors.some((e) => e.deviceId === incompleteCred.deviceId), true, 'requireTargetReady auth check must not be skipped');
    assert.deepEqual(
      wireTrace.takeControlCalls(),
      [{ method: 'getServiceStatus', target: incompleteCred.deviceId }],
      'mismatched Center URL must fail in requireTargetReady without calling listBots or probing complete Host',
    );
    assert.equal(wireTrace.takeDevicesListCalls(), 0);
    // Restore Center URL so subsequent checks succeed cleanly.
    incompleteHost.setStatusCenterUrl(center.baseUrl);

    // 4. Online-only change on complete Host (Host disconnects -> bot seq unchanged, devices.online flips).
    const dirEventsBeforeOffline = events.filter((e) => e.event === CENTER_BOT_DIRECTORY_CHANGED_EVENT).length;
    await completeLink.close();
    completeLink = null;
    await waitFor(
      () => events.filter((e) => e.event === CENTER_BOT_DIRECTORY_CHANGED_EVENT).length > dirEventsBeforeOffline,
      { timeoutMs: 6000, label: 'bot-directory-changed forwarded on Host offline' },
    );
    const dirEventFrame = events.find((e) => e.event === CENTER_BOT_DIRECTORY_CHANGED_EVENT);
    assert.deepEqual(dirEventFrame, { type: 'center_event', event: 'bot-directory-changed' });
    assert.deepEqual(Object.keys(dirEventFrame).sort(), ['event', 'type']);

    wireTrace.takeControlCalls();
    const dirAfterOffline = await desktop.request('bot_directory', {});
    assert.equal(dirAfterOffline.devices.find((d) => d.deviceId === completeCred.deviceId).online, false);
    assert.equal(
      dirAfterOffline.bots.find((b) => b.deviceId === completeCred.deviceId && b.botId === completeBot.botId).online,
      false,
    );
    // incomplete Host recovers its probe now that centerUrl is restored; complete Host gets 0 calls.
    assert.deepEqual(wireTrace.takeControlCalls(), [
      { method: 'getServiceStatus', target: incompleteCred.deviceId },
      { method: 'listBots', target: incompleteCred.deviceId },
    ]);

    // 5. Bot add & delete via Center store update desktop directory incrementally with 0 remote Host calls.
    center.store.upsertDeviceBot(offlineCred.deviceId, {
      deviceId: offlineCred.deviceId,
      botId: 'bot-offline-2',
      name: 'Second Offline Bot',
      primaryConversationId: 'conv-offline-2',
    });
    wireTrace.takeControlCalls();
    const dirAfterAdd = await desktop.request('bot_directory', {});
    assert.equal(dirAfterAdd.bots.some((b) => b.deviceId === offlineCred.deviceId && b.botId === 'bot-offline-2'), true);
    assert.deepEqual(wireTrace.takeControlCalls(), []);

    center.store.removeDeviceBot(offlineCred.deviceId, 'bot-offline-2');
    const dirAfterDelete = await desktop.request('bot_directory', {});
    assert.equal(dirAfterDelete.bots.some((b) => b.deviceId === offlineCred.deviceId && b.botId === 'bot-offline-2'), false);
    assert.deepEqual(wireTrace.takeControlCalls(), []);

    // 6. Local Host switch preserves local device scope, merges Center metadata, and omits changeFeed: 'push'.
    await desktop.request('connect', {
      connection: { kind: 'local', url: completeHost.control.url, token: completeHost.controlToken },
    });
    const localDir = await desktop.request('bot_directory', {});
    assert.equal(localDir.changeFeed, undefined);
    assert.deepEqual(localDir.devices.map((d) => d.deviceId), [completeCred.deviceId]);
    const localBot = localDir.bots.find((b) => b.botId === completeBot.botId);
    assert.equal(localBot.cwd, completeCwd);
    assert.equal(localBot.cwdRevision, 1);

    // 7. Switching to an old Center (no capabilities) clears cache boundary and falls back cleanly without changeFeed: 'push'.
    oldServer = http.createServer((req, res) => {
      if (req.url === '/api/host/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        res.write('event: heartbeat\ndata: {}\n\n');
        oldSseStreams.push(res);
        return;
      }
      if (req.url === '/api/host/connection') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ linkUrl: center.relay.url }));
        return;
      }
      if (req.url?.startsWith('/api/host/bot-directory')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ epoch: 'old-ep', seq: 0, mode: 'snapshot', bots: [] }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
    });
    await new Promise((resolve) => oldServer.listen(0, '127.0.0.1', resolve));
    const oldUrl = `http://127.0.0.1:${oldServer.address().port}`;
    await desktop.request('center_connect', {
      url: oldUrl,
      deviceId: viewer.deviceId,
      deviceToken: viewer.deviceToken,
    });
    const oldDir = await desktop.request('bot_directory', {});
    assert.equal(oldDir.changeFeed, undefined, 'old Center must not report push changeFeed');
    assert.equal(oldDir.bots.some((b) => b.deviceId === offlineCred.deviceId), false, 'previous Center cache must not leak across Center switches');
  } finally {
    wireTrace?.stop();
    await desktop?.close?.().catch(() => {});
    for (const s of oldSseStreams) {
      try { s.destroy(); } catch { /* ignore */ }
    }
    oldServer?.closeAllConnections?.();
    if (oldServer) await new Promise((resolve) => oldServer.close(resolve));
    await completeLink?.close?.().catch(() => {});
    await incompleteLink?.close?.().catch(() => {});
    await completeHost?.control?.close?.().catch(() => {});
    await incompleteHost?.control?.close?.().catch(() => {});
    await center.close();
    removeDirSafe(root);
  }
});

test('openDesktopClient clears directoryCache and recovers via snapshot on dropped event + SSE reconnect', { timeout: 15_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-desktop-dir-reconnect-'));
  const relayRoot = path.join(root, 'relay');
  const clientDataRoot = path.join(root, 'client');
  fs.mkdirSync(relayRoot, { recursive: true });
  fs.mkdirSync(clientDataRoot, { recursive: true });

  const cred = { deviceId: 'dev-recon-viewer', token: randomBytes(32).toString('base64url') };
  const reg = openRelayRegistry({ dataRoot: relayRoot });
  try {
    reg.register({ ...cred, displayName: 'Reconnect Viewer' });
  } finally {
    reg.close();
  }

  let relay;
  let server;
  let desktop;
  const sseStreams = [];
  const requestedUrls = [];
  let serverEpoch = 'recon-ep-1';
  let serverSeq = 1;
  let botList = [
    { deviceId: 'dev-a', botId: 'b1', name: 'Alpha', primaryConversationId: 'c1', online: false },
  ];
  let deviceList = [
    { deviceId: cred.deviceId, name: 'Reconnect Viewer', online: false, controlProtocol: 0, scopeProtocol: 0, hostSessionSeq: 0 },
    { deviceId: 'dev-a', name: 'Host A', online: false, controlProtocol: 0, scopeProtocol: 0, hostSessionSeq: 0 },
  ];
  let diffEvents = [];
  let customBotDirResponder = null;

  try {
    relay = await openRelayServer({ dataRoot: relayRoot, port: 0 });
    server = http.createServer((req, res) => {
      if (req.url === '/api/host/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        res.write(`event: capabilities\ndata: ${JSON.stringify({ protocol: 1, events: ['tasks-changed', 'bot-directory-changed'] })}\n\n`);
        sseStreams.push(res);
        return;
      }
      if (req.url === '/api/host/connection') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ linkUrl: relay.url }));
        return;
      }
      if (req.url?.startsWith('/api/host/bot-directory')) {
        requestedUrls.push(req.url);
        const parsed = new URL(req.url, 'http://127.0.0.1');
        const qEpoch = parsed.searchParams.get('epoch');
        const qSince = parsed.searchParams.get('sinceSeq');
        if (customBotDirResponder) {
          const handled = customBotDirResponder({ req, res, qEpoch, qSince });
          if (handled) return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (qEpoch === serverEpoch && qSince !== null && Number(qSince) <= serverSeq) {
          res.end(JSON.stringify({
            epoch: serverEpoch,
            seq: serverSeq,
            mode: 'diff',
            devices: deviceList,
            events: diffEvents.filter((ev) => ev.seq > Number(qSince)),
          }));
        } else {
          res.end(JSON.stringify({
            epoch: serverEpoch,
            seq: serverSeq,
            mode: 'snapshot',
            devices: deviceList,
            bots: botList,
          }));
        }
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const centerUrl = `http://127.0.0.1:${server.address().port}`;

    const events = [];
    desktop = openDesktopClient({
      dataRoot: clientDataRoot,
      persistCenterCredentials: false,
      onEvent: (ev) => events.push(ev),
    });
    await desktop.request('center_connect', {
      url: centerUrl,
      deviceId: cred.deviceId,
      deviceToken: cred.token,
    });
    await waitFor(
      () => events.some((ev) => ev.type === 'center_event' && ev.event === CENTER_HOST_CAPABILITIES_EVENT),
      { label: 'initial capabilities' },
    );

    const dir1 = await desktop.request('bot_directory', {});
    assert.equal(dir1.changeFeed, 'push');
    assert.deepEqual(dir1.bots.map((b) => b.botId), ['b1']);
    assert.equal(requestedUrls[0], '/api/host/bot-directory');

    // Dropped event while connected: bot b2 is added on Center WITHOUT pushing SSE -> next safety poll catches up via cursor diff!
    serverSeq = 2;
    const b2 = { deviceId: 'dev-a', botId: 'b2', name: 'Beta', primaryConversationId: 'c2', online: false };
    botList = [...botList, b2];
    diffEvents.push({ seq: 2, deviceId: 'dev-a', botId: 'b2', op: 'upsert', bot: b2 });
    const dir2 = await desktop.request('bot_directory', {});
    assert.match(requestedUrls[1], /epoch=recon-ep-1&sinceSeq=1/);
    assert.deepEqual(dir2.bots.map((b) => b.botId).sort(), ['b1', 'b2']);

    // Corrupted/gapped diff where the single snapshot retry fails: prior cursor & cache MUST remain intact!
    const urlsBeforeGapFail = requestedUrls.length;
    customBotDirResponder = ({ res, qSince }) => {
      if (qSince !== null) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          epoch: serverEpoch,
          seq: 4,
          mode: 'diff',
          devices: deviceList,
          // Missing seq=3 (missed delete) -> must reject without advancing cursor.
          events: [{ seq: 4, deviceId: 'dev-a', botId: 'b-skip', op: 'upsert', bot: { deviceId: 'dev-a', botId: 'b-skip', name: 'Skip', primaryConversationId: 'cs' } }],
        }));
        return true;
      }
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR' } }));
      return true;
    };
    await assert.rejects(() => desktop.request('bot_directory', {}));
    customBotDirResponder = null;
    assert.deepEqual(
      requestedUrls.slice(urlsBeforeGapFail),
      ['/api/host/bot-directory?epoch=recon-ep-1&sinceSeq=2', '/api/host/bot-directory'],
      'gapped diff must trigger at most one uncursored snapshot reload',
    );
    // A malformed 200 response to the snapshot request is not a legacy Center:
    // fail once rather than doing a third read and fanning out to unverified Hosts.
    const beforeBadSnapshot = requestedUrls.length;
    customBotDirResponder = ({ res }) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ mode: 'diff', epoch: serverEpoch, seq: 4, events: [] }));
      return true;
    };
    await assert.rejects(() => desktop.request('bot_directory', {}), { code: 'BAD_FRAME' });
    assert.deepEqual(requestedUrls.slice(beforeBadSnapshot), ['/api/host/bot-directory?epoch=recon-ep-1&sinceSeq=2', '/api/host/bot-directory']);
    customBotDirResponder = null;
    // Next healthy read still starts from preserved cursor sinceSeq=2 and keeps ['b1', 'b2'].
    const urlsBeforePreserved = requestedUrls.length;
    const dirPreserved = await desktop.request('bot_directory', {});
    assert.deepEqual(
      requestedUrls.slice(urlsBeforePreserved),
      ['/api/host/bot-directory?epoch=recon-ep-1&sinceSeq=2'],
      'failed diff + failed snapshot must leave prior cursor intact',
    );
    assert.deepEqual(dirPreserved.bots.map((b) => b.botId).sort(), ['b1', 'b2']);

    // Identity-mismatched diff triggers exactly ONE uncursored snapshot reload and recovers cleanly.
    const urlsBeforeIdMismatch = requestedUrls.length;
    serverSeq = 3;
    const b2Renamed = { deviceId: 'dev-a', botId: 'b2', name: 'Beta Recovered', primaryConversationId: 'c2', online: false };
    botList = [botList[0], b2Renamed];
    customBotDirResponder = ({ res, qSince }) => {
      if (qSince !== null) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          epoch: serverEpoch,
          seq: 3,
          mode: 'diff',
          devices: deviceList,
          events: [{ seq: 3, deviceId: 'dev-a', botId: 'b2', op: 'upsert', bot: { deviceId: 'dev-wrong', botId: 'b2', name: 'Poison' } }],
        }));
        return true;
      }
      return false;
    };
    const dirRecovered = await desktop.request('bot_directory', {});
    customBotDirResponder = null;
    assert.equal(dirRecovered.changeFeed, 'push');
    assert.deepEqual(
      requestedUrls.slice(urlsBeforeIdMismatch),
      ['/api/host/bot-directory?epoch=recon-ep-1&sinceSeq=2', '/api/host/bot-directory'],
      'identity-mismatched diff must fall back to exactly one snapshot reload',
    );
    assert.equal(dirRecovered.bots.find((b) => b.botId === 'b2')?.role, 'Beta Recovered');

    // SSE stream drops and Center restarts with a new epoch while disconnected -> cache cleared, capabilities re-announced, clean snapshot reload!
    const capCountBeforeDrop = events.filter((e) => e.event === CENTER_HOST_CAPABILITIES_EVENT).length;
    serverEpoch = 'recon-ep-2';
    serverSeq = 1;
    botList = [{ deviceId: 'dev-a', botId: 'b3', name: 'Gamma', primaryConversationId: 'c3', online: false }];
    diffEvents = [];
    sseStreams[0].destroy();

    await waitFor(() => sseStreams.length >= 2, { timeoutMs: 8000, label: 'reconnected SSE stream' });
    await waitFor(
      async () => (await desktop.request('center_status')).state === 'ready',
      { timeoutMs: 8000, intervalMs: 25, label: 'desktop ready after reconnect' },
    );
    await waitFor(
      () => events.filter((e) => e.event === CENTER_HOST_CAPABILITIES_EVENT).length >= capCountBeforeDrop + 2,
      { label: 'capabilities announced on drop + reconnect' },
    );

    const urlsBeforeReconnectRead = requestedUrls.length;
    const dir3 = await desktop.request('bot_directory', {});
    assert.equal(dir3.changeFeed, 'push');
    assert.deepEqual(
      requestedUrls.slice(urlsBeforeReconnectRead),
      ['/api/host/bot-directory'],
      'reconnected session resets cache and reloads uncursored snapshot',
    );
    assert.deepEqual(dir3.bots.map((b) => b.botId), ['b3']);
  } finally {
    await desktop?.close?.().catch(() => {});
    for (const s of sseStreams) {
      try { s.destroy(); } catch { /* ignore */ }
    }
    server?.closeAllConnections?.();
    if (server) await new Promise((resolve) => server.close(resolve));
    await relay?.close?.().catch(() => {});
    removeDirSafe(root);
  }
});

test('desktop botDirectorySync scheduler switches between 60s push safety and 2s legacy poll, coalesces burst events, and merges authoritative push vs legacy entries', async () => {
  const scheduled = [];
  let nextHandle = 1;
  const cleared = [];
  let feedListener = null;
  let unsubscribed = false;

  const outcomes = ['push', 'push', 'poll', 'error', 'push'];
  let loadCalls = 0;
  let gate = null;

  const scheduler = createBotDirectorySyncScheduler({
    load: async () => {
      loadCalls += 1;
      if (gate) await gate.promise;
      return outcomes.shift() ?? 'push';
    },
    feed: {
      subscribe(listener) {
        feedListener = listener;
        return () => { unsubscribed = true; };
      },
    },
    setTimeoutFn: (fn, ms) => {
      const handle = nextHandle++;
      scheduled.push({ handle, fn, ms });
      return handle;
    },
    clearTimeoutFn: (handle) => {
      cleared.push(handle);
    },
  });

  // Initial start -> returns 'push' -> schedules 60s safety timer (NOT 2s).
  scheduler.start();
  await waitFor(() => scheduled.length === 1, { label: 'push safety timer scheduled' });
  assert.equal(loadCalls, 1);
  assert.equal(scheduled[0].ms, DIRECTORY_PUSH_SAFETY_INTERVAL_MS);

  // Coalesce burst events while a load is in flight: 3 signals collapse to 1 follow-up run.
  gate = createDeferred();
  feedListener('changed');
  assert.equal(cleared.includes(scheduled[0].handle), true);
  feedListener('changed');
  feedListener('capabilities');
  assert.equal(loadCalls, 2);
  gate.resolve();
  gate = null;
  await waitFor(() => loadCalls === 3 && scheduled.length === 2, { label: 'coalesced follow-up run' });
  // Third outcome was 'poll' (e.g. downgraded to old Center/local) -> switches back to 2s interval.
  assert.equal(scheduled[1].ms, DIRECTORY_POLL_INTERVAL_MS);

  // Fire timer -> fourth outcome was 'error' -> keeps 2s retry interval.
  scheduled[1].fn();
  await waitFor(() => loadCalls === 4 && scheduled.length === 3, { label: 'error fallback interval' });
  assert.equal(scheduled[2].ms, DIRECTORY_POLL_INTERVAL_MS);

  // Fire timer -> fifth outcome is 'push' -> returns to 60s safety interval.
  scheduled[2].fn();
  await waitFor(() => loadCalls === 5 && scheduled.length === 4, { label: 'recovered push safety interval' });
  assert.equal(scheduled[3].ms, DIRECTORY_PUSH_SAFETY_INTERVAL_MS);

  scheduler.dispose();
  assert.equal(unsubscribed, true);
  assert.equal(cleared.includes(scheduled[3].handle), true);
  feedListener('changed');
  assert.equal(loadCalls, 5, 'disposed scheduler ignores late signals');

  // mergeBotDirectoryEntries: push mode does NOT resurrect deleted bots or revoked devices,
  // while keeping offline Center bots and transient probe-error entries; legacy mode keeps offline fallback.
  const prevBots = [
    { deviceId: 'dev-a', botId: 'b1', online: true },
    { deviceId: 'dev-a', botId: 'b-deleted', online: true },
    { deviceId: 'dev-revoked', botId: 'b-revoked', online: false },
    { deviceId: 'dev-err', botId: 'b-err', online: true },
  ];
  const mergedPush = mergeBotDirectoryEntries(prevBots, {
    changeFeed: 'push',
    devices: [
      { deviceId: 'dev-a', online: false },
      { deviceId: 'dev-err', online: true },
    ],
    bots: [{ deviceId: 'dev-a', botId: 'b1', online: false }],
    errors: [{ deviceId: 'dev-err' }],
  });
  assert.deepEqual(mergedPush, [
    { deviceId: 'dev-a', botId: 'b1', online: false },
    { deviceId: 'dev-err', botId: 'b-err', online: false },
  ]);

  const mergedLegacy = mergeBotDirectoryEntries(prevBots, {
    devices: [{ deviceId: 'dev-a', online: false }],
    bots: [],
    errors: [],
  });
  assert.deepEqual(
    mergedLegacy.map((b) => `${b.deviceId}:${b.botId}:${b.online}`),
    ['dev-a:b1:false', 'dev-a:b-deleted:false', 'dev-revoked:b-revoked:false', 'dev-err:b-err:false'],
  );
});

test('desktop Rust bridge, BotChats, shared Host.tsx and Android runtime preserve explicit whitelists and legacy fallback contracts', () => {
  const bridgeRs = fs.readFileSync(new URL('../../desktop/src-tauri/src/bridge.rs', import.meta.url), 'utf8');
  assert.match(bridgeRs, /\("bot-directory-changed",\s*"pibot:bot-directory-changed"\)/);
  assert.match(bridgeRs, /\("capabilities",\s*"pibot:center-capabilities"\)/);

  const botChatsTsx = fs.readFileSync(new URL('../../desktop/web/src/BotChats.tsx', import.meta.url), 'utf8');
  assert.match(botChatsTsx, /api\.botDirectoryChangeFeedAvailable/);
  assert.match(botChatsTsx, /createDesktopBotDirectoryChangeFeed/);
  assert.match(botChatsTsx, /createBotDirectorySyncScheduler/);
  assert.match(botChatsTsx, /mergeBotDirectoryEntries/);

  const hostTsx = fs.readFileSync(new URL('../src/Host.tsx', import.meta.url), 'utf8');
  assert.match(hostTsx, /api\?\.botDirectoryChangeFeedAvailable/);
  assert.match(hostTsx, /createDesktopBotDirectoryChangeFeed/);
  assert.match(hostTsx, /createBotDirectorySyncScheduler/);
  assert.match(hostTsx, /mergeBotDirectoryEntries/);

  const androidBridgeProtocolJs = fs.readFileSync(
    new URL('../../host-core/android-bridge-protocol.js', import.meta.url),
    'utf8',
  );
  assert.match(androidBridgeProtocolJs, /'bot_sync'/);
  assert.match(androidBridgeProtocolJs, /BRIDGE_CENTER_EVENTS/);
  assert.match(androidBridgeProtocolJs, /CENTER_BOT_DIRECTORY_CHANGED_EVENT/);
  assert.match(androidBridgeProtocolJs, /CENTER_HOST_CAPABILITIES_EVENT/);

  const androidRuntimeJs = fs.readFileSync(new URL('../../host-core/android-runtime.js', import.meta.url), 'utf8');
  assert.match(androidRuntimeJs, /BRIDGE_CENTER_EVENTS\.has\(event\.event\)/);
  assert.match(androidRuntimeJs, /encodeCenterEventFrame\(event\.event\)/);
});
