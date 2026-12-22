// Host 配置快照与部署计划按变化下载：纯规则、center-client HTTP 条件读（含强弱 304 与不一致拒绝）、
// Center 鉴权后按域 HMAC ETag、以及真实 openHostService 装配回归（撤权顺序/部署失败恢复/标签不一致恢复/稳定 304、
// 普通能力部署隔离、冷启动交错收敛、同版本不同内容选包及强制升级取消恢复）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerAuth } from '../../center-server/auth.js';
import { registerRoutes } from '../../center-server/routes.js';
import { connectCenter } from '../../host-core/center-client.js';
import {
  canReuseStable,
  isStableApply,
  normalizeConfigTag,
  sameConfigTag,
} from '../../host-core/center-config-sync.js';
import { createControlClient } from '../../host-core/control-client.js';
import { openHost } from '../../host-core/host.js';
import { openHostService } from '../../host-core/host-service.js';
import { openManagedInstaller } from '../../host-core/managed-install/index.js';
import { digest } from '../../host-core/managed-install/archive.js';
import { openRelayRegistry } from '../../host-core/relay-registry.js';
import { openRelayServer } from '../../host-core/relay-server.js';
import { registerApiProvider } from '../../host-core/node_modules/@earendil-works/pi-ai/dist/compat.js';
import { createAssistantMessageEventStream } from '../../host-core/node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const tar = createRequire(new URL('../../host-core/package.json', import.meta.url))('tar');
const PASSWORD = 'owner-password-for-config-tags';
const SNAPSHOT_TAG_RE = /^"snapshot-[A-Za-z0-9_-]{43}"$/;
const DEPLOYMENTS_TAG_RE = /^"deployments-[A-Za-z0-9_-]{43}"$/;
const DEVICE_ID = 'device-config-tags';
const DEVICE_TOKEN = 'd'.repeat(40);

function tagOf(kind, value) {
  return `"${kind}-${createHash('sha256').update(JSON.stringify(value)).digest('base64url')}"`;
}

function removeDirSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
}

function postLocalJson(urlString, bearerToken, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(urlString, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

// ---------------------------------------------------------------------------
// 1. 标签校验与稳定基准门禁（纯规则）
// ---------------------------------------------------------------------------

test('config sync: tag format and strong/weak equivalence', () => {
  const strong = '"snapshot-' + 'a'.repeat(43) + '"';
  const weak = 'W/' + strong;
  const other = '"snapshot-' + 'b'.repeat(43) + '"';
  assert.equal(normalizeConfigTag(strong), strong);
  assert.equal(normalizeConfigTag(weak), weak);
  assert.equal(sameConfigTag(strong, strong), true);
  assert.equal(sameConfigTag(strong, weak), true);
  assert.equal(sameConfigTag(weak, strong), true);
  assert.equal(sameConfigTag(strong, other), false);
  assert.equal(sameConfigTag(strong, undefined), false);
  for (const bad of [null, undefined, '', '*', '"short"', '"has space in it ok?"', '"' + 'a'.repeat(200) + '"', 'w/' + strong, 'unquoted-' + 'a'.repeat(40), 42]) {
    assert.equal(normalizeConfigTag(bad), null, String(bad));
    assert.equal(sameConfigTag(bad, strong), false, String(bad));
  }
});

test('config sync: baseline recording and reuse reject non-success, pin-pending, legacy and reconnect states', () => {
  const snapTag = '"snapshot-' + 'a'.repeat(43) + '"';
  const depTag = '"deployments-' + 'b'.repeat(43) + '"';
  const makeApply = () => ({
    snapshot: { revision: 7 },
    snapshotTag: snapTag,
    deploymentsTag: depTag,
    planning: { waiting: false, planned: ['cap-1'], failed: [] },
    receipt: { status: 'applied', appliedRevision: 7, error: null, bots: [{ botId: 'bot-a', status: 'applied' }], capabilityErrors: [] },
    pendingTurnRestore: null,
  });
  assert.equal(isStableApply(makeApply()), true);
  for (const [name, mutate] of Object.entries({
    'waiting-idle runtime': (i) => { i.receipt = { ...i.receipt, status: 'waiting-idle', appliedRevision: null }; },
    'waiting-idle bot': (i) => { i.receipt = { ...i.receipt, bots: [{ botId: 'bot-a', status: 'waiting-idle' }] }; },
    'failed bot': (i) => { i.receipt = { ...i.receipt, bots: [{ botId: 'bot-a', status: 'failed' }] }; },
    'deployment waiting-idle': (i) => { i.planning = { ...i.planning, waiting: true }; },
    'deployment failed': (i) => { i.planning = { ...i.planning, failed: ['cap-1'] }; },
    'capability activation error': (i) => { i.receipt = { ...i.receipt, capabilityErrors: [{ botId: 'bot-a', installationId: 'cap-1' }] }; },
    'receipt error': (i) => { i.receipt = { ...i.receipt, error: { code: 'X', message: 'x' } }; },
    'revision mismatch': (i) => { i.receipt = { ...i.receipt, appliedRevision: 6 }; },
    'pending pin restore': (i) => { i.pendingTurnRestore = { code: 'TURN_RECOVERY_REQUIRED', message: 'x' }; },
    'legacy Center without tags': (i) => { i.deploymentsTag = null; },
  })) {
    const input = makeApply();
    mutate(input);
    assert.equal(isStableApply(input), false, name);
  }

  const client = {};
  const stable = { client, generation: 3, revision: 7, linkUrl: 'wss://center.example/link', snapshotTag: snapTag, deploymentsTag: depTag, receipt: {} };
  const makeCtx = () => ({
    client, generation: 3, state: { state: 'ready', appliedRevision: 7, error: null },
    pendingTurnRestore: null, schedulerResumed: true, linkUrl: 'wss://center.example/link', linkOnline: true,
  });
  assert.equal(canReuseStable(stable, makeCtx()), true);
  assert.equal(canReuseStable(null, makeCtx()), false);
  for (const [name, mutate] of Object.entries({
    'reconnected client': (c) => { c.client = {}; },
    'new generation': (c) => { c.generation = 4; },
    'disconnected': (c) => { c.client = null; },
    'error visible': (c) => { c.state = { ...c.state, error: { code: 'CENTER_APPLY_FAILED' } }; },
    'not ready': (c) => { c.state = { ...c.state, state: 'connecting', appliedRevision: null }; },
    'appliedRevision changed': (c) => { c.state = { ...c.state, appliedRevision: 6 }; },
    'pin restore pending': (c) => { c.pendingTurnRestore = { code: 'TURN_RECOVERY_REQUIRED' }; },
    'scheduler not resumed': (c) => { c.schedulerResumed = false; },
    'relay offline': (c) => { c.linkOnline = false; },
    'linkUrl changed': (c) => { c.linkUrl = 'wss://center.example/other'; },
  })) {
    const ctx = makeCtx();
    mutate(ctx);
    assert.equal(canReuseStable(stable, ctx), false, name);
  }
});

// ---------------------------------------------------------------------------
// 2. center-client 真实 HTTP 条件读（强弱 304 等价、不一致/缺标签拒绝且不盲目重试、旧 Center 兼容）
// ---------------------------------------------------------------------------

async function startFakeCenter(handler) {
  const sseStreams = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/api/host/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write('event: heartbeat\ndata: {}\n\n');
      sseStreams.push(res);
      return;
    }
    handler(req, res);
  });
  let serverListening = false;
  let client = null;
  const closeAll = async ({ swallow = false } = {}) => {
    const errors = [];
    const run = async (fn) => {
      try { await fn(); }
      catch (err) { if (!swallow) errors.push(err); }
    };
    if (client) { const c = client; client = null; await run(() => c.close()); }
    for (const stream of sseStreams) { try { stream.end(); } catch { /* ignore */ } }
    sseStreams.length = 0;
    if (serverListening) {
      serverListening = false;
      await run(() => {
        const closing = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections?.();
        return closing;
      });
    } else {
      server.closeAllConnections?.();
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'fake center close failed');
  };
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    serverListening = true;
    const { port } = server.address();
    client = await connectCenter({ centerUrl: `http://127.0.0.1:${port}`, deviceId: DEVICE_ID, deviceToken: DEVICE_TOKEN });
  } catch (err) {
    await closeAll({ swallow: true });
    throw err;
  }
  return { client, close: () => closeAll() };
}

