// host-core/tool-presentation.js
// Tool presentation contract: the ONLY UI structure a tool may publish through
// result.details.presentation / api.details({presentation}). Supported kinds are
// whitelist-validated below; malformed values are dropped by the live projection.
//
// Pure module: no I/O, no Session/Runtime/storage. Shared by
// runtime-live-projection (trusted tool output -> bounded projection) and
// remote-live-protocol (untrusted wire -> strict validation). The five lanes
// therefore accept exactly one shape; tools cannot smuggle arbitrary details,
// arguments or credentials through this field.
//
// Durable 1.4 placement (verified in pi-durable/dist/harness): running calls
// keep details on the pi.live tool slot (cleared by finishSlot); settled
// model-issued calls keep details on the toolResult message in entry.model —
// entry.data only stores diagnostics. Abort/interrupt synthesize the result
// from the slot via fromSlot, preserving slot.details, so a cancelled tool
// still carries its last published presentation into history.

import { messageError } from './message-protocol.js';
import {
  CENTER_FILE_KINDS,
  CENTER_FILE_PREVIEW_KINDS,
  CENTER_FILE_PRESENTATION_KIND,
  isUuid,
  validateCenterFileName,
} from '../center-contract/files.js';
import {
  GOOGLE_APPROVAL_PRESENTATION_KIND,
  GOOGLE_PRODUCTS,
  GOOGLE_SERVICE_CHOICES,
  GOOGLE_SETUP_PRESENTATION_KIND,
} from '../center-contract/google-workspace.js';

const CENTER_FILE_KINDS_SET = new Set(CENTER_FILE_KINDS);
const CENTER_FILE_PREVIEW_KINDS_SET = new Set(CENTER_FILE_PREVIEW_KINDS);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MIME_MAX_UNITS = 255;
const MIME_CONTROL_RE = /[\x00-\x1f\x7f]/;

const INVALID_ARGUMENT = 'INVALID_ARGUMENT';

/** Hard ceiling for one presentation's strict whitelist JSON (UTF-8 bytes). */
export const TOOL_PRESENTATION_MAX_BYTES = 49152; // 48 KiB

export const TODO_MAX_TASKS = 100;
export const TODO_SUBJECT_MAX_UNITS = 200;

export const QUESTIONNAIRE_MAX_QUESTIONS = 4;
export const QUESTIONNAIRE_MAX_OPTIONS = 4;
export const QUESTIONNAIRE_HEADER_MAX_UNITS = 16;
export const QUESTIONNAIRE_OPTION_LABEL_MAX_UNITS = 60;
// rpiv-ask-user-question parity; not rendered live but kept consistent.
export const QUESTIONNAIRE_QUESTION_MAX_UNITS = 600;
export const QUESTIONNAIRE_OPTION_DESCRIPTION_MAX_UNITS = 600;
export const QUESTIONNAIRE_PREVIEW_MAX_UNITS = 4000;
// 与 answerQuestionnaire action 一致：问卷最多 4 题/4 选项，文本回答 2000。
export const QUESTIONNAIRE_MAX_ANSWERS = 4;
export const QUESTIONNAIRE_ANSWER_MAX_UNITS = 2000;
export const QUESTIONNAIRE_MAX_SELECTED = 4;
export const QUESTIONNAIRE_MAX_UNANSWERED = 4;

// 1 MiB is the existing id/text wire convention; requestId/installationId are
// asserted the same way as remote-control-protocol params.
const MAX_ID_BYTES = 1024;

const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed']);
const QUESTIONNAIRE_STATUSES = new Set(['pending', 'answered', 'cancelled']);
const VAULT_UNLOCK_STATUSES = new Set(['pending', 'unlocked', 'cancelled', 'interrupted']);
const GOOGLE_APPROVAL_STATUSES = new Set(['pending', 'submitting', 'approved', 'denied', 'cancelled', 'expired', 'error']);
const GOOGLE_APPROVAL_CHOICE_KEYS = new Set(['value', 'label']);
export const GOOGLE_APPROVAL_CHOICE_MAX_UNITS = 256;
const ANSWER_KINDS = new Set(['option', 'custom', 'multi']);
const TASK_STATUSES = new Set(['triaging', 'working', 'waiting', 'done', 'cancelled']);
const TASK_STEP_STATUSES = new Set(['unassigned', 'todo', 'working', 'waiting', 'blocked', 'done', 'cancelled']);
const TASK_PROMPT_KINDS = new Set(['plan', 'question']);

