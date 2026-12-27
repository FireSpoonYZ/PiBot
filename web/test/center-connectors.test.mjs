import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerAuth } from '../../center-server/auth.js';
import { hashOwnerPassword } from '../../center-server/config.js';
import { connectorRecord, openAmapConfig } from '../../center-server/connectors.js';
import { openMijia } from '../../center-server/mijia/index.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { openOperations } from '../../center-server/operations/index.js';
import { OPERATION_ERROR_STATUS } from '../../center-server/operations/errors.js';
import { registerRoutes } from '../../center-server/routes.js';
import { createOperationInstaller } from '../../host-core/operation-tools.js';
import { connectCenter } from '../../host-core/center-client.js';
import { createRegistry } from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const token = () => randomBytes(32).toString('base64url');
const cookie = response => String(response.headers['set-cookie']).split(';')[0];

test('connector settings require interactive admin auth, isolate credentials, and invalidate stale snapshots', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'center-connectors-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({ dataRoot, store, relay: { getStatus: () => ({ onlineDeviceIds: [] }) } });
  const app = Fastify();
  let routes;
  try {
    const password = token();
    const amapConfig = openAmapConfig(store);
    const resets = [];
    let decisions = 0, shared = false;
    const amap = { reset(scope) { resets.push(scope); }, decision() { decisions++; return { status: 'rejected' }; } };
    const mijia = { enabled: () => shared, homes: () => ['shared'], status: () => ({ state: 'disconnected' }) };
    app.setErrorHandler((err, _req, reply) => reply.code(OPERATION_ERROR_STATUS[err.code] ?? err.statusCode ?? 500).send({ code: err.code }));
    await registerAuth(app, { ownerPasswordHash: hashOwnerPassword(password), sessionKey: randomBytes(32) });
    routes = registerRoutes(app, { store, bridge, linkUrl: 'wss://center.example.test/v1/link', packages: {},
      execution: {}, oauth: {}, turns: {}, createOperations: openOperations, connectors: { amapConfig, amap, mijia } });
    const deviceId = 'test-device', botId = 'test-bot', deviceToken = token();
    bridge.registry.register({ deviceId, token: deviceToken });
    store.replaceDeviceBots(deviceId, [{ deviceId, botId, name: 'Test' }]);
    const host = { authorization: `Bearer ${deviceToken}`, 'x-device-id': deviceId };
    const snapshot = headers => app.inject({ method: 'GET', url: '/api/host/snapshot', headers: { ...host, ...headers } });
    const before = await snapshot();
    assert.deepEqual(before.json().connectorTools, { amap: false, taxi: false, mijia: false });
    const request = (method, path, headers, payload) => app.inject({ method, url: `/api/connectors/${path}`, headers, payload });
    const key = randomBytes(16).toString('hex');
    const first = { revision: null, key, mapEnabled: false, taxiEnabled: false };
    for (const headers of [{}, host, { authorization: `Bearer ${token()}` }]) {
      assert.equal((await request('PUT', 'amap', headers, first)).statusCode, 401);
      assert.equal((await request('POST', 'mijia/login', headers, { revision: null })).statusCode, 401);
    }
    const initial = await app.inject('/api/session');
    const login = await app.inject({ method: 'POST', url: '/api/session', payload: { password },
      headers: { cookie: cookie(initial), 'x-csrf-token': initial.json().csrfToken } });
    const owner = { cookie: cookie(login), 'x-csrf-token': login.json().csrfToken };
    assert.equal((await request('PUT', 'amap', { cookie: owner.cookie }, first)).statusCode, 403);
    assert.equal((await request('PUT', 'amap', owner, { ...first, url: 'https://other.invalid' })).statusCode, 400);
    const saved = await request('PUT', 'amap', owner, first);
    assert.deepEqual(saved.json(), { revision: 0, configured: true, mapEnabled: false, taxiEnabled: false });
    assert.equal((await request('PUT', 'amap', owner, first)).statusCode, 409);
    assert.throws(() => amapConfig.requireKey('map'), { code: 'FORBIDDEN' });
    const auth = await app.inject({ method: 'POST', url: '/api/oauth/token', headers: host, payload: {} });
    const admin = { authorization: `Bearer ${auth.json().accessToken}` };
    assert.equal((await request('PUT', 'amap', admin, { revision: 0, mapEnabled: false, taxiEnabled: true })).statusCode, 200);
    assert.equal(amapConfig.requireKey('taxi'), key);
    assert.throws(() => amapConfig.requireKey('map'), { code: 'FORBIDDEN' });
    assert.equal((await request('POST', 'amap/decision', owner, { id: 'one', approve: false, price: 0 })).statusCode, 400);
    assert.equal((await request('POST', 'amap/decision', owner, { id: 'one', approve: false })).statusCode, 200);
    assert.equal(decisions, 1);
    const record = connectorRecord(store, 'mijia');
    assert.equal(record.write(null, null), 0);
    const secret = token();
    assert.equal(record.write(0, { secret }), 1);
    assert.deepEqual(record.read(), { revision: 1, value: { secret } });
    for (const name of ['amap', 'mijia']) {
      const meta = await app.inject({ method: 'GET', url: `/api/credentials/center-internal-connector-${name}`, headers: owner });
      assert.equal(meta.statusCode, 403);
    }
    const after = await snapshot({ 'if-none-match': before.headers.etag });
    assert.equal(after.statusCode, 200);
    assert.deepEqual(after.json().connectorTools, { amap: false, taxi: true, mijia: false });
    assert.ok(!after.body.includes(key) && !after.body.includes(secret));
    const actor = { kind: 'oauth', clientId: 'test', scopes: ['pibot:mijia:read'] };
    const bot = { kind: 'bot', botId, deviceId };
    const { operations } = routes;
    assert.deepEqual(operations.list(actor), []);
    assert.ok(operations.list(bot).some(op => op.domain === 'taxi'));
    shared = true;
    for (const caller of [actor, bot]) assert.deepEqual(await operations.call(caller, 'mijia_homes_list', {}), ['shared']);
    await assert.rejects(operations.call(actor, 'mijia_device_control', {}), { code: 'FORBIDDEN' });
    await assert.rejects(operations.call(bot, 'mijia_login', {}), { code: 'FORBIDDEN' });
    shared = false;
    await assert.rejects(operations.call(bot, 'mijia_homes_list', {}), { code: 'FORBIDDEN' });
    const centerUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = await connectCenter({ centerUrl, deviceId, deviceToken });
    try {
      const removed = await client.adminRequest('/api/connectors/amap', { method: 'DELETE', body: { revision: 1 } });
      assert.equal(removed.configured, false);
      assert.equal(removed.revision, 2);
    } finally { await client.close(); }
    assert.deepEqual(resets, ['all']);
    assert.ok(!operations.list(bot).some(op => op.domain === 'taxi'));
    assert.throws(() => amapConfig.requireKey('taxi'), { code: 'FORBIDDEN' });
  } finally {
    routes?.close();
    await app.close();
    await bridge.close();
    store.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('amap settings scope resets by change, preserve taxi state on map-only or idempotent saves, and keep revision/validation/auth checks', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'center-connectors-amap-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({ dataRoot, store, relay: { getStatus: () => ({ onlineDeviceIds: [] }) } });
  const app = Fastify();
  let routes;
  try {
    const password = token();
    const amapConfig = openAmapConfig(store);
    const resets = [];
    const pendingQueries = [];
    const amap = {
      reset(scope) { resets.push(scope); },
      pending(filter) { pendingQueries.push(filter); return { pending: { id: 'dec-1', proposalId: filter.proposalId ?? 'prop-1' } }; },
      decision() { return { status: 'rejected', pending: null }; },
    };
    const mijia = { enabled: () => false, status: () => ({ state: 'disconnected' }) };
    app.setErrorHandler((err, _req, reply) => reply.code(OPERATION_ERROR_STATUS[err.code] ?? err.statusCode ?? 500).send({ code: err.code }));
    await registerAuth(app, { ownerPasswordHash: hashOwnerPassword(password), sessionKey: randomBytes(32) });
    routes = registerRoutes(app, { store, bridge, linkUrl: 'wss://center.example.test/v1/link', packages: {},
      execution: {}, oauth: {}, turns: {}, createOperations: openOperations, connectors: { amapConfig, amap, mijia } });
    const deviceId = 'test-device', deviceToken = token();
    bridge.registry.register({ deviceId, token: deviceToken });
    const host = { authorization: `Bearer ${deviceToken}`, 'x-device-id': deviceId };
    const snapshot = headers => app.inject({ method: 'GET', url: '/api/host/snapshot', headers: { ...host, ...headers } });
    const request = (method, headers, payload) => app.inject({ method, url: '/api/connectors/amap', headers, payload });
    const pending = (headers, query = '') => app.inject({ method: 'GET', url: `/api/connectors/amap/pending${query}`, headers });
    const decide = (headers, payload) => app.inject({ method: 'POST', url: '/api/connectors/amap/decision', headers, payload });
    const initial = await app.inject('/api/session');
    const login = await app.inject({ method: 'POST', url: '/api/session', payload: { password },
      headers: { cookie: cookie(initial), 'x-csrf-token': initial.json().csrfToken } });
    const owner = { cookie: cookie(login), 'x-csrf-token': login.json().csrfToken };
    const key1 = 'a'.repeat(32), key2 = 'b'.repeat(32);

    assert.equal((await request('GET', {})).statusCode, 401);
    assert.equal((await request('GET', host)).statusCode, 401);
    assert.equal((await pending({}, '?proposalId=prop-1')).statusCode, 401);
    assert.equal((await pending(host, '?proposalId=prop-1')).statusCode, 401);
    assert.equal((await request('DELETE', { cookie: owner.cookie }, { revision: null })).statusCode, 403);
    assert.deepEqual((await request('GET', owner)).json(), { revision: null, configured: false, mapEnabled: false, taxiEnabled: false });

    // Authenticated pending reads return 200 { pending: null } when taxi is disabled or query is omitted, never 403.
    const disabledPending = await pending(owner, '?deviceId=d1&botId=b1&conversationId=c1');
    assert.equal(disabledPending.statusCode, 200);
    assert.deepEqual(disabledPending.json(), { pending: null });
    assert.equal((await pending(owner, '?deviceId=d1&botId=b1')).statusCode, 400);
    assert.equal((await decide(owner, { id: 'dec-1', approve: false })).statusCode, 403);
    assert.deepEqual(pendingQueries, []);

    const created = await request('PUT', owner, { revision: null, key: key1, mapEnabled: false, taxiEnabled: true });
    assert.equal(created.statusCode, 200);
    assert.deepEqual(created.json(), { revision: 0, configured: true, mapEnabled: false, taxiEnabled: true });
    assert.deepEqual(resets, []);
    const snap0 = await snapshot();
    assert.deepEqual(snap0.json().connectorTools, { amap: false, taxi: true, mijia: false });

    // Idempotent saves (with or without explicit identical key) keep revision and never reset.
    const sameNoKey = await request('PUT', owner, { revision: 0, mapEnabled: false, taxiEnabled: true });
    assert.equal(sameNoKey.statusCode, 200);
    assert.deepEqual(sameNoKey.json(), { revision: 0, configured: true, mapEnabled: false, taxiEnabled: true });
    const sameKey = await request('PUT', owner, { revision: 0, key: key1, mapEnabled: false, taxiEnabled: true });
    assert.equal(sameKey.statusCode, 200);
    assert.deepEqual(sameKey.json(), { revision: 0, configured: true, mapEnabled: false, taxiEnabled: true });
    assert.deepEqual(resets, []);
    assert.equal((await snapshot({ 'if-none-match': snap0.headers.etag })).statusCode, 304);

    // Revision conflict and validation still apply on idempotent or invalid payloads.
    assert.equal((await request('PUT', owner, { revision: null, mapEnabled: false, taxiEnabled: true })).statusCode, 409);
    assert.equal((await request('PUT', owner, { revision: 0, key: 'short', mapEnabled: false, taxiEnabled: true })).statusCode, 400);
    assert.equal((await request('PUT', owner, { revision: 0, key: null, mapEnabled: false, taxiEnabled: true })).statusCode, 400);
    assert.equal((await request('PUT', owner, { revision: 0, mapEnabled: 'yes', taxiEnabled: true })).statusCode, 400);
    assert.equal((await request('PUT', owner, { revision: -1, mapEnabled: false, taxiEnabled: true })).statusCode, 400);
    assert.equal((await request('DELETE', owner, { revision: 0, extra: true })).statusCode, 400);
    assert.deepEqual(resets, []);

    // Map-only toggle on does not reset taxi; map-only toggle off resets only map.
    const mapOn = await request('PUT', owner, { revision: 0, mapEnabled: true, taxiEnabled: true });
    assert.equal(mapOn.statusCode, 200);
    assert.deepEqual(mapOn.json(), { revision: 1, configured: true, mapEnabled: true, taxiEnabled: true });
    assert.deepEqual(resets, []);
    assert.equal(amapConfig.requireKey('map'), key1);
    assert.equal(amapConfig.requireKey('taxi'), key1);
    const snap1 = await snapshot({ 'if-none-match': snap0.headers.etag });
    assert.equal(snap1.statusCode, 200);
    assert.deepEqual(snap1.json().connectorTools, { amap: true, taxi: true, mijia: false });

    const mapOff = await request('PUT', owner, { revision: 1, mapEnabled: false, taxiEnabled: true });
    assert.equal(mapOff.statusCode, 200);
    assert.deepEqual(mapOff.json(), { revision: 2, configured: true, mapEnabled: false, taxiEnabled: true });
    assert.deepEqual(resets, ['map']);
    assert.throws(() => amapConfig.requireKey('map'), { code: 'FORBIDDEN' });
    assert.equal(amapConfig.requireKey('taxi'), key1);

    // Scoped GET /api/connectors/amap/pending forwards exact 3-tuple or proposalId; bare query returns null; malformed fails 400.
    const barePending = await pending(owner);
    assert.equal(barePending.statusCode, 200);
    assert.deepEqual(barePending.json(), { pending: null });
    for (const bad of [
      '?deviceId=d1&botId=b1',
      '?deviceId=d1&botId=b1&conversationId=',
      '?deviceId=d1&botId=b1&conversationId=%20%20',
      '?proposalId=',
      '?proposalId=p1&proposalId=p2',
      '?proposalId=p1&deviceId=d1&botId=b1&conversationId=c1',
      '?deviceId=d1&botId=b1&conversationId=c1&extra=1',
    ]) {
      assert.equal((await pending(owner, bad)).statusCode, 400);
    }
    const botPending = await pending(owner, '?deviceId=d1&botId=b1&conversationId=c1');
    assert.equal(botPending.statusCode, 200);
    assert.deepEqual(botPending.json(), { pending: { id: 'dec-1', proposalId: 'prop-1' } });
    const oauthPending = await pending(owner, '?proposalId=ext-9');
    assert.equal(oauthPending.statusCode, 200);
    assert.deepEqual(oauthPending.json(), { pending: { id: 'dec-1', proposalId: 'ext-9' } });
    assert.deepEqual(pendingQueries, [
      { deviceId: 'd1', botId: 'b1', conversationId: 'c1' },
      { proposalId: 'ext-9' },
    ]);

    assert.equal((await request('PUT', owner, { revision: 2, mapEnabled: true, taxiEnabled: true })).statusCode, 200);
    const mapOffSameKey = await request('PUT', owner, { revision: 3, key: key1, mapEnabled: false, taxiEnabled: true });
    assert.equal(mapOffSameKey.statusCode, 200);
    assert.equal(mapOffSameKey.json().revision, 4);
    assert.deepEqual(resets, ['map', 'map']);

    // Revoking taxi resets only taxi; revoking both resets both.
    assert.equal((await request('PUT', owner, { revision: 4, mapEnabled: true, taxiEnabled: true })).statusCode, 200);
    const taxiOff = await request('PUT', owner, { revision: 5, mapEnabled: true, taxiEnabled: false });
    assert.equal(taxiOff.statusCode, 200);
    assert.deepEqual(taxiOff.json(), { revision: 6, configured: true, mapEnabled: true, taxiEnabled: false });
    assert.equal(amapConfig.requireKey('map'), key1);
    assert.throws(() => amapConfig.requireKey('taxi'), { code: 'FORBIDDEN' });
    const revokedPending = await pending(owner, '?proposalId=ext-9');
    assert.equal(revokedPending.statusCode, 200);
    assert.deepEqual(revokedPending.json(), { pending: null });
    assert.equal((await decide(owner, { id: 'dec-1', approve: false })).statusCode, 403);
    assert.equal(pendingQueries.length, 2);

    assert.equal((await request('PUT', owner, { revision: 6, mapEnabled: true, taxiEnabled: true })).statusCode, 200);
    const bothOff = await request('PUT', owner, { revision: 7, mapEnabled: false, taxiEnabled: false });
    assert.equal(bothOff.statusCode, 200);
    assert.equal(bothOff.json().revision, 8);

    // Key rotation and removal invalidate both map and taxi; stale revisions fail with 409.
    assert.equal((await request('PUT', owner, { revision: 8, mapEnabled: false, taxiEnabled: true })).statusCode, 200);
    assert.equal((await request('PUT', owner, { revision: 8, key: key2, mapEnabled: false, taxiEnabled: true })).statusCode, 409);
    const rotated = await request('PUT', owner, { revision: 9, key: key2, mapEnabled: false, taxiEnabled: true });
    assert.equal(rotated.statusCode, 200);
    assert.deepEqual(rotated.json(), { revision: 10, configured: true, mapEnabled: false, taxiEnabled: true });
    assert.equal(amapConfig.requireKey('taxi'), key2);
    const statusRes = await request('GET', owner);
    assert.equal(statusRes.statusCode, 200);
    assert.ok(!statusRes.body.includes(key1) && !statusRes.body.includes(key2));

    assert.equal((await request('DELETE', owner, { revision: 9 })).statusCode, 409);
    const removed = await request('DELETE', owner, { revision: 10 });
    assert.equal(removed.statusCode, 200);
    assert.deepEqual(removed.json(), { revision: 11, configured: false, mapEnabled: false, taxiEnabled: false });
    assert.throws(() => amapConfig.requireKey('map'), { code: 'FORBIDDEN' });
    assert.throws(() => amapConfig.requireKey('taxi'), { code: 'FORBIDDEN' });
    assert.equal((await request('DELETE', owner, { revision: 10 })).statusCode, 409);
    const removedAgain = await request('DELETE', owner, { revision: 11 });
    assert.equal(removedAgain.statusCode, 200);
    assert.deepEqual(removedAgain.json(), { revision: 11, configured: false, mapEnabled: false, taxiEnabled: false });

    assert.deepEqual(resets, ['map', 'map', 'taxi', 'all', 'all', 'all']);
  } finally {
    routes?.close();
    await app.close();
    await bridge.close();
    store.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('Durable operation extension replaces taxi guidance and tools together, including stale closures', async () => {
  const registry = createRegistry();
  const update = createOperationInstaller(registry, {});
  const current = () => registry.snapshot().extension('host.operations');
  update();
  assert.ok(!current().tools.some(tool => tool.name.startsWith('taxi_')));
  update({ taxi: true });
  const taxi = current().tools.find(tool => tool.name.startsWith('taxi_'));
  assert.equal(taxi.deferred, true);
  const guidance = current().sections.find(item => item.key === 'amap-taxi');
  assert.ok(guidance.render());
  update({ amap: true });
  assert.ok(current().tools.some(tool => tool.name.startsWith('amap_')));
  assert.ok(!current().tools.some(tool => tool.name.startsWith('taxi_')));
  assert.equal(current().sections.length, 0);
  assert.equal(guidance.render(), '');
  const stale = await taxi.execute({}, {}, {});
  assert.deepEqual(JSON.parse(stale.output[0].text), { code: 'FORBIDDEN' });
});

test('Mijia runtime becoming ready invalidates snapshot ETag at the same revision and registers tools', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'center-connectors-mijia-install-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({ dataRoot, store, relay: { getStatus: () => ({ onlineDeviceIds: [] }) } });
  const app = Fastify();
  let routes, mijia;
  try {
    const password = token();
    const amapConfig = openAmapConfig(store);
    const amap = { reset() {}, decision() { return { status: 'rejected' }; } };
    const record = connectorRecord(store, 'mijia');
    // Persisted legacy single-home grant from before Center upgrade.
    record.write(null, { auth: { userId: 1, serviceToken: 't', ssecurity: 's' }, homeId: '1', deviceIds: ['10'] });
    let runtime = 'installing';
    mijia = openMijia({ record, runtime: () => runtime, notifyAll: () => routes?.notifyAll() });
    app.setErrorHandler((err, _req, reply) => reply.code(OPERATION_ERROR_STATUS[err.code] ?? err.statusCode ?? 500).send({ code: err.code }));
    await registerAuth(app, { ownerPasswordHash: hashOwnerPassword(password), sessionKey: randomBytes(32) });
    routes = registerRoutes(app, {
      store, bridge, linkUrl: 'wss://center.example.test/v1/link', packages: {},
      execution: {}, oauth: {}, turns: {}, createOperations: openOperations,
      connectors: { amapConfig, amap, mijia },
    });
    const deviceId = 'test-device', botId = 'test-bot', deviceToken = token();
    bridge.registry.register({ deviceId, token: deviceToken });
    store.replaceDeviceBots(deviceId, [{ deviceId, botId, name: 'Test' }]);
    const host = { authorization: `Bearer ${deviceToken}`, 'x-device-id': deviceId };
    const snapshot = headers => app.inject({ method: 'GET', url: '/api/host/snapshot', headers: { ...host, ...headers } });

    const registry = createRegistry();
    const updateOps = createOperationInstaller(registry, {});
    const first = await snapshot();
    assert.equal(first.statusCode, 200);
    const firstBody = first.json();
    assert.equal(firstBody.connectorTools.mijia, false);
    updateOps(firstBody.connectorTools);
    assert.ok(!registry.snapshot().extension('host.operations').tools.some(tool => tool.name.startsWith('mijia_')));

    const unchanged = await snapshot({ 'if-none-match': first.headers.etag });
    assert.equal(unchanged.statusCode, 304);

    runtime = 'ready';
    const second = await snapshot({ 'if-none-match': first.headers.etag });
    assert.equal(second.statusCode, 200);
    const secondBody = second.json();
    assert.equal(secondBody.revision, firstBody.revision);
    assert.equal(secondBody.connectorTools.mijia, true);
    updateOps(secondBody.connectorTools);
    assert.ok(registry.snapshot().extension('host.operations').tools.some(tool => tool.name.startsWith('mijia_')));
  } finally {
    await mijia?.close().catch(() => {});
    routes?.close();
    await app.close();
    await bridge.close();
    store.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
