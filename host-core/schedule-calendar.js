// host-core/schedule-calendar.js
// Pure JS wall-clock recurrence, strict 5-part Cron compilation (via Croner
// CronPattern without timers), and statutory holiday calendar matching
// ScheduleRule.java and ScheduleCalendar.java.

import { CronPattern } from 'croner';

import {
  SCHEDULE_REPEATS, SCHEDULE_CALENDAR_FILTERS, SCHEDULE_MULTI_TIME_REPEATS,
  SCHEDULE_CRON_MAX_LEN as MAX_CRON_LENGTH, SCHEDULE_TIMES_MAX as MAX_TIMES_COUNT,
  SCHEDULE_INTERVAL_MIN as MIN_INTERVAL_MINUTES, SCHEDULE_INTERVAL_MAX as MAX_INTERVAL_MINUTES,
} from '../center-contract/operations/automation.js';

export { SCHEDULE_REPEATS, SCHEDULE_CALENDAR_FILTERS, SCHEDULE_MULTI_TIME_REPEATS,
  MAX_CRON_LENGTH, MAX_TIMES_COUNT, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES };

const REPEATS_SET = new Set(SCHEDULE_REPEATS);
const CALENDAR_FILTERS_SET = new Set(SCHEDULE_CALENDAR_FILTERS);
const MULTI_TIME_REPEATS = new Set(SCHEDULE_MULTI_TIME_REPEATS);
const TIME_RE = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
const DATE_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const SHA1_RE = /^[a-f0-9]{40}$/;