export const TASK_ID_MAX_UNITS = 128;
export const TASK_TITLE_MAX_UNITS = 300;
export const TASK_CARD_LABEL_MAX_UNITS = 120;
export const TASK_SUMMARY_MAX_UNITS = 500;
export const TASK_PROMPT_TEXT_MAX_UNITS = 1000;
export const TASK_PROMPT_MAX_OPTIONS = 8;
export const TASK_STEPS_PREVIEW_MAX = 20;
export const TASK_STEP_TEXT_MAX_UNITS = 300;
export const TASK_BOT_NAME_MAX_UNITS = 80;

const TOP_KEYS = {
  todo: new Set(['kind', 'version', 'installationId', 'tasks']),
  'vault-unlock': new Set([
    'kind', 'version', 'installationId', 'conversationId', 'requestId', 'mode', 'status',
    'source', 'serverUrl',
  ]),
  [GOOGLE_APPROVAL_PRESENTATION_KIND]: new Set([
    'kind', 'version', 'challengeId', 'status', 'account', 'product', 'toolName',
    'title', 'message', 'choices', 'selectedChoice', 'expiresAt',
  ]),
  questionnaire: new Set([
    'kind',
    'version',
    'installationId',
    'conversationId',
    'requestId',
    'status',
    'questions',
    'result',
  ]),
  task: new Set([
    'kind',
    'version',
    'installationId',
    'taskId',
    'title',
    'status',
    'cardLabel',
    'summary',
    'stepCount',
    'pendingPrompt',
    'stepsPreview',
  ]),
  [GOOGLE_SETUP_PRESENTATION_KIND]: new Set([
    'kind',
    'version',
    'installationId',
    'botId',
    'runId',
    'state',
    'step',
    'projectId',
    'services',
    'replaceClient',
  ]),
  'google-account-select': new Set([
    'kind',
    'version',
    'installationId',
    'requestId',
    'conversationId',
    'botId',
    'actionLabel',
    'toolName',
    'service',
    'reason',
    'accounts',
    'status',
    'selectedEmail',
  ]),
  'google-browser-takeover': new Set([
    'kind',
    'version',
    'installationId',
    'botId',
    'pageId',
    'phase',
    'reason',
    'url',
    'step',
    'canStreamInteract',
  ]),
  'google-readiness': new Set([
    'kind',
    'version',
    'installationId',
    'account',
    'service',
    'state',
    'detail',
    'enableUrl',
    'accounts',
  ]),
  [CENTER_FILE_PRESENTATION_KIND]: new Set([
    'kind',
    'version',
    'libraryId',
    'fileId',
    'name',
    'kindCategory',
    'mime',
    'sizeBytes',
    'sha256',
    'previewKind',
  ]),
};
const GOOGLE_ACCOUNT_OPTION_KEYS = new Set(['id', 'email', 'status']);
const GOOGLE_ACCOUNT_SELECT_STATUSES = new Set(['pending', 'selected', 'cancelled']);
const GOOGLE_SETUP_STATES = new Set(['running', 'done', 'cancelled', 'failed']);
const GOOGLE_SETUP_STEPS = new Set(['project', 'apis', 'auth_platform', 'client', 'connect']);
const GOOGLE_SETUP_SERVICES = new Set(GOOGLE_SERVICE_CHOICES);
const GOOGLE_READINESS_STATES = new Set([
  'ready',
  'needs-permission',
  'api-disabled',
  'blocked-by-admin',
  'invalid-client',
  'error',
  'unconfigured',
  'disconnected',
  'reconnect',
  'ambiguous-account',
]);
const TASK_STEP_COUNT_KEYS = new Set(['done', 'total']);
const TASK_PENDING_PROMPT_KEYS = new Set(['kind', 'botId', 'text', 'options']);
const TASK_STEP_PREVIEW_KEYS = new Set(['id', 'text', 'status', 'botName']);
const TODO_TASK_KEYS = new Set(['id', 'subject', 'status']);
const QUESTION_KEYS = new Set(['question', 'header', 'multiSelect', 'options']);
const OPTION_KEYS = new Set(['label', 'description', 'preview']);
const RESULT_KEYS = new Set(['answers', 'cancelled', 'globalNote', 'unanswered']);
const ANSWER_KEYS = new Set([
  'questionIndex',
  'question',
  'kind',
  'answer',
  'selected',
  'notes',
  'preview',
]);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownFields(value, allowed, onError) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) onError('unknown field: ' + key);
  }
}

function utf8Bytes(value) {
  return Buffer.byteLength(value, 'utf8');
}

function checkText(value, maxUnits, minLength, onError) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.length < minLength) {
    onError('must be a well-formed string');
  }
  if (value.length > maxUnits) onError('exceeds the length limit');
}

