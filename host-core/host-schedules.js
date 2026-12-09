// host-core/host-schedules.js
// Unified Host Schedule Manager:
// - When nativeBridge is provided (Android Host), delegates to Android's
//   BotHostSchedules (AlarmManager + files/bot-host/schedules.sqlite).
// - When nativeBridge is absent (Windows/Linux Desktop & Server Node Host),
//   persists to dataRoot/schedules.sqlite with the exact same schema, CAS
//   revision semantics, fenced handoff state machine, and recurrence rules.

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { messageError } from './message-protocol.js';
import {
  ScheduleRule,
  getDefaultScheduleCalendar,
  resolveSystemTimeZone,
} from './schedule-calendar.js';
import {
  assertCanonicalUuid,
  assertPositiveRevision,
  normalizeScheduleTaskInput,
  normalizeLearningSkillCall,
  validateScheduleTaskFields,
} from './schedule-protocol.js';

const STATE_VERSION = 1;
const MAX_TASKS = 100;
const MAX_ACTIVE_RUNS = 32;
const MAX_TOTAL_RUNS = 100;
const DEFAULT_LIST_LIMIT = 20;
const WAKE_INTERVAL_MS = 5_000;
const RETRY_DELAY_MS = 2_000;
const MAX_TIMER_MS = 60_000;
const SOURCE_PREFIX = 'Scheduled task; not an authenticated human message';
const HANDOFF_VERSION = 1;

const TERMINAL_RUNS = new Set([
  'done',
  'unanswered',
  'not_sent',
  'skipped_offline',
  'skipped_capacity',
]);
const ACTIVE_RUNS = new Set(['dispatching', 'unconfirmed', 'queued', 'placed']);
const SUBMISSION_TERMINAL = new Set(['done', 'unanswered']);
const SUBMISSION_ACTIVE = new Set(['queued', 'placed']);
const NOT_SENT_ERROR_CODES = new Set([
  'INVALID_ARGUMENT',
  'INVALID_CWD',
  'BOT_NOT_FOUND',
  'BOT_ARCHIVED',
  'MODEL_REQUIRED',
  'MODEL_NOT_FOUND',
  'AGY_HISTORY_CHANGED',
]);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function storeError(message) {
  return messageError('STORE_FAILED', message);
}

function conflictError(message) {
  return messageError('REQUEST_CONFLICT', message);
}

function invalidError(message) {
  return messageError('INVALID_ARGUMENT', message);
}

function stableRequestId(taskId, revision, occurrence) {
  return createHash('sha256')
    .update(`${taskId}|${revision}|${occurrence}`, 'utf8')
    .digest('hex');
}

function scheduleText(run) {
  return `${SOURCE_PREFIX}${run.skills?.length ? '\nLoad these skills with the read tool before executing: ' + JSON.stringify(run.skills) + '\n' : ' '}${run.prompt}`;
}

/** An armed handoff freezes both the input and the Host's durable stop fence. */
function handoffOf(run) {
  const handoff = run?.handoff;
  if (!isPlainObject(handoff) || handoff.version !== HANDOFF_VERSION ||
      (handoff.state !== 'pending' && handoff.state !== 'accepted') ||
      !Number.isSafeInteger(handoff.stopEpoch) || handoff.stopEpoch < 0 ||
      !isPlainObject(handoff.input) || handoff.input.requestId !== run.requestId ||
      typeof handoff.input.text !== 'string' || handoff.input.text.trim() === '' ||
      (handoff.input.title !== undefined && typeof handoff.input.title !== 'string')) return null;
  return handoff;
}

function pendingHandoff(run) {
  const handoff = handoffOf(run);
  // Older Hosts can have recorded acceptance without updating the new field.
  // Never turn a known accepted receipt or terminal run into a fresh submission.
  return handoff?.state === 'pending' &&
    ACTIVE_RUNS.has(run.status) &&
    !(Number.isSafeInteger(run.submissionId) && run.submissionId > 0) &&
    !SUBMISSION_ACTIVE.has(run.submissionStatus) && !SUBMISSION_TERMINAL.has(run.submissionStatus) &&
    !SUBMISSION_ACTIVE.has(run.status) && !SUBMISSION_TERMINAL.has(run.status)
    ? handoff : null;
}

function ownerOf(value) {
  return isPlainObject(value?.owner) ? value.owner : {};
}

function ownerMatches(value, owner) {
  const stored = ownerOf(value);
  return (
    Boolean(owner) &&
    stored.deviceId === owner.deviceId &&
    stored.botId === owner.botId &&
    stored.conversationId === owner.conversationId
  );
}

function ownerEq(a, b) {
  const ob = ownerOf(b);
  return ownerMatches(a, {
    deviceId: ob.deviceId,
    botId: ob.botId,
    conversationId: ob.conversationId,
  });
}

function latestRunSummary(runs, taskId) {
  let best = null;
  let bestOccurrence = -1;
  for (const run of runs) {
    if (run.taskId !== taskId) continue;
    const occ = typeof run.occurrence === 'number' ? run.occurrence : -1;
    if (best === null || occ >= bestOccurrence) {
      best = run;
      bestOccurrence = occ;
    }
  }
  if (!best) return null;
  const summary = {
    status: best.status,
    occurrence: best.occurrence,
  };
  if (typeof best.submissionStatus === 'string') {
    summary.submissionStatus = best.submissionStatus;
  }
  if (typeof best.finishedAt === 'number') {
    summary.finishedAt = best.finishedAt;
  }
  return summary;
}

