// host-core/schedule-protocol.js
// Pure boundary validation for scheduled task tool & control inputs.
// No node:* or runtime dependencies so both Host and client bundles can import it.

import { assertId, messageError } from './message-protocol.js';
import {
  SCHEDULE_REPEATS,
  ScheduleRule,
  compileScheduleCron,
} from './schedule-calendar.js';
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
  SCHEDULE_TIMES_MAX,
} from '../center-contract/operations/automation.js';

const REPEATS_SET = new Set(SCHEDULE_REPEATS);
const MULTI_TIME_REPEATS_SET = new Set(SCHEDULE_MULTI_TIME_REPEATS);
const CALENDAR_FILTERS_SET = new Set(SCHEDULE_CALENDAR_FILTERS);
const DELIVERIES_SET = new Set(SCHEDULE_DELIVERIES);
const MISSED_POLICIES_SET = new Set(SCHEDULE_MISSED_POLICIES);
const ALARM_MODES = new Set(SCHEDULE_ALARM_MODES);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIME_RE = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
const DATE_RE = /^([1-9][0-9]{3})-([0-9]{2})-([0-9]{2})$/;
const INTERNAL_SCHEDULE_TASK_FIELDS = Object.freeze(['cronFields', 'intervalAnchorAt']);

const CREATE_FIELDS = new Set(['action', ...SCHEDULE_MUTABLE_KEYS, 'deleteAfterRun']);
const UPDATE_FIELDS = new Set(['action', 'id', 'revision', ...SCHEDULE_MUTABLE_KEYS, 'deleteAfterRun']);

const DELETE_FIELDS = new Set(['action', 'id', 'revision']);
const ENABLE_FIELDS = new Set(['action', 'id', 'revision', 'enabled']);
const LIST_FIELDS = new Set(['action', 'cursor', 'limit', 'enabled']);
const GET_FIELDS = new Set(['action', 'id']);
const EXACT_ALARM_FIELDS = new Set(['action']);

export function validateScheduleSkills(value) {
  if (!Array.isArray(value) || value.length > 100 || new Set(value).size !== value.length) {
    throw invalid('skills must be a unique array of at most 100 skill names');
  }
  for (const name of value) {
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
      throw invalid('skills must contain skill names, not paths or prompts');
    }
  }
  return value;
}

export function normalizeLearningSkillCall(name, args) {
  if (!isPlainObject(args)) throw invalid('args must be an object');
  if (name === 'referenced_skill_names') {
    rejectUnknownFields(args, new Set());
    return {};
  }
  if (name !== 'rewrite_skill_refs') throw invalid('Unsupported schedule call');
  rejectUnknownFields(args, new Set(['consolidated', 'pruned']));
  const consolidated = args.consolidated ?? {};
  const pruned = args.pruned ?? [];
  if (!isPlainObject(consolidated) || Object.keys(consolidated).length > 100) throw invalid('Invalid consolidated map');
  validateScheduleSkills(Object.keys(consolidated));
  for (const target of Object.values(consolidated)) validateScheduleSkills([target]);
  validateScheduleSkills(pruned);
  return { consolidated, pruned };
}

function invalid(message) {
  return messageError('INVALID_ARGUMENT', message);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownFields(value, allowed) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw invalid(`未知参数: ${key}`);
    }
  }
}

export function assertCanonicalUuid(value, label = 'id') {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw invalid(`${label} 必须是规范 UUID`);
  }
  return value;
}

export function assertPositiveRevision(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalid('revision 必须是正整数');
  }
  return value;
}

function assertWellFormedRange(value, minLen, maxLen, label) {
  if (
    typeof value !== 'string' ||
    value.length < minLen ||
    value.length > maxLen ||
    !value.isWellFormed() ||
    value.trim().length === 0
  ) {
    throw invalid(`${label} 必须是 ${minLen}..${maxLen} 字符的非空白文本`);
  }
  return value;
}

function validateScheduleTime(value) {
  if (typeof value !== 'string' || !TIME_RE.test(value)) {
    throw invalid('时间格式无效');
  }
  return value;
}

