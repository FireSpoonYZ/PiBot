// Host 配置快照与部署计划按变化下载：服务端条件读（鉴权后 304）、center-client 条件读方法、
// Host 侧读取编排与“稳定成功才跳过”判定。覆盖首次 200 / 未变 / 仅一域变化 / 重连与非成功态 / 旧端兼容。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerAuth } from '../../center-server/auth.js';
import { registerRoutes } from '../../center-server/routes.js';
import { connectCenter } from '../../host-core/center-client.js';
import {
  canReuseStable,
  isStableApply,
  normalizeConfigTag,
  readCenterConfig,
  readCenterDeployments,
  readCenterSnapshot,
} from '../../host-core/center-config-sync.js';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const PASSWORD = 'owner-password-for-config-tags';
const SNAPSHOT_TAG_RE = /^"snapshot-[A-Za-z0-9_-]{43}"$/;
const DEPLOYMENTS_TAG_RE = /^"deployments-[A-Za-z0-9_-]{43}"$/;

// ---------------------------------------------------------------------------
// Host 侧读取编排与稳定判定（纯逻辑，假 client）
// ---------------------------------------------------------------------------

function tagOf(kind, value) {
  return `"${kind}-${createHash('sha256').update(JSON.stringify(value)).digest('base64url')}"`;
}

function fakeClient(initial, { legacy = false } = {}) {
  const data = { snapshot: structuredClone(initial.snapshot), plans: structuredClone(initial.plans) };
  const calls = [];
  const legacyRead = (kind) => async () => {
    calls.push({ kind, legacy: true });
    return structuredClone(kind === 'snapshot' ? data.snapshot : data.plans);
  };
  const conditionalRead = (kind) => async (etag) => {
    const value = kind === 'snapshot' ? data.snapshot : data.plans;
    const tag = tagOf(kind, value);
    calls.push({ kind, ifNoneMatch: etag ?? null });
    if (etag && etag === tag) return { notModified: true, etag };
    return { notModified: false, etag: tag, value: structuredClone(value) };
  };
  const client = legacy
    ? { getSnapshot: legacyRead('snapshot'), getDeployments: legacyRead('deployments') }
    : {
      getSnapshot: legacyRead('snapshot'),
      getDeployments: legacyRead('deployments'),
      getSnapshotIfChanged: conditionalRead('snapshot'),
      getDeploymentsIfChanged: conditionalRead('deployments'),
    };
  return { client, data, calls };
}

const baseSnapshot = () => ({
  protocol: 1, deviceId: 'device-a', revision: 7, linkUrl: 'wss://center.example/link',
  providers: [], models: {}, bots: [{ botId: 'bot-a', capabilities: [{ installationId: 'cap-1', enabled: true, authorized: true }] }],
  credentials: {},
});
const basePlans = () => ([{
  deviceId: 'device-a', installationId: 'cap-1', operationId: 'op-1', planId: 'plan-1', desiredRevision: 3,
  action: 'install', targetVersion: '1.0.0', manifest: { name: 'cap' }, lockfile: { lockfileVersion: 3, packages: {} },
}]);

test('config sync: first refresh downloads both domains without If-None-Match and returns server tags', async () => {
  const { client, calls } = fakeClient({ snapshot: baseSnapshot(), plans: basePlans() });
  const read = await readCenterConfig(client, null);
  assert.equal(read.unchanged, false);
  assert.deepEqual(read.snapshot, baseSnapshot());
  assert.deepEqual(read.deploymentsRead.value, basePlans());
  assert.equal(read.snapshotTag, tagOf('snapshot', baseSnapshot()));
  assert.equal(read.deploymentsRead.etag, tagOf('deployments', basePlans()));
  assert.deepEqual(calls, [{ kind: 'snapshot', ifNoneMatch: null }, { kind: 'deployments', ifNoneMatch: null }]);
});