test('center-client: conditional reads send If-None-Match, accept strong/weak-equivalent 304, and keep legacy methods', async () => {
  const snapshotTag = '"snapshot-' + 'S'.repeat(43) + '"';
  const deploymentsTag = '"deployments-' + 'D'.repeat(43) + '"';
  const seen = [];
  let weak304 = false;
  const center = await startFakeCenter((req, res) => {
    seen.push({ url: req.url, ifNoneMatch: req.headers['if-none-match'] ?? null, authorization: req.headers.authorization, deviceId: req.headers['x-device-id'] });
    const [tag, body] = req.url === '/api/host/snapshot' ? [snapshotTag, { protocol: 1, deviceId: DEVICE_ID, revision: 1 }] : [deploymentsTag, []];
    if (req.headers['if-none-match']?.replace(/^W\//, '') === tag) {
      res.writeHead(304, { ETag: weak304 ? 'W/' + tag : tag, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: tag, 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  });
  try {
    const first = await center.client.getSnapshotIfChanged(null);
    assert.deepEqual(first, { notModified: false, etag: snapshotTag, value: { protocol: 1, deviceId: DEVICE_ID, revision: 1 } });
    assert.deepEqual(await center.client.getSnapshotIfChanged(first.etag), { notModified: true, etag: snapshotTag });
    // 代理把 304 的 ETag 改写为弱标签（强/弱等价）时同样接受。
    weak304 = true;
    const weakRes = await center.client.getSnapshotIfChanged(first.etag);
    assert.equal(weakRes.notModified, true);
    assert.equal(weakRes.etag, 'W/' + snapshotTag);
    assert.equal(sameConfigTag(weakRes.etag, first.etag), true);
    // 请求带弱标签、服务端回强标签同样等价。
    weak304 = false;
    assert.deepEqual(await center.client.getDeploymentsIfChanged('W/' + deploymentsTag), { notModified: true, etag: deploymentsTag });
    // 旧方法保持原契约：不发 If-None-Match、返回裸正文。
    assert.deepEqual(await center.client.getSnapshot(), { protocol: 1, deviceId: DEVICE_ID, revision: 1 });
    assert.deepEqual(await center.client.getDeployments(), []);
    assert.deepEqual(seen.map((item) => [item.url, item.ifNoneMatch]), [
      ['/api/host/snapshot', null],
      ['/api/host/snapshot', snapshotTag],
      ['/api/host/snapshot', snapshotTag],
      ['/api/host/deployments', 'W/' + deploymentsTag],
      ['/api/host/snapshot', null],
      ['/api/host/deployments', null],
    ]);
    for (const item of seen) {
      assert.equal(item.authorization, `Bearer ${DEVICE_TOKEN}`);
      assert.equal(item.deviceId, DEVICE_ID);
      assert.ok(!String(item.ifNoneMatch ?? '').includes(DEVICE_TOKEN));
    }
  } finally {
    await center.close();
  }
});

test('center-client: 304 mismatched or missing ETag rejects without blind retry; legacy Center and 401 handled', async () => {
  const sentTag = '"snapshot-' + 'S'.repeat(43) + '"';
  const wrongTag = '"snapshot-' + 'W'.repeat(43) + '"';
  let mode = 'legacy';
  let hits = 0;
  const center = await startFakeCenter((req, res) => {
    hits += 1;
    if (mode === 'legacy') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ protocol: 1, deviceId: DEVICE_ID, revision: 2 }));
    } else if (mode === 'bad-200-tag') {
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"not a valid tag"' });
      res.end('[]');
    } else if (mode === '304-mismatch') {
      res.writeHead(304, { ETag: wrongTag });
      res.end();
    } else if (mode === '304-missing-etag') {
      res.writeHead(304);
      res.end();
    } else if (mode === '204') {
      res.writeHead(204);
      res.end();
    } else {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNAUTHENTICATED' } }));
    }
  });
  try {
    assert.deepEqual(await center.client.getSnapshotIfChanged(sentTag), { notModified: false, etag: null, value: { protocol: 1, deviceId: DEVICE_ID, revision: 2 } });
    mode = 'bad-200-tag';
    assert.deepEqual(await center.client.getDeploymentsIfChanged(null), { notModified: false, etag: null, value: [] });

    // 真实 HTTP 304 回显不同标签 -> 明确拒绝，且只发 1 次请求不盲目重试。
    mode = '304-mismatch';
    hits = 0;
    await assert.rejects(center.client.getSnapshotIfChanged(sentTag), { code: 'CENTER_REQUEST_FAILED' });
    assert.equal(hits, 1);

    // 真实 HTTP 304 缺失 ETag -> 保守拒绝，且只发 1 次请求不盲目重试。
    mode = '304-missing-etag';
    hits = 0;
    await assert.rejects(center.client.getSnapshotIfChanged(sentTag), { code: 'CENTER_REQUEST_FAILED' });
    assert.equal(hits, 1);

    // 未发 If-None-Match 却收到 304 或 204 -> 拒绝。
    await assert.rejects(center.client.getSnapshotIfChanged(null), { code: 'CENTER_REQUEST_FAILED' });
    mode = '204';
    await assert.rejects(center.client.getDeploymentsIfChanged(null), { code: 'CENTER_REQUEST_FAILED' });

    // 401 走鉴权失败断连，绝不当作未变。
    mode = 'unauthorized';
    await assert.rejects(center.client.getSnapshotIfChanged(sentTag), { code: 'UNAUTHORIZED' });
  } finally {
    await center.close();
  }
});

// ---------------------------------------------------------------------------
// 3. Center 路由：鉴权后按域 HMAC ETag、no-store、304 与单域变化、旧 Host 兼容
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
  let store = null;
  let bridge = null;
  let app = null;
  let routes = null;
  const closeAll = async ({ swallow = false } = {}) => {
    const errors = [];
    const run = async (fn) => {
      try { await fn(); }
      catch (err) { if (!swallow) errors.push(err); }
    };
    if (routes) { const r = routes; routes = null; await run(() => r.close()); }
    if (app) { const a = app; app = null; await run(() => a.close()); }
    if (bridge) { const b = bridge; bridge = null; await run(() => b.close()); }
    if (store) { const s = store; store = null; await run(() => s.close()); }
    await run(() => removeDirSafe(dataRoot));
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'center close failed');
  };
  const plans = new Map();
  try {
    store = openCenterStore({ dataRoot, encryptionKey: new Uint8Array(32).fill(9) });
    bridge = openHostBridge({ dataRoot, store, linkUrl: 'wss://127.0.0.1:1', relay: { getStatus: () => ({ onlineDeviceIds: [] }) } });
    const packages = {
      reconcileDevice: async () => {},
      listDeploymentPlans: async (deviceId) => structuredClone(plans.get(deviceId) ?? []),
    };
    app = Fastify({ logger: false });
    const status = { INVALID_ARGUMENT: 400, VALIDATION_FAILED: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, CSRF_INVALID: 403 };
    app.setErrorHandler((error, req, reply) => {
      let code = error.code;
      if (code === 'FST_CSRF_INVALID_TOKEN' || code === 'FST_CSRF_MISSING_SECRET') code = 'CSRF_INVALID';
      else if (error.statusCode === 400 && !status[code]) code = 'INVALID_ARGUMENT';
      if (!status[code]) code = 'INTERNAL_ERROR';
      reply.code(status[code] || 500).send({ error: { code } });
    });
    await registerAuth(app, { sessionKey: randomBytes(32), ownerPasswordHash: ownerPasswordHash(PASSWORD) });
    routes = registerRoutes(app, { store, packages, bridge, execution: {}, oauth: {}, linkUrl: 'wss://127.0.0.1:1', turns: {} });
    await app.ready();
  } catch (err) {
    await closeAll({ swallow: true });
    throw err;
  }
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
      res = await app.inject({ method: 'POST', url: '/api/devices', headers: { cookie, 'x-csrf-token': res.json().csrfToken }, payload: { displayName: 'config-tags', platform: 'linux' } });
      assert.equal(res.statusCode, 201);
      return res.json();
    },
    close: () => closeAll(),
  };
}

