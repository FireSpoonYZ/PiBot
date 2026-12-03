// Lightweight per-Bot Google Workspace guided setup service.
// Coordinates the interactive setup card (`google-setup` presentation), passive
// Google Cloud Console progress sync, and authoritative live reconciliation
// against Center's `/api/google/status` without ever handling secrets or tokens.

import { randomUUID } from 'node:crypto';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import {
  GOOGLE_SERVICE_CHOICES,
  GOOGLE_SETUP_INSTALLATION_ID,
  GOOGLE_SETUP_PRESENTATION_KIND,
  googleChoiceServices,
  googleChoices,
} from '../../center-contract/google-workspace.js';
import {
  GOOGLE_SETUP_STEPS,
  advanceGoogleConsole,
  buildGoogleStepUrls,
  deriveCenterBrandingLinks,
  isValidGoogleProjectId,
} from './console.js';
import { deriveCurrentStep, openGoogleSetupStore } from './store.js';

export const SETUP_ERROR_CODES = Object.freeze([
  'SETUP_FORBIDDEN',
  'SETUP_SECRET_REJECTED',
  'SETUP_BACKGROUND_FORBIDDEN',
  'SETUP_NOT_FOUND',
  'SETUP_INVALID_STATE',
  'SETUP_CENTER_UNAVAILABLE',
]);

const DEFAULT_SERVICES = Object.freeze(['gmail', 'calendar']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_URL_LEN = 4096;
const MAX_ACCOUNT_LEN = 320;
const MAX_KEY_MISSED_LEN = 500;
const MAX_TOOL_TEXT_BYTES = 50 * 1024;

const CONSOLE_TICKABLE_STEPS = new Set(['project', 'apis', 'auth_platform']);
const TOOL_ACTIONS = new Set(['show', 'start', 'set', 'done', 'cancel']);
const CONTROL_ACTIONS = new Set(['status', 'start', 'syncConsole', 'advance', 'cancel']);
const STEP_SET = new Set(GOOGLE_SETUP_STEPS);
const TOOL_ERROR_CODE_SET = new Set([...SETUP_ERROR_CODES, 'INVALID_ARGUMENT']);

const SECRET_PATTERNS = Object.freeze([
  /GOCSPX-/i,
  /ya29\./,
  /1\/\//,
  /"client_secret"|\bclient_secret\s*[:=]/i,
  /\brefresh_token\b/i,
  /\baccess_token\b/i,
  /\/api\/oauth\/google\/callback\?/i,
  /(?:^|[?&#\s,;])code=/i,
  /-----BEGIN [A-Z0-9 ]+-----/i,
]);

const FORBIDDEN_SECRET_KEYS = new Set([
  'client_secret',
  'clientsecret',
  'client_file',
  'clientfile',
  'refresh_token',
  'refreshtoken',
  'access_token',
  'accesstoken',
  'id_token',
  'idtoken',
  'private_key',
  'privatekey',
]);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function setupError(code, message) {
  return Object.assign(new Error(message), { code });
}

function toolErrorOutput(code, message, details = undefined) {
  const result = {
    output: [{ type: 'text', text: JSON.stringify({ code, message }) }],
    isError: true,
  };
  if (details !== undefined) result.details = details;
  return result;
}

export function assertNoSecretMaterial(value, seen = new Set()) {
  if (typeof value === 'string') {
    if (!value.isWellFormed()) {
      throw setupError('INVALID_ARGUMENT', 'String input contains unpaired UTF-16 surrogates.');
    }
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(value)) {
        throw setupError(
          'SETUP_SECRET_REJECTED',
          'Secret material, OAuth tokens, authorization codes, and callback URLs are never accepted in Google setup inputs or chat.',
        );
      }
    }
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecretMaterial(item, seen);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
      throw setupError(
        'SETUP_SECRET_REJECTED',
        'Secret credential fields are never accepted in Google setup inputs.',
      );
    }
    assertNoSecretMaterial(entry, seen);
  }
}

function assertNonBlankId(value, name) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.trim() === '' || Buffer.byteLength(value, 'utf8') > 256) {
    throw setupError('INVALID_ARGUMENT', `${name} must be a non-empty string.`);
  }
  return value.trim();
}

function normalizeRequestedServices(rawServices, fallback = DEFAULT_SERVICES) {
  if (rawServices === undefined) {
    return [...fallback];
  }
  if (!Array.isArray(rawServices) || rawServices.length === 0 || rawServices.length > GOOGLE_SERVICE_CHOICES.length) {
    throw setupError('INVALID_ARGUMENT', 'services must be a non-empty array of Google service choices.');
  }
  for (const item of rawServices) {
    if (typeof item !== 'string' || !GOOGLE_SERVICE_CHOICES.includes(item)) {
      throw setupError('INVALID_ARGUMENT', `Unsupported Google service choice: ${String(item)}`);
    }
  }
  const canonical = googleChoices(rawServices);
  if (canonical.length === 0) {
    throw setupError('INVALID_ARGUMENT', 'services must contain at least one valid Google service choice.');
  }
  return canonical;
}

