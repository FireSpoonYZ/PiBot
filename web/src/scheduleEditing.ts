import {
  MAX_CRON_LENGTH,
  MAX_TIMES_COUNT as MAX_SCHEDULE_TIMES,
  MIN_INTERVAL_MINUTES,
  MAX_INTERVAL_MINUTES,
  SCHEDULE_MULTI_TIME_REPEATS,
  SCHEDULE_CALENDAR_FILTERS,
  getDefaultScheduleCalendar,
  ScheduleCalendar,
  ScheduleRule,
  type ScheduleCalendarDescription,
} from '../../host-core/schedule-calendar.js';
import type {
  BotScheduleCalendarFilter,
  BotScheduleDelivery,
  BotScheduleDraft,
  BotScheduleMissedPolicy,
  BotScheduleRepeat,
  BotScheduleTask,
} from './hub/shared.tsx';

type Detail = Omit<BotScheduleTask, 'nextRunAt' | 'prompt'> & { nextRunAt?: number; prompt: string };
export type ScheduleDeleteTarget = Pick<BotScheduleTask, 'id' | 'revision' | 'title'>;
export type ScheduleTextFn = (zh: string, en: string) => string;
export type ScheduleIntervalUnit = 'minutes' | 'hours' | 'days';

/** Accepts both full drafts and legacy partial draft objects (e.g., tests omitting new fields). */
export type ScheduleDraftInput = Omit<
  BotScheduleDraft,
  'times' | 'cron' | 'calendarFilter' | 'intervalMinutes' | 'delivery' | 'missedPolicy'
> &
  Partial<
    Pick<
      BotScheduleDraft,
      'times' | 'cron' | 'calendarFilter' | 'intervalMinutes' | 'delivery' | 'missedPolicy'
    >
  >;

export { MAX_SCHEDULE_TIMES, MAX_CRON_LENGTH, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES };

const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const MULTI_TIME_REPEATS = new Set<BotScheduleRepeat>(SCHEDULE_MULTI_TIME_REPEATS);
const CALENDAR_FILTERS = new Set<BotScheduleCalendarFilter>(SCHEDULE_CALENDAR_FILTERS);
const DELIVERIES = new Set<BotScheduleDelivery>(['always', 'onChange', 'silent']);
const MISSED_POLICIES = new Set<BotScheduleMissedPolicy>(['skip', 'once']);

export const SCHEDULE_WEEKDAY_SHORT: Record<number, { zh: string; en: string }> = {
  1: { zh: '一', en: 'M' },
  2: { zh: '二', en: 'T' },
  3: { zh: '三', en: 'W' },
  4: { zh: '四', en: 'T' },
  5: { zh: '五', en: 'F' },
  6: { zh: '六', en: 'S' },
  7: { zh: '日', en: 'S' },
};

export const SCHEDULE_WEEKDAY_FULL: Record<number, { zh: string; en: string }> = {
  1: { zh: '周一', en: 'Monday' },
  2: { zh: '周二', en: 'Tuesday' },
  3: { zh: '周三', en: 'Wednesday' },
  4: { zh: '周四', en: 'Thursday' },
  5: { zh: '周五', en: 'Friday' },
  6: { zh: '周六', en: 'Saturday' },
  7: { zh: '周日', en: 'Sunday' },
};

export const SCHEDULE_REPEAT_PRESETS: ReadonlyArray<{
  value: string;
  zh: string;
  en: string;
  weekdays?: number[];
}> = [
  { value: 'daily', zh: '每天', en: 'Every day' },
  { value: 'statutoryWorkday', zh: '法定工作日', en: 'Statutory workdays' },
  { value: 'statutoryHoliday', zh: '法定节假日', en: 'Statutory holidays' },
  { value: 'weekdays-mon-fri', zh: '每周一至周五', en: 'Mon – Fri', weekdays: [1, 2, 3, 4, 5] },
  { value: 'weekends-sat-sun', zh: '每个周末（周六、周日）', en: 'Weekends (Sat & Sun)', weekdays: [6, 7] },
  { value: 'weekly', zh: '自定义每周几…', en: 'Custom weekdays…' },
  { value: 'monthly', zh: '每月固定日期', en: 'Monthly on day' },
  { value: 'interval', zh: '每隔固定时长', en: 'Fixed interval' },
  { value: 'cron', zh: 'Cron 表达式', en: 'Cron expression' },
  { value: 'once', zh: '单次执行', en: 'Once' },
];