function checkId(value, onError) {
  if (
    typeof value !== 'string' ||
    !value.isWellFormed() ||
    value.trim() === '' ||
    utf8Bytes(value) > MAX_ID_BYTES
  ) {
    onError('must be a well-formed non-blank string of at most 1024 UTF-8 bytes');
  }
}

function checkTodo(task, onError) {
  if (!isPlainObject(task)) onError('todo task must be an object');
  rejectUnknownFields(task, TODO_TASK_KEYS, onError);
  if (!Number.isSafeInteger(task.id) || task.id < 0) onError('todo task id must be a nonnegative safe integer');
  checkText(task.subject, TODO_SUBJECT_MAX_UNITS, 1, onError);
  if (!TODO_STATUSES.has(task.status)) onError('todo task status must be pending, in_progress or completed');
}

function checkOption(option, onError) {
  if (!isPlainObject(option)) onError('option must be an object');
  rejectUnknownFields(option, OPTION_KEYS, onError);
  checkText(option.label, QUESTIONNAIRE_OPTION_LABEL_MAX_UNITS, 1, onError);
  if (option.description !== undefined) {
    checkText(option.description, QUESTIONNAIRE_OPTION_DESCRIPTION_MAX_UNITS, 0, onError);
  }
  if (option.preview !== undefined) checkText(option.preview, QUESTIONNAIRE_PREVIEW_MAX_UNITS, 0, onError);
}

function checkQuestion(question, onError) {
  if (!isPlainObject(question)) onError('question must be an object');
  rejectUnknownFields(question, QUESTION_KEYS, onError);
  checkText(question.question, QUESTIONNAIRE_QUESTION_MAX_UNITS, 1, onError);
  checkText(question.header, QUESTIONNAIRE_HEADER_MAX_UNITS, 1, onError);
  if (question.multiSelect !== undefined && typeof question.multiSelect !== 'boolean') {
    onError('question multiSelect must be a boolean');
  }
  if (!Array.isArray(question.options) || question.options.length < 2 || question.options.length > QUESTIONNAIRE_MAX_OPTIONS) {
    onError('question options must hold 2-4 items');
  }
  for (const option of question.options) checkOption(option, onError);
}

function checkAnswer(answer, onError) {
  if (!isPlainObject(answer)) onError('answer must be an object');
  rejectUnknownFields(answer, ANSWER_KEYS, onError);
  if (!Number.isSafeInteger(answer.questionIndex) || answer.questionIndex < 0) {
    onError('answer questionIndex must be a nonnegative safe integer');
  }
  checkText(answer.question, QUESTIONNAIRE_QUESTION_MAX_UNITS, 1, onError);
  if (!ANSWER_KINDS.has(answer.kind)) onError('answer kind must be option, custom or multi');
  // answer is required; null means the question was skipped, a string carries it.
  if (answer.answer === undefined) {
    onError('answer must carry an answer field');
  } else if (answer.answer !== null) {
    checkText(answer.answer, QUESTIONNAIRE_ANSWER_MAX_UNITS, 0, onError);
  }
  if (answer.selected !== undefined) {
    if (!Array.isArray(answer.selected) || answer.selected.length > QUESTIONNAIRE_MAX_SELECTED) {
      onError('answer selected must be an array of at most 4 items');
    } else {
      for (const item of answer.selected) checkText(item, QUESTIONNAIRE_OPTION_LABEL_MAX_UNITS, 1, onError);
    }
  }
  if (answer.notes !== undefined) checkText(answer.notes, QUESTIONNAIRE_ANSWER_MAX_UNITS, 0, onError);
  if (answer.preview !== undefined) checkText(answer.preview, QUESTIONNAIRE_PREVIEW_MAX_UNITS, 0, onError);
}

function checkResult(result, onError) {
  if (!isPlainObject(result)) onError('questionnaire result must be an object');
  rejectUnknownFields(result, RESULT_KEYS, onError);
  if (!Array.isArray(result.answers) || result.answers.length > QUESTIONNAIRE_MAX_ANSWERS) {
    onError('result answers must be an array of at most 4 items');
  }
  for (const answer of result.answers) checkAnswer(answer, onError);
  if (typeof result.cancelled !== 'boolean') onError('result cancelled must be a boolean');
  if (result.globalNote !== undefined) checkText(result.globalNote, QUESTIONNAIRE_ANSWER_MAX_UNITS, 0, onError);
  if (result.unanswered !== undefined) {
    if (!Array.isArray(result.unanswered) || result.unanswered.length > QUESTIONNAIRE_MAX_UNANSWERED) {
      onError('result unanswered must be an array of at most 4 items');
    } else {
      for (const index of result.unanswered) {
        if (!Number.isSafeInteger(index) || index < 0) onError('result unanswered items must be nonnegative safe integers');
      }
    }
  }
}

