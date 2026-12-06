import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import timers from 'node:timers/promises';

import { openHost } from '../../host-core/host.js';
import { applyAgentProfile, getPrimaryConversation } from '../../host-core/runtime-docs.js';
import { createBotSessionRuntime } from '../../host-core/runtime-bot-session.js';
import { createWorkContextRuntime } from '../../host-core/runtime-work-contexts.js';
import { createWorkDecisionRuntime } from '../../host-core/runtime-work-decisions.js';
import { createTurnAdmission } from '../../host-core/runtime-turns.js';
import { createCommunicationTools } from '../../host-core/communication-tools.js';
import { openCenterStore } from '../../center-server/data/index.js';

import { BACKGROUND_CONTEXT as context } from '../../host-core/node_modules/@earendil-works/chord/dist/context/index.js';
import { createModels } from '../../host-core/node_modules/@earendil-works/pi-ai/dist/models.js';
import { createAssistantMessageEventStream } from '../../host-core/node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js';
import {
  Harness,
  createRegistry,
  defineExtension,
  hook,
  GenerationTask,
} from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';
import { openNodeSqliteStorage } from '../../host-core/node_modules/@earendil-works/pi-durable/dist/storage/sqlite/node.js';

function createMockModels(handler) {
  const models = createModels();
  const modelDef = {
    id: 'mock-chat',
    name: 'Mock Chat',
    provider: 'mock',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:0',
    contextWindow: 128_000,
    maxTokens: 4_096,
    input: ['text'],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const makeStream = (model, reqContext) => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(async () => {
      try {
        const blocks = await handler(reqContext, model);
        const hasToolCall = blocks.some((b) => b.type === 'toolCall');
        stream.push({
          type: 'done',
          reason: hasToolCall ? 'toolUse' : 'stop',
          message: {
            role: 'assistant',
            content: blocks,
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 10,
              output: 10,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 20,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: hasToolCall ? 'toolUse' : 'stop',
            timestamp: Date.now(),
          },
        });
      } catch (err) {
        stream.push({
          type: 'error',
          reason: 'error',
          error: {
            role: 'assistant',
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: 'error',
            errorMessage: err instanceof Error ? err.message : String(err),
            timestamp: Date.now(),
          },
        });
      }
    });
    return stream;
  };
  models.setProvider({
    id: 'mock',
    name: 'Mock Provider',
    auth: {
      apiKey: {
        resolve: async () => ({ auth: { apiKey: 'mock-key' }, source: 'mock' }),
      },
    },
    getModels: () => [modelDef],
    stream: makeStream,
    streamSimple: makeStream,
  });
  return models;
}

