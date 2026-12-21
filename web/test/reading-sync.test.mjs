import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { registerAuth } from '../../center-server/auth.js';
import { hashOwnerPassword } from '../../center-server/config.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerRoutes } from '../../center-server/routes.js';
import { errorStatus } from '../../center-server/server.js';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const session = res => ({ cookie: String(res.headers['set-cookie']).split(';')[0], 'x-csrf-token': res.json().csrfToken });
const host = device => ({ 'x-device-id': device.deviceId, authorization: `Bearer ${device.deviceToken}` });
const hash = key => createHash('sha256').update(key).digest('hex');
const defaultBotGroups = {
  revision: 0,
  groups: [{ id: 'ungrouped', name: '', keys: [] }, { id: 'inactive', name: '', keys: [] }],
  previous: {},
};

test('reading sync requires password-owner trust, merges positions and compares pin/group revisions within one credential-bound group', async t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'center-reading-sync-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({ dataRoot, store, relay: { getStatus: () => ({ onlineDeviceIds: [] }) } });
  const app = Fastify();
  let routes;
  t.after(async () => {
    routes?.close();
    await app.close();
    bridge.close();
    store.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  app.setErrorHandler((err, _req, reply) => reply.code(errorStatus[err.code] ?? err.statusCode ?? 500).send({ error: err.code }));
  const password = randomBytes(24).toString('base64url');
  await registerAuth(app, { ownerPasswordHash: hashOwnerPassword(password), sessionKey: randomBytes(32) });
  routes = registerRoutes(app, { store, bridge, packages: {}, execution: {}, oauth: {}, turns: {}, publicUrl: 'https://center.example.test' });
  const send = async (method, url, headers, payload, status = 200) => {
    const res = await app.inject({ method, url, headers, payload });
    assert.equal(res.statusCode, status, `${method} ${url}`);
    return res;
  };
  const guest = session(await send('GET', '/api/session'));
  const owner = session(await send('POST', '/api/session', guest, { password }));
  const register = async (deviceId, replaceExisting = false) => (await send('POST', '/api/devices', owner,
    { deviceId, replaceExisting, displayName: deviceId, platform: 'linux' }, replaceExisting ? 200 : 201)).json();
  const a = await register('laptop');
  const b = await register('phone');
  const devices = async headers => (await send('GET', '/api/devices?readingSync=1', headers)).json();
  const info = async device => (await devices(owner)).find(d => d.deviceId === device.deviceId);
  const grant = (device, enabled, credentialVersion, headers = owner, status = 200) =>
    send('PUT', `/api/devices/${device.deviceId}/reading-sync`, headers, { enabled, credentialVersion }, status);
  const sync = async (device, payload, status) => (await send('POST', '/api/host/reading-sync', host(device), payload, status)).json();
  const { readingSyncEnabled, readingSyncCredentialVersion: version } = await info(a);
  assert.equal(readingSyncEnabled, false);
  assert.equal(typeof version, 'string');
  await send('POST', '/api/host/reading-sync', owner, { keys: [] }, 401);
  await grant(a, true, version, host(a), 401);
  await grant(a, true, version, { cookie: owner.cookie }, 403);
  const oauth = { authorization: `Bearer ${(await send('POST', '/api/oauth/token', host(a))).json().accessToken}` };
  assert.ok((await devices(oauth)).every(d => !('readingSyncEnabled' in d) && !('readingSyncCredentialVersion' in d)));
  await grant(a, true, version, oauth, 403);
  await grant(a, true, version, { ...owner, ...oauth }, 403);
  const qr = (await send('POST', '/api/session/qr')).json();
  const qrNonce = JSON.parse(Buffer.from(qr.qrCode.split('.')[1], 'base64url')).s;
  await send('POST', '/api/oauth/qr-approve', oauth, { challengeId: qr.challengeId, qrNonce });
  const claimed = session(await send('POST', `/api/session/qr/${qr.challengeId}/claim`, owner, { browserSecret: qr.browserSecret }));
  await grant(a, true, version, claimed, 403);
  assert.deepEqual(await sync(a, { keys: [] }), { enabled: false });

  await grant(a, true, version);
  const x = hash('one'), y = hash('two');
  const updates = [{ key: x, position: 9 }, { key: x, position: 4 }, { key: y, position: 7 }];
  const pins = { revision: 0, keys: [y, x] };
  const botGroups = {
    revision: 0,
    groups: [
      { id: 'custom-1', name: 'Work', keys: ['bot:laptop:helper'] },
      { id: 'ungrouped', name: '', keys: ['bot:laptop:other'] },
      { id: 'inactive', name: '', keys: ['bot:phone:idle'] },
    ],
    previous: { 'bot:phone:idle': { id: 'custom-1', index: 1 } },
  };
  const initial = await sync(a, { keys: [x], updates, pins, botGroups });
  const { groupId } = initial;
  assert.ok(groupId);
  assert.deepEqual(initial, { enabled: true, groupId, positions: {}, pins: { revision: 0, keys: [] }, botGroups: defaultBotGroups });
  const write = { groupId, keys: [], updates, pins, botGroups };
  for (const invalid of [
    { text: 'not allowed' }, { keys: [x.toUpperCase()] }, { keys: Array(257).fill(x) },
    { updates: [{ key: x, position: 0 }] }, { updates: [{ key: x, position: 1, text: 'not allowed' }] },
    { pins: { revision: 0, keys: [x, x] } },
    { botGroups: { ...botGroups, extra: 1 } },
    { botGroups: { revision: 0, groups: [{ id: 'ungrouped', name: '', keys: ['room:one'] }, { id: 'inactive', name: '', keys: [] }], previous: {} } },
  ]) await sync(a, { ...write, ...invalid }, 400);
  assert.deepEqual(await sync(b, write), { enabled: false });
  assert.deepEqual(await sync(a, { ...write, groupId: 'old', keys: [x, y] }), initial);
  const currentPins = { revision: 1, keys: [y, x] };
  const groupsV1 = { ...botGroups, revision: 1 };
  assert.deepEqual(await sync(a, write), { enabled: true, groupId, positions: { [x]: 9, [y]: 7 }, pins: currentPins, botGroups: groupsV1 });
  const phoneVersion = (await info(b)).readingSyncCredentialVersion;
  await grant(b, true, phoneVersion);
  assert.deepEqual(await sync(b, { groupId, keys: [x], updates: [{ key: x, position: 5 }], pins: { revision: 0, keys: [] }, botGroups: defaultBotGroups }),
    { enabled: true, groupId, positions: { [x]: 9 }, pins: currentPins, botGroups: groupsV1 });
  const groupsV2 = {
    revision: 2,
    groups: [{ id: 'custom-1', name: 'Ops', keys: ['bot:laptop:helper'] }, { id: 'ungrouped', name: '', keys: [] }, { id: 'inactive', name: '', keys: [] }],
    previous: {},
  };
  assert.deepEqual(await sync(b, { groupId, keys: [], updates: [{ key: x, position: 10 }], pins: { revision: 0, keys: [] }, botGroups: { ...groupsV2, revision: 1 } }),
    { enabled: true, groupId, positions: { [x]: 10 }, pins: currentPins, botGroups: groupsV2 });
  assert.deepEqual(await sync(a, { groupId, keys: [x] }),
    { enabled: true, groupId, positions: { [x]: 10 }, pins: currentPins, botGroups: groupsV2 });
  await grant(b, false, phoneVersion);
  assert.deepEqual(await sync(b, { keys: [x] }), { enabled: false });
  const rebound = await register(a.deviceId, true);
  await sync(a, { keys: [] }, 401);
  assert.deepEqual(await sync(rebound, write), { enabled: false });
  await grant(rebound, true, version, owner, 409);
  await grant(rebound, true, (await info(rebound)).readingSyncCredentialVersion);
  const fresh = await sync(rebound, { ...write, keys: [x, y] });
  assert.notEqual(fresh.groupId, groupId);
  assert.deepEqual(fresh, { ...initial, groupId: fresh.groupId });
  await send('DELETE', `/api/devices/${rebound.deviceId}`, owner, undefined, 204);
  await sync(rebound, { keys: [] }, 401);
  await grant(b, true, phoneVersion);
  assert.notEqual((await sync(b, { keys: [] })).groupId, fresh.groupId);
});

test('legacy reading_sync_group without bot_groups column migrates while preserving positions and pins', t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'center-reading-sync-legacy-'));
  const encryptionKey = randomBytes(32);
  let store = openCenterStore({ dataRoot, encryptionKey });
  t.after(() => {
    store?.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  store.close();
  store = null;

  const device = { deviceId: 'laptop', createdAt: '2026-01-01T00:00:00.000Z', credentialVersion: 1, revokedAt: null };
  const pinHash = hash('legacy-pin'), posHash = hash('legacy-pos');
  const db = new DatabaseSync(join(dataRoot, 'center.sqlite'));
  db.exec(`
    DROP TABLE reading_sync_group;
    CREATE TABLE reading_sync_group (
      id INTEGER PRIMARY KEY CHECK(id = 1), group_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0, pins TEXT NOT NULL DEFAULT '[]'
    );
  `);
  db.prepare('INSERT INTO reading_sync_devices (device_id, created_at, credential_version) VALUES (?, ?, ?)').run(device.deviceId, device.createdAt, device.credentialVersion);
  db.prepare('INSERT INTO reading_sync_group (id, group_id, revision, pins) VALUES (1, ?, 2, ?)').run('legacy-group', JSON.stringify([pinHash]));
  db.prepare('INSERT INTO reading_sync_positions (key, position) VALUES (?, ?)').run(posHash, 11);
  db.close();

  store = openCenterStore({ dataRoot, encryptionKey });
  assert.deepEqual(store.syncReading(device, { keys: [posHash] }), {
    enabled: true, groupId: 'legacy-group', positions: { [posHash]: 11 },
    pins: { revision: 2, keys: [pinHash] }, botGroups: defaultBotGroups,
  });

  const botGroups = { ...defaultBotGroups, groups: [
    { id: 'custom-1', name: 'Work', keys: ['bot:laptop:a'] }, ...defaultBotGroups.groups,
  ] };
  store.syncReading(device, { groupId: 'legacy-group', keys: [], updates: [{ key: posHash, position: 12 }], botGroups });
  store.close();
  store = openCenterStore({ dataRoot, encryptionKey });
  const restored = store.syncReading(device, { keys: [posHash] });
  assert.equal(restored.positions[posHash], 12);
  assert.deepEqual(restored.botGroups, { ...botGroups, revision: 1 });
});
