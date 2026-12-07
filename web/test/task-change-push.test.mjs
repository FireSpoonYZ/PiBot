import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CENTER_HOST_ADVERTISED_EVENTS,
  CENTER_HOST_CAPABILITIES_EVENT,
  CENTER_HOST_EVENTS_PROTOCOL,
  CENTER_TASK_CHANGES_PATH,
  CENTER_TASKS_CHANGED_EVENT,
  isKnownCenterChangeEvent,
  normalizeTaskChangesResult,
  parseCenterHostCapabilities,
  parseTaskChangeCursor,
  taskChangeCursorCovers,
} from '../../center-contract/host-events.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { createTaskStore } from '../../center-server/data/tasks.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerAuth } from '../../center-server/auth.js';
import { registerRoutes } from '../../center-server/routes.js';
import { openOperations } from '../../center-server/operations/index.js';
import { errorStatus } from '../../center-server/server.js';
import { connectCenter } from '../../host-core/center-client.js';
import { openDesktopClient } from '../../host-core/desktop-client.js';
import { createTaskDispatchConsumer } from '../../host-core/host-tasks.js';
import { openHost } from '../../host-core/host.js';
import { openRuntime } from '../../host-core/runtime.js';
import { openRelayRegistry } from '../../host-core/relay-registry.js';
import { openRelayServer } from '../../host-core/relay-server.js';
import {
  clearPendingPinChecks,
  createPendingPinCheckState,
  pickNewerTask,
  queuePendingPinChecksForReset,
  reconcilePinnedTasksAfterReset,
  selectPinnedIdsForResetCheck,
  settlePendingPinChecks,
} from '../src/tasks/taskSyncHelpers.ts';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const PASSWORD = 'owner-password-for-task-change-push-tests';
const PUBLIC_URL = 'https://center.example.test';

function ownerPasswordHash(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
}

function cookieOf(res, previous = '') {
  const raw = res.headers['set-cookie'];
  const cookies = (Array.isArray(raw) ? raw : [raw]).filter(Boolean).map((value) => value.split(';')[0]);
  return cookies.length ? cookies.join('; ') : previous;
}

function removeDirSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  const finalValue = await predicate();
  if (finalValue) return finalValue;
  throw new Error(`Timed out waiting for ${label}`);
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

async function openListeningCenter() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-task-push-center-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({
    dataRoot,
    store,
    linkUrl: 'wss://center.example.test/v1/link',
    relay: { getStatus: () => ({ onlineDeviceIds: [] }) },
  });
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
    packages: {},
    bridge,
    execution: {},
    oauth: {},
    linkUrl: 'wss://center.example.test/v1/link',
    turns: {},
    catalog: { status: () => ({ source: 'test' }) },
    publicUrl: PUBLIC_URL,
    createOperations: openOperations,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    app,
    store,
    bridge,
    routes,
    baseUrl,
    async login() {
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
      assert.equal(res.json().authenticated, true);
      return { cookie: cookieOf(res, cookie), csrfToken: res.json().csrfToken };
    },
    async close() {
      routes.close();
      app.server.closeAllConnections?.();
      await app.close();
      bridge.close();
      store.close();
      removeDirSafe(dataRoot);
    },
  };
}

function isSseEvent(frame, eventName) {
  return frame.split(/\r?\n/).some((line) => line === `event: ${eventName}` || line === `event:${eventName}`);
}

function openRawSseStream(baseUrl, { deviceId, deviceToken }) {
  const frames = [];
  let buffer = '';
  let ended = false;
  let statusCode = 0;

  const req = http.request(new URL('/api/host/events', baseUrl), {
    method: 'GET',
    agent: false,
    headers: {
      Authorization: `Bearer ${deviceToken}`,
      'X-Device-Id': deviceId,
    },
  });
  req.on('error', () => {
    ended = true;
  });

  const connected = new Promise((resolve, reject) => {
    req.once('error', reject);
    req.once('response', (res) => {
      statusCode = res.statusCode ?? 0;
      res.setEncoding('utf8');
      res.on('error', () => {
        ended = true;
      });
      res.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const raw = buffer.slice(0, end);
          const sep = /^\r?\n\r?\n/.exec(buffer.slice(end))[0];
          buffer = buffer.slice(end + sep.length);
          frames.push(raw + '\n\n');
        }
      });
      res.once('end', () => {
        ended = true;
      });
      res.once('close', () => {
        ended = true;
      });
      resolve(res);
    });
  });

  req.end();

  return {
    connected,
    frames,
    getStatusCode: () => statusCode,
    isEnded: () => ended,
    close() {
      req.destroy();
    },
  };
}

