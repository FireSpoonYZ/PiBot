import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { operationCatalog } from '../../center-contract/operations/index.js';
import { registerAuth } from '../../center-server/auth.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { openLearningService } from '../../center-server/learning/index.js';
import { registerMcp } from '../../center-server/mcp/server.js';
import { openOperations } from '../../center-server/operations/index.js';
import { registerRoutes } from '../../center-server/routes.js';
import { errorStatus } from '../../center-server/server.js';
import { createBotManagementTools } from '../../host-core/bot-management-tools.js';

const centerRequire = createRequire(new URL('../../center-server/package.json', import.meta.url));
const Fastify = centerRequire('fastify');

const PASSWORD = 'owner-password-for-learning-policy-tests';
const PUBLIC_URL = 'https://center.learning.test';
const ENCRYPTION_KEY = new Uint8Array(32).fill(13);

function ownerPasswordHash(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
}

function cookieOf(res, previous = '') {
  const raw = res.headers['set-cookie'];
  const cookies = (Array.isArray(raw) ? raw : [raw]).filter(Boolean).map((v) => v.split(';')[0]);
  return cookies.length ? cookies.join('; ') : previous;
}

function makeReviewSnapshot(sessionId, afterEntryId, throughEntryId) {
  return {
    messages: [
      { role: 'user', content: `Task up to ${throughEntryId}` },
      { role: 'assistant', content: 'Completed.' },
    ],
    model: 'gpt-test',
    provider: 'openai',
    sessionId,
    span: { afterEntryId, throughEntryId, truncated: 0 },
    memoryEnabled: true,
    memory: { enabled: true, canRead: true, canWrite: true, mode: 'read-write' },
  };
}

