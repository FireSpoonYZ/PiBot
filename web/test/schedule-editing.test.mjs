import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openHost } from '../../host-core/host.js';
import { createScheduleManager } from '../../host-core/host-schedules.js';
import { getDefaultScheduleCalendar, ScheduleRule } from '../../host-core/schedule-calendar.js';
import {
  applyRepeatPresetToDraft,
  buildScheduleSaveAction,
  createDefaultScheduleDraft,
  createScheduleDeleteTarget,
  createScheduleEditDraft,
  formatScheduleListSummary,
  hasScheduleDraftChanges,
  inferIntervalParts,
  intervalPartsToMinutes,
  loadScheduleEditDetail,
  parseScheduleTaskDetail,
  previewScheduleRuns,
  scheduleOnceRefresh,
  scheduleRuleFields,
  scheduleValidationMessage,
  suggestNextScheduleTime,
} from '../src/scheduleEditing.ts';

function createFakeRuntime(host) {
  return {
    async submit(botId) {
      const bot = host.getBot(botId);
      return {
        botId,
        conversationId: bot.primaryConversationId,
        requestId: 'req-unused',
        submissionId: 1,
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
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('one-shot list refresh uses the Host clock, ignores paused and recurring tasks, and can be cancelled', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 50_000 });
  const clock = { now: 10_000, sampledAt: 49_000 };
  const once = { repeat: 'once', enabled: true, nextRunAt: 12_000 };
  const ignored = [{ ...once, enabled: false }, { ...once, repeat: 'daily' }];
  let refreshes = 0;
  const refresh = () => { refreshes++; };
  assert.equal(scheduleOnceRefresh(ignored, clock, refresh), undefined);
  const cancel = scheduleOnceRefresh([once], clock, refresh);
  cancel();
  scheduleOnceRefresh([...ignored, { ...once, nextRunAt: 15_000 }, once], clock, refresh);
  t.mock.timers.tick(1_000);
  assert.equal(refreshes, 0);
  t.mock.timers.tick(500);
  assert.equal(refreshes, 1);
});

test('schedule editing: title-only edit preserves all reminder combinations on real SQLite and enforces CAS/isolation', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-31T00:00:00Z') });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-edit-combos-'));
  const host = openHost({ dataRoot });
  const options = { host, getRuntime: () => createFakeRuntime(host), isOnline: () => true };
  let schedules = createScheduleManager(options);
  schedules.start();
  try {
    const botA = host.createBot({
      requestId: 'req-bot-a',
      role: 'BotA',
      cwd: dataRoot,
      makePrimary: true,
    });
    const botB = host.createBot({
      requestId: 'req-bot-b',
      role: 'BotB',
      cwd: dataRoot,
      makePrimary: false,
    });

    const alarmModes = ['alarmClock', 'exact'];
    const booleans = [false, true];
    const records = [];

    for (const alarmMode of alarmModes) {
      for (const vibrate of booleans) {
        const label = `${alarmMode}-${vibrate}`;
        const createBuilt = buildScheduleSaveAction(
          'new',
          {
            title: `Original ${label}`,
            prompt: `Prompt ${label}`,
            repeat: 'once',
            time: '09:30',
            date: '2028-05-01',
            weekdays: [1, 2, 3, 4, 5],
            monthDay: 1,
            alarmMode,
            vibrate,
          },
          null,
        );
        assert.equal(createBuilt.ok, true);
        assert.equal(createBuilt.input.action, 'create');

        const created = await schedules.execute(botA, createBuilt.input);
        records.push({
          id: created.task.id,
          alarmMode,
          vibrate,
          prompt: `Prompt ${label}`,
          updatedTitle: `Renamed ${label}`,
        });
      }
    }
    assert.equal(records.length, 4);

    const listed = await schedules.execute(botA, { action: 'list', limit: 50 });
    assert.equal(listed.tasks.length, 4);

    for (const rec of records) {
      const listRow = listed.tasks.find((item) => item.id === rec.id);
      assert.ok(listRow);
      // Simulate Android uiScheduleTask list summary: prompt is enriched, but reminder fields are absent.
      const androidLikeSummary = { ...listRow, prompt: rec.prompt };
      assert.equal(Object.hasOwn(androidLikeSummary, 'alarmMode'), false);
      assert.equal(Object.hasOwn(androidLikeSummary, 'vibrate'), false);
      assert.equal(Object.hasOwn(androidLikeSummary, 'deleteAfterRun'), false);

      let getCalls = 0;
      const loaded = await loadScheduleEditDetail(
        androidLikeSummary.id,
        () => {
          getCalls += 1;
          return schedules.execute(botA, { action: 'get', id: androidLikeSummary.id });
        },
        () => true,
      );
      assert.equal(getCalls, 1);
      assert.equal(loaded.status, 'ok');
      assert.equal(loaded.edit.draft.alarmMode, rec.alarmMode);
      assert.equal(loaded.edit.draft.vibrate, rec.vibrate);
      assert.ok(!Object.hasOwn(loaded.edit.draft, 'deleteAfterRun'));

      const editedDraft = { ...loaded.edit.draft, title: rec.updatedTitle };
      assert.equal(hasScheduleDraftChanges(editedDraft, loaded.edit.baseline), true);

      const updateBuilt = buildScheduleSaveAction('edit', editedDraft, loaded.edit.baseline);
      assert.equal(updateBuilt.ok, true);
      assert.deepEqual(updateBuilt.input, {
        action: 'update',
        id: rec.id,
        revision: 1,
        title: rec.updatedTitle,
      });

      await schedules.execute(botA, updateBuilt.input);
    }

    // Reopen SQLite-backed schedule manager to prove durability of the reminder settings.
    await schedules.close();
    schedules = createScheduleManager(options);
    schedules.start();

    for (const rec of records) {
      const persisted = await schedules.execute(botA, { action: 'get', id: rec.id });
      assert.equal(persisted.task.title, rec.updatedTitle);
      assert.equal(persisted.task.prompt, rec.prompt);
      assert.equal(persisted.task.revision, 2);
      assert.equal(persisted.task.repeat, 'once');
      assert.equal(persisted.task.time, '09:30');
      assert.equal(persisted.task.date, '2028-05-01');
      assert.equal(persisted.task.alarmMode, rec.alarmMode);
      assert.equal(persisted.task.vibrate, rec.vibrate);
      assert.ok(!Object.hasOwn(persisted.task, 'deleteAfterRun'));
    }

    // Cross-bot get is rejected and stale CAS revision is rejected.
    await assert.rejects(
      () => schedules.execute(botB, { action: 'get', id: records[0].id }),
      (err) => err?.code === 'NOT_FOUND',
    );
    await assert.rejects(
      () =>
        schedules.execute(botA, {
          action: 'update',
          id: records[0].id,
          revision: 1,
          title: 'Stale revision edit',
        }),
      (err) => err?.code === 'REQUEST_CONFLICT',
    );
  } finally {
    await schedules?.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('schedule editing: minimal diffs, date:null, blank dates, legacy weekday, repeat transitions, no-op, and no edit->create fallback', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-31T00:00:00Z') });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-edit-diffs-'));
  const host = openHost({ dataRoot });
  const schedules = createScheduleManager({
    host,
    getRuntime: () => createFakeRuntime(host),
    isOnline: () => true,
  });
  schedules.start();
  try {
    const bot = host.createBot({
      requestId: 'req-bot-diffs',
      role: 'DiffBot',
      cwd: dataRoot,
      makePrimary: true,
    });

    // 1. Dated once task: no-op returns null, clearing date emits date:null, switching to daily drops date.
    const datedCreated = await schedules.execute(bot, {
      action: 'create',
      title: 'Once dated',
      prompt: 'Send report',
      repeat: 'once',
      date: '2028-05-01',
      time: '10:00',
      alarmMode: 'exact',
      vibrate: true,
      deleteAfterRun: true,
    });
    const datedDetail = parseScheduleTaskDetail(
      await schedules.execute(bot, { action: 'get', id: datedCreated.task.id }),
      datedCreated.task.id,
    );
    assert.ok(datedDetail);
    const datedEdit = createScheduleEditDraft(datedDetail);

    // No-op (unchanged or only trailing spaces) does not emit an empty update.
    assert.equal(hasScheduleDraftChanges(datedEdit.draft, datedEdit.baseline), false);
    assert.deepEqual(buildScheduleSaveAction('edit', datedEdit.draft, datedEdit.baseline), {
      ok: true,
      input: null,
    });
    assert.deepEqual(
      buildScheduleSaveAction('edit', { ...datedEdit.draft, title: '  Once dated  ' }, datedEdit.baseline),
      { ok: true, input: null },
    );

    // Never falls back to create when edit baseline is missing or mismatched.
    assert.deepEqual(buildScheduleSaveAction('edit', datedEdit.draft, null), {
      ok: false,
      issue: 'missing_edit_baseline',
    });
    assert.deepEqual(
      buildScheduleSaveAction('edit', { ...datedEdit.draft, id: '00000000-0000-4000-8000-000000000000' }, datedEdit.baseline),
      { ok: false, issue: 'missing_edit_baseline' },
    );
    assert.deepEqual(
      buildScheduleSaveAction('edit', { ...datedEdit.draft, revision: 99 }, datedEdit.baseline),
      { ok: false, issue: 'missing_edit_baseline' },
    );
    assert.deepEqual(
      buildScheduleSaveAction('edit', datedEdit.draft, { ...datedEdit.baseline, revision: 0 }),
      { ok: false, issue: 'missing_edit_baseline' },
    );

    // Clearing date on a dated once task emits date:null only.
    const clearDateBuilt = buildScheduleSaveAction('edit', { ...datedEdit.draft, date: '' }, datedEdit.baseline);
    assert.equal(clearDateBuilt.ok, true);
    assert.deepEqual(clearDateBuilt.input, {
      action: 'update',
      id: datedCreated.task.id,
      revision: 1,
      date: null,
    });
    await schedules.execute(bot, clearDateBuilt.input);

    // Now the task is an undated once task: editing title while leaving date blank must NOT emit date or date:null.
    const undatedDetail = parseScheduleTaskDetail(
      await schedules.execute(bot, { action: 'get', id: datedCreated.task.id }),
      datedCreated.task.id,
    );
    assert.ok(undatedDetail);
    assert.equal(undatedDetail.date, undefined);
    const undatedEdit = createScheduleEditDraft(undatedDetail);
    const titleOnlyUndated = buildScheduleSaveAction(
      'edit',
      { ...undatedEdit.draft, title: 'Once undated', date: '' },
      undatedEdit.baseline,
    );
    assert.deepEqual(titleOnlyUndated, {
      ok: true,
      input: {
        action: 'update',
        id: datedCreated.task.id,
        revision: 2,
        title: 'Once undated',
      },
    });
    assert.equal(Object.hasOwn(titleOnlyUndated.input, 'date'), false);
    await schedules.execute(bot, titleOnlyUndated.input);

    // Setting a date on an undated once task emits date: 'YYYY-MM-DD', and switching repeat to daily omits date.
    const afterTitleDetail = parseScheduleTaskDetail(
      await schedules.execute(bot, { action: 'get', id: datedCreated.task.id }),
      datedCreated.task.id,
    );
    const afterTitleEdit = createScheduleEditDraft(afterTitleDetail);
    const addDateBuilt = buildScheduleSaveAction(
      'edit',
      { ...afterTitleEdit.draft, date: '2028-06-15' },
      afterTitleEdit.baseline,
    );
    assert.deepEqual(addDateBuilt, {
      ok: true,
      input: {
        action: 'update',
        id: datedCreated.task.id,
        revision: 3,
        date: '2028-06-15',
      },
    });
    await schedules.execute(bot, addDateBuilt.input);

    const redatedDetail = parseScheduleTaskDetail(
      await schedules.execute(bot, { action: 'get', id: datedCreated.task.id }),
      datedCreated.task.id,
    );
    const redatedEdit = createScheduleEditDraft(redatedDetail);
    const toDailyBuilt = buildScheduleSaveAction(
      'edit',
      { ...redatedEdit.draft, repeat: 'daily' },
      redatedEdit.baseline,
    );
    assert.deepEqual(toDailyBuilt, {
      ok: true,
      input: {
        action: 'update',
        id: datedCreated.task.id,
        revision: 4,
        repeat: 'daily',
      },
    });
    assert.equal(Object.hasOwn(toDailyBuilt.input, 'date'), false);
    await schedules.execute(bot, toDailyBuilt.input);
    const dailyPersisted = await schedules.execute(bot, { action: 'get', id: datedCreated.task.id });
    assert.equal(dailyPersisted.task.repeat, 'daily');
    assert.equal(dailyPersisted.task.date, undefined);
    assert.equal(dailyPersisted.task.alarmMode, 'exact');
    assert.equal(dailyPersisted.task.vibrate, true);
    assert.ok(!Object.hasOwn(dailyPersisted.task, 'deleteAfterRun'));

    // 2. Switching daily -> weekly (even with default [1]) and daily -> monthly (even with default monthDay: 1) must include rule fields.
    const dailyDetail = parseScheduleTaskDetail(dailyPersisted, datedCreated.task.id);
    const dailyEdit = createScheduleEditDraft(dailyDetail);
    // Switching daily -> weekly -> daily leaves no changes.
    assert.equal(
      hasScheduleDraftChanges({ ...dailyEdit.draft, weekdays: [2, 4] }, dailyEdit.baseline),
      false,
    );
    const toWeeklyBuilt = buildScheduleSaveAction(
      'edit',
      { ...dailyEdit.draft, repeat: 'weekly', weekdays: [1] },
      dailyEdit.baseline,
    );
    assert.deepEqual(toWeeklyBuilt, {
      ok: true,
      input: {
        action: 'update',
        id: datedCreated.task.id,
        revision: 5,
        repeat: 'weekly',
        weekdays: [1],
      },
    });
    await schedules.execute(bot, toWeeklyBuilt.input);

    const weeklyDetail = parseScheduleTaskDetail(
      await schedules.execute(bot, { action: 'get', id: datedCreated.task.id }),
      datedCreated.task.id,
    );
    const weeklyEdit = createScheduleEditDraft(weeklyDetail);
    const toMonthlyBuilt = buildScheduleSaveAction(
      'edit',
      { ...weeklyEdit.draft, repeat: 'monthly', monthDay: 1 },
      weeklyEdit.baseline,
    );
    assert.deepEqual(toMonthlyBuilt, {
      ok: true,
      input: {
        action: 'update',
        id: datedCreated.task.id,
        revision: 6,
        repeat: 'monthly',
        monthDay: 1,
      },
    });
    await schedules.execute(bot, toMonthlyBuilt.input);

    const monthlyDetail = parseScheduleTaskDetail(
      await schedules.execute(bot, { action: 'get', id: datedCreated.task.id }),
      datedCreated.task.id,
    );
    const monthlyEdit = createScheduleEditDraft(monthlyDetail);
    const changeMonthDayBuilt = buildScheduleSaveAction(
      'edit',
      { ...monthlyEdit.draft, monthDay: 20 },
      monthlyEdit.baseline,
    );
    assert.deepEqual(changeMonthDayBuilt, {
      ok: true,
      input: {
        action: 'update',
        id: datedCreated.task.id,
        revision: 7,
        monthDay: 20,
      },
    });
    await schedules.execute(bot, changeMonthDayBuilt.input);
    const monthlyAfter = await schedules.execute(bot, { action: 'get', id: datedCreated.task.id });
    assert.equal(monthlyAfter.task.monthDay, 20);

    // Switching monthly -> undated once omits date.
    const monthlyAfterEdit = createScheduleEditDraft(
      parseScheduleTaskDetail(monthlyAfter, datedCreated.task.id),
    );
    const toUndatedOnce = buildScheduleSaveAction(
      'edit',
      { ...monthlyAfterEdit.draft, repeat: 'once', date: '' },
      monthlyAfterEdit.baseline,
    );
    assert.deepEqual(toUndatedOnce, {
      ok: true,
      input: {
        action: 'update',
        id: datedCreated.task.id,
        revision: 8,
        repeat: 'once',
        time: '10:00',
      },
    });
    assert.equal(Object.hasOwn(toUndatedOnce.input, 'date'), false);

    // 3. Legacy weekly task stored with single `weekday: 3` (no `weekdays` array).
    const legacyWeeklyCreated = await schedules.execute(bot, {
      action: 'create',
      title: 'Legacy weekly',
      prompt: 'Check logs',
      repeat: 'weekly',
      weekday: 3,
      time: '08:15',
    });
    const legacyWeeklyDetail = parseScheduleTaskDetail(
      await schedules.execute(bot, { action: 'get', id: legacyWeeklyCreated.task.id }),
      legacyWeeklyCreated.task.id,
    );
    assert.ok(legacyWeeklyDetail);
    assert.equal(legacyWeeklyDetail.weekday, 3);
    assert.equal(legacyWeeklyDetail.weekdays, undefined);
    const legacyWeeklyEdit = createScheduleEditDraft(legacyWeeklyDetail);
    assert.deepEqual(legacyWeeklyEdit.draft.weekdays, [3]);
    assert.equal(legacyWeeklyEdit.customWeekdays, true);

    // Title-only edit preserves legacy weekday: 3 without emitting weekdays.
    const legacyTitleOnly = buildScheduleSaveAction(
      'edit',
      { ...legacyWeeklyEdit.draft, title: 'Legacy weekly v2' },
      legacyWeeklyEdit.baseline,
    );
    assert.deepEqual(legacyTitleOnly, {
      ok: true,
      input: {
        action: 'update',
        id: legacyWeeklyCreated.task.id,
        revision: 1,
        title: 'Legacy weekly v2',
      },
    });
    await schedules.execute(bot, legacyTitleOnly.input);
    const legacyAfterTitle = await schedules.execute(bot, { action: 'get', id: legacyWeeklyCreated.task.id });
    assert.equal(legacyAfterTitle.task.weekday, 3);
    assert.equal(legacyAfterTitle.task.weekdays, undefined);

    // Changing weekdays emits `weekdays: [1, 3]` and cleanly replaces legacy `weekday`.
    const legacyEdit2 = createScheduleEditDraft(
      parseScheduleTaskDetail(legacyAfterTitle, legacyWeeklyCreated.task.id),
    );
    const legacyDaysChange = buildScheduleSaveAction(
      'edit',
      { ...legacyEdit2.draft, weekdays: [3, 1] },
      legacyEdit2.baseline,
    );
    assert.deepEqual(legacyDaysChange, {
      ok: true,
      input: {
        action: 'update',
        id: legacyWeeklyCreated.task.id,
        revision: 2,
        weekdays: [1, 3],
      },
    });
    await schedules.execute(bot, legacyDaysChange.input);
    const legacyAfterDays = await schedules.execute(bot, { action: 'get', id: legacyWeeklyCreated.task.id });
    assert.deepEqual(legacyAfterDays.task.weekdays, [1, 3]);
    assert.equal(legacyAfterDays.task.weekday, undefined);

    // 4. Legacy detail without alarmMode/vibrate still parses and does not emit reminder fields on title-only edit.
    const legacyNoReminders = parseScheduleTaskDetail(
      {
        task: {
          id: '11111111-1111-4111-8111-111111111111',
          revision: 4,
          enabled: true,
          title: 'Old task',
          prompt: '  Keep raw prompt  ',
          repeat: 'daily',
          time: '07:00',
        },
      },
      '11111111-1111-4111-8111-111111111111',
    );
    assert.ok(legacyNoReminders);
    const legacyNoRemEdit = createScheduleEditDraft(legacyNoReminders);
    assert.deepEqual(
      buildScheduleSaveAction('edit', { ...legacyNoRemEdit.draft, title: 'Old task renamed' }, legacyNoRemEdit.baseline),
      {
        ok: true,
        input: {
          action: 'update',
          id: '11111111-1111-4111-8111-111111111111',
          revision: 4,
          title: 'Old task renamed',
        },
      },
    );

    // 5. Create preserves per-client reminder defaults and omits empty date.
    const desktopCreate = buildScheduleSaveAction(
      'new',
      {
        title: 'Desktop once',
        prompt: 'Run',
        repeat: 'once',
        time: '08:00',
        date: '',
        weekdays: [1, 2, 3, 4, 5],
        monthDay: 1,
        alarmMode: 'exact',
        vibrate: false,
      },
      null,
    );
    assert.deepEqual(desktopCreate, {
      ok: true,
      input: {
        action: 'create',
        title: 'Desktop once',
        prompt: 'Run',
        repeat: 'once',
        time: '08:00',
        alarmMode: 'exact',
        vibrate: false,
      },
    });
    assert.equal(Object.hasOwn(desktopCreate.input, 'date'), false);

    // 6. Validation issues on invalid inputs.
    assert.deepEqual(
      buildScheduleSaveAction('new', { ...desktopCreate.input, title: '  ', weekdays: [1], monthDay: 1 }, null),
      { ok: false, issue: 'missing_text' },
    );
    assert.deepEqual(
      buildScheduleSaveAction('new', { ...desktopCreate.input, time: '25:00', weekdays: [1], monthDay: 1 }, null),
      { ok: false, issue: 'invalid_time' },
    );
    assert.deepEqual(
      buildScheduleSaveAction('new', { ...desktopCreate.input, repeat: 'weekly', weekdays: [], monthDay: 1 }, null),
      { ok: false, issue: 'missing_weekdays' },
    );
    assert.deepEqual(
      buildScheduleSaveAction('new', { ...desktopCreate.input, repeat: 'once', date: '2027-02-29', weekdays: [1], monthDay: 1 }, null),
      { ok: false, issue: 'invalid_date' },
    );
  } finally {
    await schedules.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('schedule editing: detail validation rejects malformed payloads and loadScheduleEditDetail drops stale target/session replies', async () => {
  const validTask = {
    id: '22222222-2222-4222-8222-222222222222',
    revision: 3,
    enabled: true,
    title: 'Morning check',
    prompt: 'Check emails',
    repeat: 'daily',
    time: '08:30',
    alarmMode: 'exact',
    vibrate: true,
  };

  assert.ok(parseScheduleTaskDetail({ task: validTask }, validTask.id));
  assert.equal(parseScheduleTaskDetail({ task: validTask }, '33333333-3333-4333-8333-333333333333'), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, revision: 0 } }, validTask.id), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, revision: 1.5 } }, validTask.id), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, prompt: undefined } }, validTask.id), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, prompt: '   ' } }, validTask.id), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, title: '' } }, validTask.id), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, repeat: 'yearly' } }, validTask.id), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, time: '9:30' } }, validTask.id), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, date: '2028-05-01' } }, validTask.id), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, repeat: 'weekly' } }, validTask.id), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, repeat: 'monthly' } }, validTask.id), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, alarmMode: 'loud' } }, validTask.id), null);
  assert.equal(parseScheduleTaskDetail({ task: { ...validTask, vibrate: 'yes' } }, validTask.id), null);

  // Late get returning after switching target bot is discarded as stale.
  let currentBot = 'bot-a';
  const botAGet = deferred();
  const botAPromise = loadScheduleEditDetail(
    validTask.id,
    () => botAGet.promise,
    () => currentBot === 'bot-a',
  );
  currentBot = 'bot-b';
  botAGet.resolve({ task: validTask });
  assert.deepEqual(await botAPromise, { status: 'stale' });

  // Late get from edit session 1 returning after edit session 2 started is discarded; session 2 succeeds.
  let editSession = 1;
  const firstGet = deferred();
  const secondGet = deferred();
  const secondTask = { ...validTask, id: '44444444-4444-4444-8444-444444444444', title: 'Second task' };
  const s1 = editSession;
  const p1 = loadScheduleEditDetail(validTask.id, () => firstGet.promise, () => editSession === s1);
  editSession = 2;
  const s2 = editSession;
  const p2 = loadScheduleEditDetail(secondTask.id, () => secondGet.promise, () => editSession === s2);
  secondGet.resolve({ task: secondTask });
  firstGet.resolve({ task: validTask });
  assert.deepEqual(await p1, { status: 'stale' });
  const r2 = await p2;
  assert.equal(r2.status, 'ok');
  assert.equal(r2.detail.id, secondTask.id);
  assert.equal(r2.edit.baseline.revision, 3);

  // Current get returning a mismatched task ID fails validation cleanly.
  const mismatched = await loadScheduleEditDetail(
    validTask.id,
    async () => ({ task: secondTask }),
    () => true,
  );
  assert.deepEqual(mismatched, { status: 'invalid' });
});