async function createMockCenterAndRelay(deviceId, { advertiseTasksChanged = true, changesHandler = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-task-push-mock-'));
  const cred = { deviceId, token: randomBytes(32).toString('base64url') };
  const registry = openRelayRegistry({ dataRoot: root });
  try {
    registry.register(cred);
  } finally {
    registry.close();
  }
  const relay = await openRelayServer({ dataRoot: root, port: 0 });
  const sseStreams = [];
  const changesRequests = [];
  let connectionRequests = 0;
  let connectionGate = null;

  const server = http.createServer(async (req, res) => {
    if (req.url === '/api/host/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.write('event: heartbeat\ndata: {}\n\n');
      if (advertiseTasksChanged) {
        res.write(
          `event: ${CENTER_HOST_CAPABILITIES_EVENT}\ndata: ${JSON.stringify({
            protocol: CENTER_HOST_EVENTS_PROTOCOL,
            events: [CENTER_TASKS_CHANGED_EVENT],
          })}\n\n`,
        );
      }
      sseStreams.push(res);
      return;
    }
    if (req.url === '/api/host/connection') {
      connectionRequests += 1;
      const gate = connectionGate;
      if (gate) await gate.promise;
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ linkUrl: relay.url }));
      return;
    }
    if (req.url === CENTER_TASK_CHANGES_PATH && req.method === 'POST') {
      let bodyText = '';
      req.setEncoding('utf8');
      for await (const chunk of req) bodyText += chunk;
      const parsed = bodyText ? JSON.parse(bodyText) : {};
      changesRequests.push(parsed);
      const responseBody = changesHandler
        ? await changesHandler(parsed)
        : { epoch: 'mock-epoch-1', seq: 1, reset: true, tasks: [], removedIds: [] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(responseBody));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const centerUrl = `http://127.0.0.1:${port}`;

  return {
    root,
    relay,
    cred,
    centerUrl,
    sseStreams,
    changesRequests,
    getConnectionRequests: () => connectionRequests,
    setConnectionGate(gate) {
      connectionGate = gate;
    },
    async close() {
      for (const stream of sseStreams) {
        try { stream.destroy(); } catch { /* ignore */ }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await relay.close();
      removeDirSafe(root);
    },
  };
}

function makeTaskFixture(id, overrides = {}) {
  return {
    id,
    title: `Task ${id}`,
    requirement: `Requirement for ${id}`,
    sourceText: `Requirement for ${id}`,
    status: 'working',
    summary: '',
    origin: { kind: 'ui', label: '' },
    coordinatorDeviceId: 'dev-1',
    coordinatorBotId: 'bot-1',
    botRefs: [{ deviceId: 'dev-1', botId: 'bot-1', botName: 'Bot 1' }],
    pendingPrompt: null,
    adoption: null,
    steps: [],
    logs: [],
    revision: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

test('center-contract/host-events validates capabilities, change cursor, delta payloads and known event whitelist', () => {
  assert.equal(CENTER_HOST_EVENTS_PROTOCOL, 1);
  assert.deepEqual([...CENTER_HOST_ADVERTISED_EVENTS], ['tasks-changed', 'bot-directory-changed']);
  assert.equal(isKnownCenterChangeEvent('tasks-changed'), true);
  assert.equal(isKnownCenterChangeEvent('bot-directory-changed'), true);
  assert.equal(isKnownCenterChangeEvent('task-ready'), false);
  assert.equal(isKnownCenterChangeEvent('config-changed'), false);
  assert.equal(isKnownCenterChangeEvent('unknown-event'), false);

  assert.deepEqual(
    parseCenterHostCapabilities('{"protocol":1,"events":["tasks-changed","bot-directory-changed","tasks-changed"]}'),
    { protocol: 1, events: ['tasks-changed', 'bot-directory-changed'] },
  );
  assert.equal(parseCenterHostCapabilities('not-json'), null);
  assert.equal(parseCenterHostCapabilities({ protocol: 0, events: [] }), null);
  assert.equal(parseCenterHostCapabilities({ protocol: 1, events: ['INVALID_UPPER'] }), null);
  assert.equal(parseCenterHostCapabilities({ protocol: 1, events: Array.from({ length: 33 }, (_, i) => `ev-${i}`) }), null);

  const cursor = parseTaskChangeCursor('{"epoch":"ep-1","seq":5}');
  assert.deepEqual(cursor, { epoch: 'ep-1', seq: 5 });
  assert.equal(parseTaskChangeCursor({ epoch: '', seq: 0 }), null);
  assert.equal(parseTaskChangeCursor({ epoch: 'ep-1', seq: -1 }), null);
  assert.equal(taskChangeCursorCovers({ epoch: 'ep-1', seq: 5 }, { epoch: 'ep-1', seq: 5 }), true);
  assert.equal(taskChangeCursorCovers({ epoch: 'ep-1', seq: 5 }, { epoch: 'ep-1', seq: 6 }), false);
  assert.equal(taskChangeCursorCovers({ epoch: 'ep-1', seq: 5 }, { epoch: 'ep-2', seq: 1 }), false);

  assert.deepEqual(
    normalizeTaskChangesResult({ epoch: 'ep-1', seq: 3, reset: false, tasks: [{ id: 't1' }], removedIds: ['t2'] }),
    { epoch: 'ep-1', seq: 3, reset: false, tasks: [{ id: 't1' }], removedIds: ['t2'] },
  );
  assert.equal(normalizeTaskChangesResult({ epoch: 'ep-1', seq: 3, reset: 'nope', tasks: [] }), null);
  assert.equal(normalizeTaskChangesResult({ epoch: 'ep-1', seq: 3, reset: false, tasks: [{}] }), null);
  assert.equal(normalizeTaskChangesResult({ epoch: 'ep-1', seq: 3, reset: false, removedIds: [''] }), null);
});

test('createTaskStore emits tasks-changed only after transaction COMMIT and discards hooks on ROLLBACK', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        coordinator_device_id TEXT,
        coordinator_bot_id TEXT,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE task_dispatches (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        step_id TEXT,
        kind TEXT NOT NULL,
        device_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        task_title TEXT NOT NULL,
        status TEXT NOT NULL,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        execution_revision INTEGER NOT NULL DEFAULT 1,
        instruction TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        error TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE task_dispatcher (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        device_id TEXT,
        bot_id TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TRIGGER fail_dispatch_insert BEFORE INSERT ON task_dispatches
      BEGIN
        SELECT RAISE(ABORT, 'simulated dispatch failure after saveTask');
      END;
    `);
    let frames = [];
    const afterCommit = (hook) => {
      if (frames.length) frames[frames.length - 1].push(hook);
      else hook();
    };
    const transaction = (fn) => {
      db.exec('BEGIN IMMEDIATE');
      frames = [[]];
      let result;
      let hooks = [];
      try {
        result = fn();
        db.exec('COMMIT');
        hooks = frames[0] || [];
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      } finally {
        frames = [];
      }
      for (const hook of hooks) hook();
      return result;
    };
    const taskStore = createTaskStore({
      db,
      transaction,
      afterCommit,
      listBotsSnapshot: () => [{ deviceId: 'dev-1', botId: 'bot-1', name: 'Bot 1', isPrimary: true }],
    });
    const notifications = [];
    taskStore.onTasksChanged((cursor) => notifications.push(cursor));

    // saveTask runs before insertDispatchStmt, then the trigger forces ROLLBACK.
    assert.throws(() => {
      taskStore.executeTaskAction(
        { action: 'create', text: 'Rollback test', coordinatorDeviceId: 'dev-1', coordinatorBotId: 'bot-1' },
        { actor: { kind: 'owner' } },
      );
    }, /simulated dispatch failure after saveTask/);

    await delay(10);
    assert.equal(taskStore.getTaskChangeCursor().seq, 0);
    assert.equal(notifications.length, 0);
    assert.equal(taskStore.executeTaskAction({ action: 'list' }).result.tasks.length, 0);

    // Once the trigger is dropped, COMMIT succeeds and fires exactly one notification.
    db.exec('DROP TRIGGER fail_dispatch_insert');
    const created = taskStore.executeTaskAction(
      { action: 'create', text: 'Commit test', coordinatorDeviceId: 'dev-1', coordinatorBotId: 'bot-1' },
      { actor: { kind: 'owner' } },
    ).result.task;
    await waitFor(() => notifications.length === 1, { label: 'post-commit tasks-changed' });
    assert.equal(taskStore.getTaskChangeCursor().seq, 1);
    const delta = taskStore.getTaskChanges({ epoch: taskStore.getTaskChangeCursor().epoch, sinceSeq: 0 });
    assert.equal(delta.reset, false);
    assert.equal(delta.tasks.length, 1);
    assert.equal(delta.tasks[0].id, created.id);
  } finally {
    db.close();
  }
});

test('Center rejects archived task and step targets atomically and accepts new assignments after restore', (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-task-archive-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  t.after(() => { store.close(); removeDirSafe(dataRoot); });
  const coordinator = { deviceId: 'dev-a', botId: 'coordinator' };
  const peer = { deviceId: 'dev-b', botId: 'peer' };
  store.replaceDeviceBots(coordinator.deviceId, [{ ...coordinator, name: 'Coordinator' }]);
  const syncPeer = (archivedAt) => store.replaceDeviceBots(peer.deviceId, [{ ...peer, name: 'Peer', archivedAt }]);
  syncPeer('2026-11-29T00:00:00.000Z');
  const run = (payload, actor = coordinator) => store.executeTaskAction(payload, { actor: { kind: 'bot', ...actor } }).result.task;
  const created = run({
    action: 'create', text: 'Transfer coordination', directStart: true,
    steps: [{ id: 's1', text: 'Existing step', ...coordinator }],
  });
  const read = () => run({ action: 'get', taskId: created.id });
  const before = read();
  const assign = {
    action: 'assign', taskId: before.id, expectedRevision: before.revision,
    coordinatorDeviceId: peer.deviceId, coordinatorBotId: peer.botId,
  };
  const updateStep = {
    action: 'update', taskId: before.id, expectedRevision: before.revision,
    stepPatches: [{ stepId: 's1', ...peer }],
  };
  for (const payload of [assign, updateStep]) {
    assert.throws(() => run(payload), { code: 'INVALID_STATE', message: /已归档/ });
    assert.deepEqual(read(), before);
  }

  syncPeer(null);
  const transferred = run(assign);
  assert.equal(transferred.coordinatorDeviceId, peer.deviceId);
  assert.equal(transferred.coordinatorBotId, peer.botId);
  assert.deepEqual(transferred.steps, before.steps);
  const reassigned = run({ ...updateStep, expectedRevision: transferred.revision }, peer);
  assert.equal(reassigned.steps[0].deviceId, peer.deviceId);
  assert.equal(reassigned.steps[0].botId, peer.botId);
});

test('Center tasks-changed covers committed mutations, no-dispatch updates, claim, timeout, failed receipt and delete while ignoring reads, duplicate lease renewals and failed writes', { timeout: 15_000 }, async () => {
  const center = await openListeningCenter();
  let client1 = null;
  let unwiredClient = null;
  let rawStream = null;
  let revokedStream = null;
  try {
    const dev1 = { deviceId: 'dev-task-1', deviceToken: randomBytes(32).toString('base64url') };
    const dev2 = { deviceId: 'dev-task-2', deviceToken: randomBytes(32).toString('base64url') };
    const devRevoked = { deviceId: 'dev-task-revoked', deviceToken: randomBytes(32).toString('base64url') };
    for (const dev of [dev1, dev2, devRevoked]) {
      center.bridge.registry.register({ deviceId: dev.deviceId, token: dev.deviceToken, displayName: dev.deviceId });
    }
    center.store.replaceDeviceBots(dev1.deviceId, [
      { deviceId: dev1.deviceId, botId: 'bot-coord', name: 'Coordinator', isPrimary: true },
      { deviceId: dev1.deviceId, botId: 'bot-worker', name: 'Worker', isPrimary: false },
      { deviceId: dev1.deviceId, botId: 'bot-dispatch', name: '任务分派', isPrimary: false },
    ]);
    center.store.setTaskDispatcher({ deviceId: dev1.deviceId, botId: 'bot-dispatch' });

    const { cookie, csrfToken } = await center.login();
    const taskChangedCursors = [];
    let taskReadyCount = 0;
    let configChangedCount = 0;
    let capabilitiesReceived = null;

    client1 = await connectCenter({
      centerUrl: center.baseUrl,
      deviceId: dev1.deviceId,
      deviceToken: dev1.deviceToken,
      onChange: () => { configChangedCount += 1; },
      onTaskReady: () => { taskReadyCount += 1; },
      onTasksChanged: (cursor) => { taskChangedCursors.push(cursor); },
      onCapabilities: (caps) => { capabilitiesReceived = caps; },
    });
    // Caller without onTasksChanged must NOT report tasks-changed as supported.
    unwiredClient = await connectCenter({
      centerUrl: center.baseUrl,
      deviceId: dev2.deviceId,
      deviceToken: dev2.deviceToken,
    });
    rawStream = openRawSseStream(center.baseUrl, dev2);
    revokedStream = openRawSseStream(center.baseUrl, devRevoked);
    await rawStream.connected;
    await revokedStream.connected;

    await waitFor(() => client1.supportsEvent(CENTER_TASKS_CHANGED_EVENT), {
      label: 'client1 explicit capabilities handshake',
    });
    assert.deepEqual(capabilitiesReceived, { protocol: 1, events: ['tasks-changed', 'bot-directory-changed'] });
    assert.equal(unwiredClient.supportsEvent(CENTER_TASKS_CHANGED_EVENT), false);

    // Unauthenticated & revoked devices are rejected from /api/host/tasks/changes.
    const unauthChanges = await center.app.inject({
      method: 'POST',
      url: CENTER_TASK_CHANGES_PATH,
      payload: {},
    });
    assert.equal(unauthChanges.statusCode, 401);

    center.bridge.registry.revoke(devRevoked.deviceId);
    const revokedChanges = await center.app.inject({
      method: 'POST',
      url: CENTER_TASK_CHANGES_PATH,
      headers: { authorization: `Bearer ${devRevoked.deviceToken}`, 'x-device-id': devRevoked.deviceId },
      payload: {},
    });
    assert.equal(revokedChanges.statusCode, 401);

    // Initial cursor fetch resets so caller loads paginated list once.
    const initial = await client1.globalTaskChanges({});
    assert.equal(initial.reset, true);
    assert.equal(typeof initial.epoch, 'string');
    assert.equal(initial.seq, 0);
    let cursor = { epoch: initial.epoch, seq: initial.seq };

    // 1. Reads, empty dispatch polls, and unlisted notifyAll events must NOT emit tasks-changed.
    assert.equal((await center.app.inject({ method: 'GET', url: '/api/tasks', headers: { cookie } })).statusCode, 200);
    await client1.globalTasks({ action: 'list', status: 'active' });
    await client1.pollTaskDispatches({ cursor: null });
    center.routes.notifyAll('not-in-whitelist-event');
    center.routes.notifyAll();
    await waitFor(() => configChangedCount === 1, { label: 'sentinel after read-only operations' });
    assert.equal(taskChangedCursors.length, 0);
    assert.equal(rawStream.frames.some((f) => isSseEvent(f, 'not-in-whitelist-event')), false);

    // 2. Web create -> tasks-changed with cursor only (no title/requirement body in SSE frame).
    const secretTitle = 'SecretTaskTitleOnlyInDeltaBody';
    const createRes = await center.app.inject({
      method: 'POST',
      url: '/api/tasks/action',
      headers: { cookie, 'x-csrf-token': csrfToken },
      payload: {
        action: 'create',
        title: secretTitle,
        text: 'SecretRequirementPayload',
        coordinatorDeviceId: dev1.deviceId,
        coordinatorBotId: 'bot-coord',
        directStart: true,
        steps: [{ id: 'step-w1', text: 'Worker step', deviceId: dev1.deviceId, botId: 'bot-worker', status: 'todo' }],
      },
    });
    assert.equal(createRes.statusCode, 200);
    const createdTask = createRes.json().task;
    await waitFor(() => taskChangedCursors.length >= 1, { label: 'tasks-changed after web create' });
    await waitFor(
      () => rawStream.frames.some((f) => isSseEvent(f, CENTER_TASKS_CHANGED_EVENT)),
      { label: 'rawStream tasks-changed frame' },
    );
    assert.equal(revokedStream.isEnded(), true);
    assert.equal(revokedStream.frames.some((f) => isSseEvent(f, CENTER_TASKS_CHANGED_EVENT)), false);
    assert.equal(revokedStream.frames.some((f) => f.includes(secretTitle) || f.includes('SecretRequirementPayload')), false);
    assert.equal(rawStream.frames.some((f) => f.includes(secretTitle) || f.includes('SecretRequirementPayload')), false);
    const deltaAfterCreate = await client1.globalTaskChanges(cursor);
    assert.equal(deltaAfterCreate.reset, false);
    assert.deepEqual(deltaAfterCreate.removedIds, []);
    assert.equal(deltaAfterCreate.tasks.length, 1);
    assert.equal(deltaAfterCreate.tasks[0].id, createdTask.id);
    cursor = { epoch: deltaAfterCreate.epoch, seq: deltaAfterCreate.seq };

    // 3. No-dispatch device/Bot metadata update -> triggers tasks-changed, NOT task-ready.
    const readyBeforeNoDispatch = taskReadyCount;
    const countBeforeNoDispatch = taskChangedCursors.length;
    const updatedRes = await client1.globalTasks({
      action: 'update',
      actorBotId: 'bot-coord',
      taskId: createdTask.id,
      expectedRevision: createdTask.revision,
      summary: 'Metadata-only update without dispatch',
    });
    assert.equal(updatedRes.task.revision, createdTask.revision + 1);
    await waitFor(() => taskChangedCursors.length > countBeforeNoDispatch, { label: 'tasks-changed after no-dispatch update' });
    assert.equal(taskReadyCount, readyBeforeNoDispatch);
    const deltaAfterUpdate = await client1.globalTaskChanges(cursor);
    assert.equal(deltaAfterUpdate.reset, false);
    assert.equal(deltaAfterUpdate.tasks[0].summary, 'Metadata-only update without dispatch');
    cursor = { epoch: deltaAfterUpdate.epoch, seq: deltaAfterUpdate.seq };

    // 4. OAuth MCP write -> triggers tasks-changed.
    const countBeforeOAuth = taskChangedCursors.length;
    const oauthRes = await center.routes.operations.call(
      { kind: 'oauth', clientId: 'mcp-tasks-test', scopes: ['pibot:automation:read', 'pibot:automation:write'], botTargets: [] },
      'automation_task_update',
      { taskId: createdTask.id, expectedRevision: updatedRes.task.revision, summary: 'Updated by OAuth MCP' },
    );
    assert.equal(oauthRes.task.summary, 'Updated by OAuth MCP');
    await waitFor(() => taskChangedCursors.length > countBeforeOAuth, { label: 'tasks-changed after OAuth update' });
    const deltaAfterOAuth = await client1.globalTaskChanges(cursor);
    assert.equal(deltaAfterOAuth.tasks[0].summary, 'Updated by OAuth MCP');
    cursor = { epoch: deltaAfterOAuth.epoch, seq: deltaAfterOAuth.seq };

    // 5. Failed/rolled-back write (stale revision conflict) -> NO tasks-changed and NO seq advance.
    const countBeforeConflict = taskChangedCursors.length;
    const conflictRes = await center.app.inject({
      method: 'POST',
      url: '/api/tasks/action',
      headers: { cookie, 'x-csrf-token': csrfToken },
      payload: { action: 'update', taskId: createdTask.id, expectedRevision: 1, summary: 'Must fail' },
    });
    assert.equal(conflictRes.statusCode, 409);
    center.routes.notifyAll();
    await waitFor(() => configChangedCount === 2, { label: 'sentinel after revision conflict' });
    assert.equal(taskChangedCursors.length, countBeforeConflict);
    assert.equal(center.store.getTaskChangeCursor().seq, cursor.seq);

    // 6. Claim dispatch & duplicate lease renewal -> NO tasks-changed; failed receipt -> DOES trigger tasks-changed.
    const polled = await client1.pollTaskDispatches({ cursor: null });
    const stepDispatch = polled.items.find((item) => item.stepId === 'step-w1');
    assert.ok(stepDispatch, 'worker step dispatch should be claimed');
    await client1.reportTaskDispatch(stepDispatch.id, { status: 'running' });
    await client1.reportTaskDispatch(stepDispatch.id, { status: 'running' });
    center.routes.notifyAll();
    await waitFor(() => configChangedCount === 3, { label: 'sentinel after duplicate lease renewal' });
    assert.equal(taskChangedCursors.length, countBeforeConflict);
    assert.equal(center.store.getTaskChangeCursor().seq, cursor.seq);

    const countBeforeFailedReceipt = taskChangedCursors.length;
    await client1.reportTaskDispatch(stepDispatch.id, { status: 'failed', error: 'Worker execution failed' });
    await waitFor(() => taskChangedCursors.length > countBeforeFailedReceipt, { label: 'tasks-changed after failed receipt' });
    const deltaAfterFailedReceipt = await client1.globalTaskChanges(cursor);
    assert.equal(deltaAfterFailedReceipt.tasks[0].steps.find((s) => s.id === 'step-w1').status, 'blocked');
    cursor = { epoch: deltaAfterFailedReceipt.epoch, seq: deltaAfterFailedReceipt.seq };

    // 7. Dispatch timeout expiry -> updates task & triggers tasks-changed.
    const coordDispatch = polled.items.find((item) => item.stepId === null);
    assert.ok(coordDispatch, 'coordinator dispatch should be claimed');
    const countBeforeExpiry = taskChangedCursors.length;
    center.store.pollTaskDispatches(dev1.deviceId, null, { now: coordDispatch.expiresAt + 1000 });
    await waitFor(() => taskChangedCursors.length > countBeforeExpiry, { label: 'tasks-changed after dispatch expiry' });
    const deltaAfterExpiry = await client1.globalTaskChanges(cursor);
    assert.equal(deltaAfterExpiry.tasks[0].id, createdTask.id);
    cursor = { epoch: deltaAfterExpiry.epoch, seq: deltaAfterExpiry.seq };

    // 8. Claim unassigned task -> updates task & triggers tasks-changed.
    const countBeforeUnassigned = taskChangedCursors.length;
    const unassigned = center.store.executeTaskAction(
      { action: 'create', title: 'Unassigned', text: 'Needs claim', coordinatorBotId: null },
      { actor: { kind: 'owner' } },
    ).result.task;
    await waitFor(() => taskChangedCursors.length > countBeforeUnassigned, { label: 'tasks-changed after unassigned create' });
    cursor = center.store.getTaskChangeCursor();
    const countBeforeClaim = taskChangedCursors.length;
    const claimedTargets = center.store.claimUnassignedTasks({ devices: [{ deviceId: dev1.deviceId, online: true }] });
    assert.deepEqual(claimedTargets, [dev1.deviceId]);
    await waitFor(() => taskChangedCursors.length > countBeforeClaim, { label: 'tasks-changed after claimUnassignedTasks' });
    const deltaAfterClaim = await client1.globalTaskChanges(cursor);
    assert.equal(deltaAfterClaim.tasks.some((t) => t.id === unassigned.id && t.coordinatorBotId === 'bot-dispatch'), true);
    cursor = { epoch: deltaAfterClaim.epoch, seq: deltaAfterClaim.seq };

    // 9. Delete task -> triggers tasks-changed and reports removedIds.
    const countBeforeDelete = taskChangedCursors.length;
    const delRes = await center.app.inject({
      method: 'POST',
      url: '/api/tasks/action',
      headers: { cookie, 'x-csrf-token': csrfToken },
      payload: { action: 'delete', taskId: createdTask.id },
    });
    assert.equal(delRes.statusCode, 200);
    await waitFor(() => taskChangedCursors.length > countBeforeDelete, { label: 'tasks-changed after delete' });
    const deltaAfterDelete = await client1.globalTaskChanges(cursor);
    assert.equal(deltaAfterDelete.reset, false);
    assert.deepEqual(deltaAfterDelete.removedIds, [createdTask.id]);
    assert.equal(deltaAfterDelete.tasks.length, 0);
  } finally {
    rawStream?.close();
    revokedStream?.close();
    if (client1) await client1.close();
    if (unwiredClient) await unwiredClient.close();
    await center.close();
  }
});

test('createTaskDispatchConsumer uses change feed without full downloads on idle polls, keeps lease renewal and directory path, handles racing events, reconnect, Center restart and old Center fallback', { timeout: 10_000 }, async () => {
  const deviceId = 'dev-host-1';
  let serverEpoch = 'epoch-1';
  let serverSeq = 1;
  let serverTasks = new Map([['t1', makeTaskFixture('t1', { revision: 1 })]]);
  let pendingDelta = { tasks: [], removedIds: [] };
  let activeDispatches = [];
  let listCalls = 0;
  let changesCalls = 0;
  let directoryCalls = 0;
  let receiptCalls = [];
  let listGate = null;
  let changesGate = null;
  let failNextChanges = false;

  const awaitWithAbort = (gate, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return;
    }
    const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    signal?.addEventListener('abort', onAbort, { once: true });
    gate.promise.then(
      (value) => { signal?.removeEventListener('abort', onAbort); resolve(value); },
      (err) => { signal?.removeEventListener('abort', onAbort); reject(err); },
    );
  });

  const makeClient = ({ supportsFeed }) => ({
    supportsEvent: (name) => supportsFeed && name === CENTER_TASKS_CHANGED_EVENT,
    async pollTaskDispatches() {
      return { items: activeDispatches, nextCursor: null };
    },
    async reportTaskDispatch(id, receipt) {
      receiptCalls.push({ id, receipt });
      return { id, status: receipt.status, cancelRequested: false };
    },
    async globalTasks(body, signal) {
      if (body.action === 'list') {
        listCalls += 1;
        if (listGate) await awaitWithAbort(listGate, signal);
        return { tasks: [...serverTasks.values()], nextCursor: null };
      }
      if (body.action === 'get') {
        return { task: serverTasks.get(body.taskId) ?? null };
      }
      return {};
    },
    async globalTaskChanges(body, signal) {
      changesCalls += 1;
      if (changesGate) await awaitWithAbort(changesGate, signal);
      if (failNextChanges) {
        failNextChanges = false;
        throw new Error('transient changes failure');
      }
      if (body.epoch !== serverEpoch || typeof body.seq !== 'number') {
        return { epoch: serverEpoch, seq: serverSeq, reset: true, tasks: [], removedIds: [] };
      }
      const delta = {
        epoch: serverEpoch,
        seq: serverSeq,
        reset: false,
        tasks: [...pendingDelta.tasks],
        removedIds: [...pendingDelta.removedIds],
      };
      pendingDelta = { tasks: [], removedIds: [] };
      return delta;
    },
    async getBotSync() {
      directoryCalls += 1;
      return { bots: [{ deviceId, botId: 'bot-1', name: 'Bot 1' }] };
    },
  });

  let currentClient = makeClient({ supportsFeed: true });
  let cachedTasks = [];
  let cachedBots = [];
  const fakeRuntime = {
    async getSubmission() { return { status: 'placed' }; },
    async cancelTaskDispatch() {},
    async submitTaskDispatch() { return { status: 'queued' }; },
  };

  const consumer = createTaskDispatchConsumer({
    runtime: fakeRuntime,
    getClient: () => currentClient,
    getDeviceId: () => deviceId,
    isReady: () => true,
    onTasksSynced: ({ tasks, bots }) => {
      if (Array.isArray(tasks)) cachedTasks = tasks;
      if (Array.isArray(bots)) cachedBots = bots;
    },
    onTaskChanges: ({ tasks, removedIds }) => {
      const removed = new Set(removedIds);
      const map = new Map(cachedTasks.filter((t) => !removed.has(t.id)).map((t) => [t.id, t]));
      for (const t of tasks) {
        if (t.status === 'done' || t.status === 'cancelled') map.delete(t.id);
        else map.set(t.id, t);
      }
      cachedTasks = [...map.values()];
    },
  });

  try {
    // 1. Initial sync on confirmed change feed: hold initial delta while resume()'s
    // wake()->syncCaches, ensureTaskCacheSynced and notifyCapabilities all run on the
    // SAME client — none of them may re-dirty the in-flight sync into a duplicate call.
    changesGate = createDeferred();
    consumer.resume();
    await waitFor(() => changesCalls === 1 && directoryCalls === 1, {
      label: 'initial sync in-flight while syncCaches already ran',
    });
    const ensuredInitial = consumer.ensureTaskCacheSynced();
    consumer.notifyCapabilities();
    changesGate.resolve();
    changesGate = null;
    assert.equal(await ensuredInitial, true);
    await waitFor(() => consumer.isChangeFeedActive() && cachedTasks.length === 1 && cachedBots.length === 1, {
      label: 'initial change-feed load',
    });
    await delay(30);
    assert.equal(listCalls, 1);
    assert.equal(changesCalls, 1);
    assert.equal(cachedBots.length, 1);

    // 2. Idle empty dispatch polls do NOT download tasks again or even call globalTaskChanges.
    const dirBeforeIdle = directoryCalls;
    consumer.wake();
    await waitFor(() => directoryCalls > dirBeforeIdle, { label: 'idle wake completed' });
    assert.equal(listCalls, 1);
    assert.equal(changesCalls, 1);

    // 3. Stale cursor hint (already covered) is a no-op; newer cursor pulls delta ONLY (no list, no directory).
    consumer.notifyTasksChanged({ epoch: serverEpoch, seq: serverSeq });
    await delay(30);
    assert.equal(changesCalls, 1);
    assert.equal(listCalls, 1);

    const dirBeforeTaskEvent = directoryCalls;
    const t2 = makeTaskFixture('t2', { revision: 1 });
    serverTasks.set('t2', t2);
    serverSeq = 2;
    pendingDelta = { tasks: [t2], removedIds: [] };
    consumer.notifyTasksChanged({ epoch: serverEpoch, seq: 2 });
    await waitFor(() => cachedTasks.some((t) => t.id === 't2'), { label: 'delta add t2' });
    assert.equal(listCalls, 1);
    assert.equal(changesCalls, 2);
    assert.equal(directoryCalls, dirBeforeTaskEvent, 'task change must not trigger directory sync');

    // 4. Deletion + completion leave active cache via delta.
    serverTasks.delete('t1');
    const t2Done = makeTaskFixture('t2', { status: 'done', revision: 2 });
    serverTasks.set('t2', t2Done);
    serverSeq = 3;
    pendingDelta = { tasks: [t2Done], removedIds: ['t1'] };
    consumer.notifyTasksChanged({ epoch: serverEpoch, seq: 3 });
    await waitFor(() => cachedTasks.length === 0, { label: 'delta delete t1 and finish t2' });
    assert.equal(listCalls, 1);

    // 5. Non-terminal dispatch keeps lease renewal (120s TTL) without full task download.
    activeDispatches = [{
      id: 'disp-1',
      taskId: 't-active',
      stepId: null,
      kind: 'execute',
      deviceId,
      botId: 'bot-1',
      requestId: 'req-1',
      taskTitle: 'Running task',
      status: 'running',
      cancelRequested: false,
      executionRevision: 1,
      instruction: 'Continue',
      payload: { taskId: 't-active', stepId: null, kind: 'execute', executionRevision: 1 },
    }];
    consumer.wake();
    await waitFor(() => receiptCalls.length === 1, { label: 'non-terminal lease renewal receipt' });
    assert.deepEqual(receiptCalls[0], { id: 'disp-1', receipt: { status: 'running' } });
    assert.equal(listCalls, 1);
    activeDispatches = [];

    // 6. Reconnect (same epoch): catches up missed changes by delta without full list download.
    const t3 = makeTaskFixture('t3', { revision: 1 });
    serverTasks.set('t3', t3);
    serverSeq = 4;
    pendingDelta = { tasks: [t3], removedIds: [] };
    currentClient = makeClient({ supportsFeed: true });
    consumer.notifyCapabilities();
    await waitFor(() => cachedTasks.some((t) => t.id === 't3'), { label: 'reconnect delta catch-up' });
    assert.equal(listCalls, 1);

    // 7. Center restart (new epoch) + concurrent event during reset reload: follows up so racing change is not lost.
    serverEpoch = 'epoch-2';
    serverSeq = 1;
    listGate = createDeferred();
    currentClient = makeClient({ supportsFeed: true });
    consumer.notifyCapabilities();
    await waitFor(() => listCalls === 2, { label: 'center restart reload started' });
    // Event races while the reload is in flight!
    const t4 = makeTaskFixture('t4', { revision: 1 });
    serverTasks.set('t4', t4);
    serverSeq = 2;
    pendingDelta = { tasks: [t4], removedIds: ['t3'] };
    consumer.notifyTasksChanged({ epoch: serverEpoch, seq: 2 });
    listGate.resolve();
    listGate = null;
    await waitFor(() => cachedTasks.some((t) => t.id === 't4') && !cachedTasks.some((t) => t.id === 't3'), {
      label: 'follow-up delta after racing reset reload',
    });
    assert.equal(listCalls, 2);

    // 7b. Client replacement while an old client's sync is still in flight aborts stale sync
    // and immediately catches up on the new client.
    const t5 = makeTaskFixture('t5', { revision: 1 });
    serverTasks.set('t5', t5);
    serverSeq = 3;
    pendingDelta = { tasks: [t5], removedIds: [] };
    changesGate = createDeferred();
    const staleGate = changesGate;
    const changesBeforeStale = changesCalls;
    consumer.notifyTasksChanged({ epoch: serverEpoch, seq: 3 });
    await waitFor(() => changesCalls === changesBeforeStale + 1, { label: 'stale sync started' });
    changesGate = null;
    currentClient = makeClient({ supportsFeed: true });
    consumer.notifyCapabilities();
    await waitFor(() => cachedTasks.some((t) => t.id === 't5'), {
      label: 'new client catch-up after aborting stale client sync',
    });
    staleGate.resolve();
    assert.equal(listCalls, 2);

    // 7c. Transient failure leaves cache dirty without tight-looping; next wake retries and succeeds.
    const t6 = makeTaskFixture('t6', { revision: 1 });
    serverTasks.set('t6', t6);
    serverSeq = 4;
    pendingDelta = { tasks: [t6], removedIds: [] };
    failNextChanges = true;
    const changesBeforeFailure = changesCalls;
    consumer.notifyTasksChanged({ epoch: serverEpoch, seq: 4 });
    await waitFor(() => changesCalls === changesBeforeFailure + 1, { label: 'failed delta attempt' });
    await delay(30);
    assert.equal(changesCalls, changesBeforeFailure + 1, 'same-client failure must not tight-loop');
    assert.equal(cachedTasks.some((t) => t.id === 't6'), false);
    consumer.wake();
    await waitFor(() => cachedTasks.some((t) => t.id === 't6'), { label: 'retry delta after failure on next wake' });
    assert.equal(listCalls, 2);

    // 8. Fallback to old Center (supportsEvent === false): legacy list sync resumes and ensureTaskCacheSynced returns null.
    currentClient = makeClient({ supportsFeed: false });
    assert.equal(consumer.isChangeFeedActive(), false);
    assert.equal(consumer.ensureTaskCacheSynced(), null);
    consumer.wake();
    await waitFor(() => listCalls === 3, { label: 'old Center legacy list fallback' });
  } finally {
    await consumer.close();
  }
});

test('runtime.getBotBoard skips full task downloads on confirmed change feed and keeps legacy refresh on old Center', { timeout: 15_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-runtime-board-tasks-'));
  let runtime = null;
  let legacyRuntime = null;

  try {
    const dataRoot = path.join(root, 'host');
    const cwd = path.join(root, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });
    const storedHost = openHost({ dataRoot });
    const { deviceId } = storedHost;
    storedHost.close();

    let serverSeq = 1;
    let serverTasks = [];
    let pendingDelta = { tasks: [], removedIds: [] };
    let listCalls = 0;
    let changesCalls = 0;

    const client = {
      supportsEvent: (name) => name === CENTER_TASKS_CHANGED_EVENT,
      async pollTaskDispatches() { return { items: [], nextCursor: null }; },
      async reportTaskDispatch() { return { status: 'running', cancelRequested: false }; },
      async globalTasks(body) {
        if (body.action === 'list') {
          listCalls += 1;
          return { tasks: serverTasks, nextCursor: null };
        }
        return {};
      },
      async globalTaskChanges(body) {
        changesCalls += 1;
        if (body.epoch !== 'rt-epoch-1' || typeof body.seq !== 'number') {
          return { epoch: 'rt-epoch-1', seq: serverSeq, reset: true, tasks: [], removedIds: [] };
        }
        const delta = { epoch: 'rt-epoch-1', seq: serverSeq, reset: false, tasks: [...pendingDelta.tasks], removedIds: [...pendingDelta.removedIds] };
        pendingDelta = { tasks: [], removedIds: [] };
        return delta;
      },
      async getBotSync() { return { bots: [] }; },
    };

    runtime = await openRuntime({
      dataRoot,
      nativeBridge: async () => ({}),
      centerRuntime: {
        snapshot: { protocol: 1 },
        installer: { async getInstalled() { return null; } },
        getClient: () => client,
        globalTasks: (input) => client.globalTasks(input),
      },
    });

    const applied = await runtime.applyCenterSnapshot({
      protocol: 1,
      deviceId,
      revision: 1,
      providers: [],
      models: {},
      credentials: {},
      bots: [],
    });
    assert.equal(applied.status, 'applied');
    await runtime.restoreTurns();
    await runtime.setCenterOnline(true);
    runtime.resume();
    await waitFor(() => listCalls === 1 && changesCalls === 1, { label: 'initial runtime change-feed sync' });

    const bot = await runtime.createBot({ requestId: 'req-board-bot', role: 'Board Bot', cwd, makePrimary: true });

    // Repeated getBotBoard reads on confirmed change feed trigger ZERO task downloads.
    const boardEmpty = await runtime.getBotBoard({ botIds: [bot.botId] });
    assert.equal(boardEmpty.errors.length, 0);
    assert.equal(boardEmpty.items[0].taskId, null);
    await runtime.getBotBoard({ botIds: [bot.botId] });
    await delay(30);
    assert.equal(listCalls, 1);
    assert.equal(changesCalls, 1);

    // Push a task update via notifyTasksChanged -> delta only, reflected in getBotBoard without full list download.
    const taskForBot = makeTaskFixture('t-board-1', { coordinatorDeviceId: deviceId, coordinatorBotId: bot.botId });
    serverSeq = 2;
    serverTasks = [taskForBot];
    pendingDelta = { tasks: [taskForBot], removedIds: [] };
    runtime.notifyTasksChanged({ epoch: 'rt-epoch-1', seq: 2 });
    await waitFor(() => changesCalls === 2, { label: 'runtime delta applied after task create' });
    const boardWithTask = await runtime.getBotBoard({ botIds: [bot.botId] });
    assert.equal(boardWithTask.items[0].taskId, 't-board-1');
    assert.equal(listCalls, 1);

    // Push task deletion via notifyTasksChanged -> delta only, cleared from getBotBoard.
    serverSeq = 3;
    serverTasks = [];
    pendingDelta = { tasks: [], removedIds: ['t-board-1'] };
    runtime.notifyTasksChanged({ epoch: 'rt-epoch-1', seq: 3 });
    await waitFor(() => changesCalls === 3, { label: 'runtime delta applied after task delete' });
    const boardAfterDelete = await runtime.getBotBoard({ botIds: [bot.botId] });
    assert.equal(boardAfterDelete.items[0].taskId, null);
    assert.equal(listCalls, 1);

    // Old Center fallback: without confirmed tasks-changed, getBotBoard and resume keep legacy full list refresh.
    const legacyDataRoot = path.join(root, 'host-legacy');
    const legacyStoredHost = openHost({ dataRoot: legacyDataRoot });
    const legacyDeviceId = legacyStoredHost.deviceId;
    legacyStoredHost.close();

    let legacyServerTasks = [];
    let legacyListCalls = 0;
    let legacyChangesCalls = 0;
    const legacyClient = {
      supportsEvent: () => false,
      async pollTaskDispatches() { return { items: [], nextCursor: null }; },
      async reportTaskDispatch() { return { status: 'running', cancelRequested: false }; },
      async globalTasks(body) {
        if (body.action === 'list') {
          legacyListCalls += 1;
          return { tasks: legacyServerTasks, nextCursor: null };
        }
        return {};
      },
      async globalTaskChanges() {
        legacyChangesCalls += 1;
        throw new Error('old Center does not support /api/host/tasks/changes');
      },
      async getBotSync() { return { bots: [] }; },
    };

    legacyRuntime = await openRuntime({
      dataRoot: legacyDataRoot,
      nativeBridge: async () => ({}),
      centerRuntime: {
        snapshot: { protocol: 1 },
        installer: { async getInstalled() { return null; } },
        getClient: () => legacyClient,
        globalTasks: (input) => legacyClient.globalTasks(input),
      },
    });
    const legacyApplied = await legacyRuntime.applyCenterSnapshot({
      protocol: 1,
      deviceId: legacyDeviceId,
      revision: 1,
      providers: [],
      models: {},
      credentials: {},
      bots: [],
    });
    assert.equal(legacyApplied.status, 'applied');
    await legacyRuntime.restoreTurns();
    await legacyRuntime.setCenterOnline(true);

    const legacyBot = await legacyRuntime.createBot({ requestId: 'req-legacy-bot', role: 'Legacy Bot', cwd, makePrimary: true });
    legacyServerTasks = [makeTaskFixture('t-legacy-1', { coordinatorDeviceId: legacyDeviceId, coordinatorBotId: legacyBot.botId })];

    // Before resume(), lastTasksSyncAt is 0 so getBotBoard triggers legacy refreshGlobalTasksCache().
    const legacyBoard1 = await legacyRuntime.getBotBoard({ botIds: [legacyBot.botId] });
    assert.equal(legacyBoard1.errors.length, 0);
    assert.equal(legacyBoard1.items[0].taskId, 't-legacy-1');
    assert.equal(legacyListCalls, 1);
    assert.equal(legacyChangesCalls, 0);

    // After resume(), legacy syncCaches refreshes via globalTasks(list) without touching globalTaskChanges.
    legacyServerTasks = [makeTaskFixture('t-legacy-2', { coordinatorDeviceId: legacyDeviceId, coordinatorBotId: legacyBot.botId })];
    legacyRuntime.resume();
    await waitFor(
      async () => (await legacyRuntime.getBotBoard({ botIds: [legacyBot.botId] })).items[0]?.taskId === 't-legacy-2',
      { label: 'old Center legacy syncCaches refresh reflected in board' },
    );
    assert.equal(legacyListCalls, 2);
    assert.equal(legacyChangesCalls, 0);
  } finally {
    await legacyRuntime?.close().catch(() => {});
    await runtime?.close().catch(() => {});
    removeDirSafe(root);
  }
});

test('openDesktopClient handles new Center + new broker, old Center fallback, reconnect and mixed-version contracts', { timeout: 15_000 }, async () => {
  const newCenter = await createMockCenterAndRelay('desktop-tasks-new', { advertiseTasksChanged: true });
  const oldCenter = await createMockCenterAndRelay('desktop-tasks-old', { advertiseTasksChanged: false });
  const clientDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-desktop-tasks-data-'));
  const events = [];
  const desktop = openDesktopClient({
    dataRoot: clientDataRoot,
    persistCenterCredentials: false,
    onEvent: (event) => events.push(event),
  });

  try {
    // 1. Old Center + new broker: no capabilities event, global_task_changes explicitly returns { supported: false }.
    const readyOld = await desktop.request('center_connect', {
      url: oldCenter.centerUrl,
      deviceId: oldCenter.cred.deviceId,
      deviceToken: oldCenter.cred.token,
    });
    assert.equal(readyOld.state, 'ready');
    await delay(40);
    assert.equal(events.length, 0);
    assert.deepEqual(await desktop.request('global_task_changes', {}), { supported: false });
    assert.equal(oldCenter.changesRequests.length, 0);

    // 2. Switch to new Center: hold connection gate so capabilities during 'connecting' stay quiet until 'ready'.
    const gate = createDeferred();
    newCenter.setConnectionGate(gate);
    const connectNew = desktop.request('center_connect', {
      url: newCenter.centerUrl,
      deviceId: newCenter.cred.deviceId,
      deviceToken: newCenter.cred.token,
    });
    await waitFor(() => newCenter.sseStreams.length === 1 && newCenter.getConnectionRequests() === 1, {
      label: 'newCenter connecting phase',
    });
    newCenter.sseStreams[0].write('event: tasks-changed\ndata: {"epoch":"mock-epoch-1","seq":1}\n\n');
    await delay(40);
    assert.equal(events.length, 0, 'no center_event emitted while connecting');

    gate.resolve();
    const readyNew = await connectNew;
    assert.equal(readyNew.state, 'ready');
    await waitFor(
      () => events.some((ev) => ev.type === 'center_event' && ev.event === CENTER_HOST_CAPABILITIES_EVENT),
      { label: 'capabilities announced on ready' },
    );

    const changes = await desktop.request('global_task_changes', {});
    assert.equal(changes.supported, true);
    assert.equal(changes.epoch, 'mock-epoch-1');
    assert.equal(changes.reset, true);

    // tasks-changed forwards payload-free frame with exact keys ['event', 'type'].
    newCenter.sseStreams[0].write('event: tasks-changed\ndata: {"epoch":"mock-epoch-1","seq":2}\n\n');
    await waitFor(
      () => events.some((ev) => ev.type === 'center_event' && ev.event === CENTER_TASKS_CHANGED_EVENT),
      { label: 'tasks-changed forwarded' },
    );
    const taskEvent = events.find((ev) => ev.event === CENTER_TASKS_CHANGED_EVENT);
    assert.deepEqual(taskEvent, { type: 'center_event', event: 'tasks-changed' });
    assert.deepEqual(Object.keys(taskEvent).sort(), ['event', 'type']);

    // 3. Transient disconnect + reconnect: capabilities fires on drop and again on reconnect.
    newCenter.setConnectionGate(null);
    const capCountBeforeDrop = events.filter((ev) => ev.event === CENTER_HOST_CAPABILITIES_EVENT).length;
    newCenter.sseStreams[0].destroy();
    await waitFor(() => newCenter.sseStreams.length >= 2, { timeoutMs: 8000, label: 'reconnected SSE stream' });
    await waitFor(
      async () => (await desktop.request('center_status')).state === 'ready',
      { timeoutMs: 8000, intervalMs: 25, label: 'reconnected ready state' },
    );
    await waitFor(
      () => events.filter((ev) => ev.event === CENTER_HOST_CAPABILITIES_EVENT).length >= capCountBeforeDrop + 2,
      { label: 'capabilities re-announced after drop + reconnect' },
    );
    assert.equal((await desktop.request('global_task_changes', { epoch: 'mock-epoch-1', seq: 1 })).supported, true);

    // 4. Switching back to old Center tears down feed and reports { supported: false }.
    await desktop.request('center_connect', {
      url: oldCenter.centerUrl,
      deviceId: oldCenter.cred.deviceId,
      deviceToken: oldCenter.cred.token,
    });
    assert.deepEqual(await desktop.request('global_task_changes', {}), { supported: false });
  } finally {
    await desktop.close();
    await newCenter.close();
    await oldCenter.close();
    removeDirSafe(clientDataRoot);
  }
});

test('desktop Rust bridge, desktop UI, shared Host.tsx and Android runtime preserve explicit whitelists and legacy fallback contracts', () => {
  const bridgeRs = fs.readFileSync(new URL('../../desktop/src-tauri/src/bridge.rs', import.meta.url), 'utf8');
  assert.match(bridgeRs, /"global_task_changes"/);
  assert.match(bridgeRs, /\("tasks-changed",\s*"pibot:tasks-changed"\)/);
  assert.match(bridgeRs, /\("capabilities",\s*"pibot:center-capabilities"\)/);

  const botChatsTsx = fs.readFileSync(new URL('../../desktop/web/src/BotChats.tsx', import.meta.url), 'utf8');
  assert.match(botChatsTsx, /includeHistory:\s*tasksActive/);
  assert.match(botChatsTsx, /changeFeed:\s*taskChangeFeed/);
  assert.match(botChatsTsx, /api\.taskChangeFeedAvailable/);
  assert.match(botChatsTsx, /api\.broker\(identity,\s*'global_task_changes'/);
  assert.match(botChatsTsx, /return\s*\{\s*supported:\s*false\s*\}/);
  // No redundant fetchedTasksById/effectiveGlobalTasks cache that could resurrect removedIds.
  assert.doesNotMatch(botChatsTsx, /\bfetchedTasksById\b/);
  assert.doesNotMatch(botChatsTsx, /\beffectiveGlobalTasks\b/);
  assert.match(botChatsTsx, /tasks=\{globalTasks\.tasks\}/);
  assert.match(botChatsTsx, /taskFetchAttemptedRef\.current\.has\(attemptKey\)/);
  assert.match(botChatsTsx, /globalTasks\.getTask\(tid\)/);

  const useGlobalTasksTs = fs.readFileSync(new URL('../src/tasks/useGlobalTasks.ts', import.meta.url), 'utf8');
  assert.match(useGlobalTasksTs, /includeHistory\s*=\s*true/);
  assert.match(useGlobalTasksTs, /changeFeed\s*=\s*null/);
  assert.match(useGlobalTasksTs, /if\s*\(!result\.supported\)/);
  assert.match(
    useGlobalTasksTs,
    /if\s*\(result\.reset\)\s*\{[\s\S]*?queuePendingPinChecksForReset\([\s\S]*?reconcilePendingPins\(result\.epoch,\s*scopeAtStart,\s*epochAtStart\)/,
  );
  assert.match(
    useGlobalTasksTs,
    /pendingPinChecksRef\.current\.epoch\s*===\s*result\.epoch\s*&&[\s\S]*?pendingPinChecksRef\.current\.ids\.size\s*>\s*0[\s\S]*?reconcilePendingPins\(result\.epoch,\s*scopeAtStart,\s*epochAtStart\)/,
  );
  assert.match(useGlobalTasksTs, /clearPendingPinChecks\(pendingPinChecksRef\.current\)/);

  // Shared/Mobile Host.tsx wires push taskChangeFeed + route-scoped history and removes stale task wrapper cache.
  const hostTsx = fs.readFileSync(new URL('../src/Host.tsx', import.meta.url), 'utf8');
  assert.match(hostTsx, /createDesktopTaskChangeFeed/);
  assert.match(hostTsx, /includeHistory:\s*screen\s*===\s*'tasks'/);
  assert.match(hostTsx, /changeFeed:\s*taskChangeFeed/);
  assert.match(hostTsx, /remoteApi\?\.taskChangeFeedAvailable/);
  assert.match(hostTsx, /'global_task_changes'/);
  assert.match(hostTsx, /return\s*\{\s*supported:\s*false\s*\}/);
  assert.doesNotMatch(hostTsx, /\bfetchedTasksById\b/);
  assert.doesNotMatch(hostTsx, /\beffectiveGlobalTasks\b/);

  // Android bridge protocol & runtime expose global_task_changes and forward tasks-changed + capabilities.
  const androidBridgeProtocolJs = fs.readFileSync(
    new URL('../../host-core/android-bridge-protocol.js', import.meta.url),
    'utf8',
  );
  assert.match(androidBridgeProtocolJs, /'global_task_changes'/);
  assert.match(androidBridgeProtocolJs, /BRIDGE_CENTER_EVENTS/);
  assert.match(androidBridgeProtocolJs, /CENTER_TASKS_CHANGED_EVENT/);
  assert.match(androidBridgeProtocolJs, /CENTER_HOST_CAPABILITIES_EVENT/);
  const androidRuntimeJs = fs.readFileSync(new URL('../../host-core/android-runtime.js', import.meta.url), 'utf8');
  assert.match(androidRuntimeJs, /BRIDGE_CENTER_EVENTS\.has\(event\.event\)/);
  assert.match(androidRuntimeJs, /encodeCenterEventFrame\(event\.event\)/);
});

test('reconcilePinnedTasksAfterReset checks only pins absent from reset window, drops 404s, preserves existing/failed pins and guards scope & concurrent mutations', async () => {
  const inWindow = makeTaskFixture('pin-in-window', { status: 'working', revision: 2 });
  const deletedOffline = makeTaskFixture('pin-deleted-offline', { status: 'done', revision: 3 });
  const stillHistory = makeTaskFixture('pin-history', { status: 'done', revision: 2 });
  const transientFail = makeTaskFixture('pin-transient-fail', { status: 'done', revision: 4 });

  const pinned = new Map([
    [inWindow.id, inWindow],
    [deletedOffline.id, deletedOffline],
    [stillHistory.id, stillHistory],
    [transientFail.id, transientFail],
  ]);
  const listedIds = new Set([inWindow.id, 'other-active']);
  assert.deepEqual(selectPinnedIdsForResetCheck(pinned, listedIds), [
    deletedOffline.id,
    stillHistory.id,
    transientFail.id,
  ]);

  // Empty pins or all pins already in listedIds perform zero fetches.
  let emptyFetches = 0;
  await reconcilePinnedTasksAfterReset({
    pinnedByGet: new Map([[inWindow.id, inWindow]]),
    listedIds,
    fetchTask: async () => { emptyFetches += 1; return null; },
    isCurrentScope: () => true,
    getMutationSeq: () => 0,
    isDeletedSince: () => false,
    onConfirmed: () => {},
    onNotFound: () => {},
  });
  assert.equal(emptyFetches, 0);

  // Main reset verification: 404 removes pin, existing history updates, transient error preserves pin.
  const fetchedIds = [];
  const confirmed = [];
  const notFound = [];
  const historyUpdated = makeTaskFixture('pin-history', { status: 'done', revision: 5, summary: 'Refreshed summary' });

  await reconcilePinnedTasksAfterReset({
    pinnedByGet: pinned,
    listedIds,
    fetchTask: async (taskId) => {
      fetchedIds.push(taskId);
      if (taskId === deletedOffline.id) {
        throw Object.assign(new Error('TASK_NOT_FOUND: deleted offline'), { code: 'TASK_NOT_FOUND' });
      }
      if (taskId === stillHistory.id) return historyUpdated;
      if (taskId === transientFail.id) {
        throw Object.assign(new Error('CENTER_OFFLINE: temporary failure'), { code: 'CENTER_OFFLINE' });
      }
      return null;
    },
    isCurrentScope: () => true,
    getMutationSeq: () => 0,
    isDeletedSince: () => false,
    onConfirmed: (task) => {
      const winner = pickNewerTask(pinned.get(task.id), task);
      pinned.set(task.id, winner);
      confirmed.push(winner);
    },
    onNotFound: (taskId) => {
      pinned.delete(taskId);
      notFound.push(taskId);
    },
  });

  assert.equal(fetchedIds.includes(inWindow.id), false, 'pin already in list window must not be refetched');
  assert.deepEqual(notFound, [deletedOffline.id]);
  assert.equal(pinned.has(deletedOffline.id), false);
  assert.equal(confirmed.length, 1);
  assert.equal(pinned.get(stillHistory.id)?.revision, 5);
  assert.equal(pinned.get(transientFail.id)?.revision, 4, 'transient fetch error must not delete pin');

  // Scope switch mid-flight and concurrent deletion mid-flight must never mutate state or resurrect deleted tasks.
  const racePin = makeTaskFixture('pin-race-del', { status: 'done', revision: 1 });
  const scopePin = makeTaskFixture('pin-scope-switch', { status: 'done', revision: 1 });
  const raceMap = new Map([
    [racePin.id, racePin],
    [scopePin.id, scopePin],
  ]);
  const delGate = createDeferred();
  const scopeGate = createDeferred();
  let scopeActive = true;
  let seq = 1;
  const deletedAt = new Map();
  const raceConfirmed = [];
  const raceNotFound = [];

  const runPromise = reconcilePinnedTasksAfterReset({
    pinnedByGet: raceMap,
    listedIds: new Set(),
    fetchTask: async (taskId) => {
      if (taskId === racePin.id) {
        await delGate.promise;
        return racePin;
      }
      await scopeGate.promise;
      throw Object.assign(new Error('TASK_NOT_FOUND: stale scope'), { code: 'TASK_NOT_FOUND' });
    },
    isCurrentScope: () => scopeActive,
    getMutationSeq: () => seq,
    isDeletedSince: (taskId, seqAtStart) => {
      const d = deletedAt.get(taskId);
      return d !== undefined && seqAtStart <= d;
    },
    onConfirmed: (task) => raceConfirmed.push(task.id),
    onNotFound: (taskId) => raceNotFound.push(taskId),
  });

  // Delete racePin while its get is still in flight -> older get must not resurrect it.
  seq += 1;
  deletedAt.set(racePin.id, seq);
  raceMap.delete(racePin.id);
  delGate.resolve();
  await delay(10);
  // Switch scope before scopePin's 404 resolves -> must ignore completely.
  scopeActive = false;
  scopeGate.resolve();
  await runPromise;

  assert.deepEqual(raceConfirmed, []);
  assert.deepEqual(raceNotFound, []);
});

test('pending post-reset pin checks retry only unresolved IDs on next normal sync and perform zero reads once healthy', async () => {
  const taskA = makeTaskFixture('pin-deleted-A', { status: 'done', revision: 2 });
  const taskB = makeTaskFixture('pin-history-B', { status: 'done', revision: 3 });
  const taskC = makeTaskFixture('pin-active-C', { status: 'working', revision: 1 });
  const pinned = new Map([
    [taskA.id, taskA],
    [taskB.id, taskB],
    [taskC.id, taskC],
  ]);
  const pendingState = createPendingPinCheckState();
  let cursor = { epoch: 'epoch-1', seq: 5 };
  let listCalls = 0;
  const getCounts = new Map();
  let failAWith503 = true;

  const bumpGet = (id) => getCounts.set(id, (getCounts.get(id) ?? 0) + 1);
  const runSyncStep = async (delta) => {
    if (delta.reset) {
      listCalls += 1;
      const listedIds = new Set([taskC.id]);
      queuePendingPinChecksForReset(pendingState, delta.epoch, pinned, listedIds);
    } else {
      for (const id of delta.removedIds) pinned.delete(id);
      settlePendingPinChecks(pendingState, [...delta.removedIds, ...delta.tasks.map((t) => t.id)]);
    }
    if (pendingState.epoch === delta.epoch && pendingState.ids.size > 0) {
      await reconcilePinnedTasksAfterReset({
        pinnedByGet: pinned,
        pendingState,
        expectedEpoch: delta.epoch,
        fetchTask: async (taskId) => {
          bumpGet(taskId);
          if (taskId === taskA.id) {
            if (failAWith503) {
              failAWith503 = false;
              throw Object.assign(new Error('503 Service Unavailable'), { code: 'CENTER_UNAVAILABLE' });
            }
            throw Object.assign(new Error('TASK_NOT_FOUND: deleted'), { code: 'TASK_NOT_FOUND' });
          }
          if (taskId === taskB.id) return taskB;
          return null;
        },
        isCurrentScope: () => true,
        getMutationSeq: () => 0,
        isDeletedSince: () => false,
        onConfirmed: (task) => { pinned.set(task.id, pickNewerTask(pinned.get(task.id), task)); },
        onNotFound: (taskId) => { pinned.delete(taskId); },
      });
    }
    cursor = { epoch: delta.epoch, seq: delta.seq };
  };

  // 1. Epoch reset: list succeeds once, cursor advances, B confirms, A hits 503 -> A kept & stays pending.
  await runSyncStep({ epoch: 'epoch-2', seq: 0, reset: true, tasks: [], removedIds: [] });
  assert.deepEqual(cursor, { epoch: 'epoch-2', seq: 0 });
  assert.equal(listCalls, 1);
  assert.equal(pinned.has(taskA.id), true, '503 must not delete A');
  assert.equal(pinned.has(taskB.id), true);
  assert.deepEqual([...pendingState.ids], [taskA.id]);
  assert.equal(getCounts.get(taskA.id), 1);
  assert.equal(getCounts.get(taskB.id), 1);
  assert.equal(getCounts.get(taskC.id) ?? 0, 0);

  // 2. Next normal sync (empty delta): retries ONLY A -> TASK_NOT_FOUND removes A; no extra list or GET B.
  await runSyncStep({ epoch: 'epoch-2', seq: 0, reset: false, tasks: [], removedIds: [] });
  assert.equal(listCalls, 1);
  assert.equal(pinned.has(taskA.id), false, 'A removed after retry confirms TASK_NOT_FOUND');
  assert.equal(pinned.has(taskB.id), true);
  assert.equal(pendingState.ids.size, 0);
  assert.equal(getCounts.get(taskA.id), 2);
  assert.equal(getCounts.get(taskB.id), 1, 'confirmed B must not be re-fetched');

  // 3. Steady state after recovery: empty delta triggers zero list and zero get calls.
  await runSyncStep({ epoch: 'epoch-2', seq: 0, reset: false, tasks: [], removedIds: [] });
  assert.equal(listCalls, 1);
  assert.equal(getCounts.get(taskA.id), 2);
  assert.equal(getCounts.get(taskB.id), 1);

  // 4. Invalid/null payload keeps a pin pending without deleting it, delta settles it without GET, and clear resets state.
  const taskD = makeTaskFixture('pin-delta-D', { status: 'done', revision: 1 });
  pinned.set(taskD.id, taskD);
  queuePendingPinChecksForReset(pendingState, 'epoch-2', pinned, new Set([taskC.id, taskB.id]));
  assert.deepEqual([...pendingState.ids], [taskD.id]);
  await runSyncStep({ epoch: 'epoch-2', seq: 0, reset: false, tasks: [], removedIds: [] });
  assert.equal(pinned.has(taskD.id), true, 'null/invalid payload must not delete D');
  assert.deepEqual([...pendingState.ids], [taskD.id]);
  assert.equal(getCounts.get(taskD.id), 1);

  await runSyncStep({ epoch: 'epoch-2', seq: 1, reset: false, tasks: [taskD], removedIds: [] });
  assert.equal(pendingState.ids.size, 0);
  assert.equal(getCounts.get(taskD.id), 1, 'delta settles pending pin without another GET');

  queuePendingPinChecksForReset(pendingState, 'epoch-2', pinned, new Set());
  assert.ok(pendingState.ids.size > 0);
  clearPendingPinChecks(pendingState);
  assert.equal(pendingState.epoch, null);
  assert.equal(pendingState.ids.size, 0);
});