function checkTaskStepCount(stepCount, onError) {
  if (!isPlainObject(stepCount)) {
    onError('task stepCount must be an object');
    return;
  }
  rejectUnknownFields(stepCount, TASK_STEP_COUNT_KEYS, onError);
  if (!Number.isSafeInteger(stepCount.done) || stepCount.done < 0) {
    onError('task stepCount.done must be a nonnegative safe integer');
  }
  if (!Number.isSafeInteger(stepCount.total) || stepCount.total < 0) {
    onError('task stepCount.total must be a nonnegative safe integer');
  }
}

function checkTaskPendingPrompt(prompt, onError) {
  if (prompt === null) return;
  if (!isPlainObject(prompt)) {
    onError('task pendingPrompt must be null or an object');
    return;
  }
  rejectUnknownFields(prompt, TASK_PENDING_PROMPT_KEYS, onError);
  if (!TASK_PROMPT_KINDS.has(prompt.kind)) onError('task pendingPrompt.kind must be plan or question');
  checkId(prompt.botId, onError);
  checkText(prompt.text, TASK_PROMPT_TEXT_MAX_UNITS, 0, onError);
  if (prompt.options !== undefined) {
    if (!Array.isArray(prompt.options) || prompt.options.length > TASK_PROMPT_MAX_OPTIONS) {
      onError('task pendingPrompt.options must be an array of at most 8 items');
    } else {
      for (const opt of prompt.options) checkText(opt, 500, 0, onError);
    }
  }
}

function checkTaskStepPreview(step, onError) {
  if (!isPlainObject(step)) {
    onError('task stepsPreview item must be an object');
    return;
  }
  rejectUnknownFields(step, TASK_STEP_PREVIEW_KEYS, onError);
  checkText(step.id, TASK_ID_MAX_UNITS, 1, onError);
  if (typeof step.id === 'string' && step.id.trim() === '') onError('task stepsPreview step.id must be non-blank');
  checkText(step.text, TASK_STEP_TEXT_MAX_UNITS, 0, onError);
  if (!TASK_STEP_STATUSES.has(step.status)) onError('task stepsPreview step.status is invalid');
  if (step.botName !== undefined) checkText(step.botName, TASK_BOT_NAME_MAX_UNITS, 0, onError);
}

// kind/version gate first; the byte budget is enforced on the projected
// whitelist output, so unknown keys can never consume the budget.
/** 序列化 presentation 的 UTF-8 字节数；不可序列化返回 Infinity。 */
export function toolPresentationBytes(presentation) {
  try {
    return utf8Bytes(JSON.stringify(presentation));
  } catch {
    return Infinity;
  }
}

