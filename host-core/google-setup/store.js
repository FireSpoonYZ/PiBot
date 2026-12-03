// Atomic JSON file store for per-Bot Google setup run metadata.
// Persists strictly whitelisted non-sensitive metadata at
// `<dataRoot>/google-setup/runs.json` via writeFileSync(tmp) + renameSync.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  GOOGLE_CONSOLE_PAGES,
  GOOGLE_SETUP_STEPS,
  googleChoices,
  isValidGoogleProjectId,
} from './console.js';

const STORE_VERSION = 1;
const DEFAULT_SERVICES = Object.freeze(['gmail', 'calendar']);
const MAX_ACCOUNT_LEN = 320;
const MAX_KEY_MISSED_LEN = 500;

export const GOOGLE_SETUP_RUN_STATES = Object.freeze(['running', 'done', 'cancelled', 'failed']);
export const GOOGLE_SETUP_STEP_STATUSES = Object.freeze(['pending', 'done', 'skipped']);

const RUN_STATE_SET = new Set(GOOGLE_SETUP_RUN_STATES);
const STEP_STATUS_SET = new Set(GOOGLE_SETUP_STEP_STATUSES);
const SETUP_STEP_SET = new Set(GOOGLE_SETUP_STEPS);
const ALLOWED_SEEN_PAGES = new Set(GOOGLE_CONSOLE_PAGES.filter((page) => page !== 'other'));

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function storeError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function deriveCurrentStep(steps) {
  for (const step of GOOGLE_SETUP_STEPS) {
    if (steps?.[step] === 'pending') return step;
  }
  return 'connect';
}

export function sanitizeConsoleSeen(raw) {
  if (!raw || typeof raw[Symbol.iterator] !== 'function') return [];
  const seen = [];
  const dedup = new Set();
  for (const page of raw) {
    if (typeof page === 'string' && ALLOWED_SEEN_PAGES.has(page) && !dedup.has(page)) {
      dedup.add(page);
      seen.push(page);
    }
  }
  return seen;
}

export function sanitizeSetupRun(raw) {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const botId = typeof raw.botId === 'string' ? raw.botId.trim() : '';
  if (!id || !botId) return null;

  const state = RUN_STATE_SET.has(raw.state) ? raw.state : 'running';
  const rawSteps = isPlainObject(raw.steps) ? raw.steps : {};
  const steps = {};
  for (const stepName of GOOGLE_SETUP_STEPS) {
    const status = rawSteps[stepName];
    steps[stepName] = STEP_STATUS_SET.has(status) ? status : 'pending';
  }

  const step = SETUP_STEP_SET.has(raw.step) ? raw.step : deriveCurrentStep(steps);

  const normalizedServices = Array.isArray(raw.services)
    ? googleChoices(raw.services)
    : [];
  const services = normalizedServices.length > 0 ? normalizedServices : [...DEFAULT_SERVICES];

  const projectId = isValidGoogleProjectId(raw.projectId) ? raw.projectId : null;
  const account =
    typeof raw.account === 'string' && raw.account.trim() !== ''
      ? raw.account.trim().slice(0, MAX_ACCOUNT_LEN)
      : null;
  const replaceClient = Boolean(raw.replaceClient);
  const signInRefused = Boolean(raw.signInRefused);
  const keyMissed =
    typeof raw.keyMissed === 'string' && raw.keyMissed.trim() !== ''
      ? raw.keyMissed.trim().slice(0, MAX_KEY_MISSED_LEN)
      : null;
  const baselineClientSavedAt =
    typeof raw.baselineClientSavedAt === 'number' && Number.isFinite(raw.baselineClientSavedAt)
      ? raw.baselineClientSavedAt
      : null;
  const startedAt =
    typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt)
      ? raw.startedAt
      : Date.now();
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : startedAt;
  const revision =
    Number.isSafeInteger(raw.revision) && raw.revision >= 1
      ? raw.revision
      : 1;

  return {
    id,
    botId,
    state,
    step,
    steps,
    services,
    projectId,
    account,
    replaceClient,
    signInRefused,
    keyMissed,
    baselineClientSavedAt,
    startedAt,
    updatedAt,
    revision,
  };
}

function cloneRun(run) {
  if (!run) return null;
  return {
    ...run,
    steps: { ...run.steps },
    services: [...run.services],
  };
}