async function openLearningFixture({ runLearningJob = async () => ({ summary: 'Done.' }) } = {}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-learning-policy-'));
  const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
  store.replaceDeviceBots('dev-1', [
    { deviceId: 'dev-1', botId: 'bot-1', name: 'Alpha', isPrimary: true },
    { deviceId: 'dev-1', botId: 'bot-2', name: 'Beta', isPrimary: false },
  ]);
  store.replaceDeviceBots('dev-2', [
    { deviceId: 'dev-2', botId: 'bot-3', name: 'Gamma', isPrimary: true },
  ]);
  const learning = await openLearningService({
    dataRoot,
    store,
    skills: { learningTool: async () => ({}) },
    runLearningJob,
  });
  return {
    dataRoot,
    store,
    learning,
    async close() {
      await learning.close();
      store.close();
      fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

async function openCenterHttpHarness() {
  const base = await openLearningFixture();
  const { dataRoot, store, learning } = base;
  const bridge = openHostBridge({
    dataRoot,
    store,
    linkUrl: 'wss://127.0.0.1:1',
    relay: {
      getStatus: () => ({ onlineDeviceIds: ['dev-1', 'dev-2'] }),
      async call() {
        throw Object.assign(new Error('Device offline'), { code: 'DEVICE_OFFLINE' });
      },
    },
  });

  const dev1Token = randomBytes(32).toString('base64url');
  const dev2Token = randomBytes(32).toString('base64url');
  bridge.registry.register({ deviceId: 'dev-1', token: dev1Token, displayName: 'Workstation' });
  bridge.registry.register({ deviceId: 'dev-2', token: dev2Token, displayName: 'Laptop' });
  store.ensureDeviceOAuthGrant('dev-1');
  store.ensureDeviceOAuthGrant('dev-2');

  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    let code = error.code;
    if (code === 'FST_CSRF_INVALID_TOKEN' || code === 'FST_CSRF_MISSING_SECRET') code = 'CSRF_INVALID';
    else if (error.statusCode === 429) code = 'RATE_LIMITED';
    else if (error.statusCode === 400 && !errorStatus[code]) code = 'INVALID_ARGUMENT';
    if (!errorStatus[code]) code = 'INTERNAL_ERROR';
    reply.code(errorStatus[code] || 500).send({ error: { code, message: error.message } });
  });

  await registerAuth(app, { sessionKey: randomBytes(32), ownerPasswordHash: ownerPasswordHash(PASSWORD) });
  const routes = registerRoutes(app, {
    store,
    packages: { async reconcileDevice() {}, revalidate() {} },
    bridge,
    execution: {},
    oauth: {},
    linkUrl: 'wss://127.0.0.1:1',
    turns: {},
    learning,
    catalog: { status: () => ({ source: 'test' }) },
    publicUrl: PUBLIC_URL,
    createOperations: openOperations,
  });

  const mcpActors = {
    'tok-rw': { kind: 'oauth', clientId: 'mcp-learning-rw', scopes: ['pibot:capabilities:read', 'pibot:capabilities:write'] },
    'tok-ro': { kind: 'oauth', clientId: 'mcp-learning-ro', scopes: ['pibot:capabilities:read'] },
    'tok-bots': { kind: 'oauth', clientId: 'mcp-bots-only', scopes: ['pibot:bots:read'] },
  };
  registerMcp(app, {
    publicUrl: PUBLIC_URL,
    authenticate: (req) => mcpActors[String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')] ?? null,
    operations: routes.operations,
    rateLimit: { max: 200, ipMax: 200 },
  });

  await app.ready();
  let rpcSeq = 1;

  async function login() {
    let res = await app.inject({ method: 'GET', url: '/api/session' });
    let cookie = cookieOf(res);
    res = await app.inject({
      method: 'POST',
      url: '/api/session',
      headers: { cookie, 'x-csrf-token': res.json().csrfToken },
      payload: { password: PASSWORD },
    });
    assert.equal(res.statusCode, 200, res.body);
    cookie = cookieOf(res, cookie);
    res = await app.inject({ method: 'GET', url: '/api/session', headers: { cookie } });
    return { cookie: cookieOf(res, cookie), csrf: res.json().csrfToken };
  }

  function owner(session) {
    const headers = (write) => ({ cookie: session.cookie, ...(write ? { 'x-csrf-token': session.csrf } : {}) });
    return {
      get: (url) => app.inject({ method: 'GET', url, headers: headers(false) }),
      put: (url, payload) => app.inject({ method: 'PUT', url, headers: headers(true), payload }),
    };
  }

  function mcpRpc(token, method, params = {}) {
    return app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        accept: 'application/json, text/event-stream',
      },
      payload: { jsonrpc: '2.0', id: rpcSeq++, method, params },
    });
  }

  async function mcpCallTool(token, name, args) {
    const res = await mcpRpc(token, 'tools/call', { name, arguments: args });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.ok(body.result, `expected MCP result: ${res.body}`);
    const text = body.result.content?.[0]?.text ?? '';
    return { isError: Boolean(body.result.isError), data: text ? JSON.parse(text) : null, raw: res.body };
  }

  function hostRequest(deviceId, method, url, payload, extraHeaders = {}) {
    return app.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${deviceId === 'dev-1' ? dev1Token : dev2Token}`,
        'x-device-id': deviceId,
        ...extraHeaders,
      },
      ...(payload !== undefined ? { payload } : {}),
    });
  }

  return {
    app,
    store,
    routes,
    login,
    owner,
    mcpRpc,
    mcpCallTool,
    hostRequest,
    hostOperationCall: (deviceId, botId, name, args = {}) =>
      hostRequest(deviceId, 'POST', '/api/host/operations/call', { botId, name, args }),
    async close() {
      routes.close();
      await app.close();
      bridge.close();
      await base.close();
    },
  };
}

test('learning.sqlite v0 -> v1 migration defaults global OFF, preserves explicit review.enabled=false and legacy top-level enabled=false, and converts legacy default true/omitted to inherit', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-learning-migrate-'));
  const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
  store.replaceDeviceBots('dev-1', [
    { deviceId: 'dev-1', botId: 'bot-explicit-false', name: 'OffBot', isPrimary: true },
    { deviceId: 'dev-1', botId: 'bot-legacy-top-false', name: 'LegacyTopOff', isPrimary: false },
    { deviceId: 'dev-1', botId: 'bot-legacy-top-true', name: 'LegacyTopOn', isPrimary: false },
    { deviceId: 'dev-1', botId: 'bot-legacy-true', name: 'LegacyTrue', isPrimary: false },
    { deviceId: 'dev-1', botId: 'bot-legacy-omitted', name: 'LegacyOmitted', isPrimary: false },
  ]);

  try {
    // Seed a pre-migration (user_version=0) learning.sqlite covering mixed legacy shapes.
    const legacyDb = new DatabaseSync(path.join(dataRoot, 'learning.sqlite'));
    legacyDb.exec(
      'CREATE TABLE learning_settings (device_id TEXT NOT NULL, bot_id TEXT NOT NULL, json TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(device_id, bot_id));',
    );
    const insert = legacyDb.prepare('INSERT INTO learning_settings VALUES (?, ?, ?, ?)');
    insert.run('dev-1', 'bot-explicit-false', JSON.stringify({
      review: { enabled: false, memoryEvery: 3, skillEvery: 7 },
      curator: { consolidate: true, intervalHours: 48 },
    }), 4);
    insert.run('dev-1', 'bot-legacy-top-false', JSON.stringify({
      enabled: false,
      review: { memoryEvery: 4, skillEvery: 6 },
      curator: { enabled: true, paused: false, consolidate: true },
    }), 3);
    insert.run('dev-1', 'bot-legacy-top-true', JSON.stringify({
      enabled: true,
      review: { memoryEvery: 5, skillEvery: 9 },
      curator: { enabled: true, paused: false },
    }), 2);
    insert.run('dev-1', 'bot-legacy-true', JSON.stringify({
      review: { enabled: true, memoryEvery: 5, skillEvery: 10000 },
      curator: { consolidate: true },
    }), 2);
    insert.run('dev-1', 'bot-legacy-omitted', JSON.stringify({
      review: { memoryEvery: 6, skillEvery: 8 },
    }), 1);
    legacyDb.close();

    // First upgrade opens learning service -> runs v0 -> v1 once.
    const first = await openLearningService({
      dataRoot,
      store,
      skills: { learningTool: async () => ({}) },
      runLearningJob: async () => ({ summary: 'ok' }),
    });
    try {
      const globalView = first.getPolicy();
      assert.equal(globalView.enabled, false);
      assert.equal(globalView.revision, 0);
      assert.equal(globalView.enabledEpoch, 0);
      assert.equal('bots' in globalView, false, 'global policy must not return a duplicate Bot directory');
      assert.equal('summary' in globalView, false, 'global policy must not return unused Bot stats');

      const offBot = await first.execute({ deviceId: 'dev-1', botId: 'bot-explicit-false' }, { action: 'status' });
      assert.equal(offBot.policy.overrideEnabled, false);
      assert.equal(offBot.policy.effectiveEnabled, false);
      assert.equal(offBot.settings.revision, 4);
      assert.equal(offBot.settings.review.enabled, false);
      assert.equal(offBot.settings.review.memoryEvery, 3);
      assert.equal(offBot.settings.curator.consolidate, true);
      assert.equal(offBot.settings.curator.intervalHours, 48);

      const topOffBot = await first.execute({ deviceId: 'dev-1', botId: 'bot-legacy-top-false' }, { action: 'status' });
      assert.equal(topOffBot.policy.overrideEnabled, false, 'legacy top-level enabled:false must preserve explicit OFF');
      assert.equal(topOffBot.policy.effectiveEnabled, false);
      assert.equal(topOffBot.settings.revision, 3);
      assert.equal(topOffBot.settings.review.memoryEvery, 4);
      assert.equal(topOffBot.settings.review.skillEvery, 6);
      assert.equal(topOffBot.settings.curator.consolidate, true);

      const topOnBot = await first.execute({ deviceId: 'dev-1', botId: 'bot-legacy-top-true' }, { action: 'status' });
      assert.equal(topOnBot.policy.overrideEnabled, null, 'legacy default-filled top-level enabled:true must migrate to inherit');
      assert.equal(topOnBot.policy.effectiveEnabled, false);
      assert.equal(topOnBot.settings.revision, 2);
      assert.equal(topOnBot.settings.review.skillEvery, 9);

      const legacyTrue = await first.execute({ deviceId: 'dev-1', botId: 'bot-legacy-true' }, { action: 'status' });
      assert.equal(legacyTrue.policy.overrideEnabled, null, 'legacy default-filled review.enabled:true must migrate to inherit');
      assert.equal(legacyTrue.policy.effectiveEnabled, false);
      assert.equal(legacyTrue.settings.revision, 2);
      assert.equal(legacyTrue.settings.review.enabled, false);
      assert.equal(legacyTrue.settings.review.memoryEvery, 5);
      assert.equal(legacyTrue.settings.review.skillEvery, 10000, 'must not silently rewrite 10000');
      assert.equal(legacyTrue.settings.curator.consolidate, true);

      const legacyOmitted = await first.execute({ deviceId: 'dev-1', botId: 'bot-legacy-omitted' }, { action: 'status' });
      assert.equal(legacyOmitted.policy.overrideEnabled, null);
      assert.equal(legacyOmitted.policy.effectiveEnabled, false);
      assert.equal(legacyOmitted.settings.revision, 1);
      assert.equal(legacyOmitted.settings.review.memoryEvery, 6);

      // Explicitly enable legacyTrue and turn global ON -> reopen must preserve all choices,
      // and both explicit-false Bots (nested and legacy top-level) must STAY OFF!
      await first.execute(
        { deviceId: 'dev-1', botId: 'bot-legacy-true' },
        { action: 'configure', expectedRevision: 2, config: { review: { enabled: true } } },
      );
      first.putPolicy({ expectedRevision: 0, enabled: true });
    } finally {
      await first.close();
    }

    // Reopen after v1: migration does not re-run; global=true, explicit false & explicit true persist!
    const reopened = await openLearningService({
      dataRoot,
      store,
      skills: { learningTool: async () => ({}) },
      runLearningJob: async () => ({ summary: 'ok' }),
    });
    try {
      assert.equal(reopened.getPolicy().enabled, true);
      assert.equal(reopened.getPolicy().revision, 1);

      const offBot = await reopened.execute({ deviceId: 'dev-1', botId: 'bot-explicit-false' }, { action: 'status' });
      assert.equal(offBot.policy.overrideEnabled, false);
      assert.equal(offBot.policy.effectiveEnabled, false);

      const topOffBot = await reopened.execute({ deviceId: 'dev-1', botId: 'bot-legacy-top-false' }, { action: 'status' });
      assert.equal(topOffBot.policy.overrideEnabled, false);
      assert.equal(topOffBot.policy.effectiveEnabled, false);

      const topOnBot = await reopened.execute({ deviceId: 'dev-1', botId: 'bot-legacy-top-true' }, { action: 'status' });
      assert.equal(topOnBot.policy.overrideEnabled, null);
      assert.equal(topOnBot.policy.effectiveEnabled, true);

      const explicitOn = await reopened.execute({ deviceId: 'dev-1', botId: 'bot-legacy-true' }, { action: 'status' });
      assert.equal(explicitOn.policy.overrideEnabled, true);
      assert.equal(explicitOn.policy.effectiveEnabled, true);

      const inherited = await reopened.execute({ deviceId: 'dev-1', botId: 'bot-legacy-omitted' }, { action: 'status' });
      assert.equal(inherited.policy.overrideEnabled, null);
      assert.equal(inherited.policy.effectiveEnabled, true);
    } finally {
      await reopened.close();
    }
  } finally {
    store.close();
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('single decision controls automatic review and curate together, cancels only truly-disabled auto jobs without counter restoration, and preserves enabledEpoch across continuous transitions', async () => {
  const activeRuns = new Map();
  const capturedCurateSnapshots = [];

  const fx = await openLearningFixture({
    runLearningJob: ({ mode, snapshot, config }, { signal }) => {
      if (mode === 'curate') capturedCurateSnapshots.push(snapshot);
      return new Promise((resolve, reject) => {
        const key = `${mode}:${config.automatic ? 'auto' : 'manual'}:${activeRuns.size + 1}`;
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        activeRuns.set(key, {
          resolve(value = { summary: `ok:${key}` }) {
            signal?.removeEventListener('abort', onAbort);
            resolve(value);
          },
        });
      });
    },
  });

  try {
    const bot1 = { deviceId: 'dev-1', botId: 'bot-1' };
    const bot2 = { deviceId: 'dev-1', botId: 'bot-2' };
    const bot3 = { deviceId: 'dev-2', botId: 'bot-3' };

    // 1. Default OFF blocks automatic review and automatic curate (including old Hosts without policyEpoch),
    //    while allowing manual review and curate.
    const blockedAutoReview = await fx.learning.execute(bot1, {
      action: 'start',
      mode: 'review',
      automatic: true,
      requestId: 'off-auto-review',
      turns: 10,
      iterations: 10,
      snapshot: makeReviewSnapshot('conv-1', 0, 10),
    });
    assert.deepEqual(blockedAutoReview, { jobId: null, status: 'deferred', reason: 'disabled' });

    const blockedAutoCurate = await fx.learning.execute(bot1, {
      action: 'start',
      mode: 'curate',
      automatic: true,
      requestId: 'off-auto-curate',
      snapshot: { provider: 'openai', model: 'gpt-test', sessionId: 'conv-1', messages: [{ role: 'user', content: 'secret' }] },
    });
    assert.deepEqual(blockedAutoCurate, { jobId: null, status: 'deferred', reason: 'disabled' });

    // Manual curate works while disabled, and Center strips chat messages/systemPrompt from curate snapshot!
    const manualCurate = await fx.learning.execute(bot1, {
      action: 'start',
      mode: 'curate',
      automatic: false,
      requestId: 'manual-curate-while-off',
      snapshot: {
        provider: 'openai',
        model: 'gpt-test',
        sessionId: 'conv-1',
        systemPrompt: 'private prompt',
        messages: [{ role: 'user', content: 'private chat text' }],
      },
    });
    assert.ok(manualCurate.jobId);
    assert.equal(capturedCurateSnapshots.length, 1);
    assert.deepEqual(capturedCurateSnapshots[0].messages, []);
    assert.equal(capturedCurateSnapshots[0].systemPrompt, undefined);
    [...activeRuns.values()].at(-1).resolve({ summary: 'manual curate done' });
    await new Promise((r) => setTimeout(r, 20));

    // 2. Enable bot1 explicitly (true), keep bot2 inheriting (null), and turn global ON ->
    //    then turn global OFF: only inheriting bot2's auto job is cancelled; explicit bot1 & manual bot3 survive!
    const b1Cfg = await fx.learning.execute(bot1, {
      action: 'configure',
      expectedRevision: 0,
      config: { review: { enabled: true, memoryEvery: 1, skillEvery: 1 } },
    });
    const b1Epoch = b1Cfg.policy.enabledEpoch;
    assert.ok(b1Epoch >= 1);

    await fx.learning.execute(bot2, {
      action: 'configure',
      expectedRevision: 0,
      config: { review: { memoryEvery: 1, skillEvery: 1 } },
    });
    const globalOn = fx.learning.putPolicy({ expectedRevision: 0, enabled: true });
    assert.equal(globalOn.enabled, true);
    const b2StatusOn = await fx.learning.execute(bot2, { action: 'status' });
    assert.equal(b2StatusOn.policy.overrideEnabled, null);
    assert.equal(b2StatusOn.policy.effectiveEnabled, true);
    assert.ok(b2StatusOn.policy.enabledEpoch > b1Epoch);
    assert.equal((await fx.learning.execute(bot1, { action: 'status' })).policy.enabledEpoch, b1Epoch);

    // Start auto review on bot1 (explicit true), auto curate on bot2 (inheriting), manual review on bot3 (inheriting).
    const b1Job = await fx.learning.execute(bot1, {
      action: 'start',
      mode: 'review',
      automatic: true,
      policyEpoch: b1Epoch,
      requestId: 'b1-auto-review',
      turns: 1,
      iterations: 1,
      snapshot: makeReviewSnapshot('conv-b1', 0, 2),
    });
    const b2Job = await fx.learning.execute(bot2, {
      action: 'start',
      mode: 'curate',
      automatic: true,
      policyEpoch: b2StatusOn.policy.enabledEpoch,
      requestId: 'b2-auto-curate',
      snapshot: { provider: 'openai', model: 'gpt-test', sessionId: 'conv-b2' },
    });
    const b3ManualJob = await fx.learning.execute(bot3, {
      action: 'start',
      mode: 'review',
      automatic: false,
      requestId: 'b3-manual-review',
      snapshot: makeReviewSnapshot('conv-b3', 0, 2),
    });
    assert.ok(b1Job.jobId && b2Job.jobId && b3ManualJob.jobId);

    // Global OFF cancels ONLY inheriting auto job (bot2); bot1 (explicit true) and bot3 (manual) keep running!
    fx.learning.putPolicy({ expectedRevision: 1, enabled: false });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal((await fx.learning.execute(bot2, { action: 'next', jobId: b2Job.jobId })).status, 'cancelled');
    assert.equal((await fx.learning.execute(bot1, { action: 'status' })).activeJob?.jobId, b1Job.jobId);
    assert.equal((await fx.learning.execute(bot3, { action: 'status' })).activeJob?.jobId, b3ManualJob.jobId);

    // Disabling bot1 directly cancels its in-flight auto review WITHOUT restoring consumedCounters!
    await fx.learning.execute(bot1, {
      action: 'configure',
      expectedRevision: 1,
      config: { review: { enabled: false } },
    });
    await new Promise((r) => setTimeout(r, 25));
    const b1AfterDisable = await fx.learning.execute(bot1, { action: 'status' });
    assert.equal(b1AfterDisable.lastJob?.status, 'cancelled');
    assert.equal(b1AfterDisable.counters.turnsSinceMemoryReview, 0, 'policy-disabled cancel must not restore counters');
    assert.equal(b1AfterDisable.counters.itersSinceSkillReview, 0, 'policy-disabled cancel must not restore counters');

    // Finish manual job on bot3 cleanly.
    [...activeRuns.values()].forEach((r) => r.resolve({ summary: 'done' }));
    await new Promise((r) => setTimeout(r, 25));

    // 3. Re-enable bot1 -> new enabledEpoch;
    //    - Old Host automatic review missing policyEpoch or missing span -> policy-boundary-required (manual unrestricted).
    //    - Stale policyEpoch -> policy-changed; anchored afterEntryId > prior cursor -> accepted.
    const b1Reenabled = await fx.learning.execute(bot1, {
      action: 'configure',
      expectedRevision: 2,
      config: { review: { enabled: true } },
    });
    const b1Epoch2 = b1Reenabled.policy.enabledEpoch;
    assert.ok(b1Epoch2 > b1Epoch);

    const oldHostNoEpoch = await fx.learning.execute(bot1, {
      action: 'start',
      mode: 'review',
      automatic: true,
      requestId: 'b1-old-host-no-epoch',
      turns: 1,
      iterations: 1,
      snapshot: makeReviewSnapshot('conv-b1', 0, 20),
    });
    assert.deepEqual(oldHostNoEpoch, { jobId: null, status: 'deferred', reason: 'policy-boundary-required' });

    const missingSpan = await fx.learning.execute(bot1, {
      action: 'start',
      mode: 'review',
      automatic: true,
      policyEpoch: b1Epoch2,
      requestId: 'b1-missing-span',
      turns: 1,
      iterations: 1,
      snapshot: {
        messages: [{ role: 'user', content: 'hi' }],
        model: 'gpt-test',
        provider: 'openai',
        sessionId: 'conv-b1',
        memoryEnabled: true,
        memory: { enabled: true, canRead: true, canWrite: true, mode: 'read-write' },
      },
    });
    assert.deepEqual(missingSpan, { jobId: null, status: 'deferred', reason: 'policy-boundary-required' });

    const manualReviewNoEpoch = await fx.learning.execute(bot1, {
      action: 'start',
      mode: 'review',
      automatic: false,
      requestId: 'b1-manual-no-epoch',
      snapshot: {
        messages: [{ role: 'user', content: 'manual check' }],
        model: 'gpt-test',
        provider: 'openai',
        memoryEnabled: true,
        memory: { enabled: true, canRead: true, canWrite: true, mode: 'read-write' },
      },
    });
    assert.ok(manualReviewNoEpoch.jobId);
    [...activeRuns.values()].at(-1).resolve({ summary: 'manual ok' });
    await new Promise((r) => setTimeout(r, 25));

    const staleEpochRes = await fx.learning.execute(bot1, {
      action: 'start',
      mode: 'review',
      automatic: true,
      policyEpoch: b1Epoch,
      requestId: 'b1-stale-epoch',
      turns: 1,
      iterations: 1,
      snapshot: makeReviewSnapshot('conv-b1', 20, 22),
    });
    assert.deepEqual(staleEpochRes, { jobId: null, status: 'deferred', reason: 'policy-changed' });

    const anchoredRes = await fx.learning.execute(bot1, {
      action: 'start',
      mode: 'review',
      automatic: true,
      policyEpoch: b1Epoch2,
      requestId: 'b1-new-epoch-anchored',
      turns: 1,
      iterations: 1,
      snapshot: makeReviewSnapshot('conv-b1', 20, 22),
    });
    assert.ok(anchoredRes.jobId, 'new epoch must accept Host anchored floor afterEntryId > prior cursor');
    [...activeRuns.values()].at(-1).resolve({ summary: 'anchored ok' });
    await new Promise((r) => setTimeout(r, 25));

    const b1Final = await fx.learning.execute(bot1, { action: 'status' });
    assert.equal(b1Final.counters.reviewCursor.throughEntryId, 22);
    assert.equal(b1Final.counters.reviewCursor.epoch, b1Epoch2);

    // 4. Continuous true -> inherit(null) while global is ON must preserve bot1's enabledEpoch
    //    (never reset to globalRow.enabledEpoch and drop in-flight messages); meanwhile editing
    //    intervals on an already-inheriting Bot (bot2) must not persist a redundant enabledEpoch.
    const globalOn2 = fx.learning.putPolicy({ expectedRevision: 2, enabled: true });
    assert.ok(globalOn2.enabledEpoch > b1Epoch2);

    const b1ContinuousInherit = await fx.learning.execute(bot1, {
      action: 'configure',
      expectedRevision: 3,
      config: { review: { enabled: null } },
    });
    assert.equal(b1ContinuousInherit.policy.overrideEnabled, null);
    assert.equal(b1ContinuousInherit.policy.effectiveEnabled, true);
    assert.equal(
      b1ContinuousInherit.policy.enabledEpoch,
      b1Epoch2,
      'continuous true -> follow(global ON) must preserve existing enabledEpoch',
    );

    const b2InheritParamEdit = await fx.learning.execute(bot2, {
      action: 'configure',
      expectedRevision: 1,
      config: { review: { memoryEvery: 2 } },
    });
    assert.equal(b2InheritParamEdit.policy.overrideEnabled, null);
    assert.equal(b2InheritParamEdit.policy.effectiveEnabled, true);
    assert.equal(b2InheritParamEdit.policy.enabledEpoch, globalOn2.enabledEpoch);

    const checkDb = new DatabaseSync(path.join(fx.dataRoot, 'learning.sqlite'));
    try {
      const b1Stored = JSON.parse(checkDb.prepare('SELECT json FROM learning_settings WHERE device_id = ? AND bot_id = ?').get('dev-1', 'bot-1').json);
      const b2Stored = JSON.parse(checkDb.prepare('SELECT json FROM learning_settings WHERE device_id = ? AND bot_id = ?').get('dev-1', 'bot-2').json);
      assert.equal(b1Stored.enabledEpoch, b1Epoch2);
      assert.equal('enabledEpoch' in b2Stored, false, 'inheriting Bot matching global epoch should not persist redundant enabledEpoch');
    } finally {
      checkDb.close();
    }

    // Turning global OFF disables the now-inheriting bot1 and clears its carried epoch;
    // turning global ON again grants a fresh higher epoch.
    fx.learning.putPolicy({ expectedRevision: 3, enabled: false });
    const b1OffViaGlobal = await fx.learning.execute(bot1, { action: 'status' });
    assert.equal(b1OffViaGlobal.policy.effectiveEnabled, false);
    assert.equal(b1OffViaGlobal.policy.enabledEpoch, null);

    const globalOn3 = fx.learning.putPolicy({ expectedRevision: 4, enabled: true });
    assert.ok(globalOn3.enabledEpoch > globalOn2.enabledEpoch);
    const b1ReenabledViaGlobal = await fx.learning.execute(bot1, { action: 'status' });
    assert.equal(b1ReenabledViaGlobal.policy.effectiveEnabled, true);
    assert.equal(b1ReenabledViaGlobal.policy.enabledEpoch, globalOn3.enabledEpoch);
  } finally {
    await fx.close();
  }
});

test('UI, Bot, and authorized Center MCP share one learning policy implementation, enforce scopes/privilege boundaries, and update Host snapshot ETag without bumping execution revision', async () => {
  for (const spec of [
    { name: 'capability_learning_policy_get', readOnly: true, scope: 'pibot:capabilities:read' },
    { name: 'capability_learning_policy_set', readOnly: false, scope: 'pibot:capabilities:write' },
  ]) {
    const op = operationCatalog.find((item) => item.name === spec.name);
    assert.ok(op, `operationCatalog must include ${spec.name}`);
    assert.equal(op.domain, 'capabilities');
    assert.equal(op.readOnly, spec.readOnly);
    assert.equal(op.scope, spec.scope);
    assert.deepEqual(op.audiences, ['bot', 'oauth']);
  }

  // Verify manage_bot_learning tool schema allows null to restore global inheritance.
  const toolSpec = createBotManagementTools({
    collaboration: { manageBotLearning: async () => ({}) },
    memoRequestId: () => 'req-1',
  }).find((tool) => tool.name === 'manage_bot_learning');
  assert.deepEqual(toolSpec.properties.config.properties.review.properties.enabled.type, ['boolean', 'null']);

  const harness = await openCenterHttpHarness();
  try {
    // 1. Auth & CSRF enforcement on /api/learning-policy and /mcp.
    assert.equal((await harness.app.inject({ method: 'GET', url: '/api/learning-policy' })).statusCode, 401);
    assert.equal((await harness.app.inject({ method: 'PUT', url: '/api/learning-policy', payload: { expectedRevision: 0, enabled: true } })).statusCode, 401);
    assert.equal((await harness.mcpRpc(null, 'tools/list')).statusCode, 401);

    const session = await harness.login();
    const owner = harness.owner(session);

    const noCsrf = await harness.app.inject({
      method: 'PUT',
      url: '/api/learning-policy',
      headers: { cookie: session.cookie },
      payload: { expectedRevision: 0, enabled: true },
    });
    assert.equal(noCsrf.statusCode, 403);

    // 2. Host snapshot carries minimal learningPolicy; updating global or Bot learning policy changes ETag
    //    WITHOUT bumping snapshot.revision (execution fingerprint stays untouched).
    const snap1 = await harness.hostRequest('dev-1', 'GET', '/api/host/snapshot');
    assert.equal(snap1.statusCode, 200);
    const etag1 = snap1.headers.etag;
    const snapBody1 = snap1.json();
    assert.deepEqual(snapBody1.learningPolicy, {
      enabled: false,
      enabledEpoch: 0,
      bots: {
        'bot-1': { effectiveEnabled: false, enabledEpoch: null },
        'bot-2': { effectiveEnabled: false, enabledEpoch: null },
      },
    });
    assert.equal(
      (await harness.hostRequest('dev-1', 'GET', '/api/host/snapshot', undefined, { 'if-none-match': etag1 })).statusCode,
      304,
    );

    // 3. OAuth MCP scope filtering & unauthorized rejection.
    const roTools = new Set((await harness.mcpRpc('tok-ro', 'tools/list')).json().result.tools.map((t) => t.name));
    assert.equal(roTools.has('capability_learning_policy_get'), true);
    assert.equal(roTools.has('capability_learning_policy_set'), false);

    const roWriteDenied = await harness.mcpCallTool('tok-ro', 'capability_learning_policy_set', {
      expectedRevision: 0,
      enabled: true,
    });
    assert.equal(roWriteDenied.isError, true);
    assert.equal(roWriteDenied.data?.error?.code, 'TOOL_NOT_FOUND');

    const unrelatedDenied = await harness.mcpCallTool('tok-bots', 'capability_learning_policy_get', {});
    assert.equal(unrelatedDenied.isError, true);
    assert.equal(unrelatedDenied.data?.error?.code, 'TOOL_NOT_FOUND');

    await assert.rejects(
      () => harness.routes.operations.call(
        { kind: 'oauth', clientId: 'mcp-learning-ro', scopes: ['pibot:capabilities:read'] },
        'capability_learning_policy_set',
        { expectedRevision: 0, enabled: true },
      ),
      { code: 'FORBIDDEN' },
    );

    // 4. Authorized MCP global write & UI GET observe exact same underlying state; CAS conflict -> 409/REVISION_CONFLICT.
    const mcpSetGlobal = await harness.mcpCallTool('tok-rw', 'capability_learning_policy_set', {
      expectedRevision: 0,
      enabled: true,
    });
    assert.equal(mcpSetGlobal.isError, false, mcpSetGlobal.raw);
    assert.equal(mcpSetGlobal.data.enabled, true);
    assert.equal(mcpSetGlobal.data.revision, 1);

    const ownerGlobal = (await owner.get('/api/learning-policy')).json();
    assert.equal(ownerGlobal.enabled, true);
    assert.equal(ownerGlobal.revision, 1);
    assert.ok(ownerGlobal.enabledEpoch >= 1);

    const conflictPut = await owner.put('/api/learning-policy', { expectedRevision: 0, enabled: false });
    assert.equal(conflictPut.statusCode, 409);
    assert.equal(conflictPut.json().error.code, 'REVISION_CONFLICT');

    const mcpConflict = await harness.mcpCallTool('tok-rw', 'capability_learning_policy_set', {
      expectedRevision: 0,
      enabled: false,
    });
    assert.equal(mcpConflict.isError, true);
    assert.equal(mcpConflict.data?.error?.code, 'REVISION_CONFLICT');

    // Snapshot ETag invalidated on global change, while execution revision did NOT bump!
    const snap2 = await harness.hostRequest('dev-1', 'GET', '/api/host/snapshot', undefined, { 'if-none-match': etag1 });
    assert.equal(snap2.statusCode, 200);
    assert.notEqual(snap2.headers.etag, etag1);
    assert.equal(snap2.json().revision, snapBody1.revision, 'learning policy change must not bump execution revision');
    assert.equal(snap2.json().learningPolicy.enabled, true);
    assert.equal(snap2.json().learningPolicy.bots['bot-1'].effectiveEnabled, true);
    assert.ok(snap2.json().learningPolicy.bots['bot-1'].enabledEpoch >= 1);

    // 5. Authorization boundaries (following existing Center operations rules):
    //    - Bot with device management grant revoked is rejected with 403 FORBIDDEN.
    //    - Bot configure ONLY mutates that Bot's override (never mutates global), and supports restoring null.
    //    - Authorized Bot (device management grant enabled + active Bot) can read/write global policy.
    harness.store.setDeviceOAuthGrantEnabled('dev-1', false);
    const revokedBotGlobal = await harness.hostOperationCall('dev-1', 'bot-1', 'capability_learning_policy_set', {
      expectedRevision: 1,
      enabled: false,
    });
    assert.equal(revokedBotGlobal.statusCode, 403);
    assert.equal(revokedBotGlobal.json().error.code, 'FORBIDDEN');
    harness.store.setDeviceOAuthGrantEnabled('dev-1', true);

    const botReadGlobal = await harness.hostOperationCall('dev-1', 'bot-1', 'capability_learning_policy_get', {});
    assert.equal(botReadGlobal.statusCode, 200);
    assert.equal(botReadGlobal.json().enabled, true);

    const botDisableSelf = await harness.hostOperationCall('dev-1', 'bot-1', 'capability_learning_configure', {
      expectedRevision: 0,
      config: { review: { enabled: false } },
    });
    assert.equal(botDisableSelf.statusCode, 200, botDisableSelf.body);
    assert.equal(botDisableSelf.json().policy.overrideEnabled, false);
    assert.equal(botDisableSelf.json().policy.effectiveEnabled, false);
    assert.equal((await owner.get('/api/learning-policy')).json().enabled, true);
    assert.equal((await owner.get('/api/learning-policy')).json().revision, 1);

    // Per-Bot override change invalidates Host snapshot ETag without bumping execution revision!
    const snap3 = await harness.hostRequest('dev-1', 'GET', '/api/host/snapshot', undefined, { 'if-none-match': snap2.headers.etag });
    assert.equal(snap3.statusCode, 200);
    assert.notEqual(snap3.headers.etag, snap2.headers.etag);
    assert.equal(snap3.json().revision, snapBody1.revision);
    assert.deepEqual(snap3.json().learningPolicy.bots['bot-1'], {
      effectiveEnabled: false,
      enabledEpoch: null,
    });

    // Restore inherit (null) via authorized MCP -> follows global (true).
    const mcpRestoreInherit = await harness.mcpCallTool('tok-rw', 'capability_learning_configure', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      expectedRevision: 1,
      config: { review: { enabled: null } },
    });
    assert.equal(mcpRestoreInherit.isError, false, mcpRestoreInherit.raw);
    assert.equal(mcpRestoreInherit.data.policy.overrideEnabled, null);
    assert.equal(mcpRestoreInherit.data.policy.effectiveEnabled, true);

    // Authorized Bot can update global learning policy even while other Bots exist.
    const authorizedBotGlobal = await harness.hostOperationCall('dev-1', 'bot-1', 'capability_learning_policy_set', {
      expectedRevision: 1,
      enabled: false,
    });
    assert.equal(authorizedBotGlobal.statusCode, 200, authorizedBotGlobal.body);
    assert.equal(authorizedBotGlobal.json().enabled, false);
    assert.equal((await owner.get('/api/learning-policy')).json().enabled, false);
  } finally {
    await harness.close();
  }
});