function normalizeOptionalAccount(rawAccount) {
  if (rawAccount === undefined) return undefined;
  if (rawAccount === null || rawAccount === '') return null;
  if (typeof rawAccount !== 'string') {
    throw setupError('INVALID_ARGUMENT', 'account must be an email string.');
  }
  const trimmed = rawAccount.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_ACCOUNT_LEN || !EMAIL_RE.test(trimmed)) {
    throw setupError('INVALID_ARGUMENT', 'account must be a valid email address.');
  }
  return trimmed;
}

function normalizeCenterGoogleStatus(raw) {
  if (!isPlainObject(raw)) {
    return {
      center: {
        reachable: false,
        client: { configured: false, invalid: false },
        accounts: [],
      },
      publicUrl: null,
    };
  }
  const payload = isPlainObject(raw.data) ? raw.data : raw;
  const rawPublicUrl =
    typeof raw.publicUrl === 'string' && raw.publicUrl.trim()
      ? raw.publicUrl.trim()
      : typeof payload.publicUrl === 'string' && payload.publicUrl.trim()
        ? payload.publicUrl.trim()
        : null;

  if (raw.reachable === false || payload.reachable === false) {
    const rawRedirect =
      isPlainObject(payload.client) && typeof payload.client.redirectUri === 'string'
        ? payload.client.redirectUri.trim()
        : '';
    return {
      center: {
        reachable: false,
        client: {
          configured: false,
          ...(rawRedirect ? { redirectUri: rawRedirect } : {}),
          invalid: false,
        },
        accounts: [],
      },
      publicUrl: rawPublicUrl ?? (rawRedirect || null),
    };
  }

  const rawClient = isPlainObject(payload.client) ? payload.client : {};
  const savedAt =
    typeof rawClient.savedAt === 'number' && Number.isFinite(rawClient.savedAt)
      ? rawClient.savedAt
      : undefined;

  const accounts = (Array.isArray(payload.accounts) ? payload.accounts : [])
    .filter((entry) => isPlainObject(entry) && typeof entry.email === 'string' && entry.email.trim() !== '')
    .map((entry) => {
      const services = (Array.isArray(entry.services) ? entry.services : [])
        .filter((svc) => isPlainObject(svc) && typeof svc.service === 'string' && svc.service.trim() !== '')
        .map((svc) => ({
          service: svc.service.trim(),
          state: typeof svc.state === 'string' ? svc.state : 'error',
          ...(typeof svc.detail === 'string' && svc.detail ? { detail: svc.detail } : {}),
          ...(typeof svc.enableUrl === 'string' && svc.enableUrl ? { enableUrl: svc.enableUrl } : {}),
        }));
      return {
        ...(typeof entry.id === 'string' && entry.id.trim() ? { id: entry.id.trim() } : {}),
        email: entry.email.trim(),
        status: entry.status === 'connected' ? 'connected' : 'reconnect',
        ...(typeof entry.reason === 'string' && entry.reason ? { reason: entry.reason } : {}),
        choices: Array.isArray(entry.choices) ? googleChoices(entry.choices) : [],
        services,
        ...(typeof entry.checkedAt === 'number' && Number.isFinite(entry.checkedAt) ? { checkedAt: entry.checkedAt } : {}),
        ...(typeof entry.connectedAt === 'number' && Number.isFinite(entry.connectedAt) ? { connectedAt: entry.connectedAt } : {}),
      };
    });

  const hasInvalidClientService = accounts.some((acc) => {
    if (!acc.services.some((svc) => svc.state === 'invalid-client')) return false;
    // Ignore stale `invalid-client` probes recorded before a newly saved client replacement.
    if (savedAt !== undefined && typeof acc.checkedAt === 'number' && savedAt > acc.checkedAt) {
      return false;
    }
    return true;
  });

  const invalid = Boolean(rawClient.invalid) || hasInvalidClientService;
  const redirectUri =
    typeof rawClient.redirectUri === 'string' && rawClient.redirectUri.trim()
      ? rawClient.redirectUri.trim()
      : undefined;

  const client = {
    configured: Boolean(rawClient.configured),
    ...(typeof rawClient.clientId === 'string' && rawClient.clientId.trim() ? { clientId: rawClient.clientId.trim() } : {}),
    ...(typeof rawClient.projectId === 'string' && rawClient.projectId.trim() ? { projectId: rawClient.projectId.trim() } : {}),
    ...(redirectUri ? { redirectUri } : {}),
    ...(savedAt !== undefined ? { savedAt } : {}),
    invalid,
  };

  return {
    center: {
      reachable: true,
      client,
      accounts,
    },
    publicUrl: rawPublicUrl ?? redirectUri ?? null,
  };
}

function findMatchingConnectedAccounts(accounts, targetAccount) {
  const connected = accounts.filter((acc) => acc.status === 'connected');
  if (typeof targetAccount === 'string' && targetAccount.trim() !== '') {
    const lower = targetAccount.trim().toLowerCase();
    return connected.filter((acc) => acc.email.toLowerCase() === lower);
  }
  return connected;
}

function isAccountReadyForProducts(account, requiredProducts) {
  if (!account || account.status !== 'connected' || requiredProducts.length === 0) return false;
  const byService = new Map(account.services.map((entry) => [entry.service, entry.state]));
  return requiredProducts.every((product) => byService.get(product) === 'ready');
}