export function openGoogleSetupStore({ dataRoot }) {
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') {
    throw storeError('INVALID_ARGUMENT', 'dataRoot must be a non-empty string.');
  }
  const dir = join(dataRoot, 'google-setup');
  const filePath = join(dir, 'runs.json');
  let closed = false;

  const state = loadInitial();

  function loadInitial() {
    let rawText;
    try {
      rawText = readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { runs: {}, consoleSeen: {} };
      }
      throw err;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return { runs: {}, consoleSeen: {} };
    }
    if (!isPlainObject(parsed)) {
      return { runs: {}, consoleSeen: {} };
    }

    const rawRuns = isPlainObject(parsed.runs) ? parsed.runs : {};
    const runs = {};
    const activeRunIds = new Set();
    for (const [botId, entry] of Object.entries(rawRuns)) {
      const sanitized = sanitizeSetupRun(isPlainObject(entry) ? { ...entry, botId } : null);
      if (sanitized) {
        runs[sanitized.botId] = sanitized;
        activeRunIds.add(sanitized.id);
      }
    }

    const rawSeen = isPlainObject(parsed.consoleSeen) ? parsed.consoleSeen : {};
    const consoleSeen = {};
    for (const [runId, pages] of Object.entries(rawSeen)) {
      if (!activeRunIds.has(runId)) continue;
      const sanitizedPages = sanitizeConsoleSeen(pages);
      if (sanitizedPages.length > 0) {
        consoleSeen[runId] = sanitizedPages;
      }
    }

    return { runs, consoleSeen };
  }

  function assertOpen() {
    if (closed) {
      throw storeError('SETUP_INVALID_STATE', 'Google setup store is closed.');
    }
  }

  function persist() {
    mkdirSync(dir, { recursive: true });
    const tmpPath = join(dir, `.runs.${process.pid}.${randomUUID()}.tmp`);
    const payload = JSON.stringify(
      {
        version: STORE_VERSION,
        runs: state.runs,
        consoleSeen: state.consoleSeen,
      },
      null,
      2,
    );
    try {
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* ignore temp cleanup failure */
      }
      throw err;
    }
  }

  function get(botId) {
    assertOpen();
    if (typeof botId !== 'string' || !Object.hasOwn(state.runs, botId)) {
      return null;
    }
    return cloneRun(state.runs[botId]);
  }

  function set(botId, run, options = undefined) {
    assertOpen();
    if (typeof botId !== 'string' || botId.trim() === '') {
      throw storeError('INVALID_ARGUMENT', 'botId must be a non-empty string.');
    }
    const sanitized = sanitizeSetupRun({ ...run, botId });
    if (!sanitized) {
      throw storeError('INVALID_ARGUMENT', 'Invalid Google setup run metadata.');
    }
    const previous = Object.hasOwn(state.runs, botId) ? state.runs[botId] : null;
    if (previous && previous.id !== sanitized.id) {
      delete state.consoleSeen[previous.id];
    }
    state.runs[botId] = sanitized;
    if (options && Object.hasOwn(options, 'consoleSeen')) {
      const sanitizedPages = sanitizeConsoleSeen(options.consoleSeen);
      if (sanitizedPages.length > 0) {
        state.consoleSeen[sanitized.id] = sanitizedPages;
      } else {
        delete state.consoleSeen[sanitized.id];
      }
    }
    persist();
    return cloneRun(sanitized);
  }

  function remove(botId) {
    assertOpen();
    if (typeof botId !== 'string' || !Object.hasOwn(state.runs, botId)) {
      return false;
    }
    const existing = state.runs[botId];
    delete state.runs[botId];
    if (existing?.id) {
      delete state.consoleSeen[existing.id];
    }
    persist();
    return true;
  }

  function getConsoleSeen(runId) {
    assertOpen();
    if (typeof runId !== 'string' || !Object.hasOwn(state.consoleSeen, runId)) {
      return [];
    }
    return [...state.consoleSeen[runId]];
  }

  function list() {
    assertOpen();
    return Object.values(state.runs).map(cloneRun);
  }

  function close() {
    closed = true;
  }

  return {
    filePath,
    get,
    set,
    delete: remove,
    getConsoleSeen,
    list,
    close,
  };
}