function validateScheduleTimes(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > SCHEDULE_TIMES_MAX) {
    throw invalid(`times 必须是 1..${SCHEDULE_TIMES_MAX} 个不重复的 HH:mm 时间`);
  }
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !TIME_RE.test(item) || seen.has(item)) {
      throw invalid(`times 必须是 1..${SCHEDULE_TIMES_MAX} 个不重复的 HH:mm 时间`);
    }
    seen.add(item);
  }
  return value;
}

function validateScheduleDate(value) {
  const match = typeof value === 'string' ? DATE_RE.exec(value) : null;
  if (!match) {
    throw invalid('执行日期必须是有效的 YYYY-MM-DD');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    throw invalid('执行日期必须是有效的 YYYY-MM-DD');
  }
  return value;
}

function validateScheduleWeekdays(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 7) {
    throw invalid('weekdays 必须是 1..7 个不重复的 1..7 整数');
  }
  const seen = new Set();
  for (const day of value) {
    if (!Number.isInteger(day) || day < 1 || day > 7 || seen.has(day)) {
      throw invalid('weekdays 必须是 1..7 个不重复的 1..7 整数');
    }
    seen.add(day);
  }
  return value;
}

function validateScheduleCron(value) {
  assertWellFormedRange(value, 1, SCHEDULE_CRON_MAX_LEN, 'cron');
  try {
    compileScheduleCron(value);
  } catch (err) {
    throw invalid(err?.message || 'cron 表达式无效');
  }
  return value;
}

function validateScheduleCalendarFilter(value) {
  if (typeof value !== 'string' || !CALENDAR_FILTERS_SET.has(value)) {
    throw invalid('calendarFilter 必须是 all、statutoryWorkday 或 statutoryHoliday');
  }
  return value;
}

function validateScheduleIntervalMinutes(value) {
  if (
    !Number.isInteger(value) ||
    value < SCHEDULE_INTERVAL_MIN ||
    value > SCHEDULE_INTERVAL_MAX
  ) {
    throw invalid(`intervalMinutes 必须是 ${SCHEDULE_INTERVAL_MIN}..${SCHEDULE_INTERVAL_MAX} 的整数`);
  }
  return value;
}

function validateScheduleDelivery(value) {
  if (typeof value !== 'string' || !DELIVERIES_SET.has(value)) {
    throw invalid('delivery 必须是 always、onChange 或 silent');
  }
  return value;
}

function validateScheduleMissedPolicy(value) {
  if (typeof value !== 'string' || !MISSED_POLICIES_SET.has(value)) {
    throw invalid('missedPolicy 必须是 skip 或 once');
  }
  return value;
}