function isClientSatisfied(run, center) {
  if (!center.reachable || !center.client.configured || center.client.invalid) {
    return false;
  }
  if (!run.replaceClient) {
    return true;
  }
  return (
    run.baselineClientSavedAt !== null &&
    run.baselineClientSavedAt !== undefined &&
    center.client.savedAt !== undefined &&
    center.client.savedAt !== run.baselineClientSavedAt
  );
}

function createInitialSteps() {
  return {
    project: 'pending',
    apis: 'pending',
    auth_platform: 'pending',
    client: 'pending',
    connect: 'pending',
  };
}

function buildPresentation(run) {
  return {
    kind: GOOGLE_SETUP_PRESENTATION_KIND,
    version: 1,
    installationId: GOOGLE_SETUP_INSTALLATION_ID,
    botId: run.botId,
    runId: run.id,
    state: run.state,
    step: run.step ?? 'connect',
    ...(run.projectId ? { projectId: run.projectId } : {}),
    ...(run.services?.length ? { services: [...run.services] } : {}),
    ...(run.replaceClient ? { replaceClient: true } : {}),
  };
}

function summarizeReadiness(run, center) {
  if (!center.reachable) {
    return 'Center status is currently unreachable; verify connectivity before confirming Google setup.';
  }
  if (!center.client.configured) {
    return 'Center does not have a Google Web OAuth client configured yet.';
  }
  if (center.client.invalid) {
    return 'Google rejected the current OAuth client as non-agentic (invalid-client). Create a new Web application OAuth client with "Use this client for an AI-powered agent" checked, import it into Center, and reconnect.';
  }
  if (run?.replaceClient) {
    return 'Waiting for a replacement Web OAuth client (with "Use this client for an AI-powered agent" checked) to be imported into Center.';
  }
  const requiredProducts = googleChoiceServices(run?.services ?? DEFAULT_SERVICES);
  const matching = findMatchingConnectedAccounts(center.accounts, run?.account ?? null);
  if (matching.length === 0) {
    return run?.account
      ? `No connected Google account matching ${run.account} is recorded in Center yet.`
      : 'No connected Google account is recorded in Center yet. Complete sign-in in the system browser.';
  }
  const readyAccount = matching.find((acc) => isAccountReadyForProducts(acc, requiredProducts));
  if (readyAccount) {
    return `Verified ready in Center for ${readyAccount.email} (${requiredProducts.join(', ')}).`;
  }
  const detailParts = matching.map((acc) => {
    const byService = new Map(acc.services.map((entry) => [entry.service, entry.state]));
    const issues = requiredProducts
      .filter((product) => byService.get(product) !== 'ready')
      .map((product) => `${product}:${byService.get(product) ?? 'unknown'}`);
    return `${acc.email} (${issues.join(', ')})`;
  });
  return `Connected account(s) not yet ready for all selected services: ${detailParts.join('; ')}.`;
}

function formatGuidanceText({ run, center, action }) {
  const lines = [];
  if (run) {
    lines.push(
      `Google Workspace setup (${action}): state=${run.state}, step=${run.step}, runId=${run.id}, services=[${run.services.join(', ')}]${run.projectId ? `, projectId=${run.projectId}` : ''}${run.account ? `, account=${run.account}` : ''}${run.replaceClient ? ', replaceClient=true' : ''}.`,
    );
  } else {
    lines.push(`Google Workspace setup (${action}): no active setup run for this Bot yet.`);
  }
  lines.push(`Center status: ${summarizeReadiness(run, center)}`);
  if (run?.signInRefused) {
    lines.push('Embedded sign-in was refused by Google; continue in the system browser via the card links or Center /google.');
  }
  if (run?.keyMissed) {
    lines.push(`Client JSON import note: ${run.keyMissed}. Use the manual import form on the card or Center /google.`);
  }
  if (!run) {
    lines.push('Call google_setup with action="start" to open the interactive setup card in chat, or direct the user to Center /google.');
  } else if (run.state === 'running') {
    lines.push(
      'Guide the user on the interactive setup card (1. Google Cloud project/APIs, 2. Web OAuth client with "Use this client for an AI-powered agent" checked & auto-imported, 3. system-browser OAuth consent). Never ask for Client Secret, JSON credentials, tokens, or OAuth callback URLs in chat, and never treat plain chat text as completion proof.',
    );
  } else if (run.state === 'done') {
    lines.push('Setup is verified complete by live Center status. You can now discover and use the authorized Google Workspace MCP tools.');
  } else if (run.state === 'cancelled') {
    lines.push('Setup run was cancelled. Call google_setup with action="start" if the user wants to resume later.');
  }
  const text = lines.join('\n').toWellFormed();
  if (Buffer.byteLength(text, 'utf8') > MAX_TOOL_TEXT_BYTES) {
    return text.slice(0, 12000).toWellFormed();
  }
  return text;
}