test('config sync: unchanged content with a stable baseline reports unchanged and transfers no body', async () => {
  const { client, calls } = fakeClient({ snapshot: baseSnapshot(), plans: basePlans() });
  const first = await readCenterConfig(client, null);
  calls.length = 0;
  const stable = { snapshotTag: first.snapshotTag, deploymentsTag: first.deploymentsRead.etag };
  const second = await readCenterConfig(client, stable);
  assert.deepEqual(second, { unchanged: true });
  assert.deepEqual(calls, [
    { kind: 'snapshot', ifNoneMatch: stable.snapshotTag },
    { kind: 'deployments', ifNoneMatch: stable.deploymentsTag },
  ]);
});

test('config sync: only the snapshot changed (same revision, new linkUrl) re-reads deployments in full too', async () => {
  const { client, data, calls } = fakeClient({ snapshot: baseSnapshot(), plans: basePlans() });
  const first = await readCenterConfig(client, null);
  const stable = { snapshotTag: first.snapshotTag, deploymentsTag: first.deploymentsRead.etag };
  data.snapshot = { ...data.snapshot, linkUrl: 'wss://center.example/link-2' };
  calls.length = 0;
  const read = await readCenterConfig(client, stable);
  assert.equal(read.unchanged, false);
  assert.equal(read.snapshot.revision, 7);
  assert.equal(read.snapshot.linkUrl, 'wss://center.example/link-2');
  assert.notEqual(read.snapshotTag, stable.snapshotTag);
  assert.equal(read.deploymentsRead.notModified, false);
  assert.deepEqual(read.deploymentsRead.value, basePlans());
  assert.equal(read.deploymentsRead.etag, stable.deploymentsTag);
  assert.deepEqual(calls, [
    { kind: 'snapshot', ifNoneMatch: stable.snapshotTag },
    { kind: 'deployments', ifNoneMatch: stable.deploymentsTag },
    { kind: 'deployments', ifNoneMatch: null },
  ]);
});

test('config sync: only an authorization flip or plan content change is detected per domain', async () => {
  const { client, data, calls } = fakeClient({ snapshot: baseSnapshot(), plans: basePlans() });
  const first = await readCenterConfig(client, null);
  const stable = { snapshotTag: first.snapshotTag, deploymentsTag: first.deploymentsRead.etag };

  // 同一 desiredRevision/planId 下 lockfile 变化：部署域变化，快照域整包补读。
  data.plans = [{ ...data.plans[0], lockfile: { lockfileVersion: 3, packages: { '': { version: '1.0.1' } } } }];
  calls.length = 0;
  const plansChanged = await readCenterConfig(client, stable);
  assert.equal(plansChanged.unchanged, false);
  assert.notEqual(plansChanged.deploymentsRead.etag, stable.deploymentsTag);
  assert.deepEqual(plansChanged.snapshot, baseSnapshot());
  assert.deepEqual(calls.map((call) => call.kind + ':' + (call.ifNoneMatch ? 'tag' : 'full')), ['snapshot:tag', 'deployments:tag', 'snapshot:full']);

  // 同一 revision 下撤销授权：快照域变化，必须完整应用（撤权不能被标签跳过）。
  data.plans = basePlans();
  data.snapshot = { ...baseSnapshot(), bots: [{ botId: 'bot-a', capabilities: [{ installationId: 'cap-1', enabled: true, authorized: false }] }] };
  const revoked = await readCenterConfig(client, stable);
  assert.equal(revoked.unchanged, false);
  assert.equal(revoked.snapshot.bots[0].capabilities[0].authorized, false);
});