const MAX_SEARCH_YEARS = 12;
const DAY_OFFSET_BEFORE_MS = 15 * 3600_000;
const DAY_OFFSET_AFTER_MS = 37 * 3600_000;
const MAX_DAYS_IN_MONTH = Object.freeze([0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);

const CRON_ALLOWED_CHARS_RE = /^[ \tA-Za-z0-9*,/\-]+$/;
const CRON_MAX_STEP = [59, 23, 31, 12, 7];
const CRON_ATOM = [
  /^\d{1,2}$/, /^\d{1,2}$/, /^\d{1,2}$/,
  /^(?:\d{1,2}|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)$/i,
  /^(?:\d{1,2}|SUN|MON|TUE|WED|THU|FRI|SAT)$/i,
];

const CHINA_ZONES = new Set([
  'Asia/Shanghai',
  'Asia/Urumqi',
  'Asia/Chongqing',
  'Asia/Harbin',
  'Asia/Kashgar',
  'PRC',
]);

export const CN_HOLIDAYS_DATA = Object.freeze({
  sourceCommit: 'a91748e8d6dd21ede3728a2f5bbb16e3a30daf6e',
  years: [
    {
      year: 2026,
      papers: [
        'https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm',
      ],
      days: [
        { date: '2026-01-01', isOffDay: true },
        { date: '2026-01-02', isOffDay: true },
        { date: '2026-01-03', isOffDay: true },
        { date: '2026-01-04', isOffDay: false },
        { date: '2026-02-14', isOffDay: false },
        { date: '2026-02-15', isOffDay: true },
        { date: '2026-02-16', isOffDay: true },
        { date: '2026-02-17', isOffDay: true },
        { date: '2026-02-18', isOffDay: true },
        { date: '2026-02-19', isOffDay: true },
        { date: '2026-02-20', isOffDay: true },
        { date: '2026-02-21', isOffDay: true },
        { date: '2026-02-22', isOffDay: true },
        { date: '2026-02-23', isOffDay: true },
        { date: '2026-02-28', isOffDay: false },
        { date: '2026-04-04', isOffDay: true },
        { date: '2026-04-05', isOffDay: true },
        { date: '2026-04-06', isOffDay: true },
        { date: '2026-05-01', isOffDay: true },
        { date: '2026-05-02', isOffDay: true },
        { date: '2026-05-03', isOffDay: true },
        { date: '2026-05-04', isOffDay: true },
        { date: '2026-05-05', isOffDay: true },
        { date: '2026-05-09', isOffDay: false },
        { date: '2026-06-19', isOffDay: true },
        { date: '2026-06-20', isOffDay: true },
        { date: '2026-06-21', isOffDay: true },
        { date: '2026-09-20', isOffDay: false },
        { date: '2026-09-25', isOffDay: true },
        { date: '2026-09-26', isOffDay: true },
        { date: '2026-09-27', isOffDay: true },
        { date: '2026-10-01', isOffDay: true },
        { date: '2026-10-02', isOffDay: true },
        { date: '2026-10-03', isOffDay: true },
        { date: '2026-10-04', isOffDay: true },
        { date: '2026-10-05', isOffDay: true },
        { date: '2026-10-06', isOffDay: true },
        { date: '2026-10-07', isOffDay: true },
        { date: '2026-10-10', isOffDay: false },
      ],
    },
    {
      year: 2027,
      papers: [
        'https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm',
      ],
      days: [
        { date: '2027-01-01', isOffDay: true },
        { date: '2027-01-02', isOffDay: true },
        { date: '2027-01-03', isOffDay: true },
        { date: '2027-01-31', isOffDay: false },
        { date: '2027-02-05', isOffDay: true },
        { date: '2027-02-06', isOffDay: true },
        { date: '2027-02-07', isOffDay: true },
        { date: '2027-02-08', isOffDay: true },
        { date: '2027-02-09', isOffDay: true },
        { date: '2027-02-10', isOffDay: true },
        { date: '2027-02-11', isOffDay: true },
        { date: '2027-02-12', isOffDay: true },
        { date: '2027-02-13', isOffDay: true },
        { date: '2027-02-14', isOffDay: false },
        { date: '2027-04-03', isOffDay: true },
        { date: '2027-04-04', isOffDay: true },
        { date: '2027-04-05', isOffDay: true },
        { date: '2027-05-01', isOffDay: true },
        { date: '2027-05-02', isOffDay: true },
        { date: '2027-05-03', isOffDay: true },
        { date: '2027-05-04', isOffDay: true },
        { date: '2027-05-05', isOffDay: true },
        { date: '2027-05-08', isOffDay: false },
        { date: '2027-06-09', isOffDay: true },
        { date: '2027-09-15', isOffDay: true },
        { date: '2027-09-26', isOffDay: false },
        { date: '2027-10-01', isOffDay: true },
        { date: '2027-10-02', isOffDay: true },
        { date: '2027-10-03', isOffDay: true },
        { date: '2027-10-04', isOffDay: true },
        { date: '2027-10-05', isOffDay: true },
        { date: '2027-10-06', isOffDay: true },
        { date: '2027-10-07', isOffDay: true },
        { date: '2027-10-09', isOffDay: false },
      ],
    },
  ],
});

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isValidLocalDate(year, month, day) {
  return (
    Number.isInteger(year) &&
    Number.isInteger(month) &&
    month >= 1 &&
    month <= 12 &&
    Number.isInteger(day) &&
    day >= 1 &&
    day <= daysInMonth(year, month)
  );
}

function formatDateKey(year, month, day) {
  return (
    String(year).padStart(4, '0') +
    '-' +
    String(month).padStart(2, '0') +
    '-' +
    String(day).padStart(2, '0')
  );
}

function jsWeekday(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function isoWeekday(year, month, day) {
  const jsDay = jsWeekday(year, month, day);
  return jsDay === 0 ? 7 : jsDay;
}

function compareLocalDate(a, b) {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

function searchLimitDate(startParts) {
  const year = startParts.year + MAX_SEARCH_YEARS;
  const month = startParts.month;
  const day = Math.min(startParts.day, daysInMonth(year, month));
  return { year, month, day };
}

function nextLocalDate(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day + 1));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

// Leave range checks, alias resolution and expansion (including Sunday 0/7)
// to Croner. Restrict its richer grammar to the same UNIX subset on every client.
function validateCronField(field, index) {
  const items = field.split(',');
  for (const item of items) {
    const [base, step, extra] = item.split('/');
    const range = base.split('-');
    const invalidBase = base === '*'
      ? items.length > 1 && step === undefined
      : range.length > 2 || range.some((atom) => !CRON_ATOM[index].test(atom));
    if (invalidBase || extra !== undefined ||
        (step !== undefined && (base !== '*' && range.length !== 2 ||
          !/^\d{1,2}$/.test(step) || Number(step) < 1 || Number(step) > CRON_MAX_STEP[index]))) {
      throw new Error('Cron 第 ' + (index + 1) + ' 段无效: ' + item);
    }
  }
}

function selectedCronValues(flags, start = 0) {
  return flags.flatMap((flag, index) => flag ? [index + start] : []);
}

export function compileScheduleCron(cron) {
  if (typeof cron !== 'string' || !cron.length || cron.length > MAX_CRON_LENGTH || !CRON_ALLOWED_CHARS_RE.test(cron)) {
    throw new Error('Cron 仅支持 1..256 字符的五段表达式、数字、* , - / 及标准三字母月/周别名');
  }
  const fields = cron.trim().split(/[ \t]+/);
  if (fields.length !== 5) throw new Error('Cron 表达式必须是五段格式（分 时 日 月 周）');
  fields.forEach(validateCronField);
  const pattern = new CronPattern(fields.join(' '), undefined, { mode: '5-part' });
  const minutes = selectedCronValues(pattern.minute);
  const hours = selectedCronValues(pattern.hour);
  const days = selectedCronValues(pattern.day, 1);
  const months = selectedCronValues(pattern.month, 1);
  const weekdays = selectedCronValues(pattern.dayOfWeek);
  const anyDay = Boolean(pattern.starDOM);
  const anyWeekday = Boolean(pattern.starDOW);

  if ([minutes, hours, days, months, weekdays].some((values) => !values.length)) {
    throw new Error('Cron 表达式没有有效的执行时刻');
  }
  if (!anyDay && anyWeekday && !months.some((month) => days[0] <= MAX_DAYS_IN_MONTH[month])) {
    throw new Error('Cron 表达式不存在有效的未来日期');
  }
  return { minutes, hours, days, months, weekdays, anyDay, anyWeekday };
}

const formatterCache = new Map();

function getZoneFormatter(timeZone) {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function zonedDatePartsAt(epochMs, timeZone) {
  const parts = getZoneFormatter(timeZone).formatToParts(new Date(epochMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value);
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
  }
  return { year, month, day, hour, minute, second };
}

function offsetAt(epochMs, timeZone) {
  const p = zonedDatePartsAt(epochMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - epochMs;
}

/**
 * Convert a local date (year, month 1..12, day 1..31) and time (hour, minute) in
 * timeZone to epoch milliseconds, matching java.time ZonedDateTime semantics:
 * - Shifts DST gaps forward by the gap length
 * - Chooses the earlier (first) offset in a DST overlap
 */
export function zonedWallTimeToEpochMs(year, month, day, hour, minute, timeZone) {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Span ±24h so UTC/local date differences still bracket any transition on the local day.
  const offBefore = offsetAt(utcGuess - 24 * 3600_000, timeZone);
  const offAfter = offsetAt(utcGuess + 24 * 3600_000, timeZone);
  const candidateEarlier = utcGuess - offBefore;
  if (offBefore === offAfter) return candidateEarlier;
  if (offsetAt(candidateEarlier, timeZone) === offBefore) {
    return candidateEarlier;
  }
  const candidateLater = utcGuess - offAfter;
  if (offsetAt(candidateLater, timeZone) === offAfter) {
    return candidateLater;
  }
  return candidateEarlier;
}

/**
 * Resolve offset parameters for one local calendar day with O(1) Intl calls
 * (2 calls on normal days, ~18 binary-search calls on DST transition days),
 * preserving exact zonedWallTimeToEpochMs gap/overlap semantics.
 */
function resolveDayZoneOffsets(dayStartUtc, timeZone) {
  const loMs = dayStartUtc - DAY_OFFSET_BEFORE_MS;
  const hiMs = dayStartUtc + DAY_OFFSET_AFTER_MS;
  const offBefore = offsetAt(loMs, timeZone);
  const offAfter = offsetAt(hiMs, timeZone);
  if (offBefore === offAfter) {
    return { dayStartUtc, constant: true, offBefore, offAfter, cutoffUtcGuess: Infinity };
  }
  let loSec = Math.floor(loMs / 1000);
  let hiSec = Math.floor(hiMs / 1000);
  while (hiSec - loSec > 1) {
    const midSec = Math.floor((loSec + hiSec) / 2);
    if (offsetAt(midSec * 1000, timeZone) === offBefore) {
      loSec = midSec;
    } else {
      hiSec = midSec;
    }
  }
  const transitionMs = hiSec * 1000;
  const cutoffUtcGuess = Math.max(transitionMs + offBefore, transitionMs + offAfter);
  return { dayStartUtc, constant: false, offBefore, offAfter, cutoffUtcGuess };
}

function earliestSlotCandidate(slots, dayOffsets, afterMs) {
  const { dayStartUtc, constant, offBefore, offAfter, cutoffUtcGuess } = dayOffsets;
  let best = Infinity;
  for (const slot of slots) {
    const utcGuess = dayStartUtc + slot.totalMinutes * 60_000;
    const epoch = constant || utcGuess < cutoffUtcGuess
      ? utcGuess - offBefore
      : utcGuess - offAfter;
    if (epoch > afterMs && epoch < best) {
      best = epoch;
    }
  }
  return Number.isFinite(best) ? best : null;
}

function firstCronMinuteInRange(hours, minutes, minTotalMin, maxTotalMinExcl) {
  if (minTotalMin >= maxTotalMinExcl || maxTotalMinExcl <= 0) return -1;
  const startTotal = Math.max(0, minTotalMin);
  const startHour = Math.floor(startTotal / 60);
  const startMin = startTotal % 60;
  for (let hi = 0; hi < hours.length; hi += 1) {
    const h = hours[hi];
    if (h < startHour) continue;
    const base = h * 60;
    if (base >= maxTotalMinExcl) return -1;
    if (h === startHour) {
      for (let mi = 0; mi < minutes.length; mi += 1) {
        const m = minutes[mi];
        if (m < startMin) continue;
        const tm = base + m;
        return tm < maxTotalMinExcl ? tm : -1;
      }
      continue;
    }
    const tm = base + minutes[0];
    return tm < maxTotalMinExcl ? tm : -1;
  }
  return -1;
}

function earliestCronCandidate(hours, minutes, dayOffsets, afterMs) {
  const { dayStartUtc, constant, offBefore, offAfter, cutoffUtcGuess } = dayOffsets;
  const splitMin = constant
    ? 1440
    : Math.max(0, Math.min(1440, Math.ceil((cutoffUtcGuess - dayStartUtc) / 60_000)));
  let best = Infinity;
  const min1 = Math.floor((afterMs + offBefore - dayStartUtc) / 60_000) + 1;
  const tm1 = firstCronMinuteInRange(hours, minutes, min1, splitMin);
  if (tm1 >= 0) {
    const epoch1 = dayStartUtc + tm1 * 60_000 - offBefore;
    if (epoch1 > afterMs && epoch1 < best) best = epoch1;
  }
  if (!constant && splitMin < 1440) {
    const min2 = Math.max(
      splitMin,
      Math.floor((afterMs + offAfter - dayStartUtc) / 60_000) + 1,
    );
    const tm2 = firstCronMinuteInRange(hours, minutes, min2, 1440);
    if (tm2 >= 0) {
      const epoch2 = dayStartUtc + tm2 * 60_000 - offAfter;
      if (epoch2 > afterMs && epoch2 < best) best = epoch2;
    }
  }
  return Number.isFinite(best) ? best : null;
}

function parseTimeSlot(time) {
  const [hourStr, minuteStr] = time.split(':');
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  return { hour, minute, totalMinutes: hour * 60 + minute };
}

function normalizeTimesArray(raw) {
  if (!Array.isArray(raw)) throw new Error('times 必须是数组');
  if (raw.length === 0 || raw.length > MAX_TIMES_COUNT) {
    throw new Error(`times 必须包含 1..${MAX_TIMES_COUNT} 个时间`);
  }
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string' || !TIME_RE.test(item)) {
      throw new Error('请选择有效的执行时间');
    }
    if (seen.has(item)) {
      throw new Error('times 不能包含重复时间');
    }
    seen.add(item);
  }
  return raw.slice().sort();
}

export function resolveSystemTimeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === 'string' && tz.trim() !== '') return tz;
  } catch {
    /* ignore */
  }
  return 'UTC';
}

