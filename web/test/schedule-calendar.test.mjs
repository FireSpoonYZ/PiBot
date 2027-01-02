import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  CN_HOLIDAYS_DATA,
  SCHEDULE_REPEATS,
  SCHEDULE_CALENDAR_FILTERS,
  ScheduleCalendar,
  ScheduleRule,
  compileScheduleCron,
  getDefaultScheduleCalendar,
  zonedWallTimeToEpochMs,
} from '../../host-core/schedule-calendar.js';

function epochMs(zoneId, year, month, day, hour, minute, second = 0) {
  return zonedWallTimeToEpochMs(year, month, day, hour, minute, zoneId) + second * 1000;
}

test('compileScheduleCron: parses strict 5-part expressions, aliases, 0/7 Sunday, and wildcard flags', () => {
  assert.ok(SCHEDULE_REPEATS.includes('cron'));
  assert.ok(SCHEDULE_REPEATS.includes('interval'));
  assert.deepEqual(SCHEDULE_CALENDAR_FILTERS, ['all', 'statutoryWorkday', 'statutoryHoliday']);

  const everyMin = compileScheduleCron('* * * * *');
  assert.equal(everyMin.minutes.length, 60);
  assert.equal(everyMin.minutes[0], 0);
  assert.equal(everyMin.minutes[59], 59);
  assert.equal(everyMin.hours.length, 24);
  assert.equal(everyMin.days.length, 31);
  assert.equal(everyMin.days[0], 1);
  assert.equal(everyMin.days[30], 31);
  assert.equal(everyMin.months.length, 12);
  assert.equal(everyMin.months[0], 1);
  assert.equal(everyMin.months[11], 12);
  assert.deepEqual(everyMin.weekdays, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(everyMin.anyDay, true);
  assert.equal(everyMin.anyWeekday, true);

  const workhours = compileScheduleCron('*/15 9-17 * * 1-5');
  assert.deepEqual(workhours.minutes, [0, 15, 30, 45]);
  assert.deepEqual(workhours.hours, [9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual(workhours.weekdays, [1, 2, 3, 4, 5]);
  assert.equal(workhours.anyDay, true);
  assert.equal(workhours.anyWeekday, false);

  const aliases = compileScheduleCron('05 08 1,15 jan-mar,DEC mon-fri');
  assert.deepEqual(aliases.minutes, [5]);
  assert.deepEqual(aliases.hours, [8]);
  assert.deepEqual(aliases.days, [1, 15]);
  assert.deepEqual(aliases.months, [1, 2, 3, 12]);
  assert.deepEqual(aliases.weekdays, [1, 2, 3, 4, 5]);
  assert.equal(aliases.anyDay, false);
  assert.equal(aliases.anyWeekday, false);

  const sunday0 = compileScheduleCron('0 9 * * 0');
  const sunday7 = compileScheduleCron('0 9 * * 7');
  const sundayBoth = compileScheduleCron('0 9 * * 0,7');
  const sundayAlias = compileScheduleCron('0 9 * * SUN');
  assert.deepEqual(sunday0.weekdays, [0]);
  assert.deepEqual(sunday7.weekdays, [0]);
  assert.deepEqual(sundayBoth.weekdays, [0]);
  assert.deepEqual(sundayAlias.weekdays, [0]);

  const friToSun = compileScheduleCron('0 9 * * 5-7');
  assert.deepEqual(friToSun.weekdays, [0, 5, 6]);

  assert.deepEqual(compileScheduleCron('0 9 * * SAT-SUN').weekdays, [0, 6]);
  assert.deepEqual(compileScheduleCron('0 9 * * MON-SUN/2').weekdays, [0, 1, 3, 5]);
  assert.deepEqual(compileScheduleCron('0 9 * * SUN-MON').weekdays, [0, 1]);

  const stepDays = compileScheduleCron('0 9 */2 * 1-7/2');
  assert.equal(stepDays.anyDay, false);
  assert.equal(stepDays.anyWeekday, false);
  assert.equal(stepDays.days[0], 1);
  assert.equal(stepDays.days[1], 3);
  assert.deepEqual(stepDays.weekdays, [0, 1, 3, 5]);

  // Feb 29 (leap years) and UNIX OR (Feb 31 OR Mondays in Feb) both have future dates.
  const leap = compileScheduleCron('0 9 29 2 *');
  assert.deepEqual(leap.days, [29]);
  assert.deepEqual(leap.months, [2]);
  const febOrMonday = compileScheduleCron('0 9 31 2 1');
  assert.equal(febOrMonday.anyDay, false);
  assert.equal(febOrMonday.anyWeekday, false);
});

test('compileScheduleCron: rejects extensions, bad steps, invalid ranges, dialects, >256 chars, and impossible dates', () => {
  const invalidCases = [
    '',
    '   ',
    null,
    123,
    '0 9 * * *' + ' '.repeat(250),
    '0 9 * * *\n',
    '0 9 * *', // 4 parts
    '0 0 9 * * *', // 6 parts (seconds)
    '0 0 9 * * * 2027', // 7 parts (year)
    '0 9 * * * echo hi', // command
    '@daily',
    '@hourly',
    '@reboot',
    '0 9 ? * MON', // Quartz ?
    '0 9 L * *', // L
    '0 9 15W * *', // W
    '0 9 * * 5#3', // #
    '0 9 15 * +1', // Croner + AND modifier
    '*/0 * * * *', // zero step
    '*/-1 * * * *', // negative step
    '*/abc * * * *', // non-numeric step
    '*/60 * * * *', // minute step > 59
    '0 */24 * * *', // hour step > 23
    '0 0 */32 * *', // day step > 31
    '0 0 * */13 *', // month step > 12
    '0 0 * * */8', // weekday step > 7
    '*/ * * * *',
    '/5 * * * *',
    '1/2/3 * * * *',
    '0/5 * * * *', // single-value n/step rejected
    '5/15 * * * *', // single-value n/step rejected
    '0 9 * * MON/2', // single-value alias/step rejected
    '5-2 * * * *', // reversed range
    '0 22-2 * * *', // wrap-around hour range
    '0 9 * DEC-JAN *', // reversed month alias range
    '0 9 * * FRI-MON', // reversed weekday alias range
    '0 9 * * 7-1', // reversed numeric weekday range
    '60 9 * * *', // minute > 59
    '0 24 * * *', // hour > 23
    '0 9 0 * *', // day < 1
    '0 9 32 * *', // day > 31
    '0 9 * 0 *', // month < 1
    '0 9 * 13 *', // month > 12
    '0 9 * * 8', // weekday > 7
    '0 9 * * 0-8/7',
    '0-60/59 * * * *',
    '0 9 10-40/20 * *',
    '0 9 * * MO-FR', // 2-letter alias
    '0 9 * * TUES', // 4-letter alias
    '0 9 * * MONDAY', // full weekday name
    '0 9 * SEPT *', // 4-letter month
    '0 9 * JANUARY *', // full month name
    '0 9 * JAN1 *', // Croner substring replacement trap
    '0 9 * * SUN5', // Croner substring replacement trap
    'MON 9 * * *', // alias in minute field
    '0 JAN * * *', // alias in hour field
    ',1 9 * * *', // leading comma
    '1, 9 * * *', // trailing comma
    '1,,2 9 * * *', // empty list item
    '*,5 9 * * *', // bare wildcard mixed in list
    '005 9 * * *', // >2 digits
    '-5 9 * * *', // missing range start
    '5- 9 * * *', // missing range end
    '1-2-3 9 * * *', // triple hyphen
    '0 9 31 2 *', // Feb 31 impossible
    '0 9 30 2 *', // Feb 30 impossible
    '0 9 30,31 2 *', // Feb 30/31 impossible
    '0 9 31 4,6,9,11 *', // 31st in 30-day months impossible
  ];
  for (const expr of invalidCases) {
    assert.throws(() => compileScheduleCron(expr), `expected compileScheduleCron(${JSON.stringify(expr)}) to throw`);
  }
});

test('ScheduleRule: multi-time sorting, mutual exclusion, DST gap/overlap ordering, and nextRuns', () => {
  const ny = 'America/New_York';
  const shanghai = 'Asia/Shanghai';
  const calendar = getDefaultScheduleCalendar();

  const dailyMulti = ScheduleRule.fromJson({ repeat: 'daily', times: ['18:30', '09:00', '12:15'] });
  assert.deepEqual(dailyMulti.times, ['09:00', '12:15', '18:30']);
  assert.equal(dailyMulti.time, undefined);
  assert.deepEqual(ScheduleRule.fromJson(dailyMulti.json()).times, ['09:00', '12:15', '18:30']);

  const runs = dailyMulti.nextRuns(epochMs(shanghai, 2026, 4, 20, 10, 0), shanghai, calendar, 5);
  assert.deepEqual(runs, [
    epochMs(shanghai, 2026, 4, 20, 12, 15),
    epochMs(shanghai, 2026, 4, 20, 18, 30),
    epochMs(shanghai, 2026, 4, 21, 9, 0),
    epochMs(shanghai, 2026, 4, 21, 12, 15),
    epochMs(shanghai, 2026, 4, 21, 18, 30),
  ]);

  // DST spring-forward in America/New_York (2026-03-08 02:00 -> 03:00):
  // 02:30 shifts forward to 03:30 EDT, which occurs AFTER 03:15 EDT!
  const gapMulti = ScheduleRule.fromJson({ repeat: 'daily', times: ['02:30', '03:15'] });
  const gapRuns = gapMulti.nextRuns(epochMs(ny, 2026, 3, 8, 1, 0), ny, calendar, 3);
  assert.deepEqual(gapRuns, [
    Date.parse('2026-03-08T07:15:00Z'), // 03:15 EDT first
    Date.parse('2026-03-08T07:30:00Z'), // shifted 02:30 -> 03:30 EDT second
    Date.parse('2026-03-09T06:30:00Z'), // 2026-03-09 02:30 EDT
  ]);

  // Same shifted instant deduplicates cleanly via strict > afterMs
  const gapCollision = ScheduleRule.fromJson({ repeat: 'daily', times: ['02:30', '03:30'] });
  const collisionRuns = gapCollision.nextRuns(epochMs(ny, 2026, 3, 8, 1, 0), ny, calendar, 2);
  assert.deepEqual(collisionRuns, [
    Date.parse('2026-03-08T07:30:00Z'),
    Date.parse('2026-03-09T06:30:00Z'),
  ]);

  // DST fall-back overlap in America/New_York (2026-11-01 02:00 EDT -> 01:00 EST):
  // 01:30 only runs at the first (EDT) occurrence, never repeated in EST.
  const overlapMulti = ScheduleRule.fromJson({ repeat: 'daily', times: ['01:30', '02:15'] });
  const overlapRuns = overlapMulti.nextRuns(Date.parse('2026-11-01T05:00:00Z'), ny, calendar, 3);
  assert.deepEqual(overlapRuns, [
    Date.parse('2026-11-01T05:30:00Z'), // 01:30 EDT (first pass)
    Date.parse('2026-11-01T07:15:00Z'), // 02:15 EST
    Date.parse('2026-11-02T06:30:00Z'), // next day 01:30 EST
  ]);

  // Single-shot nextRuns always returns at most 1 entry even with count=5.
  const once = ScheduleRule.fromJson({ repeat: 'once', date: '2028-02-29', time: '20:00' });
  assert.deepEqual(once.nextRuns(Date.parse('2026-12-31T00:00:00Z'), shanghai, calendar, 5), [
    Date.parse('2028-02-29T12:00:00Z'),
  ]);
  assert.deepEqual(once.nextRuns(Date.parse('2026-12-31T00:00:00Z'), shanghai, calendar, 0), []);

  // Mutual exclusion & validation rejections
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'daily', time: '09:00', times: ['09:00'] }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'daily' }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'once', times: ['09:00'] }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'daily', times: [] }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'daily', times: ['09:00', '09:00'] }));
  assert.throws(() =>
    ScheduleRule.fromJson({
      repeat: 'daily',
      times: Array.from({ length: 25 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 === 0 ? '00' : '30'}`),
    }),
  );
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'daily', time: '09:00', cron: '* * * * *' }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'daily', time: '09:00', calendarFilter: 'all' }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'daily', time: '09:00', intervalMinutes: 30 }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'daily', time: '09:00', intervalAnchorAt: 1000 }));
});

test('ScheduleRule cron: UNIX OR, leap years, statutory calendarFilter, describe, bounded 12y search, and low-Intl hot path', () => {
  const shanghai = 'Asia/Shanghai';
  const ny = 'America/New_York';
  const calendar = getDefaultScheduleCalendar();

  // UNIX OR: 15th of month OR Mondays (2026-04-13 Mon, 2026-04-15 Wed, 2026-04-20 Mon)
  const unixOr = ScheduleRule.fromJson({ repeat: 'cron', cron: '0 9 15 * 1' });
  assert.equal(unixOr.isStatutory(), false);
  assert.deepEqual(unixOr.nextRuns(epochMs(shanghai, 2026, 4, 12, 0, 0), shanghai, calendar, 3), [
    epochMs(shanghai, 2026, 4, 13, 9, 0),
    epochMs(shanghai, 2026, 4, 15, 9, 0),
    epochMs(shanghai, 2026, 4, 20, 9, 0),
  ]);

  // Cron + statutoryWorkday: skips May 1-5 holiday, hits May 9 make-up Saturday
  const cronWorkday = ScheduleRule.fromJson({
    repeat: 'cron',
    cron: '0 9 * * *',
    calendarFilter: 'statutoryWorkday',
  });
  assert.equal(cronWorkday.isStatutory(), true);
  assert.equal(
    cronWorkday.nextAfter(epochMs(shanghai, 2026, 4, 30, 9, 0), shanghai, calendar),
    epochMs(shanghai, 2026, 5, 6, 9, 0),
  );
  assert.equal(
    cronWorkday.nextAfter(epochMs(shanghai, 2026, 5, 8, 9, 0), shanghai, calendar),
    epochMs(shanghai, 2026, 5, 9, 9, 0),
  );
  const descSupported = {};
  calendar.describe(
    descSupported,
    cronWorkday,
    epochMs(shanghai, 2026, 4, 30, 9, 0),
    epochMs(shanghai, 2026, 5, 6, 9, 0),
    shanghai,
  );
  assert.match(descSupported.calendarCoverage, /2026/);
  assert.match(descSupported.calendarCoverage, /2027/);
  assert.equal(descSupported.calendarNotice, undefined);
  assert.equal(descSupported.calendarFallback, undefined);

  // 2027 coverage: New Year off (Jan 1-3), Spring Festival make-up Sundays (Jan 31 & Feb 14),
  // Labor Day make-up Saturday (May 8), single-day Dragon Boat/Mid-Autumn, National Day make-ups,
  // and explicit fallback notice starting in uncovered 2028.
  assert.equal(
    cronWorkday.nextAfter(epochMs(shanghai, 2026, 12, 31, 9, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 1, 4, 9, 0),
  );
  assert.equal(
    cronWorkday.nextAfter(epochMs(shanghai, 2027, 1, 30, 9, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 1, 31, 9, 0),
  );
  assert.equal(
    cronWorkday.nextAfter(epochMs(shanghai, 2027, 2, 4, 9, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 2, 14, 9, 0),
  );
  assert.equal(
    cronWorkday.nextAfter(epochMs(shanghai, 2027, 5, 7, 9, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 5, 8, 9, 0),
  );
  assert.equal(
    cronWorkday.nextAfter(epochMs(shanghai, 2027, 6, 8, 9, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 6, 10, 9, 0),
  );
  assert.equal(
    cronWorkday.nextAfter(epochMs(shanghai, 2027, 9, 14, 9, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 9, 16, 9, 0),
  );
  assert.equal(
    cronWorkday.nextAfter(epochMs(shanghai, 2027, 9, 25, 9, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 9, 26, 9, 0),
  );
  assert.equal(
    cronWorkday.nextAfter(epochMs(shanghai, 2027, 9, 30, 9, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 10, 8, 9, 0),
  );
  assert.equal(
    cronWorkday.nextAfter(epochMs(shanghai, 2027, 10, 8, 9, 0), shanghai, calendar),
    epochMs(shanghai, 2027, 10, 9, 9, 0),
  );
  const descCross2027 = {};
  calendar.describe(
    descCross2027,
    cronWorkday,
    epochMs(shanghai, 2026, 12, 31, 9, 0),
    epochMs(shanghai, 2027, 1, 4, 9, 0),
    shanghai,
  );
  assert.equal(descCross2027.calendarNotice, undefined);
  assert.equal(descCross2027.calendarFallback, undefined);
  const descFallback2028 = {};
  calendar.describe(
    descFallback2028,
    cronWorkday,
    epochMs(shanghai, 2027, 12, 31, 9, 0),
    epochMs(shanghai, 2028, 1, 3, 9, 0),
    shanghai,
  );
  assert.match(descFallback2028.calendarNotice ?? '', /2028/);
  assert.equal(descFallback2028.calendarFallback, '暂按周一至周五执行');

  const cronHoliday = ScheduleRule.fromJson({
    repeat: 'cron',
    cron: '0 10 * * *',
    calendarFilter: 'statutoryHoliday',
  });
  assert.equal(cronHoliday.isStatutory(), true);
  const descUnsupported = {};
  calendar.describe(
    descUnsupported,
    cronHoliday,
    epochMs(ny, 2026, 5, 1, 0, 0),
    epochMs(ny, 2026, 5, 2, 10, 0),
    ny,
  );
  assert.equal(descUnsupported.calendarNotice, ScheduleCalendar.UNSUPPORTED);
  assert.equal(descUnsupported.calendarFallback, '暂按周六日执行');

  // Leap year Feb 29 crosses non-leap century 2100 -> 2104 (8y <= 12y)
  const leapCron = ScheduleRule.fromJson({ repeat: 'cron', cron: '0 9 29 2 *' });
  assert.equal(
    leapCron.nextAfter(epochMs('UTC', 2096, 2, 29, 9, 0), 'UTC', calendar),
    epochMs('UTC', 2104, 2, 29, 9, 0),
  );

  // Bounded 12-year search fails when no matching date exists within 12 years:
  // After 2032-02-29 (Sun), 2036 (Fri), 2040 (Wed), 2044 (Mon) are all workdays; next weekend Feb 29 is 2048 (16y away).
  const rareLeapHoliday = ScheduleRule.fromJson({
    repeat: 'cron',
    cron: '0 9 29 2 *',
    calendarFilter: 'statutoryHoliday',
  });
  assert.equal(
    rareLeapHoliday.nextAfter(epochMs('UTC', 2032, 2, 28, 0, 0), 'UTC', calendar),
    epochMs('UTC', 2032, 2, 29, 9, 0),
  );
  assert.throws(
    () => rareLeapHoliday.nextAfter(epochMs('UTC', 2032, 2, 29, 9, 0), 'UTC', calendar),
    /12/,
  );

  // Dense cron (* * * * *) avoids 1440 Intl calls/day hot path on normal and DST days.
  const dense = ScheduleRule.fromJson({ repeat: 'cron', cron: '* * * * *' });
  const origFormatToParts = Intl.DateTimeFormat.prototype.formatToParts;
  let formatCalls = 0;
  Intl.DateTimeFormat.prototype.formatToParts = function (...args) {
    formatCalls += 1;
    return origFormatToParts.apply(this, args);
  };
  try {
    const normalAfter = epochMs(ny, 2026, 4, 20, 12, 34, 56);
    const normalExpected = epochMs(ny, 2026, 4, 20, 12, 35, 0);
    formatCalls = 0;
    const normalNext = dense.nextAfter(normalAfter, ny, calendar);
    assert.equal(normalNext, normalExpected);
    assert.ok(formatCalls <= 5, `expected O(1) Intl calls on normal day, got ${formatCalls}`);

    formatCalls = 0;
    const dstRuns = dense.nextRuns(Date.parse('2026-03-08T06:58:00Z'), ny, calendar, 5);
    assert.deepEqual(dstRuns, [
      Date.parse('2026-03-08T06:59:00Z'), // 01:59 EST
      Date.parse('2026-03-08T07:00:00Z'), // 03:00 EDT (gap shifted / 03:00 deduped)
      Date.parse('2026-03-08T07:01:00Z'),
      Date.parse('2026-03-08T07:02:00Z'),
      Date.parse('2026-03-08T07:03:00Z'),
    ]);
    assert.ok(formatCalls <= 150, `expected O(log day) Intl calls across 5 DST runs, got ${formatCalls}`);
  } finally {
    Intl.DateTimeFormat.prototype.formatToParts = origFormatToParts;
  }

  // Cron mutual exclusion rejections
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'cron', cron: '0 9 * * *', time: '09:00' }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'cron', cron: '0 9 * * *', times: ['09:00'] }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'cron', cron: '0 9 * * *', date: '2028-01-01' }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'cron', cron: '0 9 * * *', weekdays: [1] }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'cron', cron: '0 9 * * *', monthDay: 1 }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'cron', cron: '0 9 * * *', intervalMinutes: 10 }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'cron', cron: '0 9 * * *', calendarFilter: 'weekend' }));
});

test('ScheduleRule interval: draft fallback, anchor alignment without drift, and bounds', () => {
  const calendar = getDefaultScheduleCalendar();
  const period = 30 * 60_000;

  // Draft without intervalAnchorAt uses afterMs as baseline
  const draft = ScheduleRule.fromJson({ repeat: 'interval', intervalMinutes: 30 });
  assert.equal(draft.intervalAnchorAt, undefined);
  assert.deepEqual(draft.json(), { repeat: 'interval', intervalMinutes: 30 });
  assert.deepEqual(draft.nextRuns(1_000_000, 'UTC', calendar, 3), [
    1_000_000 + period,
    1_000_000 + 2 * period,
    1_000_000 + 3 * period,
  ]);

  // Anchored interval locks to anchor + k * period
  const anchor = Date.parse('2026-03-08T06:00:00Z');
  const anchored = ScheduleRule.fromJson({
    repeat: 'interval',
    intervalMinutes: 30,
    intervalAnchorAt: anchor,
  });
  assert.deepEqual(anchored.json(), {
    repeat: 'interval',
    intervalMinutes: 30,
    intervalAnchorAt: anchor,
  });
  assert.equal(anchored.nextAfter(anchor - 5_000, 'America/New_York', calendar), anchor + period);
  assert.equal(anchored.nextAfter(anchor, 'America/New_York', calendar), anchor + period);
  assert.equal(anchored.nextAfter(anchor + period - 1, 'America/New_York', calendar), anchor + period);
  assert.equal(anchored.nextAfter(anchor + period, 'America/New_York', calendar), anchor + 2 * period);
  assert.equal(anchored.nextAfter(anchor + 2.5 * period, 'America/New_York', calendar), anchor + 3 * period);

  // Max 525600 minutes accepted; out-of-range and exclusive fields rejected
  assert.equal(ScheduleRule.fromJson({ repeat: 'interval', intervalMinutes: 525_600 }).intervalMinutes, 525_600);
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'interval', intervalMinutes: 0 }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'interval', intervalMinutes: 525_601 }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'interval', intervalMinutes: 1.5 }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'interval', intervalMinutes: 30, intervalAnchorAt: -1 }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'interval', intervalMinutes: 30, time: '09:00' }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'interval', intervalMinutes: 30, times: ['09:00'] }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'interval', intervalMinutes: 30, cron: '* * * * *' }));
  assert.throws(() => ScheduleRule.fromJson({ repeat: 'interval', intervalMinutes: 30, weekdays: [1] }));
});

test('CN_HOLIDAYS_DATA matches Android bundled cn-holidays.json snapshot', () => {
  const androidSnapshotPath = fileURLToPath(
    new URL('../../app/src/main/assets/cn-holidays.json', import.meta.url),
  );
  const androidSnapshot = JSON.parse(readFileSync(androidSnapshotPath, 'utf8'));
  assert.deepEqual(CN_HOLIDAYS_DATA, androidSnapshot);
  assert.deepEqual([...getDefaultScheduleCalendar().years], [2026, 2027]);
});