function checkPresentation(value, onError, { strict = true } = {}) {
  if (!isPlainObject(value)) onError('presentation must be an object');
  if (value.version !== 1) onError('presentation version must be 1');
  if (value.kind === 'todo') {
    rejectUnknownFields(value, TOP_KEYS.todo, onError);
    checkId(value.installationId, onError);
    if (!Array.isArray(value.tasks) || value.tasks.length > TODO_MAX_TASKS) {
      onError('todo tasks must be an array of at most 100 items');
    }
    for (const task of value.tasks) checkTodo(task, onError);
    return;
  }
  if (value.kind === 'questionnaire') {
    rejectUnknownFields(value, TOP_KEYS.questionnaire, onError);
    checkId(value.installationId, onError);
    checkId(value.requestId, onError);
    if (!Number.isSafeInteger(value.conversationId) || value.conversationId < 0) {
      onError('questionnaire conversationId must be a nonnegative safe integer');
    }
    if (!QUESTIONNAIRE_STATUSES.has(value.status)) {
      onError('questionnaire status must be pending, answered or cancelled');
    }
    if (!Array.isArray(value.questions) || value.questions.length < 1 || value.questions.length > QUESTIONNAIRE_MAX_QUESTIONS) {
      onError('questionnaire questions must hold 1-4 items');
    }
    for (const question of value.questions) checkQuestion(question, onError);
    if (value.result !== undefined) checkResult(value.result, onError);
    return;
  }
  if (value.kind === 'vault-unlock') {
    rejectUnknownFields(value, TOP_KEYS['vault-unlock'], onError);
    checkId(value.installationId, onError);
    checkId(value.requestId, onError);
    if (!Number.isSafeInteger(value.conversationId) || value.conversationId < 0) {
      onError('vault-unlock conversationId must be a nonnegative safe integer');
    }
    if (value.mode !== 'initialize' && value.mode !== 'unlock') {
      onError('vault-unlock mode must be initialize or unlock');
    }
    if (!VAULT_UNLOCK_STATUSES.has(value.status)) {
      onError('vault-unlock status must be pending, unlocked, cancelled or interrupted');
    }
    if (value.source !== undefined && value.source !== 'local' && value.source !== 'vaultwarden') {
      onError('vault-unlock source must be local or vaultwarden');
    }
    if (value.serverUrl !== undefined) checkText(value.serverUrl, 2048, 1, onError);
    return;
  }
  if (value.kind === GOOGLE_APPROVAL_PRESENTATION_KIND) {
    rejectUnknownFields(value, TOP_KEYS[GOOGLE_APPROVAL_PRESENTATION_KIND], onError);
    checkId(value.challengeId, onError);
    checkText(value.account, 320, 1, onError);
    checkText(value.toolName, 200, 1, onError);
    if (!GOOGLE_APPROVAL_STATUSES.has(value.status) || !GOOGLE_PRODUCTS.includes(value.product)) {
      onError('google-approval status or product is invalid');
    }
    if (value.status === 'pending') {
      checkText(value.title, 300, 1, onError);
      checkText(value.message, 4000, 0, onError);
      if (typeof value.expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value.expiresAt) ||
          !Number.isFinite(Date.parse(value.expiresAt))) onError('google-approval expiry must be an ISO UTC timestamp');
      if (!Array.isArray(value.choices) || value.choices.length < 1 || value.choices.length > 8) {
        onError('google-approval choices must hold 1-8 items');
      } else {
        const values = new Set();
        for (const choice of value.choices) {
          if (!isPlainObject(choice)) { onError('google-approval choice must be an object'); continue; }
          rejectUnknownFields(choice, GOOGLE_APPROVAL_CHOICE_KEYS, onError);
          checkText(choice.value, GOOGLE_APPROVAL_CHOICE_MAX_UNITS, 1, onError);
          checkText(choice.label, 300, 1, onError);
          if (typeof choice.value !== 'string' || choice.value.trim() === '' || values.has(choice.value)) {
            onError('google-approval choice values must be non-blank and unique');
          }
          values.add(choice.value);
        }
      }
      if (value.selectedChoice !== undefined) onError('pending google-approval cannot have a selected choice');
    } else {
      if (['title', 'message', 'choices', 'expiresAt'].some((key) => value[key] !== undefined)) {
        onError('only pending google-approval can include the approval form');
      }
      if (value.selectedChoice !== undefined) checkText(value.selectedChoice, GOOGLE_APPROVAL_CHOICE_MAX_UNITS, 1, onError);
    }
    return;
  }
  if (value.kind === 'task') {
    rejectUnknownFields(value, TOP_KEYS.task, onError);
    checkId(value.installationId, onError);
    checkText(value.taskId, TASK_ID_MAX_UNITS, 1, onError);
    if (typeof value.taskId === 'string' && value.taskId.trim() === '') onError('taskId must be non-blank');
    checkText(value.title, TASK_TITLE_MAX_UNITS, 0, onError);
    if (!TASK_STATUSES.has(value.status)) {
      onError('task status must be triaging, working, waiting, done or cancelled');
    }
    checkText(value.cardLabel, TASK_CARD_LABEL_MAX_UNITS, 0, onError);
    if (value.summary !== undefined) checkText(value.summary, TASK_SUMMARY_MAX_UNITS, 0, onError);
    checkTaskStepCount(value.stepCount, onError);
    if (value.pendingPrompt !== undefined) checkTaskPendingPrompt(value.pendingPrompt, onError);
    if (value.stepsPreview !== undefined) {
      if (!Array.isArray(value.stepsPreview) || value.stepsPreview.length > TASK_STEPS_PREVIEW_MAX) {
        onError('task stepsPreview must be an array of at most 20 items');
      } else {
        for (const step of value.stepsPreview) checkTaskStepPreview(step, onError);
      }
    }
    return;
  }
  if (value.kind === GOOGLE_SETUP_PRESENTATION_KIND) {
    if (strict) rejectUnknownFields(value, TOP_KEYS[GOOGLE_SETUP_PRESENTATION_KIND], onError);
    checkId(value.installationId, onError);
    if (value.botId !== undefined) checkId(value.botId, onError);
    if (value.runId !== undefined) checkId(value.runId, onError);
    if (value.state !== undefined && !GOOGLE_SETUP_STATES.has(value.state)) {
      onError('google-setup state must be running, done, cancelled or failed');
    }
    if (value.step !== undefined && !GOOGLE_SETUP_STEPS.has(value.step)) {
      onError('google-setup step must be project, apis, auth_platform, client or connect');
    }
    if (value.projectId !== undefined) {
      checkText(value.projectId, 128, 1, onError);
      if (typeof value.projectId === 'string' && value.projectId.trim() === '') {
        onError('google-setup projectId must be non-blank');
      }
    }
    if (value.services !== undefined) {
      if (!Array.isArray(value.services) || value.services.length > GOOGLE_SETUP_SERVICES.size) {
        onError('google-setup services must be an array of at most 4 unique items');
      } else {
        const seen = new Set();
        for (const service of value.services) {
          if (typeof service !== 'string' || !GOOGLE_SETUP_SERVICES.has(service) || seen.has(service)) {
            onError('google-setup services must contain unique gmail, calendar, files or contacts values');
          }
          seen.add(service);
        }
      }
    }
    if (value.replaceClient !== undefined && typeof value.replaceClient !== 'boolean') {
      onError('google-setup replaceClient must be a boolean');
    }
    return;
  }
  if (value.kind === 'google-account-select') {
    rejectUnknownFields(value, TOP_KEYS['google-account-select'], onError);
    checkId(value.installationId, onError);
    for (const key of ['requestId', 'botId', 'actionLabel', 'toolName', 'service', 'selectedEmail']) {
      if (value[key] !== undefined) checkText(value[key], 320, 1, onError);
    }
    if (value.reason !== undefined) checkText(value.reason, 500, 0, onError);
    if (value.conversationId !== undefined && (!Number.isSafeInteger(value.conversationId) || value.conversationId < 0)) {
      onError('google-account-select conversationId must be a nonnegative safe integer');
    }
    if (value.status !== undefined && !GOOGLE_ACCOUNT_SELECT_STATUSES.has(value.status)) {
      onError('google-account-select status must be pending, selected or cancelled');
    }
    if (value.accounts !== undefined) {
      if (!Array.isArray(value.accounts) || value.accounts.length > 16) {
        onError('google-account-select accounts must be an array of at most 16 items');
      }
      for (const acc of value.accounts) {
        if (!isPlainObject(acc)) onError('google-account-select account must be an object');
        rejectUnknownFields(acc, GOOGLE_ACCOUNT_OPTION_KEYS, onError);
        checkText(acc.email, 320, 1, onError);
        if (acc.id !== undefined) checkText(acc.id, 200, 1, onError);
        if (acc.status !== undefined && acc.status !== 'connected' && acc.status !== 'reconnect') {
          onError('google-account-select account status must be connected or reconnect');
        }
      }
    }
    return;
  }
  if (value.kind === 'google-browser-takeover') {
    rejectUnknownFields(value, TOP_KEYS['google-browser-takeover'], onError);
    checkId(value.installationId, onError);
    for (const key of ['botId', 'pageId', 'phase', 'step']) {
      if (value[key] !== undefined) checkText(value[key], 200, 1, onError);
    }
    if (value.reason !== undefined) checkText(value.reason, 500, 0, onError);
    if (value.url !== undefined) checkText(value.url, 2048, 0, onError);
    if (value.canStreamInteract !== undefined && typeof value.canStreamInteract !== 'boolean') {
      onError('google-browser-takeover canStreamInteract must be a boolean');
    }
    return;
  }
  if (value.kind === 'google-readiness') {
    rejectUnknownFields(value, TOP_KEYS['google-readiness'], onError);
    checkId(value.installationId, onError);
    for (const key of ['account', 'service']) {
      if (value[key] !== undefined) checkText(value[key], 320, 1, onError);
    }
    if (value.state !== undefined && !GOOGLE_READINESS_STATES.has(value.state)) {
      onError('google-readiness state is invalid');
    }
    if (value.detail !== undefined) checkText(value.detail, 500, 0, onError);
    if (value.enableUrl !== undefined) checkText(value.enableUrl, 2048, 1, onError);
    if (value.accounts !== undefined) {
      if (!Array.isArray(value.accounts) || value.accounts.length > 16) {
        onError('google-readiness accounts must be an array of at most 16 items');
      }
      for (const acc of value.accounts) checkText(acc, 320, 1, onError);
    }
    return;
  }
  if (value.kind === CENTER_FILE_PRESENTATION_KIND) {
    rejectUnknownFields(value, TOP_KEYS[CENTER_FILE_PRESENTATION_KIND], onError);
    if (!isUuid(value.libraryId)) onError('center-file-published libraryId must be a valid UUID');
    if (!isUuid(value.fileId)) onError('center-file-published fileId must be a valid UUID');
    try {
      validateCenterFileName(value.name);
    } catch {
      onError('center-file-published name must be a valid Center file name');
    }
    if (!CENTER_FILE_KINDS_SET.has(value.kindCategory)) {
      onError('center-file-published kindCategory is invalid');
    }
    checkText(value.mime, MIME_MAX_UNITS, 1, onError);
    if (typeof value.mime === 'string' && (value.mime.trim() === '' || MIME_CONTROL_RE.test(value.mime))) {
      onError('center-file-published mime must be a non-blank MIME type without control characters');
    }
    if (!Number.isSafeInteger(value.sizeBytes) || value.sizeBytes < 0) {
      onError('center-file-published sizeBytes must be a nonnegative safe integer');
    }
    if (typeof value.sha256 !== 'string' || !SHA256_HEX_RE.test(value.sha256)) {
      onError('center-file-published sha256 must be a lowercase 64-character hex SHA-256');
    }
    if (!CENTER_FILE_PREVIEW_KINDS_SET.has(value.previewKind)) {
      onError('center-file-published previewKind is invalid');
    }
    return;
  }
  onError('presentation kind must be todo, questionnaire, vault-unlock, task, google-* or center-file-published');
}

