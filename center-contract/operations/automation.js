import { WEBHOOK_NAME_MAX, WEBHOOK_INSTRUCTION_MAX } from '../webhookFields.js';
import { readOperation, writeOperation, destructiveOperation } from './schema.js';
import { googleRuleOperations } from './google-rules.js';

const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const TIME_PATTERN = '^([01][0-9]|2[0-3]):[0-5][0-9]$';
const DATE_PATTERN = '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$';
const SKILL_NAME_PATTERN = '^[a-z0-9][a-z0-9-]{0,63}$';
const WEBHOOK_ID_PATTERN = '^[A-Za-z0-9_-]{1,128}$';

export const SCHEDULE_REPEATS = Object.freeze([
  'once',
  'daily',
  'weekly',
  'monthly',
  'statutoryWorkday',
  'statutoryHoliday',
  'cron',
  'interval',
]);

export const SCHEDULE_MULTI_TIME_REPEATS = Object.freeze([
  'daily',
  'weekly',
  'monthly',
  'statutoryWorkday',
  'statutoryHoliday',
]);

export const SCHEDULE_CALENDAR_FILTERS = Object.freeze([
  'all',
  'statutoryWorkday',
  'statutoryHoliday',
]);

export const SCHEDULE_DELIVERIES = Object.freeze([
  'always',
  'onChange',
  'silent',
]);

export const SCHEDULE_MISSED_POLICIES = Object.freeze([
  'skip',
  'once',
]);

export const SCHEDULE_ALARM_MODES = Object.freeze([
  'exact',
  'alarmClock',
]);

export const SCHEDULE_INTERVAL_MIN = 1;
export const SCHEDULE_INTERVAL_MAX = 525600;
export const SCHEDULE_TIMES_MAX = 24;
export const SCHEDULE_CRON_MAX_LEN = 256;

export const SCHEDULE_MUTABLE_KEYS = Object.freeze([
  'title',
  'prompt',
  'skills',
  'repeat',
  'time',
  'times',
  'date',
  'weekday',
  'weekdays',
  'monthDay',
  'cron',
  'calendarFilter',
  'intervalMinutes',
  'delivery',
  'missedPolicy',
  'alarmMode',
  'vibrate',
]);

const TASK_STATUSES = ['triaging', 'working', 'waiting', 'done', 'cancelled'];
const TASK_LIST_STATUSES = ['all', 'active', 'triaging', 'working', 'waiting', 'done', 'cancelled'];
const TASK_STEP_STATUSES = ['unassigned', 'todo', 'working', 'waiting', 'blocked', 'done', 'cancelled'];
const TASK_ADOPTION_PHASES = ['recorded', 'adjusting', 'needs_scope', 'adopted'];

export const SCHEDULE_TARGET_PROPERTIES = Object.freeze({
  deviceId: {
    type: 'string',
    minLength: 1,
    maxLength: 128,
    description: 'Target Host device ID. Optional for bot actor (defaults to caller device); required for OAuth callers.',
  },
  botId: {
    type: 'string',
    minLength: 1,
    maxLength: 128,
    description: 'Target Bot ID. Optional for bot actor targeting its own device (defaults to caller bot); required for OAuth callers or cross-device calls.',
  },
});

export const SCHEDULE_UPDATE_DATE_PROPERTY = Object.freeze({
  anyOf: [
    { type: 'string', pattern: DATE_PATTERN },
    { type: 'null' },
  ],
  description: 'Optional YYYY-MM-DD local date in the target Host time zone for repeat="once" tasks, or null on update to clear the specified date.',
});