export const SCHEDULE_CALENDAR_FILTER_OPTIONS: ReadonlyArray<{
  value: BotScheduleCalendarFilter;
  zh: string;
  en: string;
}> = [
  { value: 'all', zh: '不限（所有日期）', en: 'All days' },
  { value: 'statutoryWorkday', zh: '仅法定工作日', en: 'Statutory workdays only' },
  { value: 'statutoryHoliday', zh: '仅法定节假日', en: 'Statutory holidays only' },
];

export const SCHEDULE_INTERVAL_UNITS: ReadonlyArray<{
  value: ScheduleIntervalUnit;
  multiplier: number;
  max: number;
  zh: string;
  en: string;
}> = [
  { value: 'minutes', multiplier: 1, max: MAX_INTERVAL_MINUTES, zh: '分钟', en: 'Minutes' },
  { value: 'hours', multiplier: 60, max: MAX_INTERVAL_MINUTES / 60, zh: '小时', en: 'Hours' },
  { value: 'days', multiplier: 1440, max: MAX_INTERVAL_MINUTES / 1440, zh: '天', en: 'Days' },
];

export const SCHEDULE_DELIVERY_OPTIONS: ReadonlyArray<{
  value: BotScheduleDelivery;
  zh: string;
  en: string;
  descZh: string;
  descEn: string;
}> = [
  {
    value: 'always',
    zh: '每次汇报',
    en: 'Always report',
    descZh: '每次执行完成后都向对话汇报结果。',
    descEn: 'Report every completed run in chat.',
  },
  {
    value: 'onChange',
    zh: '有事才汇报',
    en: 'Only when noteworthy',
    descZh: '仅在有变化或需要关注时汇报；错误或待确认仍会显示。',
    descEn: 'Report only when something changed or needs attention; errors and confirmations stay visible.',
  },
  {
    value: 'silent',
    zh: '成功后静默',
    en: 'Silent on success',
    descZh: '执行成功后静默不打扰；错误或待确认仍会显示。',
    descEn: 'Stay quiet after successful runs; errors and confirmations stay visible.',
  },
];

export const SCHEDULE_MISSED_POLICY_OPTIONS: ReadonlyArray<{
  value: BotScheduleMissedPolicy;
  zh: string;
  en: string;
  descZh: string;
  descEn: string;
}> = [
  {
    value: 'skip',
    zh: '跳过',
    en: 'Skip missed runs',
    descZh: '设备离线错过计划时不再补发，等待下一次计划。',
    descEn: 'Do not catch up runs missed while offline; wait for the next scheduled run.',
  },
  {
    value: 'once',
    zh: '离线后补一次',
    en: 'Run once after reconnect',
    descZh: '设备离线错过一次或多次后，恢复在线时补执行一次。',
    descEn: 'If one or more runs were missed while offline, catch up once after reconnecting.',
  },
];

export function supportsMultipleTimes(repeat: BotScheduleRepeat): boolean {
  return MULTI_TIME_REPEATS.has(repeat);
}

export function createDefaultScheduleDraft(options?: {
  androidDefaults?: boolean;
  enabled?: boolean;
}): BotScheduleDraft {
  const androidDefaults = options?.androidDefaults === true;
  return {
    enabled: options?.enabled ?? true,
    title: '',
    prompt: '',
    repeat: 'daily',
    time: '08:00',
    times: ['08:00'],
    weekdays: [1, 2, 3, 4, 5],
    monthDay: 1,
    cron: '',
    calendarFilter: 'all',
    intervalMinutes: 60,
    delivery: 'always',
    missedPolicy: 'skip',
    alarmMode: androidDefaults ? 'alarmClock' : 'exact',
    vibrate: androidDefaults,
  };
}

export function draftTimeEntries(draft: Pick<ScheduleDraftInput, 'repeat' | 'time' | 'times'>): string[] {
  return supportsMultipleTimes(draft.repeat) && draft.times ? draft.times.slice() : [draft.time];
}

export function suggestNextScheduleTime(existing: readonly string[]): string {
  const taken = new Set(existing.filter((item) => TIME_RE.test(item)));
  let baseHour = 8;
  let baseMinute = 0;
  for (let i = existing.length - 1; i >= 0; i -= 1) {
    if (TIME_RE.test(existing[i])) {
      const [h, m] = existing[i].split(':').map(Number);
      baseHour = h;
      baseMinute = m;
      break;
    }
  }
  const fmt = (h: number, m: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  for (let offset = 1; offset <= 24; offset += 1) {
    const candidate = fmt((baseHour + offset) % 24, baseMinute);
    if (!taken.has(candidate)) return candidate;
  }
  return '08:00';
}

export function inferIntervalParts(intervalMinutes: number): { amount: number; unit: ScheduleIntervalUnit } {
  if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < MIN_INTERVAL_MINUTES) {
    return { amount: 1, unit: 'hours' };
  }
  if (intervalMinutes % 1440 === 0) return { amount: intervalMinutes / 1440, unit: 'days' };
  if (intervalMinutes % 60 === 0) return { amount: intervalMinutes / 60, unit: 'hours' };
  return { amount: intervalMinutes, unit: 'minutes' };
}

