import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openHost } from '../../host-core/host.js';
import {
  ScheduleRule,
  ScheduleCalendar,
  compileScheduleCron,
  getDefaultScheduleCalendar,
  resolveSystemTimeZone,
  zonedWallTimeToEpochMs,
} from '../../host-core/schedule-calendar.js';
import {
  normalizeScheduleTaskInput,
  normalizeScheduleControlParams,
} from '../../host-core/schedule-protocol.js';
import { normalizeControlCall } from '../../host-core/remote-control-protocol.js';
import { createScheduleManager } from '../../host-core/host-schedules.js';
import { createScheduleTools } from '../../host-core/schedule-tools.js';
import { PrimaryIndex } from '../../host-core/runtime-docs.js';
import { WorkIndex, WorkContextState } from '../../host-core/work-context-docs.js';

function epochMs(zoneId, year, month, day, hour, minute, second = 0) {
  return zonedWallTimeToEpochMs(year, month, day, hour, minute, zoneId) + second * 1000;
}

test('ScheduleRule: daily, weekly, monthly, DST, and statutory calendar rules match Android ScheduleRuleTest', () => {
  const calendar = getDefaultScheduleCalendar();
  const shanghai = 'Asia/Shanghai';

  const daily = ScheduleRule.fromJson({ repeat: 'daily', time: '09:30' });
  assert.equal(
    daily.nextAfter(epochMs(shanghai, 2026, 4, 20, 9, 29, 59), shanghai, calendar),
    epochMs(shanghai, 2026, 4, 20, 9, 30, 0),
  );
  assert.equal(
    daily.nextAfter(epochMs(shanghai, 2026, 4, 20, 9, 30, 0), shanghai, calendar),
    epochMs(shanghai, 2026, 4, 21, 9, 30, 0),
  );

  const weekly = ScheduleRule.fromJson({
    repeat: 'weekly',
    time: '08:00',
    weekdays: [5, 1, 3],
  });
  assert.deepEqual(weekly.weekdays, [1, 3, 5]);
  assert.equal(
    weekly.nextAfter(epochMs(shanghai, 2026, 4, 20, 8, 0, 0), shanghai, calendar),
    epochMs(shanghai, 2026, 4, 22, 8, 0, 0),
  );

  const monthly31 = ScheduleRule.fromJson({
    repeat: 'monthly',
    time: '10:00',
    monthDay: 31,
  });
  assert.equal(
    monthly31.nextAfter(epochMs(shanghai, 2026, 4, 1, 0, 0, 0), shanghai, calendar),
    epochMs(shanghai, 2026, 5, 31, 10, 0, 0),
  );

  const leapDay = ScheduleRule.fromJson({
    repeat: 'monthly',
    time: '07:15',
    monthDay: 29,
  });
  assert.equal(
    leapDay.nextAfter(epochMs(shanghai, 2025, 2, 1, 0, 0, 0), shanghai, calendar),
    epochMs(shanghai, 2025, 3, 29, 7, 15, 0),
  );
  assert.equal(
    leapDay.nextAfter(epochMs(shanghai, 2024, 2, 1, 0, 0, 0), shanghai, calendar),
    epochMs(shanghai, 2024, 2, 29, 7, 15, 0),
  );

  // DST gap and overlap in America/New_York
  const ny = 'America/New_York';
  const dstGap = ScheduleRule.fromJson({ repeat: 'daily', time: '02:30' });
  assert.equal(
    dstGap.nextAfter(epochMs(ny, 2026, 3, 8, 1, 0, 0), ny, calendar),
    epochMs(ny, 2026, 3, 8, 3, 30, 0),
  );

  // Statutory workday & holiday in Asia/Shanghai
  const workday = ScheduleRule.fromJson({ repeat: 'statutoryWorkday', time: '09:00' });
  // 2026-04-30 Thursday after 09:00 -> May 1-5 is Labor Day holiday -> May 6 Wednesday
  assert.equal(
    workday.nextAfter(epochMs(shanghai, 2026, 4, 30, 9, 0, 0), shanghai, calendar),
    epochMs(shanghai, 2026, 5, 6, 9, 0, 0),
  );
  // 2026-05-08 Friday after 09:00 -> 2026-05-09 Saturday is a make-up workday!
  assert.equal(
    workday.nextAfter(epochMs(shanghai, 2026, 5, 8, 9, 0, 0), shanghai, calendar),
    epochMs(shanghai, 2026, 5, 9, 9, 0, 0),
  );

  const holiday = ScheduleRule.fromJson({ repeat: 'statutoryHoliday', time: '10:00' });
  assert.equal(
    holiday.nextAfter(epochMs(shanghai, 2026, 5, 8, 10, 0, 0), shanghai, calendar),
    epochMs(shanghai, 2026, 5, 10, 10, 0, 0),
  );
  // 2027 statutory workday & holiday (New Year Jan 1-3 off; Spring Festival Jan 31 & Feb 14 make-up)
  assert.equal(
    workday.nextAfter(epochMs(shanghai, 2026, 12, 31, 9, 0, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 1, 4, 9, 0, 0),
  );
  assert.equal(
    workday.nextAfter(epochMs(shanghai, 2027, 2, 4, 9, 0, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 2, 14, 9, 0, 0),
  );
  assert.equal(
    holiday.nextAfter(epochMs(shanghai, 2026, 12, 31, 10, 0, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 1, 1, 10, 0, 0),
  );
});

test('dated one-shot rules keep the requested local date and reject invalid or expired dates', () => {
  const shanghai = 'Asia/Shanghai';
  const input = { repeat: 'once', date: '2028-02-29', time: '20:00' };
  const rule = ScheduleRule.fromJson(input);
  const due = Date.parse('2028-02-29T12:00:00Z');
  assert.equal(rule.json().date, input.date);
  assert.equal(rule.nextAfter(Date.parse('2026-12-31T00:00:00Z'), shanghai), due);
  assert.throws(() => rule.nextAfter(due, shanghai), /已过/);
  assert.throws(() => ScheduleRule.fromJson({ ...input, date: '2027-02-29' }), /YYYY-MM-DD/);
  assert.throws(() => ScheduleRule.fromJson({ ...input, repeat: 'daily' }), /只有单次/);
  const legacy = ScheduleRule.fromJson({ repeat: 'once', time: input.time });
  assert.equal(legacy.nextAfter(due, shanghai), Date.parse('2028-03-01T12:00:00Z'));
});

test('zonedWallTimeToEpochMs brackets transitions across UTC/local date offsets', () => {
  assert.equal(
    zonedWallTimeToEpochMs(2026, 3, 8, 3, 30, 'America/Los_Angeles'),
    Date.parse('2026-03-08T10:30:00Z'),
  );
  assert.equal(
    zonedWallTimeToEpochMs(2026, 11, 1, 2, 30, 'America/Los_Angeles'),
    Date.parse('2026-11-01T10:30:00Z'),
  );
  assert.equal(
    zonedWallTimeToEpochMs(2026, 4, 5, 1, 45, 'Australia/Lord_Howe'),
    Date.parse('2026-04-04T14:45:00Z'),
  );
  // Half-hour spring-forward gap (02:00 LHST -> 02:30 LHDT) shifts 02:15 forward to 02:45 LHDT.
  assert.equal(
    zonedWallTimeToEpochMs(2026, 10, 4, 2, 15, 'Australia/Lord_Howe'),
    Date.parse('2026-10-03T15:45:00Z'),
  );
});

test('schedule-protocol and remote-control-protocol validate scheduleTask calls strictly', () => {
  const validCreate = normalizeControlCall('scheduleTask', {
    botId: 'bot-alpha',
    input: {
      action: 'create',
      title: '新年提醒',
      prompt: '提醒我看新年安排',
      repeat: 'once',
      date: '2028-01-01',
      time: '08:30',
    },
  });
  assert.equal(validCreate.method, 'scheduleTask');
  assert.equal(validCreate.params.botId, 'bot-alpha');
  assert.equal(validCreate.params.input.action, 'create');
  assert.equal(validCreate.params.input.date, '2028-01-01');
  const legacy = { ...validCreate.params.input, deleteAfterRun: false };
  assert.deepEqual(normalizeScheduleTaskInput(legacy), validCreate.params.input);
  assert.throws(() => normalizeScheduleTaskInput({ ...legacy, deleteAfterRun: 'false' }), { code: 'INVALID_ARGUMENT' });

  assert.throws(
    () =>
      normalizeScheduleTaskInput({
        action: 'create',
        title: 'bad',
        prompt: 'bad',
        repeat: 'daily',
        time: '25:00',
      }),
    (err) => err?.code === 'INVALID_ARGUMENT',
  );

  assert.throws(
    () =>
      normalizeScheduleControlParams({
        botId: 'bot-alpha',
        input: { action: 'delete', id: 'not-a-uuid', revision: 1 },
      }),
    /UUID/,
  );
});

test('createScheduleManager (Node SQLite): multi-bot CRUD, CAS, and durable one-time execution', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-31T00:00:00Z') });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-mgr-test-'));
  const host = openHost({ dataRoot });
  let schedules;
  try {
    const primaryBot = host.createBot({
      requestId: 'req-primary',
      role: 'Jarvis',
      cwd: dataRoot,
      makePrimary: true,
    });
    const workerBot = host.createBot({
      requestId: 'req-worker',
      role: 'Researcher',
      cwd: dataRoot,
      makePrimary: false,
    });

    const submitted = [];
    const fakeRuntime = {
      async submit(botId, { requestId, text }) {
        submitted.push({ botId, requestId, text });
        const bot = host.getBot(botId);
        return {
          botId,
          conversationId: bot.primaryConversationId,
          requestId,
          submissionId: submitted.length,
          status: 'done',
        };
      },
      async getSubmission(botId, requestId) {
        const bot = host.getBot(botId);
        return {
          botId,
          conversationId: bot.primaryConversationId,
          requestId,
          submissionId: 1,
          status: 'done',
        };
      },
    };

    const options = { host, getRuntime: () => fakeRuntime, isOnline: () => true };
    schedules = createScheduleManager(options);
    schedules.start();

    // Non-primary workerBot creates its own scheduled task
    const createdWorker = await schedules.execute(workerBot, {
      action: 'create',
      title: '巡检任务',
      prompt: '检查构建状态',
      repeat: 'daily',
      time: '09:00',
    });
    assert.equal(createdWorker.task.title, '巡检任务');
    assert.equal(Object.hasOwn(createdWorker.task, 'prompt'), false);
    assert.equal(createdWorker.task.revision, 1);
    assert.equal(createdWorker.task.enabled, true);

    // Single-item get returns full prompt and metadata
    const workerDetail = await schedules.execute(workerBot, {
      action: 'get',
      id: createdWorker.task.id,
    });
    assert.equal(workerDetail.task.prompt, '检查构建状态');
    assert.equal(workerDetail.task.revision, 1);

    // Primary bot's schedule list is isolated from workerBot's schedule list
    const primaryList = await schedules.execute(primaryBot, { action: 'list' });
    assert.equal(primaryList.tasks.length, 0);

    const workerList = await schedules.execute(workerBot, { action: 'list' });
    assert.equal(workerList.tasks.length, 1);
    assert.equal(workerList.tasks[0].id, createdWorker.task.id);

    // CAS revision check rejects stale revision
    await assert.rejects(
      () =>
        schedules.execute(workerBot, {
          action: 'update',
          id: createdWorker.task.id,
          revision: 99,
          title: '越权修改',
        }),
      (err) => err?.code === 'REQUEST_CONFLICT',
    );

    // Update increments revision
    const updatedWorker = await schedules.execute(workerBot, {
      action: 'update',
      id: createdWorker.task.id,
      revision: 1,
      title: '每日巡检 v2',
    });
    assert.equal(updatedWorker.task.revision, 2);
    assert.equal(updatedWorker.task.title, '每日巡检 v2');

    // Archive pauseBot disables active tasks for workerBot
    await schedules.pauseBot(workerBot);
    const afterPause = await schedules.execute(workerBot, { action: 'list' });
    assert.equal(afterPause.tasks[0].enabled, false);
    assert.equal(afterPause.tasks[0].nextRunAt, 0);
    assert.equal(afterPause.tasks[0].revision, 3);

    // Delete deleteBot removes all tasks for workerBot
    await schedules.deleteBot(workerBot);
    const afterDelete = await schedules.execute(workerBot, { action: 'list' });
    assert.equal(afterDelete.tasks.length, 0);

    const dated = { action: 'create', title: '提醒', prompt: '提醒我提交报告', repeat: 'once', date: '2028-02-29', time: '20:00' };
    await assert.rejects(() => schedules.execute(primaryBot, { ...dated, date: '2026-01-01' }), /已过/);
    const missed = await schedules.execute(primaryBot, { ...dated, date: '2028-02-28' });
    const created = await schedules.execute(primaryBot, dated);
    const paused = await schedules.execute(primaryBot, { ...dated, title: '手动暂停' });
    await schedules.execute(primaryBot, {
      action: 'setEnabled', id: paused.task.id, revision: paused.task.revision, enabled: false,
    });
    const due = epochMs(created.timeZone, 2028, 2, 29, 20, 0);
    assert.equal(created.task.nextRunAt, due);

    const revised = await schedules.execute(primaryBot, {
      action: 'update', id: created.task.id, revision: created.task.revision, title: '报告提醒',
    });
    assert.equal(revised.task.date, dated.date);
    assert.equal(revised.task.nextRunAt, due);
    await schedules.close();

    t.mock.timers.setTime(due - 1_000);
    schedules = createScheduleManager(options);
    schedules.start();
    const restored = await schedules.execute(primaryBot, { action: 'list' });
    assert.equal(restored.tasks.find(task => task.id === created.task.id).date, dated.date);
    assert.ok(!restored.tasks.some(task => task.id === missed.task.id));
    t.mock.timers.tick(999);
    assert.equal(submitted.length, 0);
    t.mock.timers.tick(1);
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].botId, primaryBot.botId);

    const afterRun = await schedules.execute(primaryBot, { action: 'list' });
    assert.deepEqual(afterRun.tasks.map(task => task.id), [paused.task.id]);
    assert.equal(afterRun.tasks[0].enabled, false);
    await assert.rejects(() => schedules.execute(primaryBot, {
      action: 'get', id: created.task.id,
    }), { code: 'NOT_FOUND' });
    t.mock.timers.tick(24 * 60 * 60 * 1_000);
    assert.equal(submitted.length, 1);
  } finally {
    await schedules?.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('schedule_task tool: works for non-primary Bot, room/dm contexts, and cross-bot scheduling', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-tool-test-'));
  const host = openHost({ dataRoot });
  let schedules = null;
  try {
    const primaryBot = host.createBot({
      requestId: 'req-1',
      role: 'PrimaryBot',
      cwd: dataRoot,
      makePrimary: true,
    });
    const secondBot = host.createBot({
      requestId: 'req-2',
      role: 'SecondBot',
      cwd: dataRoot,
      makePrimary: false,
    });

    // Fake harness snapshot supporting both primary conversation (id=101 for secondBot)
    // and room work context (id=202 for primaryBot in scope room-1)
    const fakeHarness = {
      async snapshot(doc, id) {
        if (doc === PrimaryIndex) {
          return {
            byPrimary: {
              [primaryBot.primaryConversationId]: 100,
              [secondBot.primaryConversationId]: 101,
            },
          };
        }
        if (doc === WorkIndex) {
          return {
            byKey: {
              [JSON.stringify([primaryBot.botId, 'room-1'])]: { nativeId: 202 },
            },
          };
        }
        if (doc === WorkContextState && id === 202) {
          return {
            deviceId: host.deviceId,
            botId: primaryBot.botId,
            conversationId: 'work-conv-202',
            scopeId: 'room-1',
            kind: 'room',
          };
        }
        return null;
      },
    };

    schedules = createScheduleManager({
      host,
      getRuntime: () => null,
      isOnline: () => true,
    });
    schedules.start();

    const remoteCalls = [];
    const collaboration = {
      async scheduleTask(call) {
        remoteCalls.push(call);
        return {
          exactAlarmGranted: true,
          schedulingError: '',
          timeZone: 'Asia/Shanghai',
          now: Date.now(),
          tasks: [],
          nextCursor: null,
        };
      },
    };

    const [scheduleTool] = createScheduleTools({
      host,
      getHarness: () => fakeHarness,
      schedules,
      collaboration,
    });
    assert.ok(!Object.hasOwn(scheduleTool.parameters.properties, 'deleteAfterRun'));

    // 1. Non-primary Bot (secondBot) creates its own task in primary chat (conversationId=101)
    const res1 = await scheduleTool.execute(
      {
        action: 'create',
        title: '普通Bot自己的任务',
        prompt: '执行自检',
        repeat: 'daily',
        time: '10:30',
      },
      { conversationId: 101, taskId: 7 },
      {},
    );
    assert.equal(res1.isError, undefined);
    const parsed1 = JSON.parse(res1.output[0].text);
    assert.equal(parsed1.task.title, '普通Bot自己的任务');

    // 2. Bot in a room work context (conversationId=202 -> primaryBot in room-1) creates a task for itself
    const res2 = await scheduleTool.execute(
      {
        action: 'create',
        title: '群聊中创建的定时任务',
        prompt: '汇总群聊进展',
        repeat: 'weekly',
        weekdays: [1, 5],
        time: '18:00',
      },
      { conversationId: 202, taskId: 8 },
      {},
    );
    assert.equal(res2.isError, undefined);
    const parsed2 = JSON.parse(res2.output[0].text);
    assert.equal(parsed2.task.title, '群聊中创建的定时任务');

    // Verify primaryBot's schedule list has that task
    const listPrimary = await schedules.execute(primaryBot, { action: 'list' });
    assert.equal(listPrimary.tasks.length, 1);
    assert.equal(listPrimary.tasks[0].title, '群聊中创建的定时任务');

    // 3. PrimaryBot manages secondBot's schedules by passing botId
    const res3 = await scheduleTool.execute(
      {
        action: 'list',
        botId: secondBot.botId,
      },
      { conversationId: 100, taskId: 9 },
      {},
    );
    assert.equal(res3.isError, undefined);
    const parsed3 = JSON.parse(res3.output[0].text);
    assert.equal(parsed3.tasks.length, 1);
    assert.equal(parsed3.tasks[0].title, '普通Bot自己的任务');

    // 4. PrimaryBot manages a remote device Bot's schedules by passing deviceId + botId
    const res4 = await scheduleTool.execute(
      {
        action: 'list',
        deviceId: 'remote-device-99',
        botId: 'remote-bot-1',
      },
      { conversationId: 100, taskId: 10 },
      {},
    );
    assert.equal(res4.isError, undefined);
    assert.equal(remoteCalls.length, 1);
    assert.equal(remoteCalls[0].deviceId, 'remote-device-99');
    assert.equal(remoteCalls[0].botId, 'remote-bot-1');

    await schedules.close();
  } finally {
    await schedules?.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('schedule_task slim receipts: 20x600-char list stays compact, supports enabled filter and get detail', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-slim-test-'));
  const host = openHost({ dataRoot });
  let schedules = null;
  try {
    const bot = host.createBot({
      requestId: 'req-slim',
      role: 'SlimBot',
      cwd: dataRoot,
      makePrimary: true,
    });
    schedules = createScheduleManager({ host, getRuntime: () => null, isOnline: () => true });
    schedules.start();

    const longPrompt = '每日巡检并汇总关键告警和日志变化，必要时输出处理建议。'.repeat(25);
    assert.ok(longPrompt.length >= 600);

    const createdIds = [];
    for (let i = 0; i < 20; i += 1) {
      const res = await schedules.execute(bot, {
        action: 'create',
        title: `定时任务 ${i + 1}`,
        prompt: `${i + 1}: ${longPrompt}`,
        repeat: 'daily',
        time: `${String(i % 24).padStart(2, '0')}:30`,
      });
      assert.equal(Object.hasOwn(res.task, 'prompt'), false);
      assert.equal(typeof res.task.nextRunAt, 'number');
      createdIds.push(res.task.id);
    }

    // Disable 5 tasks via setEnabled and confirm compact receipt without prompt
    for (let i = 0; i < 5; i += 1) {
      const toggled = await schedules.execute(bot, {
        action: 'setEnabled',
        id: createdIds[i],
        revision: 1,
        enabled: false,
      });
      assert.equal(toggled.task.enabled, false);
      assert.equal(toggled.task.revision, 2);
      assert.equal(toggled.task.nextRunAt, 0);
      assert.equal(Object.hasOwn(toggled.task, 'prompt'), false);
    }

    // Default list returns 20 compact summaries without prompt (< 4 KiB vs ~42 KiB previously)
    const listedAll = await schedules.execute(bot, { action: 'list' });
    assert.equal(listedAll.tasks.length, 20);
    assert.equal(listedAll.tasks.every((item) => !Object.hasOwn(item, 'prompt')), true);
    const allBytes = Buffer.byteLength(JSON.stringify(listedAll), 'utf8');
    assert.ok(allBytes < 4500, `expected compact 20-item list (<4500 bytes), got ${allBytes}`);

    // Filter enabled=true / enabled=false
    const listedEnabled = await schedules.execute(bot, { action: 'list', enabled: true });
    assert.equal(listedEnabled.tasks.length, 15);
    assert.equal(listedEnabled.tasks.every((item) => item.enabled === true), true);

    const listedPaused = await schedules.execute(bot, { action: 'list', enabled: false });
    assert.equal(listedPaused.tasks.length, 5);
    assert.equal(listedPaused.tasks.every((item) => item.enabled === false), true);

    // Get returns full prompt for editing / inspection
    const detail = await schedules.execute(bot, { action: 'get', id: createdIds[0] });
    assert.equal(detail.task.id, createdIds[0]);
    assert.equal(detail.task.prompt, `1: ${longPrompt}`);
    assert.equal(detail.task.revision, 2);
    assert.equal(detail.task.enabled, false);

    // Unknown id returns NOT_FOUND
    await assert.rejects(
      () => schedules.execute(bot, { action: 'get', id: '00000000-0000-4000-8000-000000000099' }),
      (err) => err?.code === 'NOT_FOUND',
    );
  } finally {
    await schedules?.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function flushMicrotasks(rounds = 48) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

test('createScheduleManager: multi-time, cron, interval anchor no-drift, nextRuns DTO contract, and slim defaults', async (t) => {
  const initialNow = Date.parse('2026-04-20T01:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: initialNow });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-new-rules-'));
  const host = openHost({ dataRoot });
  let schedules = null;
  try {
    const bot = host.createBot({
      requestId: 'req-new-rules',
      role: 'RuleBot',
      cwd: dataRoot,
      makePrimary: true,
    });
    const options = { host, getRuntime: () => null, isOnline: () => true };
    schedules = createScheduleManager(options);
    schedules.start();

    // 1. Default daily keeps slim receipt (no default delivery/missedPolicy) and includes nextRuns
    const daily = await schedules.execute(bot, {
      action: 'create',
      title: '每日巡检',
      prompt: '检查状态',
      repeat: 'daily',
      time: '09:00',
    });
    assert.equal(Object.hasOwn(daily.task, 'delivery'), false);
    assert.equal(Object.hasOwn(daily.task, 'missedPolicy'), false);
    assert.equal(Object.hasOwn(daily.task, 'calendarFilter'), false);
    assert.equal(daily.task.nextRuns.length, 5);
    assert.equal(daily.task.nextRuns[0], daily.task.nextRunAt);

    // 2. Single-shot once has exactly 1 entry in nextRuns
    const once = await schedules.execute(bot, {
      action: 'create',
      title: '单次提醒',
      prompt: '提交周报',
      repeat: 'once',
      date: '2028-02-29',
      time: '18:00',
    });
    assert.deepEqual(once.task.nextRuns, [once.task.nextRunAt]);

    // 3. Multi-time daily sorts times ascending and omits time
    const multi = await schedules.execute(bot, {
      action: 'create',
      title: '早晚巡检',
      prompt: '检查指标',
      repeat: 'daily',
      times: ['18:30', '08:00'],
    });
    assert.deepEqual(multi.task.times, ['08:00', '18:30']);
    assert.equal(Object.hasOwn(multi.task, 'time'), false);
    assert.equal(multi.task.nextRuns.length, 5);
    assert.equal(multi.task.nextRuns[0], multi.task.nextRunAt);

    // 4. Cron + statutory calendarFilter returns statutory metadata and nextRuns
    const cron = await schedules.execute(bot, {
      action: 'create',
      title: '工作日 cron',
      prompt: '汇总告警',
      repeat: 'cron',
      cron: '0 9 * * 1-5',
      calendarFilter: 'statutoryWorkday',
    });
    assert.equal(cron.task.cron, '0 9 * * 1-5');
    assert.equal(cron.task.calendarFilter, 'statutoryWorkday');
    assert.equal(Object.hasOwn(cron.task, 'time'), false);
    assert.equal(cron.task.nextRuns.length, 5);
    assert.equal(cron.task.nextRuns[0], cron.task.nextRunAt);

    // 5. Interval sets internal anchor at Date.now(), exposes it in get/summary, and preserves without drift
    const period = 30 * 60_000;
    const interval = await schedules.execute(bot, {
      action: 'create',
      title: '每半小时拉取',
      prompt: '检查队列',
      repeat: 'interval',
      intervalMinutes: 30,
      delivery: 'onChange',
      missedPolicy: 'once',
    });
    assert.equal(interval.task.intervalMinutes, 30);
    assert.equal(interval.task.intervalAnchorAt, initialNow);
    assert.equal(interval.task.delivery, 'onChange');
    assert.equal(interval.task.missedPolicy, 'once');
    assert.equal(interval.task.nextRunAt, initialNow + period);
    assert.deepEqual(interval.task.nextRuns, [
      initialNow + period,
      initialNow + 2 * period,
      initialNow + 3 * period,
      initialNow + 4 * period,
      initialNow + 5 * period,
    ]);

    const intervalDetail = await schedules.execute(bot, { action: 'get', id: interval.task.id });
    assert.equal(intervalDetail.task.intervalAnchorAt, initialNow);
    assert.deepEqual(intervalDetail.task.nextRuns, interval.task.nextRuns);
    assert.equal(intervalDetail.task.delivery, 'onChange');
    assert.equal(intervalDetail.task.missedPolicy, 'once');

    // list must NOT include nextRuns on any item
    const listed = await schedules.execute(bot, { action: 'list' });
    assert.equal(listed.tasks.length, 5);
    assert.equal(listed.tasks.every((item) => !Object.hasOwn(item, 'nextRuns')), true);

    // Advance 10 min: title edit preserves intervalAnchorAt and nextRunAt (no drift)
    t.mock.timers.setTime(initialNow + 10 * 60_000);
    const renamed = await schedules.execute(bot, {
      action: 'update',
      id: interval.task.id,
      revision: interval.task.revision,
      title: '每半小时拉取 v2',
    });
    assert.equal(renamed.task.intervalAnchorAt, initialNow);
    assert.equal(renamed.task.nextRunAt, initialNow + period);

    // Disable -> nextRuns is empty []; advance 40 min -> re-enable stays locked to anchor + 2*period
    const paused = await schedules.execute(bot, {
      action: 'setEnabled',
      id: interval.task.id,
      revision: renamed.task.revision,
      enabled: false,
    });
    assert.equal(paused.task.nextRunAt, 0);
    assert.deepEqual(paused.task.nextRuns, []);
    const pausedDetail = await schedules.execute(bot, { action: 'get', id: interval.task.id });
    assert.deepEqual(pausedDetail.task.nextRuns, []);

    t.mock.timers.setTime(initialNow + 40 * 60_000);
    const resumed = await schedules.execute(bot, {
      action: 'setEnabled',
      id: interval.task.id,
      revision: paused.task.revision,
      enabled: true,
    });
    assert.equal(resumed.task.intervalAnchorAt, initialNow);
    assert.equal(resumed.task.nextRunAt, initialNow + 2 * period);
    assert.equal(resumed.task.nextRuns[0], initialNow + 2 * period);

    // Restart preserves intervalAnchorAt
    await schedules.close();
    schedules = createScheduleManager(options);
    schedules.start();
    const afterRestart = await schedules.execute(bot, { action: 'get', id: interval.task.id });
    assert.equal(afterRestart.task.intervalAnchorAt, initialNow);
    assert.equal(afterRestart.task.nextRunAt, initialNow + 2 * period);

    // Changing intervalMinutes resets anchor to Date.now()
    const changeTime = initialNow + 45 * 60_000;
    t.mock.timers.setTime(changeTime);
    const changedInterval = await schedules.execute(bot, {
      action: 'update',
      id: interval.task.id,
      revision: afterRestart.task.revision,
      intervalMinutes: 60,
    });
    assert.equal(changedInterval.task.intervalAnchorAt, changeTime);
    assert.equal(changedInterval.task.nextRunAt, changeTime + 60 * 60_000);
    assert.equal(changedInterval.task.nextRuns[0], changeTime + 60 * 60_000);
  } finally {
    await schedules?.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('createScheduleManager: update clears stale mutually exclusive rule fields and rejects explicit conflicts', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-04-20T01:00:00Z') });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-update-merge-'));
  const host = openHost({ dataRoot });
  let schedules = null;
  try {
    const bot = host.createBot({
      requestId: 'req-merge',
      role: 'MergeBot',
      cwd: dataRoot,
      makePrimary: true,
    });
    schedules = createScheduleManager({ host, getRuntime: () => null, isOnline: () => true });
    schedules.start();

    const created = await schedules.execute(bot, {
      action: 'create',
      title: '切换规则测试',
      prompt: '检查任务',
      repeat: 'daily',
      time: '09:00',
    });

    // Explicit conflict: time + times together must be rejected
    await assert.rejects(
      () =>
        schedules.execute(bot, {
          action: 'update',
          id: created.task.id,
          revision: created.task.revision,
          time: '09:00',
          times: ['08:00', '18:00'],
        }),
      { code: 'INVALID_ARGUMENT' },
    );

    // daily(time) -> daily(times) clears old time
    const toTimes = await schedules.execute(bot, {
      action: 'update',
      id: created.task.id,
      revision: 1,
      times: ['20:00', '08:00'],
    });
    assert.deepEqual(toTimes.task.times, ['08:00', '20:00']);
    assert.equal(Object.hasOwn(toTimes.task, 'time'), false);

    // Explicit conflict: switching to cron while explicitly passing time must be rejected
    await assert.rejects(
      () =>
        schedules.execute(bot, {
          action: 'update',
          id: created.task.id,
          revision: 2,
          repeat: 'cron',
          cron: '0 9 * * 1-5',
          time: '09:00',
        }),
      { code: 'INVALID_ARGUMENT' },
    );

    // daily(times) -> cron clears old times
    const toCron = await schedules.execute(bot, {
      action: 'update',
      id: created.task.id,
      revision: 2,
      repeat: 'cron',
      cron: '0 9 * * 1-5',
      calendarFilter: 'statutoryWorkday',
    });
    assert.equal(toCron.task.repeat, 'cron');
    assert.equal(toCron.task.cron, '0 9 * * 1-5');
    assert.equal(toCron.task.calendarFilter, 'statutoryWorkday');
    assert.equal(Object.hasOwn(toCron.task, 'times'), false);

    // Resetting calendarFilter to default 'all' omits it
    const resetFilter = await schedules.execute(bot, {
      action: 'update',
      id: created.task.id,
      revision: 3,
      calendarFilter: 'all',
    });
    assert.equal(Object.hasOwn(resetFilter.task, 'calendarFilter'), false);

    // cron -> interval clears old cron/calendarFilter and sets intervalAnchorAt
    const toInterval = await schedules.execute(bot, {
      action: 'update',
      id: created.task.id,
      revision: 4,
      repeat: 'interval',
      intervalMinutes: 45,
    });
    assert.equal(toInterval.task.repeat, 'interval');
    assert.equal(toInterval.task.intervalMinutes, 45);
    assert.equal(typeof toInterval.task.intervalAnchorAt, 'number');
    assert.equal(Object.hasOwn(toInterval.task, 'cron'), false);
    assert.equal(Object.hasOwn(toInterval.task, 'calendarFilter'), false);

    // Explicit conflict: interval -> daily while explicitly passing intervalMinutes must be rejected
    await assert.rejects(
      () =>
        schedules.execute(bot, {
          action: 'update',
          id: created.task.id,
          revision: 5,
          repeat: 'daily',
          time: '07:30',
          intervalMinutes: 45,
        }),
      { code: 'INVALID_ARGUMENT' },
    );

    // interval -> daily(time) clears old intervalMinutes and intervalAnchorAt
    const backToDaily = await schedules.execute(bot, {
      action: 'update',
      id: created.task.id,
      revision: 5,
      repeat: 'daily',
      time: '07:30',
    });
    assert.equal(backToDaily.task.repeat, 'daily');
    assert.equal(backToDaily.task.time, '07:30');
    assert.equal(Object.hasOwn(backToDaily.task, 'intervalMinutes'), false);
    assert.equal(Object.hasOwn(backToDaily.task, 'intervalAnchorAt'), false);
  } finally {
    await schedules?.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('createScheduleManager: missedPolicy=once catches up once after offline restart without replaying already-recorded runs', async (t) => {
  const zoneId = resolveSystemTimeZone();
  const startNow = epochMs(zoneId, 2026, 4, 20, 0, 0);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: startNow });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-missed-once-'));
  const host = openHost({ dataRoot });
  let schedules = null;
  try {
    const bot = host.createBot({
      requestId: 'req-missed',
      role: 'MissedBot',
      cwd: dataRoot,
      makePrimary: true,
    });

    const submitted = [];
    const fencedRuntime = {
      async getScheduleFence(botId) {
        return { botId, conversationId: bot.primaryConversationId, stopEpoch: 3 };
      },
      async getSubmission() {
        return null;
      },
      async submitScheduled(botId, input) {
        submitted.push({ botId, input: structuredClone(input) });
        return {
          botId,
          conversationId: bot.primaryConversationId,
          requestId: input.requestId,
          submissionId: submitted.length,
          status: 'done',
        };
      },
    };
    const options = { host, getRuntime: () => fencedRuntime, isOnline: () => true };
    schedules = createScheduleManager(options);
    schedules.start();

    const hour = 60 * 60_000;
    const skipTask = await schedules.execute(bot, {
      action: 'create',
      title: '默认跳过任务',
      prompt: '跳过',
      repeat: 'interval',
      intervalMinutes: 60,
    });
    const catchUpTask = await schedules.execute(bot, {
      action: 'create',
      title: '离线补交一次任务',
      prompt: '补交',
      repeat: 'interval',
      intervalMinutes: 60,
      missedPolicy: 'once',
    });
    const catchUpOnce = await schedules.execute(bot, {
      action: 'create',
      title: '单次补交任务',
      prompt: '单次补交',
      repeat: 'once',
      date: '2026-04-20',
      time: '02:00',
      missedPolicy: 'once',
    });
    const originalDue = catchUpTask.task.nextRunAt;
    assert.equal(originalDue, startNow + hour);
    await schedules.close();

    // Simulate Host being offline for 3.5 hours (misses 01:00, 02:00, 03:00 on interval and 02:00 on once)
    const wakeNow = startNow + 3.5 * hour;
    t.mock.timers.setTime(wakeNow);
    schedules = createScheduleManager(options);
    schedules.start();
    await flushMicrotasks(80);

    // Only catchUpTask (once) and catchUpOnce (once) are submitted; skipTask is skipped_offline
    assert.equal(submitted.length, 2);
    const titles = submitted.map((s) => s.input.title).sort();
    assert.deepEqual(titles, ['单次补交任务', '离线补交一次任务']);

    const skipDetail = await schedules.execute(bot, { action: 'get', id: skipTask.task.id });
    assert.equal(skipDetail.task.latestRun.status, 'skipped_offline');
    assert.ok(skipDetail.task.nextRunAt > wakeNow);

    const catchUpDetail = await schedules.execute(bot, { action: 'get', id: catchUpTask.task.id });
    assert.equal(catchUpDetail.task.latestRun.status, 'done');
    assert.equal(catchUpDetail.task.latestRun.occurrence, originalDue);
    assert.ok(catchUpDetail.task.nextRunAt > wakeNow);

    // One-shot catch-up was consumed
    await assert.rejects(
      () => schedules.execute(bot, { action: 'get', id: catchUpOnce.task.id }),
      { code: 'NOT_FOUND' },
    );

    // Verify an already-recorded occurrence is never replayed even if task.nextRunAt still points at it
    await schedules.close();
    const dbPath = join(dataRoot, 'schedules.sqlite');
    {
      const db = new DatabaseSync(dbPath);
      try {
        const state = JSON.parse(db.prepare('SELECT json FROM state WHERE id = 1').get().json);
        const rec = state.tasks.find((item) => item.id === catchUpTask.task.id);
        rec.nextRunAt = originalDue;
        db.prepare('UPDATE state SET json = ? WHERE id = 1').run(JSON.stringify(state));
      } finally {
        db.close();
      }
    }
    schedules = createScheduleManager(options);
    schedules.start();
    await flushMicrotasks(60);
    assert.equal(submitted.length, 2);
    const afterDedup = await schedules.execute(bot, { action: 'get', id: catchUpTask.task.id });
    assert.ok(afterDedup.task.nextRunAt > wakeNow);
  } finally {
    await schedules?.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('createScheduleManager: freezes non-default delivery into private submitScheduled handoff and omits default delivery', async (t) => {
  const startNow = Date.parse('2026-04-20T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: startNow });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-delivery-freeze-'));
  const host = openHost({ dataRoot });
  let schedules = null;
  try {
    const bot = host.createBot({
      requestId: 'req-delivery',
      role: 'DeliveryBot',
      cwd: dataRoot,
      makePrimary: true,
    });

    let fenceGate = null;
    const submitted = [];
    const fencedRuntime = {
      async getScheduleFence(botId) {
        if (fenceGate) await fenceGate;
        return { botId, conversationId: bot.primaryConversationId, stopEpoch: 5 };
      },
      async getSubmission() {
        return null;
      },
      async submitScheduled(botId, input) {
        submitted.push({ botId, input: structuredClone(input) });
        return {
          botId,
          conversationId: bot.primaryConversationId,
          requestId: input.requestId,
          submissionId: submitted.length,
          status: 'done',
        };
      },
    };
    schedules = createScheduleManager({ host, getRuntime: () => fencedRuntime, isOnline: () => true });
    schedules.start();

    const defaultTask = await schedules.execute(bot, {
      action: 'create',
      title: '默认投递',
      prompt: '检查',
      repeat: 'interval',
      intervalMinutes: 1,
    });
    const onChangeTask = await schedules.execute(bot, {
      action: 'create',
      title: '变更投递',
      prompt: '检查变化',
      repeat: 'interval',
      intervalMinutes: 1,
      delivery: 'onChange',
    });
    const silentTask = await schedules.execute(bot, {
      action: 'create',
      title: '静默投递',
      prompt: '后台执行',
      repeat: 'interval',
      intervalMinutes: 1,
      delivery: 'silent',
    });

    // Hold the fence gate so we can edit onChangeTask -> always AFTER the occurrence was snapshotted
    let releaseFence;
    fenceGate = new Promise((resolve) => {
      releaseFence = resolve;
    });

    t.mock.timers.tick(60_000);
    await flushMicrotasks(10);

    // Edit onChangeTask back to default delivery while the triggered run is still awaiting fence
    const updated = await schedules.execute(bot, {
      action: 'update',
      id: onChangeTask.task.id,
      revision: onChangeTask.task.revision,
      delivery: 'always',
    });
    assert.equal(Object.hasOwn(updated.task, 'delivery'), false);

    releaseFence();
    fenceGate = null;
    await flushMicrotasks(100);

    assert.equal(submitted.length, 3);
    const byTitle = new Map(submitted.map((item) => [item.input.title, item.input]));
    assert.equal(Object.hasOwn(byTitle.get(defaultTask.task.title), 'delivery'), false);
    assert.equal(byTitle.get(onChangeTask.task.title).delivery, 'onChange');
    assert.equal(byTitle.get(silentTask.task.title).delivery, 'silent');

    // Subsequent trigger of onChangeTask (now reset to default 'always') omits delivery
    t.mock.timers.tick(60_000);
    await flushMicrotasks(100);
    const secondBatch = submitted.slice(3);
    const secondOnChange = secondBatch.find((item) => item.input.title === onChangeTask.task.title);
    assert.ok(secondOnChange);
    assert.equal(Object.hasOwn(secondOnChange.input, 'delivery'), false);
  } finally {
    await schedules?.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('createScheduleManager (nativeBridge): attaches private cronFields only when cron is passed and rejects public cronFields', async () => {
  const bridgeCalls = [];
  const schedules = createScheduleManager({
    host: { deviceId: 'android-dev-1' },
    nativeBridge: async (payload) => {
      bridgeCalls.push(structuredClone(payload));
      return { exactAlarmGranted: true, schedulingError: '', timeZone: 'Asia/Shanghai', now: Date.now() };
    },
  });
  const bot = { botId: 'bot-1', primaryConversationId: 'conv-1' };

  await schedules.execute(bot, {
    action: 'create',
    title: 'Cron任务',
    prompt: '执行',
    repeat: 'cron',
    cron: '*/15 9-17 * * MON-FRI',
  });
  assert.equal(bridgeCalls.length, 1);
  assert.deepEqual(
    bridgeCalls[0].arguments.cronFields,
    compileScheduleCron('*/15 9-17 * * MON-FRI'),
  );

  await schedules.execute(bot, {
    action: 'create',
    title: '普通任务',
    prompt: '执行',
    repeat: 'daily',
    time: '09:00',
  });
  assert.equal(Object.hasOwn(bridgeCalls[1].arguments, 'cronFields'), false);

  await schedules.execute(bot, {
    action: 'update',
    id: '00000000-0000-4000-8000-000000000001',
    revision: 1,
    cron: '0 8 * * 0,7',
  });
  assert.deepEqual(bridgeCalls[2].arguments.cronFields, compileScheduleCron('0 8 * * 0,7'));

  await schedules.execute(bot, {
    action: 'update',
    id: '00000000-0000-4000-8000-000000000001',
    revision: 2,
    title: '仅改标题',
  });
  assert.equal(Object.hasOwn(bridgeCalls[3].arguments, 'cronFields'), false);

  // Public protocol must reject cronFields
  await assert.rejects(
    () =>
      schedules.execute(bot, {
        action: 'create',
        title: '非法透传',
        prompt: '执行',
        repeat: 'cron',
        cron: '0 9 * * *',
        cronFields: compileScheduleCron('0 9 * * *'),
      }),
    { code: 'INVALID_ARGUMENT' },
  );
  assert.equal(bridgeCalls.length, 4);
});

test('createScheduleManager: exhausted recurring rule (>12y horizon) disables itself on dispatch without stalling other due tasks', async (t) => {
  const zoneId = resolveSystemTimeZone();
  const baseNow = epochMs(zoneId, 2032, 2, 29, 8, 59);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: baseNow });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-horizon-isolate-'));
  const host = openHost({ dataRoot });
  let schedules = null;
  try {
    const bot = host.createBot({
      requestId: 'req-horizon',
      role: 'HorizonBot',
      cwd: dataRoot,
      makePrimary: true,
    });
    const submitted = [];
    const runtime = {
      async getScheduleFence(botId) {
        return { botId, conversationId: bot.primaryConversationId, stopEpoch: 1 };
      },
      async getSubmission() {
        return null;
      },
      async submitScheduled(botId, input) {
        submitted.push(input.title);
        return {
          botId,
          conversationId: bot.primaryConversationId,
          requestId: input.requestId,
          submissionId: submitted.length,
          status: 'done',
        };
      },
    };
    schedules = createScheduleManager({ host, getRuntime: () => runtime, isOnline: () => true });
    schedules.start();

    // 2032-02-29 is Sunday (holiday); next weekend Feb 29 is 2048 (16y away > 12y search bound).
    const rareTask = await schedules.execute(bot, {
      action: 'create',
      title: '闰年周末任务',
      prompt: '罕见执行',
      repeat: 'cron',
      cron: '0 9 29 2 *',
      calendarFilter: 'statutoryHoliday',
    });
    const dailyTask = await schedules.execute(bot, {
      action: 'create',
      title: '正常每日任务',
      prompt: '正常执行',
      repeat: 'daily',
      time: '09:00',
    });
    const due = epochMs(zoneId, 2032, 2, 29, 9, 0);
    assert.equal(rareTask.task.nextRunAt, due);
    assert.equal(dailyTask.task.nextRunAt, due);

    t.mock.timers.tick(60_000);
    await flushMicrotasks(80);

    // Both tasks fired their 2032-02-29 09:00 occurrence; rareTask disabled itself instead of stalling dailyTask.
    assert.deepEqual(submitted.slice().sort(), ['正常每日任务', '闰年周末任务']);

    const rareAfter = await schedules.execute(bot, { action: 'get', id: rareTask.task.id });
    assert.equal(rareAfter.task.enabled, false);
    assert.equal(rareAfter.task.nextRunAt, 0);
    assert.deepEqual(rareAfter.task.nextRuns, []);

    const dailyAfter = await schedules.execute(bot, { action: 'get', id: dailyTask.task.id });
    assert.equal(dailyAfter.task.enabled, true);
    assert.equal(dailyAfter.task.nextRunAt, epochMs(zoneId, 2032, 3, 1, 9, 0));
  } finally {
    await schedules?.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
