import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGoogleWorkspacePrivacy } from '../../host-core/google-workspace-privacy.js';
import { PrimaryIndex } from '../../host-core/runtime-docs.js';
import { BACKGROUND_CONTEXT as context } from '../../host-core/node_modules/@earendil-works/chord/dist/context/index.js';
import { createModels } from '../../host-core/node_modules/@earendil-works/pi-ai/dist/models.js';
import { Harness, MemoryStorage, createRegistry } from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';
import { createPlugin as createHindsightPlugin } from '../../plugins/hindsight/entry.js';
import { hindsightBankId } from '../../plugins/hindsight/hindsight-format.js';

const documents = { PrimaryIndex };
const deviceId = 'dev-1';
const ordinaryWebhook = {
  kind: 'host.user-message',
  data: { attribution: { kind: 'host', sourceType: 'webhook' } },
  model: [{ role: 'user', content: 'Review the build status', timestamp: 100 }],
};

async function catalogFixture(t, botIds) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-hindsight-catalog-'));
  const closeMemory = [];
  let harness;
  const requests = [];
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
    const match = /^\/v1\/default\/banks\/([^/]+)(?:\/(.+))?$/.exec(path);
    if (!match) return reply(404, {});
    const [, bankId, action] = match;
    if (req.method === 'PUT' && !action) return reply(200, { bank_id: bankId });
    if (req.method === 'POST' && action === 'memories') {
      return reply(200, { success: true, bank_id: bankId, async: true, operation_id: body?.operation_id ?? 'op-1' });
    }
    // Everything else (knowledge-base, mental-models, ...) is an unimplemented 404,
    // which exercises the HTTP-status error classification.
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
  return { baseUrl, requests, nativeIds, dependencies, closeMemory };
}

async function bindBot(f, botId, effectiveConfig) {
  const plugin = createHindsightPlugin({
    installationId: 'inst-hindsight',
    version: '1.3.2',
    dataDir: join(f.dependencies.host.dataRoot, 'plugin'),
    host: {
      ...f.dependencies,
      assertCapabilityAllowed() {},
      getBotEntryWatermark: async () => 0,
      resolveConversationBot: async (nativeId) =>
        [...f.nativeIds.entries()].find(([, id]) => id === nativeId)?.[0],
      sdk: { defineTool: (spec) => spec },
    },
  });
  f.closeMemory.push(() => plugin.close());
  const binding = await plugin.forBot({ botId, deviceId, effectiveConfig, credentials: {} });
  await binding.activate();
  const tools = binding.durableContributions.tools;
  const conversationId = f.nativeIds.get(botId);
  let taskId = 0;
  const execute = (suffix, input) => tools.find((tool) => tool.name.endsWith('_' + suffix)).execute(
    input, { conversationId, taskId: ++taskId, toolCallId: `call-${taskId}` }, context,
  );
  const errorCode = async (suffix, input) => {
    const result = await execute(suffix, input);
    assert.equal(result.isError, true, `${suffix} should fail: ${result.output[0].text}`);
    return JSON.parse(result.output[0].text);
  };
  return { plugin, binding, tools, execute, errorCode };
}

test('retain_global is hidden when sharedMemory is disabled and exposed when enabled', async (t) => {
  const f = await catalogFixture(t, ['bot-off', 'bot-on']);

  const off = await bindBot(f, 'bot-off', { baseUrl: f.baseUrl, mode: 'read-write', sharedMemory: false });
  assert.equal(off.tools.some((tool) => tool.name.endsWith('_retain_global')), false,
    'retain_global must not be exposed when sharedMemory is disabled');
  // The ordinary memory bank tools stay available.
  for (const suffix of ['retain', 'recall', 'status', 'bank', 'mental_model', 'knowledge', 'config', 'scope']) {
    assert.ok(off.tools.some((tool) => tool.name.endsWith('_' + suffix)), `missing tool ${suffix}`);
  }

  const on = await bindBot(f, 'bot-on', { baseUrl: f.baseUrl, mode: 'read-write', sharedMemory: true });
  assert.equal(on.tools.some((tool) => tool.name.endsWith('_retain_global')), true,
    'retain_global must be exposed when sharedMemory is enabled');
});

