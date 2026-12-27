import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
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
import { OPERATION_ERROR_STATUS } from '../../center-server/operations/errors.js';
import { openOperations } from '../../center-server/operations/index.js';
import { registerRoutes } from '../../center-server/routes.js';
import { connectCenter } from '../../host-core/center-client.js';
import { openHost } from '../../host-core/host.js';
import { createOperationTools } from '../../host-core/operation-tools.js';
import { createBotSessionRuntime } from '../../host-core/runtime-bot-session.js';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const token = () => randomBytes(32).toString('base64url');
const rideArgs = { origin: '甲站', destination: '乙站', origin_city: '某市', destination_city: '某市' };
const planId = '11111111-1111-4111-8111-111111111111';
const orderId = '22222222-2222-4222-8222-222222222222';
const TAXI_READS = [['taxi_plan', rideArgs], ['taxi_query', {}]];
const TAXI_WRITES = [['taxi_order', { planId }], ['taxi_cancel', { orderId }]];
const TAXI_ALL = [...TAXI_READS, ...TAXI_WRITES];
const parseTool = reply => JSON.parse(reply.output[0].text);

function makeOAuthActor(clientId, grantId, scopes) {
  const actor = { kind: 'oauth', clientId, scopes };
  Object.defineProperty(actor, 'grantId', { value: grantId, enumerable: false, writable: false, configurable: false });
  return actor;
}

function toolMap(options) {
  return new Map(createOperationTools(options).map(tool => [tool.name, tool]));
}