async function waitUntil(predicate, { timeoutMs = 8_000, intervalMs = 30, label = 'condition', onTimeout } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const debug = onTimeout ? await Promise.resolve(onTimeout()).catch((e) => String(e)) : '';
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}${debug ? `\nDebug: ${JSON.stringify(debug)}` : ''}`);
}

async function openTestWorkEnv(t, { modelHandler, turnGateFn = null } = {}) {
  const rootDir = mkdtempSync(join(tmpdir(), 'pibot-archived-dm-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const host = openHost({ dataRoot: join(rootDir, 'host-data') });
  const senderBot = host.createBot({
    requestId: 'create-sender',
    role: 'Win主助手',
    description: '派单总控',
    modelRef: 'mock/mock-chat',
    makePrimary: true,
  });
  const researchBot = host.createBot({
    requestId: 'create-research',
    role: '调研助手',
    description: '调研与检索',
    modelRef: 'mock/mock-chat',
  });
  const opsBot = host.createBot({
    requestId: 'create-ops',
    role: 'linux运维助手',
    description: 'Linux 运维',
    modelRef: 'mock/mock-chat',
  });

  const models = createMockModels(modelHandler);
  const registry = createRegistry();
  let harness = null;
  let workContexts = null;
  let sessions = null;
  let decisions = null;
  let coreExtensions = [];

  const makeProfile = (bot) => ({
    instructions: `You are ${bot.role}.`,
    thinkingLevel: 'off',
    removeTools: [],
    selectedExtensions: coreExtensions,
    codemodeOnly: false,
  });

  sessions = createBotSessionRuntime({
    host,
    getHarness: () => harness,
    getMessageLog: () => workContexts.getMessageLog(),
    context,
    getPrimary: async (bot) => {
      const profile = makeProfile(bot);
      const conversation = await getPrimaryConversation(
        harness,
        bot,
        {
          create: true,
          defaultModel: 'mock/mock-chat',
          thinkingLevel: profile.thinkingLevel,
          instructions: profile.instructions,
          removeTools: profile.removeTools,
          selectedExtensions: profile.selectedExtensions,
          codemodeOnly: profile.codemodeOnly,
        },
        context,
      );
      await applyAgentProfile(harness, conversation.id, profile, context);
      return conversation;
    },
  });

  const botQueues = new Map();
  const admitBot = (botId, fn) => {
    const prev = botQueues.get(botId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    botQueues.set(botId, next.catch(() => {}));
    return next;
  };

  decisions = createWorkDecisionRuntime({
    sessions,
    host,
    getHarness: () => harness,
    getWorkContexts: () => workContexts,
    models,
    defaultModel: 'mock/mock-chat',
    context,
    admitBot,
    getProfile: (botId) => makeProfile(host.getBot(botId) ?? { role: 'Assistant' }),
  });

  if (turnGateFn) {
    decisions.setTurnGate(
      (binding, bot, input) => turnGateFn({ binding, bot, input, harness }),
      null,
      async (botId) => {
        const bot = host.getBot(botId);
        return Boolean(bot && !bot.archivedAt);
      },
    );
  }

  registry.install(
    defineExtension({
      name: 'host.communication',
      tools: createCommunicationTools({
        host,
        getHarness: () => harness,
        getMessageLog: () => workContexts.getMessageLog(),
        publishWork: decisions.publishWork,
        passWork: decisions.passWork,
        collaboration: null,
        sessions,
      }),
    }),
  );
  registry.install(
    defineExtension({
      name: 'host.session-hooks',
      hooks: [
        hook(GenerationTask, {
          async beforeRequest(req, api, ctx) {
            const out = await sessions.beforeRequest(req, api, ctx);
            await decisions.beforeRequest(out, api, ctx);
            return out;
          },
        }),
      ],
    }),
  );
  coreExtensions = registry.snapshot().installed();

  const storage = await openNodeSqliteStorage(join(rootDir, 'durable.sqlite'));
  harness = await Harness.open(
    storage,
    { registry, models, settings: { extensions: coreExtensions } },
    context,
  );
  workContexts = createWorkContextRuntime({
    host,
    harness,
    context,
    sessions,
    getProfile: () => ({ instructions: 'Work coord', removeTools: [], selectedExtensions: coreExtensions }),
  });

  await harness.resume(context);
  decisions.resume();

  return {
    rootDir,
    host,
    senderBot,
    researchBot,
    opsBot,
    harness,
    workContexts,
    sessions,
    decisions,
    log: workContexts.getMessageLog(),
    async close() {
      await decisions.close().catch(() => {});
      await workContexts.close();
      await harness.close(context);
      host.close();
    },
  };
}

test('Center BOT_ARCHIVED during turn admission settles only that DM request with failure reply and keeps peer Bots on the same Host running', async (t) => {
  let callSeq = 0;
  const opsReplies = [];

  const env = await openTestWorkEnv(t, {
    modelHandler: async (reqContext) => {
      callSeq += 1;
      const messages = reqContext?.messages ?? [];
      const fullSerialized = JSON.stringify(reqContext ?? {});
      const lastIsToolResult = messages[messages.length - 1]?.role === 'toolResult';
      if (fullSerialized.includes('You are linux运维助手.')) {
        if (!lastIsToolResult) {
          opsReplies.push(callSeq);
          return [{
            type: 'toolCall',
            id: `ops_reply_${callSeq}`,
            name: 'send_to',
            arguments: { text: 'Linux 运维状态正常，磁盘和容器均健康。' },
          }];
        }
        return [{ type: 'text', text: '已回复 Win主助手。' }];
      }
      return [{ type: 'text', text: 'ok' }];
    },
    turnGateFn: async ({ binding, bot, input, harness }) => {
      // Simulate Center rejecting an archived Bot with HTTP 409 / BOT_ARCHIVED even when Host has not synced archivedAt yet.
      if (bot.botId === env.researchBot.botId) {
        throw Object.assign(new Error('Bot is archived'), { code: 'BOT_ARCHIVED', status: 409 });
      }
      const primary = await getPrimaryConversation(harness, bot, {}, context);
      return primary.submit(input, context);
    },
  });

  try {
    const { host, log, senderBot, researchBot, opsBot, decisions } = env;
    const researchDm = log.createScope({
      requestId: 'dm-research',
      kind: 'dm',
      members: [
        { deviceId: host.deviceId, botId: senderBot.botId },
        { deviceId: host.deviceId, botId: researchBot.botId },
      ],
    }).scope.scopeId;
    const opsDm = log.createScope({
      requestId: 'dm-ops',
      kind: 'dm',
      members: [
        { deviceId: host.deviceId, botId: senderBot.botId },
        { deviceId: host.deviceId, botId: opsBot.botId },
      ],
    }).scope.scopeId;

    log.publish({
      messageId: 'req-research-157',
      scopeId: researchDm,
      author: { kind: 'bot', botId: senderBot.botId },
      category: 'request',
      text: '请帮我调研一下这个方案',
      replyTo: null,
    });
    log.publish({
      messageId: 'req-ops-158',
      scopeId: opsDm,
      author: { kind: 'bot', botId: senderBot.botId },
      category: 'request',
      text: '请检查 Linux 宿主机健康状态',
      replyTo: null,
    });
    decisions.nudge();

    await waitUntil(async () => {
      const researchHistory = log.history(researchDm, { order: 'ascending', limit: 20 }).items;
      const opsHistory = log.history(opsDm, { order: 'ascending', limit: 20 }).items;
      const hasFailureReceipt = researchHistory.some(
        (item) => item.message.category === 'reply' &&
          item.message.replyTo === 'req-research-157' &&
          item.message.text.includes('BOT_ARCHIVED'),
      );
      const hasOpsReply = opsHistory.some(
        (item) => item.message.category === 'reply' &&
          item.message.replyTo === 'req-ops-158' &&
          item.message.text.includes('Linux 运维状态正常'),
      );
      return hasFailureReceipt && hasOpsReply;
    }, {
      label: 'archived DM failure receipt and peer ops Bot normal reply',
      onTimeout: async () => ({
        researchHistory: log.history(researchDm, { order: 'ascending', limit: 20 }).items.map((i) => i.message),
        opsHistory: log.history(opsDm, { order: 'ascending', limit: 20 }).items.map((i) => i.message),
        researchAct: await decisions.getWorkActivity(researchBot.botId, researchDm).catch((e) => e.message),
        opsAct: await decisions.getWorkActivity(opsBot.botId, opsDm).catch((e) => e.message),
      }),
    });

    const researchAct = await decisions.getWorkActivity(researchBot.botId, researchDm);
    assert.equal(researchAct.pending, null);
    assert.equal(researchAct.lastDecision?.outcome, 'failed');
    assert.equal(researchAct.lastError?.code, 'BOT_ARCHIVED');
    assert.equal(opsReplies.length, 1);
  } finally {
    await env.close();
  }
});

test('locally archived Bot settles DM with BOT_ARCHIVED without calling Center/model, stays silent in rooms, and does not resurrect rejected DMs after unarchive', async (t) => {
  let callSeq = 0;
  let researchAdmissionCalls = 0;
  let researchModelCalls = 0;

  const env = await openTestWorkEnv(t, {
    modelHandler: async (reqContext) => {
      callSeq += 1;
      const messages = reqContext?.messages ?? [];
      const fullSerialized = JSON.stringify(reqContext ?? {});
      const lastIsToolResult = messages[messages.length - 1]?.role === 'toolResult';
      if (fullSerialized.includes('You are 调研助手.')) {
        researchModelCalls += 1;
        if (!lastIsToolResult) {
          return [{
            type: 'toolCall',
            id: `research_reply_${callSeq}`,
            name: 'send_to',
            arguments: { text: '解除归档后的新调研结果。' },
          }];
        }
        return [{ type: 'text', text: '完成。' }];
      }
      if (fullSerialized.includes('You are linux运维助手.')) {
        if (!lastIsToolResult) {
          return [{
            type: 'toolCall',
            id: `ops_reply_${callSeq}`,
            name: 'send_to',
            arguments: { text: '运维助手已响应。' },
          }];
        }
        return [{ type: 'text', text: '完成。' }];
      }
      return [{ type: 'text', text: 'ok' }];
    },
    turnGateFn: async ({ bot, input, harness }) => {
      if (bot.botId === env.researchBot.botId) researchAdmissionCalls += 1;
      const primary = await getPrimaryConversation(harness, bot, {}, context);
      return primary.submit(input, context);
    },
  });

  try {
    const { host, log, senderBot, researchBot, opsBot, decisions } = env;
    host.archiveBot({ botId: researchBot.botId });

    const researchDm = log.createScope({
      requestId: 'dm-research-local',
      kind: 'dm',
      members: [
        { deviceId: host.deviceId, botId: senderBot.botId },
        { deviceId: host.deviceId, botId: researchBot.botId },
      ],
    }).scope.scopeId;
    const roomScope = log.createScope({
      requestId: 'room-shared',
      kind: 'room',
      title: '运维联调群',
      members: [
        { deviceId: host.deviceId, botId: researchBot.botId },
        { deviceId: host.deviceId, botId: opsBot.botId },
      ],
    }).scope.scopeId;

    log.publish({
      messageId: 'req-archived-dm-1',
      scopeId: researchDm,
      author: { kind: 'bot', botId: senderBot.botId },
      category: 'request',
      text: '归档期间误发的私信',
      replyTo: null,
    });
    log.publish({
      messageId: 'room-user-1',
      scopeId: roomScope,
      author: { kind: 'user' },
      category: 'public',
      text: '群里谁在线？',
      replyTo: null,
    });
    decisions.nudge();

    await waitUntil(async () => {
      const dmItems = log.history(researchDm, { order: 'ascending', limit: 20 }).items;
      const roomItems = log.history(roomScope, { order: 'ascending', limit: 20 }).items;
      return dmItems.some((i) => i.message.replyTo === 'req-archived-dm-1' && i.message.text.includes('BOT_ARCHIVED')) &&
        roomItems.some((i) => i.message.author?.botId === opsBot.botId && i.message.text.includes('运维助手已响应'));
    }, { label: 'locally archived DM rejection and room active Bot reply' });

    // Archived Bot never called Center/turnGate or model, and never spammed failure notices into the room.
    assert.equal(researchAdmissionCalls, 0);
    assert.equal(researchModelCalls, 0);
    const roomItems = log.history(roomScope, { order: 'ascending', limit: 20 }).items;
    assert.equal(roomItems.some((i) => i.message.author?.botId === researchBot.botId), false);
    const dmItemsBeforeUnarchive = log.history(researchDm, { order: 'ascending', limit: 20 }).items;
    assert.equal(dmItemsBeforeUnarchive.length, 2);

    // Unarchiving must NOT resurrect the previously settled DM request, while accepting a fresh DM request.
    host.unarchiveBot({ botId: researchBot.botId });
    decisions.nudge();
    await new Promise((r) => setTimeout(r, 150));
    const dmItemsAfterUnarchive = log.history(researchDm, { order: 'ascending', limit: 20 }).items;
    assert.equal(dmItemsAfterUnarchive.length, 2);

    log.publish({
      messageId: 'req-after-unarchive-2',
      scopeId: researchDm,
      author: { kind: 'bot', botId: senderBot.botId },
      category: 'request',
      text: '解除归档后的正式任务',
      replyTo: null,
    });
    decisions.nudge();

    await waitUntil(async () => {
      const dmItems = log.history(researchDm, { order: 'ascending', limit: 20 }).items;
      return dmItems.some(
        (i) => i.message.replyTo === 'req-after-unarchive-2' &&
          i.message.text.includes('解除归档后的新调研结果'),
      );
    }, { label: 'unarchived Bot handles new DM request normally' });

    const finalDmItems = log.history(researchDm, { order: 'ascending', limit: 20 }).items;
    assert.equal(finalDmItems.filter((i) => i.message.replyTo === 'req-archived-dm-1').length, 1);
    assert.equal(finalDmItems.filter((i) => i.message.replyTo === 'req-after-unarchive-2').length, 1);
  } finally {
    await env.close();
  }
});

test('a transient DM admission failure resumes the same request and a lost submission receipt does not duplicate its reply', async (t) => {
  const attempts = [];
  const env = await openTestWorkEnv(t, {
    modelHandler: async ({ messages }) => messages.at(-1)?.role === 'toolResult'
      ? [{ type: 'text', text: '已回复。' }]
      : [{ type: 'toolCall', id: 'ops_reply', name: 'send_to', arguments: { text: '核查完毕。' } }],
    turnGateFn: async ({ bot, input, harness }) => {
      attempts.push(input.requestId);
      if (attempts.length === 1) throw Object.assign(new Error('busy'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
      const primary = await getPrimaryConversation(harness, bot, {}, context);
      await primary.submit(input, context);
      throw Object.assign(new Error('lost receipt'), { code: 'ECONNRESET' });
    },
  });
  try {
    const { host, log, senderBot, opsBot, decisions } = env;
    const scopeId = log.createScope({
      requestId: 'dm-recovery', kind: 'dm',
      members: [senderBot, opsBot].map(({ botId }) => ({ deviceId: host.deviceId, botId })),
    }).scope.scopeId;
    log.publish({
      messageId: 'req-recovery', scopeId, author: { kind: 'bot', botId: senderBot.botId },
      category: 'request', text: '请核查', replyTo: null,
    });
    decisions.nudge();
    await waitUntil(
      async () => (await decisions.getWorkActivity(opsBot.botId, scopeId)).lastDecision?.outcome === 'published',
      { timeoutMs: 15_000, label: 'settled original DM after recovery' },
    );
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1], attempts[0]);
    const replies = log.history(scopeId, { order: 'ascending', limit: 20 }).items.filter(({ message }) => message.replyTo === 'req-recovery');
    assert.deepEqual(replies.map(({ message }) => message.text), ['核查完毕。']);
  } finally {
    await env.close();
  }
});

test('persistent transient scan failures exhaust the retry budget; nudges do not bypass it', async (t) => {
  const env = await openTestWorkEnv(t);
  try {
    const busy = Object.assign(new Error('locked'), { code: 'SQLITE_LOCKED' });
    const scan = t.mock.method(env.log, 'listScopes', () => { throw busy; });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    env.decisions.nudge();
    for (const [attempt, waitMs] of [1000, 2000, 4000].entries()) {
      await timers.setImmediate();
      env.decisions.nudge();
      t.mock.timers.tick(waitMs - 1);
      await timers.setImmediate();
      assert.equal(scan.mock.callCount(), attempt + 1);
      t.mock.timers.tick(1);
    }
    await timers.setImmediate();
    assert.equal(scan.mock.callCount(), 4, 'one scan and three retries');
    assert.throws(() => env.decisions.resume(), { code: 'WORK_DRIVER_FAILED', cause: busy });
  } finally {
    t.mock.timers.reset();
    await env.close();
  }
});

test('a detached room scan retries automatically and closing cancels its outstanding backoff', async (t) => {
  const env = await openTestWorkEnv(t);
  try {
    env.log.createScope({
      requestId: 'room-recovery', kind: 'room', title: '运维',
      members: [env.senderBot, env.opsBot].map(({ botId }) => ({ deviceId: env.host.deviceId, botId })),
    });
    const timeout = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    const read = t.mock.method(env.log, 'getScope', () => { throw timeout; });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    env.decisions.nudge();
    await timers.setImmediate();
    assert.equal(read.mock.callCount(), 1);
    t.mock.timers.tick(1000);
    await timers.setImmediate();
    assert.equal(read.mock.callCount(), 2);
    await env.decisions.close(); // Must finish without advancing the retry clock.
    t.mock.timers.tick(10_000);
    await timers.setImmediate();
    assert.equal(read.mock.callCount(), 2);
  } finally {
    t.mock.timers.reset();
    await env.close();
  }
});

test('storage corruption still trips WORK_DRIVER_FAILED without a retry', async (t) => {
  let attempts = 0;
  const env = await openTestWorkEnv(t, {
    modelHandler: async () => [{ type: 'text', text: 'ok' }],
    turnGateFn: async () => {
      attempts++;
      throw Object.assign(new Error('SQLITE_CORRUPT'), { code: 'ERR_SQLITE_ERROR', errcode: 11 });
    },
  });

  try {
    const { host, log, senderBot, opsBot, decisions } = env;
    const opsDm = log.createScope({
      requestId: 'dm-fatal',
      kind: 'dm',
      members: [
        { deviceId: host.deviceId, botId: senderBot.botId },
        { deviceId: host.deviceId, botId: opsBot.botId },
      ],
    }).scope.scopeId;

    log.publish({
      messageId: 'req-fatal-1',
      scopeId: opsDm,
      author: { kind: 'bot', botId: senderBot.botId },
      category: 'request',
      text: '触发存储错误',
      replyTo: null,
    });
    decisions.nudge();

    await waitUntil(async () => {
      try {
        await decisions.getWorkActivity(opsBot.botId, opsDm);
        return false;
      } catch (err) {
        return err?.code === 'WORK_DRIVER_FAILED';
      }
    }, { label: 'WORK_DRIVER_FAILED on fatal storage error' });
    assert.equal(attempts, 1);
  } finally {
    await env.close();
  }
});

test('list_bots excludes archived Bots by default, marks archived Bots non-online when included, canRunWork denies archived Bots, and Center still rejects archived Bots with BOT_ARCHIVED', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'pibot-archived-dir-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));

  const host = openHost({ dataRoot: join(rootDir, 'host-data') });
  const primary = host.createBot({ requestId: 'p1', role: '主助手', modelRef: 'mock/mock-chat', makePrimary: true });
  const archived = host.createBot({ requestId: 'a1', role: '调研助手', modelRef: 'mock/mock-chat' });
  const active = host.createBot({ requestId: 'b1', role: '运维助手', modelRef: 'mock/mock-chat' });
  host.archiveBot({ botId: archived.botId });

  const storage = await openNodeSqliteStorage(join(rootDir, 'durable.sqlite'));
  const harness = await Harness.open(storage, { registry: createRegistry(), models: createMockModels(async () => []) }, context);
  const conv = await getPrimaryConversation(harness, primary, { create: true, defaultModel: 'mock/mock-chat' }, context);

  try {
    // 1. list_bots separates dispatchable active Bots from archived read-only history.
    const tools = createCommunicationTools({
      host,
      getHarness: () => harness,
      getMessageLog: () => null,
      publishWork: () => { throw new Error('unused'); },
      sessions: null,
      collaboration: {
        async listBots() {
          return {
            devices: [{ deviceId: host.deviceId, displayName: 'Linux', platform: 'linux', online: true }],
            bots: [
              { ...primary, deviceName: 'Linux', platform: 'linux', online: true },
              { ...active, deviceName: 'Linux', platform: 'linux', online: true },
              { ...host.getBot(archived.botId), deviceName: 'Linux', platform: 'linux', online: true },
            ],
            errors: [],
          };
        },
      },
    });
    const listBotsTool = tools.find((item) => item.name === 'list_bots');
    assert.ok(listBotsTool);

    const defaultOut = JSON.parse((await listBotsTool.execute({}, { conversationId: conv.id }, context)).output[0].text);
    const defaultBots = defaultOut.items.filter((i) => i.type === 'bot').map((i) => i.bot);
    assert.deepEqual(defaultBots.map((b) => b.botId), [primary.botId, active.botId]);
    assert.equal(defaultBots.every((b) => b.online === true), true);

    const allOut = JSON.parse((await listBotsTool.execute({ includeArchived: true }, { conversationId: conv.id }, context)).output[0].text);
    const allBots = allOut.items.filter((i) => i.type === 'bot').map((i) => i.bot);
    const archivedItem = allBots.find((b) => b.botId === archived.botId);
    assert.ok(archivedItem);
    assert.ok(archivedItem.archivedAt);
    assert.equal(archivedItem.online, false);
    assert.equal(allOut.items.find((i) => i.type === 'device')?.device?.online, true);

    // 2. Turn admission gate denies work grants for archived Bots.
    const turns = createTurnAdmission({
      host,
      getHarness: () => harness,
      models: createModels(),
      plugins: { hasActiveExecutions: () => false },
      context,
      canAdmit: () => true,
      admitBot: (_botId, fn) => fn(),
      getEpoch: () => 0,
      centerRuntime: {},
      applySnapshot: async () => {},
      applyCapabilities: async () => {},
      profileFor: () => ({}),
      getBotModels: () => ({}),
      initializeBot: async () => {},
      live: null,
      attachments: null,
      sessions: null,
    });
    assert.equal(await turns.canRunWork(archived.botId), false);
    assert.equal(await turns.canRunWork(active.botId), true);
    turns.close();

    // 3. Center store archive check remains strictly enforced.
    const centerStore = openCenterStore({
      dataRoot: join(rootDir, 'center-data'),
      encryptionKey: Buffer.alloc(32, 7),
    });
    try {
      centerStore.replaceDeviceBots(host.deviceId, [
        { deviceId: host.deviceId, botId: active.botId, name: active.role, archivedAt: null },
        { deviceId: host.deviceId, botId: archived.botId, name: archived.role, archivedAt: host.getBot(archived.botId).archivedAt },
      ]);
      assert.throws(
        () => centerStore.getBotTurnContext(host.deviceId, archived.botId),
        (err) => err?.code === 'BOT_ARCHIVED',
      );
      assert.ok(centerStore.getBotTurnContext(host.deviceId, active.botId));
    } finally {
      centerStore.close();
    }
  } finally {
    await harness.close(context);
    host.close();
  }
});