export const SCHEDULE_MUTABLE_PROPERTIES = Object.freeze({
  title: {
    type: 'string',
    minLength: 1,
    maxLength: 80,
    description: 'Short display title of the scheduled task.',
  },
  prompt: {
    type: 'string',
    minLength: 1,
    maxLength: 8000,
    description: 'Prompt submitted to the target Bot primary conversation when triggered.',
  },
  skills: {
    type: 'array',
    items: { type: 'string', pattern: SKILL_NAME_PATTERN },
    uniqueItems: true,
    maxItems: 100,
    description: 'Explicit skill names to load before running the scheduled prompt.',
  },
  repeat: {
    type: 'string',
    enum: SCHEDULE_REPEATS,
    description: 'Recurrence mode: once (removed once triggered or skipped), daily/weekly/monthly/statutoryWorkday/statutoryHoliday (time or times), cron (5-field cron, optional calendarFilter), or interval (intervalMinutes).',
  },
  time: {
    type: 'string',
    pattern: TIME_PATTERN,
    description: 'Single wall-clock trigger time in 24-hour HH:mm format. Required for once; accepted (mutually exclusive with times) for daily/weekly/monthly/statutoryWorkday/statutoryHoliday; forbidden for cron/interval.',
  },
  times: {
    type: 'array',
    items: { type: 'string', pattern: TIME_PATTERN },
    minItems: 1,
    maxItems: SCHEDULE_TIMES_MAX,
    uniqueItems: true,
    description: '1..24 unique 24-hour HH:mm wall-clock trigger times. Accepted (mutually exclusive with time) for daily/weekly/monthly/statutoryWorkday/statutoryHoliday; forbidden for once/cron/interval.',
  },
  date: {
    type: 'string',
    pattern: DATE_PATTERN,
    description: 'Optional YYYY-MM-DD local date in the target Host time zone for repeat="once" tasks (past timestamps are rejected). Omit to schedule the next matching wall-clock time.',
  },
  weekday: {
    type: 'integer',
    minimum: 1,
    maximum: 7,
    description: 'ISO weekday (1=Monday .. 7=Sunday) for weekly recurrence.',
  },
  weekdays: {
    type: 'array',
    items: { type: 'integer', minimum: 1, maximum: 7 },
    minItems: 1,
    uniqueItems: true,
    maxItems: 7,
    description: 'Multiple ISO weekdays (1..7) for weekly recurrence.',
  },
  monthDay: {
    type: 'integer',
    minimum: 1,
    maximum: 31,
    description: 'Day of month (1..31) for monthly recurrence.',
  },
  cron: {
    type: 'string',
    minLength: 1,
    maxLength: SCHEDULE_CRON_MAX_LEN,
    description: 'Strict standard 5-field cron expression (digits, * , - / and three-letter month/weekday names, e.g. "0 8-20/4 * * *"). Required and only allowed when repeat="cron" (do not pass time/times). Cron matches wall-clock calendar fields, not arbitrary elapsed durations; use repeat="interval" for fixed elapsed intervals.',
  },
  calendarFilter: {
    type: 'string',
    enum: SCHEDULE_CALENDAR_FILTERS,
    description: 'Optional statutory calendar filter ("all", "statutoryWorkday", or "statutoryHoliday"); only allowed when repeat="cron".',
  },
  intervalMinutes: {
    type: 'integer',
    minimum: SCHEDULE_INTERVAL_MIN,
    maximum: SCHEDULE_INTERVAL_MAX,
    description: 'Fixed elapsed interval in minutes (1..525600), anchored from task creation or interval change. Required and only allowed when repeat="interval" (do not pass time/times).',
  },
  delivery: {
    type: 'string',
    enum: SCHEDULE_DELIVERIES,
    description: 'Optional delivery behavior: "always" (default), "onChange" (reply exact "(pass)" when nothing needs attention), or "silent" (hide successful background runs while still surfacing failures or pending confirmations).',
  },
  missedPolicy: {
    type: 'string',
    enum: SCHEDULE_MISSED_POLICIES,
    description: 'Optional offline missed-run policy: "skip" (default) or "once" (replay one catch-up run when the Host comes back online if missed while offline; disabled tasks never replay).',
  },
  alarmMode: {
    type: 'string',
    enum: SCHEDULE_ALARM_MODES,
    description: 'Independent Android alarm delivery mode ("alarmClock" default or "exact").',
  },
  vibrate: {
    type: 'boolean',
    description: 'Vibrate on Android after a completed run, only with delivery="always". Independent of alarmMode.',
  },
});

const SCHEDULE_ID_PROPERTY = Object.freeze({
  type: 'string',
  pattern: UUID_PATTERN,
  description: 'Canonical UUID of the scheduled task.',
});

const SCHEDULE_REVISION_PROPERTY = Object.freeze({
  type: 'integer',
  minimum: 1,
  description: 'Expected positive integer revision for strict CAS.',
});