test('config sync: legacy Center/client without tags always reads full bodies and never becomes reusable', async () => {
  const { client, calls } = fakeClient({ snapshot: baseSnapshot(), plans: basePlans() }, { legacy: true });
  const stale = { snapshotTag: tagOf('snapshot', baseSnapshot()), deploymentsTag: tagOf('deployments', basePlans()) };
  const read = await readCenterConfig(client, stale);
  assert.equal(read.unchanged, false);
  assert.equal(read.snapshotTag, null);
  assert.equal(read.deploymentsRead.etag, null);
  assert.deepEqual(calls, [{ kind: 'snapshot', legacy: true }, { kind: 'deployments', legacy: true }]);
  const receipt = { status: 'applied', appliedRevision: 7, error: null, bots: [{ botId: 'bot-a', status: 'applied' }], capabilityErrors: [] };
  assert.equal(isStableApply({ snapshot: read.snapshot, snapshotTag: read.snapshotTag, deploymentsTag: read.deploymentsRead.etag,
    planning: { waiting: false, failed: [] }, receipt, pendingTurnRestore: null }), false);
});

test('config sync: an untrusted not-modified answer is rejected instead of treated as unchanged', async () => {
  const lying = {
    getSnapshotIfChanged: async () => ({ notModified: true, etag: '"snapshot-' + 'x'.repeat(43) + '"' }),
    getDeploymentsIfChanged: async () => ({ notModified: false, etag: null, value: [] }),
  };
  await assert.rejects(readCenterSnapshot(lying, null), { code: 'CENTER_REQUEST_FAILED' });
  await assert.rejects(readCenterSnapshot(lying, '"snapshot-' + 'y'.repeat(43) + '"'), { code: 'CENTER_REQUEST_FAILED' });
  const badBody = { getDeploymentsIfChanged: async () => ({ notModified: false, etag: null, value: { not: 'an array' } }) };
  await assert.rejects(readCenterDeployments(badBody, null), { code: 'CENTER_REQUEST_FAILED' });
});

test('config sync: normalizeConfigTag only accepts bounded opaque tags', () => {
  assert.equal(normalizeConfigTag('"snapshot-' + 'a'.repeat(43) + '"'), '"snapshot-' + 'a'.repeat(43) + '"');
  assert.equal(normalizeConfigTag('W/"deployments-' + 'b'.repeat(43) + '"'), 'W/"deployments-' + 'b'.repeat(43) + '"');
  for (const bad of [null, undefined, '', '*', '"short"', '"has space in it ok?"', '"' + 'a'.repeat(200) + '"', 'unquoted-' + 'a'.repeat(40), 42]) {
    assert.equal(normalizeConfigTag(bad), null, String(bad));
  }
});

const stableInputs = () => ({
  snapshot: baseSnapshot(),
  snapshotTag: tagOf('snapshot', baseSnapshot()),
  deploymentsTag: tagOf('deployments', basePlans()),
  planning: { waiting: false, planned: ['cap-1'], failed: [] },
  receipt: { status: 'applied', appliedRevision: 7, error: null, bots: [{ botId: 'bot-a', status: 'applied' }], capabilityErrors: [] },
  pendingTurnRestore: null,
});

