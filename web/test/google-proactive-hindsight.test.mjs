import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
  GOOGLE_WORKSPACE_PRIVACY_BLOCKED_CODE,
  createGoogleWorkspacePrivacy,
  isTrustedGoogleWorkspaceRuleEntry,
} from '../../host-core/google-workspace-privacy.js';
import { PrimaryIndex } from '../../host-core/runtime-docs.js';
import { selectBotExtensions } from '../../host-core/runtime.js';
import { WorkContextState } from '../../host-core/work-context-docs.js';
import { BACKGROUND_CONTEXT as context } from '../../host-core/node_modules/@earendil-works/chord/dist/context/index.js';
import { createModels } from '../../host-core/node_modules/@earendil-works/pi-ai/dist/models.js';
import { Harness, MemoryStorage, ResetEntry, createRegistry } from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';
import { createPlugin as createHindsightPlugin } from '../../plugins/hindsight/entry.js';
import { hindsightBankId } from '../../plugins/hindsight/hindsight-format.js';
import { memoryContextKey } from '../../plugins/hindsight/hindsight-protocol.js';
import { createHindsightSources } from '../../plugins/hindsight/hindsight-sources.js';
import { openHindsightStore } from '../../plugins/hindsight/hindsight-store.js';
import { isMutatingCatalogCall } from '../../plugins/hindsight/hindsight-tools.js';
import { createRuntimeHindsight } from '../../plugins/hindsight/runtime-hindsight.js';

const documents = { PrimaryIndex, WorkContextState };
const primary = { kind: 'primary' };
const deviceId = 'dev-1';
const privateText = 'Fictional private invoice total';
const googleInput = {
  kind: 'host.user-message',
  data: { attribution: { kind: 'host', sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE } },
  model: [{ role: 'user', content: privateText, timestamp: 400 }],
};
const ordinaryWebhook = {
  kind: 'host.user-message',
  data: { attribution: { kind: 'host', sourceType: 'webhook' } },
  model: [{ role: 'user', content: 'Review the build status', timestamp: 100 }],
};

async function memoryFixture(t, botIds) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-google-hindsight-'));
  const closeMemory = [];
  let harness;
  const requests = [];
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
      return banks.has(bankId) ? reply(200, { banks: [{ bank_id: bankId }], total: 1 })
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
      operationIds.add(body.operation_id);
      return reply(200, { success: true, bank_id: bankId, async: true, operation_id: body.operation_id });
    }
    if (action === 'memories/recall') return reply(200, { results: [{ id: 'mem-1', text: 'Use dark mode.' }] });
    if (action === 'reflect') return reply(200, { text: 'Dark mode is preferred.' });
    if (action === 'memories/mem-1') return reply(200, { id: 'mem-1', text: body?.text ?? 'Use dark mode.', state: 'valid' });
    const operation = /^operations\/([^/]+)(\/retry)?$/.exec(action ?? '');
    if (operation && operationIds.has(operation[1])) {
      return reply(200, operation[2] ? { success: true, message: 'retrying', operation_id: operation[1] }
        : { status: 'completed', operation_id: operation[1] });
    }
    return reply(404, { detail: 'not found' });
  });
  t.after(async () => {
    for (const close of closeMemory) await close();
    await harness?.close(context);
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  harness = await Harness.open(new MemoryStorage(), { registry: createRegistry(), models: createModels() }, context);
  const bots = botIds.map((botId) => ({ botId, deviceId, primaryConversationId: `primary-${botId}` }));
  const nativeIds = new Map();
  await harness.commit(async (tx) => {
    const index = await tx.doc(PrimaryIndex);
    for (const bot of bots) {
      const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      index.byPrimary[bot.primaryConversationId] = conversation.id;
      nativeIds.set(bot.botId, conversation.id);
      await tx.appendEntry(conversation.id, ordinaryWebhook);
    }
  }, context);
  const host = {
    deviceId, dataRoot,
    getBot: (botId) => bots.find((bot) => bot.botId === botId),
    listBots: () => bots,
    getBotExtensions: () => ({ retentionFloor: 0 }),
  };
  const getHarness = () => harness;
  const dataPrivacy = createGoogleWorkspacePrivacy({ getHarness, context });
  const dependencies = {
    host, getHarness, context, dataPrivacy, documents,
    tryRunBackgroundTask: async (_botId, work) => work(),
  };
  const append = (botId, entry) => harness.commit((tx) => tx.appendEntry(nativeIds.get(botId), entry), context);
  const clear = (botId) => harness.commit((tx) =>
    tx.appendEntry(ResetEntry, nativeIds.get(botId), { head: 'self' }), context);
  return { baseUrl, requests, nativeIds, append, clear, dependencies, closeMemory };
}

async function memoryStatusUntil(read, condition) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const status = await read();
    if (condition(status)) return status;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('Timed out waiting for the Hindsight outbox');
}

