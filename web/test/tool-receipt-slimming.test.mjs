import assert from 'node:assert/strict';
import test from 'node:test';
import { defineTool } from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';
import { createPlugin as createTasksPlugin } from '../../plugins/tasks/entry.js';
import { createTodoTool } from '../../plugins/todo/todo-tool.js';
import { createCommunicationTools } from '../../host-core/communication-tools.js';
import { createCollaborationService } from '../../host-core/collaboration-service.js';
import { PrimaryIndex } from '../../host-core/runtime-docs.js';

test('global task.update_step returns compact single-step receipt without re-listing all steps while preserving UI details', async () => {
  const snapshot = {
    id: 'task-slim-1',
    title: 'Multi-step rollout',
    status: 'working',
    revision: 3,
    coordinatorDeviceId: 'dev-1',
    coordinatorBotId: 'bot-1',
    steps: [
      { id: 'step-1', text: 'First step details AAAAA', status: 'done', deviceId: 'dev-1', botId: 'bot-1' },
      { id: 'step-2', text: 'Second step details BBBBB', status: 'working', deviceId: 'dev-1', botId: 'bot-1' },
      { id: 'step-3', text: 'Third step details CCCCC', status: 'todo', deviceId: 'dev-1', botId: 'bot-1' },
      { id: 'step-4', text: 'Fourth step details DDDDD', status: 'todo', deviceId: 'dev-1', botId: 'bot-1' },
    ],
  };

  let lastDetails = null;
  const plugin = createTasksPlugin({
    installationId: 'inst-tasks',
    host: {
      sdk: { defineTool, section: () => ({ key: 'tasks', render: () => undefined }) },
      assertCapabilityAllowed() {},
      tasks: {
        listDirectoryBots: () => [],
        getActiveForBot: () => [],
        async invoke(_botId, payload) {
          if (payload.action === 'get') return { task: snapshot };
          return {
            task: {
              ...snapshot,
              revision: snapshot.revision + 1,
              steps: snapshot.steps.map((s) =>
                s.id === 'step-2' ? { ...s, status: 'done', resultSummary: 'Done B' } : s,
              ),
            },
          };
        },
      },
    },
  });

  try {
    const bot = await plugin.forBot({ deviceId: 'dev-1', botId: 'bot-1' });
    const tool = bot.durableContributions.tools[0];
    const result = await tool.execute(
      { action: 'update_step', taskId: 'task-slim-1', stepId: 'step-2', status: 'done', resultSummary: 'Done B' },
      {
        conversationId: 1,
        taskId: 1,
        async details(d) {
          lastDetails = d;
        },
      },
      {},
    );
    assert.equal(result.isError, undefined);
    const text = result.output[0].text;
    assert.match(text, /taskId: task-slim-1/);
    assert.match(text, /进度=2\/4/);
    assert.match(text, /已更新步骤: \[done\] step-2: Second step details BBBBB/);
    // Must not re-list unrelated steps
    assert.doesNotMatch(text, /First step details AAAAA/);
    assert.doesNotMatch(text, /Third step details CCCCC/);
    assert.doesNotMatch(text, /Fourth step details DDDDD/);
    // UI card details stay intact
    assert.equal(lastDetails?.presentation?.kind, 'task');
    assert.equal(lastDetails?.presentation?.stepCount?.done, 2);
    assert.equal(lastDetails?.presentation?.stepCount?.total, 4);
  } finally {
    await plugin.close();
  }
});

test('todo writes return compact receipt without repeating full task list, while list still returns all tasks and UI details', async () => {
  const Todos = { kind: 'todo' };
  const doc = { nextId: 1, tasks: [] };
  const emittedDetails = [];

  const api = {
    conversationId: 42,
    async snapshot() {
      return structuredClone(doc);
    },
    async commit(fn) {
      return fn({
        async doc() {
          return doc;
        },
      });
    },
    async details(d) {
      emittedDetails.push(d);
    },
  };

  const todoTool = createTodoTool({ defineTool, installationId: 'inst-todo', Todos });

  const c1 = await todoTool.execute({ action: 'create', subject: 'Item one' }, api, {});
  const p1 = JSON.parse(c1.output[0].text);
  assert.equal(p1.status, 'ok');
  assert.equal(p1.action, 'create');
  assert.equal(p1.task.subject, 'Item one');
  assert.equal(p1.total, 1);
  assert.equal(Object.hasOwn(p1, 'tasks'), false);
  assert.equal(emittedDetails.at(-1).presentation.tasks.length, 1);

  const c2 = await todoTool.execute({ action: 'create', subject: 'Item two' }, api, {});
  const p2 = JSON.parse(c2.output[0].text);
  assert.equal(p2.total, 2);
  assert.equal(Object.hasOwn(p2, 'tasks'), false);

  const u1 = await todoTool.execute({ action: 'update', id: 1, status: 'in_progress' }, api, {});
  const pu1 = JSON.parse(u1.output[0].text);
  assert.equal(pu1.in_progress, 1);
  assert.equal(pu1.pending, 1);
  assert.equal(Object.hasOwn(pu1, 'tasks'), false);

  const listed = await todoTool.execute({ action: 'list' }, api, {});
  const pl = JSON.parse(listed.output[0].text);
  assert.equal(pl.tasks.length, 2);
  assert.equal(pl.tasks[0].subject, 'Item one');
  assert.equal(pl.tasks[1].subject, 'Item two');

  const cleared = await todoTool.execute({ action: 'clear' }, api, {});
  const pc = JSON.parse(cleared.output[0].text);
  assert.equal(pc.cleared, 2);
  assert.equal(pc.total, 0);
  assert.equal(Object.hasOwn(pc, 'tasks'), false);
});