export function intervalPartsToMinutes(amount: number, unit: ScheduleIntervalUnit): number {
  if (!Number.isFinite(amount) || !Number.isInteger(amount)) return Number.NaN;
  const spec = SCHEDULE_INTERVAL_UNITS.find((u) => u.value === unit);
  return spec ? amount * spec.multiplier : Number.NaN;
}

export function repeatPresetValue(
  draft: Pick<BotScheduleDraft, 'repeat' | 'weekdays'>,
  customWeekdays: boolean,
): string {
  if (draft.repeat !== 'weekly') return draft.repeat;
  if (customWeekdays) return 'weekly';
  const sorted = [...draft.weekdays].sort((a, b) => a - b).join(',');
  if (sorted === '1,2,3,4,5') return 'weekdays-mon-fri';
  if (sorted === '6,7') return 'weekends-sat-sun';
  return 'weekly';
}

/** Switch repeat cadence while preserving inactive rule fields so switching back is lossless. */
export function applyRepeatPresetToDraft(
  prev: BotScheduleDraft,
  val: string,
): { draft: BotScheduleDraft; customWeekdays: boolean } {
  const preset = SCHEDULE_REPEAT_PRESETS.find((o) => o.value === val);
  const safeSingleTime = TIME_RE.test(prev.time)
    ? prev.time
    : prev.times.find((item) => TIME_RE.test(item)) ?? '08:00';
  const safeTimes = prev.times.length > 0 ? prev.times : [safeSingleTime];

  if (preset?.weekdays) {
    return {
      customWeekdays: false,
      draft: {
        ...prev,
        repeat: 'weekly',
        weekdays: preset.weekdays.slice(),
        times: safeTimes,
        time: safeSingleTime,
      },
    };
  }
  if (val === 'weekly') {
    return {
      customWeekdays: true,
      draft: {
        ...prev,
        repeat: 'weekly',
        weekdays: prev.weekdays.length > 0 ? prev.weekdays : [1],
        times: safeTimes,
        time: safeSingleTime,
      },
    };
  }
  const nextRepeat = val as BotScheduleRepeat;
  if (nextRepeat === 'once') {
    return {
      customWeekdays: false,
      draft: { ...prev, repeat: 'once', time: safeSingleTime },
    };
  }
  if (supportsMultipleTimes(nextRepeat)) {
    return {
      customWeekdays: false,
      draft: { ...prev, repeat: nextRepeat, times: safeTimes, time: safeSingleTime },
    };
  }
  return {
    customWeekdays: false,
    draft: { ...prev, repeat: nextRepeat },
  };
}

export function sampleScheduleHostNow(
  clock: { now: number; sampledAt: number } | null | undefined,
  sampleMs = Date.now(),
): number | null {
  if (!clock || !Number.isFinite(clock.now) || clock.now <= 0) return null;
  return clock.now + Math.max(0, sampleMs - clock.sampledAt);
}

// Re-read the Host after the next one-shot is due. Only the Host can tell whether it fired.
export function scheduleOnceRefresh(
  tasks: readonly (Pick<BotScheduleTask, 'repeat' | 'enabled'> & { nextRunAt?: number })[],
  clock: { now: number; sampledAt: number },
  refresh: () => void,
) {
  let due = Infinity;
  for (const task of tasks) {
    if (task.repeat === 'once' && task.enabled !== false && task.nextRunAt && task.nextRunAt > 0) {
      due = Math.min(due, task.nextRunAt);
    }
  }
  if (!Number.isFinite(due)) return;
  const elapsed = Math.max(0, Date.now() - clock.sampledAt);
  // An Android alarm may still be pending. Avoid a tight loop if the Host reports an overdue task.
  const delay = due <= clock.now ? 15_000 : Math.max(0, due - clock.now - elapsed) + 250;
  const timer = setTimeout(refresh, Math.min(delay, 2_147_483_647));
  return () => clearTimeout(timer);
}

export type ScheduleDraftValidationIssue =
  | 'missing_text'
  | 'invalid_time'
  | 'duplicate_time'
  | 'too_many_times'
  | 'missing_weekdays'
  | 'invalid_date'
  | 'past_date'
  | 'invalid_cron'
  | 'no_cron_matches'
  | 'invalid_interval'
  | 'missing_edit_baseline';