export class ScheduleCalendar {
  static UNSUPPORTED = '所在国家或地区暂不支持法定节假日查询';
  static EMPTY = new ScheduleCalendar();

  constructor() {
    this.years = new Set();
    this.offDays = new Map();
  }

  static supports(zoneId) {
    return CHINA_ZONES.has(zoneId);
  }

  static parse(value) {
    if (!isPlainObject(value)) throw new Error('Invalid calendar data');
    if (
      value.sourceCommit !== undefined &&
      (typeof value.sourceCommit !== 'string' || !SHA1_RE.test(value.sourceCommit))
    ) {
      throw new Error('Invalid calendar source commit');
    }
    if (!Array.isArray(value.years) || value.years.length === 0) {
      throw new Error('Missing verified coverage');
    }
    const calendar = new ScheduleCalendar();
    const sortedYears = [];
    for (const rawEntry of value.years) {
      if (!isPlainObject(rawEntry)) throw new Error('Invalid calendar entry');
      const year = rawEntry.year;
      if (!Number.isInteger(year) || year < 2007 || year > 2100 || calendar.years.has(year)) {
        throw new Error('Invalid calendar coverage');
      }
      calendar.years.add(year);
      sortedYears.push(year);
      const sourceCommit = rawEntry.sourceCommit !== undefined ? rawEntry.sourceCommit : value.sourceCommit;
      if (sourceCommit !== undefined) {
        if (typeof sourceCommit !== 'string' || !SHA1_RE.test(sourceCommit)) {
          throw new Error('Invalid calendar source commit');
        }
      } else if (
        rawEntry.sourceUrl !== `https://api.github.com/repos/NateScarlet/holiday-cn/contents/${year}.json?ref=master` ||
        typeof rawEntry.sourceBlobSha !== 'string' ||
        !SHA1_RE.test(rawEntry.sourceBlobSha) ||
        typeof rawEntry.fetchedAt !== 'number'
      ) {
        throw new Error('Invalid calendar download provenance');
      }
      if (!Array.isArray(rawEntry.papers) || rawEntry.papers.length === 0) {
        throw new Error('Unpublished calendar');
      }
      for (const paper of rawEntry.papers) {
        if (typeof paper !== 'string' || !paper.startsWith('https://www.gov.cn/')) {
          throw new Error('Missing official calendar source');
        }
      }
      if (!Array.isArray(rawEntry.days) || rawEntry.days.length === 0) {
        throw new Error('Empty annual calendar');
      }
      const seen = new Set();
      for (const day of rawEntry.days) {
        if (!isPlainObject(day) || typeof day.date !== 'string') {
          throw new Error('Invalid calendar day');
        }
        const m = DATE_RE.exec(day.date);
        if (!m) throw new Error('Invalid calendar date');
        const y = Number(m[1]);
        const mo = Number(m[2]);
        const d = Number(m[3]);
        if (!isValidLocalDate(y, mo, d)) throw new Error('Invalid calendar date');
        if (typeof day.isOffDay !== 'boolean' || Math.abs(y - year) > 1 || seen.has(day.date)) {
          throw new Error('Invalid calendar day');
        }
        seen.add(day.date);
        const previous = calendar.offDays.get(day.date);
        if (previous !== undefined && previous !== day.isOffDay) {
          throw new Error('Conflicting calendar day');
        }
        calendar.offDays.set(day.date, day.isOffDay);
      }
    }
    sortedYears.sort((a, b) => a - b);
    calendar.years = new Set(sortedYears);
    return calendar;
  }