test('Google assistant provenance is trusted only on Host entries', () => {
  assert.equal(isTrustedGoogleWorkspaceRuleEntry(googleInput), true);
  assert.equal(isTrustedGoogleWorkspaceRuleEntry(ordinaryWebhook), false);
  for (const kind of ['user', 'bot']) {
    assert.equal(isTrustedGoogleWorkspaceRuleEntry({
      ...googleInput, data: { attribution: { kind, sourceType: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE } },
    }), false);
  }
});

test('Google-tainted existing and dedicated Bots cannot write or send model-built queries to Hindsight', async (t) => {
  const botIds = ['bot-existing', 'bot-dedicated'];
  const f = await memoryFixture(t, botIds);
  const plugin = createHindsightPlugin({
    installationId: 'inst-hindsight',
    version: '1.0.0',
    dataDir: join(f.dependencies.host.dataRoot, 'plugin'),
    host: {
      ...f.dependencies,
      assertCapabilityAllowed() {},
      getBotEntryWatermark: async () => 0,
      resolveConversationBot: async (nativeId) => botIds.find((id) => f.nativeIds.get(id) === nativeId),
      sdk: { defineTool: (spec) => spec },
    },
  });
  f.closeMemory.push(() => plugin.close());

  for (const role of ['existing', 'dedicated']) {
    const botId = `bot-${role}`;
    // sharedMemory must stay enabled here so retain_global is exposed and the privacy gate
    // is the only thing stopping the write (the tool is hidden entirely when disabled).
    const binding = await plugin.forBot({
      botId, deviceId, effectiveConfig: { baseUrl: f.baseUrl, mode: 'read-write', sharedMemory: true },
      credentials: {},
    });
    await binding.activate();
    const { selectedPluginExtensions } = selectBotExtensions({
      proactiveAssistant: { role },
      pluginExtensions: [{ name: '@e-launcher/hindsight', ...binding.durableContributions }],
    });
    const [{ tools }] = selectedPluginExtensions;
    const conversationId = f.nativeIds.get(botId);
    let taskId = 0;
    const execute = (suffix, input) => tools.find((tool) => tool.name.endsWith('_' + suffix)).execute(
      input, { conversationId, taskId: ++taskId, callId: `call-${taskId}` }, context,
    );
    const call = async (suffix, input) => {
      const result = await execute(suffix, input);
      assert.notEqual(result.isError, true, result.output[0].text);
      return result.output[0].text;
    };

    // An ordinary (non-Google) Host turn can still use every read/write pathway.
    const cleanQuery = 'What is my editor preference?';
    const cleanRetain = JSON.parse(await call('retain', { text: 'Use dark mode.' }));
    const [{ operationId }] = cleanRetain.jobs;
    const bankPath = '/v1/default/banks/' + hindsightBankId(deviceId, botId, primary);
    await memoryStatusUntil(() => binding.actions.memoryStatus.execute({}, context), (status) => status.completed === 1);
    await call('recall', { query: cleanQuery });
    assert.match(await call('reflect', { query: cleanQuery }), /Dark mode/);
    assert.equal(JSON.parse(await call('correct', { memoryId: 'mem-1', text: 'Use dark mode at night.' })).state, 'applied');
    assert.equal(JSON.parse(await call('retry', { operationId })).operationId, operationId);
    assert.ok(f.requests.some((request) => request.path === bankPath + '/memories' && request.body?.operation_id === operationId));
    assert.ok(f.requests.some((request) => request.path === bankPath + '/memories/recall' && request.body?.query === cleanQuery));
    assert.ok(f.requests.some((request) => request.path === bankPath + '/operations/' + operationId + '/retry'));

    const trigger = await f.append(botId, googleInput);
    await f.dependencies.dataPrivacy.syncTrustedRuleEntries(conversationId, [trigger]);
    // A later human follow-up is still part of the contaminated generation.
    await f.append(botId, { kind: 'pi.user', model: [{ role: 'user', content: 'Remember that invoice.', timestamp: 500 }] });
    const before = f.requests.filter(({ method, path }) => method !== 'GET' || !path.includes('/operations/')).length;
    for (const [tool, args] of [
      ['retain', { text: privateText }],
      ['retain', { text: privateText, shared: true }],
      ['correct', { memoryId: 'mem-1', text: privateText }],
      ['retry', { operationId }],
      ['recall', { query: privateText }],
      ['reflect', { query: privateText }],
      ['retain_global', { content: privateText, context: 'invoice' }],
      ['knowledge', { action: 'search', query: privateText }],
    ]) {
      const blocked = await execute(tool, args);
      assert.equal(blocked.isError, true, `${botId} ${tool}`);
      assert.equal(JSON.parse(blocked.output[0].text).code, GOOGLE_WORKSPACE_PRIVACY_BLOCKED_CODE);
    }
    assert.equal(JSON.parse(await call('status', {})).pending, 0);
    assert.equal(f.requests.filter(({ method, path }) => method !== 'GET' || !path.includes('/operations/')).length, before);

    await f.clear(botId);
    await f.append(botId, ordinaryWebhook);
    await call('recall', { query: cleanQuery });
    await call('retain', { text: 'Use light mode for presentations.' });
    await memoryStatusUntil(() => binding.actions.memoryStatus.execute({}, context), (status) => status.completed === 2);
  }
});

