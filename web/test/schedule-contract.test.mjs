import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SCHEDULE_ALARM_MODES,
  SCHEDULE_CALENDAR_FILTERS,
  SCHEDULE_CRON_MAX_LEN,
  SCHEDULE_DELIVERIES,
  SCHEDULE_INTERVAL_MAX,
  SCHEDULE_INTERVAL_MIN,
  SCHEDULE_MISSED_POLICIES,
  SCHEDULE_MULTI_TIME_REPEATS,
  SCHEDULE_MUTABLE_KEYS,
  SCHEDULE_MUTABLE_PROPERTIES,
  SCHEDULE_REPEATS as CONTRACT_SCHEDULE_REPEATS,
  SCHEDULE_TIMES_MAX,
  SCHEDULE_TOOL_PROPERTIES,
  operations,
} from '../../center-contract/operations/automation.js';
import { BASE_BEHAVIOR_PROMPT } from '../../host-core/bot-prompt.js';
import { SCHEDULE_REPEATS as CALENDAR_SCHEDULE_REPEATS } from '../../host-core/schedule-calendar.js';
import {
  normalizeScheduleControlParams,
  normalizeScheduleTaskInput,
  sanitizeScheduleReceipt,
  validateScheduleTaskFields,
} from '../../host-core/schedule-protocol.js';
import { createScheduleTools } from '../../host-core/schedule-tools.js';
import { PrimaryIndex } from '../../host-core/runtime-docs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SAMPLE_UUID = '11111111-1111-4111-8111-111111111111';

test('schedule contract schema aligns across center-contract, schedule-calendar, and schedule_task without Host->server imports', () => {
  assert.deepEqual([...CONTRACT_SCHEDULE_REPEATS].sort(), [...CALENDAR_SCHEDULE_REPEATS].sort());
  assert.deepEqual([...CONTRACT_SCHEDULE_REPEATS], [
    'once',
    'daily',
    'weekly',
    'monthly',
    'statutoryWorkday',
    'statutoryHoliday',
    'cron',
    'interval',
  ]);
  assert.deepEqual([...SCHEDULE_MULTI_TIME_REPEATS], [
    'daily',
    'weekly',
    'monthly',
    'statutoryWorkday',
    'statutoryHoliday',
  ]);
  assert.deepEqual([...SCHEDULE_CALENDAR_FILTERS], ['all', 'statutoryWorkday', 'statutoryHoliday']);
  assert.deepEqual([...SCHEDULE_DELIVERIES], ['always', 'onChange', 'silent']);
  assert.deepEqual([...SCHEDULE_MISSED_POLICIES], ['skip', 'once']);
  assert.deepEqual([...SCHEDULE_ALARM_MODES], ['exact', 'alarmClock']);
  assert.equal(SCHEDULE_INTERVAL_MIN, 1);
  assert.equal(SCHEDULE_INTERVAL_MAX, 525600);
  assert.equal(SCHEDULE_TIMES_MAX, 24);
  assert.equal(SCHEDULE_CRON_MAX_LEN, 256);

  const byName = new Map(operations.map((op) => [op.name, op]));
  const createOp = byName.get('automation_schedule_create');
  const updateOp = byName.get('automation_schedule_update');
  assert.ok(createOp);
  assert.ok(updateOp);
  assert.deepEqual(createOp.inputSchema.required, ['title', 'prompt', 'repeat']);
  assert.deepEqual(updateOp.inputSchema.required, ['id', 'revision']);
  assert.equal(createOp.inputSchema.properties.date.type, 'string');
  assert.ok(Array.isArray(updateOp.inputSchema.properties.date.anyOf));

  const [scheduleTool] = createScheduleTools({
    host: { deviceId: 'dev-local', getBot: () => null, listBots: () => [] },
    getHarness: () => null,
    schedules: { execute: async () => ({}) },
  });
  assert.deepEqual(scheduleTool.parameters.properties, { ...SCHEDULE_TOOL_PROPERTIES });
  assert.equal(scheduleTool.parameters.additionalProperties, false);
  assert.equal(scheduleTool.parameters.properties.action.enum.includes('requestExactAlarm'), false);

  for (const key of SCHEDULE_MUTABLE_KEYS) {
    assert.ok(Object.hasOwn(createOp.inputSchema.properties, key), `create missing ${key}`);
    assert.ok(Object.hasOwn(updateOp.inputSchema.properties, key), `update missing ${key}`);
    assert.ok(Object.hasOwn(scheduleTool.parameters.properties, key), `schedule_task missing ${key}`);
    if (key !== 'date') {
      assert.deepEqual(createOp.inputSchema.properties[key], SCHEDULE_MUTABLE_PROPERTIES[key]);
      assert.deepEqual(updateOp.inputSchema.properties[key], SCHEDULE_MUTABLE_PROPERTIES[key]);
      assert.deepEqual(scheduleTool.parameters.properties[key], SCHEDULE_MUTABLE_PROPERTIES[key]);
    }
  }

  for (const forbidden of ['cronFields', 'intervalAnchorAt', 'deleteAfterRun']) {
    assert.equal(Object.hasOwn(createOp.inputSchema.properties, forbidden), false);
    assert.equal(Object.hasOwn(updateOp.inputSchema.properties, forbidden), false);
    assert.equal(Object.hasOwn(scheduleTool.parameters.properties, forbidden), false);
  }

  // Host files must never depend on center-server.
  for (const rel of ['host-core/schedule-protocol.js', 'host-core/schedule-tools.js']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /center-server/);
  }
  const protocolSrc = fs.readFileSync(path.join(ROOT, 'host-core/schedule-protocol.js'), 'utf8');
  assert.match(protocolSrc, /compileScheduleCron/);
});