test('schedule editing: edit delete target snapshots get baseline across both revision orders and rounds monthly 12.5', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-31T00:00:00Z') });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-edit-delete-monthday-'));
  const host = openHost({ dataRoot });
  const schedules = createScheduleManager({
    host,
    getRuntime: () => createFakeRuntime(host),
    isOnline: () => true,
  });
  schedules.start();
  try {
    const botA = host.createBot({
      requestId: 'req-bot-a-del',
      role: 'BotA',
      cwd: dataRoot,
      makePrimary: true,
    });
    const botB = host.createBot({
      requestId: 'req-bot-b-del',
      role: 'BotB',
      cwd: dataRoot,
      makePrimary: false,
    });

    // Monthly 12.5 rounds identically in scheduleRuleFields (preview), dirty checks, and save payloads.
    const fractionalMonthlyDraft = {
      title: 'Monthly billing',
      prompt: 'Check invoices',
      repeat: 'monthly',
      time: '09:00',
      weekdays: [1, 2, 3, 4, 5],
      monthDay: 12.5,
      alarmMode: 'alarmClock',
      vibrate: true,
    };
    const ruleFields = scheduleRuleFields(fractionalMonthlyDraft);
    assert.deepEqual(ruleFields, { repeat: 'monthly', time: '09:00', monthDay: 13 });
    assert.equal(ScheduleRule.fromJson(ruleFields).monthDay, 13);
    assert.equal(scheduleRuleFields({ ...fractionalMonthlyDraft, monthDay: 0.2 }).monthDay, 1);
    assert.equal(scheduleRuleFields({ ...fractionalMonthlyDraft, monthDay: 31.8 }).monthDay, 31);

    const createBuilt = buildScheduleSaveAction('new', fractionalMonthlyDraft, null);
    assert.equal(createBuilt.ok, true);
    assert.equal(createBuilt.input.monthDay, 13);
    const created = await schedules.execute(botA, createBuilt.input);
    assert.equal(created.task.monthDay, 13);

    const loadedV1 = await loadScheduleEditDetail(
      created.task.id,
      () => schedules.execute(botA, { action: 'get', id: created.task.id }),
      () => true,
    );
    assert.equal(loadedV1.status, 'ok');
    assert.equal(hasScheduleDraftChanges({ ...loadedV1.edit.draft, monthDay: 12.5 }, loadedV1.edit.baseline), false);
    assert.deepEqual(
      buildScheduleSaveAction('edit', { ...loadedV1.edit.draft, monthDay: 12.5 }, loadedV1.edit.baseline),
      { ok: true, input: null },
    );

    const staleList = await schedules.execute(botA, { action: 'list', limit: 50 });
    assert.equal(staleList.tasks[0].revision, 1);

    // Order 1: background list refreshes to revision 2 while edit still holds get baseline revision 1.
    // Delete target must snapshot baseline id/revision/original title (not refreshed list, not unsaved title).
    const unsavedV1Draft = { ...loadedV1.edit.draft, title: 'Unsaved local title' };
    await schedules.execute(botA, {
      action: 'update',
      id: created.task.id,
      revision: 1,
      title: 'Remote v2 title',
      prompt: 'Updated prompt remotely',
    });
    const refreshedList = await schedules.execute(botA, { action: 'list', limit: 50 });
    assert.equal(refreshedList.tasks[0].revision, 2);

    const deleteTargetV1 = createScheduleDeleteTarget(loadedV1.edit.baseline, unsavedV1Draft);
    assert.deepEqual(deleteTargetV1, {
      id: created.task.id,
      revision: 1,
      title: 'Monthly billing',
    });
    await assert.rejects(
      () => schedules.execute(botA, { action: 'delete', id: deleteTargetV1.id, revision: deleteTargetV1.revision }),
      (err) => err?.code === 'REQUEST_CONFLICT',
    );
    assert.equal((await schedules.execute(botA, { action: 'get', id: created.task.id })).task.revision, 2);

    // Order 2: stale list still holds revision 1 while edit get already loaded revision 2.
    assert.equal(staleList.tasks[0].revision, 1);
    const loadedV2 = await loadScheduleEditDetail(
      created.task.id,
      () => schedules.execute(botA, { action: 'get', id: created.task.id }),
      () => true,
    );
    assert.equal(loadedV2.status, 'ok');
    const unsavedV2Draft = { ...loadedV2.edit.draft, title: 'Unsaved v2 title' };
    const deleteTargetV2 = createScheduleDeleteTarget(loadedV2.edit.baseline, unsavedV2Draft);
    assert.deepEqual(deleteTargetV2, {
      id: created.task.id,
      revision: 2,
      title: 'Remote v2 title',
    });
    assert.equal(createScheduleDeleteTarget(null), null);
    assert.equal(createScheduleDeleteTarget(loadedV2.edit.baseline, { ...unsavedV2Draft, revision: 1 }), null);

    // Ownership boundary: another bot cannot delete botA's schedule.
    await assert.rejects(
      () => schedules.execute(botB, { action: 'delete', id: deleteTargetV2.id, revision: deleteTargetV2.revision }),
      (err) => err?.code === 'REQUEST_CONFLICT',
    );

    const deleted = await schedules.execute(botA, {
      action: 'delete',
      id: deleteTargetV2.id,
      revision: deleteTargetV2.revision,
    });
    assert.equal(deleted.deleted, created.task.id);
    assert.equal((await schedules.execute(botA, { action: 'list', limit: 50 })).tasks.length, 0);
  } finally {
    await schedules.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

const zh = (z) => z;
const en = (_z, e) => e;

test('schedule editing: multi-time (1..24) mutual exclusivity, transitions, validation, and 5-run preview on SQLite', async (t) => {
  const baseNow = Date.parse('2026-04-20T00:30:00Z'); // 2026-04-20 08:30 Asia/Shanghai
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: baseNow });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-edit-multitime-'));
  const host = openHost({ dataRoot });
  const schedules = createScheduleManager({
    host,
    getRuntime: () => createFakeRuntime(host),
    isOnline: () => true,
  });
  schedules.start();
  try {
    const bot = host.createBot({
      requestId: 'req-bot-multi',
      role: 'MultiBot',
      cwd: dataRoot,
      makePrimary: true,
    });

    // Single time emits `time` only; multiple unique times emit sorted `times` only (mutually exclusive).
    const baseDraft = {
      ...createDefaultScheduleDraft({ androidDefaults: false }),
      title: 'Checkpoints',
      prompt: 'Report status',
      repeat: 'daily',
    };
    const singleBuilt = buildScheduleSaveAction('new', { ...baseDraft, time: '09:00', times: ['09:00'] }, null);
    assert.equal(singleBuilt.ok, true);
    assert.equal(singleBuilt.input.time, '09:00');
    assert.equal(Object.hasOwn(singleBuilt.input, 'times'), false);

    const multiBuilt = buildScheduleSaveAction(
      'new',
      { ...baseDraft, time: '18:00', times: ['18:00', '08:00', '12:30'] },
      null,
    );
    assert.equal(multiBuilt.ok, true);
    assert.deepEqual(multiBuilt.input.times, ['08:00', '12:30', '18:00']);
    assert.equal(Object.hasOwn(multiBuilt.input, 'time'), false);

    // `once` never emits `times` even if draft holds multi-time entries from a prior repeat switch.
    const onceBuilt = buildScheduleSaveAction(
      'new',
      { ...baseDraft, repeat: 'once', time: '10:00', times: ['08:00', '18:00'] },
      null,
    );
    assert.equal(onceBuilt.ok, true);
    assert.equal(onceBuilt.input.time, '10:00');
    assert.equal(Object.hasOwn(onceBuilt.input, 'times'), false);

    // Validation catches duplicate times, invalid times, and >24 times.
    assert.deepEqual(
      buildScheduleSaveAction('new', { ...baseDraft, times: ['08:00', '08:00'] }, null),
      { ok: false, issue: 'duplicate_time' },
    );
    assert.deepEqual(
      buildScheduleSaveAction('new', { ...baseDraft, times: ['08:00', '24:00'] }, null),
      { ok: false, issue: 'invalid_time' },
    );
    const twentyFiveTimes = Array.from({ length: 25 }, (_, i) =>
      `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 === 0 ? '00' : '30'}`,
    );
    assert.deepEqual(
      buildScheduleSaveAction('new', { ...baseDraft, times: twentyFiveTimes }, null),
      { ok: false, issue: 'too_many_times' },
    );

    // suggestNextScheduleTime builds 24 unique valid HH:mm slots cleanly.
    const generated = ['08:00'];
    while (generated.length < 24) generated.push(suggestNextScheduleTime(generated));
    assert.equal(new Set(generated).size, 24);

    // Real SQLite round-trip: create multi-time -> title-only edit -> shrink to single time -> expand back.
    const created = await schedules.execute(bot, multiBuilt.input);
    const loaded1 = await loadScheduleEditDetail(
      created.task.id,
      () => schedules.execute(bot, { action: 'get', id: created.task.id }),
      () => true,
    );
    assert.equal(loaded1.status, 'ok');
    assert.deepEqual(loaded1.edit.draft.times, ['08:00', '12:30', '18:00']);

    // Reordering without changing values produces no-op.
    assert.equal(
      hasScheduleDraftChanges(
        { ...loaded1.edit.draft, times: ['18:00', '12:30', '08:00'] },
        loaded1.edit.baseline,
      ),
      false,
    );
    // Title-only edit emits neither `time` nor `times`.
    const titleOnly = buildScheduleSaveAction(
      'edit',
      { ...loaded1.edit.draft, title: 'Checkpoints v2' },
      loaded1.edit.baseline,
    );
    assert.deepEqual(titleOnly, {
      ok: true,
      input: { action: 'update', id: created.task.id, revision: 1, title: 'Checkpoints v2' },
    });
    await schedules.execute(bot, titleOnly.input);

    // Shrinking to 1 time emits `time` only; Host clears `times`.
    const loaded2 = await loadScheduleEditDetail(
      created.task.id,
      () => schedules.execute(bot, { action: 'get', id: created.task.id }),
      () => true,
    );
    assert.equal(loaded2.status, 'ok');
    const shrinkBuilt = buildScheduleSaveAction(
      'edit',
      { ...loaded2.edit.draft, time: '09:15', times: ['09:15'] },
      loaded2.edit.baseline,
    );
    assert.deepEqual(shrinkBuilt, {
      ok: true,
      input: { action: 'update', id: created.task.id, revision: 2, time: '09:15' },
    });
    assert.equal(Object.hasOwn(shrinkBuilt.input, 'times'), false);
    await schedules.execute(bot, shrinkBuilt.input);

    const loaded3 = await loadScheduleEditDetail(
      created.task.id,
      () => schedules.execute(bot, { action: 'get', id: created.task.id }),
      () => true,
    );
    assert.equal(loaded3.status, 'ok');
    assert.equal(loaded3.detail.time, '09:15');
    assert.equal(loaded3.detail.times, undefined);

    // Expanding back to 2 times emits `times` only; Host clears `time`.
    const expandBuilt = buildScheduleSaveAction(
      'edit',
      { ...loaded3.edit.draft, times: ['09:15', '21:00'] },
      loaded3.edit.baseline,
    );
    assert.deepEqual(expandBuilt, {
      ok: true,
      input: { action: 'update', id: created.task.id, revision: 3, times: ['09:15', '21:00'] },
    });
    assert.equal(Object.hasOwn(expandBuilt.input, 'time'), false);
    await schedules.execute(bot, expandBuilt.input);

    // A Bot can use a singleton times array. Switching to once must still send time.
    const singleton = await schedules.execute(bot, {
      action: 'create', title: 'From Bot', prompt: 'Check', repeat: 'daily', times: ['09:15'],
    });
    const detail = await schedules.execute(bot, { action: 'get', id: singleton.task.id });
    const { draft, baseline } = createScheduleEditDraft(detail.task);
    const once = buildScheduleSaveAction('edit', applyRepeatPresetToDraft(draft, 'once').draft, baseline);
    const converted = await schedules.execute(bot, once.input);
    assert.equal(converted.task.time, '09:15');
    assert.equal(converted.task.times, undefined);
    assert.equal(converted.task.nextRuns.length, 1);

    // 5-run preview matches ScheduleRule.fromJson(...).nextRuns for multi-time daily schedule.
    const preview = previewScheduleRuns(
      { ...baseDraft, times: ['08:00', '12:30', '18:00'] },
      { now: baseNow, timeZone: 'Asia/Shanghai', mode: 'new', t: zh },
    );
    assert.equal(preview.status, 'ready');
    assert.equal(preview.runs.length, 5);
    assert.equal(preview.formattedRuns.length, 5);
    const expectedRuns = ScheduleRule.fromJson({
      repeat: 'daily',
      times: ['08:00', '12:30', '18:00'],
    }).nextRuns(baseNow, 'Asia/Shanghai', getDefaultScheduleCalendar(), 5);
    assert.deepEqual(preview.runs, expectedRuns);

    // parseScheduleTaskDetail rejects malformed task specifying both time and times.
    assert.equal(
      parseScheduleTaskDetail(
        {
          task: {
            id: created.task.id,
            revision: 1,
            enabled: true,
            title: 'Bad',
            prompt: 'Bad',
            repeat: 'daily',
            time: '08:00',
            times: ['08:00', '12:00'],
          },
        },
        created.task.id,
      ),
      null,
    );
  } finally {
    await schedules.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('schedule editing: cron + calendarFilter, delivery + missedPolicy defaults/resets, legacy compat, and 5-run preview', async (t) => {
  const baseNow = Date.parse('2026-04-30T01:00:00Z'); // 2026-04-30 09:00 Asia/Shanghai (before Labor Day)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: baseNow });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-edit-cron-'));
  const host = openHost({ dataRoot });
  const schedules = createScheduleManager({
    host,
    getRuntime: () => createFakeRuntime(host),
    isOnline: () => true,
  });
  schedules.start();
  try {
    const bot = host.createBot({
      requestId: 'req-bot-cron',
      role: 'CronBot',
      cwd: dataRoot,
      makePrimary: true,
    });

    // Invalid cron expressions are rejected with `invalid_cron`.
    const cronBase = {
      ...createDefaultScheduleDraft({ androidDefaults: false }),
      title: 'Cron check',
      prompt: 'Inspect queue',
      repeat: 'cron',
    };
    for (const badCron of [
      '',
      '   ',
      '0 9 * *',
      '0 0 9 * * *',
      '0 9 * * MONDAY',
      '0 9/2 * * *',
      '0 9 31 FEB *',
      '@daily',
      '60 9 * * *',
      '0 24 * * *',
      '0 9 32 * *',
      '0 9 * 13 *',
      '0 9 * * 8',
      '0 20-8 * * *',
      '*/0 * * * *',
      '0 '.repeat(130).trim(),
    ]) {
      assert.deepEqual(
        buildScheduleSaveAction('new', { ...cronBase, cron: badCron }, null),
        { ok: false, issue: 'invalid_cron' },
        `expected invalid_cron for ${JSON.stringify(badCron)}`,
      );
    }

    assert.equal(buildScheduleSaveAction('new', { ...cronBase, cron: '0 9 * JAN-MAR MON-FRI' }, null).ok, true);

    // A valid cron can still have no runs after filtering; preview and save must agree.
    const noRuns = { ...cronBase, cron: '0 9 * * MON-FRI', calendarFilter: 'statutoryHoliday' };
    const clock = { now: baseNow, timeZone: 'UTC' };
    assert.equal(previewScheduleRuns(noRuns, { ...clock, t: en }).issue, 'no_cron_matches');
    assert.deepEqual(buildScheduleSaveAction('new', noRuns, null, clock), { ok: false, issue: 'no_cron_matches' });

    // Create cron with defaults omits calendarFilter, delivery, missedPolicy, time, times.
    const defaultCronCreate = buildScheduleSaveAction(
      'new',
      { ...cronBase, cron: '  0 8-20/4 * * *  ', calendarFilter: 'all', delivery: 'always', missedPolicy: 'skip' },
      null,
    );
    assert.deepEqual(defaultCronCreate, {
      ok: true,
      input: {
        action: 'create',
        title: 'Cron check',
        prompt: 'Inspect queue',
        repeat: 'cron',
        cron: '0 8-20/4 * * *',
        alarmMode: 'exact',
        vibrate: false,
      },
    });
    assert.equal(Object.hasOwn(defaultCronCreate.input, 'time'), false);
    assert.equal(Object.hasOwn(defaultCronCreate.input, 'times'), false);
    assert.equal(Object.hasOwn(defaultCronCreate.input, 'calendarFilter'), false);
    assert.equal(Object.hasOwn(defaultCronCreate.input, 'delivery'), false);
    assert.equal(Object.hasOwn(defaultCronCreate.input, 'missedPolicy'), false);

    // Create cron with statutoryWorkday filter + onChange + once missedPolicy.
    const filteredCronCreate = buildScheduleSaveAction(
      'new',
      {
        ...cronBase,
        cron: '0 8-20/4 * * *',
        calendarFilter: 'statutoryWorkday',
        delivery: 'onChange',
        missedPolicy: 'once',
      },
      null,
    );
    assert.equal(filteredCronCreate.ok, true);
    assert.equal(filteredCronCreate.input.calendarFilter, 'statutoryWorkday');
    assert.equal(filteredCronCreate.input.delivery, 'onChange');
    assert.equal(filteredCronCreate.input.missedPolicy, 'once');

    const created = await schedules.execute(bot, filteredCronCreate.input);
    const loaded = await loadScheduleEditDetail(
      created.task.id,
      () => schedules.execute(bot, { action: 'get', id: created.task.id }),
      () => true,
    );
    assert.equal(loaded.status, 'ok');
    assert.equal(loaded.edit.draft.cron, '0 8-20/4 * * *');
    assert.equal(loaded.edit.draft.calendarFilter, 'statutoryWorkday');
    assert.equal(loaded.edit.draft.delivery, 'onChange');
    assert.equal(loaded.edit.draft.missedPolicy, 'once');

    // Resetting back to default values explicitly sends always/skip/all on update.
    const resetDefaults = buildScheduleSaveAction(
      'edit',
      { ...loaded.edit.draft, calendarFilter: 'all', delivery: 'always', missedPolicy: 'skip' },
      loaded.edit.baseline,
    );
    assert.deepEqual(resetDefaults, {
      ok: true,
      input: {
        action: 'update',
        id: created.task.id,
        revision: 1,
        calendarFilter: 'all',
        delivery: 'always',
        missedPolicy: 'skip',
      },
    });
    await schedules.execute(bot, resetDefaults.input);

    // Legacy response without delivery/missedPolicy/calendarFilter produces NO spurious update.
    const legacyDetail = parseScheduleTaskDetail(
      {
        task: {
          id: '55555555-5555-4555-8555-555555555555',
          revision: 2,
          enabled: true,
          title: 'Legacy daily',
          prompt: 'Check',
          repeat: 'daily',
          time: '09:00',
        },
      },
      '55555555-5555-4555-8555-555555555555',
    );
    assert.ok(legacyDetail);
    const legacyEdit = createScheduleEditDraft(legacyDetail);
    assert.deepEqual(buildScheduleSaveAction('edit', legacyEdit.draft, legacyEdit.baseline), {
      ok: true,
      input: null,
    });
    assert.deepEqual(
      buildScheduleSaveAction('edit', { ...legacyEdit.draft, title: 'Legacy daily 2' }, legacyEdit.baseline),
      {
        ok: true,
        input: {
          action: 'update',
          id: '55555555-5555-4555-8555-555555555555',
          revision: 2,
          title: 'Legacy daily 2',
        },
      },
    );

    // Preview 5 runs for statutoryWorkday cron matches ScheduleRule.nextRuns and shows calendar fallback in non-CN zone.
    const cnPreview = previewScheduleRuns(
      { ...cronBase, cron: '0 8-20/4 * * *', calendarFilter: 'statutoryWorkday' },
      { now: baseNow, timeZone: 'Asia/Shanghai', mode: 'new', t: zh },
    );
    assert.equal(cnPreview.status, 'ready');
    assert.equal(cnPreview.runs.length, 5);
    assert.deepEqual(
      cnPreview.runs,
      ScheduleRule.fromJson({
        repeat: 'cron',
        cron: '0 8-20/4 * * *',
        calendarFilter: 'statutoryWorkday',
      }).nextRuns(baseNow, 'Asia/Shanghai', getDefaultScheduleCalendar(), 5),
    );
    const nyPreview = previewScheduleRuns(
      { ...cronBase, cron: '0 9 * * *', calendarFilter: 'statutoryHoliday' },
      { now: baseNow, timeZone: 'America/New_York', mode: 'new', t: en },
    );
    assert.equal(nyPreview.status, 'ready');
    assert.equal(nyPreview.runs.length, 5);
    assert.match(nyPreview.calendarNotice ?? '', /Saturday and Sunday/);
  } finally {
    await schedules.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('schedule editing: interval (1..525600), read-only intervalAnchorAt alignment, never written, and unit conversion', async (t) => {
  const anchorMs = Date.parse('2026-04-20T02:00:00Z'); // 10:00 Asia/Shanghai
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: anchorMs });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-edit-interval-'));
  const host = openHost({ dataRoot });
  const schedules = createScheduleManager({
    host,
    getRuntime: () => createFakeRuntime(host),
    isOnline: () => true,
  });
  schedules.start();
  try {
    const bot = host.createBot({
      requestId: 'req-bot-interval',
      role: 'IntervalBot',
      cwd: dataRoot,
      makePrimary: true,
    });

    // Unit helpers convert cleanly and losslessly.
    assert.deepEqual(inferIntervalParts(30), { amount: 30, unit: 'minutes' });
    assert.deepEqual(inferIntervalParts(60), { amount: 1, unit: 'hours' });
    assert.deepEqual(inferIntervalParts(90), { amount: 90, unit: 'minutes' });
    assert.deepEqual(inferIntervalParts(120), { amount: 2, unit: 'hours' });
    assert.deepEqual(inferIntervalParts(1440), { amount: 1, unit: 'days' });
    assert.deepEqual(inferIntervalParts(525600), { amount: 365, unit: 'days' });
    assert.equal(intervalPartsToMinutes(2, 'hours'), 120);
    assert.equal(intervalPartsToMinutes(365, 'days'), 525600);
    assert.ok(Number.isNaN(intervalPartsToMinutes(1.5, 'hours')));

    const baseDraft = {
      ...createDefaultScheduleDraft({ androidDefaults: false }),
      title: 'Heartbeat',
      prompt: 'Check service health',
      repeat: 'interval',
      intervalMinutes: 60,
      intervalAnchorAt: anchorMs,
    };

    // Invalid intervals are intercepted cleanly.
    for (const bad of [0, -10, 1.5, 525601, Number.NaN]) {
      assert.deepEqual(
        buildScheduleSaveAction('new', { ...baseDraft, intervalMinutes: bad }, null),
        { ok: false, issue: 'invalid_interval' },
      );
    }

    // A blank amount stays invalid even after switching away and back.
    const daily = applyRepeatPresetToDraft({ ...baseDraft, intervalMinutes: Number.NaN }, 'daily').draft;
    const back = applyRepeatPresetToDraft(daily, 'interval').draft;
    assert.equal(previewScheduleRuns(back, { now: anchorMs, timeZone: 'UTC', t: en }).issue, 'invalid_interval');
    assert.deepEqual(buildScheduleSaveAction('new', back, null), { ok: false, issue: 'invalid_interval' });

    // Create payload omits time, times, and NEVER emits intervalAnchorAt.
    const createBuilt = buildScheduleSaveAction('new', baseDraft, null);
    assert.equal(createBuilt.ok, true);
    assert.equal(createBuilt.input.repeat, 'interval');
    assert.equal(createBuilt.input.intervalMinutes, 60);
    assert.equal(Object.hasOwn(createBuilt.input, 'time'), false);
    assert.equal(Object.hasOwn(createBuilt.input, 'times'), false);
    assert.equal(Object.hasOwn(createBuilt.input, 'intervalAnchorAt'), false);

    const created = await schedules.execute(bot, createBuilt.input);
    const detailReply = await schedules.execute(bot, { action: 'get', id: created.task.id });
    const parsed = parseScheduleTaskDetail(detailReply, created.task.id);
    assert.ok(parsed);
    assert.equal(parsed.intervalAnchorAt, anchorMs);
    const edit = createScheduleEditDraft(parsed);
    assert.equal(edit.baseline.intervalAnchorAt, anchorMs);

    // Non-time edit (title + delivery) NEVER emits intervalAnchorAt or intervalMinutes.
    const nonTimeEdit = buildScheduleSaveAction(
      'edit',
      { ...edit.draft, title: 'Heartbeat v2', delivery: 'silent' },
      edit.baseline,
    );
    assert.deepEqual(nonTimeEdit, {
      ok: true,
      input: {
        action: 'update',
        id: created.task.id,
        revision: 1,
        title: 'Heartbeat v2',
        delivery: 'silent',
      },
    });
    assert.equal(Object.hasOwn(nonTimeEdit.input, 'intervalAnchorAt'), false);
    await schedules.execute(bot, nonTimeEdit.input);

    // Non-time edit preview aligns to read-only intervalAnchorAt (at anchor + 25m -> first run is anchor + 60m).
    const sampleNow = anchorMs + 25 * 60_000;
    const alignedPreview = previewScheduleRuns(
      { ...edit.draft, title: 'Heartbeat v2' },
      { now: sampleNow, timeZone: 'Asia/Shanghai', mode: 'edit', baseline: edit.baseline, t: zh },
    );
    assert.equal(alignedPreview.status, 'ready');
    assert.equal(alignedPreview.anchoredInterval, true);
    assert.deepEqual(alignedPreview.runs, [
      anchorMs + 60 * 60_000,
      anchorMs + 120 * 60_000,
      anchorMs + 180 * 60_000,
      anchorMs + 240 * 60_000,
      anchorMs + 300 * 60_000,
    ]);

    // Changing intervalMinutes resets preview to first full cycle from now, and write payload omits intervalAnchorAt.
    const changedIntervalDraft = { ...edit.draft, intervalMinutes: 30 };
    const changedPreview = previewScheduleRuns(changedIntervalDraft, {
      now: sampleNow,
      timeZone: 'Asia/Shanghai',
      mode: 'edit',
      baseline: edit.baseline,
      t: zh,
    });
    assert.equal(changedPreview.status, 'ready');
    assert.equal(changedPreview.anchoredInterval, false);
    assert.deepEqual(changedPreview.runs, [
      sampleNow + 30 * 60_000,
      sampleNow + 60 * 60_000,
      sampleNow + 90 * 60_000,
      sampleNow + 120 * 60_000,
      sampleNow + 150 * 60_000,
    ]);

    const reloaded = await loadScheduleEditDetail(
      created.task.id,
      () => schedules.execute(bot, { action: 'get', id: created.task.id }),
      () => true,
    );
    assert.equal(reloaded.status, 'ok');
    const updateInterval = buildScheduleSaveAction(
      'edit',
      { ...reloaded.edit.draft, intervalMinutes: 30 },
      reloaded.edit.baseline,
    );
    assert.deepEqual(updateInterval, {
      ok: true,
      input: { action: 'update', id: created.task.id, revision: 2, intervalMinutes: 30 },
    });
    assert.equal(Object.hasOwn(updateInterval.input, 'intervalAnchorAt'), false);
    await schedules.execute(bot, updateInterval.input);
  } finally {
    await schedules.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('schedule editing: preview states, rule-switch preservation, bilingual summaries, and UI copy guards', () => {
  const now = Date.parse('2026-06-01T02:00:00Z'); // 2026-06-01 10:00 Asia/Shanghai
  const base = createDefaultScheduleDraft({ androidDefaults: false });

  // Disabled draft is not scheduled.
  assert.deepEqual(
    previewScheduleRuns({ ...base, enabled: false }, { now, timeZone: 'Asia/Shanghai', t: zh }),
    { status: 'paused' },
  );
  // Missing clock or timezone waits.
  assert.deepEqual(
    previewScheduleRuns(base, { now: null, timeZone: 'Asia/Shanghai', t: zh }),
    { status: 'waiting_clock' },
  );
  // One-shot shows 1 run; past one-shot date returns past_date both in preview and save-with-clock.
  const futureOnce = previewScheduleRuns(
    { ...base, repeat: 'once', date: '2026-06-02', time: '09:00' },
    { now, timeZone: 'Asia/Shanghai', t: zh },
  );
  assert.equal(futureOnce.status, 'ready');
  assert.equal(futureOnce.isOnce, true);
  assert.equal(futureOnce.runs.length, 1);

  const pastOnceDraft = {
    ...base,
    title: 'Expired',
    prompt: 'Run',
    repeat: 'once',
    date: '2026-05-01',
    time: '09:00',
  };
  const pastPreview = previewScheduleRuns(pastOnceDraft, { now, timeZone: 'Asia/Shanghai', t: en });
  assert.equal(pastPreview.status, 'invalid');
  assert.equal(pastPreview.issue, 'past_date');
  assert.deepEqual(
    buildScheduleSaveAction('new', pastOnceDraft, null, { now, timeZone: 'Asia/Shanghai' }),
    { ok: false, issue: 'past_date' },
  );
  assert.match(scheduleValidationMessage('invalid_cron', zh), /五段/);
  assert.match(scheduleValidationMessage('invalid_interval', en), /525,600/);

  // Rule-switching preserves inactive fields so round-tripping stays lossless and clean.
  const cronBaseline = {
    ...base,
    id: '66666666-6666-4666-8666-666666666666',
    revision: 1,
    title: 'Cron',
    prompt: 'Go',
    repeat: 'cron',
    cron: '0 8-20/4 * * *',
    calendarFilter: 'statutoryWorkday',
  };
  const switchedToDaily = applyRepeatPresetToDraft(cronBaseline, 'daily').draft;
  const switchedBackToCron = applyRepeatPresetToDraft(switchedToDaily, 'cron').draft;
  assert.equal(hasScheduleDraftChanges(switchedBackToCron, cronBaseline), false);

  const multiBaseline = {
    ...base,
    id: '77777777-7777-4777-8777-777777777777',
    revision: 1,
    title: 'Multi',
    prompt: 'Go',
    repeat: 'daily',
    time: '08:00',
    times: ['08:00', '12:00', '18:00'],
  };
  const switchedToOnce = applyRepeatPresetToDraft(multiBaseline, 'once').draft;
  const switchedBackToDaily = applyRepeatPresetToDraft(switchedToOnce, 'daily').draft;
  assert.deepEqual(switchedBackToDaily.times, ['08:00', '12:00', '18:00']);
  assert.equal(hasScheduleDraftChanges(switchedBackToDaily, multiBaseline), false);

  const android = { ...createDefaultScheduleDraft({ androidDefaults: true }), title: 'Check', prompt: 'Run' };
  assert.equal(buildScheduleSaveAction('new', { ...android, alarmMode: 'exact' }, null).input.vibrate, true);
  assert.equal(buildScheduleSaveAction('new', { ...android, delivery: 'onChange' }, null).input.vibrate, false);

  // List summaries in zh and en.
  assert.equal(
    formatScheduleListSummary(
      { repeat: 'daily', times: ['08:00', '10:00', '12:00', '14:00', '18:00'], delivery: 'onChange' },
      zh,
    ),
    '每天 · 08:00、10:00 等 5 个时刻 · 有事才汇报',
  );
  assert.equal(
    formatScheduleListSummary(
      { repeat: 'daily', times: ['08:00', '10:00', '12:00', '14:00', '18:00'], delivery: 'onChange' },
      en,
    ),
    'Every day · 08:00, 10:00 +3 more · On change',
  );
  assert.equal(
    formatScheduleListSummary(
      { repeat: 'cron', cron: '0 8-20/4 * * *', calendarFilter: 'statutoryWorkday', missedPolicy: 'once' },
      zh,
    ),
    'Cron（法定工作日） · 0 8-20/4 * * * · 离线补一次',
  );
  assert.equal(
    formatScheduleListSummary(
      { repeat: 'interval', intervalMinutes: 120, delivery: 'silent', missedPolicy: 'once' },
      en,
    ),
    'Every 2 hr · Silent · Catch up once',
  );

  // Static UI source guards: shared controls used on both clients, no misleading ring promise, no Temporal.
  const mobileSrc = readFileSync(new URL('../src/screens/BotProfileScreens.tsx', import.meta.url), 'utf8');
  const desktopSrc = readFileSync(new URL('../../desktop/web/src/BotSchedules.tsx', import.meta.url), 'utf8');
  const sharedEditorSrc = readFileSync(new URL('../src/ScheduleEditorSections.tsx', import.meta.url), 'utf8');
  const editingSrc = readFileSync(new URL('../src/scheduleEditing.ts', import.meta.url), 'utf8');

  assert.doesNotMatch(mobileSrc, /响铃与弹窗|Ring & Alert/);
  assert.match(mobileSrc, /ScheduleRuleFields/);
  assert.match(mobileSrc, /ScheduleExecutionOptions/);
  assert.match(desktopSrc, /ScheduleRuleFields/);
  assert.match(desktopSrc, /ScheduleExecutionOptions/);
  assert.match(sharedEditorSrc, /className="sched-preview-list"/);
  for (const src of [mobileSrc, desktopSrc, sharedEditorSrc, editingSrc]) {
    assert.doesNotMatch(src, /\bTemporal\b/);
  }
});