test('get_bot_model omits model catalog by default and includes it on includeCatalog=true; set_bot_soul omits echoed text', async () => {
  let catalogLookups = 0;
  const host = {
    deviceId: 'dev-1',
    getBot: () => ({ botId: 'bot-1', primaryConversationId: 'conv-1' }),
    listBots: () => [{ deviceId: 'dev-1', botId: 'bot-1', primaryConversationId: 'conv-1' }],
    getBotSoul: () => ({ botId: 'bot-1', path: 'bots/bot-1/SOUL.md', revision: 'a'.repeat(64), text: 'old soul' }),
    setBotSoul: (_botId, input) => ({
      botId: 'bot-1',
      path: 'bots/bot-1/SOUL.md',
      revision: 'b'.repeat(64),
      text: input.text,
      status: 'applied',
    }),
  };

  const collaboration = createCollaborationService({
    host,
    getClient: () => null,
    getCenterClient: () => ({
      async botModelGet() {
        return {
          global: { modelRef: 'openai/gpt-5' },
          overrides: {},
          effective: { modelRef: 'openai/gpt-5' },
          revision: 2,
        };
      },
    }),
    getLocalRuntime: () => ({
      async getModelCatalog() {
        catalogLookups += 1;
        return { models: [{ id: 'gpt-5', provider: 'openai' }, { id: 'claude-4', provider: 'anthropic' }] };
      },
      getBotSoul: (botId) => host.getBotSoul(botId),
      setBotSoul: (botId, input) => host.setBotSoul(botId, input),
    }),
  });

  const fakeHarness = {
    async snapshot(doc) {
      if (doc === PrimaryIndex) return { byPrimary: { 'conv-1': 10 } };
      return null;
    },
  };

  const tools = createCommunicationTools({
    host,
    getHarness: () => fakeHarness,
    getMessageLog: () => null,
    publishWork: async () => {},
    passWork: async () => {},
    collaboration,
  });

  const getBotModelTool = tools.find((t) => t.name === 'get_bot_model');
  const setBotSoulTool = tools.find((t) => t.name === 'set_bot_soul');

  const modelDefault = await getBotModelTool.execute({ deviceId: 'dev-1', botId: 'bot-1' }, { conversationId: 10 }, {});
  const modelDefaultParsed = JSON.parse(modelDefault.output[0].text);
  assert.equal(modelDefaultParsed.revision, 2);
  assert.equal(Object.hasOwn(modelDefaultParsed, 'availableModels'), false);
  assert.equal(catalogLookups, 0);

  const modelWithCatalog = await getBotModelTool.execute(
    { deviceId: 'dev-1', botId: 'bot-1', includeCatalog: true },
    { conversationId: 10 },
    {},
  );
  const modelWithCatalogParsed = JSON.parse(modelWithCatalog.output[0].text);
  assert.equal(modelWithCatalogParsed.availableModels.length, 2);
  assert.equal(catalogLookups, 1);

  const longSoul = '# Persona\n' + '详细规则说明。'.repeat(200);
  const soulRes = await setBotSoulTool.execute(
    { deviceId: 'dev-1', botId: 'bot-1', text: longSoul, expectedRevision: 'a'.repeat(64) },
    { conversationId: 10 },
    {},
  );
  const soulParsed = JSON.parse(soulRes.output[0].text);
  assert.equal(soulParsed.revision, 'b'.repeat(64));
  assert.equal(soulParsed.status, 'applied');
  assert.equal(Object.hasOwn(soulParsed, 'text'), false);
});