function validateProvidedFieldFormats(fields, { partial }) {
  if (fields.title !== undefined) assertWellFormedRange(fields.title, 1, 80, 'title');
  if (fields.prompt !== undefined) assertWellFormedRange(fields.prompt, 1, 8000, 'prompt');
  if (fields.skills !== undefined) validateScheduleSkills(fields.skills);
  if (fields.repeat !== undefined && (typeof fields.repeat !== 'string' || !REPEATS_SET.has(fields.repeat))) {
    throw invalid('重复方式无效');
  }
  if (fields.delivery !== undefined) validateScheduleDelivery(fields.delivery);
  if (fields.missedPolicy !== undefined) validateScheduleMissedPolicy(fields.missedPolicy);
  if (fields.alarmMode !== undefined && (typeof fields.alarmMode !== 'string' || !ALARM_MODES.has(fields.alarmMode))) {
    throw invalid('alarmMode 必须是 exact 或 alarmClock');
  }
  if (fields.vibrate !== undefined && typeof fields.vibrate !== 'boolean') {
    throw invalid('vibrate 必须是布尔值');
  }
  if (fields.weekday !== undefined && (!Number.isInteger(fields.weekday) || fields.weekday < 1 || fields.weekday > 7)) {
    throw invalid('weekday 必须是 1..7 的整数');
  }
  if (fields.weekdays !== undefined) validateScheduleWeekdays(fields.weekdays);
  if (fields.weekday !== undefined && fields.weekdays !== undefined) {
    throw invalid('weekday 与 weekdays 不能同时提供');
  }
  if (fields.repeat !== undefined && fields.repeat !== 'weekly' &&
      (fields.weekday !== undefined || fields.weekdays !== undefined)) {
    throw invalid('只有每周任务可以指定 weekday/weekdays');
  }
  if (fields.repeat !== undefined && fields.repeat !== 'monthly' && fields.monthDay !== undefined) {
    throw invalid('只有每月任务可以指定 monthDay');
  }
  if (fields.monthDay !== undefined && (!Number.isInteger(fields.monthDay) || fields.monthDay < 1 || fields.monthDay > 31)) {
    throw invalid('monthDay 必须是 1..31 的整数');
  }

  const hasTime = fields.time !== undefined;
  const hasTimes = fields.times !== undefined;
  const hasDate = fields.date !== undefined;
  const hasNonNullDate = hasDate && fields.date !== null;
  const hasCron = fields.cron !== undefined;
  const hasCalendarFilter = fields.calendarFilter !== undefined;
  const hasInterval = fields.intervalMinutes !== undefined;

  if (hasTime && hasTimes) {
    throw invalid('time 与 times 不能同时提供');
  }
  if (hasTime) validateScheduleTime(fields.time);
  if (hasTimes) validateScheduleTimes(fields.times);
  if (hasDate) {
    if (fields.date === null) {
      if (!partial) throw invalid('执行日期必须是有效的 YYYY-MM-DD');
    } else {
      validateScheduleDate(fields.date);
    }
  }
  // Complete rules are compiled once by ScheduleRule.fromJson below.
  if (hasCron && partial) validateScheduleCron(fields.cron);
  if (hasCalendarFilter) validateScheduleCalendarFilter(fields.calendarFilter);
  if (hasInterval) validateScheduleIntervalMinutes(fields.intervalMinutes);

  if ((hasCron || hasCalendarFilter) && (hasTime || hasTimes || hasNonNullDate || hasInterval)) {
    throw invalid('cron 参数不能与 time、times、date 或 intervalMinutes 同时提供');
  }
  if (hasInterval && (hasTime || hasTimes || hasNonNullDate || hasCron || hasCalendarFilter)) {
    throw invalid('intervalMinutes 不能与 time、times、date、cron 或 calendarFilter 同时提供');
  }
  if (hasTimes && hasNonNullDate) {
    throw invalid('times 不能与 date 同时提供');
  }

  if (fields.repeat === undefined) return;
  if (hasNonNullDate && fields.repeat !== 'once') throw invalid('只有单次任务可以指定执行日期');
  if (hasTimes && !MULTI_TIME_REPEATS_SET.has(fields.repeat)) throw invalid('该规则不支持 times');
  if (hasTime && (fields.repeat === 'cron' || fields.repeat === 'interval')) throw invalid('该规则不支持 time');
  if ((hasCron || hasCalendarFilter) && fields.repeat !== 'cron') throw invalid('只有 cron 任务支持 cron/calendarFilter');
  if (hasInterval && fields.repeat !== 'interval') throw invalid('只有 interval 任务支持 intervalMinutes');
}

export function validateScheduleTaskFields(task) {
  if (!isPlainObject(task)) throw invalid('任务数据无效');
  assertWellFormedRange(task.title, 1, 80, 'title');
  assertWellFormedRange(task.prompt, 1, 8000, 'prompt');
  if (typeof task.repeat !== 'string' || !REPEATS_SET.has(task.repeat)) {
    throw invalid('重复方式无效');
  }
  validateProvidedFieldFormats(task, { partial: false });

  try {
    ScheduleRule.fromJson(task);
  } catch (err) {
    throw invalid(err?.message || '重复规则无效');
  }
}