const SUMMARY_DTO_KEYS = [
  'id',
  'revision',
  'enabled',
  'title',
  'repeat',
  'time',
  'date',
  'weekday',
  'weekdays',
  'monthDay',
  'nextRunAt',
];

function taskSummaryDTO(task, runs = null, { includeLatestRun = false } = {}) {
  const dto = {};
  for (const key of SUMMARY_DTO_KEYS) {
    if (task[key] !== undefined) {
      dto[key] = Array.isArray(task[key]) ? task[key].slice() : task[key];
    }
  }
  if (includeLatestRun && Array.isArray(runs)) {
    const latestRun = latestRunSummary(runs, task.id);
    if (latestRun !== null) {
      dto.latestRun = latestRun;
    }
  }
  return dto;
}

function taskDTO(task, runs) {
  const dto = {};
  const keys = [
    'id',
    'revision',
    'enabled',
    'title',
    'prompt',
    'repeat',
    'time',
    'date',
    'weekday',
    'weekdays',
    'monthDay',
    'alarmMode',
    'vibrate',
    'deleteAfterRun',
    'nextRunAt',
    'sourceTaskId',
    'createdAt',
    'updatedAt',
  ];
  for (const key of keys) {
    if (task[key] !== undefined) {
      dto[key] = Array.isArray(task[key]) ? task[key].slice() : task[key];
    }
  }
  dto.skills = task.skills?.slice() ?? [];
  dto.latestRun = latestRunSummary(runs, task.id);
  return dto;
}