  isWorkday(year, month, day, zoneId) {
    if (CHINA_ZONES.has(zoneId)) {
      const key = formatDateKey(year, month, day);
      const off = this.offDays.get(key);
      if (off !== undefined) return !off;
    }
    return isoWeekday(year, month, day) <= 5;
  }

  describe(result, rule, afterMs, nextMs, zoneId) {
    if (!rule.isStatutory()) return;
    const statutoryKind = rule.repeat === 'cron' ? rule.calendarFilter : rule.repeat;
    const fallback = statutoryKind === 'statutoryWorkday' ? '周一至周五' : '周六日';
    result.calendarFallback = `暂按${fallback}执行`;
    if (!CHINA_ZONES.has(zoneId)) {
      result.calendarNotice = ScheduleCalendar.UNSUPPORTED;
      return;
    }
    if (this.years.size > 0) {
      result.calendarCoverage = `中国大陆 · ${[...this.years].join(', ')} 年节假日安排`;
    }
    const firstYear = zonedDatePartsAt(afterMs, zoneId).year;
    const lastYear = zonedDatePartsAt(nextMs, zoneId).year;
    for (let year = firstYear; year <= lastYear; year += 1) {
      if (!this.years.has(year)) {
        result.calendarNotice = `${year} 年法定节假日数据暂未公布或未更新`;
        return;
      }
    }
    delete result.calendarFallback;
  }
}

