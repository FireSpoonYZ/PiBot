const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export interface FormattedTurnTimestamp {
  display: string;
  full: string;
}

/**
 * Format a full locale-aware 24-hour timestamp for tooltips and accessible titles.
 * Returns `''` gracefully when `date` is invalid.
 */
export function formatFullTurnTimestamp(date: Date): string {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    return '';
  }
  return dateTimeFormat.format(date);
}

/**
 * Smart relative turn timestamp:
 * - Today: `HH:mm`
 * - Yesterday: `昨天 HH:mm` / `Yesterday HH:mm`
 * - Same calendar year: `MM/DD HH:mm`
 * - Older: `YYYY/MM/DD HH:mm`
 * - Invalid date: `{ display: '', full: '' }`
 */
export function formatSmartTurnTimestamp(
  date: Date,
  t: (zh: string, en: string) => string,
  now: Date = new Date(),
): FormattedTurnTimestamp {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    return { display: '', full: '' };
  }

  const y = date.getFullYear();
  const m = pad2(date.getMonth() + 1);
  const d = pad2(date.getDate());
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const full = formatFullTurnTimestamp(date);

  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    return { display: `${y}/${m}/${d} ${hhmm}`, full };
  }

  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const dateUtc = Date.UTC(y, date.getMonth(), date.getDate());
  const dayDiff = Math.round((todayUtc - dateUtc) / 86_400_000);

  if (dayDiff === 0) {
    return { display: hhmm, full };
  }
  if (dayDiff === 1) {
    return { display: t(`昨天 ${hhmm}`, `Yesterday ${hhmm}`), full };
  }
  if (y === now.getFullYear()) {
    return { display: `${m}/${d} ${hhmm}`, full };
  }
  return { display: `${y}/${m}/${d} ${hhmm}`, full };
}
