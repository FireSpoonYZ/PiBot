import type * as Host from '../../../host-core/index.js';

export type {
  TaskAdoption,
  TaskBotRef,
  TaskLogEntry,
  TaskOrigin,
  TaskStatus,
  TaskStepStatus,
} from '../../../host-core/index.js';

export interface TaskPendingPrompt extends Host.TaskPendingPrompt {
  stepId?: string | null;
}

export type TaskStep = Omit<
  Host.TaskStep,
  'previousResultSummary' | 'executionRevision' | 'claimedExecutionRevision'
>;

export interface GlobalTask extends Host.GlobalTask {
  pendingPrompt: TaskPendingPrompt | null;
  steps: TaskStep[];
}

type HostTaskAction<Action extends Host.TaskActionInput['action']> =
  Extract<Host.TaskActionInput, { action: Action }>;
type HostStepPatch = NonNullable<HostTaskAction<'update'>['stepPatches']>[number];

/** Keyset pagination cursor matching Center ordering (updatedAt DESC, id DESC). */
export type TaskListCursor = NonNullable<HostTaskAction<'list'>['cursor']>;

// Only expose actions and revision fields supported by the UI.
export type TaskActionInput =
  | HostTaskAction<'list' | 'get' | 'create' | 'confirm_plan' | 'answer_prompt' | 'resolve_adoption_scope'>
  | (Omit<HostTaskAction<'update'>, 'stepPatches'> & {
      stepPatches?: Omit<HostStepPatch, 'expectedExecutionRevision'>[];
    })
  | Omit<HostTaskAction<'dismiss_adoption'>, 'expectedRevision'>
  | Omit<HostTaskAction<'delete'>, 'expectedRevision'>;

export interface TaskBotOption {
  deviceId: string;
  botId: string;
  name: string;
  description?: string;
  online?: boolean;
  avatar?: unknown;
  isPrimary?: boolean;
}

export function getStepStatusInfo(
  task: GlobalTask,
  step: TaskStep,
  t: (zh: string, en: string) => string = zh => zh,
): { label: string; cls: string } {
  if (step.status === 'done') return { label: t('已完成', 'Done'), cls: 'is-done' };
  if (step.status === 'cancelled') return { label: t('已取消', 'Cancelled'), cls: 'is-cancelled' };
  if (!step.botId || step.status === 'unassigned') return { label: t('待接手', 'Unassigned'), cls: 'is-unassigned' };
  if (task.pendingPrompt?.kind === 'plan') return { label: t('待确认', 'Pending'), cls: 'is-waiting' };
  if (step.status === 'waiting') return { label: t('待你回应', 'Awaiting reply'), cls: 'is-waiting' };
  if (step.status === 'blocked') return { label: t('受阻', 'Blocked'), cls: 'is-blocked' };
  if (step.status === 'working') return { label: t('进行中', 'In progress'), cls: 'is-working' };
  return { label: t('待开始', 'To do'), cls: 'is-todo' };
}

export function stepCounts(task: GlobalTask): { done: number; total: number } {
  let total = 0;
  let done = 0;
  for (const step of task.steps) {
    if (step.status === 'cancelled') continue;
    total += 1;
    if (step.status === 'done') done += 1;
  }
  return { done, total };
}

export function formatTaskSummary(
  task: GlobalTask,
  t: (zh: string, en: string) => string = zh => zh,
): string {
  const raw = String(task.summary || '').replace(/^已完成\s*\d+\s*\/\s*\d+\s*·\s*/, ''); // i18n-ok
  if (task.status === 'triaging') return raw;
  const counts = stepCounts(task);
  if (task.status === 'done') {
    const countPart = counts.total > 1 ? ` ${counts.done}/${counts.total}` : '';
    return `${t('已完成', 'Done')}${countPart}${raw ? ` · ${raw}` : ''}`;
  }
  if (task.pendingPrompt?.kind === 'plan' && counts.done === 0) {
    return raw;
  }
  if (counts.total > 1) {
    return `${t('已完成', 'Done')} ${counts.done}/${counts.total}${raw ? ` · ${raw}` : ''}`;
  }
  return raw;
}

export interface TaskStatusInfo {
  label: string;
  cls: 'is-triaging' | 'is-waiting' | 'is-unassigned' | 'is-working' | 'is-done';
  spinning?: boolean;
}

export function isTaskWaitingForUser(task: GlobalTask): boolean {
  if (task.status === 'done' || task.status === 'cancelled') return false;
  return task.status === 'waiting' || task.pendingPrompt != null || task.adoption?.phase === 'needs_scope';
}

export function getTaskStatusInfo(
  task: GlobalTask,
  t: (zh: string, en: string) => string = zh => zh,
): TaskStatusInfo {
  if (task.status === 'done') return { label: t('已完成', 'Done'), cls: 'is-done' };
  if (task.status === 'cancelled') return { label: t('已取消', 'Cancelled'), cls: 'is-done' };
  if (task.status === 'triaging') return { label: t('正在理清…', 'Triaging…'), cls: 'is-triaging', spinning: true };
  if (task.adoption?.phase === 'needs_scope') return { label: t('待你回应', 'Awaiting reply'), cls: 'is-waiting' };
  if (task.status === 'waiting' || task.pendingPrompt != null) {
    return {
      label: task.pendingPrompt?.kind === 'plan' ? t('待确认安排', 'Confirm plan') : t('待你回应', 'Awaiting reply'),
      cls: 'is-waiting',
    };
  }
  const hasCoordinator = Boolean(task.coordinatorDeviceId && task.coordinatorBotId);
  const hasWorkingStep = task.steps.some(step => step.status === 'working');
  if (!hasCoordinator && !hasWorkingStep) {
    return { label: t('待接手', 'Unassigned'), cls: 'is-unassigned' };
  }
  return { label: t('进行中', 'In progress'), cls: 'is-working' };
}

