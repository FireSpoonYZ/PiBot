export const SCHEDULE_REPEATS: readonly [
  'once',
  'daily',
  'weekly',
  'monthly',
  'statutoryWorkday',
  'statutoryHoliday',
  'cron',
  'interval',
];
export type ScheduleRepeat = (typeof SCHEDULE_REPEATS)[number];

export const SCHEDULE_CALENDAR_FILTERS: readonly ['all', 'statutoryWorkday', 'statutoryHoliday'];
export const SCHEDULE_MULTI_TIME_REPEATS: readonly ScheduleRepeat[];
export const MAX_CRON_LENGTH: number;
export const MAX_TIMES_COUNT: number;
export const MIN_INTERVAL_MINUTES: number;
export const MAX_INTERVAL_MINUTES: number;
export type ScheduleCalendarFilter = (typeof SCHEDULE_CALENDAR_FILTERS)[number];

export interface CompiledScheduleCron {
  minutes: number[];
  hours: number[];
  days: number[];
  months: number[];
  weekdays: number[];
  anyDay: boolean;
  anyWeekday: boolean;
}

export function compileScheduleCron(cron: string): CompiledScheduleCron;

interface CalendarData {
  sourceCommit?: string;
  years: { year: number; papers: string[]; days: { date: string; isOffDay: boolean }[] }[];
}
export const CN_HOLIDAYS_DATA: Readonly<CalendarData>;

export function zonedWallTimeToEpochMs(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number;
export function resolveSystemTimeZone(): string;

export interface ScheduleCalendarDescription {
  calendarCoverage?: string;
  calendarNotice?: string;
  calendarFallback?: string;
}

export class ScheduleCalendar {
  static readonly UNSUPPORTED: string;
  static readonly EMPTY: ScheduleCalendar;
  static supports(zoneId: string): boolean;
  static parse(value: unknown): ScheduleCalendar;
  isWorkday(year: number, month: number, day: number, zoneId: string): boolean;
  describe(result: ScheduleCalendarDescription, rule: ScheduleRule, afterMs: number, nextMs: number, zoneId: string): void;
}

export function getDefaultScheduleCalendar(): ScheduleCalendar;

export interface ScheduleRuleJson {
  repeat: ScheduleRepeat;
  time?: string;
  times?: string[];
  weekday?: number;
  monthDay?: number;
  weekdays?: number[];
  date?: string;
  cron?: string;
  calendarFilter?: ScheduleCalendarFilter;
  intervalMinutes?: number;
  intervalAnchorAt?: number;
}

export class ScheduleRule {
  readonly repeat: ScheduleRepeat;
  readonly time?: string;
  readonly times?: string[];
  readonly hour?: number;
  readonly minute?: number;
  readonly weekday: number;
  readonly weekdays: number[];
  readonly monthDay: number;
  readonly cron?: string;
  readonly calendarFilter?: ScheduleCalendarFilter;
  readonly compiledCron?: CompiledScheduleCron;
  readonly intervalMinutes?: number;
  readonly intervalAnchorAt?: number;
  constructor(repeat: ScheduleRepeat, time: string, weekdaysInput: number | number[], monthDay?: number, date?: string);
  static fromJson(value: unknown): ScheduleRule;
  isStatutory(): boolean;
  nextAfter(afterMs: number, zoneId?: string, calendar?: ScheduleCalendar): number;
  nextRuns(afterMs: number, zoneId?: string, calendar?: ScheduleCalendar, count?: number): number[];
  json(): ScheduleRuleJson;
}