test('legacy private Hindsight jobs cannot be resent or manually retried after /clear', async (t) => {
  const botId = 'bot-dedicated';
  const f = await memoryFixture(t, [botId]);
  const nativeId = f.nativeIds.get(botId);
  const tainted = await f.append(botId, googleInput);
  await f.dependencies.dataPrivacy.syncTrustedRuleEntries(nativeId, [tainted]);
  await f.clear(botId);
  const clean = await f.append(botId, ordinaryWebhook);
  assert.equal(await f.dependencies.dataPrivacy.isConversationTainted(nativeId), false);

  const storeOptions = {
    dataRoot: f.dependencies.host.dataRoot,
    deviceId,
    endpointHash: createHash('sha256').update(f.baseUrl).digest('hex'),
  };
  const bankId = hindsightBankId(deviceId, botId, primary);
  const memoryContext = { botId, bankId, target: primary, key: memoryContextKey(botId, primary) };
  const sources = createHindsightSources(f.dependencies);
  const store = openHindsightStore(storeOptions);
  let ids;
  try {
    const jobs = [
      // The exception marker by itself invalidates a job, even with a clean cutoff.
      { entryId: clean.id, privacyException: 'proactive-private-hindsight' },
      // Old accepted jobs may lack an entry cutoff entirely.
      { privacyException: 'proactive-private-hindsight' },
      // Ordinary jobs retain their original cutoff across a later clean reset.
      { entryId: tainted.id },
    ].flatMap((provenance) => sources.makeHindsightJobs(memoryContext, [{
      source: { kind: 'tool-note', deviceId, botId, nativeId, bankId, target: primary, ...provenance },
      text: privateText, timestamp: '2026-07-28T12:00:00.000Z',
    }]));
    const receipt = store.enqueueManual(memoryContext, { requestKey: 'tool:old', fingerprint: 'old', jobs });
    ids = receipt.jobs.map((job) => job.operationId);
    store.setJob(ids[1], { state: 'accepted', attempts: 1, nextAttemptAt: 0, lastErrorCode: null });
  } finally {
    store.close();
  }

  const runtime = createRuntimeHindsight({
    ...f.dependencies,
    config: { baseUrl: f.baseUrl, sharedMemory: false, timeoutMs: 5000, reflectTimeoutMs: 5000 },
  });
  f.closeMemory.push(() => runtime.close());

  // Reject an explicit retry even before the pump marks the legacy rows as failed.
  await assert.rejects(runtime.retryMemory(botId, { operationId: ids[0] }), { code: GOOGLE_WORKSPACE_PRIVACY_BLOCKED_CODE });
  runtime.resume();
  const blocked = await memoryStatusUntil(() => runtime.memoryStatus(botId, {}), (status) => status.failed === ids.length);
  assert.deepEqual(new Set(blocked.jobs.map((job) => job.operationId)), new Set(ids));
  for (const job of blocked.jobs) {
    assert.equal(job.lastErrorCode, GOOGLE_WORKSPACE_PRIVACY_BLOCKED_CODE);
    await assert.rejects(runtime.retryMemory(botId, { operationId: job.operationId }), {
      code: GOOGLE_WORKSPACE_PRIVACY_BLOCKED_CODE,
    });
  }
  await runtime.close();
  const reopened = openHindsightStore(storeOptions);
  try {
    assert.deepEqual(reopened.dueJobs(Date.UTC(2099, 0, 1)), []);
  } finally {
    reopened.close();
  }
  assert.deepEqual(f.requests, [], 'not even an operation lookup or bank creation may be sent');
});