let defaultCalendarCached = null;
export function getDefaultScheduleCalendar() {
  if (!defaultCalendarCached) {
    try {
      defaultCalendarCached = ScheduleCalendar.parse(CN_HOLIDAYS_DATA);
    } catch {
      defaultCalendarCached = ScheduleCalendar.EMPTY;
    }
  }
  return defaultCalendarCached;
}

export class ScheduleRule {
  constructor(repeat, time, weekdaysInput = 1, monthDay = 1, date = undefined, options = undefined) {
    if (typeof repeat !== 'string' || !REPEATS_SET.has(repeat)) {
      throw new Error('请选择有效的重复方式');
    }
    if (repeat === 'cron') {
      if (
        !isPlainObject(options) ||
        typeof options.cron !== 'string' ||
        !isPlainObject(options.compiledCron)
      ) {
        throw new Error('请使用 ScheduleRule.fromJson 构造 cron 规则');
      }
      const calendarFilter = options.calendarFilter === undefined ? 'all' : options.calendarFilter;
      if (typeof calendarFilter !== 'string' || !CALENDAR_FILTERS_SET.has(calendarFilter)) {
        throw new Error('calendarFilter 必须是 all、statutoryWorkday 或 statutoryHoliday');
      }
      this.repeat = 'cron';
      this.cron = options.cron;
      this.compiledCron = options.compiledCron;
      this.calendarFilter = calendarFilter;
      this._cronMonthSet = new Set(options.compiledCron.months);
      this._cronDaySet = new Set(options.compiledCron.days);
      this._cronWeekdaySet = new Set(options.compiledCron.weekdays);
      this.weekdays = [1];
      this.weekday = 1;
      this.monthDay = 1;
      return;
    }
    if (repeat === 'interval') {
      if (
        !isPlainObject(options) ||
        !Number.isInteger(options.intervalMinutes) ||
        options.intervalMinutes < MIN_INTERVAL_MINUTES ||
        options.intervalMinutes > MAX_INTERVAL_MINUTES
      ) {
        throw new Error(`intervalMinutes 必须是 ${MIN_INTERVAL_MINUTES}..${MAX_INTERVAL_MINUTES} 的整数`);
      }
      if (
        options.intervalAnchorAt !== undefined &&
        (!Number.isSafeInteger(options.intervalAnchorAt) || options.intervalAnchorAt < 0)
      ) {
        throw new Error('intervalAnchorAt 必须是非负安全整数');
      }
      this.repeat = 'interval';
      this.intervalMinutes = options.intervalMinutes;
      if (options.intervalAnchorAt !== undefined) {
        this.intervalAnchorAt = options.intervalAnchorAt;
      }
      this.weekdays = [1];
      this.weekday = 1;
      this.monthDay = 1;
      return;
    }

    const rawDays = Array.isArray(weekdaysInput) ? weekdaysInput.slice() : [weekdaysInput];
    if (rawDays.length === 0 || rawDays.length > 7) {
      throw new Error('请至少选择一个执行日');
    }
    for (const d of rawDays) {
      if (!Number.isInteger(d) || d < 1 || d > 7) {
        throw new Error('执行日需为不重复的周一至周日');
      }
    }
    rawDays.sort((a, b) => a - b);
    for (let i = 1; i < rawDays.length; i += 1) {
      if (rawDays[i] === rawDays[i - 1]) {
        throw new Error('执行日需为不重复的周一至周日');
      }
    }
    if (!Number.isInteger(monthDay) || monthDay < 1 || monthDay > 31) {
      throw new Error('请选择 1 至 31 日');
    }

    const hasTimesOption = isPlainObject(options) && options.times !== undefined;
    if (hasTimesOption) {
      if (!MULTI_TIME_REPEATS.has(repeat)) {
        throw new Error('只有周期重复任务支持 times');
      }
      if (time !== undefined) {
        throw new Error('time 与 times 只能二选一');
      }
      const normalizedTimes = normalizeTimesArray(options.times);
      this.times = normalizedTimes;
      this._timeSlots = normalizedTimes.map(parseTimeSlot);
    } else {
      if (typeof time !== 'string' || !TIME_RE.test(time)) {
        throw new Error('请选择有效的执行时间');
      }
      const slot = parseTimeSlot(time);
      this.time = time;
      this.hour = slot.hour;
      this.minute = slot.minute;
      this._timeSlots = [slot];
    }

    this.repeat = repeat === 'weekly' && rawDays.length === 7 ? 'daily' : repeat;
    this.weekdays = rawDays;
    this.weekday = rawDays[0];
    this.monthDay = monthDay;
    if (date !== undefined) {
      if (repeat !== 'once') throw new Error('只有单次任务可以指定执行日期');
      const match = typeof date === 'string' ? DATE_RE.exec(date) : null;
      const [year, month, day] = match ? match.slice(1).map(Number) : [];
      if (year < 1000 || !isValidLocalDate(year, month, day)) {
        throw new Error('执行日期必须是有效的 YYYY-MM-DD');
      }
      this.onceDate = { year, month, day };
    }
  }