test('user-bank-disabled catalog calls report HINDSIGHT_SHARED_DISABLED, not UNAVAILABLE', async (t) => {
  const f = await catalogFixture(t, ['bot-shared-off']);
  const bot = await bindBot(f, 'bot-shared-off', { baseUrl: f.baseUrl, mode: 'read-write', sharedMemory: false });

  // bank/mental_model/knowledge still accept an explicit bank selector; bank: 'global'
  // hits the disabled user bank and must surface the configuration-state error code.
  for (const [suffix, input] of [
    ['bank', { action: 'get', bank: 'global' }],
    ['mental_model', { action: 'list', bank: 'global' }],
    ['knowledge', { action: 'tree', bank: 'global' }],
  ]) {
    const result = await bot.errorCode(suffix, input);
    assert.equal(result.code, 'HINDSIGHT_SHARED_DISABLED', `${suffix} code`);
    assert.notEqual(result.message, 'The Hindsight backend is unavailable.');
  }
});

test('catalog argument validation errors are not misreported as backend unavailable', async (t) => {
  const f = await catalogFixture(t, ['bot-validation']);
  const bot = await bindBot(f, 'bot-validation', { baseUrl: f.baseUrl, mode: 'read-write', sharedMemory: false });

  const missingId = await bot.errorCode('mental_model', { action: 'get' });
  assert.equal(missingId.code, 'INVALID_ARGUMENT');

  const badConfigKey = await bot.errorCode('config', { action: 'patch', patch: { notAKey: true }, dryRun: true });
  assert.equal(badConfigKey.code, 'INVALID_ARGUMENT');
});

test('backend HTTP errors map to their status codes instead of UNAVAILABLE', async (t) => {
  const f = await catalogFixture(t, ['bot-http']);
  const bot = await bindBot(f, 'bot-http', { baseUrl: f.baseUrl, mode: 'read-write', sharedMemory: false });

  // The fixture server does not implement the knowledge-base API and answers 404.
  const notFound = await bot.errorCode('knowledge', { action: 'tree' });
  assert.equal(notFound.code, 'HINDSIGHT_NOT_FOUND');
});

test('unreachable backend still maps to HINDSIGHT_UNAVAILABLE', async (t) => {
  // Grab a port that is guaranteed closed: listen once, then shut the server down.
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => { probe.close(resolve); probe.closeAllConnections(); });

  const f = await catalogFixture(t, ['bot-offline']);
  const bot = await bindBot(f, 'bot-offline', {
    baseUrl: `http://127.0.0.1:${deadPort}`, mode: 'read-write', sharedMemory: false, timeoutMs: 2000,
  });

  const offline = await bot.errorCode('knowledge', { action: 'tree' });
  assert.equal(offline.code, 'HINDSIGHT_UNAVAILABLE');
  assert.equal(offline.message, 'The Hindsight backend is unavailable.');
});

test('retain_global writes to the bot shared bank when sharedMemory is enabled', async (t) => {
  const f = await catalogFixture(t, ['bot-retain']);
  const bot = await bindBot(f, 'bot-retain', { baseUrl: f.baseUrl, mode: 'read-write', sharedMemory: true });

  const result = await bot.execute('retain_global', {
    content: 'The user prefers concise weekly reports.',
    context: 'Stated user preference',
  });
  assert.notEqual(result.isError, true, result.output[0].text);
  const parsed = JSON.parse(result.output[0].text);
  assert.equal(parsed.ok, true);
  const sharedBankId = hindsightBankId(deviceId, 'bot-retain', { kind: 'shared' });
  assert.equal(parsed.details.bankId, sharedBankId);
});
