import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerAuth } from '../../center-server/auth.js';
import { hashOwnerPassword } from '../../center-server/config.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerMcp } from '../../center-server/mcp/server.js';
import { openOperations } from '../../center-server/operations/index.js';
import { OPERATION_ERROR_STATUS } from '../../center-server/operations/errors.js';
import { registerRoutes } from '../../center-server/routes.js';
import { normalizeNativeRequest } from '../../host-core/android-bridge-protocol.js';
import { connectCenter } from '../../host-core/center-client.js';
import { openHost } from '../../host-core/host.js';
import { openHostService } from '../../host-core/host-service.js';
import { createOperationTools } from '../../host-core/operation-tools.js';
import { openRelayServer } from '../../host-core/relay-server.js';
import { controlMethodTimeoutMs, normalizeControlCall, normalizePhoneCall, PHONE_APP_METHOD } from '../../host-core/remote-control-protocol.js';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const token = () => randomBytes(32).toString('base64url');

test('paired Android Host with no Bot: deferred Bot tools and scoped MCP share the Center relay and native receipts', { timeout: 30000 }, async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'phone-apps-'));
  const app = Fastify();
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const relay = await openRelayServer({ dataRoot, port: 0 });
  const bridge = openHostBridge({ dataRoot, store, relay });
  const host = openHost({ dataRoot: join(dataRoot, 'desktop') });
  let routes, phone, desktop;
  try {
    app.setErrorHandler((err, _req, reply) => reply.code(OPERATION_ERROR_STATUS[err.code] ?? 500).send({ error: { code: err.code } }));
    await registerAuth(app, { ownerPasswordHash: hashOwnerPassword(token()), sessionKey: randomBytes(32) });
    routes = registerRoutes(app, {
      store, bridge, linkUrl: relay.url, execution: {}, oauth: {}, turns: {}, createOperations: openOperations,
      packages: { async reconcileDevice() {}, async listDeploymentPlans() { return []; } },
    });
    const read = 'Bearer ' + token();
    const write = 'Bearer ' + token();
    const detail = 'Bearer ' + token();
    const tracking = 'Bearer ' + token();
    const location = 'Bearer ' + token();
    const grants = new Map([[read, 'pibot:phone:read'], [write, 'pibot:phone:write'],
      [detail, 'pibot:express:read'], [tracking, 'pibot:express:write'], [location, 'pibot:location:read']]);
    registerMcp(app, {
      publicUrl: 'https://center.example.test', operations: routes.operations,
      authenticate(req) {
        const bearer = req.headers.authorization;
        if (!grants.has(bearer)) return null;
        return { kind: 'oauth', clientId: 'external', scopes: [grants.get(bearer)] };
      },
    });
    const centerUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const phoneRoot = join(dataRoot, 'android');
    const probe = openHost({ dataRoot: phoneRoot });
    const phoneId = probe.deviceId;
    probe.close();
    const deviceToken = token();
    bridge.registry.register({ deviceId: phoneId, token: deviceToken });
    const calls = [];
    let enabled = true;
    const shared = ['phone_notes_create', 'phone_weather_query', 'phone_express_detail', 'phone_express_add', 'phone_express_delete', 'phone_location_current'];
    const fix = { latitude: 0, longitude: 0, coordinateSystem: 'WGS84', accuracyMeters: 80, timestamp: Date.now(), ageMs: 120, provider: 'network', permission: 'coarse', mock: true };
    phone = await openHostService({
      dataRoot: phoneRoot, token: token(), platform: 'android', displayName: 'Redmi',
      center: { url: centerUrl, deviceToken },
      async nativeBridge(request) {
        const { context, tool, arguments: params } = normalizeNativeRequest(request);
        calls.push({ context, tool, params });
        if (params.name === 'phone_apps_list') return { ok: true, data: { state: 'ready', tools: shared } };
        if (!enabled) return { ok: false, code: 'PHONE_APPS_DISABLED' };
        if (params.name === 'phone_notes_create') return { ok: true, data: { noteId: 'test-note' } };
        if (params.name === 'phone_location_current') return { ok: true, data: fix };
        if (params.name === 'phone_express_detail') return { ok: true, data: { parcel: { expressId: params.args.expressId } } };
        if (params.name.startsWith('phone_express_')) return { ok: true, data: { success: true } };
        return { ok: true, data: { city: params.args.city } };
      },
    });
    assert.deepEqual(store.listDeviceBots(phoneId), []);
    const desktopToken = token();
    bridge.registry.register({ deviceId: host.deviceId, token: desktopToken });
    const bot = host.createBot({ requestId: 'first', role: 'Test' });
    const peer = host.createBot({ requestId: 'second', role: 'Peer' });
    store.replaceDeviceBots(host.deviceId, [bot, peer].map(({ botId, role }) => ({ deviceId: host.deviceId, botId, name: role })));
    desktop = await connectCenter({ centerUrl, deviceId: host.deviceId, deviceToken: desktopToken });
    const tools = createOperationTools({
      host, getCenterClient: () => desktop,
      getHarness: () => ({ snapshot: (_doc, id) => Number.isInteger(id) ? null
        : { byPrimary: { [bot.primaryConversationId]: 1, [peer.primaryConversationId]: 2 } } }),
    });
    const call = async (name, args = {}, conversationId = 1) => {
      const tool = tools.find(item => item.name === name);
      assert.equal(tool.deferred, true);
      const reply = await tool.execute(args, { conversationId }, {});
      return JSON.parse(reply.output[0].text);
    };
    const list = await call('phone_apps_list');
    assert.equal(list.devices.length, 1);
    assert.deepEqual(list.devices[0], {
      deviceId: phoneId, name: 'Redmi', online: true, state: 'ready', tools: shared,
    });
    assert.deepEqual(calls[0].context, { kind: 'center', deviceId: phoneId });
    assert.equal(calls[0].tool, 'phone_apps');
    const query = { city: '北京' };
    const weather = await call('phone_weather_query', query);
    assert.deepEqual(weather, { deviceId: phoneId, result: query });
    const create = { title: 'Test', content: 'Synthetic note', requestId: 'one' };
    assert.equal(tools.find(t => t.name === 'phone_notes_create').replay, 'unsafe');
    const started = Date.now();
    assert.equal((await call('phone_notes_create', create)).result.noteId, 'test-note');
    const first = calls.at(-1).params;
    const timeout = controlMethodTimeoutMs(PHONE_APP_METHOD);
    assert.ok(first.expiresAt >= started + timeout && first.expiresAt <= Date.now() + timeout);
    await call('phone_notes_create', { ...create, deviceId: phoneId });
    assert.match(first.writeKey, /^[a-f0-9]{64}$/);
    assert.equal(calls.at(-1).params.writeKey, first.writeKey);
    assert.ok(calls.at(-1).params.expiresAt >= first.expiresAt);
    assert.deepEqual(first.args, { title: create.title, content: create.content });
    assert.deepEqual(await call('phone_weather_query', query, 2), weather);
    assert.equal((await call('phone_notes_create', create, 2)).result.noteId, 'test-note');
    assert.notEqual(calls.at(-1).params.writeKey, first.writeKey, 'request IDs are scoped to the calling Bot');

    const mcp = (bearer, name, args) => app.inject({
      method: 'POST', url: '/mcp', headers: { authorization: bearer },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    const parcel = { expressId: '42' };
    const add = { companyCode: 'TEST', trackingNumber: '0001', requestId: 'add' };
    const remove = { ...parcel, requestId: 'remove' };
    const previous = calls.length;
    for (const [name, args, bearer] of [
      ['phone_location_current', {}, read], ['phone_express_detail', parcel, read],
      ['phone_express_add', add, write], ['phone_express_delete', remove, write],
      ['phone_express_delete', remove, detail], ['phone_express_detail', parcel, tracking],
      ['phone_location_current', {}, detail], ['phone_express_detail', parcel, location],
    ]) assert.equal((await mcp(bearer, name, args)).json().result.isError, true);
    assert.equal((await call('phone_express_detail')).code, 'INVALID_ARGUMENT');
    assert.equal((await call('phone_express_add', { ...add, companyCode: '*' })).code, 'INVALID_ARGUMENT');
    assert.equal((await call('phone_express_delete', { ...remove, action: 'list' })).code, 'INVALID_ARGUMENT');
    assert.equal((await call('phone_location_current', { background: true })).code, 'INVALID_ARGUMENT');
    assert.equal((await mcp('Bearer ' + desktopToken, 'phone_weather_query', query)).statusCode, 401);
    assert.equal((await mcp(read, 'phone_notes_create', create)).json().result.isError, true);
    assert.equal((await mcp(write, 'phone_weather_query', query)).json().result.isError, true);
    assert.equal((await call('phone_notes_create', { ...create, action: 'delete' })).code, 'INVALID_ARGUMENT');
    assert.equal((await call('phone_notes_create', { ...create, expiresAt: Number.MAX_SAFE_INTEGER })).code, 'INVALID_ARGUMENT');
    assert.equal((await call('phone_notes_create', { ...create, requestId: undefined })).code, 'INVALID_ARGUMENT');
    assert.equal(tools.some(tool => /phone.*(settings|grant|permission)/.test(tool.name)), false);
    assert.equal(calls.length, previous);
    const mcpWeather = (await mcp(read, 'phone_weather_query', query)).json().result;
    assert.deepEqual(JSON.parse(mcpWeather.content[0].text), weather);
    assert.equal((await mcp(write, 'phone_notes_create', create)).json().result.isError ?? false, false);
    assert.notEqual(calls.at(-1).params.writeKey, first.writeKey);
    const visible = JSON.parse((await mcp(read, 'phone_apps_list', {})).json().result.content[0].text);
    assert.deepEqual(visible.devices[0].tools, ['phone_weather_query']);
    for (const [name, args, bearer, result] of [
      ['phone_location_current', {}, location, fix], ['phone_express_detail', parcel, detail, { parcel }],
      ['phone_express_add', add, tracking, { success: true }], ['phone_express_delete', remove, tracking, { success: true }],
    ]) {
      const botReply = await call(name, args);
      assert.deepEqual(botReply.result, result);
      const native = calls.at(-1).params;
      if (args.requestId) {
        assert.match(native.writeKey, /^[a-f0-9]{64}$/);
        assert.ok(native.expiresAt > Date.now());
      } else assert.deepEqual(native, { name, args });
      assert.deepEqual(JSON.parse((await mcp(bearer, name, args)).json().result.content[0].text), botReply);
    }
    enabled = false;
    assert.equal((await call('phone_location_current')).code, 'PHONE_APPS_DISABLED');
    assert.equal((await call('phone_notes_create', create)).code, 'PHONE_APPS_DISABLED');
    assert.equal((await call('phone_weather_query', query, 2)).code, 'PHONE_APPS_DISABLED');
    assert.equal(JSON.parse((await mcp(read, 'phone_weather_query', query)).json().result.content[0].text).error.code, 'PHONE_APPS_DISABLED');

    const before = calls.length;
    bridge.registry.register({ deviceId: 'spare', token: token() });
    bridge.registry.updateMetadata('spare', { platform: 'android' });
    assert.equal((await call('phone_notes_create', create)).code, 'PHONE_DEVICE_REQUIRED');
    assert.equal((await call('phone_notes_create', { ...create, deviceId: 'spare' })).code, 'DEVICE_OFFLINE');
    bridge.registry.revoke('spare');
    store.setDeviceOAuthGrantEnabled(host.deviceId, false);
    assert.equal((await call('phone_weather_query', query)).code, 'FORBIDDEN');
    assert.equal(calls.length, before);
    assert.deepEqual(store.listDeviceBots(phoneId), []);
  } finally {
    await desktop?.close();
    await phone?.close();
    host.close();
    routes?.close();
    await relay.close();
    await app.close();
    bridge.close();
    store.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('phone calls are Center-only, strictly scoped to business arguments and never retry an uncertain write', async () => {
  const name = 'phone_calendar_delete';
  const params = { name, args: { eventId: '42' }, writeKey: 'b'.repeat(64), expiresAt: Date.now() + 20_000 };
  assert.deepEqual(normalizePhoneCall(params), params);
  assert.throws(() => normalizePhoneCall({ name: 'phone_express_detail', args: {} }));
  assert.throws(() => normalizePhoneCall({ ...params, name: 'phone_express_delete', args: { expressId: '*' } }));
  assert.throws(() => normalizePhoneCall({ ...params, name: 'phone_location_current', args: {} }));
  assert.throws(() => normalizePhoneCall({ ...params, expiresAt: undefined }));
  assert.throws(() => normalizePhoneCall({ ...params, expiresAt: 'tomorrow' }));
  assert.throws(() => normalizePhoneCall({ name: 'phone_apps_list', args: {}, expiresAt: params.expiresAt }));
  assert.throws(() => normalizeControlCall(PHONE_APP_METHOD, params), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => normalizePhoneCall({ ...params, args: { ...params.args, functionId: 'other' } }));
  assert.throws(() => normalizePhoneCall({ name, args: params.args }));
  assert.throws(() => normalizeNativeRequest({
    tool: 'phone_apps', actor: { kind: 'primary', deviceId: 'phone', botId: 'fake' }, arguments: params,
  }));
  let attempts = 0;
  const ops = openOperations({
    owner: assert.fail,
    store: { acceptDispatchMessage: assert.fail, getDispatchMessage: assert.fail },
    bridge: {
      listDirectoryDevices: () => [{ deviceId: 'phone', platform: 'android', online: true }],
      async call() {
        attempts++;
        throw Object.assign(new Error('private app error'), { code: 'DISCONNECTED', outcome: 'unconfirmed' });
      },
    },
  });
  const args = { eventId: '42', requestId: 'once' };
  await assert.rejects(ops.call({ kind: 'oauth', clientId: 'app', scopes: ['pibot:center:write'] }, name, args), { code: 'FORBIDDEN' });
  await assert.rejects(ops.call({ kind: 'bot', deviceId: 'pc', botId: 'caller' }, name, args), { code: 'PHONE_WRITE_UNCONFIRMED' });
  assert.equal(attempts, 1);
});