test('config sync: only a fully applied round is recorded as stable', () => {
  assert.equal(isStableApply(stableInputs()), true);
  const cases = {
    'waiting-idle runtime': (input) => { input.receipt = { ...input.receipt, status: 'waiting-idle', appliedRevision: null }; },
    'waiting-idle bot': (input) => { input.receipt = { ...input.receipt, bots: [{ botId: 'bot-a', status: 'waiting-idle' }] }; },
    'failed bot': (input) => { input.receipt = { ...input.receipt, bots: [{ botId: 'bot-a', status: 'failed' }] }; },
    'deployment waiting-idle': (input) => { input.planning = { ...input.planning, waiting: true }; },
    'deployment failed (incl. missed receipt)': (input) => { input.planning = { ...input.planning, failed: ['cap-1'] }; },
    'capability activation error': (input) => { input.receipt = { ...input.receipt, capabilityErrors: [{ botId: 'bot-a', installationId: 'cap-1' }] }; },
    'receipt error': (input) => { input.receipt = { ...input.receipt, error: { code: 'X', message: 'x' } }; },
    'applied revision mismatch': (input) => { input.receipt = { ...input.receipt, appliedRevision: 6 }; },
    'pending cold-start pin restore': (input) => { input.pendingTurnRestore = { code: 'TURN_RECOVERY_REQUIRED', message: 'x' }; },
    'missing snapshot tag': (input) => { input.snapshotTag = null; },
    'missing deployments tag (legacy Center)': (input) => { input.deploymentsTag = null; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const input = stableInputs();
    mutate(input);
    assert.equal(isStableApply(input), false, name);
  }
});

test('config sync: reuse requires the same connection, ready state, resumed scheduler and online link', () => {
  const client = {};
  const stable = { client, generation: 3, revision: 7, linkUrl: 'wss://center.example/link',
    snapshotTag: tagOf('snapshot', baseSnapshot()), deploymentsTag: tagOf('deployments', basePlans()), receipt: {} };
  const context = () => ({ client, generation: 3, state: { state: 'ready', appliedRevision: 7, error: null },
    pendingTurnRestore: null, schedulerResumed: true, linkUrl: 'wss://center.example/link', linkOnline: true });
  assert.equal(canReuseStable(stable, context()), true);
  assert.equal(canReuseStable(null, context()), false);
  const cases = {
    'reconnected client': (ctx) => { ctx.client = {}; },
    'new generation': (ctx) => { ctx.generation = 4; },
    'disconnected': (ctx) => { ctx.client = null; },
    'apply failure visible': (ctx) => { ctx.state = { ...ctx.state, error: { code: 'CENTER_APPLY_FAILED' } }; },
    'activation in progress': (ctx) => { ctx.state = { ...ctx.state, state: 'connecting', appliedRevision: null }; },
    'applied revision rewritten': (ctx) => { ctx.state = { ...ctx.state, appliedRevision: 6 }; },
    'pin restore pending': (ctx) => { ctx.pendingTurnRestore = { code: 'TURN_RECOVERY_REQUIRED' }; },
    'scheduler not resumed': (ctx) => { ctx.schedulerResumed = false; },
    'relay link offline (autonomous reconnect)': (ctx) => { ctx.linkOnline = false; },
    'relay link moved': (ctx) => { ctx.linkUrl = 'wss://center.example/other'; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const ctx = context();
    mutate(ctx);
    assert.equal(canReuseStable(stable, ctx), false, name);
  }
});

// ---------------------------------------------------------------------------
// center-client 条件读方法（假 HTTP Center）
// ---------------------------------------------------------------------------

const DEVICE_ID = 'device-config-tags';
const DEVICE_TOKEN = 'd'.repeat(40);

async function startFakeCenter(handler) {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/host/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write('event: heartbeat\ndata: {}\n\n');
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const client = await connectCenter({ centerUrl: `http://127.0.0.1:${port}`, deviceId: DEVICE_ID, deviceToken: DEVICE_TOKEN });
  return {
    client,
    async close() {
      await client.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('center-client: conditional snapshot/deployments reads send If-None-Match only with a tag and map 304', async () => {
  const snapshotTag = '"snapshot-' + 'S'.repeat(43) + '"';
  const deploymentsTag = '"deployments-' + 'D'.repeat(43) + '"';
  const seen = [];
  const center = await startFakeCenter((req, res) => {
    seen.push({ url: req.url, ifNoneMatch: req.headers['if-none-match'] ?? null, authorization: req.headers.authorization, deviceId: req.headers['x-device-id'] });
    const [tag, body] = req.url === '/api/host/snapshot' ? [snapshotTag, { protocol: 1, deviceId: DEVICE_ID, revision: 1 }] : [deploymentsTag, []];
    if (req.headers['if-none-match'] === tag) { res.writeHead(304, { ETag: tag }); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: tag, 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  });
  try {
    const first = await center.client.getSnapshotIfChanged(null);
    assert.deepEqual(first, { notModified: false, etag: snapshotTag, value: { protocol: 1, deviceId: DEVICE_ID, revision: 1 } });
    const again = await center.client.getSnapshotIfChanged(first.etag);
    assert.deepEqual(again, { notModified: true, etag: snapshotTag });
    const plans = await center.client.getDeploymentsIfChanged(undefined);
    assert.deepEqual(plans, { notModified: false, etag: deploymentsTag, value: [] });
    assert.deepEqual(await center.client.getDeploymentsIfChanged(deploymentsTag), { notModified: true, etag: deploymentsTag });
    // 旧方法保持原契约：返回裸正文、不发条件头。
    assert.deepEqual(await center.client.getSnapshot(), { protocol: 1, deviceId: DEVICE_ID, revision: 1 });
    assert.deepEqual(await center.client.getDeployments(), []);
    assert.deepEqual(seen.map((item) => [item.url, item.ifNoneMatch]), [
      ['/api/host/snapshot', null],
      ['/api/host/snapshot', snapshotTag],
      ['/api/host/deployments', null],
      ['/api/host/deployments', deploymentsTag],
      ['/api/host/snapshot', null],
      ['/api/host/deployments', null],
    ]);
    // 条件读与普通读一样携带设备凭据；凭据只在 Authorization 头，不进入标签。
    for (const item of seen) {
      assert.equal(item.authorization, `Bearer ${DEVICE_TOKEN}`);
      assert.equal(item.deviceId, DEVICE_ID);
      assert.ok(!String(item.ifNoneMatch ?? '').includes(DEVICE_TOKEN));
    }
  } finally {
    await center.close();
  }
});

test('center-client: legacy Center without ETag keeps full-body semantics; unsolicited 304 and 401 are not "unchanged"', async () => {
  let mode = 'legacy';
  const center = await startFakeCenter((req, res) => {
    if (mode === 'legacy') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ protocol: 1, deviceId: DEVICE_ID, revision: 2 }));
    } else if (mode === 'bad-tag') {
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"not a valid tag"' });
      res.end('[]');
    } else if (mode === 'unsolicited-304') {
      res.writeHead(304);
      res.end();
    } else {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNAUTHENTICATED' } }));
    }
  });
  try {
    const legacy = await center.client.getSnapshotIfChanged('"snapshot-' + 'S'.repeat(43) + '"');
    assert.deepEqual(legacy, { notModified: false, etag: null, value: { protocol: 1, deviceId: DEVICE_ID, revision: 2 } });
    mode = 'bad-tag';
    assert.deepEqual(await center.client.getDeploymentsIfChanged(null), { notModified: false, etag: null, value: [] });
    mode = 'unsolicited-304';
    await assert.rejects(center.client.getSnapshotIfChanged(null), { code: 'CENTER_REQUEST_FAILED' });
    mode = 'unauthorized';
    await assert.rejects(center.client.getSnapshotIfChanged('"snapshot-' + 'S'.repeat(43) + '"'), { code: 'UNAUTHORIZED' });
  } finally {
    await center.close();
  }
});

// ---------------------------------------------------------------------------
// Center 路由：鉴权后条件读、两域独立标签、旧 Host 兼容
// ---------------------------------------------------------------------------

function ownerPasswordHash(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
}

function cookieOf(res, previous = '') {
  const raw = res.headers['set-cookie'];
  const cookies = (Array.isArray(raw) ? raw : [raw]).filter(Boolean).map((value) => value.split(';')[0]);
  return cookies.length ? cookies.join('; ') : previous;
}

async function openCenter() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-center-config-tags-'));
  const store = openCenterStore({ dataRoot, encryptionKey: new Uint8Array(32).fill(9) });
  const bridge = openHostBridge({ dataRoot, store, linkUrl: 'wss://127.0.0.1:1', relay: { getStatus: () => ({ onlineDeviceIds: [] }) } });
  const plans = new Map();
  const packages = {
    reconcileDevice: async () => {},
    listDeploymentPlans: async (deviceId) => structuredClone(plans.get(deviceId) ?? []),
  };
  const app = Fastify({ logger: false });
  const status = { INVALID_ARGUMENT: 400, VALIDATION_FAILED: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, CSRF_INVALID: 403 };
  app.setErrorHandler((error, req, reply) => {
    let code = error.code;
    if (code === 'FST_CSRF_INVALID_TOKEN' || code === 'FST_CSRF_MISSING_SECRET') code = 'CSRF_INVALID';
    else if (error.statusCode === 400 && !status[code]) code = 'INVALID_ARGUMENT';
    if (!status[code]) code = 'INTERNAL_ERROR';
    reply.code(status[code] || 500).send({ error: { code } });
  });
  await registerAuth(app, { sessionKey: randomBytes(32), ownerPasswordHash: ownerPasswordHash(PASSWORD) });
  const routes = registerRoutes(app, { store, packages, bridge, execution: {}, oauth: {}, linkUrl: 'wss://127.0.0.1:1', turns: {} });
  await app.ready();
  return {
    app, store, plans,
    async registerDevice() {
      let res = await app.inject({ method: 'GET', url: '/api/session' });
      let cookie = cookieOf(res);
      res = await app.inject({ method: 'POST', url: '/api/session', headers: { cookie, 'x-csrf-token': res.json().csrfToken }, payload: { password: PASSWORD } });
      assert.equal(res.statusCode, 200);
      cookie = cookieOf(res, cookie);
      res = await app.inject({ method: 'GET', url: '/api/session', headers: { cookie } });
      cookie = cookieOf(res, cookie);
      const csrfToken = res.json().csrfToken;
      res = await app.inject({ method: 'POST', url: '/api/devices', headers: { cookie, 'x-csrf-token': csrfToken }, payload: { displayName: 'config-tags', platform: 'linux' } });
      assert.equal(res.statusCode, 201);
      return res.json();
    },
    async close() {
      routes.close();
      await app.close();
      bridge.close();
      store.close();
      fs.rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

test('center routes: snapshot/deployments return opaque per-domain ETags and 304 only after device auth', async () => {
  const center = await openCenter();
  try {
    const { deviceId, deviceToken } = await center.registerDevice();
    const headers = { authorization: `Bearer ${deviceToken}`, 'x-device-id': deviceId };
    center.plans.set(deviceId, [{ deviceId, installationId: 'cap-1', operationId: 'op-1', planId: 'plan-1', desiredRevision: 1,
      action: 'install', targetVersion: '1.0.0', manifest: { name: 'cap' }, lockfile: { lockfileVersion: 3 } }]);

    // 首次：bootstrap 返回 snapshotTag，与 GET /api/host/snapshot 的 ETag 同口径。
    const boot = await center.app.inject({ method: 'POST', url: '/api/host/bootstrap', headers,
      payload: { deviceId, capabilityProtocol: 1, bots: [{ deviceId, botId: 'bot-a', name: 'Alpha', isPrimary: true }] } });
    assert.equal(boot.statusCode, 200);
    assert.match(boot.json().snapshotTag, SNAPSHOT_TAG_RE);
    const first = await center.app.inject({ method: 'GET', url: '/api/host/snapshot', headers });
    assert.equal(first.statusCode, 200);
    assert.equal(first.headers.etag, boot.json().snapshotTag);
    assert.equal(first.headers['cache-control'], 'no-store');
    assert.deepEqual(first.json(), boot.json().snapshot);
    assert.ok(!first.headers.etag.includes(deviceToken));
    const snapshotTag = first.headers.etag;

    const plansFirst = await center.app.inject({ method: 'GET', url: '/api/host/deployments', headers });
    assert.equal(plansFirst.statusCode, 200);
    assert.match(plansFirst.headers.etag, DEPLOYMENTS_TAG_RE);
    assert.equal(plansFirst.json().length, 1);
    const deploymentsTag = plansFirst.headers.etag;

    // 未变：鉴权通过的条件读回 304 空正文（含代理改写的弱标签形式）。
    for (const ifNoneMatch of [snapshotTag, `W/${snapshotTag}`, `"other-${'x'.repeat(43)}", ${snapshotTag}`]) {
      const res = await center.app.inject({ method: 'GET', url: '/api/host/snapshot', headers: { ...headers, 'if-none-match': ifNoneMatch } });
      assert.equal(res.statusCode, 304, ifNoneMatch);
      assert.equal(res.body, '');
    }
    const plans304 = await center.app.inject({ method: 'GET', url: '/api/host/deployments', headers: { ...headers, 'if-none-match': deploymentsTag } });
    assert.equal(plans304.statusCode, 304);
    assert.equal(plans304.body, '');

    // "*" 不等于持有标签；旧 Host（无 If-None-Match）照旧拿整包。
    const star = await center.app.inject({ method: 'GET', url: '/api/host/snapshot', headers: { ...headers, 'if-none-match': '*' } });
    assert.equal(star.statusCode, 200);
    const legacyHost = await center.app.inject({ method: 'GET', url: '/api/host/snapshot', headers });
    assert.equal(legacyHost.statusCode, 200);
    assert.deepEqual(legacyHost.json(), first.json());

    // 鉴权失败绝不回 304，也不泄露标签。
    for (const badHeaders of [
      { 'if-none-match': snapshotTag },
      { authorization: `Bearer ${'z'.repeat(43)}`, 'x-device-id': deviceId, 'if-none-match': snapshotTag },
    ]) {
      const res = await center.app.inject({ method: 'GET', url: '/api/host/snapshot', headers: badHeaders });
      assert.equal(res.statusCode, 401);
      assert.equal(res.headers.etag, undefined);
      const plansRes = await center.app.inject({ method: 'GET', url: '/api/host/deployments', headers: { ...badHeaders, 'if-none-match': deploymentsTag } });
      assert.equal(plansRes.statusCode, 401);
    }

    // 仅快照变化：快照换标签，部署仍 304。
    center.store.putBotCwd(deviceId, 'bot-a', 0, '/srv/bot-a');
    const snapChanged = await center.app.inject({ method: 'GET', url: '/api/host/snapshot', headers: { ...headers, 'if-none-match': snapshotTag } });
    assert.equal(snapChanged.statusCode, 200);
    assert.notEqual(snapChanged.headers.etag, snapshotTag);
    assert.match(snapChanged.headers.etag, SNAPSHOT_TAG_RE);
    const plansSame = await center.app.inject({ method: 'GET', url: '/api/host/deployments', headers: { ...headers, 'if-none-match': deploymentsTag } });
    assert.equal(plansSame.statusCode, 304);

    // 仅计划内容变化（同一 planId/desiredRevision，lockfile 不同）：部署换标签，快照 304。
    const newSnapshotTag = snapChanged.headers.etag;
    center.plans.set(deviceId, [{ ...center.plans.get(deviceId)[0], lockfile: { lockfileVersion: 3, packages: { '': { version: '1.0.1' } } } }]);
    const plansChanged = await center.app.inject({ method: 'GET', url: '/api/host/deployments', headers: { ...headers, 'if-none-match': deploymentsTag } });
    assert.equal(plansChanged.statusCode, 200);
    assert.notEqual(plansChanged.headers.etag, deploymentsTag);
    assert.equal(plansChanged.json()[0].lockfile.packages[''].version, '1.0.1');
    const snapSame = await center.app.inject({ method: 'GET', url: '/api/host/snapshot', headers: { ...headers, 'if-none-match': newSnapshotTag } });
    assert.equal(snapSame.statusCode, 304);

    // 标签按域隔离：快照标签不能让部署域判未变。
    const crossDomain = await center.app.inject({ method: 'GET', url: '/api/host/deployments', headers: { ...headers, 'if-none-match': newSnapshotTag } });
    assert.equal(crossDomain.statusCode, 200);
  } finally {
    await center.close();
  }
});