function buildPresentation(value) {
  if (value.kind === 'todo') {
    return {
      kind: 'todo',
      version: 1,
      installationId: value.installationId,
      tasks: value.tasks.map((task) => ({ id: task.id, subject: task.subject, status: task.status })),
    };
  }
  if (value.kind === 'vault-unlock') {
    const presentation = {
      kind: 'vault-unlock',
      version: 1,
      installationId: value.installationId,
      conversationId: value.conversationId,
      requestId: value.requestId,
      mode: value.mode,
      status: value.status,
    };
    if (value.source !== undefined) presentation.source = value.source;
    if (value.serverUrl !== undefined) presentation.serverUrl = value.serverUrl;
    return presentation;
  }
  if (value.kind === GOOGLE_APPROVAL_PRESENTATION_KIND) {
    const { kind, version, challengeId, status, account, product, toolName, title, message, choices, selectedChoice, expiresAt } = value;
    return {
      kind, version, challengeId, status, account, product, toolName,
      ...(status === 'pending' ? { title, message, choices: choices.map(({ value, label }) => ({ value, label })), expiresAt } : {}),
      ...(selectedChoice !== undefined ? { selectedChoice } : {}),
    };
  }
  if (value.kind === 'task') {
    const task = {
      kind: 'task',
      version: 1,
      installationId: value.installationId,
      taskId: value.taskId,
      title: value.title,
      status: value.status,
      cardLabel: value.cardLabel,
      stepCount: {
        done: value.stepCount.done,
        total: value.stepCount.total,
      },
    };
    if (value.summary !== undefined) task.summary = value.summary;
    if (value.pendingPrompt !== undefined) {
      if (value.pendingPrompt === null) {
        task.pendingPrompt = null;
      } else {
        const prompt = {
          kind: value.pendingPrompt.kind,
          botId: value.pendingPrompt.botId,
          text: value.pendingPrompt.text,
        };
        if (value.pendingPrompt.options !== undefined) {
          prompt.options = [...value.pendingPrompt.options];
        }
        task.pendingPrompt = prompt;
      }
    }
    if (value.stepsPreview !== undefined) {
      task.stepsPreview = value.stepsPreview.map((step) => {
        const preview = {
          id: step.id,
          text: step.text,
          status: step.status,
        };
        if (step.botName !== undefined) preview.botName = step.botName;
        return preview;
      });
    }
    return task;
  }
  if (value.kind === GOOGLE_SETUP_PRESENTATION_KIND) {
    const out = { kind: GOOGLE_SETUP_PRESENTATION_KIND, version: 1, installationId: value.installationId };
    for (const key of ['botId', 'runId', 'state', 'step', 'projectId', 'replaceClient']) {
      if (value[key] !== undefined) out[key] = value[key];
    }
    if (value.services !== undefined) out.services = [...value.services];
    return out;
  }
  if (value.kind === 'google-account-select') {
    const out = { kind: 'google-account-select', version: 1, installationId: value.installationId };
    for (const key of ['requestId', 'conversationId', 'botId', 'actionLabel', 'toolName', 'service', 'reason', 'status', 'selectedEmail']) {
      if (value[key] !== undefined) out[key] = value[key];
    }
    if (value.accounts !== undefined) {
      out.accounts = value.accounts.map((acc) => ({
        email: acc.email,
        ...(acc.id !== undefined ? { id: acc.id } : {}),
        ...(acc.status !== undefined ? { status: acc.status } : {}),
      }));
    }
    return out;
  }
  if (value.kind === 'google-browser-takeover') {
    const out = { kind: 'google-browser-takeover', version: 1, installationId: value.installationId };
    for (const key of ['botId', 'pageId', 'phase', 'reason', 'url', 'step', 'canStreamInteract']) {
      if (value[key] !== undefined) out[key] = value[key];
    }
    return out;
  }
  if (value.kind === 'google-readiness') {
    const out = { kind: 'google-readiness', version: 1, installationId: value.installationId };
    for (const key of ['account', 'service', 'state', 'detail', 'enableUrl']) {
      if (value[key] !== undefined) out[key] = value[key];
    }
    if (value.accounts !== undefined) out.accounts = [...value.accounts];
    return out;
  }
  if (value.kind === CENTER_FILE_PRESENTATION_KIND) {
    return {
      kind: CENTER_FILE_PRESENTATION_KIND,
      version: 1,
      libraryId: value.libraryId,
      fileId: value.fileId,
      name: validateCenterFileName(value.name),
      kindCategory: value.kindCategory,
      mime: value.mime,
      sizeBytes: value.sizeBytes,
      sha256: value.sha256,
      previewKind: value.previewKind,
    };
  }
  const questionnaire = {
    kind: 'questionnaire',
    version: 1,
    installationId: value.installationId,
    conversationId: value.conversationId,
    requestId: value.requestId,
    status: value.status,
    questions: value.questions.map((question) => {
      const projected = {
        question: question.question,
        header: question.header,
        options: question.options.map((option) => {
          const projectedOption = { label: option.label };
          if (option.description !== undefined) projectedOption.description = option.description;
          if (option.preview !== undefined) projectedOption.preview = option.preview;
          return projectedOption;
        }),
      };
      if (question.multiSelect !== undefined) projected.multiSelect = question.multiSelect;
      return projected;
    }),
  };
  if (value.result !== undefined) {
    const result = {
      answers: value.result.answers.map((answer) => {
        const projected = {
          questionIndex: answer.questionIndex,
          question: answer.question,
          kind: answer.kind,
          answer: answer.answer,
        };
        if (answer.selected !== undefined) projected.selected = [...answer.selected];
        if (answer.notes !== undefined) projected.notes = answer.notes;
        if (answer.preview !== undefined) projected.preview = answer.preview;
        return projected;
      }),
      cancelled: value.result.cancelled,
    };
    if (value.result.globalNote !== undefined) result.globalNote = value.result.globalNote;
    if (value.result.unanswered !== undefined) result.unanswered = [...value.result.unanswered];
    questionnaire.result = result;
  }
  return questionnaire;
}