const SCHEDULE_ENABLED_PROPERTY = Object.freeze({
  type: 'boolean',
  description: 'Enabled state (filter for list; target state for setEnabled).',
});

const SCHEDULE_CURSOR_PROPERTY = Object.freeze({
  anyOf: [
    { type: 'string', pattern: UUID_PATTERN },
    { type: 'null' },
  ],
  description: 'Optional pagination cursor (scheduled task UUID) from the previous response.',
});

const SCHEDULE_LIMIT_PROPERTY = Object.freeze({
  type: 'integer',
  minimum: 1,
  maximum: 50,
  description: 'Maximum number of scheduled tasks to return (1..50).',
});

export const SCHEDULE_TOOL_PROPERTIES = Object.freeze({
  action: {
    type: 'string',
    enum: ['list', 'get', 'create', 'update', 'delete', 'setEnabled'],
  },
  ...SCHEDULE_TARGET_PROPERTIES,
  ...SCHEDULE_MUTABLE_PROPERTIES,
  date: SCHEDULE_UPDATE_DATE_PROPERTY,
  id: SCHEDULE_ID_PROPERTY,
  revision: SCHEDULE_REVISION_PROPERTY,
  enabled: SCHEDULE_ENABLED_PROPERTY,
  cursor: SCHEDULE_CURSOR_PROPERTY,
  limit: SCHEDULE_LIMIT_PROPERTY,
});

const NULLABLE_ID_SCHEMA = {
  anyOf: [
    { type: 'string', minLength: 1, maxLength: 200 },
    { type: 'null' },
  ],
};

const TASK_STEP_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 200 },
    parentStepId: NULLABLE_ID_SCHEMA,
    afterStepId: NULLABLE_ID_SCHEMA,
    text: { type: 'string', minLength: 1, maxLength: 1000 },
    status: { type: 'string', enum: TASK_STEP_STATUSES },
    deviceId: NULLABLE_ID_SCHEMA,
    botId: NULLABLE_ID_SCHEMA,
    dependsOnStepIds: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 200 },
      maxItems: 64,
    },
    preserved: { type: 'boolean' },
    relationNote: { type: 'string', maxLength: 500 },
    resultSummary: { type: 'string', maxLength: 4000 },
  },
  required: ['text'],
  additionalProperties: false,
};

const TASK_STEP_PATCH_SCHEMA = {
  type: 'object',
  properties: {
    stepId: { type: 'string', minLength: 1, maxLength: 200 },
    expectedExecutionRevision: { type: 'integer', minimum: 1 },
    parentStepId: NULLABLE_ID_SCHEMA,
    text: { type: 'string', minLength: 1, maxLength: 1000 },
    status: { type: 'string', enum: TASK_STEP_STATUSES },
    deviceId: NULLABLE_ID_SCHEMA,
    botId: NULLABLE_ID_SCHEMA,
    dependsOnStepIds: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 200 },
      maxItems: 64,
    },
    preserved: { type: 'boolean' },
    relationNote: { type: 'string', maxLength: 500 },
    resultSummary: { type: 'string', maxLength: 4000 },
  },
  required: ['stepId'],
  additionalProperties: false,
};

const TASK_PENDING_PROMPT_SCHEMA = {
  type: 'object',
  description: 'Submit a plan confirmation or clarification question for the human user. Cannot be null and cannot clear or bypass an existing user prompt.',
  properties: {
    kind: { type: 'string', enum: ['plan', 'question'] },
    text: { type: 'string', minLength: 1, maxLength: 4000 },
    options: {
      type: 'array',
      items: { type: 'string', minLength: 1, maxLength: 300 },
      maxItems: 12,
    },
    stepId: NULLABLE_ID_SCHEMA,
    deviceId: { type: 'string', minLength: 1, maxLength: 200 },
    botId: { type: 'string', minLength: 1, maxLength: 200 },
  },
  required: ['kind', 'text'],
  additionalProperties: false,
};

const TASK_ADOPTION_SCHEMA = {
  type: 'object',
  description: 'Update requirement-change adoption metadata. Cannot clear or resolve an active needs_scope user confirmation.',
  properties: {
    phase: { type: 'string', enum: TASK_ADOPTION_PHASES },
    shortReceipt: { type: 'string', minLength: 1, maxLength: 500 },
    changeText: { type: 'string', minLength: 1, maxLength: 4000 },
    scopeDesc: { type: 'string', minLength: 1, maxLength: 1000 },
  },
  additionalProperties: false,
};