export function scheduleValidationMessage(issue: ScheduleDraftValidationIssue, t: ScheduleTextFn): string {
  switch (issue) {
    case 'missing_text':
      return t('请填写任务名称与执行指令', 'Please enter a task name and instructions');
    case 'invalid_time':
      return t('时间格式无效，请使用 HH:mm', 'Use HH:mm for the schedule time');
    case 'duplicate_time':
      return t('存在重复的触发时间，请修改或删除重复项', 'Duplicate trigger times found. Edit or remove duplicates.');
    case 'too_many_times':
      return t('最多可添加 24 个触发时间', 'You can add up to 24 trigger times');
    case 'missing_weekdays':
      return t('请至少选择一个执行星期', 'Select at least one weekday');
    case 'invalid_date':
      return t('执行日期无效，请使用 YYYY-MM-DD', 'Use a valid YYYY-MM-DD date');
    case 'past_date':
      return t('单次任务的执行时间已过，请选择将来的日期和时间', 'That one-shot date and time has already passed. Choose a future date and time.');
    case 'invalid_cron':
      return t(
        'Cron 表达式无效：请检查五段（分 时 日 月 周），例如 0 8-20/4 * * *',
        'Invalid cron expression: check the 5 fields (min hour day month weekday), e.g. 0 8-20/4 * * *',
      );
    case 'no_cron_matches':
      return t(
        '没有符合条件的执行时间，请检查 Cron 日期、星期和法定日历筛选。',
        'No upcoming runs. Check the cron date, weekday and calendar filter.',
      );
    case 'invalid_interval':
      return t(
        '执行间隔无效：需为 1 分钟至 365 天（1–525600 分钟）之间的整数',
        'Invalid interval: enter a whole number between 1 minute and 365 days (1–525,600 minutes)',
      );
    case 'missing_edit_baseline':
      return t('编辑详情已失效，请重新打开任务', 'Reopen the schedule to edit the current version');
  }
}

// Use the Host parser for both preview and save. Only distinguish errors that need different controls.
function parseDraftRule(draft: ScheduleDraftInput, fields: Record<string, unknown>): ScheduleRule | ScheduleDraftValidationIssue {
  try {
    // Check the original expression (including whitespace) before saving its trimmed form.
    return ScheduleRule.fromJson(draft.repeat === 'cron' ? { ...fields, cron: draft.cron } : fields);
  } catch {
    if (draft.repeat === 'cron') return 'invalid_cron';
    if (draft.repeat === 'interval') return 'invalid_interval';
    if (draft.repeat === 'once') return TIME_RE.test(draft.time) ? 'invalid_date' : 'invalid_time';
    const entries = draftTimeEntries(draft);
    if (entries.length > MAX_SCHEDULE_TIMES) return 'too_many_times';
    if (!entries.length || entries.some((time) => !TIME_RE.test(time))) return 'invalid_time';
    if (new Set(entries).size !== entries.length) return 'duplicate_time';
    return draft.repeat === 'weekly' ? 'missing_weekdays' : 'invalid_time';
  }
}

export function parseScheduleTaskDetail(reply: unknown, expectedId: string): Detail | null {
  const task = (reply as { task?: Detail } | null)?.task;
  if (
    !task ||
    !expectedId ||
    task.id !== expectedId ||
    !Number.isSafeInteger(task.revision) ||
    task.revision < 1 ||
    typeof task.title !== 'string' ||
    !task.title.trim() ||
    typeof task.prompt !== 'string' ||
    !task.prompt.trim()
  ) {
    return null;
  }
  if (task.alarmMode !== undefined && task.alarmMode !== 'exact' && task.alarmMode !== 'alarmClock') return null;
  if (task.delivery !== undefined && !DELIVERIES.has(task.delivery)) return null;
  if (task.missedPolicy !== undefined && !MISSED_POLICIES.has(task.missedPolicy)) return null;
  if (task.calendarFilter !== undefined && !CALENDAR_FILTERS.has(task.calendarFilter)) return null;
  if (
    task.intervalAnchorAt !== undefined &&
    (typeof task.intervalAnchorAt !== 'number' || !Number.isFinite(task.intervalAnchorAt) || task.intervalAnchorAt <= 0)
  ) {
    return null;
  }
  if (task.time !== undefined && task.times !== undefined) return null;
  if (task.times !== undefined && (!Array.isArray(task.times) || task.times.some((v) => typeof v !== 'string'))) {
    return null;
  }
  for (const value of [task.enabled, task.vibrate]) {
    if (value !== undefined && typeof value !== 'boolean') return null;
  }
  try {
    ScheduleRule.fromJson(task);
  } catch {
    return null;
  }
  return task;
}