/**
 * Extract the presentation a trusted tool published: the candidate is
 * slot.details (running calls) or the persisted toolResult message.details
 * (settled calls, including aborted/interrupted results built from the slot).
 * Returns the whitelist-rebuilt value, or null when no valid presentation
 * exists — unknown kinds, wrong versions, malformed fields and anything over
 * the 48 KiB whitelist budget are all dropped silently.
 */
export function projectToolPresentation(details) {
  const value = isPlainObject(details) ? details.presentation : undefined;
  let valid = true;
  const fail = () => {
    valid = false;
  };
  try {
    checkPresentation(value, fail, { strict: false });
    if (!valid) return null;
    const presentation = buildPresentation(value);
    if (toolPresentationBytes(presentation) > TOOL_PRESENTATION_MAX_BYTES) return null;
    return presentation;
  } catch {
    return null;
  }
}

/**
 * Strict wire validation for remote-live-protocol: throws INVALID_ARGUMENT on
 * any protocol violation (unknown fields, bad types, over-budget value). The
 * caller already verified the frame budget; this rejects malformed structure
 * so a forged host frame can never reach a client.
 */
export function normalizeToolPresentation(value) {
  const fail = (reason) => {
    throw messageError(INVALID_ARGUMENT, 'tool presentation ' + reason);
  };
  checkPresentation(value, fail);
  const presentation = buildPresentation(value);
  if (toolPresentationBytes(presentation) > TOOL_PRESENTATION_MAX_BYTES) {
    fail('exceeds 48 KiB');
  }
  return presentation;
}
