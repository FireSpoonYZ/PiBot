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
    let resets = 0, decisions = 0, shared = false;
    const amap = { reset() { resets++; }, decision() { decisions++; return { status: 'rejected' }; } };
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
    assert.equal(resets, 3);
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