test('center routes: snapshot/deployments return opaque per-domain ETags, no-store, and 304 only after device auth', async () => {
  const center = await openCenter();
  try {
    const { deviceId, deviceToken } = await center.registerDevice();
    const headers = { authorization: `Bearer ${deviceToken}`, 'x-device-id': deviceId };
    center.plans.set(deviceId, [{ deviceId, installationId: 'cap-1', operationId: 'op-1', planId: 'plan-1', desiredRevision: 1,
      action: 'install', targetVersion: '1.0.0', manifest: { name: 'cap' }, lockfile: { lockfileVersion: 3 } }]);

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
    assert.equal(plansFirst.headers['cache-control'], 'no-store');
    const deploymentsTag = plansFirst.headers.etag;

    // 未变：鉴权通过的条件读回 304 空正文并携带 ETag 与 no-store（含 W/ 与列表形式）。
    for (const ifNoneMatch of [snapshotTag, `W/${snapshotTag}`, `"other-${'x'.repeat(43)}", ${snapshotTag}`]) {
      const res = await center.app.inject({ method: 'GET', url: '/api/host/snapshot', headers: { ...headers, 'if-none-match': ifNoneMatch } });
      assert.equal(res.statusCode, 304, ifNoneMatch);
      assert.equal(res.body, '');
      assert.equal(res.headers.etag, snapshotTag);
      assert.equal(res.headers['cache-control'], 'no-store');
    }
    const plans304 = await center.app.inject({ method: 'GET', url: '/api/host/deployments', headers: { ...headers, 'if-none-match': deploymentsTag } });
    assert.equal(plans304.statusCode, 304);
    assert.equal(plans304.body, '');
    assert.equal(plans304.headers.etag, deploymentsTag);
    assert.equal(plans304.headers['cache-control'], 'no-store');

    // "*" 不判未变；旧 Host（无 If-None-Match）拿整包。
    assert.equal((await center.app.inject({ method: 'GET', url: '/api/host/snapshot', headers: { ...headers, 'if-none-match': '*' } })).statusCode, 200);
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
    assert.equal((await center.app.inject({ method: 'GET', url: '/api/host/deployments', headers: { ...headers, 'if-none-match': deploymentsTag } })).statusCode, 304);

    // 仅计划内容变化（同一 planId/desiredRevision，lockfile 不同）：部署换标签，快照仍 304。
    const newSnapshotTag = snapChanged.headers.etag;
    center.plans.set(deviceId, [{ ...center.plans.get(deviceId)[0], lockfile: { lockfileVersion: 3, packages: { '': { version: '1.0.1' } } } }]);
    const plansChanged = await center.app.inject({ method: 'GET', url: '/api/host/deployments', headers: { ...headers, 'if-none-match': deploymentsTag } });
    assert.equal(plansChanged.statusCode, 200);
    assert.notEqual(plansChanged.headers.etag, deploymentsTag);
    assert.equal(plansChanged.json()[0].lockfile.packages[''].version, '1.0.1');
    assert.equal((await center.app.inject({ method: 'GET', url: '/api/host/snapshot', headers: { ...headers, 'if-none-match': newSnapshotTag } })).statusCode, 304);

    // 跨域标签隔离：快照标签不能让部署域判未变。
    assert.equal((await center.app.inject({ method: 'GET', url: '/api/host/deployments', headers: { ...headers, 'if-none-match': newSnapshotTag } })).statusCode, 200);
  } finally {
    await center.close();
  }
});

// ---------------------------------------------------------------------------
// 4. 真实 openHostService 装配回归：撤权顺序、部署失败恢复、单域变化、304 标签不一致恢复
// ---------------------------------------------------------------------------

async function openHarness(makeSnapshot, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'el-host-config-sync-'));
  const dataRoot = path.join(root, 'host');
  const relayRoot = path.join(root, 'relay');
  let relay = null;
  let server = null;
  let serverListening = false;
  let service = null;
  const state = {
    snapshot: null,
    deployments: [],
    deploymentsTagOverride: null,
    onDeployments: null,
    nextBadSnapshot304: null,
    artifacts: new Map(),
    deploymentReceipts: [],
    botsSyncPayloads: [],
    bootstrapCount: 0,
    scheduleConnections: [],
    onBotsSync: null,
    onDeploymentReceipt: null,
    sseStreams: [],
    requests: [],
    receipts: [],
    webhookPolls: 0,
    taskPolls: 0,
  };
  const pushConfigChanged = () => {
    for (const stream of state.sseStreams) {
      if (!stream.destroyed && !stream.writableEnded) stream.write('event: config-changed\ndata: {}\n\n');
    }
  };
  const closeAll = async ({ swallow = false } = {}) => {
    const errors = [];
    const run = async (fn) => {
      try { await fn(); }
      catch (err) { if (!swallow) errors.push(err); }
    };
    if (service) { const s = service; service = null; await run(() => s.close()); }
    for (const stream of state.sseStreams) { try { stream.end(); } catch { /* ignore */ } }
    state.sseStreams.length = 0;
    if (server) {
      const srv = server;
      const listening = serverListening;
      server = null;
      serverListening = false;
      if (listening) {
        await run(() => {
          const closing = new Promise((resolve) => srv.close(resolve));
          srv.closeAllConnections?.();
          return closing;
        });
      } else {
        srv.closeAllConnections?.();
      }
    }
    if (relay) { const r = relay; relay = null; await run(() => r.close()); }
    await run(() => removeDirSafe(root));
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'harness close failed');
  };

  let deviceId;
  let bot;
  let hostCtx = {};
  const deviceToken = 'd'.repeat(40);
  const controlToken = 'c'.repeat(40);
  const currentSnapshotTag = () => tagOf('snapshot', state.snapshot);
  const currentDeploymentsTag = () => state.deploymentsTagOverride ?? tagOf('deployments', state.deployments);

  try {
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(relayRoot, { recursive: true });

    const probe = openHost({ dataRoot });
    try {
      deviceId = probe.deviceId;
      if (options.setupHost) {
        hostCtx = options.setupHost({ host: probe, dataRoot }) ?? {};
        bot = hostCtx.bot ?? probe.listBots()[0];
      } else {
        bot = probe.listBots()[0] ?? probe.createBot({ requestId: 'req-init-bot', role: 'Tester', cwd: dataRoot, makePrimary: true });
      }
    } finally {
      probe.close();
    }
    hostCtx.afterHostClose?.({ dataRoot });

    const registry = openRelayRegistry({ dataRoot: relayRoot });
    try { registry.register({ deviceId, token: deviceToken }); }
    finally { registry.close(); }
    relay = await openRelayServer({ dataRoot: relayRoot, port: 0 });
    if (makeSnapshot) state.snapshot = makeSnapshot({ deviceId, bot, hostCtx, linkUrl: relay.url });
    if (options.initState) {
      await options.initState({
        deviceId, bot, hostCtx, linkUrl: relay.url, root, state, pushConfigChanged, getService: () => service,
      });
    }

    server = http.createServer(async (req, res) => {
      try {
        const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
        if (pathname === '/api/host/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
          res.write('event: heartbeat\ndata: {}\n\n');
          state.sseStreams.push(res);
          return;
        }
        if (pathname === '/api/host/bootstrap') {
          await readJsonBody(req);
          state.bootstrapCount += 1;
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ snapshot: state.snapshot, snapshotTag: currentSnapshotTag() }));
          return;
        }
        if (pathname === '/api/host/bots-sync') {
          const body = await readJsonBody(req);
          state.botsSyncPayloads.push(body);
          if (state.onBotsSync) await state.onBotsSync(body);
          res.writeHead(204);
          res.end();
          return;
        }
        if (pathname === '/api/host/snapshot') {
          const ifNoneMatch = req.headers['if-none-match'] ?? null;
          if (ifNoneMatch && state.nextBadSnapshot304 !== null) {
            const badTag = state.nextBadSnapshot304;
            state.nextBadSnapshot304 = null;
            state.requests.push({ url: '/api/host/snapshot', ifNoneMatch, status: 304, badTag });
            const headers = badTag ? { ETag: badTag, 'Cache-Control': 'no-store' } : { 'Cache-Control': 'no-store' };
            res.writeHead(304, headers);
            res.end();
            return;
          }
          const tag = currentSnapshotTag();
          if (ifNoneMatch?.replace(/^W\//, '') === tag) {
            state.requests.push({ url: '/api/host/snapshot', ifNoneMatch, status: 304 });
            res.writeHead(304, { ETag: tag, 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          state.requests.push({ url: '/api/host/snapshot', ifNoneMatch, status: 200 });
          res.writeHead(200, { 'Content-Type': 'application/json', ETag: tag, 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(state.snapshot));
          return;
        }
        if (pathname === '/api/host/deployments') {
          const ifNoneMatch = req.headers['if-none-match'] ?? null;
          if (state.onDeployments) {
            const handled = await state.onDeployments(req, res, ifNoneMatch);
            if (handled !== false || res.destroyed || res.writableEnded) return;
          }
          const tag = currentDeploymentsTag();
          if (ifNoneMatch?.replace(/^W\//, '') === tag) {
            state.requests.push({ url: '/api/host/deployments', ifNoneMatch, status: 304 });
            res.writeHead(304, { ETag: tag, 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          state.requests.push({ url: '/api/host/deployments', ifNoneMatch, status: 200 });
          res.writeHead(200, { 'Content-Type': 'application/json', ETag: tag, 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(state.deployments));
          return;
        }
        if (pathname === '/api/host/deployments/receipt') {
          const body = await readJsonBody(req);
          state.deploymentReceipts.push(body);
          state.onDeploymentReceipt?.(body);
          res.writeHead(204);
          res.end();
          return;
        }
        if (pathname.startsWith('/api/host/artifacts/')) {
          const bytes = state.artifacts.get(decodeURIComponent(pathname.slice('/api/host/artifacts/'.length)));
          if (!bytes) { res.writeHead(404); res.end(); return; }
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length });
          res.end(bytes);
          return;
        }
        if (pathname === '/api/host/receipt') {
          const body = await readJsonBody(req);
          state.receipts.push(body);
          res.writeHead(204);
          res.end();
          return;
        }
        if (pathname.startsWith('/api/host/providers/') && pathname.endsWith('/auth')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ auth: { apiKey: 'fixture-key' }, source: 'center' }));
          return;
        }
        if (pathname === '/api/host/turns/prepare' || pathname === '/api/host/turns/restore') {
          const body = await readJsonBody(req);
          const setId = `set-rev-${state.snapshot.revision}`;
          const botCaps = new Set((state.snapshot?.bots?.find((b) => b.botId === body.botId)?.capabilities ?? []).map((c) => c.installationId));
          const plans = state.deployments.filter((p) => p.action !== 'disable' && p.action !== 'uninstall' && botCaps.has(p.installationId));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            protocol: 1, botId: body.botId, setId, snapshot: state.snapshot, plans,
            ...(pathname.endsWith('/restore') ? { admission: { admissionId: body.admissionId, setId, admittedAt: new Date().toISOString() } } : {}),
          }));
          return;
        }
        if (pathname === '/api/host/turns/confirm') {
          const body = await readJsonBody(req);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ admissionId: `adm-${body.requestId}`, setId: body.setId, admittedAt: new Date().toISOString() }));
          return;
        }
        if (pathname.startsWith('/api/host/capabilities/') && pathname.endsWith('/tools/list')) {
          await readJsonBody(req);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ tools: [] }));
          return;
        }
        if (pathname === '/api/host/webhook-events/poll') {
          await readJsonBody(req);
          state.webhookPolls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ items: [], nextCursor: null }));
          return;
        }
        if (pathname === '/api/host/task-dispatches/poll') {
          await readJsonBody(req);
          state.taskPolls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ items: [], nextCursor: null }));
          return;
        }
        if (pathname === '/api/host/bot-directory') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ epoch: 'e1', seq: 0, bots: [] }));
          return;
        }
        if (pathname === '/api/host/google/status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ accounts: [] }));
          return;
        }
        await readJsonBody(req);
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
      } catch {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    serverListening = true;
    const { port } = server.address();
    service = await openHostService({
      dataRoot, token: controlToken, port: 0,
      nativeBridge: async () => ({}),
      onScheduleConnection: (online) => state.scheduleConnections.push(online),
      center: { url: `http://127.0.0.1:${port}`, deviceToken },
    });
  } catch (err) {
    // 夹具或 openHostService 初始化失败时必须释放已打开的 server/relay/目录，避免事件循环挂住整套测试。
    await closeAll({ swallow: true });
    throw err;
  }

  const callAction = (installationId, action, botId, requestId) => postLocalJson(`${service.url}/v1/center/action`, controlToken, {
    installationId, action, request: { requestId, deviceId, botId, input: {} },
  });

  return {
    deviceId, bot, hostCtx, controlToken, service, state, relay,
    currentSnapshotTag, currentDeploymentsTag, pushConfigChanged, callAction,
    probeCapAction: (installationId, requestId) => callAction(installationId, 'probe', bot.botId, requestId),
    close: () => closeAll(),
  };
}