export function normalizeScheduleTaskInput(input) {
  if (!isPlainObject(input)) throw invalid('缺少参数');
  const action = input.action;
  if (typeof action !== 'string' || action === '') throw invalid('缺少 action');
  // Older clients send this flag even when the user never touched it.
  if (input.deleteAfterRun !== undefined && typeof input.deleteAfterRun !== 'boolean') {
    throw invalid('deleteAfterRun 必须是布尔值');
  }
  switch (action) {
    case 'list': {
      rejectUnknownFields(input, LIST_FIELDS);
      const out = { action: 'list' };
      if (input.cursor !== undefined && input.cursor !== null) {
        out.cursor = assertCanonicalUuid(input.cursor, 'cursor');
      }
      if (input.limit !== undefined) {
        if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 50) {
          throw invalid('limit 必须是 1..50 的整数');
        }
        out.limit = input.limit;
      }
      if (input.enabled !== undefined) {
        if (typeof input.enabled !== 'boolean') {
          throw invalid('enabled 必须是布尔值');
        }
        out.enabled = input.enabled;
      }
      return out;
    }
    case 'get': {
      rejectUnknownFields(input, GET_FIELDS);
      return {
        action: 'get',
        id: assertCanonicalUuid(input.id, 'id'),
      };
    }
    case 'create': {
      rejectUnknownFields(input, CREATE_FIELDS);
      const out = { action: 'create' };
      for (const key of ['title', 'prompt', 'repeat']) {
        if (input[key] === undefined || input[key] === null) throw invalid(`缺少必要参数: ${key}`);
        out[key] = input[key];
      }
      out.skills = input.skills === undefined ? [] : validateScheduleSkills(input.skills).slice();
      for (const key of SCHEDULE_MUTABLE_KEYS) {
        if (key === 'title' || key === 'prompt' || key === 'repeat' || key === 'skills') continue;
        if (input[key] !== undefined) {
          out[key] = Array.isArray(input[key]) ? input[key].slice() : input[key];
        }
      }
      validateScheduleTaskFields(out);
      return out;
    }
    case 'update': {
      rejectUnknownFields(input, UPDATE_FIELDS);
      const out = {
        action: 'update',
        id: assertCanonicalUuid(input.id, 'id'),
        revision: assertPositiveRevision(input.revision),
      };
      for (const key of SCHEDULE_MUTABLE_KEYS) {
        if (input[key] !== undefined) {
          out[key] = Array.isArray(input[key]) ? input[key].slice() : input[key];
        }
      }
      validateProvidedFieldFormats(out, { partial: true });
      return out;
    }
    case 'delete': {
      rejectUnknownFields(input, DELETE_FIELDS);
      return {
        action: 'delete',
        id: assertCanonicalUuid(input.id, 'id'),
        revision: assertPositiveRevision(input.revision),
      };
    }
    case 'setEnabled': {
      rejectUnknownFields(input, ENABLE_FIELDS);
      if (typeof input.enabled !== 'boolean') throw invalid('enabled 必须是布尔值');
      return {
        action: 'setEnabled',
        id: assertCanonicalUuid(input.id, 'id'),
        revision: assertPositiveRevision(input.revision),
        enabled: input.enabled,
      };
    }
    case 'requestExactAlarm': {
      rejectUnknownFields(input, EXACT_ALARM_FIELDS);
      return { action: 'requestExactAlarm' };
    }
    default:
      throw invalid(`未知操作: ${action}`);
  }
}

function stripInternalTaskFields(task) {
  if (!isPlainObject(task)) return task;
  let needsClone = false;
  for (const key of INTERNAL_SCHEDULE_TASK_FIELDS) {
    if (Object.hasOwn(task, key)) {
      needsClone = true;
      break;
    }
  }
  if (!needsClone) return task;
  const cleaned = { ...task };
  for (const key of INTERNAL_SCHEDULE_TASK_FIELDS) {
    delete cleaned[key];
  }
  return cleaned;
}

export function sanitizeScheduleReceipt(result) {
  if (!isPlainObject(result)) return result;
  const task = result.task !== undefined ? stripInternalTaskFields(result.task) : undefined;
  let tasks = result.tasks;
  if (Array.isArray(result.tasks)) {
    let changed = false;
    const mapped = result.tasks.map((item) => {
      const cleaned = stripInternalTaskFields(item);
      if (cleaned !== item) changed = true;
      return cleaned;
    });
    if (changed) tasks = mapped;
  }
  if (task === result.task && tasks === result.tasks) return result;
  return {
    ...result,
    ...(task !== undefined ? { task } : {}),
    ...(tasks !== undefined ? { tasks } : {}),
  };
}

export function normalizeScheduleControlParams(params) {
  if (!isPlainObject(params)) throw invalid('params must be an object');
  rejectUnknownFields(params, new Set(['botId', 'input']));
  assertId(params.botId, 'botId');
  return {
    botId: params.botId,
    input: normalizeScheduleTaskInput(params.input),
  };
}