export function createGoogleSetupService({
  dataRoot,
  getCenterGoogleStatus,
  enqueueCardAnswerTurn,
  isForegroundUserTurn,
  resolveBotIdentity,
  now = Date.now,
} = {}) {
  if (typeof now !== 'function') {
    throw setupError('INVALID_ARGUMENT', 'now must be a function.');
  }
  const store = openGoogleSetupStore({ dataRoot });
  const botLocks = new Map();
  let closed = false;
  let cachedExtension = null;

  function assertOpen() {
    if (closed) {
      throw setupError('SETUP_INVALID_STATE', 'Google setup service is closed.');
    }
  }

  function withBotLock(botId, operation) {
    const previous = botLocks.get(botId) ?? Promise.resolve();
    const current = previous.then(operation, operation);
    const tail = current.catch(() => {});
    botLocks.set(botId, tail);
    tail.finally(() => {
      if (botLocks.get(botId) === tail) {
        botLocks.delete(botId);
      }
    });
    return current;
  }

  async function readCenterState() {
    if (typeof getCenterGoogleStatus !== 'function') {
      return normalizeCenterGoogleStatus(null);
    }
    try {
      const raw = await getCenterGoogleStatus();
      return normalizeCenterGoogleStatus(raw);
    } catch {
      return normalizeCenterGoogleStatus(null);
    }
  }

  function reconcileRun(run, center, { isStart = false } = {}) {
    if (!run || run.state !== 'running' || !center.reachable) {
      return { run, changed: false };
    }

    let changed = false;
    const next = {
      ...run,
      steps: { ...run.steps },
      services: [...run.services],
    };

    if (!next.projectId && isValidGoogleProjectId(center.client.projectId)) {
      next.projectId = center.client.projectId;
      changed = true;
    }

    if (center.client.invalid) {
      if (!next.replaceClient) {
        next.replaceClient = true;
        changed = true;
      }
      if (next.baselineClientSavedAt === null && typeof center.client.savedAt === 'number') {
        next.baselineClientSavedAt = center.client.savedAt;
        changed = true;
      }
      for (const stepName of ['project', 'apis', 'auth_platform']) {
        if (next.steps[stepName] === 'pending') {
          next.steps[stepName] = 'skipped';
          changed = true;
        }
      }
      if (next.steps.client !== 'pending') {
        next.steps.client = 'pending';
        changed = true;
      }
      if (next.steps.connect !== 'pending') {
        next.steps.connect = 'pending';
        changed = true;
      }
      const recomputed = deriveCurrentStep(next.steps);
      if (next.step !== recomputed) {
        next.step = recomputed;
        changed = true;
      }
      return { run: next, changed };
    }

    if (
      next.replaceClient &&
      next.baselineClientSavedAt === null &&
      center.client.configured &&
      typeof center.client.savedAt === 'number'
    ) {
      next.baselineClientSavedAt = center.client.savedAt;
      changed = true;
    }

    if (isClientSatisfied(next, center)) {
      for (const stepName of ['project', 'apis', 'auth_platform']) {
        if (next.steps[stepName] !== 'done' && next.steps[stepName] !== 'skipped') {
          next.steps[stepName] = 'skipped';
          changed = true;
        }
      }
      const targetClientStatus =
        isStart && !next.replaceClient
          ? 'skipped'
          : next.steps.client === 'skipped'
            ? 'skipped'
            : 'done';
      if (next.steps.client !== targetClientStatus) {
        next.steps.client = targetClientStatus;
        changed = true;
      }
      if (next.replaceClient) {
        next.replaceClient = false;
        changed = true;
      }
      if (next.baselineClientSavedAt !== null) {
        next.baselineClientSavedAt = null;
        changed = true;
      }
      if (next.keyMissed !== null) {
        next.keyMissed = null;
        changed = true;
      }
    }

    const recomputedStep = deriveCurrentStep(next.steps);
    if (next.step !== recomputedStep) {
      next.step = recomputedStep;
      changed = true;
    }

    if (next.step === 'connect' && (next.steps.client === 'done' || next.steps.client === 'skipped')) {
      const requiredProducts = googleChoiceServices(next.services);
      const matchingAccounts = findMatchingConnectedAccounts(center.accounts, next.account);
      if (matchingAccounts.some((acc) => isAccountReadyForProducts(acc, requiredProducts))) {
        if (next.steps.connect !== 'done') {
          next.steps.connect = 'done';
          changed = true;
        }
        if (next.state !== 'done') {
          next.state = 'done';
          changed = true;
        }
        if (next.step !== 'connect') {
          next.step = 'connect';
          changed = true;
        }
      }
    }

    return { run: next, changed };
  }

  function saveMutatedRun(botId, previousRun, nextRun, options = undefined) {
    const timestamp = now();
    const record = {
      ...nextRun,
      botId,
      step: deriveCurrentStep(nextRun.steps),
      updatedAt: timestamp,
      revision: previousRun ? previousRun.revision + 1 : 1,
    };
    return store.set(botId, record, options);
  }

  function buildControlResult(run, center, publicUrl) {
    const stepUrls = buildGoogleStepUrls({
      choices: run?.services ?? DEFAULT_SERVICES,
      projectId: run?.projectId ?? center.client.projectId ?? undefined,
      account: run?.account ?? undefined,
    });
    const brandingLinks = deriveCenterBrandingLinks(publicUrl ?? center.client.redirectUri ?? null);
    return {
      run,
      center,
      stepUrls,
      brandingLinks,
    };
  }

  function startOrUpdateRun(botId, params, center) {
    const existing = store.get(botId);
    const services = normalizeRequestedServices(
      params.services,
      existing && existing.state === 'running' ? existing.services : DEFAULT_SERVICES,
    );
    const parsedAccount = normalizeOptionalAccount(params.account);
    const wantReplaceClient = params.replaceClient === true;
    const timestamp = now();

    if (existing && existing.state === 'running') {
      const updated = {
        ...existing,
        steps: { ...existing.steps },
        services,
        account: parsedAccount !== undefined ? parsedAccount : existing.account,
      };
      if (wantReplaceClient && (!center.reachable || center.client.configured)) {
        updated.replaceClient = true;
        updated.baselineClientSavedAt =
          center.reachable && typeof center.client.savedAt === 'number'
            ? center.client.savedAt
            : updated.baselineClientSavedAt;
        for (const stepName of ['project', 'apis', 'auth_platform']) {
          if (updated.steps[stepName] === 'pending') {
            updated.steps[stepName] = 'skipped';
          }
        }
        updated.steps.client = 'pending';
        updated.steps.connect = 'pending';
      }
      const { run: reconciled } = reconcileRun(updated, center, { isStart: false });
      return saveMutatedRun(botId, existing, reconciled);
    }

    const effectiveReplaceClient =
      (wantReplaceClient && (!center.reachable || center.client.configured)) ||
      (center.reachable && center.client.invalid);
    const steps = createInitialSteps();
    if (effectiveReplaceClient) {
      steps.project = 'skipped';
      steps.apis = 'skipped';
      steps.auth_platform = 'skipped';
    }
    const fresh = {
      id: randomUUID(),
      botId,
      state: 'running',
      step: deriveCurrentStep(steps),
      steps,
      services,
      projectId: isValidGoogleProjectId(center.client.projectId) ? center.client.projectId : null,
      account: parsedAccount ?? null,
      replaceClient: effectiveReplaceClient,
      signInRefused: false,
      keyMissed: null,
      baselineClientSavedAt:
        effectiveReplaceClient && center.reachable && typeof center.client.savedAt === 'number'
          ? center.client.savedAt
          : null,
      startedAt: timestamp,
      updatedAt: timestamp,
      revision: 1,
    };
    const { run: reconciled } = reconcileRun(fresh, center, { isStart: true });
    return store.set(botId, {
      ...reconciled,
      step: deriveCurrentStep(reconciled.steps),
      updatedAt: timestamp,
      revision: 1,
    });
  }

  async function notifyCardAnswerTurn(botId, message) {
    if (typeof enqueueCardAnswerTurn !== 'function') return;
    try {
      await enqueueCardAnswerTurn(botId, message);
    } catch {
      /* wakeup is best-effort after authoritative Center verification */
    }
  }

  async function resolveVerifiedBotId(api, context) {
    if (typeof resolveBotIdentity !== 'function') {
      throw setupError('SETUP_FORBIDDEN', 'Bot identity verification is unavailable.');
    }
    let resolved;
    try {
      resolved = await resolveBotIdentity(api?.conversationId, context);
    } catch {
      throw setupError('SETUP_FORBIDDEN', 'Conversation does not belong to a verified local Bot.');
    }
    const botId =
      typeof resolved === 'string'
        ? resolved.trim()
        : isPlainObject(resolved) && typeof resolved.botId === 'string'
          ? resolved.botId.trim()
          : '';
    if (!botId) {
      throw setupError('SETUP_FORBIDDEN', 'Conversation does not belong to a verified local Bot.');
    }
    return botId;
  }

  async function publishPresentation(api, context, presentation) {
    if (typeof api?.details !== 'function' || !presentation) return;
    try {
      await api.details({ presentation }, context);
    } catch {
      /* advisory live presentation publication */
    }
  }

  async function handleToolExecute(args, api, context) {
    context?.abortSignal?.throwIfAborted();
    if (closed) {
      return toolErrorOutput('SETUP_INVALID_STATE', 'Google setup service is closed.');
    }
    if (typeof isForegroundUserTurn === 'function' && !(await isForegroundUserTurn(api, context))) {
      return toolErrorOutput(
        'SETUP_BACKGROUND_FORBIDDEN',
        'google_setup is only available during an interactive foreground user turn, never in background mail, calendar, webhook, or scheduled turns.',
      );
    }
    context?.abortSignal?.throwIfAborted();

    try {
      if (!isPlainObject(args)) {
        throw setupError('INVALID_ARGUMENT', 'google_setup arguments must be a plain object.');
      }
      assertNoSecretMaterial(args);

      const action = args.action;
      if (typeof action !== 'string' || !TOOL_ACTIONS.has(action)) {
        throw setupError('INVALID_ARGUMENT', 'google_setup action must be show, start, set, done, or cancel.');
      }

      const botId = await resolveVerifiedBotId(api, context);
      context?.abortSignal?.throwIfAborted();

      return await withBotLock(botId, async () => {
        assertOpen();
        const { center } = await readCenterState();
        context?.abortSignal?.throwIfAborted();

        if (action === 'show') {
          let run = store.get(botId);
          if (run && run.state === 'running') {
            const { run: reconciled, changed } = reconcileRun(run, center);
            if (changed) run = saveMutatedRun(botId, run, reconciled);
          }
          const text = formatGuidanceText({ run, center, action });
          if (!run) {
            return { output: [{ type: 'text', text }] };
          }
          const presentation = buildPresentation(run);
          await publishPresentation(api, context, presentation);
          return { output: [{ type: 'text', text }], details: { presentation } };
        }

        if (action === 'start') {
          if (args.replaceClient !== undefined && typeof args.replaceClient !== 'boolean') {
            throw setupError('INVALID_ARGUMENT', 'replaceClient must be a boolean.');
          }
          const run = startOrUpdateRun(
            botId,
            {
              services: args.services,
              replaceClient: args.replaceClient,
              account: args.account,
            },
            center,
          );
          const presentation = buildPresentation(run);
          await publishPresentation(api, context, presentation);
          const text = formatGuidanceText({ run, center, action });
          return { output: [{ type: 'text', text }], details: { presentation } };
        }

        if (action === 'set') {
          const existing = store.get(botId);
          if (!existing) {
            throw setupError('SETUP_NOT_FOUND', 'No Google setup run exists for this Bot. Call start first.');
          }
          if (existing.state !== 'running') {
            throw setupError('SETUP_INVALID_STATE', `Cannot update a Google setup run in state "${existing.state}".`);
          }
          const updated = {
            ...existing,
            steps: { ...existing.steps },
            services: [...existing.services],
          };
          if (args.projectId !== undefined) {
            if (!isValidGoogleProjectId(args.projectId)) {
              throw setupError('INVALID_ARGUMENT', 'projectId must be a valid Google Cloud project ID.');
            }
            updated.projectId = args.projectId;
            if (updated.steps.project === 'pending') {
              updated.steps.project = 'done';
            }
          }
          if (args.services !== undefined) {
            updated.services = normalizeRequestedServices(args.services, existing.services);
          }
          if (args.account !== undefined) {
            updated.account = normalizeOptionalAccount(args.account);
          }
          const { run: reconciled } = reconcileRun(updated, center);
          const saved = saveMutatedRun(botId, existing, reconciled);
          const presentation = buildPresentation(saved);
          await publishPresentation(api, context, presentation);
          const text = formatGuidanceText({ run: saved, center, action });
          return { output: [{ type: 'text', text }], details: { presentation } };
        }

        if (action === 'done') {
          let run = store.get(botId);
          if (!run) {
            throw setupError('SETUP_NOT_FOUND', 'No Google setup run exists for this Bot.');
          }
          if (!center.reachable) {
            throw setupError(
              'SETUP_CENTER_UNAVAILABLE',
              'Center is currently unreachable; Google setup cannot be marked done without live Center verification.',
            );
          }
          if (run.state === 'running') {
            const { run: reconciled, changed } = reconcileRun(run, center);
            if (changed) run = saveMutatedRun(botId, run, reconciled);
          }
          const presentation = buildPresentation(run);
          await publishPresentation(api, context, presentation);
          if (run.state !== 'done') {
            return toolErrorOutput(
              'SETUP_INVALID_STATE',
              `Cannot complete Google setup until live Center status verifies readiness. ${summarizeReadiness(run, center)}`,
              { presentation },
            );
          }
          const text = formatGuidanceText({ run, center, action });
          return { output: [{ type: 'text', text }], details: { presentation } };
        }

        // action === 'cancel'
        const existing = store.get(botId);
        if (!existing) {
          throw setupError('SETUP_NOT_FOUND', 'No Google setup run exists for this Bot.');
        }
        const saved =
          existing.state === 'running'
            ? saveMutatedRun(botId, existing, { ...existing, state: 'cancelled' })
            : existing;
        const presentation = buildPresentation(saved);
        await publishPresentation(api, context, presentation);
        const text = formatGuidanceText({ run: saved, center, action });
        return { output: [{ type: 'text', text }], details: { presentation } };
      });
    } catch (error) {
      context?.abortSignal?.throwIfAborted();
      if (TOOL_ERROR_CODE_SET.has(error?.code)) {
        return toolErrorOutput(error.code, error.message);
      }
      throw error;
    }
  }

  function toolsForBot() {
    if (!cachedExtension) {
      cachedExtension = defineExtension({
        name: GOOGLE_SETUP_INSTALLATION_ID,
        tools: [
          defineTool({
            name: 'google_setup',
            description:
              'Guide the user through connecting Google Workspace (Gmail, Calendar, Drive/Docs/Sheets, Contacts) to PiBot Center using an interactive chat setup card. ' +
              'Only usable in an interactive foreground user turn (never in background mail, calendar, webhook, or scheduled turns). ' +
              'Actions: "show" checks live Center readiness and displays current setup state; "start" opens or resumes the interactive setup card (supports optional services, replaceClient, account); ' +
              '"set" updates projectId, services, or account on a running setup; "done" verifies live Center readiness before concluding; "cancel" cancels an active setup run. ' +
              'Never pass or ask for Client Secrets, JSON credential files, OAuth tokens, authorization codes, or callback URLs.',
            parameters: {
              type: 'object',
              properties: {
                action: {
                  type: 'string',
                  enum: ['show', 'start', 'set', 'done', 'cancel'],
                },
                services: {
                  type: 'array',
                  items: { type: 'string', enum: [...GOOGLE_SERVICE_CHOICES] },
                  uniqueItems: true,
                  maxItems: GOOGLE_SERVICE_CHOICES.length,
                },
                projectId: { type: 'string', minLength: 1, maxLength: 128 },
                account: { type: 'string', minLength: 1, maxLength: MAX_ACCOUNT_LEN },
                replaceClient: { type: 'boolean' },
              },
              required: ['action'],
              additionalProperties: false,
            },
            replay: 'unsafe',
            outputLimits: { maxBytes: MAX_TOOL_TEXT_BYTES },
            execute: handleToolExecute,
          }),
        ],
      });
    }
    return cachedExtension;
  }

  async function control(input, authority) {
    assertOpen();
    if (!(authority === 'owner' || authority?.trustedOwner === true)) {
      throw setupError('SETUP_FORBIDDEN', 'Trusted owner authority is required for googleSetupControl.');
    }
    if (!isPlainObject(input)) {
      throw setupError('INVALID_ARGUMENT', 'googleSetupControl input must be a plain object.');
    }
    assertNoSecretMaterial(input);

    const action = input.action;
    if (typeof action !== 'string' || !CONTROL_ACTIONS.has(action)) {
      throw setupError('INVALID_ARGUMENT', 'Unsupported googleSetupControl action.');
    }
    const botId = assertNonBlankId(input.botId, 'botId');

    return withBotLock(botId, async () => {
      assertOpen();
      const { center, publicUrl } = await readCenterState();

      if (action === 'status') {
        let run = store.get(botId);
        if (run && run.state === 'running') {
          const { run: reconciled, changed } = reconcileRun(run, center);
          if (changed) run = saveMutatedRun(botId, run, reconciled);
        }
        return buildControlResult(run, center, publicUrl);
      }

      if (action === 'start') {
        if (input.replaceClient !== undefined && typeof input.replaceClient !== 'boolean') {
          throw setupError('INVALID_ARGUMENT', 'replaceClient must be a boolean.');
        }
        const run = startOrUpdateRun(
          botId,
          {
            services: input.services,
            replaceClient: input.replaceClient,
            account: input.account,
          },
          center,
        );
        return buildControlResult(run, center, publicUrl);
      }

      if (action === 'syncConsole') {
        const runId = assertNonBlankId(input.runId, 'runId');
        if (typeof input.url !== 'string' || input.url.length === 0 || input.url.length > MAX_URL_LEN) {
          throw setupError('INVALID_ARGUMENT', 'url must be a non-empty string within 4096 characters.');
        }
        const existing = store.get(botId);
        if (!existing || existing.id !== runId) {
          throw setupError('SETUP_NOT_FOUND', 'Google setup run not found.');
        }
        if (existing.state !== 'running') {
          throw setupError('SETUP_INVALID_STATE', `Cannot sync console progress for run in state "${existing.state}".`);
        }

        const currentDone = GOOGLE_SETUP_STEPS.filter((stepName) => existing.steps[stepName] === 'done');
        const currentSeen = store.getConsoleSeen(existing.id);
        const folded = advanceGoogleConsole(
          {
            done: currentDone,
            projectId: existing.projectId,
            seen: currentSeen,
            signInRefused: existing.signInRefused,
          },
          input.url,
        );

        const nextSteps = { ...existing.steps };
        for (const stepName of folded.done) {
          if (CONSOLE_TICKABLE_STEPS.has(stepName)) {
            nextSteps[stepName] = 'done';
          }
        }
        const progressed = {
          ...existing,
          projectId: folded.projectId,
          signInRefused: folded.signInRefused,
          steps: nextSteps,
          step: deriveCurrentStep(nextSteps),
        };
        const { run: reconciled } = reconcileRun(progressed, center);
        const saved = saveMutatedRun(botId, existing, reconciled, { consoleSeen: folded.seen });
        return buildControlResult(saved, center, publicUrl);
      }

      if (action === 'advance') {
        const runId = assertNonBlankId(input.runId, 'runId');
        const step = input.step;
        if (typeof step !== 'string' || !STEP_SET.has(step)) {
          throw setupError('INVALID_ARGUMENT', 'step must be a valid Google setup step.');
        }
        const existing = store.get(botId);
        if (!existing || existing.id !== runId) {
          throw setupError('SETUP_NOT_FOUND', 'Google setup run not found.');
        }
        if (existing.state !== 'running') {
          throw setupError('SETUP_INVALID_STATE', `Cannot advance Google setup run in state "${existing.state}".`);
        }

        const updated = {
          ...existing,
          steps: { ...existing.steps },
          services: [...existing.services],
        };
        if (input.projectId !== undefined) {
          if (!isValidGoogleProjectId(input.projectId)) {
            throw setupError('INVALID_ARGUMENT', 'projectId must be a valid Google Cloud project ID.');
          }
          updated.projectId = input.projectId;
        }
        if (input.services !== undefined) {
          updated.services = normalizeRequestedServices(input.services, existing.services);
        }
        let keyMissedReason = null;
        if (input.keyMissedReason !== undefined) {
          if (typeof input.keyMissedReason !== 'string' || input.keyMissedReason.length > MAX_KEY_MISSED_LEN) {
            throw setupError('INVALID_ARGUMENT', 'keyMissedReason must be a string within 500 characters.');
          }
          keyMissedReason = input.keyMissedReason.trim() || null;
        }

        if (step === 'project' || step === 'apis' || step === 'auth_platform') {
          const stepIndex = GOOGLE_SETUP_STEPS.indexOf(step);
          for (let i = 0; i < stepIndex; i += 1) {
            const earlier = GOOGLE_SETUP_STEPS[i];
            if (updated.steps[earlier] === 'pending') {
              updated.steps[earlier] = 'skipped';
            }
          }
          updated.steps[step] = 'done';
          if (keyMissedReason !== null) {
            updated.keyMissed = keyMissedReason;
          }
          const { run: reconciled } = reconcileRun(updated, center);
          const saved = saveMutatedRun(botId, existing, reconciled);
          return buildControlResult(saved, center, publicUrl);
        }

        if (step === 'client') {
          if (keyMissedReason !== null && (!center.reachable || !isClientSatisfied(updated, center))) {
            updated.keyMissed = keyMissedReason;
            const saved = saveMutatedRun(botId, existing, updated);
            return buildControlResult(saved, center, publicUrl);
          }
          if (!center.reachable) {
            throw setupError(
              'SETUP_CENTER_UNAVAILABLE',
              'Center is currently unreachable; cannot verify Google Web OAuth client.',
            );
          }
          if (!center.client.configured) {
            throw setupError(
              'SETUP_INVALID_STATE',
              'Center does not have a configured Google Web OAuth client yet.',
            );
          }
          if (center.client.invalid) {
            throw setupError(
              'SETUP_INVALID_STATE',
              'Center OAuth client was rejected by Google MCP; import a Web OAuth client with "Use this client for an AI-powered agent" enabled.',
            );
          }
          if (!isClientSatisfied(updated, center)) {
            throw setupError(
              'SETUP_INVALID_STATE',
              'Existing Google Web OAuth client has not been replaced yet in Center.',
            );
          }
          for (const earlier of ['project', 'apis', 'auth_platform']) {
            if (updated.steps[earlier] !== 'done') {
              updated.steps[earlier] = 'skipped';
            }
          }
          updated.steps.client = 'done';
          updated.replaceClient = false;
          updated.baselineClientSavedAt = null;
          updated.keyMissed = null;
          if (!updated.projectId && isValidGoogleProjectId(center.client.projectId)) {
            updated.projectId = center.client.projectId;
          }
          updated.step = deriveCurrentStep(updated.steps);
          const saved = saveMutatedRun(botId, existing, updated);
          await notifyCardAnswerTurn(
            botId,
            '[Google Setup] Web OAuth client imported in Center; ready for Google account sign-in.',
          );
          return buildControlResult(saved, center, publicUrl);
        }

        // step === 'connect'
        if (!center.reachable) {
          throw setupError(
            'SETUP_CENTER_UNAVAILABLE',
            'Center is currently unreachable; cannot verify Google account authorization.',
          );
        }
        if (!center.client.configured && !center.client.invalid) {
          throw setupError(
            'SETUP_INVALID_STATE',
            'Center does not have a configured Google Web OAuth client yet.',
          );
        }
        const matchingAccounts = findMatchingConnectedAccounts(center.accounts, updated.account);
        if (matchingAccounts.length === 0) {
          throw setupError(
            'SETUP_INVALID_STATE',
            'No connected Google account was found in Center yet.',
          );
        }
        const { run: reconciled } = reconcileRun(updated, center);
        const saved = saveMutatedRun(botId, existing, reconciled);
        await notifyCardAnswerTurn(
          botId,
          '[Google Setup] Google account authorization completed in system browser; run google_setup show to verify service readiness.',
        );
        return buildControlResult(saved, center, publicUrl);
      }

      // action === 'cancel'
      const existing = store.get(botId);
      if (!existing) {
        throw setupError('SETUP_NOT_FOUND', 'Google setup run not found.');
      }
      if (input.runId !== undefined) {
        const runId = assertNonBlankId(input.runId, 'runId');
        if (existing.id !== runId) {
          throw setupError('SETUP_NOT_FOUND', 'Google setup run not found.');
        }
      }
      const saved =
        existing.state === 'running'
          ? saveMutatedRun(botId, existing, { ...existing, state: 'cancelled' })
          : existing;
      return buildControlResult(saved, center, publicUrl);
    });
  }

  function forgetBot(botId) {
    if (closed || typeof botId !== 'string' || botId.trim() === '') return false;
    return store.delete(botId.trim());
  }

  function close() {
    closed = true;
    store.close();
  }

  return {
    toolsForBot,
    control,
    forgetBot,
    close,
  };
}