test('host-service assembly: config-changed revokes capability before deployments fetch, surfaces failure and recovers', async () => {
  const capEntry = (authorized) => ({
    installationId: 'cap-mcp', kind: 'mcp', target: 'center', targetVersion: '1.0.0',
    enabled: authorized, authorized, revision: authorized ? 1 : 2,
    effectiveConfig: {}, credentialRefs: [], credentialRevisions: {},
  });
  const h = await openHarness(({ deviceId, bot, linkUrl }) => ({
    protocol: 1, deviceId, revision: 1, linkUrl, providers: [], models: {},
    bots: [{ botId: bot.botId, cwd: bot.cwd, model: {}, capabilities: [capEntry(true)] }],
    credentials: {},
  }));
  try {
    assert.equal(h.service.getStatus().center.state, 'ready');
    assert.equal(h.service.getStatus().center.appliedRevision, 1);
    assert.equal(h.service.getStatus().center.error, null);
    // 初始已授权：通过 assertCapabilityAllowed 门禁，走到 action 未定义（404 NOT_FOUND）。
    const beforeRevoke = await h.probeCapAction('cap-mcp', 'req-before');
    assert.equal(beforeRevoke.status, 404);
    assert.equal(beforeRevoke.json.error.code, 'NOT_FOUND');

    // 等待冷启动首轮 webhook/task 轮询落定，再验证稳定态 304/304 不重报回执、不额外唤醒。
    await waitFor(() => h.state.webhookPolls >= 1 && h.state.taskPolls >= 1, { label: 'boot polls' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    h.state.requests.length = 0;
    h.state.receipts.length = 0;
    const stablePollsBefore = { webhook: h.state.webhookPolls, task: h.state.taskPolls };
    h.pushConfigChanged();
    await waitFor(() => h.state.requests.length >= 2, { label: 'first 304 pair' });
    h.pushConfigChanged();
    await waitFor(() => h.state.requests.length >= 4, { label: 'second 304 pair' });
    assert.deepEqual(h.state.requests.slice(0, 2), [
      { url: '/api/host/snapshot', ifNoneMatch: h.currentSnapshotTag(), status: 304 },
      { url: '/api/host/deployments', ifNoneMatch: h.currentDeploymentsTag(), status: 304 },
    ]);
    assert.equal(h.state.receipts.length, 0);
    assert.equal(h.state.webhookPolls, stablePollsBefore.webhook);
    assert.equal(h.state.taskPolls, stablePollsBefore.task);

    // 收到配置变化（撤销 cap-mcp）+ 部署端点返回 500：
    // 必须在访问 /api/host/deployments 之前就完成撤权，且部署失败必须暴露错误、发失败回执并作废旧基准。
    h.state.requests.length = 0;
    h.state.receipts.length = 0;
    const rev1Tag = h.currentSnapshotTag();
    h.state.snapshot = {
      ...h.state.snapshot, revision: 2,
      bots: [{ botId: h.bot.botId, cwd: h.bot.cwd, model: {}, capabilities: [capEntry(false)] }],
    };
    let probeDuringDeployments = null;
    let deploymentsHeaderOnFail = 'unset';
    h.state.onDeployments = async (_req, res, ifNoneMatch) => {
      deploymentsHeaderOnFail = ifNoneMatch;
      // 此时部署尚未返回：若原契约保持，revokeCenterCapabilities 已先同步删除授权。
      probeDuringDeployments = await h.probeCapAction('cap-mcp', 'req-during-dep');
      h.state.requests.push({ url: '/api/host/deployments', ifNoneMatch, status: 500 });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR' } }));
    };
    h.pushConfigChanged();

    const failedReceipt = await waitFor(
      () => h.state.receipts.find((item) => item.status === 'failed'),
      { label: 'failed runtime receipt' },
    );
    assert.equal(deploymentsHeaderOnFail, null);
    assert.equal(probeDuringDeployments?.status, 409);
    assert.equal(probeDuringDeployments?.json?.error?.code, 'EXTENSION_DISABLED');
    assert.equal(failedReceipt.revision, 2);
    assert.equal(failedReceipt.appliedRevision, 1);
    assert.equal(h.service.getStatus().center.error?.code, 'CENTER_APPLY_FAILED');
    assert.deepEqual(h.state.requests.slice(0, 2), [
      { url: '/api/host/snapshot', ifNoneMatch: rev1Tag, status: 200 },
      { url: '/api/host/deployments', ifNoneMatch: null, status: 500 },
    ]);

    // 恢复部署端点：自动 1s 重试必须无条件全读（旧基准已作废），最终收敛至 revision 2 并恢复稳定 304。
    h.state.onDeployments = null;
    await waitFor(
      () => h.state.receipts.some((item) => item.revision === 2 && item.status === 'applied')
        && h.service.getStatus().center.appliedRevision === 2
        && h.service.getStatus().center.error === null,
      { label: 'recovered applied state' },
    );
    const recoverySnaps = h.state.requests.slice(2).filter((item) => item.url === '/api/host/snapshot');
    const recoveryDeps = h.state.requests.slice(2).filter((item) => item.url === '/api/host/deployments');
    assert.ok(recoverySnaps.length >= 1 && recoverySnaps.every((item) => item.ifNoneMatch === null));
    assert.ok(recoveryDeps.length >= 1 && recoveryDeps.every((item) => item.ifNoneMatch === null));
    assert.equal(h.service.getStatus().center.state, 'ready');
    assert.equal(h.service.getStatus().center.appliedRevision, 2);
    assert.equal(h.service.getStatus().center.error, null);

    // 恢复稳定后再次核对回到两域 304。
    h.state.requests.length = 0;
    h.pushConfigChanged();
    await waitFor(() => h.state.requests.length >= 2, { label: 'post-recovery 304 pair' });
    assert.deepEqual(h.state.requests.slice(0, 2), [
      { url: '/api/host/snapshot', ifNoneMatch: h.currentSnapshotTag(), status: 304 },
      { url: '/api/host/deployments', ifNoneMatch: h.currentDeploymentsTag(), status: 304 },
    ]);
  } finally {
    await h.close();
  }
});

test('host-service assembly: deployments-only change re-reads snapshot without double deployments read; mismatched 304 recovers', async () => {
  const h = await openHarness(({ deviceId, bot, linkUrl }) => ({
    protocol: 1, deviceId, revision: 1, linkUrl, providers: [], models: {},
    bots: [{ botId: bot.botId, cwd: bot.cwd, model: {}, capabilities: [] }],
    credentials: {},
  }));
  try {
    const rev1Tag = h.currentSnapshotTag();
    const depTag1 = h.currentDeploymentsTag();
    const depTag2 = '"deployments-' + 'N'.repeat(43) + '"';

    // 仅部署域变化：snapshot 304 -> deployments 200(新标签) -> snapshot 全读 -> 直接应用（不重复读 deployments）。
    h.state.requests.length = 0;
    h.state.deploymentsTagOverride = depTag2;
    h.pushConfigChanged();
    await waitFor(() => h.state.requests.length >= 3, { label: 'deployments-only refresh' });
    // 再推一次 config-changed：证明首轮应用完成并记录了新部署标签，本轮回到两域 304。
    h.pushConfigChanged();
    await waitFor(
      () => h.state.requests.some((item) => item.url === '/api/host/deployments' && item.ifNoneMatch === depTag2 && item.status === 304),
      { label: '304 with new deployments tag' },
    );
    assert.deepEqual(h.state.requests.slice(0, 5), [
      { url: '/api/host/snapshot', ifNoneMatch: rev1Tag, status: 304 },
      { url: '/api/host/deployments', ifNoneMatch: depTag1, status: 200 },
      { url: '/api/host/snapshot', ifNoneMatch: null, status: 200 },
      { url: '/api/host/snapshot', ifNoneMatch: rev1Tag, status: 304 },
      { url: '/api/host/deployments', ifNoneMatch: depTag2, status: 304 },
    ]);

    // 真实 HTTP 304 回显不一致 ETag：拒判未变、不触碰 deployments、作废基准并走重试全读恢复至 revision 2。
    h.state.requests.length = 0;
    h.state.receipts.length = 0;
    h.state.snapshot = { ...h.state.snapshot, revision: 2 };
    h.state.nextBadSnapshot304 = '"snapshot-' + 'X'.repeat(43) + '"';
    h.pushConfigChanged();

    await waitFor(
      () => h.state.receipts.some((item) => item.revision === 2 && item.status === 'applied')
        && h.service.getStatus().center.appliedRevision === 2
        && h.service.getStatus().center.error === null,
      { label: 'recovery after mismatched 304 ETag' },
    );
    assert.ok(h.state.receipts.some((item) => item.status === 'failed'), 'mismatched 304 should surface failure before retry');
    assert.deepEqual(h.state.requests.slice(0, 3).map(({ url, ifNoneMatch, status }) => ({ url, ifNoneMatch, status })), [
      { url: '/api/host/snapshot', ifNoneMatch: rev1Tag, status: 304 },
      { url: '/api/host/snapshot', ifNoneMatch: null, status: 200 },
      { url: '/api/host/deployments', ifNoneMatch: null, status: 200 },
    ]);
    assert.equal(h.service.getStatus().center.state, 'ready');
    assert.equal(h.service.getStatus().center.appliedRevision, 2);
    assert.equal(h.service.getStatus().center.error, null);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// 5. 普通能力部署隔离、冷启动交错收敛、同版本不同内容选包与强制升级取消恢复
// ---------------------------------------------------------------------------

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

async function makeSkillArchive(workDir, { name, body, tag }) {
  const stage = path.join(workDir, `skill-${name}-${tag}`);
  fs.mkdirSync(stage, { recursive: true });
  fs.writeFileSync(path.join(stage, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} ${tag}\n---\n${body}\n`);
  const archive = path.join(workDir, `skill-${name}-${tag}.tgz`);
  await tar.create({ cwd: stage, file: archive, gzip: true, portable: true }, fs.readdirSync(stage));
  const bytes = fs.readFileSync(archive);
  return { bytes, digest: digest(bytes), artifactRef: createHash('sha256').update(bytes).digest('hex'), manifest: { skills: ['.'] } };
}

async function makePluginArchive(workDir, { packageId, pkgName, version, variant, tag }) {
  const stage = path.join(workDir, `plugin-${pkgName}-${version}-${tag}`);
  fs.mkdirSync(stage, { recursive: true });
  const manifest = {
    manifestVersion: 1, id: packageId, version, kind: 'plugin', displayName: pkgName,
    hostApi: '^1.0.0', durableApi: '1.4.0', components: { host: { entry: 'entry.js' } },
    platforms: ['windows', 'linux', 'darwin', 'android'], configSchema: 'config.schema.json',
    stateVersion: 1, contributions: ['context', 'actions'],
    actions: [{ id: 'ping', title: 'Ping', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
  };
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: pkgName, version, type: 'module' }));
  fs.writeFileSync(path.join(stage, 'capability.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(stage, 'config.schema.json'), JSON.stringify({ type: 'object', properties: {}, additionalProperties: false }));
  fs.writeFileSync(path.join(stage, 'entry.js'), [
    'export async function createPlugin({ packageRoot, version }) {',
    '  let bindingSeq = 0;',
    '  return {',
    '    async forBot() {',
    '      const bindingNumber = ++bindingSeq;',
    '      let active = false, closed = false, beforeRequestCount = 0;',
    "      const assertLive = () => { if (!active || closed) throw Object.assign(new Error('plugin binding closed'), { code: 'EXTENSION_DISABLED' }); };",
    '      return {',
    '        durableContributions: {},',
    '        requestContributions: { async beforeRequest() { assertLive(); beforeRequestCount += 1; return {}; } },',
    '        actions: { ping: { inputSchema: { type: "object", properties: {}, additionalProperties: false },',
    `          async execute() { assertLive(); return { ok: true, variant: ${JSON.stringify(variant)}, version, packageRoot, bindingNumber, beforeRequestCount }; } } },`,
    '        async prepare() {},',
    "        async activate() { if (closed) throw Object.assign(new Error('cannot reactivate closed binding'), { code: 'INVALID_STATE' }); active = true; },",
    '        async quiesce() { active = false; closed = true; },',
    '        async close() { active = false; closed = true; },',
    '      };',
    '    },',
    '    async close() {},',
    '  };',
    '}',
  ].join('\n'));
  const archive = path.join(workDir, `plugin-${pkgName}-${version}-${tag}.tgz`);
  await tar.create({ cwd: stage, file: archive, gzip: true, portable: true }, fs.readdirSync(stage));
  const bytes = fs.readFileSync(archive);
  return { bytes, digest: digest(bytes), artifactRef: createHash('sha256').update(bytes).digest('hex'), manifest };
}

function makePlan({ deviceId, installationId, packageId, kind, targetVersion, planId, desiredRevision, action = 'install', artifact = null, target = 'host' }) {
  return {
    protocol: 1, target, deviceId, operationId: `op-${planId}`, installationId, packageId, kind, targetVersion,
    manifest: artifact?.manifest ?? {}, artifactRef: artifact?.artifactRef ?? null, digest: artifact?.digest ?? null,
    resolved: null, integrity: null, lockfile: null, action, planId, desiredRevision,
  };
}

function makeCap(installationId, { kind = 'plugin', target = 'host', version = '1.0.0', enabled = true, authorized = enabled, revision = 1 } = {}) {
  return { installationId, kind, target, targetVersion: version, enabled, authorized, revision, effectiveConfig: {}, credentialRefs: [], credentialRevisions: {} };
}

function registerFixtureProvider(handler) {
  const api = `deploy-iso-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const stream = (model, request, options) => {
    const events = createAssistantMessageEventStream();
    const usage = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    let finished = false;
    const finish = (content, reason, errorMessage) => {
      if (finished) return;
      finished = true;
      const message = { role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, usage, stopReason: reason, timestamp: Date.now(), ...(errorMessage ? { errorMessage } : {}) };
      events.push(reason === 'error' || reason === 'aborted' ? { type: 'error', reason, error: message } : { type: 'done', reason, message });
      events.end(message);
    };
    const abort = () => finish([], 'aborted', 'aborted');
    queueMicrotask(async () => {
      if (options?.signal?.aborted) { abort(); return; }
      options?.signal?.addEventListener('abort', abort, { once: true });
      try {
        const content = await handler(request);
        if (options?.signal?.aborted) abort();
        else finish(content, 'stop');
      } catch (err) {
        finish([], 'error', err?.message ?? 'error');
      } finally { options?.signal?.removeEventListener('abort', abort); }
    });
    return events;
  };
  registerApiProvider({ api, stream, streamSimple: stream }, api);
  return api;
}

test('managed-install: host mode digest selection without waiting-idle vs center MCP withActivation pruning', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mi-mode-'));
  const workDir = path.join(root, 'archives');
  fs.mkdirSync(workDir, { recursive: true });
  const skillA = await makeSkillArchive(workDir, { name: 'demo-skill', body: 'VARIANT_A', tag: 'a' });
  const skillB = await makeSkillArchive(workDir, { name: 'demo-skill', body: 'VARIANT_B', tag: 'b' });
  assert.notEqual(skillA.digest, skillB.digest);

  const hostReceipts = [];
  const hostInstaller = openManagedInstaller({
    dataRoot: path.join(root, 'host'), npmPath: null,
    fetchArtifact: async (ref) => (ref === skillA.artifactRef ? skillA.bytes : skillB.bytes),
    report: async (r) => { hostReceipts.push(r); },
  });
  let allowCenter = false;
  const centerReceipts = [];
  const centerInstaller = openManagedInstaller({
    dataRoot: path.join(root, 'center'), npmPath: null,
    fetchArtifact: async () => Buffer.alloc(0),
    report: async (r) => { centerReceipts.push(r); },
    withActivation: async (_id, publish) => { if (!allowCenter) return false; await publish(); return true; },
  });

  try {
    // Host 模式（无 withActivation）：同版本不同 digest 精确选包、不进 waiting-idle、不删旧目录（保留给在途/恢复）
    assert.equal((await hostInstaller.apply(makePlan({ deviceId: 'dev-1', installationId: 'inst-skill', packageId: 'pkg-skill', kind: 'skill', targetVersion: '1.0.0', planId: 'plan-a', desiredRevision: 1, artifact: skillA }))).phase, 'applied');
    const dirA = (await hostInstaller.getInstalled('inst-skill')).packageRoot;
    assert.equal((await hostInstaller.apply(makePlan({ deviceId: 'dev-1', installationId: 'inst-skill', packageId: 'pkg-skill', kind: 'skill', targetVersion: '1.0.0', planId: 'plan-b', desiredRevision: 2, action: 'update', artifact: skillB }))).phase, 'applied');
    const dirB = (await hostInstaller.getInstalled('inst-skill')).packageRoot;
    assert.notEqual(dirB, dirA);
    assert.equal(fs.existsSync(dirA), true);
    assert.equal((await hostInstaller.getInstalled('inst-skill', { version: '1.0.0' })).packageRoot, dirB);
    assert.equal((await hostInstaller.getInstalled('inst-skill', { version: '1.0.0', digest: skillA.digest })).packageRoot, dirA);
    assert.equal((await hostInstaller.getInstalled('inst-skill', { version: '1.0.0', digest: skillB.digest })).packageRoot, dirB);

    const rUnusedDisable = await hostInstaller.apply(makePlan({ deviceId: 'dev-1', installationId: 'inst-unused', packageId: 'pkg-u', kind: 'skill', targetVersion: '1.0.0', planId: 'plan-u-dis', desiredRevision: 1, action: 'disable' }));
    assert.equal(rUnusedDisable.phase, 'applied');
    assert.equal(rUnusedDisable.health, 'disabled');
    assert.equal((await hostInstaller.apply(makePlan({ deviceId: 'dev-1', installationId: 'inst-skill', packageId: 'pkg-skill', kind: 'skill', targetVersion: '1.0.0', planId: 'plan-un', desiredRevision: 3, action: 'uninstall' }))).phase, 'removed');
    assert.equal(hostReceipts.some((r) => r.phase === 'waiting-idle'), false);
    assert.equal(await hostInstaller.getInstalled('inst-skill'), null);
    assert.equal((await hostInstaller.getInstalled('inst-skill', { version: '1.0.0', digest: skillA.digest }))?.packageRoot, dirA);

    // Center 自托管 MCP 模式：保留 withActivation 互斥与发布内旧目录清理
    const mcpV1 = makePlan({ deviceId: null, target: 'center', installationId: 'inst-mcp', packageId: 'mcp-demo', kind: 'mcp', targetVersion: '1.0.0', planId: 'plan-m1', desiredRevision: 1, artifact: { artifactRef: null, digest: digest(Buffer.from('v1')), manifest: { actions: [] } } });
    assert.equal((await centerInstaller.apply(mcpV1)).phase, 'waiting-idle');
    allowCenter = true;
    assert.equal((await centerInstaller.apply(mcpV1)).phase, 'applied');
    const mcpDir1 = (await centerInstaller.getInstalled('inst-mcp')).packageRoot;
    assert.equal((await centerInstaller.apply(makePlan({ deviceId: null, target: 'center', installationId: 'inst-mcp', packageId: 'mcp-demo', kind: 'mcp', targetVersion: '2.0.0', planId: 'plan-m2', desiredRevision: 2, action: 'update', artifact: { artifactRef: null, digest: digest(Buffer.from('v2')), manifest: { actions: [] } } }))).phase, 'applied');
    assert.equal(fs.existsSync(mcpDir1), false);
    allowCenter = false;
    assert.equal((await centerInstaller.apply(makePlan({ deviceId: null, target: 'center', installationId: 'inst-mcp', packageId: 'mcp-demo', kind: 'mcp', targetVersion: '2.0.0', planId: 'plan-m3', desiredRevision: 3, action: 'disable' }))).phase, 'waiting-idle');
    assert.ok(centerReceipts.some((r) => r.phase === 'activating'));
  } finally {
    await hostInstaller.close();
    await centerInstaller.close();
    removeDirSafe(root);
  }
});

test('host-service cold start: expired-bot sync coalesces SSE, converges unused-skill disable and revocation before ready, and fails cleanly on disconnect', async () => {
  let snapshotHitsBeforeSyncDone = 0;
  let botsSyncDone = false;
  const statesDuringReceipts = [];
  let getServiceRef = () => null;

  const h = await openHarness(null, {
    setupHost({ host, dataRoot }) {
      const botB = host.listBots()[0] ?? host.createBot({ requestId: 'req-bot-b', role: 'BotB', cwd: dataRoot, makePrimary: true });
      const expiredBot = host.createBot({ requestId: 'req-exp', role: 'Expired', cwd: dataRoot });
      host.archiveBot({ botId: expiredBot.botId });
      return {
        bot: botB, expiredBot,
        afterHostClose({ dataRoot: hostRoot }) {
          const db = new DatabaseSync(path.join(hostRoot, 'host.sqlite'));
          try { db.prepare('UPDATE bots SET archived_at = ? WHERE bot_id = ?').run('2020-01-01T00:00:00.000Z', expiredBot.botId); }
          finally { db.close(); }
        },
      };
    },
    async initState({ deviceId, bot, linkUrl, root, state, pushConfigChanged, getService }) {
      getServiceRef = getService;
      const memPlugin = await makePluginArchive(root, { packageId: 'e-launcher.test-mem', pkgName: 'test-mem', version: '1.0.0', variant: 'MEM_V1', tag: 'v1' });
      state.artifacts.set(memPlugin.artifactRef, memPlugin.bytes);
      const memPlan = makePlan({ deviceId, installationId: 'cap-memory', packageId: 'e-launcher.test-mem', kind: 'plugin', targetVersion: '1.0.0', planId: 'plan-mem-1', desiredRevision: 1, artifact: memPlugin });
      const memCap = makeCap('cap-memory');
      state.deployments = [memPlan];
      state.snapshot = {
        protocol: 1, deviceId, revision: 1, linkUrl, providers: [], models: {},
        bots: [{ botId: bot.botId, cwd: bot.cwd, model: {}, capabilities: [memCap, makeCap('cap-mcp-revoke', { kind: 'mcp', target: 'center', enabled: true })] }],
        credentials: {},
      };
      // 冷启动过期 Bot 清理触发 onBotsSync 时，中心同时下发无关 Skill disable、撤销 cap-mcp-revoke 并推送 SSE。
      state.onBotsSync = async () => {
        state.deployments = [
          memPlan,
          makePlan({ deviceId, installationId: 'cap-unused-skill', packageId: 'skill-arch', kind: 'skill', targetVersion: '0.0.0-h1', planId: 'plan-unused-dis', desiredRevision: 1, action: 'disable' }),
        ];
        state.snapshot = {
          ...state.snapshot, revision: 2,
          bots: [{ botId: bot.botId, cwd: bot.cwd, model: {}, capabilities: [memCap, makeCap('cap-mcp-revoke', { kind: 'mcp', target: 'center', enabled: false, revision: 2 })] }],
        };
        pushConfigChanged();
        await new Promise((resolve) => setTimeout(resolve, 60));
        snapshotHitsBeforeSyncDone = state.requests.filter((r) => r.url === '/api/host/snapshot').length;
        botsSyncDone = true;
      };
      state.onDeploymentReceipt = () => { const svc = getServiceRef(); if (svc) statesDuringReceipts.push(svc.getStatus().center.state); };
    },
  });

  try {
    assert.equal(botsSyncDone, true);
    assert.equal(snapshotHitsBeforeSyncDone, 0);
    assert.ok(h.state.botsSyncPayloads.length >= 1);
    assert.equal(h.state.botsSyncPayloads[0].bots.some((b) => b.botId === h.hostCtx.expiredBot.botId), false);
    assert.equal(h.service.getStatus().center.state, 'ready');
    assert.equal(h.service.getStatus().center.appliedRevision, 2);

    const unusedReceipts = h.state.deploymentReceipts.filter((r) => r.installationId === 'cap-unused-skill');
    assert.ok(unusedReceipts.some((r) => r.phase === 'applied' && r.health === 'disabled'));
    assert.equal(unusedReceipts.some((r) => r.phase === 'waiting-idle'), false);

    // 冷启动中途撤权已在放行前收敛；Bot B 插件保持活跃
    const revoked = await h.probeCapAction('cap-mcp-revoke', 'req-boot-rev');
    assert.equal(revoked.status, 409);
    assert.equal(revoked.json.error.code, 'EXTENSION_DISABLED');
    const ping1 = await h.callAction('cap-memory', 'ping', h.bot.botId, 'req-ping-1');
    assert.equal(ping1.status, 200);
    assert.equal(ping1.json.result.bindingNumber, 1);

    // 运行态再停用另一个无关 Skill：不设离线、不 waiting-idle、不重建 Bot B 插件
    statesDuringReceipts.length = 0;
    h.state.deployments = [...h.state.deployments, makePlan({ deviceId: h.deviceId, installationId: 'cap-unused-2', packageId: 'skill-u2', kind: 'skill', targetVersion: '0.0.0-h2', planId: 'plan-u2-dis', desiredRevision: 1, action: 'disable' })];
    h.pushConfigChanged();
    await waitFor(() => h.state.deploymentReceipts.some((r) => r.installationId === 'cap-unused-2' && r.phase === 'applied' && r.health === 'disabled'), { label: 'second unused disable' });
    assert.equal(h.state.deploymentReceipts.some((r) => r.installationId === 'cap-unused-2' && r.phase === 'waiting-idle'), false);
    assert.ok(statesDuringReceipts.length >= 1 && statesDuringReceipts.every((s) => s === 'ready'));
    assert.equal((await h.callAction('cap-memory', 'ping', h.bot.botId, 'req-ping-2')).json.result.bindingNumber, 1);
  } finally {
    await h.close();
  }

  // 冷启动中途断线：干净失败为 CENTER_OFFLINE 且不发起并发 snapshot 刷新
  let snapshotHitsOnDisconnect = 0;
  await assert.rejects(() => openHarness(({ deviceId, bot, linkUrl }) => ({
    protocol: 1, deviceId, revision: 1, linkUrl, providers: [], models: {},
    bots: [{ botId: bot.botId, cwd: bot.cwd, model: {}, capabilities: [] }], credentials: {},
  }), {
    initState({ state }) {
      state.onDeployments = async () => {
        for (const stream of state.sseStreams) { try { stream.destroy(); } catch {} }
        await new Promise((resolve) => setTimeout(resolve, 40));
        snapshotHitsOnDisconnect = state.requests.filter((r) => r.url === '/api/host/snapshot').length;
        return false;
      };
    },
  }), (err) => err?.code === 'CENTER_OFFLINE');
  assert.equal(snapshotHitsOnDisconnect, 0);
});

test('host-service isolation: Bot A skill deploy/disable keeps Bot B in-flight turn and plugin alive', async () => {
  const turnStarted = deferred();
  const releaseTurn = deferred();
  const api = registerFixtureProvider(async () => {
    turnStarted.resolve();
    await releaseTurn.promise;
    return [{ type: 'text', text: 'bot-b-reply-ok' }];
  });

  const h = await openHarness(null, {
    setupHost({ host, dataRoot }) {
      const botA = host.listBots()[0] ?? host.createBot({ requestId: 'req-a', role: 'BotA', cwd: dataRoot, makePrimary: true });
      const botB = host.createBot({ requestId: 'req-b', role: 'BotB', cwd: dataRoot });
      return { bot: botA, botA, botB };
    },
    async initState({ deviceId, hostCtx, linkUrl, root, state }) {
      const memPlugin = await makePluginArchive(root, { packageId: 'e-launcher.test-iso', pkgName: 'test-iso', version: '1.0.0', variant: 'MEM_ISO', tag: 'iso' });
      const skillA = await makeSkillArchive(root, { name: 'bot-a-skill', body: 'SKILL_A', tag: 'a' });
      state.artifacts.set(memPlugin.artifactRef, memPlugin.bytes);
      state.artifacts.set(skillA.artifactRef, skillA.bytes);
      hostCtx.memPlan = makePlan({ deviceId, installationId: 'cap-mem-b', packageId: 'e-launcher.test-iso', kind: 'plugin', targetVersion: '1.0.0', planId: 'plan-mem-b', desiredRevision: 1, artifact: memPlugin });
      hostCtx.skillA = skillA;
      state.deployments = [hostCtx.memPlan];
      state.snapshot = {
        protocol: 1, deviceId, revision: 1, linkUrl,
        providers: [{ id: 'fixture-provider', name: 'Fixture', api, baseUrl: 'http://127.0.0.1:9', enabled: true, credentialRef: null }],
        models: { 'fixture-provider': [{ id: 'fixture-model', name: 'Fixture', api, contextWindow: 128000, maxTokens: 4096, input: ['text'], reasoning: false, enabled: true, revision: 1 }] },
        bots: [
          { botId: hostCtx.botA.botId, cwd: hostCtx.botA.cwd, model: { modelRef: 'fixture-provider/fixture-model', thinkingLevel: 'off' }, capabilities: [] },
          { botId: hostCtx.botB.botId, cwd: hostCtx.botB.cwd, model: { modelRef: 'fixture-provider/fixture-model', thinkingLevel: 'off' }, capabilities: [makeCap('cap-mem-b')] },
        ],
        credentials: {},
      };
    },
  });

  const client = createControlClient({ url: h.service.url, token: h.controlToken });
  try {
    await client.submit(h.hostCtx.botB.botId, { requestId: 'req-turn-b-1', text: 'hello while A deploys' });
    await turnStarted.promise;

    // Bot B 在途期间给 Bot A 安装并启用 Skill，随后再停用：不阻塞、不设离线、不破坏 Bot B 插件
    h.state.deployments = [h.hostCtx.memPlan, makePlan({ deviceId: h.deviceId, installationId: 'cap-skill-a', packageId: 'skill-a', kind: 'skill', targetVersion: '0.0.0-h3', planId: 'plan-sa-in', desiredRevision: 1, artifact: h.hostCtx.skillA })];
    h.state.snapshot = { ...h.state.snapshot, revision: 2, bots: [{ ...h.state.snapshot.bots[0], capabilities: [makeCap('cap-skill-a', { kind: 'skill', version: '0.0.0-h3' })] }, h.state.snapshot.bots[1]] };
    h.pushConfigChanged();
    await waitFor(() => h.state.deploymentReceipts.some((r) => r.planId === 'plan-sa-in' && r.phase === 'applied'), { label: 'Bot A skill install while Bot B busy' });
    assert.equal(h.state.deploymentReceipts.some((r) => r.installationId === 'cap-skill-a' && r.phase === 'waiting-idle'), false);
    assert.equal(h.service.getStatus().center.state, 'ready');
    const pingMid = await h.callAction('cap-mem-b', 'ping', h.hostCtx.botB.botId, 'req-ping-mid');
    assert.equal(pingMid.status, 200);
    assert.equal(pingMid.json.result.bindingNumber, 1);
    assert.equal(pingMid.json.result.beforeRequestCount, 1);

    h.state.deployments = [h.hostCtx.memPlan, makePlan({ deviceId: h.deviceId, installationId: 'cap-skill-a', packageId: 'skill-a', kind: 'skill', targetVersion: '0.0.0-h3', planId: 'plan-sa-dis', desiredRevision: 2, action: 'disable', artifact: h.hostCtx.skillA })];
    h.state.snapshot = { ...h.state.snapshot, revision: 3, bots: [{ ...h.state.snapshot.bots[0], capabilities: [makeCap('cap-skill-a', { kind: 'skill', version: '0.0.0-h3', enabled: false, revision: 2 })] }, h.state.snapshot.bots[1]] };
    h.pushConfigChanged();
    await waitFor(() => h.state.deploymentReceipts.some((r) => r.planId === 'plan-sa-dis' && r.phase === 'applied'), { label: 'Bot A skill disable while Bot B busy' });
    assert.equal(h.service.getStatus().center.state, 'ready');
    assert.equal((await h.callAction('cap-mem-b', 'ping', h.hostCtx.botB.botId, 'req-ping-after')).json.result.bindingNumber, 1);

    releaseTurn.resolve();
    const done = await waitFor(async () => {
      try {
        const sub = await client.getSubmission(h.hostCtx.botB.botId, 'req-turn-b-1');
        return sub.status === 'done' ? sub : null;
      } catch (err) {
        if (err?.code === 'SUBMISSION_NOT_FOUND') return null;
        throw err;
      }
    }, { label: 'Bot B turn done' });
    assert.equal(done.status, 'done');
  } finally {
    releaseTurn.resolve();
    await h.close();
  }
});

test('host-service lifecycle: same-version different-digest update and cancelUpdate after prepare(stopActive:true) enforce revocation and restore plugin', async () => {
  const h = await openHarness(null, {
    async initState({ deviceId, bot, hostCtx, linkUrl, root, state }) {
      const variantA = await makePluginArchive(root, { packageId: 'e-launcher.samever', pkgName: 'samever', version: '1.0.0', variant: 'VARIANT_A', tag: 'a' });
      const variantB = await makePluginArchive(root, { packageId: 'e-launcher.samever', pkgName: 'samever', version: '1.0.0', variant: 'VARIANT_B', tag: 'b' });
      assert.notEqual(variantA.digest, variantB.digest);
      state.artifacts.set(variantA.artifactRef, variantA.bytes);
      state.artifacts.set(variantB.artifactRef, variantB.bytes);
      hostCtx.variantB = variantB;
      state.deployments = [makePlan({ deviceId, installationId: 'cap-samever', packageId: 'e-launcher.samever', kind: 'plugin', targetVersion: '1.0.0', planId: 'plan-sv-a', desiredRevision: 1, artifact: variantA })];
      state.snapshot = {
        protocol: 1, deviceId, revision: 1, linkUrl, providers: [], models: {},
        bots: [{ botId: bot.botId, cwd: bot.cwd, model: {}, capabilities: [makeCap('cap-samever'), makeCap('cap-mcp-upd', { kind: 'mcp', target: 'center', enabled: true })] }],
        credentials: {},
      };
    },
  });

  try {
    const pingA = await h.callAction('cap-samever', 'ping', h.bot.botId, 'req-sv-a');
    assert.equal(pingA.status, 200);
    assert.equal(pingA.json.result.variant, 'VARIANT_A');
    const rootA = pingA.json.result.packageRoot;
    assert.equal((await h.probeCapAction('cap-mcp-upd', 'req-mcp-before')).json.error.code, 'NOT_FOUND');

    // 同版本 1.0.0 不同 digest 更新：重绑到新目录并保留旧目录（防误删在途/恢复包）
    h.state.deployments = [makePlan({ deviceId: h.deviceId, installationId: 'cap-samever', packageId: 'e-launcher.samever', kind: 'plugin', targetVersion: '1.0.0', planId: 'plan-sv-b', desiredRevision: 2, action: 'update', artifact: h.hostCtx.variantB })];
    h.state.snapshot = { ...h.state.snapshot, revision: 2 };
    h.pushConfigChanged();
    const pingB = await waitFor(async () => {
      if (h.service.getStatus().center.appliedRevision !== 2) return false;
      const res = await h.callAction('cap-samever', 'ping', h.bot.botId, `req-sv-b-${Date.now()}`);
      return res.status === 200 && res.json?.result?.variant === 'VARIANT_B' ? res : false;
    }, { label: 'rebound to VARIANT_B' });
    const rootB = pingB.json.result.packageRoot;
    assert.notEqual(rootB, rootA);
    assert.equal(fs.existsSync(rootA), true);
    assert.equal(fs.existsSync(rootB), true);

    // 强制升级维护（prepare stopActive:true）：退回 connecting 且维护期并发刷新绝不误报 ready 或提前拉部署；
    // 取消维护后全靠 HostService 完整刷新收敛撤权并按最新 digest 恢复插件
    const prep = await postLocalJson(`${h.service.url}/v1/service/update`, h.controlToken, { action: 'prepare', stopActive: true });
    assert.equal(prep.status, 200);
    assert.equal(prep.json.maintenance, true);
    assert.equal(h.service.getStatus().center.state, 'connecting');
    assert.equal(h.service.getStatus().center.appliedRevision, null);
    h.state.requests.length = 0;
    h.state.snapshot = {
      ...h.state.snapshot, revision: 3,
      bots: [{ botId: h.bot.botId, cwd: h.bot.cwd, model: {}, capabilities: [makeCap('cap-samever'), makeCap('cap-mcp-upd', { kind: 'mcp', target: 'center', enabled: false, revision: 2 })] }],
    };
    h.pushConfigChanged();
    await waitFor(() => h.state.requests.some((r) => r.url === '/api/host/snapshot'), { label: 'concurrent refresh during maintenance' });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(h.service.getStatus().center.state, 'connecting');
    assert.equal(h.service.getStatus().center.appliedRevision, null);
    assert.equal(h.state.requests.some((r) => r.url === '/api/host/deployments'), false);

    const cancel = await postLocalJson(`${h.service.url}/v1/service/update`, h.controlToken, { action: 'cancel' });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.json.maintenance, false);

    await waitFor(() => h.service.getStatus().center.state === 'ready' && h.service.getStatus().center.appliedRevision === 3, { label: 'full refresh after cancelUpdate' });
    const pingRestored = await h.callAction('cap-samever', 'ping', h.bot.botId, 'req-sv-restored');
    assert.equal(pingRestored.status, 200);
    assert.equal(pingRestored.json.result.variant, 'VARIANT_B');
    assert.equal(pingRestored.json.result.packageRoot, rootB);
    const revokedAfterCancel = await h.probeCapAction('cap-mcp-upd', 'req-mcp-after');
    assert.equal(revokedAfterCancel.status, 409);
    assert.equal(revokedAfterCancel.json.error.code, 'EXTENSION_DISABLED');

    // 维护期断线重连仍保持非 ready 直至 cancel；随后普通暂停 prepare(false)->cancel 不残留强停恢复态、保留既有绑定
    const prep2 = await postLocalJson(`${h.service.url}/v1/service/update`, h.controlToken, { action: 'prepare', stopActive: true });
    assert.equal(prep2.status, 200);
    assert.deepEqual(h.state.scheduleConnections, [], 'maintenance and refresh are not disconnections');
    const bootBefore = h.state.bootstrapCount;
    for (const stream of h.state.sseStreams) { try { stream.destroy(); } catch {} }
    await waitFor(() => h.state.bootstrapCount > bootBefore, { label: 'reconnect during maintenance' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(h.service.getStatus().center.state, 'connecting');
    assert.equal(h.service.getStatus().center.appliedRevision, null);
    assert.deepEqual(h.state.scheduleConnections, [false]);
    const cancel2 = await postLocalJson(`${h.service.url}/v1/service/update`, h.controlToken, { action: 'cancel' });
    assert.equal(cancel2.status, 200);
    await waitFor(() => h.service.getStatus().center.state === 'ready' && h.service.getStatus().center.appliedRevision === 3, { label: 'ready after cancel following reconnect' });
    assert.deepEqual(h.state.scheduleConnections, [false, true]);
    const bindingAfterReconn = (await h.callAction('cap-samever', 'ping', h.bot.botId, 'req-sv-reconn')).json.result.bindingNumber;

    const softPrep = await postLocalJson(`${h.service.url}/v1/service/update`, h.controlToken, { action: 'prepare', stopActive: false });
    assert.equal(softPrep.status, 200);
    assert.equal(h.service.getStatus().center.state, 'ready');
    h.state.snapshot = { ...h.state.snapshot, revision: 4 };
    const softCancel = await postLocalJson(`${h.service.url}/v1/service/update`, h.controlToken, { action: 'cancel' });
    assert.equal(softCancel.status, 200);
    await waitFor(() => h.service.getStatus().center.state === 'ready' && h.service.getStatus().center.appliedRevision === 4, { label: 'ready after soft cancel' });
    assert.equal((await h.callAction('cap-samever', 'ping', h.bot.botId, 'req-sv-soft')).json.result.bindingNumber, bindingAfterReconn);

    // 非法 linkUrl 快照先于撤权与部署被拒绝，修复后正常收敛
    const goodSnapshot = h.state.snapshot;
    h.state.requests.length = 0;
    h.state.snapshot = { ...goodSnapshot, revision: 5, linkUrl: 'not-a-valid-url' };
    h.pushConfigChanged();
    await waitFor(() => h.service.getStatus().center.error?.code === 'CENTER_APPLY_FAILED', { label: 'invalid linkUrl rejected' });
    assert.equal(h.state.requests.some((r) => r.url === '/api/host/deployments'), false);
    h.state.snapshot = { ...goodSnapshot, revision: 6 };
    h.pushConfigChanged();
    await waitFor(() => h.service.getStatus().center.state === 'ready' && h.service.getStatus().center.appliedRevision === 6 && h.service.getStatus().center.error === null, { label: 'recovered after valid linkUrl' });
  } finally {
    await h.close();
  }
});
