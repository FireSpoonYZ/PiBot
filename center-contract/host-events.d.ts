// Types for center-contract/host-events.js (Center `/api/host/events` named events).

export const CENTER_HOST_EVENTS_PROTOCOL: 1;
export const CENTER_HOST_CAPABILITIES_EVENT: 'capabilities';
export const CENTER_TASKS_CHANGED_EVENT: 'tasks-changed';
export const CENTER_BOT_DIRECTORY_CHANGED_EVENT: 'bot-directory-changed';
export const CENTER_TASK_CHANGES_PATH: '/api/host/tasks/changes';
export const CENTER_HOST_ADVERTISED_EVENTS: readonly string[];

export interface CenterHostCapabilities {
  protocol: number;
  events: string[];
}

export interface TaskChangeCursor {
  epoch: string;
  seq: number;
}

export interface TaskChangesResult<Task extends { id: string } = { id: string } & Record<string, unknown>> extends TaskChangeCursor {
  /** True when the caller must reload through the paginated task list. */
  reset: boolean;
  /** Current state of every task changed after the requested cursor (any status). */
  tasks: Task[];
  /** Tasks deleted after the requested cursor. */
  removedIds: string[];
}

export function isKnownCenterChangeEvent(name: unknown): name is string;
export function normalizeBotLastReply(raw: unknown): import('./index.js').BotLastReply | null;
export function parseCenterHostCapabilities(raw: unknown): CenterHostCapabilities | null;
export function parseTaskChangeCursor(raw: unknown): TaskChangeCursor | null;
export function taskChangeCursorCovers(cursor: TaskChangeCursor | null | undefined, hint: TaskChangeCursor | null | undefined): boolean;
export function normalizeTaskChangesResult(raw: unknown): TaskChangesResult | null;