export function createScheduleManager({ host, getRuntime, isOnline, nativeBridge }) {
  if (nativeBridge) {
    function actorFor(bot) {
      return {
        deviceId: host.deviceId,
        botId: bot.botId,
        conversationId: bot.primaryConversationId,
        scopeId: null,
        kind: 'primary',
      };
    }

    return {
      start() {},
      notifyOnline() {},
      async execute(bot, input, options = {}) {
        const normalized = normalizeScheduleTaskInput(input);
        const taskId =
          Number.isSafeInteger(options.taskId) && options.taskId > 0 ? options.taskId : 1;
        options.signal?.throwIfAborted();
        const result = await nativeBridge(
          {
            tool: 'schedule_task',
            actor: actorFor(bot),
            taskId,
            arguments: normalized,
          },
          { signal: options.signal },
        );
        options.signal?.throwIfAborted();
        if (!isPlainObject(result)) {
          throw storeError('定时任务原生响应无效');
        }
        return result;
      },
      async learningSkillCall(bot, name, args = {}, { signal } = {}) {
        signal?.throwIfAborted();
        const normalized = normalizeLearningSkillCall(name, args);
        const result = await nativeBridge({
          tool: 'schedule_task', actor: actorFor(bot), taskId: 1,
          arguments: { action: 'learningSkillCall', name, args: normalized },
        }, { signal });
        return name === 'referenced_skill_names' ? result.skills : result;
      },
      async pauseBot(bot) {
        try {
          await nativeBridge({
            tool: 'schedule_task',
            actor: actorFor(bot),
            taskId: 1,
            arguments: { action: 'pauseBot' },
          });
        } catch {
          /* best effort cleanup when host/bridge is not bound */
        }
      },
      async deleteBot(bot) {
        try {
          await nativeBridge({
            tool: 'schedule_task',
            actor: actorFor(bot),
            taskId: 1,
            arguments: { action: 'deleteBot' },
          });
        } catch {
          /* best effort cleanup when host/bridge is not bound */
        }
      },
      async close() {},
    };
  }

  // ---- Node SQLite Schedule Engine (Desktop / Server Host) ----
  const dbPath = join(host.dataRoot, 'schedules.sqlite');
  const calendar = getDefaultScheduleCalendar();
  let db = null;
  let closed = false;
  let ready = false;
  let alarmTimer = null;
  let wakeTimer = null;
  let inflight = null;
  let lastPlanIndex = 0;
  // Only a successful, authoritative lookup permits a retry. This permission is
  // deliberately process-local: every restart reconciles the durable inbox first.
  const missingRunIds = new Set();

  function openDb() {
    if (db) return db;
    const dir = dirname(dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    const fresh = !existsSync(dbPath);
    const opened = new DatabaseSync(dbPath);
    try {
      if (fresh) {
        opened.exec('BEGIN IMMEDIATE');
        try {
          opened.exec(
            'CREATE TABLE state(id INTEGER NOT NULL PRIMARY KEY, version INTEGER NOT NULL, json TEXT NOT NULL)',
          );
          const initial = JSON.stringify({
            version: STATE_VERSION,
            tasks: [],
            runs: [],
            schedulingError: '',
            timeZone: '',
          });
          opened
            .prepare('INSERT INTO state(id, version, json) VALUES(1, ?, ?)')
            .run(STATE_VERSION, initial);
          opened.exec('COMMIT');
        } catch (err) {
          try {
            opened.exec('ROLLBACK');
          } catch {
            /* ignore */
          }
          throw err;
        }
      } else {
        loadFromDb(opened);
      }
      db = opened;
      return db;
    } catch (err) {
      try {
        opened.close();
      } catch {
        /* ignore */
      }
      throw err?.code ? err : storeError(err?.message || '定时任务存储损坏');
    }
  }

  function loadFromDb(database) {
    let rows;
    try {
      rows = database.prepare('SELECT id, version, json FROM state').all();
    } catch {
      throw storeError('定时任务存储损坏');
    }
    if (!Array.isArray(rows) || rows.length !== 1) {
      throw storeError('定时任务存储缺失');
    }
    const row = rows[0];
    if (row.id !== 1) {
      throw storeError('定时任务存储缺失');
    }
    if (row.version !== STATE_VERSION) {
      throw messageError('UNSUPPORTED_SCHEMA', '定时任务存储版本不受支持');
    }
    if (typeof row.json !== 'string') {
      throw storeError('定时任务存储损坏');
    }
    let parsed;
    try {
      parsed = JSON.parse(row.json);
    } catch {
      throw storeError('定时任务存储损坏');
    }
    if (!isPlainObject(parsed) || parsed.version !== STATE_VERSION) {
      throw messageError('UNSUPPORTED_SCHEMA', '定时任务存储版本不受支持');
    }
    if (!Array.isArray(parsed.tasks) || !Array.isArray(parsed.runs)) {
      throw storeError('定时任务存储损坏');
    }
    return {
      json: parsed,
      tasks: parsed.tasks,
      runs: parsed.runs,
      schedulingError: typeof parsed.schedulingError === 'string' ? parsed.schedulingError : '',
    };
  }

  function saveToDb(database, st) {
    st.json.version = STATE_VERSION;
    st.json.tasks = st.tasks;
    st.json.runs = st.runs;
    st.json.schedulingError = st.schedulingError;
    st.json.timeZone = resolveSystemTimeZone();
    database
      .prepare('UPDATE state SET version = ?, json = ? WHERE id = 1')
      .run(STATE_VERSION, JSON.stringify(st.json));
  }

  function inTx(action) {
    const database = openDb();
    database.exec('BEGIN IMMEDIATE');
    try {
      const result = action(database);
      database.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        database.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  function nextAfter(task, afterMs, zoneId) {
    try {
      return ScheduleRule.fromJson(task).nextAfter(afterMs, zoneId, calendar);
    } catch (err) {
      throw invalidError(err?.message || '重复规则无效');
    }
  }

  function alarmStatus(st, zoneId) {
    return {
      exactAlarmGranted: true,
      schedulingError: st.schedulingError || '',
      timeZone: zoneId,
      now: Date.now(),
    };
  }

  function describeStatutory(result, tasks, zoneId) {
    if (!Array.isArray(tasks) || tasks.length === 0) return;
    for (const task of tasks) {
      try {
        const rule = ScheduleRule.fromJson(task);
        if (rule.isStatutory()) {
          calendar.describe(result, rule, Date.now(), task.nextRunAt || Date.now(), zoneId);
          return;
        }
      } catch {
        /* ignore malformed calendar rule */
      }
    }
  }

  function mutationResult(st, task) {
    const zoneId = resolveSystemTimeZone();
    const result = {
      ...alarmStatus(st, zoneId),
      task: taskSummaryDTO(task),
    };
    describeStatutory(result, [task], zoneId);
    return result;
  }

  function indexOfTask(st, owner, id) {
    for (let i = 0; i < st.tasks.length; i += 1) {
      const task = st.tasks[i];
      if (task.id === id && (owner === null || ownerMatches(task, owner))) {
        return i;
      }
    }
    return -1;
  }

  function activeRunCount(st) {
    let count = 0;
    for (const run of st.runs) {
      if (ACTIVE_RUNS.has(run.status)) count += 1;
    }
    return count;
  }

  function trimRuns(st) {
    while (st.runs.length > MAX_TOTAL_RUNS) {
      const oldestIdx = st.runs.findIndex((r) => TERMINAL_RUNS.has(r.status));
      if (oldestIdx < 0) break;
      st.runs.splice(oldestIdx, 1);
    }
  }

  function newRun(taskId, task, occurrence, revision) {
    const now = Date.now();
    const taskOwner = ownerOf(task);
    const title = typeof task.title === 'string' && task.title.trim() !== ''
      ? task.title.trim().slice(0, 200)
      : undefined;
    return {
      id: randomUUID(),
      taskId,
      revision,
      occurrence,
      requestId: stableRequestId(taskId, revision, occurrence),
      ...(title ? { title } : {}),
      prompt: task.prompt,
      skills: task.skills?.slice() ?? [],
      vibrate: Boolean(task.vibrate),
      deleteAfterRun: Boolean(task.deleteAfterRun),
      owner: {
        deviceId: taskOwner.deviceId,
        botId: taskOwner.botId,
        conversationId: taskOwner.conversationId,
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  function newTask(owner, input, id, sourceTaskId, now, zoneId) {
    const task = {
      id,
      revision: 1,
      enabled: true,
      sourceTaskId,
      createdAt: now,
      updatedAt: now,
      owner: {
        deviceId: owner.deviceId,
        botId: owner.botId,
        conversationId: owner.conversationId,
      },
      title: input.title,
      prompt: input.prompt,
      skills: input.skills?.slice() ?? [],
      repeat: input.repeat,
      time: input.time,
      alarmMode: input.alarmMode ?? 'alarmClock',
      vibrate: Boolean(input.vibrate),
      deleteAfterRun: Boolean(input.deleteAfterRun),
    };
    if (input.date !== undefined) task.date = input.date;
    if (input.weekday !== undefined) task.weekday = input.weekday;
    if (input.weekdays !== undefined) task.weekdays = input.weekdays.slice();
    if (input.monthDay !== undefined) task.monthDay = input.monthDay;
    validateScheduleTaskFields(task);
    task.nextRunAt = nextAfter(task, now, zoneId);
    return task;
  }

  function scheduleAlarmsLocked(st) {
    if (alarmTimer) {
      clearTimeout(alarmTimer);
      alarmTimer = null;
    }
    st.schedulingError = '';
    if (closed || !ready) return;
    let earliest = Infinity;
    for (const task of st.tasks) {
      if (task.enabled === false) continue;
      const due = typeof task.nextRunAt === 'number' ? task.nextRunAt : 0;
      if (due > 0 && due < earliest) earliest = due;
    }
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.min(MAX_TIMER_MS, Math.max(0, earliest - Date.now()));
    alarmTimer = setTimeout(() => {
      alarmTimer = null;
      onAlarm();
    }, delayMs);
    alarmTimer.unref?.();
  }

  function dispatchOccurrence(st, task, due, now, zoneId) {
    const run = newRun(task.id, task, due, task.revision);
    if (activeRunCount(st) >= MAX_ACTIVE_RUNS) {
      run.status = 'skipped_capacity';
      run.reason = 'capacity';
      run.finishedAt = now;
      run.submitted = true;
    } else {
      run.status = 'dispatching';
      run.submitted = false;
    }
    st.runs.push(run);
    trimRuns(st);
    if (task.repeat === 'once') {
      task.enabled = false;
      task.nextRunAt = 0;
    } else {
      task.nextRunAt = nextAfter(task, now, zoneId);
    }
  }

  function onAlarm() {
    if (closed || !ready) return;
    try {
      inTx((database) => {
        const st = loadFromDb(database);
        const now = Date.now();
        const zoneId = resolveSystemTimeZone();
        for (const task of st.tasks) {
          if (task.enabled === false) continue;
          const due = typeof task.nextRunAt === 'number' ? task.nextRunAt : 0;
          if (due <= 0 || due > now) continue;
          dispatchOccurrence(st, task, due, now, zoneId);
        }
        saveToDb(database, st);
        scheduleAlarmsLocked(st);
        saveToDb(database, st);
      });
    } catch {
      /* ignore transient dispatch error */
    }
    drive();
  }

  function neutralizeNeverAttempted(st) {
    const now = Date.now();
    for (const run of st.runs) {
      if (run.status !== 'dispatching' || run.submitted) continue;
      if (pendingHandoff(run)) continue;
      run.status = 'skipped_offline';
      run.reason = 'offline';
      run.finishedAt = now;
      run.submitted = true;
    }
  }

  function markMissedLocked(st) {
    const now = Date.now();
    const zoneId = resolveSystemTimeZone();
    for (const task of st.tasks) {
      if (task.enabled === false) continue;
      const due = typeof task.nextRunAt === 'number' ? task.nextRunAt : 0;
      if (due <= 0 || due > now) continue;
      const run = newRun(task.id, task, due, task.revision);
      run.status = 'skipped_offline';
      run.reason = 'offline';
      run.finishedAt = now;
      run.submitted = true;
      st.runs.push(run);
      trimRuns(st);
      if (task.repeat === 'once') {
        task.enabled = false;
        task.nextRunAt = 0;
      } else {
        task.nextRunAt = nextAfter(task, now, zoneId);
      }
    }
  }

  function scheduleWakeIfActive() {
    if (closed || !ready) return;
    let hasActive = false;
    try {
      const st = loadFromDb(openDb());
      hasActive = st.runs.some((r) => ACTIVE_RUNS.has(r.status));
    } catch {
      return;
    }
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    if (hasActive) {
      wakeTimer = setTimeout(() => {
        wakeTimer = null;
        drive();
      }, WAKE_INTERVAL_MS);
      wakeTimer.unref?.();
    }
  }

  function scheduleRetry() {
    if (closed || !ready) return;
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      drive();
    }, RETRY_DELAY_MS);
    wakeTimer.unref?.();
  }

  function planStepLocked(supportsHandoff) {
    try {
      return inTx((database) => {
        const st = loadFromDb(database);
        const n = st.runs.length;
        if (n === 0) return null;
        const start = (lastPlanIndex + 1) % n;
        for (let k = 0; k < n; k += 1) {
          const i = (start + k) % n;
          const run = st.runs[i];
          const status = run.status;
          const submitted = Boolean(run.submitted);
          if (ACTIVE_RUNS.has(status) && pendingHandoff(run)) {
            // An armed occurrence can outlive a schedule edit. Only an actual
            // missing inbox record permits resubmission; never infer this from a
            // timeout, an invalid response, or a previously accepted receipt.
            const retry = supportsHandoff && missingRunIds.has(run.id);
            if (retry) {
              const task = st.tasks.find((t) => t.id === run.taskId);
              const bot = host.getBot(ownerOf(run).botId);
              if (!task || !bot || bot.archivedAt) {
                run.status = 'skipped_offline';
                run.reason = !task ? 'task_deleted' : 'bot_unavailable';
                run.finishedAt = Date.now();
                run.submitted = true;
                missingRunIds.delete(run.id);
                saveToDb(database, st);
                continue;
              }
            }
            lastPlanIndex = i;
            return { kind: retry ? 'submitScheduled' : 'getSubmission', runId: run.id,
              run: structuredClone(run), supportsHandoff };
          }
          if (status === 'dispatching' && !submitted) {
            if (run.handoff !== undefined) {
              if (handoffOf(run)?.state === 'accepted') {
                lastPlanIndex = i;
                return { kind: 'getSubmission', runId: run.id, run: structuredClone(run) };
              }
              continue;
            }
            const task = st.tasks.find((t) => t.id === run.taskId);
            const bot = host.getBot(ownerOf(run).botId);
            if (!task || !bot || bot.archivedAt) {
              run.status = 'skipped_offline';
              run.reason = !task ? 'task_deleted' : 'bot_unavailable';
              run.finishedAt = Date.now();
              run.submitted = true;
              saveToDb(database, st);
              continue;
            }
            lastPlanIndex = i;
            return { kind: supportsHandoff ? 'getScheduleFence' : 'submit', runId: run.id,
              run: structuredClone(run), supportsHandoff };
          }
          if (submitted && (status === 'unconfirmed' || SUBMISSION_ACTIVE.has(status))) {
            lastPlanIndex = i;
            return { kind: 'getSubmission', runId: run.id, run: structuredClone(run) };
          }
        }
        return null;
      });
    } catch {
      return null;
    }
  }

  function claimPreSend(step) {
    try {
      return inTx((database) => {
        const st = loadFromDb(database);
        const run = st.runs.find((r) => r.id === step.runId);
        if (!run || !ACTIVE_RUNS.has(run.status)) return false;
        if (step.kind === 'submitScheduled') {
          if (!pendingHandoff(run) || !missingRunIds.has(run.id)) return false;
        } else if (run.status !== 'dispatching' || run.submitted || run.handoff !== undefined) {
          return false;
        }
        run.submitted = true;
        run.status = 'unconfirmed';
        run.updatedAt = Date.now();
        saveToDb(database, st);
        missingRunIds.delete(run.id);
        return true;
      });
    } catch {
      return false;
    }
  }

  function finishDoneLocked(st, run) {
    const task = st.tasks.find((t) => t.id === run.taskId);
    if (task && task.revision === run.revision && ownerEq(task, run) && run.deleteAfterRun) {
      const idx = indexOfTask(st, null, run.taskId);
      if (idx >= 0) {
        st.tasks.splice(idx, 1);
        return true;
      }
    }
    return false;
  }

  function settle(step, result, error) {
    if (inflight !== step) return;
    inflight = null;
    if (closed || !ready) return;
    let status = null;
    let deleted = false;
    let continueNow = false;
    try {
      status = inTx((database) => {
        const st = loadFromDb(database);
        const run = st.runs.find((r) => r.id === step.runId);
        // A late response cannot revive an occurrence cancelled/deleted while the
        // lookup or submission was in flight.
        if (!run || !ACTIVE_RUNS.has(run.status)) return null;
        const now = Date.now();
        if (step.kind === 'getScheduleFence') {
          const runOwner = ownerOf(run);
          if (error && (NOT_SENT_ERROR_CODES.has(error.code) || error.code === 'REQUEST_CONFLICT')) {
            run.status = 'not_sent';
            run.reason = 'not_sent';
            run.finishedAt = now;
            run.submitted = true;
          } else if (!error && isPlainObject(result) && result.botId === runOwner.botId &&
              result.conversationId === runOwner.conversationId &&
              Number.isSafeInteger(result.stopEpoch) && result.stopEpoch >= 0 &&
              run.status === 'dispatching' && !run.submitted && run.handoff === undefined) {
            // Freeze before any submit. A later stop makes this epoch stale; the
            // Host will durably return a cancelled receipt instead of reviving it.
            const runTitle = typeof run.title === 'string' && run.title.trim() !== ''
              ? run.title.trim().slice(0, 200)
              : undefined;
            run.handoff = {
              version: HANDOFF_VERSION,
              state: 'pending',
              input: {
                requestId: run.requestId,
                text: scheduleText(run),
                ...(runTitle ? { title: runTitle } : {}),
              },
              stopEpoch: result.stopEpoch,
            };
            continueNow = true;
          }
          // Unarmed transient failures remain dispatching. They must never be mistaken for
          // an attempted legacy submission, or a durable, recoverable handoff.
          run.updatedAt = now;
        } else if (error) {
          missingRunIds.delete(run.id);
          if (
            (step.kind === 'submit' || step.kind === 'submitScheduled') &&
            (NOT_SENT_ERROR_CODES.has(error.code) || error.code === 'REQUEST_CONFLICT' ||
             (step.kind === 'submit' && error.outcome === 'not-sent'))
          ) {
            run.status = 'not_sent';
            run.reason = 'not_sent';
            run.finishedAt = now;
          } else {
            run.status = 'unconfirmed';
            run.submitted = true;
          }
          run.updatedAt = now;
        } else if (step.kind === 'getSubmission' && result === null && pendingHandoff(run) && step.supportsHandoff) {
          // Null is the direct Host API's explicit "not durably accepted" result.
          // Keep the original request and fence; restart clears this permission.
          missingRunIds.add(run.id);
          run.status = 'dispatching';
          run.submitted = false;
          run.updatedAt = now;
          continueNow = true;
        } else if (!isPlainObject(result)) {
          run.status = 'unconfirmed';
          run.submitted = true;
          run.updatedAt = now;
        } else {
          const runOwner = ownerOf(run);
          const subStatus = result.status;
          const subId = result.submissionId;
          const nativeReceipt = Number.isSafeInteger(subId) && subId > 0;
          // Host admission is already durable before a native submission exists.
          // A cancelled Host queue entry also retains a null-id terminal receipt.
          const hostReceipt = subId === null && (subStatus === 'queued' ||
            (subStatus === 'unanswered' && result.reason === 'cancelled'));
          if (
            result.botId !== runOwner.botId ||
            result.conversationId !== runOwner.conversationId ||
            result.requestId !== run.requestId ||
            typeof subStatus !== 'string' ||
            (!SUBMISSION_TERMINAL.has(subStatus) && !SUBMISSION_ACTIVE.has(subStatus)) ||
            (!nativeReceipt && !hostReceipt)
          ) {
            run.status = 'unconfirmed';
            run.submitted = true;
            run.updatedAt = now;
          } else {
            missingRunIds.delete(run.id);
            const handoff = handoffOf(run);
            if (handoff) {
              handoff.state = 'accepted';
              handoff.acceptedAt ??= now;
            }
            run.submissionStatus = subStatus;
            run.submissionId = subId;
            if (SUBMISSION_TERMINAL.has(subStatus)) {
              run.status = subStatus;
              run.finishedAt = now;
            } else {
              run.status = subStatus;
            }
            run.submitted = true;
            run.updatedAt = now;
          }
        }
        saveToDb(database, st);
        if (run.status === 'done') {
          deleted = finishDoneLocked(st, run);
          if (deleted) {
            scheduleAlarmsLocked(st);
          }
          saveToDb(database, st);
        }
        return run.status;
      });
    } catch {
      /* ignore settle error */
    }
    if (continueNow && status && ACTIVE_RUNS.has(status)) {
      drive();
    } else if (status && ACTIVE_RUNS.has(status)) {
      scheduleRetry();
    } else {
      drive();
    }
  }

  function drive() {
    if (closed || !ready || inflight) return;
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    const rt = getRuntime?.();
    const supportsHandoff = typeof rt?.getScheduleFence === 'function' && typeof rt?.submitScheduled === 'function';
    const step = planStepLocked(supportsHandoff);
    if (!step) {
      scheduleWakeIfActive();
      return;
    }
    if (!rt || (typeof isOnline === 'function' && !isOnline())) {
      scheduleRetry();
      return;
    }
    inflight = step;
    if (step.kind === 'submit' || step.kind === 'submitScheduled') {
      if (!claimPreSend(step)) {
        inflight = null;
        scheduleRetry();
        return;
      }
    }
    const botId = ownerOf(step.run).botId;
    const requestId = step.run.requestId;
    let promise;
    try {
      if (step.kind === 'getScheduleFence') {
        promise = rt.getScheduleFence(botId);
      } else if (step.kind === 'submitScheduled') {
        const handoff = handoffOf(step.run);
        promise = rt.submitScheduled(botId, { ...handoff.input, stopEpoch: handoff.stopEpoch });
      } else if (step.kind === 'submit') {
        // Older runtimes retain single-attempt semantics and never acquire a new
        // handoff marker. Only the fenced internal API permits automatic retry.
        const runTitle = typeof step.run.title === 'string' && step.run.title.trim() !== ''
          ? step.run.title.trim().slice(0, 200)
          : undefined;
        promise = rt.submit(botId, {
          requestId,
          text: scheduleText(step.run),
          origin: { sender: { kind: 'host', ...(runTitle ? { name: runTitle } : {}) }, replyTo: null },
        });
      } else {
        promise = rt.getSubmission(botId, requestId);
      }
    } catch (err) {
      settle(step, null, err);
      return;
    }
    Promise.resolve(promise).then(
      (res) => settle(step, res, null),
      (err) => settle(step, null, err),
    );
  }

  function createOp(owner, input, sourceTaskId) {
    return inTx((database) => {
      const st = loadFromDb(database);
      if (st.tasks.length >= MAX_TASKS) {
        throw conflictError('任务数已达上限');
      }
      const now = Date.now();
      const zoneId = resolveSystemTimeZone();
      const id = randomUUID();
      const task = newTask(owner, input, id, sourceTaskId, now, zoneId);
      st.tasks.push(task);
      saveToDb(database, st);
      scheduleAlarmsLocked(st);
      saveToDb(database, st);
      return mutationResult(st, task);
    });
  }

  function updateOp(owner, input) {
    return inTx((database) => {
      const st = loadFromDb(database);
      const id = assertCanonicalUuid(input.id, 'id');
      const revision = assertPositiveRevision(input.revision);
      const index = indexOfTask(st, owner, id);
      if (index < 0) throw conflictError('任务不存在');
      const task = st.tasks[index];
      if (task.revision !== revision) {
        throw conflictError('任务已被修改，请刷新后重试');
      }
      const merged = structuredClone(task);
      for (const [key, value] of Object.entries(input)) {
        if (key === 'action' || key === 'id' || key === 'revision') continue;
        merged[key] = Array.isArray(value) ? value.slice() : value;
      }
      if (input.weekday !== undefined && input.weekdays === undefined) delete merged.weekdays;
      if (input.weekdays !== undefined && input.weekday === undefined) delete merged.weekday;
      if (input.date === null || (input.date === undefined && merged.repeat !== 'once')) delete merged.date;
      validateScheduleTaskFields(merged);
      const now = Date.now();
      const zoneId = resolveSystemTimeZone();
      if (merged.enabled !== false) {
        merged.nextRunAt = nextAfter(merged, now, zoneId);
      } else {
        merged.nextRunAt = 0;
      }
      merged.revision = revision + 1;
      merged.updatedAt = now;
      st.tasks[index] = merged;
      saveToDb(database, st);
      scheduleAlarmsLocked(st);
      saveToDb(database, st);
      return mutationResult(st, merged);
    });
  }

  function deleteOp(owner, input) {
    return inTx((database) => {
      const st = loadFromDb(database);
      const id = assertCanonicalUuid(input.id, 'id');
      const revision = assertPositiveRevision(input.revision);
      const index = indexOfTask(st, owner, id);
      if (index < 0) throw conflictError('任务不存在');
      if (st.tasks[index].revision !== revision) {
        throw conflictError('任务已被修改，请刷新后重试');
      }
      st.tasks.splice(index, 1);
      saveToDb(database, st);
      scheduleAlarmsLocked(st);
      saveToDb(database, st);
      const zoneId = resolveSystemTimeZone();
      return {
        ...alarmStatus(st, zoneId),
        deleted: id,
      };
    });
  }

  function setEnabledOp(owner, input) {
    return inTx((database) => {
      const st = loadFromDb(database);
      const id = assertCanonicalUuid(input.id, 'id');
      const revision = assertPositiveRevision(input.revision);
      if (typeof input.enabled !== 'boolean') throw invalidError('enabled 必须是布尔值');
      const index = indexOfTask(st, owner, id);
      if (index < 0) throw conflictError('任务不存在');
      const task = st.tasks[index];
      if (task.revision !== revision) {
        throw conflictError('任务已被修改，请刷新后重试');
      }
      const merged = structuredClone(task);
      merged.enabled = input.enabled;
      const now = Date.now();
      const zoneId = resolveSystemTimeZone();
      if (input.enabled) {
        if ((merged.nextRunAt || 0) <= now) {
          merged.nextRunAt = nextAfter(merged, now, zoneId);
        }
      } else {
        merged.nextRunAt = 0;
      }
      merged.revision = revision + 1;
      merged.updatedAt = now;
      st.tasks[index] = merged;
      saveToDb(database, st);
      scheduleAlarmsLocked(st);
      saveToDb(database, st);
      return mutationResult(st, merged);
    });
  }

  function getOp(owner, input) {
    return inTx((database) => {
      const st = loadFromDb(database);
      const id = assertCanonicalUuid(input.id, 'id');
      const index = indexOfTask(st, owner, id);
      if (index < 0) throw messageError('NOT_FOUND', '任务不存在');
      const task = st.tasks[index];
      const zoneId = resolveSystemTimeZone();
      const result = {
        ...alarmStatus(st, zoneId),
        task: taskDTO(task, st.runs),
      };
      describeStatutory(result, [task], zoneId);
      return result;
    });
  }

  function listOp(owner, input) {
    return inTx((database) => {
      const st = loadFromDb(database);
      const cursor = input.cursor !== undefined ? assertCanonicalUuid(input.cursor, 'cursor') : null;
      const limit = input.limit !== undefined ? input.limit : DEFAULT_LIST_LIMIT;
      const enabledFilter = input.enabled;
      const matched = st.tasks.filter((task) => {
        if (!ownerMatches(task, owner)) return false;
        if (enabledFilter !== undefined && (task.enabled !== false) !== enabledFilter) return false;
        if (cursor !== null && task.id.localeCompare(cursor) <= 0) return false;
        return true;
      });
      matched.sort((a, b) => a.id.localeCompare(b.id));
      const count = Math.min(limit, matched.length);
      const nextCursor = count < matched.length ? matched[count - 1].id : null;
      const pageTasks = matched.slice(0, count);
      const pageDtos = pageTasks.map((t) => taskSummaryDTO(t, st.runs, { includeLatestRun: true }));
      const zoneId = resolveSystemTimeZone();
      const result = {
        ...alarmStatus(st, zoneId),
        tasks: pageDtos,
        nextCursor,
      };
      describeStatutory(result, pageTasks, zoneId);
      return result;
    });
  }

  return {
    start() {
      if (closed || ready) return;
      try {
        inTx((database) => {
          const st = loadFromDb(database);
          neutralizeNeverAttempted(st);
          markMissedLocked(st);
          saveToDb(database, st);
          ready = true;
          scheduleAlarmsLocked(st);
          saveToDb(database, st);
        });
      } catch {
        return;
      }
      drive();
    },

    notifyOnline() {
      if (closed || !ready) return;
      drive();
    },

    async execute(bot, input, options = {}) {
      if (closed) throw messageError('NOT_CONNECTED', 'host is closing');
      const normalized = normalizeScheduleTaskInput(input);
      if (normalized.action === 'requestExactAlarm') {
        return { requested: true, exactAlarmGranted: true };
      }
      const owner = {
        deviceId: host.deviceId,
        botId: bot.botId,
        conversationId: bot.primaryConversationId,
      };
      const sourceTaskId =
        Number.isSafeInteger(options.taskId) && options.taskId > 0 ? options.taskId : 1;
      switch (normalized.action) {
        case 'create':
          return createOp(owner, normalized, sourceTaskId);
        case 'update':
          return updateOp(owner, normalized);
        case 'delete':
          return deleteOp(owner, normalized);
        case 'setEnabled':
          return setEnabledOp(owner, normalized);
        case 'list':
          return listOp(owner, normalized);
        case 'get':
          return getOp(owner, normalized);
        default:
          throw invalidError(`未知操作: ${normalized.action}`);
      }
    },

    async learningSkillCall(bot, name, args = {}, { signal } = {}) {
      signal?.throwIfAborted();
      if (closed) throw messageError('NOT_CONNECTED', 'host is closing');
      const { consolidated, pruned } = normalizeLearningSkillCall(name, args);
      return inTx((database) => {
        const st = loadFromDb(database);
        const tasks = st.tasks.filter(task => ownerOf(task).deviceId === host.deviceId && ownerOf(task).botId === bot.botId);
        if (tasks.length > MAX_TASKS) throw storeError('Too many scheduled tasks');
        if (name === 'referenced_skill_names') return [...new Set(tasks.flatMap(task => task.skills ?? []))].sort();
        const rewrites = [];
        for (const task of tasks) {
          const before = task.skills ?? [];
          const mapped = {};
          const dropped = [];
          const after = [];
          for (const skill of before) {
            let target = skill;
            if (Object.hasOwn(consolidated, skill)) { target = consolidated[skill]; mapped[skill] = target; }
            else if (pruned.includes(skill)) { dropped.push(skill); continue; }
            if (!after.includes(target)) after.push(target);
          }
          if (JSON.stringify(before) === JSON.stringify(after)) continue;
          task.skills = after;
          task.revision += 1;
          task.updatedAt = Date.now();
          rewrites.push({ job_id: task.id, job_name: task.title, before, after, mapped, dropped });
        }
        if (rewrites.length) {
          saveToDb(database, st);
          scheduleAlarmsLocked(st);
          saveToDb(database, st);
        }
        return { rewrites, jobs_updated: rewrites.length, jobs_scanned: tasks.length };
      });
    },

    async pauseBot(bot) {
      if (closed) return;
      try {
        inTx((database) => {
          const st = loadFromDb(database);
          const owner = {
            deviceId: host.deviceId,
            botId: bot.botId,
            conversationId: bot.primaryConversationId,
          };
          let changed = false;
          const now = Date.now();
          for (const task of st.tasks) {
            if (ownerMatches(task, owner) && task.enabled !== false) {
              task.enabled = false;
              task.nextRunAt = 0;
              task.revision = (task.revision || 1) + 1;
              task.updatedAt = now;
              changed = true;
            }
          }
          if (changed) {
            saveToDb(database, st);
            scheduleAlarmsLocked(st);
            saveToDb(database, st);
          }
        });
      } catch {
        /* best effort */
      }
    },

    async deleteBot(bot) {
      if (closed) return;
      try {
        inTx((database) => {
          const st = loadFromDb(database);
          const owner = {
            deviceId: host.deviceId,
            botId: bot.botId,
            conversationId: bot.primaryConversationId,
          };
          const before = st.tasks.length;
          st.tasks = st.tasks.filter((task) => !ownerMatches(task, owner));
          const now = Date.now();
          for (const run of st.runs) {
            if (ownerMatches(run, owner) &&
                ((run.status === 'dispatching' && !run.submitted) || pendingHandoff(run))) {
              run.status = 'skipped_offline';
              run.reason = 'task_deleted';
              run.finishedAt = now;
              run.submitted = true;
              missingRunIds.delete(run.id);
            }
          }
          if (st.tasks.length !== before) {
            saveToDb(database, st);
            scheduleAlarmsLocked(st);
            saveToDb(database, st);
          } else {
            saveToDb(database, st);
          }
        });
      } catch {
        /* best effort */
      }
    },

    async close() {
      if (closed) return;
      closed = true;
      ready = false;
      inflight = null;
      missingRunIds.clear();
      if (alarmTimer) {
        clearTimeout(alarmTimer);
        alarmTimer = null;
      }
      if (wakeTimer) {
        clearTimeout(wakeTimer);
        wakeTimer = null;
      }
      if (db) {
        try {
          db.close();
        } catch {
          /* ignore */
        }
        db = null;
      }
    },
  };
}