export function countWaitingTasks(tasks: GlobalTask[]): number {
  let count = 0;
  for (const task of tasks) {
    if (isTaskWaitingForUser(task)) count += 1;
  }
  return count;
}

export function botTasksFor(tasks: GlobalTask[], botDeviceId: string, botId: string): GlobalTask[] {
  return tasks.filter(task => {
    if (task.status === 'cancelled') return false;
    if (task.botRefs.some(ref => ref.deviceId === botDeviceId && ref.botId === botId)) return true;
    if (task.coordinatorDeviceId === botDeviceId && task.coordinatorBotId === botId) return true;
    if (task.pendingPrompt && task.pendingPrompt.deviceId === botDeviceId && task.pendingPrompt.botId === botId) return true;
    return task.steps.some(step => step.status !== 'cancelled' && step.deviceId === botDeviceId && step.botId === botId);
  });
}

export function isTaskWaitingForBot(task: GlobalTask, botDeviceId: string, botId: string): boolean {
  if (task.status === 'done' || task.status === 'cancelled') return false;
  if (!task.pendingPrompt) return false;
  if (task.pendingPrompt.deviceId === botDeviceId && task.pendingPrompt.botId === botId) {
    return true;
  }
  return (
    task.pendingPrompt.kind === 'plan' &&
    task.coordinatorDeviceId === botDeviceId &&
    task.coordinatorBotId === botId
  );
}

export interface BotChatTaskContextInput {
  tasks: GlobalTask[];
  botDeviceId: string;
  botId: string;
  jumpedTaskId: string | null;
  jumpedStepId: string | null;
  waitingOffset?: number;
}

export interface BotChatTaskContextResult {
  waitingTasks: GlobalTask[];
  waitingIndex: number;
  linkedTask: GlobalTask | null;
  focusedStep: TaskStep | null;
  promptTask: GlobalTask | null;
  showQuoteStrip: boolean;
  taskPrefix: string;
}

export function resolveBotChatTaskContext({
  tasks,
  botDeviceId,
  botId,
  jumpedTaskId,
  jumpedStepId,
  waitingOffset = 0,
}: BotChatTaskContextInput): BotChatTaskContextResult {
  const waitingTasks = botTasksFor(tasks, botDeviceId, botId).filter(t =>
    isTaskWaitingForBot(t, botDeviceId, botId),
  );
  const waitingIndex =
    waitingTasks.length > 0
      ? ((waitingOffset % waitingTasks.length) + waitingTasks.length) % waitingTasks.length
      : 0;

  const rawJumpedTask = jumpedTaskId ? (tasks.find(t => t.id === jumpedTaskId) ?? null) : null;
  const isJumpedTaskEnded =
    rawJumpedTask != null && (rawJumpedTask.status === 'done' || rawJumpedTask.status === 'cancelled');
  const activeJumpedTask = rawJumpedTask && !isJumpedTaskEnded ? rawJumpedTask : null;

  let linkedTask: GlobalTask | null = null;
  if (activeJumpedTask) {
    linkedTask = activeJumpedTask;
  } else if (jumpedTaskId && !rawJumpedTask) {
    linkedTask = null;
  } else if (waitingTasks.length > 0) {
    linkedTask = waitingTasks[waitingIndex];
  }

  const promptTask =
    linkedTask && isTaskWaitingForBot(linkedTask, botDeviceId, botId) ? linkedTask : null;

  let focusedStep: TaskStep | null = null;
  if (linkedTask && activeJumpedTask?.id === linkedTask.id && jumpedStepId) {
    focusedStep =
      linkedTask.steps.find(s => s.id === jumpedStepId && s.status !== 'cancelled') ?? null;
  } else if (promptTask?.pendingPrompt?.stepId) {
    focusedStep =
      promptTask.steps.find(
        s => s.id === promptTask.pendingPrompt?.stepId && s.status !== 'cancelled',
      ) ?? null;
  }

  const showQuoteStrip = Boolean(activeJumpedTask && !promptTask);

  const taskPrefix = linkedTask
    ? focusedStep
      ? `[关联任务「${linkedTask.title}」(${linkedTask.id}) · 子项「${focusedStep.text}」(${focusedStep.id})]\n`
      : `[关联任务「${linkedTask.title}」(${linkedTask.id})]\n`
    : jumpedTaskId && !rawJumpedTask
      ? jumpedStepId
        ? `[关联任务(${jumpedTaskId}) · 子项(${jumpedStepId})]\n`
        : `[关联任务(${jumpedTaskId})]\n`
      : '';

  return {
    waitingTasks,
    waitingIndex,
    linkedTask,
    focusedStep,
    promptTask,
    showQuoteStrip,
    taskPrefix,
  };
}

function readTaskErrorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  const match = /^([A-Z][A-Z0-9_]{1,63})(?:\b|:)/.exec(msg.trim());
  return match ? match[1] : null;
}

export function isTaskNotFoundError(error: unknown): boolean {
  return readTaskErrorCode(error) === 'TASK_NOT_FOUND';
}

export function isTaskRevisionConflictError(error: unknown): boolean {
  const code = readTaskErrorCode(error);
  return code === 'REQUEST_CONFLICT' || code === 'REVISION_CONFLICT';
}