export function createScheduleEditDraft(task: Detail) {
  const days =
    Array.isArray(task.weekdays) && task.weekdays.length
      ? [...task.weekdays].sort((a, b) => a - b)
      : [task.weekday ?? 1];
  const rawTimes =
    Array.isArray(task.times) && task.times.length > 0
      ? [...task.times].sort()
      : typeof task.time === 'string' && TIME_RE.test(task.time)
        ? [task.time]
        : ['08:00'];
  const anchor =
    task.repeat === 'interval' &&
    typeof task.intervalAnchorAt === 'number' &&
    Number.isFinite(task.intervalAnchorAt) &&
    task.intervalAnchorAt > 0
      ? task.intervalAnchorAt
      : undefined;
  const draft: BotScheduleDraft = {
    id: task.id,
    revision: task.revision,
    enabled: task.enabled !== false,
    title: task.title,
    prompt: task.prompt,
    repeat: task.repeat,
    time: rawTimes[0],
    times: rawTimes,
    date: task.date,
    weekdays: days,
    monthDay: task.monthDay ?? 1,
    cron: typeof task.cron === 'string' ? task.cron : '',
    calendarFilter: task.calendarFilter ?? 'all',
    intervalMinutes:
      typeof task.intervalMinutes === 'number' && Number.isSafeInteger(task.intervalMinutes)
        ? task.intervalMinutes
        : 60,
    ...(anchor !== undefined ? { intervalAnchorAt: anchor } : {}),
    delivery: task.delivery ?? 'always',
    missedPolicy: task.missedPolicy ?? 'skip',
    alarmMode: task.alarmMode ?? 'alarmClock',
    vibrate: task.vibrate === true,
  };
  return {
    draft,
    baseline: draft,
    customWeekdays: task.repeat === 'weekly' && !['1,2,3,4,5', '6,7'].includes(days.join(',')),
  };
}

export function createScheduleDeleteTarget(
  baseline: BotScheduleDraft | null | undefined,
  draft?: Pick<BotScheduleDraft, 'id' | 'revision'> | null,
): ScheduleDeleteTarget | null {
  if (
    !baseline?.id ||
    typeof baseline.revision !== 'number' ||
    !Number.isSafeInteger(baseline.revision) ||
    baseline.revision < 1
  ) {
    return null;
  }
  if (draft && (draft.id !== baseline.id || draft.revision !== baseline.revision)) return null;
  return { id: baseline.id, revision: baseline.revision, title: baseline.title };
}

export async function loadScheduleEditDetail(id: string, get: () => Promise<unknown>, current: () => boolean) {
  const reply = await get();
  if (!current()) return { status: 'stale' } as const;
  const detail = parseScheduleTaskDetail(reply, id);
  return detail ? ({ status: 'ok', detail, edit: createScheduleEditDraft(detail) } as const) : ({ status: 'invalid' } as const);
}

/** Write-safe rule fields sent to Host or validated by ScheduleRule. Never emits read-only intervalAnchorAt. */
export function scheduleRuleFields(draft: ScheduleDraftInput): Record<string, unknown> {
  if (draft.repeat === 'cron') {
    const filter = draft.calendarFilter ?? 'all';
    return {
      repeat: 'cron',
      cron: (draft.cron ?? '').trim(),
      ...(filter !== 'all' ? { calendarFilter: filter } : {}),
    };
  }
  if (draft.repeat === 'interval') {
    return {
      repeat: 'interval',
      intervalMinutes: draft.intervalMinutes ?? Number.NaN,
    };
  }
  if (draft.repeat === 'once') {
    return {
      repeat: 'once',
      time: draft.time,
      ...(draft.date ? { date: draft.date } : {}),
    };
  }
  const sortedEntries = draftTimeEntries(draft).sort();
  const timePart = sortedEntries.length === 1 ? { time: sortedEntries[0] } : { times: sortedEntries };
  return {
    repeat: draft.repeat,
    ...timePart,
    ...(draft.repeat === 'weekly' ? { weekdays: [...draft.weekdays].sort((a, b) => a - b) } : {}),
    ...(draft.repeat === 'monthly' ? { monthDay: Math.min(31, Math.max(1, Math.round(draft.monthDay))) } : {}),
  };
}

function editableFields(draft: ScheduleDraftInput, rule = scheduleRuleFields(draft)): Record<string, unknown> {
  return {
    title: draft.title,
    prompt: draft.prompt,
    ...rule,
    delivery: draft.delivery ?? 'always',
    missedPolicy: draft.missedPolicy ?? 'skip',
    alarmMode: draft.alarmMode,
    vibrate: draft.vibrate,
  };
}