test('operation-tools + BotSession runtime bind taxiConversationId only on verified foreground user turns', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'taxi-identity-host-'));
  const host = openHost({ dataRoot });
  try {
    const primaryBot = host.createBot({ requestId: 'req-primary', role: 'PrimaryBot' });
    const secondaryBot = host.createBot({ requestId: 'req-secondary', role: 'SecondaryBot' });
    assert.equal(primaryBot.isPrimary, true);
    assert.equal(secondaryBot.isPrimary, false);

    const byPrimary = { [primaryBot.primaryConversationId]: 1, [secondaryBot.primaryConversationId]: 2 };
    const workContexts = new Map([
      [3, { deviceId: host.deviceId, botId: primaryBot.botId, scopeId: 'room-1', kind: 'room', conversationId: 'room-conv-1' }],
      [4, { deviceId: host.deviceId, botId: primaryBot.botId, scopeId: 'dm-1', kind: 'dm', conversationId: 'dm-conv-1' }],
    ]);
    const tasks = new Map([
      [40, { id: 40, conversationId: 1 }],
      [42, { id: 42, conversationId: 1, owner: 40 }],
      [41, { id: 41, conversationId: 2 }],
      [43, { id: 43, conversationId: 2, owner: 41 }],
      [999, { id: 999, conversationId: 1 }],
    ]);
    const liveRuns = new Map([
      [1, { taskId: 40, first: 10, inputs: [1] }],
      [2, { taskId: 41, first: 20, inputs: [20] }],
    ]);
    let botSessionState = { activeTurn: null, turnByTask: {} };
    let dispatchByRequest = {};
    const userTurn = (id, requestId, extra = {}) => ({
      id,
      kind: 'host.user-message',
      data: { requestId, turn: { sender: { kind: 'user' }, replyTarget: { kind: 'primary' }, ...extra } },
    });
    const submissions = {
      1: { id: 1, type: 'input', conversationId: 1, requestId: 'req-user-1', entry: 10 },
      2: { id: 2, type: 'input', conversationId: 1, requestId: 'req-user-2', entry: 11 },
      3: { id: 3, type: 'input', conversationId: 1, requestId: 'req-schedule', entry: 12 },
      4: { id: 4, type: 'input', conversationId: 1, requestId: 'req-webhook', entry: 13 },
      5: { id: 5, type: 'input', conversationId: 1, requestId: 'req-peer', entry: 14 },
      6: { id: 6, type: 'input', conversationId: 1, requestId: 'req-resumed', entry: 15 },
      7: { id: 7, type: 'input', conversationId: 1, requestId: 'req-dispatch', entry: 16 },
      20: { id: 20, type: 'input', conversationId: 2, requestId: 'req-sec-user', entry: 20 },
    };
    const entries = {
      10: userTurn(10, 'req-user-1'),
      11: userTurn(11, 'req-user-2'),
      12: userTurn(12, 'req-schedule', { sender: { kind: 'host', sourceType: 'schedule' } }),
      13: userTurn(13, 'req-webhook', { sender: { kind: 'host', sourceType: 'webhook' } }),
      14: { id: 14, kind: 'host.work-trigger', data: { requestId: 'req-peer', turn: { kind: 'dm', scopeId: 'dm-1', sender: { kind: 'bot', botId: 'peer' }, replyTarget: { kind: 'dm', scopeId: 'dm-1', botId: 'peer' } } } },
      15: userTurn(15, 'req-resumed', { originRequestId: 'req-earlier' }),
      16: userTurn(16, 'req-dispatch'),
      20: userTurn(20, 'req-sec-user'),
    };
    const harness = {
      async snapshot(doc, id) {
        const kind = doc?.definition?.kind;
        if (kind === 'host.primary-index') return { byPrimary };
        if (kind === 'host.work-context') return workContexts.get(id) ?? null;
        if (kind === 'pi.live') return { run: liveRuns.has(id) ? structuredClone(liveRuns.get(id)) : null };
        if (kind === 'host.bot-session') return structuredClone(botSessionState);
        return null;
      },
      async getTask(taskId) { return tasks.get(taskId) ?? null; },
      async commit(fn) { return fn({ submission: async id => submissions[id], entry: async id => entries[id] }); },
    };
    const sessions = createBotSessionRuntime({
      host,
      getHarness: () => harness,
      getMessageLog: () => ({ getScope: () => ({ kind: 'dm', scopeId: 'dm-1', members: [] }) }),
      getPrimary: () => null,
      context: {},
    });

    const sent = [];
    const privacyOps = [];
    let fgCalls = 0;
    // Mirrors host-core/runtime.js isForegroundUserTurn semantics.
    async function isForegroundUserTurn(api, context) {
      fgCalls += 1;
      const run = await sessions.getRunContext(api, context, { dispatchContexts: dispatchByRequest });
      if (run) {
        const events = run.events ?? [];
        return events.length > 0 && (!run.submissionIds || events.length === run.submissionIds.length) &&
          events.every(e => e.source === 'user' && e.sender?.kind === 'user' && !e.sender.sourceType &&
            e.channel === 'primary' && e.scopeId == null && e.replyTarget?.kind === 'primary' &&
            !e.originRequestId && !e.dispatchContext);
      }
      const turn = await sessions.getTurn(api, context);
      return turn?.kind === 'primary' && turn.scopeId == null && turn.sender?.kind === 'user' &&
        !turn.sender.sourceType && turn.replyTarget?.kind === 'primary' && !turn.originRequestId &&
        turn.workNativeId === undefined;
    }

    const byName = toolMap({
      host,
      getHarness: () => harness,
      getCenterClient: () => ({ async callOperation(payload) { sent.push(payload); return { ok: true }; } }),
      dataPrivacy: { async assertExportAllowed(_id, meta) { privacyOps.push(meta.operation); } },
      getConnectorTools: () => ({ amap: true, taxi: true, mijia: false }),
      isForegroundUserTurn,
    });

    // 1. Direct & nested child tasks (e.g. codemode) on primary & non-primary bots carry string primaryConversationId.
    for (const [name, args] of TAXI_ALL) {
      const reply = await byName.get(name).execute(args, { conversationId: 1, taskId: 40 }, {});
      assert.notEqual(reply.isError, true);
      assert.equal(sent.at(-1).botId, primaryBot.botId);
      assert.equal(sent.at(-1).taxiConversationId, primaryBot.primaryConversationId);
      assert.notEqual(String(sent.at(-1).taxiConversationId), '1');
      assert.deepEqual(sent.at(-1).args, args);
    }
    assert.deepEqual(privacyOps, ['taxi_order', 'taxi_cancel']);
    for (const [conversationId, taskId, bot] of [[1, 42, primaryBot], [2, 41, secondaryBot], [2, 43, secondaryBot]]) {
      assert.notEqual((await byName.get('taxi_order').execute({ planId }, { conversationId, taskId }, {})).isError, true);
      assert.equal(sent.at(-1).botId, bot.botId);
      assert.equal(sent.at(-1).taxiConversationId, bot.primaryConversationId);
    }
    // Pure steered multi-user run remains foreground.
    liveRuns.set(1, { taskId: 40, first: 10, inputs: [1, 2] });
    assert.notEqual((await byName.get('taxi_order').execute({ planId }, { conversationId: 1, taskId: 40 }, {})).isError, true);

    // 2. Non-foreground primary runs (unowned, schedule, webhook, peer, resumed, task_dispatch, mixed) isolate reads & reject writes.
    const deniedRuns = [
      { label: 'unowned task', run: { taskId: 40, first: 10, inputs: [1] }, taskId: 999, dispatch: {} },
      { label: 'schedule', run: { taskId: 40, first: 12, inputs: [3] }, taskId: 40, dispatch: {} },
      { label: 'webhook', run: { taskId: 40, first: 13, inputs: [4] }, taskId: 40, dispatch: {} },
      { label: 'peer dm', run: { taskId: 40, first: 14, inputs: [5] }, taskId: 40, dispatch: {} },
      { label: 'resumed', run: { taskId: 40, first: 15, inputs: [6] }, taskId: 40, dispatch: {} },
      { label: 'task_dispatch', run: { taskId: 40, first: 16, inputs: [7] }, taskId: 40, dispatch: { 'req-dispatch': { taskId: 'g1', stepId: 's1', executionRevision: 1 } } },
      { label: 'mixed user+webhook', run: { taskId: 40, first: 10, inputs: [1, 4] }, taskId: 40, dispatch: {} },
    ];
    for (const item of deniedRuns) {
      liveRuns.set(1, item.run);
      dispatchByRequest = item.dispatch;
      const beforeSent = sent.length;
      const beforePrivacy = privacyOps.length;
      for (const [name, args] of TAXI_READS) {
        assert.notEqual((await byName.get(name).execute(args, { conversationId: 1, taskId: item.taskId }, {})).isError, true, item.label);
        assert.equal(Object.hasOwn(sent.at(-1), 'taxiConversationId'), false, item.label);
      }
      for (const [name, args] of TAXI_WRITES) {
        const res = await byName.get(name).execute(args, { conversationId: 1, taskId: item.taskId }, {});
        assert.equal(res.isError, true, item.label);
        assert.deepEqual(parseTool(res), { code: 'FORBIDDEN' }, item.label);
      }
      assert.equal(sent.length, beforeSent + TAXI_READS.length);
      assert.equal(privacyOps.length, beforePrivacy);
    }

    // 3. Legacy fallback (no LiveDoc.run): getTurn enforces task.owner chain & sender checks.
    liveRuns.delete(1);
    dispatchByRequest = {};
    botSessionState = {
      activeTurn: { requestId: 'req-legacy', taskId: '40', kind: 'primary', scopeId: null, sender: { kind: 'user', deviceId: host.deviceId }, replyTarget: { kind: 'primary' }, responseMessageId: null },
      turnByTask: { '40': 'req-legacy' },
    };
    assert.notEqual((await byName.get('taxi_order').execute({ planId }, { conversationId: 1, taskId: 42 }, {})).isError, true);
    assert.deepEqual(parseTool(await byName.get('taxi_order').execute({ planId }, { conversationId: 1, taskId: 999 }, {})), { code: 'FORBIDDEN' });
    botSessionState.activeTurn.sender = { kind: 'host', deviceId: host.deviceId, sourceType: 'schedule' };
    assert.deepEqual(parseTool(await byName.get('taxi_order').execute({ planId }, { conversationId: 1, taskId: 40 }, {})), { code: 'FORBIDDEN' });

    // 4. Missing taskId, work conversations (room/dm), unowned sessions, non-taxi ops, and omitted callback fail closed.
    liveRuns.set(1, { taskId: 40, first: 10, inputs: [1] });
    for (const api of [{ conversationId: 1 }, { conversationId: 3, taskId: 50 }, { conversationId: 4, taskId: 50 }]) {
      const beforeFg = fgCalls;
      assert.notEqual((await byName.get('taxi_plan').execute(rideArgs, api, {})).isError, true);
      assert.equal(Object.hasOwn(sent.at(-1), 'taxiConversationId'), false);
      assert.deepEqual(parseTool(await byName.get('taxi_cancel').execute({ orderId }, api, {})), { code: 'FORBIDDEN' });
      assert.equal(fgCalls, beforeFg);
    }
    for (const [name, args] of TAXI_ALL) {
      assert.deepEqual(parseTool(await byName.get(name).execute(args, { conversationId: 99, taskId: 60 }, {})), { code: 'BOT_CONTEXT_REQUIRED' });
    }
    const beforeMapFg = fgCalls;
    assert.notEqual((await byName.get('amap_weather').execute({ city: '某市' }, { conversationId: 1 }, {})).isError, true);
    assert.equal(fgCalls, beforeMapFg);
    assert.deepEqual(sent.at(-1), { botId: primaryBot.botId, name: 'amap_weather', args: { city: '某市' } });

    const closedSent = [];
    const closedTools = toolMap({
      host,
      getHarness: () => harness,
      getCenterClient: () => ({ async callOperation(payload) { closedSent.push(payload); return { ok: true }; } }),
      getConnectorTools: () => ({ amap: true, taxi: true }),
    });
    assert.notEqual((await closedTools.get('taxi_query').execute({}, { conversationId: 1, taskId: 40 }, {})).isError, true);
    assert.equal(Object.hasOwn(closedSent[0], 'taxiConversationId'), false);
    assert.deepEqual(parseTool(await closedTools.get('taxi_order').execute({ planId }, { conversationId: 1, taskId: 40 }, {})), { code: 'FORBIDDEN' });
    assert.equal(closedSent.length, 1);
  } finally {
    host.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('Center /api/host/operations/call and /mcp enforce primaryConversationId and OAuth grantId isolation', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'taxi-identity-center-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({ dataRoot, store, relay: { getStatus: () => ({ onlineDeviceIds: [] }) } });
  const host = openHost({ dataRoot: join(dataRoot, 'host') });
  const app = Fastify();
  let routes, client;
  try {
    const recorded = [];
    const record = (op, args, actor) => {
      recorded.push({
        op, args, actor: { ...actor },
        hasConversationId: Object.hasOwn(actor, 'conversationId'),
        grantId: actor.grantId,
        grantIdEnumerable: Object.propertyIsEnumerable.call(actor, 'grantId'),
      });
      return { ok: true, op };
    };
    const amap = {
      map: (name, args) => ({ ok: true, op: name, args }),
      plan: (args, actor) => record('taxi_plan', args, actor),
      query: (args, actor) => record('taxi_query', args, actor),
      requestOrder: (id, actor) => record('taxi_order', { planId: id }, actor),
      requestCancel: (id, actor) => record('taxi_cancel', { orderId: id }, actor),
      reset() {}, pending: () => ({ pending: null }), decision: () => ({ status: 'rejected', pending: null }),
    };
    const amapConfig = {
      status: () => ({ revision: 0, configured: true, mapEnabled: true, taxiEnabled: true }),
      requireKey: () => '0123456789abcdef0123456789abcdef',
    };
    const mijia = { enabled: () => false, status: () => ({ state: 'disconnected' }) };

    app.setErrorHandler((err, _req, reply) => reply
      .code(OPERATION_ERROR_STATUS[err.code] ?? err.statusCode ?? 500)
      .send({ error: { code: err.code ?? 'INTERNAL_ERROR', message: err.message } }));
    await registerAuth(app, { ownerPasswordHash: hashOwnerPassword(token()), sessionKey: randomBytes(32) });
    routes = registerRoutes(app, {
      store, bridge, linkUrl: 'wss://center.example.test/v1/link',
      packages: {}, execution: {}, oauth: {}, turns: {},
      createOperations: openOperations, connectors: { amapConfig, amap, mijia },
    });

    const oauthWriteBearer = 'Bearer ' + token();
    const oauthReadBearer = 'Bearer ' + token();
    registerMcp(app, {
      publicUrl: 'https://center.example.test',
      operations: routes.operations,
      authenticate: req => req.headers.authorization === oauthWriteBearer
        ? makeOAuthActor('ext-client', 'grant-alpha', ['pibot:taxi:read', 'pibot:taxi:write'])
        : req.headers.authorization === oauthReadBearer
          ? makeOAuthActor('ext-reader', 'grant-beta', ['pibot:taxi:read'])
          : null,
    });

    const primaryBot = host.createBot({ requestId: 'c-primary', role: 'Primary' });
    const secondaryBot = host.createBot({ requestId: 'c-secondary', role: 'Secondary' });
    const legacyBot = host.createBot({ requestId: 'c-legacy', role: 'Legacy' });
    const archivedBot = host.createBot({ requestId: 'c-archived', role: 'Archived' });
    host.archiveBot(archivedBot.botId);

    const deviceId = host.deviceId;
    const deviceToken = token();
    bridge.registry.register({ deviceId, token: deviceToken, displayName: 'Test Host' });
    store.replaceDeviceBots(deviceId, [
      { deviceId, botId: primaryBot.botId, name: primaryBot.role, isPrimary: true, primaryConversationId: primaryBot.primaryConversationId },
      { deviceId, botId: secondaryBot.botId, name: secondaryBot.role, isPrimary: false, primaryConversationId: secondaryBot.primaryConversationId },
      { deviceId, botId: legacyBot.botId, name: legacyBot.role, isPrimary: false },
      { deviceId, botId: archivedBot.botId, name: archivedBot.role, archivedAt: new Date().toISOString(), primaryConversationId: archivedBot.primaryConversationId },
    ]);

    const centerUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    let disconnected = false;
    client = await connectCenter({ centerUrl, deviceId, deviceToken, onDisconnect: () => { disconnected = true; } });
    const byPrimary = {
      [primaryBot.primaryConversationId]: 1,
      [secondaryBot.primaryConversationId]: 2,
      [legacyBot.primaryConversationId]: 3,
    };
    let isForeground = true;
    const tools = toolMap({
      host,
      getHarness: () => ({ async snapshot(doc) { return doc?.definition?.kind === 'host.primary-index' ? { byPrimary } : null; } }),
      getCenterClient: () => client,
      getConnectorTools: () => ({ amap: true, taxi: true }),
      isForegroundUserTurn: async () => isForeground,
    });

    // 1. Foreground primary + non-primary bots pass Center binding check and attach actor.conversationId.
    for (const [nativeId, bot] of [[1, primaryBot], [2, secondaryBot]]) {
      for (const [name, args] of TAXI_ALL) {
        assert.notEqual((await tools.get(name).execute(args, { conversationId: nativeId, taskId: 10 }, {})).isError, true);
        assert.deepEqual(recorded.at(-1).actor, { kind: 'bot', deviceId, botId: bot.botId, conversationId: bot.primaryConversationId });
      }
    }

    // 2. Background reads (including legacyBot missing primaryConversationId) stay isolated without conversationId.
    isForeground = false;
    for (const [nativeId, bot] of [[1, primaryBot], [3, legacyBot]]) {
      for (const [name, args] of TAXI_READS) {
        assert.notEqual((await tools.get(name).execute(args, { conversationId: nativeId, taskId: 11 }, {})).isError, true);
        assert.deepEqual(recorded.at(-1).actor, { kind: 'bot', deviceId, botId: bot.botId });
        assert.equal(recorded.at(-1).hasConversationId, false);
      }
    }

    // 3. Center rejects missing/mismatched/forged/archived taxiConversationId without disconnecting client.
    const hostHeaders = { authorization: `Bearer ${deviceToken}`, 'x-device-id': deviceId };
    const callRaw = payload => app.inject({ method: 'POST', url: '/api/host/operations/call', headers: hostHeaders, payload });
    const beforeDenied = recorded.length;
    await assert.rejects(client.callOperation({ botId: primaryBot.botId, name: 'taxi_order', args: { planId } }), { code: 'FORBIDDEN' });
    await assert.rejects(client.callOperation({ botId: primaryBot.botId, name: 'taxi_cancel', args: { orderId } }), { code: 'FORBIDDEN' });
    assert.equal(disconnected, false);

    for (const bad of [
      { botId: primaryBot.botId, name: 'taxi_plan', args: rideArgs, taxiConversationId: secondaryBot.primaryConversationId },
      { botId: primaryBot.botId, name: 'taxi_order', args: { planId }, taxiConversationId: secondaryBot.primaryConversationId },
      { botId: primaryBot.botId, name: 'taxi_query', args: {}, taxiConversationId: 'forged-' + randomUUID() },
      { botId: primaryBot.botId, name: 'taxi_cancel', args: { orderId }, taxiConversationId: 'forged-' + randomUUID() },
      { botId: legacyBot.botId, name: 'taxi_plan', args: rideArgs, taxiConversationId: legacyBot.primaryConversationId },
      { botId: legacyBot.botId, name: 'taxi_order', args: { planId }, taxiConversationId: legacyBot.primaryConversationId },
      { botId: legacyBot.botId, name: 'taxi_order', args: { planId } },
      { botId: archivedBot.botId, name: 'taxi_plan', args: rideArgs, taxiConversationId: archivedBot.primaryConversationId },
      { botId: archivedBot.botId, name: 'taxi_order', args: { planId }, taxiConversationId: archivedBot.primaryConversationId },
    ]) {
      assert.equal((await callRaw(bad)).statusCode, 403);
    }

    for (const invalid of [
      { botId: primaryBot.botId, name: 'amap_weather', args: { city: '某市' }, taxiConversationId: primaryBot.primaryConversationId },
      { botId: primaryBot.botId, name: 'taxi_plan', args: rideArgs, actor: { kind: 'owner' } },
      { botId: primaryBot.botId, name: 'taxi_order', args: { planId }, conversationId: primaryBot.primaryConversationId },
      { botId: primaryBot.botId, name: 'taxi_plan', args: rideArgs, taxiConversationId: '' },
      { botId: primaryBot.botId, name: 'taxi_plan', args: rideArgs, taxiConversationId: '   ' },
      { botId: primaryBot.botId, name: 'taxi_plan', args: rideArgs, taxiConversationId: null },
      { botId: primaryBot.botId, name: 'taxi_plan', args: rideArgs, taxiConversationId: 1 },
      { botId: primaryBot.botId, name: 'taxi_plan', args: rideArgs, taxiConversationId: 'x'.repeat(257) },
      { botId: primaryBot.botId, name: 'taxi_plan', args: { ...rideArgs, conversationId: primaryBot.primaryConversationId } },
      { botId: primaryBot.botId, name: 'taxi_order', args: { planId, taxiConversationId: primaryBot.primaryConversationId }, taxiConversationId: primaryBot.primaryConversationId },
    ]) {
      assert.equal((await callRaw(invalid)).statusCode, 400);
    }
    assert.equal(recorded.length, beforeDenied);

    // 4. Revoked device grant blocks taxi operations.
    store.setDeviceOAuthGrantEnabled(deviceId, false);
    assert.equal((await callRaw({ botId: primaryBot.botId, name: 'taxi_plan', args: rideArgs })).statusCode, 403);
    assert.equal((await callRaw({ botId: primaryBot.botId, name: 'taxi_order', args: { planId }, taxiConversationId: primaryBot.primaryConversationId })).statusCode, 403);
    store.setDeviceOAuthGrantEnabled(deviceId, true);

    // 5. External OAuth MCP keeps non-enumerable grantId, scope separation, and zero host/admin reuse.
    const mcpCall = (bearer, name, args) => app.inject({
      method: 'POST', url: '/mcp',
      headers: { authorization: bearer, accept: 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    for (const [name, args] of [['taxi_plan', rideArgs], ['taxi_order', { planId }]]) {
      const res = await mcpCall(oauthWriteBearer, name, args);
      assert.equal(res.statusCode, 200);
      assert.notEqual(res.json().result.isError, true);
      assert.equal(recorded.at(-1).actor.kind, 'oauth');
      assert.equal(recorded.at(-1).grantId, 'grant-alpha');
      assert.equal(recorded.at(-1).grantIdEnumerable, false);
    }
    assert.notEqual((await mcpCall(oauthReadBearer, 'taxi_plan', rideArgs)).json().result.isError, true);
    assert.equal((await mcpCall(oauthReadBearer, 'taxi_order', { planId })).json().result.isError, true);
    assert.equal((await mcpCall(oauthReadBearer, 'taxi_cancel', { orderId })).json().result.isError, true);
    assert.equal((await app.inject({
      method: 'POST', url: '/api/host/operations/call',
      headers: { authorization: oauthWriteBearer, 'x-device-id': deviceId },
      payload: { botId: primaryBot.botId, name: 'taxi_order', args: { planId }, taxiConversationId: primaryBot.primaryConversationId },
    })).statusCode, 401);
    assert.equal((await app.inject({
      method: 'POST', url: '/api/connectors/amap/decision',
      headers: { authorization: oauthWriteBearer },
      payload: { id: 'one', approve: true },
    })).statusCode, 401);
  } finally {
    await client?.close();
    routes?.close();
    await app.close();
    await bridge.close();
    store.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
