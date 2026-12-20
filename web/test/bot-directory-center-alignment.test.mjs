import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerAuth } from '../../center-server/auth.js';
import { registerRoutes } from '../../center-server/routes.js';
import { errorStatus } from '../../center-server/server.js';
import { collectBotDirectory } from '../../host-core/bot-directory.js';
import { createControlClient } from '../../host-core/control-client.js';
import { openControlServer } from '../../host-core/control-server.js';
import { hostDevicePlatform } from '../../host-core/device-metadata.js';
import { openDeviceLink } from '../../host-core/device-link.js';
import { openDesktopClient } from '../../host-core/desktop-client.js';
import { openRelayRegistry } from '../../host-core/relay-registry.js';
import { openRelayServer } from '../../host-core/relay-server.js';
import { openRemoteControl } from '../../host-core/remote-control-client.js';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const PASSWORD = 'owner-password-for-directory-alignment-tests';
const PUBLIC_URL = 'https://center.example.test';

function ownerPasswordHash(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
}

function removeDirSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

test('center-connected bot_directory excludes internal relay client, keeps offline devices/bots, and preserves center metadata on local host switch', { timeout: 20_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-bot-dir-center-'));
  const centerDataRoot = path.join(root, 'center');
  const hostDataRoot = path.join(root, 'host');
  const clientDataRoot = path.join(root, 'client');
  fs.mkdirSync(centerDataRoot, { recursive: true });
  fs.mkdirSync(hostDataRoot, { recursive: true });
  fs.mkdirSync(clientDataRoot, { recursive: true });

  let store;
  let relay;
  let bridge;
  let app;
  let routes;
  let control;
  let link;
  let desktop;
  let centerUrl = PUBLIC_URL;

  try {
    store = openCenterStore({ dataRoot: centerDataRoot, encryptionKey: randomBytes(32) });
    relay = await openRelayServer({ dataRoot: centerDataRoot, port: 0 });
    bridge = openHostBridge({ dataRoot: centerDataRoot, store, relay });
    assert.match(bridge.deviceId, /^center-/);

    const controlToken = randomBytes(32).toString('base64url');
    control = await openControlServer({
      dataRoot: hostDataRoot,
      token: controlToken,
      port: 0,
      deferResume: true,
      nativeBridge: async () => ({}),
      getServiceStatus: () => ({ center: { state: 'ready', centerUrl } }),
      centerRuntime: {
        snapshot: { protocol: 1 },
        centerUrl: PUBLIC_URL,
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
    const liveBot = await localControl.createBot({
      requestId: 'req-live-helper',
      role: 'Live Helper',
      cwd: hostDataRoot,
    });

    const hostToken = randomBytes(32).toString('base64url');
    const desktopDeviceId = 'dev-desktop-viewer';
    const desktopToken = randomBytes(32).toString('base64url');
    const offlineAndroidId = 'dev-offline-android';
    const offlineHistoryId = 'dev-offline-history';

    bridge.registry.register({ deviceId: control.deviceId, token: hostToken, displayName: 'Online Workstation' });
    bridge.registry.updateMetadata(control.deviceId, { platform: hostDevicePlatform() });
    bridge.registry.register({ deviceId: desktopDeviceId, token: desktopToken, displayName: 'Desktop Viewer' });
    bridge.registry.updateMetadata(desktopDeviceId, { platform: 'windows' });
    bridge.registry.register({
      deviceId: offlineAndroidId,
      token: randomBytes(32).toString('base64url'),
      displayName: 'Offline Android',
    });
    bridge.registry.updateMetadata(offlineAndroidId, { platform: 'android' });
    bridge.registry.register({
      deviceId: offlineHistoryId,
      token: randomBytes(32).toString('base64url'),
      displayName: 'Archived Laptop',
    });
    bridge.registry.updateMetadata(offlineHistoryId, { platform: 'macos' });

    const centerCwd = path.join(hostDataRoot, 'center-cwd');
    store.replaceDeviceBots(control.deviceId, [
      {
        deviceId: control.deviceId,
        botId: liveBot.botId,
        name: 'Live Helper',
        isPrimary: true,
        deviceName: 'Online Workstation',
        platform: hostDevicePlatform(),
      },
    ]);
    store.putBotCwd(control.deviceId, liveBot.botId, 0, centerCwd);

    store.replaceDeviceBots(offlineHistoryId, [
      {
        deviceId: offlineHistoryId,
        botId: 'bot-history-1',
        name: 'History Bot',
        description: 'Cached offline bot',
        isPrimary: true,
        createdAt: '2026-10-28T09:00:00.000Z',
        lastActivityAt: '2026-10-28T10:00:00.000Z',
        lastPreview: 'Last saved message',
        archivedAt: null,
        deviceName: 'Archived Laptop',
        platform: 'macos',
      },
    ]);

    app = Fastify({ logger: false });
    app.setErrorHandler((error, _req, reply) => {
      let code = error.code;
      if (code === 'FST_CSRF_INVALID_TOKEN' || code === 'FST_CSRF_MISSING_SECRET') code = 'CSRF_INVALID';
      else if (error.statusCode === 429) code = 'RATE_LIMITED';
      else if (error.statusCode === 400 && !errorStatus[code]) code = 'INVALID_ARGUMENT';
      if (!errorStatus[code]) code = 'INTERNAL_ERROR';
      reply.code(errorStatus[code] || 500).send({ error: { code } });
    });
    await registerAuth(app, { sessionKey: randomBytes(32), ownerPasswordHash: ownerPasswordHash(PASSWORD) });
    routes = registerRoutes(app, {
      store,
      packages: {},
      bridge,
      execution: {},
      oauth: {},
      linkUrl: relay.url,
      turns: {},
      catalog: { status: () => ({ source: 'test' }) },
      publicUrl: PUBLIC_URL,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    centerUrl = `http://127.0.0.1:${app.server.address().port}`;

    link = await openDeviceLink({
      dataRoot: hostDataRoot,
      url: relay.url,
      token: hostToken,
      control: { url: control.url, token: controlToken },
    });
    const until = AbortSignal.timeout(5000);
    while (link.getStatus().phase !== 'online' || !relay.getStatus().onlineDeviceIds.includes(control.deviceId)) {
      await delay(20, undefined, { signal: until });
    }

    desktop = openDesktopClient({ dataRoot: clientDataRoot, persistCenterCredentials: false });
    const connected = await desktop.request('center_connect', {
      url: centerUrl,
      deviceId: desktopDeviceId,
      deviceToken: desktopToken,
    });
    assert.equal(connected.state, 'ready');

    const sync = input => desktop.request('center_reading_sync', input);
    assert.deepEqual(await sync({ keys: [] }), { enabled: false });
    store.setReadingSyncEnabled(bridge.registry.get(desktopDeviceId), true);
    const { groupId } = await sync({ keys: [] });
    const key = 'f'.repeat(64);
    const acknowledged = await sync({ groupId, keys: [key], updates: [{ key, position: 42 }] });
    assert.equal(acknowledged.positions[key], 42);
    const botGroups = {
      revision: 0,
      groups: [{ id: 'custom-1', name: 'Work', keys: ['bot:d:b'] }, { id: 'ungrouped', name: '', keys: [] }, { id: 'inactive', name: '', keys: [] }],
      previous: {},
    };
    assert.equal((await sync({ groupId, keys: [], botGroups })).botGroups.revision, 1);
    await assert.rejects(sync({ groupId, keys: [], text: 'not a cursor' }), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(sync({ groupId, keys: [], botGroups: { ...botGroups, extra: 1 } }), { code: 'INVALID_ARGUMENT' });

    // Confirm raw relay devices-list includes center's internal relay client.
    const rawRelayDevices = await desktop.request('devices', { limit: 200 });
    assert.equal(rawRelayDevices.items.some((d) => d.deviceId === bridge.deviceId), true);

    // Center-connected bot_directory aligns strictly with center's bound devices.
    const directory = await desktop.request('bot_directory', {});
    assert.deepEqual(directory.errors, []);
    assert.equal(directory.devices.some((d) => d.deviceId === bridge.deviceId), false);
    assert.deepEqual(
      directory.devices.map((d) => d.deviceId).sort(),
      [control.deviceId, desktopDeviceId, offlineAndroidId, offlineHistoryId].sort(),
    );

    const onlineDevice = directory.devices.find((d) => d.deviceId === control.deviceId);
    assert.deepEqual(onlineDevice, {
      deviceId: control.deviceId,
      displayName: 'Online Workstation',
      platform: hostDevicePlatform(),
      online: true,
      controlProtocol: 2,
      scopeProtocol: 1,
    });
    assert.equal('oauthAdminEnabled' in onlineDevice, false);

    // Ordinary offline Android with zero bots remains visible.
    const androidDevice = directory.devices.find((d) => d.deviceId === offlineAndroidId);
    assert.deepEqual(androidDevice, {
      deviceId: offlineAndroidId,
      displayName: 'Offline Android',
      platform: 'android',
      online: false,
      controlProtocol: 0,
      scopeProtocol: 0,
    });

    // Offline host with cached historical bot stays visible and its offline bot remains accessible.
    const historyDevice = directory.devices.find((d) => d.deviceId === offlineHistoryId);
    assert.deepEqual(historyDevice, {
      deviceId: offlineHistoryId,
      displayName: 'Archived Laptop',
      platform: 'macos',
      online: false,
      controlProtocol: 0,
      scopeProtocol: 0,
    });

    const cachedBot = directory.bots.find((b) => b.deviceId === offlineHistoryId && b.botId === 'bot-history-1');
    assert.ok(cachedBot, 'Expected offline cached bot to remain accessible in bot_directory');
    assert.equal(cachedBot.role, 'History Bot');
    assert.equal(cachedBot.deviceName, 'Archived Laptop');
    assert.equal(cachedBot.online, false);

    const fetchedLiveBot = directory.bots.find((b) => b.deviceId === control.deviceId && b.botId === liveBot.botId);
    assert.ok(fetchedLiveBot, 'Expected online live bot in bot_directory');
    assert.equal(fetchedLiveBot.role, 'Live Helper');
    assert.equal(fetchedLiveBot.deviceName, 'Online Workstation');
    assert.equal(fetchedLiveBot.online, true);
    assert.equal(fetchedLiveBot.cwd, centerCwd);
    assert.equal(fetchedLiveBot.cwdRevision, 1);

    // Switching transport to the paired local Host while center stays ready must keep
    // local device scope (not replaced by center's full device list) AND still merge center bot metadata.
    await desktop.request('connect', {
      connection: { kind: 'local', url: control.url, token: controlToken },
    });
    await assert.rejects(sync({ groupId, keys: [key] }), { code: 'NOT_CONNECTED', outcome: 'not-sent' });
    // A ready Center owns settings even when the selected Host is local.
    await assert.rejects(desktop.request('settings_set', { targetDeviceId: control.deviceId }), {
      code: 'NOT_CONNECTED', outcome: 'not-sent', message: 'settings are managed by the center',
    });
    const localDirectory = await desktop.request('bot_directory', {});
    assert.deepEqual(localDirectory.errors, []);
    assert.deepEqual(localDirectory.devices.map((d) => d.deviceId), [control.deviceId]);
    const localLiveBot = localDirectory.bots.find((b) => b.deviceId === control.deviceId && b.botId === liveBot.botId);
    assert.ok(localLiveBot, 'Expected local host bot in local bot_directory');
    assert.equal(localLiveBot.cwd, centerCwd);
    assert.equal(localLiveBot.cwdRevision, 1);
  } finally {
    await desktop?.close().catch(() => {});
    await link?.close().catch(() => {});
    routes?.close?.();
    app?.server?.closeAllConnections?.();
    await app?.close().catch(() => {});
    await relay?.close().catch(() => {});
    bridge?.close?.();
    await control?.close().catch(() => {});
    store?.close?.();
    removeDirSafe(root);
  }
});

test('standalone relay, legacy center without devices snapshot, and center snapshot edge cases preserve expected directory contract', { timeout: 15_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-bot-dir-fallback-'));
  const relayRoot = path.join(root, 'relay');
  const clientDataRoot = path.join(root, 'client');
  fs.mkdirSync(relayRoot, { recursive: true });
  fs.mkdirSync(clientDataRoot, { recursive: true });

  const viewerCred = { deviceId: 'dev-standalone-viewer', token: randomBytes(32).toString('base64url') };
  const prefixedPeer = { deviceId: 'center-standalone-peer', token: randomBytes(32).toString('base64url') };
  const offlineAndroid = { deviceId: 'dev-standalone-android', token: randomBytes(32).toString('base64url') };
  const fallbackNamePeer = { deviceId: 'dev-fallback-name', token: randomBytes(32).toString('base64url') };

  const reg = openRelayRegistry({ dataRoot: relayRoot });
  try {
    reg.register({ ...viewerCred, displayName: 'Viewer' });
    reg.register({ ...prefixedPeer, displayName: 'Prefixed Peer' });
    reg.register({ ...offlineAndroid, displayName: 'Android Peer' });
    reg.updateMetadata(offlineAndroid.deviceId, { platform: 'android' });
    reg.register(fallbackNamePeer);
  } finally {
    reg.close();
  }

  let relay;
  let remote;
  let server;
  let desktop;
  const sseStreams = [];
  let botSyncPayload = { epoch: 'legacy-epoch', seq: 0, mode: 'snapshot', bots: [] };

  try {
    relay = await openRelayServer({ dataRoot: relayRoot, port: 0 });

    // 1. Standalone relay (no center): keeps every active relay peer without prefix/name filtering.
    remote = await openRemoteControl({ url: relay.url, ...viewerCred });
    const standalone = await collectBotDirectory({
      listDevices: (options) => remote.listDevices(options),
      listBots: async () => [],
    });
    const allRelayIds = [
      viewerCred.deviceId,
      prefixedPeer.deviceId,
      offlineAndroid.deviceId,
      fallbackNamePeer.deviceId,
    ].sort();
    assert.deepEqual(standalone.devices.map((d) => d.deviceId).sort(), allRelayIds);

    server = http.createServer((req, res) => {
      if (req.url === '/api/host/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        res.write('event: heartbeat\ndata: {}\n\n');
        sseStreams.push(res);
        return;
      }
      if (req.url === '/api/host/connection') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ linkUrl: relay.url }));
        return;
      }
      if (req.url === '/api/host/bot-directory') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(botSyncPayload));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const centerUrl = `http://127.0.0.1:${server.address().port}`;

    desktop = openDesktopClient({ dataRoot: clientDataRoot, persistCenterCredentials: false });
    const connected = await desktop.request('center_connect', {
      url: centerUrl,
      deviceId: viewerCred.deviceId,
      deviceToken: viewerCred.token,
    });
    assert.equal(connected.state, 'ready');

    // 2. Legacy center without devices array keeps relay devices unchanged.
    const legacyDir = await desktop.request('bot_directory', {});
    assert.deepEqual(legacyDir.devices.map((d) => d.deviceId).sort(), allRelayIds);

    // 3. Authoritative center snapshot aligns strictly by membership, merges names/platforms,
    //    omits oauthAdminEnabled, and keeps center-only offline devices + cached bots.
    botSyncPayload = {
      epoch: 'aligned-epoch',
      seq: 2,
      mode: 'snapshot',
      devices: [
        { deviceId: viewerCred.deviceId, name: 'Viewer', online: false, oauthAdminEnabled: true },
        { deviceId: offlineAndroid.deviceId, name: offlineAndroid.deviceId, platform: 'android', online: false, oauthAdminEnabled: false },
        { deviceId: fallbackNamePeer.deviceId, name: 'Named By Center', platform: 'linux', online: false },
        { deviceId: 'dev-center-only', name: 'Center Only Device', platform: 'macos', online: true },
      ],
      bots: [
        {
          deviceId: 'dev-center-only',
          botId: 'bot-center-only',
          name: 'Pending Sync Bot',
          isPrimary: true,
          deviceName: 'Center Only Device',
          platform: 'macos',
        },
      ],
    };
    const alignedDir = await desktop.request('bot_directory', {});
    assert.deepEqual(
      alignedDir.devices.map((d) => d.deviceId),
      [viewerCred.deviceId, offlineAndroid.deviceId, fallbackNamePeer.deviceId, 'dev-center-only'],
    );
    assert.equal('oauthAdminEnabled' in alignedDir.devices[0], false);
    assert.equal(alignedDir.devices[1].displayName, 'Android Peer');
    assert.equal(alignedDir.devices[2].displayName, 'Named By Center');
    assert.equal(alignedDir.devices[2].platform, 'linux');
    assert.deepEqual(alignedDir.devices[3], {
      deviceId: 'dev-center-only',
      displayName: 'Center Only Device',
      platform: 'macos',
      online: false,
      controlProtocol: 0,
      scopeProtocol: 0,
    });
    const centerOnlyBot = alignedDir.bots.find((b) => b.deviceId === 'dev-center-only' && b.botId === 'bot-center-only');
    assert.ok(centerOnlyBot);
    assert.equal(centerOnlyBot.online, false);

    // 4. Non-snapshot (diff) response does not overwrite the relay device list.
    botSyncPayload = { epoch: 'aligned-epoch', seq: 2, mode: 'diff', devices: [], events: [] };
    const diffDir = await desktop.request('bot_directory', {});
    assert.deepEqual(diffDir.devices.map((d) => d.deviceId).sort(), allRelayIds);
  } finally {
    await desktop?.close().catch(() => {});
    for (const stream of sseStreams) {
      try { stream.destroy(); } catch { /* ignore */ }
    }
    remote?.close?.();
    server?.closeAllConnections?.();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await relay?.close().catch(() => {});
    removeDirSafe(root);
  }
});