  static fromJson(value) {
    if (!isPlainObject(value)) throw new Error('参数无效');
    if (typeof value.repeat !== 'string' || !REPEATS_SET.has(value.repeat)) {
      throw new Error('请选择有效的重复方式');
    }
    const repeat = value.repeat;

    if (repeat === 'cron') {
      if (value.time !== undefined) throw new Error('cron 任务不能指定 time');
      if (value.times !== undefined) throw new Error('cron 任务不能指定 times');
      if (value.date !== undefined) throw new Error('只有单次任务可以指定执行日期');
      if (value.weekday !== undefined || value.weekdays !== undefined) {
        throw new Error('cron 任务不能指定 weekday/weekdays');
      }
      if (value.monthDay !== undefined) throw new Error('cron 任务不能指定 monthDay');
      if (value.intervalMinutes !== undefined || value.intervalAnchorAt !== undefined) {
        throw new Error('cron 任务不能指定间隔参数');
      }
      if (typeof value.cron !== 'string') throw new Error('cron 必须是文本');
      const compiledCron = compileScheduleCron(value.cron);
      return new ScheduleRule('cron', undefined, [1], 1, undefined, {
        cron: value.cron.trim(), compiledCron, calendarFilter: value.calendarFilter,
      });
    }

    if (repeat === 'interval') {
      if (value.time !== undefined) throw new Error('interval 任务不能指定 time');
      if (value.times !== undefined) throw new Error('interval 任务不能指定 times');
      if (value.date !== undefined) throw new Error('只有单次任务可以指定执行日期');
      if (value.weekday !== undefined || value.weekdays !== undefined) {
        throw new Error('interval 任务不能指定 weekday/weekdays');
      }
      if (value.monthDay !== undefined) throw new Error('interval 任务不能指定 monthDay');
      if (value.cron !== undefined || value.calendarFilter !== undefined) {
        throw new Error('interval 任务不能指定 cron 参数');
      }
      return new ScheduleRule('interval', undefined, [1], 1, undefined, value);
    }

    if (value.cron !== undefined) throw new Error('只有 cron 任务可以指定 cron');
    if (value.calendarFilter !== undefined) throw new Error('只有 cron 任务可以指定 calendarFilter');
    if (value.intervalMinutes !== undefined) throw new Error('只有 interval 任务可以指定 intervalMinutes');
    if (value.intervalAnchorAt !== undefined) throw new Error('只有 interval 任务可以指定 intervalAnchorAt');

    const hasTime = value.time !== undefined;
    const hasTimes = value.times !== undefined;
    if (repeat === 'once') {
      if (hasTimes) throw new Error('单次任务不支持 times，请使用 time');
      if (typeof value.time !== 'string') throw new Error('time 必须是文本');
    } else {
      if (hasTime && hasTimes) throw new Error('time 与 times 只能二选一');
      if (!hasTime && !hasTimes) throw new Error('必须提供 time 或 times');
      if (hasTime && typeof value.time !== 'string') throw new Error('time 必须是文本');
    }

    let days = [1];
    if (repeat === 'weekly') {
      if (value.weekdays !== undefined) {
        if (!Array.isArray(value.weekdays)) throw new Error('weekdays 必须是数组');
        if (value.weekdays.length === 0 || value.weekdays.length > 7) {
          throw new Error('请至少选择一个执行日，最多七个');
        }
        days = value.weekdays.map((d) => {
          if (!Number.isInteger(d)) throw new Error('执行日必须是整数');
          return d;
        });
      } else {
        if (!Number.isInteger(value.weekday)) throw new Error('weekday 必须是整数');
        days = [value.weekday];
      }
    }
    let monthDay = 1;
    if (repeat === 'monthly') {
      if (!Number.isInteger(value.monthDay)) throw new Error('monthDay 必须是整数');
      monthDay = value.monthDay;
    }
    return new ScheduleRule(
      repeat,
      hasTime ? value.time : undefined,
      days,
      monthDay,
      value.date,
      hasTimes ? { times: value.times } : undefined,
    );
  }