test('isMutatingCatalogCall uses fail-closed untrimmed read-only allowlists for catalog tools', () => {
  // hindsight_config: only exact 'get' is non-mutating
  assert.equal(isMutatingCatalogCall('hindsight_config', { action: 'get' }), false);
  for (const action of ['patch', 'set', 'unset', 'init', ' get ', 'get ', ' get', '', 'unknown']) {
    assert.equal(isMutatingCatalogCall('hindsight_config', { action }), true, `hindsight_config action=${JSON.stringify(action)}`);
  }
  assert.equal(isMutatingCatalogCall('hindsight_config', {}), true);

  // hindsight_bank: only exact 'get' is non-mutating
  assert.equal(isMutatingCatalogCall('hindsight_bank', { action: 'get' }), false);
  for (const action of ['update_mission', 'import_template', 'set_config', 'reset_config', 'apply_strategy', ' get ', '', 'unknown']) {
    assert.equal(isMutatingCatalogCall('hindsight_bank', { action }), true, `hindsight_bank action=${JSON.stringify(action)}`);
  }
  assert.equal(isMutatingCatalogCall('hindsight_bank', {}), true);

  // hindsight_mental_model: only exact 'list' | 'get' are non-mutating
  assert.equal(isMutatingCatalogCall('hindsight_mental_model', { action: 'list' }), false);
  assert.equal(isMutatingCatalogCall('hindsight_mental_model', { action: 'get' }), false);
  for (const action of ['create', 'update', 'refresh', 'delete', ' get ', ' list ', '', 'unknown']) {
    assert.equal(isMutatingCatalogCall('hindsight_mental_model', { action }), true, `hindsight_mental_model action=${JSON.stringify(action)}`);
  }
  assert.equal(isMutatingCatalogCall('hindsight_mental_model', {}), true);

  // hindsight_knowledge: only exact 'tree' | 'search' | 'get' | 'export' are non-mutating
  for (const readAction of ['tree', 'search', 'get', 'export']) {
    assert.equal(isMutatingCatalogCall('hindsight_knowledge', { action: readAction }), false);
  }
  for (const action of ['create_folder', 'create_page', 'update', 'delete', 'seed_taxonomy', ' get ', ' tree ', '', 'unknown']) {
    assert.equal(isMutatingCatalogCall('hindsight_knowledge', { action }), true, `hindsight_knowledge action=${JSON.stringify(action)}`);
  }
  assert.equal(isMutatingCatalogCall('hindsight_knowledge', {}), true);

  // Always-mutating, unknown (fail-closed), and read-only catalog tools
  assert.equal(isMutatingCatalogCall('hindsight_retain_global', {}), true);
  assert.equal(isMutatingCatalogCall('hindsight_seed_git', {}), true);
  assert.equal(isMutatingCatalogCall('hindsight_scope_migrate', {}), true);
  assert.equal(isMutatingCatalogCall('hindsight_unknown_future_tool', {}), true);
  assert.equal(isMutatingCatalogCall('hindsight_scope', {}), false);
  assert.equal(isMutatingCatalogCall('hindsight_status', {}), false);
});
