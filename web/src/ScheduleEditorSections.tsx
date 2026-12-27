import { useEffect, useId, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { ChevronRight, Plus, Trash2, X } from 'lucide-react';
import { InlineBanner, Switch } from './components/ui';
import { useText } from './ui';
import type {
  BotScheduleCalendarFilter,
  BotScheduleDelivery,
  BotScheduleDraft,
  BotScheduleMissedPolicy,
} from './hub/shared';
import {
  MAX_CRON_LENGTH,
  MAX_SCHEDULE_TIMES,
  SCHEDULE_CALENDAR_FILTER_OPTIONS,
  SCHEDULE_DELIVERY_OPTIONS,
  SCHEDULE_INTERVAL_UNITS,
  SCHEDULE_MISSED_POLICY_OPTIONS,
  SCHEDULE_WEEKDAY_FULL,
  SCHEDULE_WEEKDAY_SHORT,
  draftTimeEntries,
  inferIntervalParts,
  intervalPartsToMinutes,
  isIntervalAnchorAligned,
  previewScheduleRuns,
  sampleScheduleHostNow,
  scheduleValidationMessage,
  suggestNextScheduleTime,
  supportsMultipleTimes,
  type ScheduleDraftValidationIssue,
  type ScheduleIntervalUnit,
} from './scheduleEditing.ts';
import './schedule-editor.css';

export function useSchedulePreviewNow(
  active: boolean,
  clock: { now: number; sampledAt: number } | null,
): number | null {
  const [sampleMs, setSampleMs] = useState(Date.now);

  useEffect(() => {
    if (!active || !clock || clock.now <= 0) return;
    setSampleMs(Date.now());
    const timer = setInterval(() => setSampleMs(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [active, clock]);

  if (!active || !clock || clock.now <= 0) return null;
  return sampleScheduleHostNow(clock, sampleMs);
}

export function focusScheduleValidationField(
  container: HTMLElement | null,
  issue: ScheduleDraftValidationIssue,
  draft: Pick<BotScheduleDraft, 'prompt'>,
) {
  if (!container) return;
  const selector = {
    missing_text: draft.prompt.trim() ? '[data-sched-field="title"]' : '[data-sched-field="prompt"]',
    invalid_time: '[data-sched-field="time"]',
    duplicate_time: '[data-sched-field="time"]',
    too_many_times: '[data-sched-field="time"]',
    missing_weekdays: '[data-sched-field="weekdays"]',
    invalid_date: '[data-sched-field="date"]',
    past_date: '[data-sched-field="date"]',
    invalid_cron: '[data-sched-field="cron"]',
    no_cron_matches: '[data-sched-field="cron"]',
    invalid_interval: '[data-sched-field="interval"]',
    missing_edit_baseline: '[data-sched-field="cancel"]',
  }[issue];
  if (issue === 'invalid_time' || issue === 'duplicate_time') {
    const times = Array.from(container.querySelectorAll<HTMLInputElement>(selector));
    const values = times.map((field) => field.value);
    const invalid = times.find((field, i) => !field.value || values.indexOf(field.value) !== i);
    if (invalid) return invalid.focus();
  }
  container.querySelector<HTMLElement>(selector)?.focus();
}

export interface ScheduleRuleFieldsProps {
  variant: 'desktop' | 'mobile';
  mode: 'new' | 'edit';
  draft: BotScheduleDraft;
  baseline: BotScheduleDraft | null;
  customWeekdays: boolean;
  disabled: boolean;
  timeZone: string;
  targetNow: number | null;
  submitAttempted: boolean;
  validationIssue: ScheduleDraftValidationIssue | null;
  repeatControl: ReactNode;
  onChangeDraft: Dispatch<SetStateAction<BotScheduleDraft>>;
  onClearValidation: () => void;
}

type TouchedFields = {
  time: boolean;
  date: boolean;
  weekdays: boolean;
  cron: boolean;
  interval: boolean;
};

const EMPTY_TOUCHED: TouchedFields = {
  time: false,
  date: false,
  weekdays: false,
  cron: false,
  interval: false,
};

function parseWholeNumber(raw: string): number {
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
}

export function ScheduleRuleFields({
  variant,
  mode,
  draft,
  baseline,
  customWeekdays,
  disabled,
  timeZone,
  targetNow,
  submitAttempted,
  validationIssue,
  repeatControl,
  onChangeDraft,
  onClearValidation,
}: ScheduleRuleFieldsProps) {
  const t = useText();
  const baseId = useId();

  const [touched, setTouched] = useState<TouchedFields>(EMPTY_TOUCHED);
  const initialInterval = inferIntervalParts(draft.intervalMinutes);
  const [intervalUnit, setIntervalUnit] = useState<ScheduleIntervalUnit>(initialInterval.unit);
  const [intervalText, setIntervalText] = useState<string>(String(initialInterval.amount));

  const markTouched = (field: keyof TouchedFields) => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  };

  const preview = previewScheduleRuns(draft, { now: targetNow, timeZone, mode, baseline, t });
  const ruleIssue = preview.status === 'invalid' ? preview.issue : validationIssue;
  const anchoredInterval = isIntervalAnchorAligned(draft, mode, baseline);

  const times = draftTimeEntries(draft);
  const multiTimeCapable = supportsMultipleTimes(draft.repeat);
  const unitSpec = SCHEDULE_INTERVAL_UNITS.find((u) => u.value === intervalUnit) ?? SCHEDULE_INTERVAL_UNITS[0];

  const timeError =
    (touched.time || submitAttempted) &&
    (ruleIssue === 'invalid_time' || ruleIssue === 'duplicate_time' || ruleIssue === 'too_many_times')
      ? scheduleValidationMessage(ruleIssue, t)
      : '';
  const dateError =
    (touched.date || submitAttempted) && (ruleIssue === 'invalid_date' || ruleIssue === 'past_date')
      ? scheduleValidationMessage(ruleIssue, t)
      : '';
  const weekdaysError =
    (touched.weekdays || submitAttempted) && ruleIssue === 'missing_weekdays'
      ? scheduleValidationMessage('missing_weekdays', t)
      : '';
  const cronError =
    (touched.cron || submitAttempted) && (ruleIssue === 'invalid_cron' || ruleIssue === 'no_cron_matches')
      ? scheduleValidationMessage(ruleIssue, t)
      : '';
  const intervalError =
    (touched.interval || submitAttempted) && ruleIssue === 'invalid_interval'
      ? scheduleValidationMessage('invalid_interval', t)
      : '';

  const onceTimeId = `${baseId}-once-time`;
  const onceDateId = `${baseId}-once-date`;
  const onceDateHintId = `${baseId}-once-date-hint`;
  const onceDateErrId = `${baseId}-once-date-err`;
  const timesErrId = `${baseId}-times-err`;
  const weekdaysErrId = `${baseId}-weekdays-err`;
  const monthDayId = `${baseId}-month-day`;
  const cronId = `${baseId}-cron`;
  const cronHintId = `${baseId}-cron-hint`;
  const cronErrId = `${baseId}-cron-err`;
  const calFilterId = `${baseId}-cal-filter`;
  const intervalValueId = `${baseId}-interval-val`;
  const intervalUnitId = `${baseId}-interval-unit`;
  const intervalHintId = `${baseId}-interval-hint`;
  const intervalErrId = `${baseId}-interval-err`;

  const updateMultiTimes = (nextTimes: string[]) => {
    onClearValidation();
    onChangeDraft((prev) => ({
      ...prev,
      times: nextTimes,
      time: nextTimes[0] ?? prev.time,
    }));
  };

  const handleAddTime = () => {
    if (disabled || times.length >= MAX_SCHEDULE_TIMES) return;
    markTouched('time');
    updateMultiTimes([...times, suggestNextScheduleTime(times)]);
  };

  const updateInterval = (raw: string, unit: ScheduleIntervalUnit) => {
    setIntervalText(raw);
    setIntervalUnit(unit);
    onClearValidation();
    const intervalMinutes = intervalPartsToMinutes(parseWholeNumber(raw), unit);
    onChangeDraft((prev) => ({ ...prev, intervalMinutes }));
  };

  const inlineError = timeError || dateError || weekdaysError || cronError || intervalError;

  return (
    <div className={`sched-editor sched-editor-section is-${variant}`}>
      {repeatControl}

      {draft.repeat === 'once' ? (
        <div className="sched-field-stack">
          <div className="sched-row">
            <label className="sched-row-label" htmlFor={onceTimeId}>{t('触发时间', 'Time')}</label>
            <div className="sched-control-pair">
              <input
                id={onceTimeId}
                type="time"
                className="sched-input sched-time-input"
                data-sched-field="time"
                value={draft.time}
                disabled={disabled}
                aria-invalid={Boolean(timeError) || undefined}
                aria-describedby={timeError ? timesErrId : undefined}
                onBlur={() => markTouched('time')}
                onChange={(e) => {
                  const val = e.target.value;
                  onClearValidation();
                  onChangeDraft((prev) => ({
                    ...prev,
                    time: val,
                    times: prev.times.length <= 1 ? [val] : prev.times,
                  }));
                }}
              />
            </div>
          </div>
          {timeError ? (
            <p id={timesErrId} className="sched-error" role="alert">{timeError}</p>
          ) : null}

          <div className="sched-row">
            <label className="sched-row-label" htmlFor={onceDateId}>{t('执行日期（可选）', 'Date (optional)')}</label>
            <div className="sched-control-pair">
              <input
                id={onceDateId}
                type="date"
                className="sched-input sched-time-input"
                data-sched-field="date"
                max="9999-12-31"
                value={draft.date ?? ''}
                disabled={disabled}
                aria-invalid={Boolean(dateError) || undefined}
                aria-describedby={dateError ? `${onceDateHintId} ${onceDateErrId}` : onceDateHintId}
                onBlur={() => markTouched('date')}
                onChange={(e) => {
                  markTouched('date');
                  onClearValidation();
                  onChangeDraft((prev) => ({ ...prev, date: e.target.value }));
                }}
              />
              {draft.date ? (
                <button
                  type="button"
                  className="sched-icon-action"
                  disabled={disabled}
                  aria-label={t('清除执行日期', 'Clear date')}
                  onClick={() => {
                    markTouched('date');
                    onClearValidation();
                    onChangeDraft((prev) => ({ ...prev, date: '' }));
                  }}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>
          <p id={onceDateHintId} className="sched-hint">
            {t('按目标设备时区计算；不选日期则在下一次到点时执行。', 'Uses the target device’s time zone. Leave blank to run at the next matching time.')}
          </p>
          {dateError ? (
            <p id={onceDateErrId} className="sched-error" role="alert">{dateError}</p>
          ) : null}
        </div>
      ) : null}

      {multiTimeCapable ? (
        <fieldset className="sched-fieldset" aria-describedby={timeError ? timesErrId : undefined}>
          <legend className={times.length > 1 ? 'sched-fieldset-legend' : 'sr-only'}>
            {t('触发时间', 'Trigger times')}
            {times.length > 1 && <span className="sched-count-badge">{times.length} / {MAX_SCHEDULE_TIMES}</span>}
          </legend>

          <div className="sched-times-list">
            {times.map((entry, idx) => {
              const rowId = `${baseId}-time-${idx}`;
              const single = times.length === 1;
              const invalid = timeError && (!entry || times.indexOf(entry) !== idx);
              return (
                <div key={rowId} className={single ? 'sched-row' : 'sched-time-row'}>
                  <label className={single ? 'sched-row-label' : 'sched-time-index'} htmlFor={rowId}>
                    {single ? t('触发时间', 'Time') : (
                      <>
                        <span className="sr-only">{t(`第 ${idx + 1} 个触发时间`, `Trigger time ${idx + 1}`)}</span>
                        <span aria-hidden="true">{idx + 1}.</span>
                      </>
                    )}
                  </label>
                  <div className="sched-control-pair">
                    <input
                      id={rowId}
                      type="time"
                      className="sched-input sched-time-input"
                      data-sched-field="time"
                      value={entry}
                      disabled={disabled}
                      aria-invalid={Boolean(invalid) || undefined}
                      aria-describedby={invalid ? timesErrId : undefined}
                      onBlur={() => markTouched('time')}
                      onChange={(e) => {
                        const next = times.slice();
                        next[idx] = e.target.value;
                        updateMultiTimes(next);
                      }}
                    />
                  </div>
                  {!single && (
                    <button
                      type="button"
                      className="sched-icon-action is-danger"
                      disabled={disabled}
                      aria-label={t(`删除第 ${idx + 1} 个时间点`, `Remove trigger time ${idx + 1}`)}
                      onClick={() => {
                        markTouched('time');
                        updateMultiTimes(times.filter((_, i) => i !== idx));
                      }}
                    >
                      <Trash2 size={16} aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          <button
            type="button"
            className="sched-add-time-btn"
            disabled={disabled || times.length >= MAX_SCHEDULE_TIMES}
            onClick={handleAddTime}
          >
            <Plus size={16} aria-hidden="true" />
            <span>{t('添加时间点', 'Add time')}</span>
          </button>

          {times.length >= MAX_SCHEDULE_TIMES ? (
            <p className="sched-hint">{t('已达到 24 个时间点上限。', 'Maximum of 24 trigger times reached.')}</p>
          ) : null}
          {timeError ? (
            <p id={timesErrId} className="sched-error" role="alert">{timeError}</p>
          ) : null}
        </fieldset>
      ) : null}

      {draft.repeat === 'weekly' && customWeekdays ? (
        <div className="sched-field-stack">
          <div className="sched-weekday-row" role="group" aria-label={t('选择星期', 'Select weekdays')}
            aria-describedby={weekdaysError ? weekdaysErrId : undefined}>
            {[1, 2, 3, 4, 5, 6, 7].map((day) => {
              const active = draft.weekdays.includes(day);
              const full = SCHEDULE_WEEKDAY_FULL[day];
              const short = SCHEDULE_WEEKDAY_SHORT[day];
              return (
                <button
                  key={day}
                  type="button"
                  className={`sched-weekday-chip${active ? ' active' : ''}`}
                  data-sched-field={day === 1 ? 'weekdays' : undefined}
                  aria-pressed={active}
                  aria-label={full ? t(full.zh, full.en) : String(day)}
                  disabled={disabled}
                  onClick={() => {
                    markTouched('weekdays');
                    onClearValidation();
                    onChangeDraft((prev) => {
                      const exists = prev.weekdays.includes(day);
                      const next = exists
                        ? prev.weekdays.filter((d) => d !== day)
                        : [...prev.weekdays, day].sort((a, b) => a - b);
                      return { ...prev, weekdays: next };
                    });
                  }}
                >
                  {short ? t(short.zh, short.en) : day}
                </button>
              );
            })}
          </div>
          {weekdaysError ? <p id={weekdaysErrId} className="sched-error" role="alert">{weekdaysError}</p> : null}
        </div>
      ) : null}

      {draft.repeat === 'monthly' ? (
        <div className="sched-row">
          <label className="sched-row-label" htmlFor={monthDayId}>{t('每月几号', 'Day of month')}</label>
          <div className="sched-control-pair">
            <select
              id={monthDayId}
              className="sched-select"
              data-sched-field="monthDay"
              value={draft.monthDay}
              disabled={disabled}
              onChange={(e) => {
                const monthDay = Number(e.target.value);
                onClearValidation();
                onChangeDraft((prev) => ({ ...prev, monthDay }));
              }}
            >
              {Array.from({ length: 31 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
            </select>
          </div>
        </div>
      ) : null}

      {draft.repeat === 'cron' ? (
        <div className="sched-field-stack">
          <label className="sched-row-label" htmlFor={cronId}>{t('Cron 表达式（五段）', 'Cron expression (5-field)')}</label>
          <input
            id={cronId}
            type="text"
            className="sched-input sched-mono-input"
            data-sched-field="cron"
            maxLength={MAX_CRON_LENGTH}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            placeholder="0 8-20/4 * * *"
            value={draft.cron}
            disabled={disabled}
            aria-invalid={Boolean(cronError) || undefined}
            aria-describedby={cronError ? `${cronHintId} ${cronErrId}` : cronHintId}
            onBlur={() => markTouched('cron')}
            onChange={(e) => {
              onClearValidation();
              onChangeDraft((prev) => ({ ...prev, cron: e.target.value }));
            }}
          />
          <p id={cronHintId} className="sched-hint">
            {t('分 时 日 月 周。可用 * , - / 和英文月、星期缩写，如 0 9 * * MON-FRI。', 'Minute, hour, day, month, weekday. Use * , - / and three-letter names, e.g. 0 9 * * MON-FRI.')}
          </p>
          {cronError ? (
            <p id={cronErrId} className="sched-error" role="alert">{cronError}</p>
          ) : null}

          <div className="sched-row">
            <label className="sched-row-label" htmlFor={calFilterId}>{t('法定日历筛选', 'Calendar filter')}</label>
            <div className="sched-control-pair">
              <select
                id={calFilterId}
                className="sched-select"
                value={draft.calendarFilter}
                disabled={disabled}
                onChange={(e) => {
                  onClearValidation();
                  onChangeDraft((prev) => ({
                    ...prev,
                    calendarFilter: e.target.value as BotScheduleCalendarFilter,
                  }));
                }}
              >
                {SCHEDULE_CALENDAR_FILTER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>{t(opt.zh, opt.en)}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
      ) : null}

      {draft.repeat === 'interval' ? (
        <div className="sched-field-stack">
          <div className="sched-row">
            <label className="sched-row-label" htmlFor={intervalValueId}>{t('执行间隔', 'Repeat every')}</label>
            <div className="sched-control-pair">
              <input
                id={intervalValueId}
                type="number"
                inputMode="numeric"
                min={1}
                max={unitSpec.max}
                step={1}
                className="sched-input sched-interval-amount"
                data-sched-field="interval"
                value={intervalText}
                disabled={disabled}
                aria-invalid={Boolean(intervalError) || undefined}
                aria-describedby={intervalError ? `${intervalHintId} ${intervalErrId}` : intervalHintId}
                onBlur={() => markTouched('interval')}
                onChange={(e) => updateInterval(e.target.value, intervalUnit)}
              />
              <select
                id={intervalUnitId}
                className="sched-select sched-interval-unit"
                aria-label={t('间隔单位', 'Interval unit')}
                value={intervalUnit}
                disabled={disabled}
                onChange={(e) => {
                  markTouched('interval');
                  updateInterval(intervalText, e.target.value as ScheduleIntervalUnit);
                }}
              >
                {SCHEDULE_INTERVAL_UNITS.map((u) => (
                  <option key={u.value} value={u.value}>{t(u.zh, u.en)}</option>
                ))}
              </select>
            </div>
          </div>
          <p id={intervalHintId} className="sched-hint">
            {anchoredInterval
              ? t('未更改间隔时，预览按已有周期对齐；更改间隔后将在首个整周期重新触发。', 'Preview stays aligned to the existing cycle; changing the interval restarts on the next full cycle.')
              : t('支持 1 分钟至 365 天（1–525600 分钟）；创建或更改间隔后，将在首个整周期到达时触发。', 'Supports 1 minute to 365 days (1–525,600 minutes). Fires after the first full cycle.')}
          </p>
          {intervalError ? (
            <p id={intervalErrId} className="sched-error" role="alert">{intervalError}</p>
          ) : null}
        </div>
      ) : null}

      {!inlineError && (
        <div className={`sched-preview${preview.status === 'invalid' && !preview.emptyCron ? ' is-error' : ''}`} role="status">
          {preview.status === 'paused' ? (
            <span>{t('任务已暂停，不计划执行；恢复后会重新安排。', 'Schedule is paused and not scheduled. Resuming will recalculate upcoming runs.')}</span>
          ) : preview.status === 'waiting_clock' ? (
            <span>{t('等待目标设备提供时间与时区。', 'Waiting for target device clock and timezone.')}</span>
          ) : preview.status === 'invalid' ? (
            <span>{preview.message}</span>
          ) : (
            <>
              <div className="sched-preview-head">
                <span>
                  {preview.isOnce
                    ? t('预计执行', 'Next run')
                    : t(`未来 ${preview.formattedRuns.length} 次执行`, `Next ${preview.formattedRuns.length} runs`)}
                </span>
                <span className="sched-preview-tz">· {timeZone}</span>
              </div>
              <ol className="sched-preview-list">
                {preview.formattedRuns.map((item, idx) => (
                  <li key={`${preview.runs[idx]}-${idx}`}>{item}</li>
                ))}
              </ol>
              {preview.calendarNotice ? (
                <p className="sched-preview-notice">{preview.calendarNotice}</p>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export interface ScheduleExecutionOptionsProps {
  variant: 'desktop' | 'mobile';
  draft: BotScheduleDraft;
  disabled: boolean;
  showAndroidAlarm: boolean;
  exactAlarmGranted?: boolean | null;
  onChangeDraft: Dispatch<SetStateAction<BotScheduleDraft>>;
  onClearValidation: () => void;
}

export function ScheduleExecutionOptions({
  variant,
  draft,
  disabled,
  showAndroidAlarm,
  exactAlarmGranted = null,
  onChangeDraft,
  onClearValidation,
}: ScheduleExecutionOptionsProps) {
  const t = useText();
  const baseId = useId();
  const deliveryId = `${baseId}-delivery`;
  const missedId = `${baseId}-missed`;
  const canVibrate = draft.delivery === 'always';
  const deliveryOption =
    SCHEDULE_DELIVERY_OPTIONS.find((item) => item.value === draft.delivery) ?? SCHEDULE_DELIVERY_OPTIONS[0];
  const missedOption =
    SCHEDULE_MISSED_POLICY_OPTIONS.find((item) => item.value === draft.missedPolicy) ??
    SCHEDULE_MISSED_POLICY_OPTIONS[0];

  const androidControls = showAndroidAlarm ? (
    <div className="sched-field-stack">
      <div className="sched-switch-row">
        <span className="sched-row-label">{t('使用 Android 系统闹钟', 'Use Android alarm clock')}</span>
        <Switch
          checked={draft.alarmMode === 'alarmClock'}
          aria-label={t('使用 Android 系统闹钟', 'Use Android alarm clock')}
          disabled={disabled}
          onCheckedChange={(checked) => {
            onClearValidation();
            onChangeDraft((prev) => ({
              ...prev,
              alarmMode: checked ? 'alarmClock' : 'exact',
            }));
          }}
        />
      </div>
      <p className="sched-hint">
        {t('通过 Android 系统闹钟接口提升按时唤醒可靠性，不保证播放响铃。', 'Uses Android’s alarm clock API for more reliable wake-ups; does not promise audible ringing.')}
      </p>

      <div className="sched-switch-row">
        <span className="sched-row-label">{t('任务完成时震动（设备支持时）', 'Vibrate when finished (if supported)')}</span>
        <Switch
          checked={canVibrate && draft.vibrate}
          aria-label={t('任务完成时震动（设备支持时）', 'Vibrate when finished (if supported)')}
          disabled={disabled || !canVibrate}
          onCheckedChange={(checked) => {
            onClearValidation();
            onChangeDraft((prev) => ({ ...prev, vibrate: checked }));
          }}
        />
      </div>
      {!canVibrate ? (
        <p className="sched-hint">
          {t('仅选择「每次汇报」时可开启完成震动。', 'Completion vibration is available only with “Always report”.')}
        </p>
      ) : null}
    </div>
  ) : null;

  const exactAlarmWarning =
    showAndroidAlarm && exactAlarmGranted === false ? (
      <InlineBanner
        tone="attention"
        compact
        title={t('目标设备未开启精确闹钟权限，任务可能无法按时唤醒。', 'Exact alarm permission is off on the target device. The schedule may not wake it on time.')}
      />
    ) : null;

  return (
    <div className={`sched-editor sched-options-stack is-${variant}`}>
      <div className="sched-field-stack">
        <div className="sched-row">
          <label className="sched-row-label" htmlFor={deliveryId}>{t('汇报方式', 'Delivery')}</label>
          <div className="sched-control-pair">
            <select
              id={deliveryId}
              className="sched-select"
              value={draft.delivery}
              disabled={disabled}
              onChange={(e) => {
                const delivery = e.target.value as BotScheduleDelivery;
                onClearValidation();
                onChangeDraft((prev) => ({ ...prev, delivery }));
              }}
            >
              {SCHEDULE_DELIVERY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{t(opt.zh, opt.en)}</option>
              ))}
            </select>
          </div>
        </div>
        <p className="sched-hint">{t(deliveryOption.descZh, deliveryOption.descEn)}</p>
      </div>

      <div className="sched-field-stack">
        <div className="sched-row">
          <label className="sched-row-label" htmlFor={missedId}>{t('离线错过策略', 'If missed while offline')}</label>
          <div className="sched-control-pair">
            <select
              id={missedId}
              className="sched-select"
              value={draft.missedPolicy}
              disabled={disabled}
              onChange={(e) => {
                onClearValidation();
                onChangeDraft((prev) => ({
                  ...prev,
                  missedPolicy: e.target.value as BotScheduleMissedPolicy,
                }));
              }}
            >
              {SCHEDULE_MISSED_POLICY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{t(opt.zh, opt.en)}</option>
              ))}
            </select>
          </div>
        </div>
        <p className="sched-hint">{t(missedOption.descZh, missedOption.descEn)}</p>
      </div>

      {showAndroidAlarm ? (
        variant === 'desktop' ? (
          <details className="sched-disclosure">
            <summary>
              <ChevronRight size={15} className="sched-disclosure-chevron" aria-hidden="true" />
              <span>
                {t('Android 唤醒选项', 'Android wake-up options')}
                {draft.alarmMode === 'alarmClock' ? t(' · 系统闹钟', ' · Alarm clock') : null}
              </span>
            </summary>
            <div className="sched-disclosure-body">{androidControls}</div>
          </details>
        ) : (
          <>
            <div className="sched-divider" aria-hidden="true" />
            {androidControls}
          </>
        )
      ) : null}

      {exactAlarmWarning}
    </div>
  );
}