  isStatutory() {
    return (
      this.repeat === 'statutoryWorkday' ||
      this.repeat === 'statutoryHoliday' ||
      (this.repeat === 'cron' &&
        (this.calendarFilter === 'statutoryWorkday' ||
          this.calendarFilter === 'statutoryHoliday'))
    );
  }

  nextAfter(afterMs, zoneId = 'UTC', calendar = ScheduleCalendar.EMPTY) {
    if (!Number.isFinite(afterMs)) {
      throw new Error('无效的时间戳');
    }
    if (this.repeat === 'interval') {
      const periodMs = this.intervalMinutes * 60_000;
      const anchor = this.intervalAnchorAt !== undefined ? this.intervalAnchorAt : afterMs;
      const steps = afterMs < anchor ? 1 : Math.floor((afterMs - anchor) / periodMs) + 1;
      const next = anchor + steps * periodMs;
      if (!Number.isSafeInteger(next)) throw new Error('下一次执行时间超出范围');
      return next;
    }
    if (this.onceDate) {
      const { year, month, day } = this.onceDate;
      const candidate = zonedWallTimeToEpochMs(year, month, day, this.hour, this.minute, zoneId);
      if (candidate <= afterMs) throw new Error('单次任务的执行时间已过，请选择将来的日期和时间');
      return candidate;
    }

    const startParts = zonedDatePartsAt(afterMs, zoneId);
    const limit = searchLimitDate(startParts);
    let cur = { year: startParts.year, month: startParts.month, day: startParts.day };

    if (this.repeat === 'cron') {
      const { minutes, hours, days, months, anyDay, anyWeekday } = this.compiledCron;
      while (compareLocalDate(cur, limit) <= 0) {
        if (!this._cronMonthSet.has(cur.month)) {
          const nextMonth = months.find((m) => m > cur.month);
          cur = nextMonth !== undefined
            ? { year: cur.year, month: nextMonth, day: 1 }
            : { year: cur.year + 1, month: months[0], day: 1 };
          continue;
        }
        if (!anyDay && anyWeekday) {
          const dim = daysInMonth(cur.year, cur.month);
          const nextDay = days.find((d) => d >= cur.day && d <= dim);
          if (nextDay === undefined) {
            const nextMonth = months.find((m) => m > cur.month);
            cur = nextMonth !== undefined
              ? { year: cur.year, month: nextMonth, day: 1 }
              : { year: cur.year + 1, month: months[0], day: 1 };
            continue;
          }
          if (nextDay > cur.day) {
            cur = { year: cur.year, month: cur.month, day: nextDay };
            continue;
          }
        }
        let dayMatches = true;
        if (!anyDay || !anyWeekday) {
          const dayHit = this._cronDaySet.has(cur.day);
          const dowHit = this._cronWeekdaySet.has(jsWeekday(cur.year, cur.month, cur.day));
          if (anyDay) dayMatches = dowHit;
          else if (anyWeekday) dayMatches = dayHit;
          else dayMatches = dayHit || dowHit; // UNIX OR when both DOM and DOW are restricted
        }
        if (dayMatches && this.calendarFilter !== 'all') {
          const workday = calendar.isWorkday(cur.year, cur.month, cur.day, zoneId);
          if (workday !== (this.calendarFilter === 'statutoryWorkday')) {
            dayMatches = false;
          }
        }
        if (dayMatches) {
          const dayStartUtc = Date.UTC(cur.year, cur.month - 1, cur.day, 0, 0, 0, 0);
          const dayOffsets = resolveDayZoneOffsets(dayStartUtc, zoneId);
          const candidate = earliestCronCandidate(hours, minutes, dayOffsets, afterMs);
          if (candidate !== null) return candidate;
        }
        cur = nextLocalDate(cur.year, cur.month, cur.day);
      }
      throw new Error(`未来 ${MAX_SEARCH_YEARS} 年内没有符合条件的执行时间`);
    }

    while (compareLocalDate(cur, limit) <= 0) {
      if (this.repeat === 'monthly') {
        const dim = daysInMonth(cur.year, cur.month);
        if (this.monthDay > dim || cur.day > this.monthDay) {
          cur = cur.month === 12
            ? { year: cur.year + 1, month: 1, day: 1 }
            : { year: cur.year, month: cur.month + 1, day: 1 };
          continue;
        }
        if (cur.day < this.monthDay) {
          cur = { year: cur.year, month: cur.month, day: this.monthDay };
          continue;
        }
      }
      let matches = true;
      if (this.repeat === 'weekly') {
        const dow = isoWeekday(cur.year, cur.month, cur.day);
        if (!this.weekdays.includes(dow)) matches = false;
      } else if (this.isStatutory()) {
        const workday = calendar.isWorkday(cur.year, cur.month, cur.day, zoneId);
        if (workday !== (this.repeat === 'statutoryWorkday')) matches = false;
      }
      if (matches) {
        const dayStartUtc = Date.UTC(cur.year, cur.month - 1, cur.day, 0, 0, 0, 0);
        const dayOffsets = resolveDayZoneOffsets(dayStartUtc, zoneId);
        const candidate = earliestSlotCandidate(this._timeSlots, dayOffsets, afterMs);
        if (candidate !== null) return candidate;
      }
      cur = nextLocalDate(cur.year, cur.month, cur.day);
    }
    throw new Error(`未来 ${MAX_SEARCH_YEARS} 年内没有符合条件的执行时间`);
  }