export function hasScheduleDraftChanges(draft: ScheduleDraftInput, baseline: ScheduleDraftInput): boolean {
  return JSON.stringify(editableFields(draft)) !== JSON.stringify(editableFields(baseline));
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
  }
  return Object.is(a, b);
}

export interface ScheduleSaveClock {
  now: number;
  timeZone: string;
}

type SaveResult =
  | { ok: false; issue: ScheduleDraftValidationIssue }
  | { ok: true; input: Record<string, unknown> | null };

export function buildScheduleSaveAction(
  mode: 'new' | 'edit',
  draft: ScheduleDraftInput,
  baseline: ScheduleDraftInput | null,
  previewClock?: ScheduleSaveClock,
): SaveResult {
  if (!draft.title.trim() || !draft.prompt.trim()) return { ok: false, issue: 'missing_text' };
  const ruleFields = scheduleRuleFields(draft);
  const rule = parseDraftRule(draft, ruleFields);
  if (typeof rule === 'string') return { ok: false, issue: rule };

  const changedDatedOnce = draft.repeat === 'once' && draft.date &&
    (mode === 'new' || draft.date !== baseline?.date || draft.time !== baseline?.time || draft.repeat !== baseline?.repeat);
  if (previewClock && previewClock.now > 0 && previewClock.timeZone && draft.enabled !== false &&
      (changedDatedOnce || draft.repeat === 'cron')) {
    try {
      rule.nextAfter(previewClock.now, previewClock.timeZone, getDefaultScheduleCalendar());
    } catch {
      return { ok: false, issue: draft.repeat === 'cron' ? 'no_cron_matches' : 'past_date' };
    }
  }

  const fields = editableFields(draft, ruleFields);
  if (mode === 'new') {
    const input: Record<string, unknown> = {
      action: 'create',
      title: draft.title.trim(),
      prompt: draft.prompt.trim(),
      ...ruleFields,
      alarmMode: draft.alarmMode,
      vibrate: draft.vibrate && fields.delivery === 'always',
    };
    if (fields.delivery !== 'always') input.delivery = fields.delivery;
    if (fields.missedPolicy !== 'skip') input.missedPolicy = fields.missedPolicy;
    return { ok: true, input };
  }

  if (
    !baseline?.id ||
    !Number.isSafeInteger(baseline.revision) ||
    baseline.revision! < 1 ||
    draft.id !== baseline.id ||
    draft.revision !== baseline.revision
  ) {
    return { ok: false, issue: 'missing_edit_baseline' };
  }

  const previous = editableFields(baseline);
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(fields)) {
    const value = fields[key];
    if (key === 'title' || key === 'prompt') {
      // Preserve untouched legacy text, including its original surrounding whitespace.
      const draftStr = draft[key];
      const baseStr = baseline[key];
      if (draftStr !== baseStr && draftStr.trim() !== baseStr) patch[key] = draftStr.trim();
    } else if (!valuesEqual(value, previous[key])) {
      patch[key] = value;
    }
  }
  // A single visible slot may be stored as times: [time], which once cannot inherit.
  if (patch.repeat === 'once') patch.time = draft.time;
  if (draft.repeat === 'once' && previous.date && !fields.date) patch.date = null;
  if (
    draft.repeat === 'cron' &&
    baseline.repeat === 'cron' &&
    (baseline.calendarFilter ?? 'all') !== 'all' &&
    (draft.calendarFilter ?? 'all') === 'all'
  ) {
    patch.calendarFilter = 'all';
  }

  return {
    ok: true,
    input: Object.keys(patch).length
      ? { action: 'update', id: baseline.id, revision: baseline.revision, ...patch }
      : null,
  };
}

export function formatScheduleRunTime(
  epochMs: number | undefined,
  timeZone: string,
  includeYear: boolean,
  t: ScheduleTextFn,
  options?: { includeWeekday?: boolean },
): string | null {
  if (!epochMs || !Number.isFinite(epochMs) || epochMs <= 0 || !timeZone) return null;
  try {
    return new Intl.DateTimeFormat(t('zh-CN', 'en-US'), {
      timeZone,
      year: includeYear ? 'numeric' : undefined,
      month: '2-digit',
      day: '2-digit',
      weekday: options?.includeWeekday ? 'short' : undefined,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(epochMs));
  } catch {
    return null;
  }
}

function yearInZone(epochMs: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(new Date(epochMs));
  } catch {
    return '';
  }
}

export interface SchedulePreviewOptions {
  now: number | null;
  timeZone: string;
  mode?: 'new' | 'edit';
  baseline?: ScheduleDraftInput | null;
  t: ScheduleTextFn;
}

