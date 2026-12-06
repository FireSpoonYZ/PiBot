import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { countMessageTokens, RequestContext } from '../../host-core/request-context.js';
import { PrimaryIndex, RequestKeys } from '../../host-core/runtime-docs.js';
import { WorkContextState } from '../../host-core/work-context-docs.js';
import { BACKGROUND_CONTEXT as context } from '../../host-core/node_modules/@earendil-works/chord/dist/context/index.js';
import { createModels } from '../../host-core/node_modules/@earendil-works/pi-ai/dist/models.js';
import { Harness, MemoryStorage, createRegistry } from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';
import { createPlugin as createHindsightPlugin } from '../../plugins/hindsight/entry.js';
import { hindsightBankId } from '../../plugins/hindsight/hindsight-format.js';
import { openHindsightStore } from '../../plugins/hindsight/hindsight-store.js';
import { createRuntimeHindsight } from '../../plugins/hindsight/runtime-hindsight.js';

const documents = { PrimaryIndex, RequestKeys, WorkContextState, ContextState: RequestContext };
const deviceId = 'dev-agy-hindsight-1';
const primary = { kind: 'primary' };
const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

async function waitUntil(condition, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

async function createIsolationFixture(t, botIds) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-agy-hindsight-'));
  const closers = [];
  const requests = [];
  const retainedBodies = [];
  const banks = new Set();
  const operationIds = new Set();

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    requests.push({ method: req.method, path, body });
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (req.method === 'GET' && path === '/v1/default/banks') {
      const bankId = url.searchParams.get('q');
      return banks.has(bankId)
        ? reply(200, { banks: [{ bank_id: bankId }], total: 1 })
        : reply(200, { banks: [], total: 0 });
    }
    const match = /^\/v1\/default\/banks\/([^/]+)(?:\/(.+))?$/.exec(path);
    if (!match) return reply(404, {});
    const [, bankId, action] = match;
    if (req.method === 'PUT' && !action) {
      banks.add(bankId);
      return reply(200, { bank_id: bankId });
    }
    if (req.method === 'POST' && action === 'memories') {
      retainedBodies.push({ bankId, body });
      operationIds.add(body.operation_id);
      return reply(200, { success: true, bank_id: bankId, async: true, operation_id: body.operation_id });
    }
    if (req.method === 'POST' && action === 'memories/recall') {
      return reply(200, {
        results: [{ id: 'mem-1', text: 'Prefer concise checklists.' }],
      });
    }
    if (req.method === 'GET' && action === 'mental-models') {
      return reply(200, {
        items: [{ id: 'mm-1', name: 'Workspace Profile', content: 'Always keep diffs minimal.' }],
      });
    }
    if (req.method === 'POST' && action === 'reflect') {
      return reply(200, { text: 'Concise checklists are preferred.' });
    }
    const opMatch = /^operations\/([^/]+)$/.exec(action ?? '');
    if (req.method === 'GET' && opMatch && operationIds.has(opMatch[1])) {
      return reply(200, { status: 'completed', operation_id: opMatch[1] });
    }
    return reply(404, { detail: 'not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const rawHarness = await Harness.open(
    new MemoryStorage(),
    { registry: createRegistry(), models: createModels() },
    context,
  );

  // Map synthetic generation task IDs to their checkpoint cutoffs while delegating all other
  // operations (commits, snapshots, entries, submissions, commit subscriptions) to the real Harness.
  const taskCutoffs = new Map();
  let nextTaskId = 100;
  const harness = new Proxy(rawHarness, {
    get(target, prop, receiver) {
      if (prop === 'getTask') {
        return async (taskId, callCtx) => {
          if (taskCutoffs.has(taskId)) {
            return { id: taskId, state: { checkpoint: { cutoff: taskCutoffs.get(taskId) } } };
          }
          return target.getTask(taskId, callCtx);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const bots = botIds.map((botId) => ({
    botId,
    deviceId,
    primaryConversationId: `primary-${botId}`,
  }));
  const nativeIds = new Map();
  await rawHarness.commit(async (tx) => {
    const index = await tx.doc(PrimaryIndex);
    for (const bot of bots) {
      const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      index.byPrimary[bot.primaryConversationId] = conversation.id;
      nativeIds.set(bot.botId, conversation.id);
    }
  }, context);

  t.after(async () => {
    for (const close of closers) await close();
    await rawHarness.close(context);
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const host = {
    deviceId,
    dataRoot,
    getBot: (botId) => bots.find((bot) => bot.botId === botId),
    listBots: () => bots,
    getBotExtensions: () => ({ retentionFloor: 0 }),
  };

  async function stagePrimaryTurn(botId, { requestId, text, timestamp = Date.now() }) {
    const conversationId = nativeIds.get(botId);
    const taskId = ++nextTaskId;
    const result = await rawHarness.commit(async (tx) => {
      const entry = await tx.appendEntry(conversationId, {
        kind: 'host.user-message',
        data: { requestId, userText: text, attribution: { kind: 'user' } },
        model: [{ role: 'user', content: text, timestamp }],
      });
      const keys = await tx.doc(RequestKeys, conversationId);
      keys.digests['r:' + requestId] = sha256Hex(text);
      const reqCtx = await tx.doc(RequestContext, conversationId);
      reqCtx.prepared = { taskId: String(taskId), tokenCount: 120, contextWindow: 32000 };
      const submission = await tx.createSubmission({
        conversationId,
        type: 'input',
        requestId,
        status: 'queued',
      });
      tx.placeSubmission(submission.id, entry.id);
      return { conversationId, entryId: entry.id, submissionId: submission.id, taskId };
    }, context);
    taskCutoffs.set(taskId, result.entryId);
    return result;
  }

  async function settlePrimaryTurn(botId, submissionId, { answerText, timestamp = Date.now() + 10 }) {
    const conversationId = nativeIds.get(botId);
    await rawHarness.commit(async (tx) => {
      const answerEntry = await tx.appendEntry(conversationId, {
        kind: 'pi.assistant',
        model: [{ role: 'assistant', content: [{ type: 'text', text: answerText }], timestamp }],
      });
      tx.settleSubmission(submissionId, { status: 'done', answer: answerEntry.id });
    }, context);
  }

  function openBotStore(pluginDataDir, botId) {
    const botDataDir = join(pluginDataDir, sha256Hex(botId));
    return openHindsightStore({
      dataRoot: botDataDir,
      deviceId,
      endpointHash: sha256Hex(baseUrl),
    });
  }

  const recallRequests = () => requests.filter((r) => r.path.endsWith('/memories/recall'));
  const mentalModelRequests = () => requests.filter((r) => r.path.endsWith('/mental-models'));

  return {
    baseUrl,
    dataRoot,
    host,
    harness,
    nativeIds,
    requests,
    retainedBodies,
    recallRequests,
    mentalModelRequests,
    closers,
    stagePrimaryTurn,
    settlePrimaryTurn,
    openBotStore,
  };
}

test('normal (non-AGY) bot records retain runs AND injects ephemeral hindsightRecall + mental models', async (t) => {
  const botId = 'bot-stateless';
  const f = await createIsolationFixture(t, [botId]);
  const pluginDataDir = join(f.dataRoot, 'plugin');
  const plugin = createHindsightPlugin({
    installationId: 'inst-hindsight',
    version: '1.0.0',
    dataDir: pluginDataDir,
    host: {
      host: f.host,
      getHarness: () => f.harness,
      context,
      documents,
      countMessageTokens,
      tryRunBackgroundTask: async (_id, work) => work(),
      assertCapabilityAllowed() {},
      getBotEntryWatermark: async () => 0,
      resolveConversationBot: async (nativeId) => (nativeId === f.nativeIds.get(botId) ? botId : null),
      isAntigravityBot: () => false,
      sdk: { defineTool: (spec) => spec },
    },
  });
  f.closers.push(() => plugin.close());

  const binding = await plugin.forBot({
    botId,
    deviceId,
    effectiveConfig: { baseUrl: f.baseUrl, mode: 'read-write', sharedMemory: false },
    credentials: {},
  });
  await binding.activate();

  const turn = await f.stagePrimaryTurn(botId, {
    requestId: 'req-normal-1',
    text: 'Remember release marker STATELESS-77.',
  });
  const baseMessages = [{ role: 'user', content: 'Remember release marker STATELESS-77.', timestamp: 1 }];
  const hooked = await binding.requestContributions.beforeRequest(
    { messages: baseMessages },
    { conversationId: turn.conversationId, taskId: turn.taskId },
    context,
  );

  // Ephemeral recall + mental-models block is injected on stateless bots.
  assert.ok(hooked, 'normal bot beforeRequest must return ephemeral recall injection');
  assert.equal(hooked.messages.length, 2);
  const injected = hooked.messages[1];
  assert.equal(injected.hindsightRecall, true);
  assert.match(injected.content, /Prefer concise checklists\./);
  assert.match(injected.content, /<hindsight-mental-models>/);
  assert.match(injected.content, /Always keep diffs minimal\./);
  assert.equal(f.recallRequests().length, 1);
  assert.equal(f.mentalModelRequests().length, 1);

  // Retain run was recorded before provider execution.
  const store = f.openBotStore(pluginDataDir, botId);
  try {
    const pending = store.pendingRuns(0, 10);
    assert.equal(pending.items.length, 1);
    assert.equal(pending.items[0].submissionId, turn.submissionId);
  } finally {
    store.close();
  }

  // Settling the submission triggers autoRetain extraction through subscribeCommits.
  await f.settlePrimaryTurn(botId, turn.submissionId, { answerText: 'Logged STATELESS-77.' });
  await waitUntil(
    () => f.retainedBodies.some((r) => JSON.stringify(r.body).includes('STATELESS-77')),
    'normal bot autoRetain submission',
  );
  await waitUntil(
    async () => (await binding.actions.memoryStatus.execute({}, context)).completed >= 1,
    'normal bot retain job completion',
  );
});

test('AGY bot tracks retain runs for autoRetain, skips all recall/mental-model requests in beforeRequest, and keeps explicit recall working', async (t) => {
  const botId = 'bot-agy';
  const f = await createIsolationFixture(t, [botId]);
  const pluginDataDir = join(f.dataRoot, 'plugin');
  const plugin = createHindsightPlugin({
    installationId: 'inst-hindsight',
    version: '1.0.0',
    dataDir: pluginDataDir,
    host: {
      host: f.host,
      getHarness: () => f.harness,
      context,
      documents,
      countMessageTokens,
      tryRunBackgroundTask: async (_id, work) => work(),
      assertCapabilityAllowed() {},
      getBotEntryWatermark: async () => 0,
      resolveConversationBot: async (nativeId) => (nativeId === f.nativeIds.get(botId) ? botId : null),
      isAntigravityBot: () => true,
      sdk: { defineTool: (spec) => spec },
    },
  });
  f.closers.push(() => plugin.close());

  const binding = await plugin.forBot({
    botId,
    deviceId,
    effectiveConfig: { baseUrl: f.baseUrl, mode: 'read-write', sharedMemory: false },
    credentials: {},
  });
  await binding.activate();

  const turn = await f.stagePrimaryTurn(botId, {
    requestId: 'req-agy-1',
    text: 'Remember stateful marker AGY-909.',
  });
  const baseMessages = [{ role: 'user', content: 'Remember stateful marker AGY-909.', timestamp: 1 }];
  const hooked = await binding.requestContributions.beforeRequest(
    { messages: baseMessages },
    { conversationId: turn.conversationId, taskId: turn.taskId },
    context,
  );

  // Zero ephemeral recall injection and zero recall / mental-models HTTP calls during beforeRequest.
  assert.equal(hooked, undefined, 'AGY bot beforeRequest must return undefined');
  assert.equal(f.recallRequests().length, 0, 'AGY beforeRequest must never call client.recall');
  assert.equal(f.mentalModelRequests().length, 0, 'AGY beforeRequest must never call client.listMentalModels');

  // Durable retain source tracking still recorded the run.
  const store = f.openBotStore(pluginDataDir, botId);
  try {
    const pending = store.pendingRuns(0, 10);
    assert.equal(pending.items.length, 1);
    assert.equal(pending.items[0].submissionId, turn.submissionId);
  } finally {
    store.close();
  }

  // Completing the turn triggers autoRetain into Hindsight without touching recall/mental-models.
  await f.settlePrimaryTurn(botId, turn.submissionId, { answerText: 'Stored AGY-909.' });
  await waitUntil(
    () => f.retainedBodies.some((r) => JSON.stringify(r.body).includes('AGY-909')),
    'AGY bot autoRetain submission',
  );
  await waitUntil(
    async () => (await binding.actions.memoryStatus.execute({}, context)).completed >= 1,
    'AGY bot retain job completion',
  );
  assert.equal(f.recallRequests().length, 0, 'autoRetain must not invoke recall');
  assert.equal(f.mentalModelRequests().length, 0, 'autoRetain must not invoke listMentalModels');

  // Explicit hindsight_recall and hindsight_reflect tools still work identically for AGY bots.
  const bankPath = '/v1/default/banks/' + hindsightBankId(deviceId, botId, primary);
  const recallTool = binding.durableContributions.tools.find((tool) => tool.name.endsWith('_recall'));
  assert.ok(recallTool, 'explicit recall tool must be registered');
  const recallResult = await recallTool.execute(
    { query: 'checklist preference' },
    { conversationId: turn.conversationId, taskId: turn.taskId, callId: 'call-explicit-recall' },
    context,
  );
  assert.notEqual(recallResult.isError, true, recallResult.output?.[0]?.text);
  assert.match(recallResult.output[0].text, /Prefer concise checklists\./);
  assert.equal(f.recallRequests().length, 1);
  assert.equal(f.recallRequests()[0].path, bankPath + '/memories/recall');
  assert.equal(f.mentalModelRequests().length, 0, 'explicit recall must not inject mental models');

  const reflectTool = binding.durableContributions.tools.find((tool) => tool.name.endsWith('_reflect'));
  assert.ok(reflectTool, 'explicit reflect tool must be registered');
  const reflectResult = await reflectTool.execute(
    { query: 'checklist preference' },
    { conversationId: turn.conversationId, taskId: turn.taskId, callId: 'call-explicit-reflect' },
    context,
  );
  assert.notEqual(reflectResult.isError, true, reflectResult.output?.[0]?.text);
  assert.match(reflectResult.output[0].text, /Concise checklists are preferred\./);
});

test('runtime-hindsight enforces autoRecall=false belt-and-suspenders even after warm recall cache', async (t) => {
  const botId = 'bot-switch';
  const f = await createIsolationFixture(t, [botId]);
  let autoRecall = true;
  const runtime = createRuntimeHindsight({
    host: f.host,
    getHarness: () => f.harness,
    context,
    documents,
    countMessageTokens,
    tryRunBackgroundTask: async (_id, work) => work(),
    config: { baseUrl: f.baseUrl, sharedMemory: false, timeoutMs: 5000, reflectTimeoutMs: 5000 },
    getBotPolicy: (id) => (id === botId
      ? { enabled: true, canRead: true, canWrite: true, mode: 'read-write', retentionFloor: 0, autoRecall }
      : { enabled: false, canWrite: false, autoRecall: false }),
  });
  f.closers.push(() => runtime.close());

  // Turn 1 (stateless): populates recall + mental-model caches.
  const t1 = await f.stagePrimaryTurn(botId, { requestId: 'req-sw-1', text: 'Warm cache query' });
  const r1 = await runtime.beforeRequest(
    { messages: [{ role: 'user', content: 'Warm cache query', timestamp: 1 }] },
    { conversationId: t1.conversationId, taskId: t1.taskId },
    context,
  );
  assert.equal(r1?.messages.at(-1)?.hindsightRecall, true);
  assert.equal(f.recallRequests().length, 1);
  assert.equal(f.mentalModelRequests().length, 1);

  // Switch bot to stateful AGY policy (autoRecall = false): must never return cached recall or hit recall endpoints.
  autoRecall = false;
  const t2 = await f.stagePrimaryTurn(botId, { requestId: 'req-sw-2', text: 'Warm cache query' });
  const r2 = await runtime.beforeRequest(
    { messages: [{ role: 'user', content: 'Warm cache query', timestamp: 2 }] },
    { conversationId: t2.conversationId, taskId: t2.taskId },
    context,
  );
  assert.equal(r2, undefined, 'autoRecall=false must bypass both network recall and warm recall cache');
  assert.equal(f.recallRequests().length, 1, 'no additional recall HTTP requests');
  assert.equal(f.mentalModelRequests().length, 1, 'no additional mental-model HTTP requests');

  // Turn 2 was still tracked for autoRetain.
  await f.settlePrimaryTurn(botId, t1.submissionId, { answerText: 'Answer 1.' });
  await f.settlePrimaryTurn(botId, t2.submissionId, { answerText: 'Answer 2 MARKER-SW2.' });
  await waitUntil(
    () => f.retainedBodies.some((r) => JSON.stringify(r.body).includes('MARKER-SW2')),
    'post-switch AGY turn still auto-retained',
  );
});