test('schedule-protocol validates all repeat modes, mutual exclusions, bounds, update formats, and receipt sanitization', () => {
  const maxTimes = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:15`);
  const tooManyTimes = [...maxTimes, '00:45'];

  // Valid creates across legacy + new modes.
  for (const valid of [
    { action: 'create', title: 'Once', prompt: 'Run once', repeat: 'once', time: '09:00' },
    { action: 'create', title: 'Once Dated', prompt: 'Run once', repeat: 'once', time: '09:00', date: '2028-02-29' },
    { action: 'create', title: 'Daily Time', prompt: 'Run daily', repeat: 'daily', time: '09:00' },
    { action: 'create', title: 'Daily Times', prompt: 'Run multi', repeat: 'daily', times: maxTimes, delivery: 'onChange', missedPolicy: 'once' },
    { action: 'create', title: 'Weekly Times', prompt: 'Run weekly', repeat: 'weekly', weekdays: [1, 3, 5], times: ['08:00', '20:00'] },
    { action: 'create', title: 'Monthly Times', prompt: 'Run monthly', repeat: 'monthly', monthDay: 15, times: ['10:30', '18:30'] },
    { action: 'create', title: 'Workday Times', prompt: 'Run workday', repeat: 'statutoryWorkday', times: ['09:00', '17:30'], delivery: 'silent' },
    { action: 'create', title: 'Holiday Times', prompt: 'Run holiday', repeat: 'statutoryHoliday', times: ['10:00'], delivery: 'always', missedPolicy: 'skip' },
    { action: 'create', title: 'Cron', prompt: 'Run cron', repeat: 'cron', cron: '0 8-20/4 * * *' },
    { action: 'create', title: 'Cron named range', prompt: 'P', repeat: 'cron', cron: '0 8 * JAN-MAR MON-FRI' },
    { action: 'create', title: 'Cron Workday', prompt: 'Run cron', repeat: 'cron', cron: '0 8-20/4 * * *', calendarFilter: 'statutoryWorkday' },
    { action: 'create', title: 'Cron All', prompt: 'Run cron', repeat: 'cron', cron: '*/15 9-17 * * 1-5', calendarFilter: 'all' },
    { action: 'create', title: 'Interval Min', prompt: 'Run interval', repeat: 'interval', intervalMinutes: 1 },
    { action: 'create', title: 'Interval Max', prompt: 'Run interval', repeat: 'interval', intervalMinutes: 525600, missedPolicy: 'once', alarmMode: 'exact', vibrate: false },
  ]) {
    const normalized = normalizeScheduleTaskInput(valid);
    assert.equal(normalized.action, 'create');
    assert.equal(normalized.repeat, valid.repeat);
    assert.doesNotThrow(() => validateScheduleTaskFields(normalized));
  }

  // Legacy deleteAfterRun flag remains accepted and stripped by schedule-protocol.
  const withLegacy = normalizeScheduleTaskInput({
    action: 'create',
    title: 'Legacy',
    prompt: 'Keep compat',
    repeat: 'cron',
    cron: '0 8-20/4 * * *',
    deleteAfterRun: false,
  });
  assert.equal(Object.hasOwn(withLegacy, 'deleteAfterRun'), false);

  // Invalid creates across modes and constraints.
  for (const invalidInput of [
    { action: 'create', title: 'Missing schedule', prompt: 'P', repeat: 'once' },
    { action: 'create', title: 'Once with times', prompt: 'P', repeat: 'once', times: ['08:00'] },
    { action: 'create', title: 'Once null date', prompt: 'P', repeat: 'once', time: '08:00', date: null },
    { action: 'create', title: 'Once bad date', prompt: 'P', repeat: 'once', time: '08:00', date: '2027-02-29' },
    { action: 'create', title: 'Daily neither', prompt: 'P', repeat: 'daily' },
    { action: 'create', title: 'Daily both', prompt: 'P', repeat: 'daily', time: '08:00', times: ['08:00'] },
    { action: 'create', title: 'Times empty', prompt: 'P', repeat: 'daily', times: [] },
    { action: 'create', title: 'Times dup', prompt: 'P', repeat: 'daily', times: ['08:00', '08:00'] },
    { action: 'create', title: 'Times 25', prompt: 'P', repeat: 'daily', times: tooManyTimes },
    { action: 'create', title: 'Times bad', prompt: 'P', repeat: 'daily', times: ['8:00'] },
    { action: 'create', title: 'Daily date', prompt: 'P', repeat: 'daily', time: '08:00', date: '2028-02-29' },
    { action: 'create', title: 'Daily calendarFilter', prompt: 'P', repeat: 'daily', time: '08:00', calendarFilter: 'all' },
    { action: 'create', title: 'Cron missing expr', prompt: 'P', repeat: 'cron' },
    { action: 'create', title: 'Cron with time', prompt: 'P', repeat: 'cron', cron: '0 8-20/4 * * *', time: '08:00' },
    { action: 'create', title: 'Cron with times', prompt: 'P', repeat: 'cron', cron: '0 8-20/4 * * *', times: ['08:00'] },
    { action: 'create', title: 'Cron with interval', prompt: 'P', repeat: 'cron', cron: '0 8-20/4 * * *', intervalMinutes: 30 },
    { action: 'create', title: 'Cron 6 fields', prompt: 'P', repeat: 'cron', cron: '0 0 8 * * *' },
    { action: 'create', title: 'Cron macro', prompt: 'P', repeat: 'cron', cron: '@daily' },
    { action: 'create', title: 'Cron invalid dow', prompt: 'P', repeat: 'cron', cron: '0 8 * * MONDAY' },
    { action: 'create', title: 'Cron too long', prompt: 'P', repeat: 'cron', cron: '1,'.repeat(130) + '2 * * * *' },
    { action: 'create', title: 'Cron bad filter', prompt: 'P', repeat: 'cron', cron: '0 8-20/4 * * *', calendarFilter: 'workday' },
    { action: 'create', title: 'Interval missing', prompt: 'P', repeat: 'interval' },
    { action: 'create', title: 'Interval 0', prompt: 'P', repeat: 'interval', intervalMinutes: 0 },
    { action: 'create', title: 'Interval negative', prompt: 'P', repeat: 'interval', intervalMinutes: -5 },
    { action: 'create', title: 'Interval > max', prompt: 'P', repeat: 'interval', intervalMinutes: 525601 },
    { action: 'create', title: 'Interval float', prompt: 'P', repeat: 'interval', intervalMinutes: 15.5 },
    { action: 'create', title: 'Interval string', prompt: 'P', repeat: 'interval', intervalMinutes: '15' },
    { action: 'create', title: 'Interval with time', prompt: 'P', repeat: 'interval', intervalMinutes: 15, time: '08:00' },
    { action: 'create', title: 'Interval with times', prompt: 'P', repeat: 'interval', intervalMinutes: 15, times: ['08:00'] },
    { action: 'create', title: 'Interval with cron', prompt: 'P', repeat: 'interval', intervalMinutes: 15, cron: '0 8 * * *' },
    { action: 'create', title: 'Interval with filter', prompt: 'P', repeat: 'interval', intervalMinutes: 15, calendarFilter: 'all' },
    { action: 'create', title: 'Bad delivery', prompt: 'P', repeat: 'daily', time: '08:00', delivery: 'mute' },
    { action: 'create', title: 'Bad missedPolicy', prompt: 'P', repeat: 'daily', time: '08:00', missedPolicy: 'always' },
    { action: 'create', title: 'Exposed cronFields', prompt: 'P', repeat: 'cron', cron: '0 8-20/4 * * *', cronFields: {} },
    { action: 'create', title: 'Exposed intervalAnchorAt', prompt: 'P', repeat: 'interval', intervalMinutes: 30, intervalAnchorAt: 1000 },
  ]) {
    assert.throws(
      () => normalizeScheduleTaskInput(invalidInput),
      (err) => err?.code === 'INVALID_ARGUMENT',
      `expected INVALID_ARGUMENT for ${invalidInput.title}`,
    );
  }

  // Update immediately validates supplied field formats & intra-patch conflicts, while allowing partial patches for Host merge.
  for (const validPatch of [
    { date: null },
    { repeat: 'daily', date: null },
    { times: ['08:00', '20:00'] },
    { cron: '0 8-20/4 * * *' },
    { calendarFilter: 'statutoryWorkday' },
    { intervalMinutes: 60 },
    { delivery: 'onChange', missedPolicy: 'once' },
    { repeat: 'cron' },
    { repeat: 'interval' },
  ]) {
    const out = normalizeScheduleControlParams({
      botId: 'bot-1',
      input: { action: 'update', id: SAMPLE_UUID, revision: 1, ...validPatch },
    });
    assert.equal(out.input.action, 'update');
  }

  for (const invalidPatch of [
    { title: '   ' },
    { prompt: '' },
    { skills: ['../bad'] },
    { repeat: 'hourly' },
    { time: '24:00' },
    { time: '08:00', times: ['08:00'] },
    { times: [] },
    { times: ['08:00', '08:00'] },
    { times: tooManyTimes },
    { date: '2027-02-29' },
    { weekdays: [] },
    { weekdays: [1, 1] },
    { weekday: 8 },
    { repeat: 'weekly', weekday: 1, weekdays: [1, 2] },
    { repeat: 'daily', monthDay: 15 },
    { repeat: 'monthly', weekdays: [2] },
    { monthDay: 32 },
    { cron: 'not-cron' },
    { cron: '0 8-20/4 * * *', time: '08:00' },
    { calendarFilter: 'invalid' },
    { calendarFilter: 'all', times: ['08:00'] },
    { intervalMinutes: 0 },
    { intervalMinutes: 525601 },
    { intervalMinutes: 30, time: '08:00' },
    { times: ['08:00'], date: '2028-02-29' },
    { repeat: 'once', times: ['08:00'] },
    { repeat: 'daily', date: '2028-02-29' },
    { repeat: 'cron', time: '08:00' },
    { repeat: 'interval', calendarFilter: 'all' },
    { delivery: 'unknown' },
    { missedPolicy: 'unknown' },
    { alarmMode: 'loud' },
    { vibrate: 'yes' },
    { cronFields: {} },
    { intervalAnchorAt: 1000 },
  ]) {
    assert.throws(
      () => normalizeScheduleTaskInput({ action: 'update', id: SAMPLE_UUID, revision: 1, ...invalidPatch }),
      (err) => err?.code === 'INVALID_ARGUMENT',
      `expected INVALID_ARGUMENT for update patch ${JSON.stringify(invalidPatch)}`,
    );
  }

  // Receipt sanitization strips cronFields and intervalAnchorAt while keeping nextRunAt/nextRuns untouched.
  const cleanReceipt = { task: { id: SAMPLE_UUID, nextRunAt: 1000, nextRuns: [1000] } };
  assert.equal(sanitizeScheduleReceipt(cleanReceipt), cleanReceipt);
  const dirtyReceipt = sanitizeScheduleReceipt({
    task: { id: SAMPLE_UUID, nextRunAt: 1000, nextRuns: [1000], cronFields: { a: 1 }, intervalAnchorAt: 500 },
    tasks: [{ id: SAMPLE_UUID, cronFields: { a: 1 }, intervalAnchorAt: 500 }],
  });
  assert.equal(Object.hasOwn(dirtyReceipt.task, 'cronFields'), false);
  assert.equal(Object.hasOwn(dirtyReceipt.task, 'intervalAnchorAt'), false);
  assert.deepEqual(dirtyReceipt.task.nextRuns, [1000]);
  assert.equal(Object.hasOwn(dirtyReceipt.tasks[0], 'cronFields'), false);
  assert.equal(Object.hasOwn(dirtyReceipt.tasks[0], 'intervalAnchorAt'), false);
});

test('schedule_task tool validates before remote dispatch, blocks forbidden params/actions, and sanitizes receipts', async () => {
  const remoteCalls = [];
  const fakeBot = { deviceId: 'dev-local', botId: 'bot-1', primaryConversationId: 'conv-1', archivedAt: null };
  const fakeHost = {
    deviceId: 'dev-local',
    getBot: (id) => (id === 'bot-1' ? fakeBot : null),
    listBots: () => [fakeBot],
  };
  const fakeHarness = {
    async snapshot(doc) {
      if (doc === PrimaryIndex) return { byPrimary: { 'conv-1': 1 } };
      return null;
    },
  };
  const [tool] = createScheduleTools({
    host: fakeHost,
    getHarness: () => fakeHarness,
    schedules: { execute: async () => { throw new Error('local execute should not be called'); } },
    collaboration: {
      async scheduleTask(call) {
        remoteCalls.push(call);
        return {
          task: {
            id: SAMPLE_UUID,
            repeat: 'cron',
            cron: '0 8-20/4 * * *',
            nextRunAt: 1000,
            nextRuns: [1000, 2000, 3000, 4000, 5000],
            cronFields: { internal: true },
            intervalAnchorAt: 999,
          },
        };
      },
    },
  });

  for (const badArgs of [
    { action: 'requestExactAlarm', deviceId: 'dev-remote', botId: 'bot-remote' },
    { action: 'create', deviceId: 'dev-remote', botId: 'bot-remote', title: 'T', prompt: 'P', repeat: 'daily', time: '08:00', deleteAfterRun: false },
    { action: 'create', deviceId: 'dev-remote', botId: 'bot-remote', title: 'T', prompt: 'P', repeat: 'cron', cron: '0 8-20/4 * * *', cronFields: {} },
    { action: 'create', deviceId: 'dev-remote', botId: 'bot-remote', title: 'T', prompt: 'P', repeat: 'interval', intervalMinutes: 30, intervalAnchorAt: 1 },
    { action: 'update', deviceId: 'dev-remote', botId: 'bot-remote', id: SAMPLE_UUID, revision: 1 },
    { action: 'update', deviceId: 'dev-remote', botId: 'bot-remote', id: SAMPLE_UUID, revision: 1, cron: 'bad-cron' },
    { action: 'update', deviceId: 'dev-remote', botId: 'bot-remote', id: SAMPLE_UUID, revision: 1, time: '08:00', times: ['08:00'] },
  ]) {
    const res = await tool.execute(badArgs, { conversationId: 1, taskId: 1 }, {});
    assert.equal(res.isError, true);
    assert.equal(JSON.parse(res.output[0].text).code, 'INVALID_ARGUMENT');
  }
  assert.equal(remoteCalls.length, 0);

  const okRes = await tool.execute(
    {
      action: 'create',
      deviceId: 'dev-remote',
      botId: 'bot-remote',
      title: 'Remote Cron',
      prompt: 'Check status',
      repeat: 'cron',
      cron: '0 8-20/4 * * *',
      calendarFilter: 'statutoryWorkday',
      delivery: 'onChange',
      missedPolicy: 'once',
    },
    { conversationId: 1, taskId: 2 },
    {},
  );
  assert.equal(okRes.isError, undefined);
  assert.equal(remoteCalls.length, 1);
  const parsed = JSON.parse(okRes.output[0].text);
  assert.equal(parsed.task.nextRuns.length, 5);
  assert.equal(Object.hasOwn(parsed.task, 'cronFields'), false);
  assert.equal(Object.hasOwn(parsed.task, 'intervalAnchorAt'), false);
});

test('bot prompt and docs gate schedule_task availability, give 0 8-20/4 * * *, clarify cron vs interval, and forbid shell scheduling', () => {
  const adaptationDoc = fs.readFileSync(path.join(ROOT, 'docs/bot-prompt-adaptation.md'), 'utf8');
  const mcpDoc = fs.readFileSync(path.join(ROOT, 'docs/pibot-mcp.md'), 'utf8');

  // Availability condition so Bots without schedule_task (e.g. dedicated Google Bot) never promise scheduling.
  assert.match(BASE_BEHAVIOR_PROMPT, /Only when schedule_task is available/i);
  assert.match(BASE_BEHAVIOR_PROMPT, /dedicated Google Workspace assistant/i);
  assert.match(BASE_BEHAVIOR_PROMPT, /never promise.*scheduled tasks/i);
  assert.match(BASE_BEHAVIOR_PROMPT, /Only when deferred automation_\* tools are available/i);

  // Concrete cron example, accurate cron vs interval distinction, delivery/missedPolicy/nextRuns, and no shell.
  for (const text of [BASE_BEHAVIOR_PROMPT, adaptationDoc, mcpDoc]) {
    assert.ok(text.includes('0 8-20/4 * * *'), 'must include 0 8-20/4 * * * example');
    assert.match(text, /intervalMinutes/);
    assert.match(text, /calendarFilter/);
    assert.match(text, /onChange/);
    assert.match(text, /\(pass\)/);
    assert.match(text, /silent/);
    assert.match(text, /missedPolicy/);
    assert.match(text, /nextRuns/);
    assert.match(text, /shell/i);
  }
  assert.match(BASE_BEHAVIOR_PROMPT, /Never claim a cron expression represents "every arbitrary elapsed duration"/i);
  assert.match(adaptationDoc, /不代表“每隔任意时长”|不谎称“每隔任意时长”/);
  assert.match(mcpDoc, /不代表“每隔任意时长”/);
  assert.match(adaptationDoc, /专职 Google/);
  assert.match(mcpDoc, /专职 Google/);
});