export type SchedulePreviewResult =
  | { status: 'paused' }
  | { status: 'waiting_clock' }
  | { status: 'invalid'; issue: ScheduleDraftValidationIssue; message: string; emptyCron?: boolean }
  | {
      status: 'ready';
      runs: number[];
      formattedRuns: string[];
      isOnce: boolean;
      anchoredInterval: boolean;
      calendarNotice?: string;
    };

export function isIntervalAnchorAligned(
  draft: ScheduleDraftInput,
  mode: 'new' | 'edit' | undefined,
  baseline: ScheduleDraftInput | null | undefined,
): boolean {
  return (
    mode === 'edit' &&
    draft.repeat === 'interval' &&
    baseline?.repeat === 'interval' &&
    draft.intervalMinutes === baseline.intervalMinutes &&
    typeof baseline.intervalAnchorAt === 'number' &&
    Number.isFinite(baseline.intervalAnchorAt) &&
    baseline.intervalAnchorAt > 0
  );
}

export function previewScheduleRuns(
  draft: ScheduleDraftInput,
  { now, timeZone, mode = 'new', baseline = null, t }: SchedulePreviewOptions,
): SchedulePreviewResult {
  const anchoredInterval = isIntervalAnchorAligned(draft, mode, baseline);
  const fields = scheduleRuleFields(draft);
  if (anchoredInterval) fields.intervalAnchorAt = baseline!.intervalAnchorAt;
  const rule = parseDraftRule(draft, fields);
  if (typeof rule === 'string') {
    const emptyCron = draft.repeat === 'cron' && !(draft.cron ?? '').trim();
    return {
      status: 'invalid',
      issue: rule,
      emptyCron,
      message: emptyCron
        ? t(
            '请输入标准五段 Cron 表达式（例如 0 8-20/4 * * *）以预览未来执行时间。',
            'Enter a 5-field cron expression (e.g. 0 8-20/4 * * *) to preview upcoming runs.',
          )
        : scheduleValidationMessage(rule, t),
    };
  }

  if (draft.enabled === false) return { status: 'paused' };
  if (now === null || !Number.isFinite(now) || now <= 0 || !timeZone) {
    return { status: 'waiting_clock' };
  }

  const isOnce = draft.repeat === 'once';
  const count = isOnce ? 1 : 5;
  const calendar = getDefaultScheduleCalendar();

  let runs: number[];
  try {
    runs = rule.nextRuns(now, timeZone, calendar, count);
  } catch {
    const issue = draft.repeat === 'cron' ? 'no_cron_matches' : isOnce && draft.date ? 'past_date' : 'invalid_time';
    return { status: 'invalid', issue, message: scheduleValidationMessage(issue, t) };
  }

  const nowYear = yearInZone(now, timeZone);
  const includeYear =
    (isOnce && Boolean(draft.date)) || runs.some((ms) => yearInZone(ms, timeZone) !== nowYear);
  const formattedRuns: string[] = [];
  for (const ms of runs) {
    const text = formatScheduleRunTime(ms, timeZone, includeYear, t, { includeWeekday: true });
    if (text) formattedRuns.push(text);
  }
  if (formattedRuns.length === 0) return { status: 'waiting_clock' };

  const calendarInfo: ScheduleCalendarDescription = {};
  calendar.describe(calendarInfo, rule, now, runs[runs.length - 1], timeZone);
  let calendarNotice: string | undefined;
  if (calendarInfo.calendarNotice) {
    const isWorkdayStatutory =
      draft.repeat === 'statutoryWorkday' ||
      (draft.repeat === 'cron' && draft.calendarFilter === 'statutoryWorkday');
    const reason = ScheduleCalendar.supports(timeZone)
      ? 'Holiday data is unavailable for this period.'
      : 'Holiday calendars are not supported in this time zone.';
    const fallback = isWorkdayStatutory ? 'Monday to Friday' : 'Saturday and Sunday';
    calendarNotice = t(
      `${calendarInfo.calendarNotice}，${calendarInfo.calendarFallback}。`,
      `${reason} Using ${fallback} for now.`,
    );
  }

  return {
    status: 'ready',
    runs,
    formattedRuns,
    isOnce,
    anchoredInterval,
    calendarNotice,
  };
}

export function formatScheduleInterval(intervalMinutes: number | undefined, t: ScheduleTextFn): string {
  if (!intervalMinutes || !Number.isSafeInteger(intervalMinutes) || intervalMinutes < 1) {
    return t('固定间隔', 'Fixed interval');
  }
  const { amount, unit } = inferIntervalParts(intervalMinutes);
  if (unit === 'days') {
    return t(`每 ${amount} 天`, amount === 1 ? 'Every 1 day' : `Every ${amount} days`);
  }
  if (unit === 'hours') {
    return t(`每 ${amount} 小时`, `Every ${amount} hr`);
  }
  return t(`每 ${amount} 分钟`, `Every ${amount} min`);
}

