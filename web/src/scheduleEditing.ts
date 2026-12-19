import { ScheduleRule } from '../../host-core/schedule-calendar.js';
import type { BotScheduleDraft, BotScheduleTask } from './hub/shared.tsx';

type Detail = Omit<BotScheduleTask, 'nextRunAt' | 'prompt'> & { nextRunAt?: number; prompt: string };
export type ScheduleDeleteTarget = Pick<BotScheduleTask, 'id' | 'revision' | 'title'>;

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

export type ScheduleDraftValidationIssue = 'missing_text' | 'invalid_time' | 'missing_weekdays' | 'invalid_date' | 'missing_edit_baseline';

export function scheduleValidationMessage(issue: ScheduleDraftValidationIssue, t: (zh: string, en: string) => string) {
  switch (issue) {
    case 'missing_text': return t('请填写任务名称与执行指令', 'Please enter a task name and instructions');
    case 'invalid_time': return t('时间格式无效，请使用 HH:mm', 'Use HH:mm for the schedule time');
    case 'missing_weekdays': return t('请至少选择一个执行星期', 'Select at least one weekday');
    case 'invalid_date': return t('执行日期无效，请使用 YYYY-MM-DD', 'Use a valid YYYY-MM-DD date');
    case 'missing_edit_baseline': return t('编辑详情已失效，请重新打开任务', 'Reopen the schedule to edit the current version');
  }
}

export function parseScheduleTaskDetail(reply: unknown, expectedId: string): Detail | null {
  const task = (reply as { task?: Detail } | null)?.task;
  if (!task || !expectedId || task.id !== expectedId || !Number.isSafeInteger(task.revision) || task.revision < 1 ||
      typeof task.title !== 'string' || !task.title.trim() || typeof task.prompt !== 'string' || !task.prompt.trim()) return null;
  if (task.alarmMode !== undefined && task.alarmMode !== 'exact' && task.alarmMode !== 'alarmClock') return null;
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
  const days = Array.isArray(task.weekdays) && task.weekdays.length ? [...task.weekdays].sort((a, b) => a - b) : [task.weekday ?? 1];
  const draft = {
    id: task.id, revision: task.revision, enabled: task.enabled !== false,
    title: task.title, prompt: task.prompt, repeat: task.repeat, time: task.time, date: task.date,
    weekdays: days, monthDay: task.monthDay ?? 1, alarmMode: task.alarmMode ?? 'alarmClock',
    vibrate: task.vibrate === true,
  };
  return { draft, baseline: draft, customWeekdays: task.repeat === 'weekly' && !['1,2,3,4,5', '6,7'].includes(days.join(',')) };
}

export function createScheduleDeleteTarget(
  baseline: BotScheduleDraft | null | undefined,
  draft?: Pick<BotScheduleDraft, 'id' | 'revision'> | null,
): ScheduleDeleteTarget | null {
  if (!baseline?.id || typeof baseline.revision !== 'number' || !Number.isSafeInteger(baseline.revision) || baseline.revision < 1) {
    return null;
  }
  if (draft && (draft.id !== baseline.id || draft.revision !== baseline.revision)) return null;
  return { id: baseline.id, revision: baseline.revision, title: baseline.title };
}

export async function loadScheduleEditDetail(id: string, get: () => Promise<unknown>, current: () => boolean) {
  const reply = await get();
  if (!current()) return { status: 'stale' } as const;
  const detail = parseScheduleTaskDetail(reply, id);
  return detail ? { status: 'ok', detail, edit: createScheduleEditDraft(detail) } as const : { status: 'invalid' } as const;
}

export function scheduleRuleFields(draft: BotScheduleDraft) {
  return {
    repeat: draft.repeat, time: draft.time,
    ...(draft.repeat === 'once' && draft.date ? { date: draft.date } : {}),
    ...(draft.repeat === 'weekly' ? { weekdays: [...draft.weekdays].sort((a, b) => a - b) } : {}),
    ...(draft.repeat === 'monthly' ? { monthDay: Math.min(31, Math.max(1, Math.round(draft.monthDay))) } : {}),
  };
}

function editableFields(draft: BotScheduleDraft) {
  return { title: draft.title, prompt: draft.prompt, ...scheduleRuleFields(draft),
    alarmMode: draft.alarmMode, vibrate: draft.vibrate };
}

export function hasScheduleDraftChanges(draft: BotScheduleDraft, baseline: BotScheduleDraft) {
  return JSON.stringify(editableFields(draft)) !== JSON.stringify(editableFields(baseline));
}

type SaveResult = { ok: false; issue: ScheduleDraftValidationIssue } | { ok: true; input: Record<string, unknown> | null };
export function buildScheduleSaveAction(mode: 'new' | 'edit', draft: BotScheduleDraft, baseline: BotScheduleDraft | null): SaveResult {
  const fields = editableFields(draft);
  if (!draft.title.trim() || !draft.prompt.trim()) return { ok: false, issue: 'missing_text' };
  if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(draft.time)) return { ok: false, issue: 'invalid_time' };
  if (draft.repeat === 'weekly' && !draft.weekdays.length) return { ok: false, issue: 'missing_weekdays' };
  try { ScheduleRule.fromJson(fields); } catch { return { ok: false, issue: 'invalid_date' }; }
  if (mode === 'new') {
    return { ok: true, input: { action: 'create', ...fields, title: draft.title.trim(), prompt: draft.prompt.trim() } };
  }
  if (!baseline?.id || !Number.isSafeInteger(baseline.revision) || baseline.revision! < 1 ||
      draft.id !== baseline.id || draft.revision !== baseline.revision) return { ok: false, issue: 'missing_edit_baseline' };
  const previous = editableFields(baseline);
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
    const value = fields[key];
    if (key === 'title' || key === 'prompt') {
      // Preserve untouched legacy text, including its original surrounding whitespace.
      if (draft[key] !== baseline[key] && draft[key].trim() !== baseline[key]) patch[key] = draft[key].trim();
    } else if (Array.isArray(value) ? value.join(',') !== previous.weekdays?.join(',') : value !== previous[key]) {
      patch[key] = value;
    }
  }
  if (draft.repeat === 'once' && previous.date && !fields.date) patch.date = null;
  return { ok: true, input: Object.keys(patch).length ? { action: 'update', id: baseline.id, revision: baseline.revision, ...patch } : null };
}
