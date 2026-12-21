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

test('reading sync shares one persistent group across valid paired devices without toggles and rejects invalid auth', async t => {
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
  const sync = async (device, payload, status = 200) => {
    const res = await send('POST', '/api/host/reading-sync', host(device), payload, status);
    if (status === 200) assert.equal(res.headers['cache-control'], 'no-store');
    return res.json();
  };

  // Legacy per-device toggle API and metadata are removed.
  for (const url of ['/api/devices', '/api/devices?readingSync=1']) {
    const list = (await send('GET', url, owner)).json();
    assert.equal(list.length, 2);
    assert.ok(list.every(d => !('readingSyncEnabled' in d) && !('readingSyncCredentialVersion' in d)));
  }
  await send('PUT', `/api/devices/${a.deviceId}/reading-sync`, owner, { enabled: true, credentialVersion: 'v1' }, 404);

  // Unauthenticated, owner sessions (password or QR), OAuth tokens, bad tokens, and internal relay client cannot sync.
  const oauth = { authorization: `Bearer ${(await send('POST', '/api/oauth/token', host(a))).json().accessToken}` };
  const qr = (await send('POST', '/api/session/qr')).json();
  const qrNonce = JSON.parse(Buffer.from(qr.qrCode.split('.')[1], 'base64url')).s;
  await send('POST', '/api/oauth/qr-approve', oauth, { challengeId: qr.challengeId, qrNonce });
  const claimed = session(await send('POST', `/api/session/qr/${qr.challengeId}/claim`, owner, { browserSecret: qr.browserSecret }));
  const internal = { 'x-device-id': bridge.deviceId, authorization: `Bearer ${store.resolveCredential('center-internal-relay-client')}` };
  for (const headers of [
    {}, owner, claimed, oauth, { ...oauth, 'x-device-id': a.deviceId },
    { 'x-device-id': a.deviceId, authorization: 'Bearer invalid_device_token_123456' }, internal,
  ]) await send('POST', '/api/host/reading-sync', headers, { keys: [] }, 401);

  // Two paired devices sync immediately without any per-device toggle.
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
  assert.deepEqual(await sync(a, { ...write, groupId: 'old', keys: [x, y] }), initial);
  const currentPins = { revision: 1, keys: [y, x] };
  const groupsV1 = { ...botGroups, revision: 1 };
  assert.deepEqual(await sync(a, write), { enabled: true, groupId, positions: { [x]: 9, [y]: 7 }, pins: currentPins, botGroups: groupsV1 });
  assert.deepEqual(await sync(b, { keys: [x, y] }),
    { enabled: true, groupId, positions: { [x]: 9, [y]: 7 }, pins: currentPins, botGroups: groupsV1 });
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

  // Re-binding invalidates the old token while the new token keeps the same group and data.
  const rebound = await register(a.deviceId, true);
  await sync(a, { keys: [] }, 401);
  assert.deepEqual(await sync(rebound, { groupId, keys: [x, y] }),
    { enabled: true, groupId, positions: { [x]: 10, [y]: 7 }, pins: currentPins, botGroups: groupsV2 });

  // Revoking every device blocks their credentials without clearing persisted sync data.
  await send('DELETE', `/api/devices/${rebound.deviceId}`, owner, undefined, 204);
  await sync(rebound, { keys: [] }, 401);
  await send('DELETE', `/api/devices/${b.deviceId}`, owner, undefined, 204);
  await sync(b, { keys: [] }, 401);
  const c = await register('tablet');
  assert.deepEqual(await sync(c, { keys: [x, y] }),
    { enabled: true, groupId, positions: { [x]: 10, [y]: 7 }, pins: currentPins, botGroups: groupsV2 });
});

test('fresh store omits reading_sync_devices and legacy schema migrates empty or populated groups across restarts', t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'center-reading-sync-legacy-'));
  const encryptionKey = randomBytes(32);
  let store = openCenterStore({ dataRoot, encryptionKey });
  const closeStore = () => { store?.close(); store = null; };
  const reopen = () => { closeStore(); store = openCenterStore({ dataRoot, encryptionKey }); };
  const withDb = fn => {
    const db = new DatabaseSync(join(dataRoot, 'center.sqlite'));
    try { return fn(db); } finally { db.close(); }
  };
  const resetLegacySchema = (seed = () => {}) => withDb(db => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS reading_sync_devices (
        device_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, credential_version INTEGER NOT NULL
      );
      DROP TABLE reading_sync_group;
      CREATE TABLE reading_sync_group (
        id INTEGER PRIMARY KEY CHECK(id = 1), group_id TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0, pins TEXT NOT NULL DEFAULT '[]'
      );
    `);
    seed(db);
  });
  t.after(() => {
    closeStore();
    rmSync(dataRoot, { recursive: true, force: true });
  });

  // Fresh store does not create reading_sync_devices.
  closeStore();
  assert.equal(withDb(db => db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reading_sync_devices'`).get()), undefined);

  // Legacy DB with no group row initializes one on startup and keeps it across restarts.
  resetLegacySchema();
  reopen();
  const emptyMigrated = store.syncReading({ keys: [] });
  assert.ok(emptyMigrated.groupId);
  assert.deepEqual(emptyMigrated, { enabled: true, groupId: emptyMigrated.groupId, positions: {}, pins: { revision: 0, keys: [] }, botGroups: defaultBotGroups });
  reopen();
  assert.equal(store.syncReading({ keys: [] }).groupId, emptyMigrated.groupId);

  // Legacy DB with existing group/positions/pins migrates bot_groups, persists edits across restarts, and keeps reading_sync_devices.
  closeStore();
  const pinHash = hash('legacy-pin'), posHash = hash('legacy-pos');
  resetLegacySchema(db => {
    db.prepare('INSERT INTO reading_sync_devices (device_id, created_at, credential_version) VALUES (?, ?, ?)').run('laptop', '2026-01-01T00:00:00.000Z', 1);
    db.prepare('INSERT INTO reading_sync_group (id, group_id, revision, pins) VALUES (1, ?, 2, ?)').run('legacy-group', JSON.stringify([pinHash]));
    db.prepare('INSERT INTO reading_sync_positions (key, position) VALUES (?, ?)').run(posHash, 11);
  });
  reopen();
  assert.deepEqual(store.syncReading({ keys: [posHash] }), {
    enabled: true, groupId: 'legacy-group', positions: { [posHash]: 11 },
    pins: { revision: 2, keys: [pinHash] }, botGroups: defaultBotGroups,
  });
  const botGroups = { ...defaultBotGroups, groups: [{ id: 'custom-1', name: 'Work', keys: ['bot:laptop:a'] }, ...defaultBotGroups.groups] };
  store.syncReading({ groupId: 'legacy-group', keys: [], updates: [{ key: posHash, position: 12 }], botGroups });
  reopen();
  assert.deepEqual(store.syncReading({ keys: [posHash] }), {
    enabled: true, groupId: 'legacy-group', positions: { [posHash]: 12 },
    pins: { revision: 2, keys: [pinHash] }, botGroups: { ...botGroups, revision: 1 },
  });
  closeStore();
  assert.equal(withDb(db => db.prepare(`SELECT count(*) AS n FROM reading_sync_devices`).get().n), 1);
});
