import assert from 'node:assert/strict';
import test from 'node:test';
import { projectTaskContext, TASK_CONTEXT_MAX_CHARS, TASK_CONTEXT_LIMITS } from '../../plugins/tasks/context-projection.js';
import { createPlugin } from '../../plugins/tasks/entry.js';

const identity = { deviceId: 'device-self', botId: 'bot-self' };
const step = (index, patch = {}) => ({
  id: `step-${String(index).padStart(3, '0')}`, text: `步骤 ${index}`, status: 'todo',
  deviceId: identity.deviceId, botId: identity.botId, updatedAt: index, ...patch,
});
const task = (index, patch = {}) => ({
  id: `task-${String(index).padStart(3, '0')}`, title: `任务 ${index}`, status: 'working', revision: 2,
  coordinatorDeviceId: identity.deviceId, coordinatorBotId: identity.botId,
  summary: '', requirement: '', pendingPrompt: null, adoption: null,
  updatedAt: index, steps: [step(index)], ...patch,
});
const bot = (index, patch = {}) => ({
  deviceId: `device-${index}`, botId: `bot-${index}`, name: `Bot ${index}`,
  description: `职责 ${index}`, online: true, capabilities: ['read', 'write'], ...patch,
});

function freeze(value) {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

test('task projection bounds large multilingual inputs without dropping gates or splitting Unicode', () => {
  const long = '中文😀🧭'.repeat(2_000) + '\ud800';
  const activeTasks = Array.from({ length: 100 }, (_, index) => task(index, {
    title: long, summary: long, requirement: long,
    pendingPrompt: { kind: 'plan', text: long, options: Array(8).fill(long) },
    adoption: { phase: 'needs_scope', changeText: long, scopeDesc: long },
    steps: Array.from({ length: 100 }, (_, n) => step(n, {
      text: long, resultSummary: long, dependsOnStepIds: Array.from({ length: 32 }, (_, dep) => `dependency-${dep}`),
    })),
  }));
  const output = projectTaskContext({ ...identity, activeTasks,
    directoryBots: Array.from({ length: 100 }, (_, index) => bot(index, { name: long, description: long, capabilities: Array(40).fill(long) })),
    executionContext: { taskId: 'task-099', stepId: 'step-050' },
  });
  assert.ok(output.length <= TASK_CONTEXT_MAX_CHARS);
  assert.equal(output, output.toWellFormed());
  assert.match(output, /本轮可信焦点：taskId=task-099；stepId=step-050/);
  assert.match(output, /计划待用户确认，尚未获批/);
  assert.match(output, /需求范围待用户选择/);
  assert.match(output, /未完成有效步骤=100/);
  assert.match(output, /本轮步骤：\n {2}- stepId=step-050/);
  assert.match(output, /近期结果 stepId=step-099/);
  assert.match(output, /省略 \d+/);
  assert.match(output, /普通执行 Bot 仅可用 `update_step`/);
  assert.match(output, /调用 `complete`（或执行 Bot 完成自身步骤）后，务必在当前对话正文中直接输出面向用户的最终结论，严禁只调工具而不回复正文/);
  assert.match(output, /切勿重复调用 `propose_plan` 要求重新确认/);
  assert.match(output, /未确认前，用户的普通聊天回复不代表批准开工/);
  assert.ok(output.endsWith('Center 的权限、待确认状态与版本校验仍是依据。'));
});

test('missing trusted focus does not select another task or infer authority from the role hint', () => {
  const output = projectTaskContext({ ...identity, activeTasks: [task(1, { coordinatorBotId: 'someone-else' })],
    executionContext: { taskId: 'not-cached', stepId: 'missing-step', role: 'coordinator' },
  });
  assert.match(output, /焦点任务不在当前缓存中/);
  assert.match(output, /不得视为已完成、已批准或改用其他任务/);
  assert.match(output, /我是执行者\/关联者/);
  assert.doesNotMatch(output, /我是协调人/);
  assert.match(output, /关联任务摘要 1\/1/);
});

test('missing focused step is explicit and full unfinished count survives step omission', () => {
  const active = task(1, { steps: Array.from({ length: 30 }, (_, index) => step(index)) });
  const output = projectTaskContext({ ...identity, activeTasks: [active], executionContext: { taskId: active.id, stepId: 'not-cached' } });
  assert.match(output, /指定步骤不在当前缓存中/);
  assert.match(output, /未完成有效步骤=30/);
  assert.match(output, new RegExp(`展示步骤 ${TASK_CONTEXT_LIMITS.focusSteps}/30，省略 ${30 - TASK_CONTEXT_LIMITS.focusSteps}`));
});

test('without a trusted focus, only bounded task summaries are included', () => {
  const activeTasks = Array.from({ length: 30 }, (_, index) => task(index, {
    summary: '不可全量注入摘要', steps: [step(index, { text: '不可全量注入步骤', resultSummary: '不可全量注入结果' })],
  }));
  const output = projectTaskContext({ ...identity, activeTasks });
  assert.match(output, /本轮没有可信任务焦点/);
  assert.doesNotMatch(output, /不可全量注入/);
  assert.ok((output.match(/^- taskId=/gm) ?? []).length <= TASK_CONTEXT_LIMITS.otherTasks);
  assert.match(output, /关联任务摘要 \d+\/30，省略 \d+/);
});

test('focus, dependencies and recent results precede unrelated work', () => {
  const current = task(1, { steps: [
    step(1, { dependsOnStepIds: ['step-010'] }),
    step(2, { status: 'working' }),
    step(10, { botId: 'peer', status: 'blocked', resultSummary: '最近的明确结果', updatedAt: 1_000 }),
    ...Array.from({ length: 20 }, (_, index) => step(index + 20)),
  ] });
  const output = projectTaskContext({ ...identity, activeTasks: [task(2), current],
    executionContext: { taskId: current.id, stepId: 'step-001' },
  });
  assert.ok(output.indexOf('本轮可信焦点') < output.indexOf('其他关联任务摘要'));
  assert.ok(output.indexOf('本轮步骤') < output.indexOf('近期结果'));
  assert.ok(output.indexOf('  - stepId=step-010') < output.indexOf('  - stepId=step-002'));
  assert.match(output, /近期结果 stepId=step-010 \[blocked\]：最近的明确结果/);
});

test('projection is deterministic across source order and never mutates task facts', () => {
  const current = task(1, { steps: [step(5), step(2), step(1)], pendingPrompt: { kind: 'question', text: '需要选择', options: ['甲', '乙'] } });
  const input = freeze({ ...identity, activeTasks: [task(3), current, task(2)], directoryBots: [bot(3), bot(1), bot(2)], executionContext: { taskId: current.id, stepId: 'step-002' } });
  const before = JSON.stringify(input);
  const output = projectTaskContext(input);
  assert.equal(JSON.stringify(input), before);
  const reversed = { ...input, activeTasks: [...input.activeTasks].reverse().map((value) => ({ ...value, steps: [...value.steps].reverse() })), directoryBots: [...input.directoryBots].reverse() };
  assert.equal(projectTaskContext(reversed), output);
});

test('directory is capped and keeps self and focused task participants first', () => {
  const current = task(1, { coordinatorDeviceId: 'device-coordinator', coordinatorBotId: 'bot-coordinator',
    steps: [step(1, { deviceId: 'device-peer', botId: 'bot-peer' })] });
  const directoryBots = [
    ...Array.from({ length: 20 }, (_, index) => bot(index)),
    bot('peer'), bot('coordinator'), bot('self', { ...identity, name: '我' }),
  ];
  const output = projectTaskContext({ ...identity, activeTasks: [current], directoryBots, executionContext: { taskId: current.id } });
  const directory = output.slice(output.indexOf('团队 Bot 目录摘要'));
  assert.ok(directory.indexOf('botId=bot-self') < directory.indexOf('botId=bot-coordinator'));
  assert.ok(directory.indexOf('botId=bot-coordinator') < directory.indexOf('botId=bot-peer'));
  assert.ok((directory.match(/^-.+\(deviceId=/gm) ?? []).length <= TASK_CONTEXT_LIMITS.directoryBots);
  assert.match(directory, /目录展示 \d+\/23，省略 \d+/);
  assert.match(directory, /不按摘要顺序或关键词自动路由/);
});

test('summary rows retain pending gates even when titles consume their field budget', () => {
  const activeTasks = Array.from({ length: 50 }, (_, index) => task(index, {
    title: '很长的任务标题'.repeat(1_000), pendingPrompt: { kind: 'plan', text: '确认计划' },
  }));
  const output = projectTaskContext({ ...identity, activeTasks });
  const rows = output.match(/^- taskId=/gm) ?? [];
  assert.ok(rows.length > 0);
  assert.equal((output.match(/计划待用户确认，尚未获批/g) ?? []).length, rows.length);
});

function pluginHost(tasks) {
  return { tasks, sdk: { defineTool: (definition) => definition, section: (name, render) => ({ name, render }) }, assertCapabilityAllowed() {} };
}

test('plugin reads the Host focus, ignores forged section input, and supports the old facade', async () => {
  const calls = [];
  const shared = { getActiveForBot: () => [task(1), task(2)], listDirectoryBots: () => [] };
  const plugin = createPlugin({ installationId: 'tasks', host: pluginHost({ ...shared,
    getExecutionContext: (botId, conversationId) => { calls.push({ botId, conversationId }); return { taskId: 'task-002' }; },
  }) });
  const instance = await plugin.forBot(identity);
  const output = await instance.durableContributions.sections[0].render({ conversationId: 42, taskId: 'task-001', executionContext: { taskId: 'task-001' } });
  assert.match(output, /本轮可信焦点：taskId=task-002/);
  assert.deepEqual(calls, [{ botId: identity.botId, conversationId: 42 }]);
  await plugin.close();

  const legacy = createPlugin({ installationId: 'tasks', host: pluginHost(shared) });
  const legacyInstance = await legacy.forBot(identity);
  const legacyOutput = await legacyInstance.durableContributions.sections[0].render({ conversationId: 42, taskId: 'task-001' });
  assert.match(legacyOutput, /本轮没有可信任务焦点/);
  await legacy.close();
});

test('task tool reminds Bots to output user-facing final replies on step completion and complete while keeping role boundaries', async () => {
  const api = { conversationId: 7, taskId: 'native-7', async details() {} };
  const partialSnapshot = task(1, {
    coordinatorDeviceId: 'device-coord',
    coordinatorBotId: 'bot-coord',
    steps: [
      step(1, { status: 'working' }),
      step(2, { deviceId: 'device-coord', botId: 'bot-coord', status: 'todo' }),
    ],
  });
  const executorPlugin = createPlugin({
    installationId: 'tasks',
    host: pluginHost({
      listDirectoryBots: () => [],
      invoke: async (_botId, payload) => {
        if (payload.action === 'get') return { task: partialSnapshot };
        return {
          task: {
            ...partialSnapshot,
            revision: partialSnapshot.revision + 1,
            steps: [
              { ...partialSnapshot.steps[0], status: 'done', resultSummary: '步骤已完成' },
              partialSnapshot.steps[1],
            ],
          },
        };
      },
    }),
  });
  const executorInstance = await executorPlugin.forBot(identity);
  const executorTool = executorInstance.durableContributions.tools[0];
  const stepDoneResult = await executorTool.execute(
    { action: 'update_step', taskId: 'task-001', stepId: 'step-001', status: 'done', resultSummary: '步骤已完成' },
    api,
    {},
  );
  assert.match(stepDoneResult.output[0].text, /本步骤已标记完成，请在当前对话回复正文中简要输出本步骤的执行结果/);
  const forbiddenComplete = await executorTool.execute(
    { action: 'complete', taskId: 'task-001', summary: '试图越权收尾' },
    api,
    {},
  );
  assert.equal(forbiddenComplete.isError, true);
  assert.match(forbiddenComplete.output[0].text, /仅任务协调人可以调用 complete/);
  await executorPlugin.close();

  const readyToComplete = task(2, {
    steps: [step(1, { status: 'done', resultSummary: '全部就绪' })],
  });
  const coordPlugin = createPlugin({
    installationId: 'tasks',
    host: pluginHost({
      listDirectoryBots: () => [],
      invoke: async (_botId, payload) => {
        if (payload.action === 'get') return { task: readyToComplete };
        return {
          task: {
            ...readyToComplete,
            revision: readyToComplete.revision + 1,
            status: 'done',
            summary: payload.summary,
          },
        };
      },
    }),
  });
  const coordInstance = await coordPlugin.forBot(identity);
  const coordTool = coordInstance.durableContributions.tools[0];
  const completedResult = await coordTool.execute(
    { action: 'complete', taskId: 'task-002', summary: '最终结论汇总' },
    api,
    {},
  );
  assert.match(completedResult.output[0].text, /任务已标记完成。请立即在当前对话回复正文中向用户清晰完整地呈现最终结论与结果/);
  await coordPlugin.close();
});

test('directory projection ignores remote bot online jitter and omits online/offline status', () => {
  const current = task(1, {
    coordinatorDeviceId: 'device-peer-a',
    coordinatorBotId: 'bot-peer-a',
    steps: [step(1, { deviceId: 'device-peer-b', botId: 'bot-peer-b' })],
  });
  const baseInput = {
    ...identity,
    activeTasks: [current, task(2)],
    executionContext: { taskId: current.id, stepId: 'step-001' },
  };
  const makeRemoteBots = (onlineMode) => [
    bot('self', { ...identity, name: '本机 Bot', online: true }),
    (() => {
      const remoteA = bot('peer-a', { deviceId: 'device-peer-a', botId: 'bot-peer-a', name: '远端协调 Bot' });
      const remoteB = bot('peer-b', { deviceId: 'device-peer-b', botId: 'bot-peer-b', name: '远端执行 Bot' });
      if (onlineMode === 'omitted') {
        delete remoteA.online;
        delete remoteB.online;
      } else {
        remoteA.online = onlineMode;
        remoteB.online = onlineMode;
      }
      return [remoteA, remoteB];
    })(),
  ].flat();

  const outOnline = projectTaskContext({ ...baseInput, directoryBots: makeRemoteBots(true) });
  const outOffline = projectTaskContext({ ...baseInput, directoryBots: makeRemoteBots(false) });
  const outUndefined = projectTaskContext({ ...baseInput, directoryBots: makeRemoteBots(undefined) });
  const outOmitted = projectTaskContext({ ...baseInput, directoryBots: makeRemoteBots('omitted') });

  const baseBytes = Buffer.from(outOnline, 'utf8');
  assert.equal(Buffer.compare(Buffer.from(outOffline, 'utf8'), baseBytes), 0);
  assert.equal(Buffer.compare(Buffer.from(outUndefined, 'utf8'), baseBytes), 0);
  assert.equal(Buffer.compare(Buffer.from(outOmitted, 'utf8'), baseBytes), 0);
  assert.equal(outOffline, outOnline);
  assert.equal(outUndefined, outOnline);
  assert.equal(outOmitted, outOnline);
  assert.doesNotMatch(outOnline, /状态=在线|状态=离线/);
  assert.match(outOnline, /远端协调 Bot/);
  assert.match(outOnline, /远端执行 Bot/);
});

test('directory projection excludes archived Bots from dispatchable team summary', () => {
  const output = projectTaskContext({
    ...identity,
    directoryBots: [
      bot('active', { deviceId: 'dev-linux', botId: 'bot-ops', name: 'linux运维助手', archivedAt: null }),
      bot('archived', { deviceId: 'dev-linux', botId: 'bot-research', name: '调研助手', archivedAt: '2026-11-29T00:00:00.000Z' }),
    ],
  });
  assert.match(output, /linux运维助手/);
  assert.doesNotMatch(output, /调研助手/);
  assert.match(output, /目录展示 1\/1/);
});

async function taskToolFixture(t, directory, current = task(1)) {
  const calls = [];
  const plugin = createPlugin({ installationId: 'tasks', host: pluginHost({
    listDirectoryBots: () => directory,
    async invoke(_botId, payload) {
      calls.push(payload);
      if (payload.action === 'list') return { tasks: [current] };
      return { task: current };
    },
  }) });
  t.after(() => plugin.close());
  const instance = await plugin.forBot(identity);
  const tool = instance.durableContributions.tools[0];
  const api = { conversationId: 7, taskId: 'native-7', async details() {} };
  return { calls, run: (args) => tool.execute(args, api, {}) };
}

const archivedAt = '2026-11-29T00:00:00.000Z';

test('assign resolves the active namesake, and restoring its peer requires disambiguation again', async (t) => {
  const active = bot('active', { name: '运维助手' });
  const peer = bot('old', { name: active.name, deviceId: identity.deviceId, archivedAt });
  const { calls, run } = await taskToolFixture(t, [peer, active]);
  const args = { action: 'assign', taskId: 'task-001', coordinatorBotId: active.name };
  const assigned = await run(args);
  assert.ok(!assigned.isError, assigned.output[0].text);
  assert.deepEqual(calls.at(-1), {
    action: 'assign', taskId: args.taskId, expectedRevision: 2,
    coordinatorDeviceId: active.deviceId, coordinatorBotId: active.botId,
  });

  peer.archivedAt = null;
  calls.length = 0;
  const ambiguous = await run(args);
  assert.equal(ambiguous.isError, true);
  assert.equal(JSON.parse(ambiguous.output[0].text).code, 'INVALID_ARGUMENT');
  assert.ok(!calls.some((payload) => payload.action === 'assign'));

  const qualified = await run({ ...args, coordinatorDeviceId: peer.deviceId, coordinatorBotId: peer.botId });
  assert.ok(!qualified.isError, qualified.output[0].text);
  assert.equal(calls.at(-1).coordinatorBotId, peer.botId);
  assert.equal(calls.at(-1).coordinatorDeviceId, peer.deviceId);
});

test('update_step skips an archived local namesake and keeps the local preference after restore', async (t) => {
  const remote = bot('remote', { name: '执行助手' });
  const local = bot('local', { deviceId: identity.deviceId, name: remote.name, archivedAt });
  const { calls, run } = await taskToolFixture(t, [local, remote]);
  const args = { action: 'update_step', taskId: 'task-001', stepId: 'step-001', botId: remote.name };
  async function expectAssignee(expected) {
    const result = await run(args);
    assert.ok(!result.isError, result.output[0].text);
    assert.deepEqual(calls.at(-1), {
      action: 'update', taskId: args.taskId, expectedRevision: 2,
      stepPatches: [{ stepId: args.stepId, deviceId: expected.deviceId, botId: expected.botId }],
    });
  }
  await expectAssignee(remote);
  local.archivedAt = null;
  await expectAssignee(local);
});

test('create infers coordinator and step devices from active entries for a shared botId', async (t) => {
  const remote = bot('remote');
  const local = bot('local', { deviceId: identity.deviceId, botId: remote.botId, archivedAt });
  const { calls, run } = await taskToolFixture(t, [local, remote]);
  const result = await run({
    action: 'create', title: '共享 ID', coordinatorBotId: remote.botId,
    steps: [{ text: '核查', botId: remote.botId }],
  });
  assert.ok(!result.isError, result.output[0].text);
  const payload = calls.at(-1);
  assert.equal(payload.action, 'create');
  assert.equal(payload.coordinatorDeviceId, remote.deviceId);
  assert.equal(payload.coordinatorBotId, remote.botId);
  assert.deepEqual(payload.steps, [{ text: '核查', status: 'todo', deviceId: remote.deviceId, botId: remote.botId }]);
});

test('list resolves archived names and get preserves historical owner names in text and cards', async (t) => {
  const former = bot('former', { name: '历史负责人', archivedAt });
  const current = task(1, { status: 'done', coordinatorDeviceId: former.deviceId, coordinatorBotId: former.botId,
    steps: [step(1, { status: 'done', deviceId: former.deviceId, botId: former.botId })] });
  const { calls, run } = await taskToolFixture(t, [former], current);
  const listed = await run({ action: 'list', botId: former.name, status: 'done' });
  assert.match(listed.output[0].text, /task-001/);
  assert.deepEqual(calls.at(-1), {
    action: 'list', status: 'done', botDeviceId: former.deviceId, botId: former.botId, limit: 50,
  });

  const fetched = await run({ action: 'get', taskId: current.id });
  assert.match(fetched.output[0].text, /协调人=历史负责人/);
  assert.match(fetched.output[0].text, /\(@历史负责人\)/);
  assert.equal(fetched.details.presentation.stepsPreview[0].botName, former.name);
});

test('assign never reinterprets an exact archived botId as an active display name', async (t) => {
  const archived = bot('former', { archivedAt });
  const active = bot('active', { name: archived.botId });
  const { calls, run } = await taskToolFixture(t, [active, archived]);
  await run({ action: 'assign', taskId: 'task-001', coordinatorBotId: archived.botId });
  assert.deepEqual(calls.at(-1), {
    action: 'assign', taskId: 'task-001', expectedRevision: 2,
    coordinatorDeviceId: archived.deviceId, coordinatorBotId: archived.botId,
  });
});