function formatTimeListSummary(times: readonly string[], t: ScheduleTextFn): string {
  if (times.length === 0) return '';
  if (times.length <= 3) return times.join(t('、', ', '));
  const head = times.slice(0, 2).join(t('、', ', '));
  return t(`${head} 等 ${times.length} 个时刻`, `${head} +${times.length - 2} more`);
}

export function taskScheduleTimes(
  task: Pick<BotScheduleTask, 'repeat' | 'time' | 'times'>,
): string[] {
  if (task.repeat === 'cron' || task.repeat === 'interval') return [];
  if (Array.isArray(task.times) && task.times.length > 0) return task.times.slice().sort();
  if (typeof task.time === 'string' && task.time) return [task.time];
  return [];
}

export function formatScheduleRuleSummary(
  task: Pick<
    BotScheduleTask,
    'repeat' | 'time' | 'times' | 'date' | 'weekday' | 'weekdays' | 'monthDay' | 'cron' | 'calendarFilter' | 'intervalMinutes'
  >,
  t: ScheduleTextFn,
): string {
  if (task.repeat === 'interval') {
    return formatScheduleInterval(task.intervalMinutes, t);
  }
  if (task.repeat === 'cron') {
    const filterLabel =
      task.calendarFilter === 'statutoryWorkday'
        ? t('（法定工作日）', ' (Statutory workdays)')
        : task.calendarFilter === 'statutoryHoliday'
          ? t('（法定节假日）', ' (Statutory holidays)')
          : '';
    return task.cron ? `Cron${filterLabel} · ${task.cron}` : `Cron${filterLabel}`;
  }
  const times = taskScheduleTimes(task);
  const timeText = formatTimeListSummary(times, t);
  if (task.repeat === 'once') {
    const when = [task.date, timeText].filter(Boolean).join(' ');
    return when ? `${t('单次执行', 'Once')} · ${when}` : t('单次执行', 'Once');
  }
  let repeatLabel: string;
  switch (task.repeat) {
    case 'daily':
      repeatLabel = t('每天', 'Every day');
      break;
    case 'statutoryWorkday':
      repeatLabel = t('法定工作日', 'Statutory workdays');
      break;
    case 'statutoryHoliday':
      repeatLabel = t('法定节假日', 'Statutory holidays');
      break;
    case 'monthly':
      repeatLabel = t(`每月 ${task.monthDay ?? 1} 日`, `Day ${task.monthDay ?? 1} monthly`);
      break;
    case 'weekly': {
      const days =
        Array.isArray(task.weekdays) && task.weekdays.length > 0
          ? task.weekdays.slice().sort((a, b) => a - b)
          : [task.weekday ?? 1];
      const key = days.join(',');
      if (key === '1,2,3,4,5') repeatLabel = t('每周一至周五', 'Mon – Fri');
      else if (key === '6,7') repeatLabel = t('每周末', 'Weekends');
      else {
        const names = days.map((d) => {
          const entry = SCHEDULE_WEEKDAY_FULL[d];
          return entry ? t(entry.zh, entry.en) : String(d);
        });
        repeatLabel = t(`每周 ${names.join('、')}`, `Weekly: ${names.join(', ')}`);
      }
      break;
    }
    default:
      repeatLabel = String(task.repeat);
  }
  return timeText ? `${repeatLabel} · ${timeText}` : repeatLabel;
}

export function formatScheduleBehaviorTags(
  task: Pick<BotScheduleTask, 'delivery' | 'missedPolicy'>,
  t: ScheduleTextFn,
): string[] {
  const tags: string[] = [];
  if (task.delivery === 'onChange') tags.push(t('有事才汇报', 'On change'));
  else if (task.delivery === 'silent') tags.push(t('成功后静默', 'Silent'));
  if (task.missedPolicy === 'once') tags.push(t('离线补一次', 'Catch up once'));
  return tags;
}

export function formatScheduleListSummary(
  task: Pick<
    BotScheduleTask,
    | 'repeat'
    | 'time'
    | 'times'
    | 'date'
    | 'weekday'
    | 'weekdays'
    | 'monthDay'
    | 'cron'
    | 'calendarFilter'
    | 'intervalMinutes'
    | 'delivery'
    | 'missedPolicy'
  >,
  t: ScheduleTextFn,
): string {
  return [formatScheduleRuleSummary(task, t), ...formatScheduleBehaviorTags(task, t)].join(' · ');
}