export const operations = [
  // ---- Host Scheduled Tasks (fixed Host RPC: scheduleTask) ----
  readOperation({
    name: 'automation_schedule_list',
    description: 'List scheduled task summaries (without full prompt text) for a target Bot on an online Host device via fixed scheduleTask RPC. Supports optional enabled filter and cursor/limit pagination; returns the target Host now (Unix ms) and timeZone.',
    properties: {
      ...SCHEDULE_TARGET_PROPERTIES,
      enabled: {
        type: 'boolean',
        description: 'Optional filter by enabled state (true for active schedules only, false for paused schedules only).',
      },
      cursor: SCHEDULE_CURSOR_PROPERTY,
      limit: SCHEDULE_LIMIT_PROPERTY,
    },
  }),

  readOperation({
    name: 'automation_schedule_get',
    description: 'Get full details (including full prompt, skills, schedule rule, delivery/missedPolicy, alarm settings, nextRunAt, and nextRuns preview array) of a single scheduled task by UUID for a target Bot on an online Host device via fixed scheduleTask RPC.',
    properties: {
      ...SCHEDULE_TARGET_PROPERTIES,
      id: {
        ...SCHEDULE_ID_PROPERTY,
        description: 'Canonical UUID of the scheduled task to inspect.',
      },
    },
    required: ['id'],
  }),

  writeOperation({
    name: 'automation_schedule_create',
    description: 'Create a new scheduled task for a target Bot on an online Host device via fixed scheduleTask RPC. The Host allocates task id and revision. Modes: once (time + optional date YYYY-MM-DD in target Host time zone; past timestamps rejected), daily/weekly/monthly/statutoryWorkday/statutoryHoliday (mutually exclusive time or times 1..24 unique HH:mm), cron (strict 5-field cron e.g. "0 8-20/4 * * *" + optional calendarFilter, no time/times; cron matches calendar fields, not arbitrary elapsed durations), interval (intervalMinutes 1..525600 from creation or interval change, no time/times). Optional delivery (always|onChange|silent), missedPolicy (skip|once; disabled tasks never replay), and independent alarmMode/vibrate. Receipt includes task.nextRunAt and task.nextRuns (up to 5 upcoming runs; 1 for once; empty when disabled).',
    properties: {
      ...SCHEDULE_TARGET_PROPERTIES,
      ...SCHEDULE_MUTABLE_PROPERTIES,
    },
    required: ['title', 'prompt', 'repeat'],
  }),

  writeOperation({
    name: 'automation_schedule_update',
    description: 'Update fields of an existing scheduled task on a Host device with strict revision CAS (fetch latest id and revision via automation_schedule_list first). Validates provided field formats immediately and performs final merged validation on the Host. Supports date=null to clear a one-shot task date; receipt includes updated task.nextRunAt and task.nextRuns.',
    properties: {
      ...SCHEDULE_TARGET_PROPERTIES,
      id: {
        ...SCHEDULE_ID_PROPERTY,
        description: 'Canonical UUID of the scheduled task to update.',
      },
      revision: SCHEDULE_REVISION_PROPERTY,
      ...SCHEDULE_MUTABLE_PROPERTIES,
      date: SCHEDULE_UPDATE_DATE_PROPERTY,
    },
    required: ['id', 'revision'],
  }),

  writeOperation({
    name: 'automation_schedule_set_enabled',
    description: 'Enable or disable an existing scheduled task on a Host device with strict revision CAS. Receipt includes updated task.nextRunAt and task.nextRuns (empty when disabled); disabled tasks never replay missed runs.',
    properties: {
      ...SCHEDULE_TARGET_PROPERTIES,
      id: SCHEDULE_ID_PROPERTY,
      revision: SCHEDULE_REVISION_PROPERTY,
      enabled: {
        type: 'boolean',
        description: 'Target enabled state.',
      },
    },
    required: ['id', 'revision', 'enabled'],
  }),

  destructiveOperation({
    name: 'automation_schedule_delete',
    description: 'Delete an existing scheduled task on a Host device with strict revision CAS.',
    properties: {
      ...SCHEDULE_TARGET_PROPERTIES,
      id: {
        ...SCHEDULE_ID_PROPERTY,
        description: 'Canonical UUID of the scheduled task to delete.',
      },
      revision: SCHEDULE_REVISION_PROPERTY,
    },
    required: ['id', 'revision'],
  }),

  // ---- Center Global Tasks (plan & state read/write; user approvals excluded) ----
  readOperation({
    name: 'automation_task_list',
    description: 'List Center global tasks with optional status, Bot filter, limit, and cursor pagination.',
    properties: {
      status: {
        type: 'string',
        enum: TASK_LIST_STATUSES,
        description: 'Optional status filter (all, active, triaging, working, waiting, done, cancelled).',
      },
      botDeviceId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Filter tasks associated with this device ID.',
      },
      botId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Filter tasks associated with this Bot ID.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        description: 'Maximum number of tasks to return (1..500).',
      },
      cursor: {
        anyOf: [
          {
            type: 'object',
            properties: {
              updatedAt: { type: 'number', minimum: 0 },
              id: { type: 'string', minLength: 1, maxLength: 200 },
            },
            required: ['updatedAt', 'id'],
            additionalProperties: false,
          },
          { type: 'null' },
        ],
        description: 'Pagination cursor from previous automation_task_list nextCursor.',
      },
    },
  }),

  readOperation({
    name: 'automation_task_get',
    description: 'Get full details, plan steps, pending prompt, adoption state, logs, and revision of a single Center global task.',
    properties: {
      taskId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Global task ID.',
      },
    },
    required: ['taskId'],
  }),

  writeOperation({
    name: 'automation_task_create',
    description: 'Create a Center global task. Bot actors execute with their real Bot identity; OAuth callers use non-interactive Center task creation.',
    properties: {
      title: {
        type: 'string',
        minLength: 1,
        maxLength: 300,
        description: 'Optional task title (derived from requirement when omitted).',
      },
      requirement: {
        type: 'string',
        minLength: 1,
        maxLength: 8000,
        description: 'Task requirement description.',
      },
      summary: {
        type: 'string',
        minLength: 1,
        maxLength: 4000,
        description: 'Optional initial status summary.',
      },
      coordinatorDeviceId: {
        ...NULLABLE_ID_SCHEMA,
        description: 'Optional coordinator device ID (must be paired with coordinatorBotId).',
      },
      coordinatorBotId: {
        ...NULLABLE_ID_SCHEMA,
        description: 'Optional coordinator Bot ID (set null to leave unassigned for dispatcher triage).',
      },
      directStart: {
        type: 'boolean',
        description: 'When true and a non-dispatcher coordinator is set without pendingPrompt, starts immediately in working status.',
      },
      status: {
        type: 'string',
        enum: ['triaging', 'working'],
        description: 'Optional initial task status (triaging or working; overridden to waiting when pendingPrompt is supplied).',
      },
      steps: {
        type: 'array',
        maxItems: 100,
        items: TASK_STEP_SCHEMA,
        description: 'Optional initial task plan steps.',
      },
      pendingPrompt: TASK_PENDING_PROMPT_SCHEMA,
    },
    required: ['requirement'],
  }),

  writeOperation({
    name: 'automation_task_assign',
    description: 'Assign or transfer the coordinator Bot of a Center global task with strict expectedRevision CAS. Respects pending user confirmation gates.',
    properties: {
      taskId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Global task ID.',
      },
      expectedRevision: {
        type: 'integer',
        minimum: 1,
        description: 'Expected task revision for strict CAS.',
      },
      coordinatorDeviceId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Target coordinator device ID.',
      },
      coordinatorBotId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Target coordinator Bot ID.',
      },
    },
    required: ['taskId', 'expectedRevision', 'coordinatorDeviceId', 'coordinatorBotId'],
  }),

  writeOperation({
    name: 'automation_task_update',
    description: 'Update plan steps, stepPatches, status, metadata, or submit a pendingPrompt on a Center global task with strict expectedRevision CAS. Enforces real Bot role permissions and never clears or bypasses pending user approvals (confirm_plan, answer_prompt, needs_scope).',
    properties: {
      taskId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Global task ID.',
      },
      expectedRevision: {
        type: 'integer',
        minimum: 1,
        description: 'Expected task revision for strict CAS.',
      },
      title: {
        type: 'string',
        minLength: 1,
        maxLength: 300,
        description: 'Updated task title (coordinator/OAuth only).',
      },
      requirement: {
        type: 'string',
        minLength: 1,
        maxLength: 8000,
        description: 'Updated task requirement (coordinator/OAuth only).',
      },
      summary: {
        type: 'string',
        minLength: 1,
        maxLength: 4000,
        description: 'Updated task summary (coordinator/OAuth only).',
      },
      status: {
        type: 'string',
        enum: TASK_STATUSES,
        description: 'Updated task status (cannot start or complete while user confirmation is pending).',
      },
      steps: {
        type: 'array',
        maxItems: 100,
        items: TASK_STEP_SCHEMA,
        description: 'Full replacement of task steps (completed steps are preserved automatically by Center).',
      },
      addSteps: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: TASK_STEP_SCHEMA,
        description: 'Append new steps to the task plan.',
      },
      stepPatches: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: TASK_STEP_PATCH_SCHEMA,
        description: 'Targeted patches to existing steps (worker Bots may only patch their own assigned steps).',
      },
      pendingPrompt: TASK_PENDING_PROMPT_SCHEMA,
      adoption: TASK_ADOPTION_SCHEMA,
      logText: {
        type: 'string',
        minLength: 1,
        maxLength: 500,
        description: 'Optional human-readable log note for this update.',
      },
    },
    required: ['taskId', 'expectedRevision'],
  }),

  destructiveOperation({
    name: 'automation_task_delete',
    description: 'Delete a Center global task with strict expectedRevision CAS (coordinator Bot or OAuth caller).',
    properties: {
      taskId: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Global task ID to delete.',
      },
      expectedRevision: {
        type: 'integer',
        minimum: 1,
        description: 'Expected task revision for strict CAS.',
      },
    },
    required: ['taskId', 'expectedRevision'],
  }),

  // ---- Center Webhooks (metadata/events read + non-secret update/delete) ----
  readOperation({
    name: 'automation_webhook_list',
    description: 'List configured Center webhook routes without exposing any Bearer tokens or token hashes.',
  }),

  readOperation({
    name: 'automation_webhook_events_list',
    description: 'List recent delivery events (up to 100, status and receipt metadata only; no raw payloads or tokens) for a Center webhook route.',
    properties: {
      id: {
        type: 'string',
        pattern: WEBHOOK_ID_PATTERN,
        description: 'Webhook route ID.',
      },
    },
    required: ['id'],
  }),

  writeOperation({
    name: 'automation_webhook_update',
    description: 'Update non-secret configuration (name, instruction, enabled, target deviceId/botId) of an existing Center webhook route. Never issues, exposes, or rotates Bearer tokens.',
    properties: {
      id: {
        type: 'string',
        pattern: WEBHOOK_ID_PATTERN,
        description: 'Webhook route ID.',
      },
      deviceId: {
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description: 'Updated target Host device ID.',
      },
      botId: {
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description: 'Updated target Bot ID.',
      },
      name: {
        type: 'string',
        minLength: 1,
        maxLength: WEBHOOK_NAME_MAX,
        description: 'Updated display name for the webhook route.',
      },
      instruction: {
        type: 'string',
        minLength: 1,
        maxLength: WEBHOOK_INSTRUCTION_MAX,
        description: 'Updated instruction delivered to the target Bot.',
      },
      enabled: {
        type: 'boolean',
        description: 'Enable or disable delivery (disabling cancels pending undelivered events).',
      },
    },
    required: ['id'],
  }),

  destructiveOperation({
    name: 'automation_webhook_delete',
    description: 'Delete an existing Center webhook route and cancel its pending undelivered events.',
    properties: {
      id: {
        type: 'string',
        pattern: WEBHOOK_ID_PATTERN,
        description: 'Webhook route ID to delete.',
      },
    },
    required: ['id'],
  }),

  // ---- Google Workspace Trigger Rules (authorized accounts; safe read/events/edit/remove) ----
  ...googleRuleOperations,
];