  nextRuns(afterMs, zoneId = 'UTC', calendar = ScheduleCalendar.EMPTY, count = 5) {
    if (!Number.isInteger(count) || count < 0) {
      throw new Error('count 必须是非负整数');
    }
    if (count === 0) return [];
    if (this.repeat === 'once') {
      return [this.nextAfter(afterMs, zoneId, calendar)];
    }
    const out = [];
    let cursor = afterMs;
    for (let i = 0; i < count; i += 1) {
      try {
        const next = this.nextAfter(cursor, zoneId, calendar);
        out.push(next);
        cursor = next;
      } catch (err) {
        if (i === 0) throw err;
        break;
      }
    }
    return out;
  }

  json() {
    if (this.repeat === 'cron') {
      const out = {
        repeat: 'cron',
        cron: this.cron,
      };
      if (this.calendarFilter !== 'all') {
        out.calendarFilter = this.calendarFilter;
      }
      return out;
    }
    if (this.repeat === 'interval') {
      const out = {
        repeat: 'interval',
        intervalMinutes: this.intervalMinutes,
      };
      if (this.intervalAnchorAt !== undefined) {
        out.intervalAnchorAt = this.intervalAnchorAt;
      }
      return out;
    }
    const out = {
      repeat: this.repeat,
      ...(this.times ? { times: this.times.slice() } : { time: this.time }),
      weekday: this.weekday,
      monthDay: this.monthDay,
    };
    if (this.repeat === 'weekly') {
      out.weekdays = this.weekdays.slice();
    }
    if (this.onceDate) {
      const { year, month, day } = this.onceDate;
      out.date = formatDateKey(year, month, day);
    }
    return out;
  }
}
