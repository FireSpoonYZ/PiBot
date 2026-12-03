import { randomUUID } from 'node:crypto';
import {
  GOOGLE_ASSISTANT_ALLOWED_TOOLS,
  GOOGLE_BLOCKED_UPSTREAM_TOOLS,
  GOOGLE_PEOPLE_ALLOWED_TOOLS,
  GOOGLE_PRODUCTS,
  formatGoogleToolName,
  googleMcpEndpointUrl,
  grantedGoogleProducts,
  parseGoogleToolName,
} from '../../center-contract/google-workspace.js';
import { GOOGLE_WORKSPACE_INSTALLATION_ID, GOOGLE_WORKSPACE_VERSION } from './constants.js';
import {
  GoogleMcpError,
  buildGoogleApprovalResumeParams,
  callGoogleMcp,
  listGoogleMcpTools,
  parseGoogleInputRequired,
  scrubGoogleSecrets,
} from './google-mcp-http.js';

export { GOOGLE_WORKSPACE_INSTALLATION_ID, scrubGoogleSecrets };
export const PROACTIVE_ASSISTANT_ALLOWED_TOOLS = GOOGLE_ASSISTANT_ALLOWED_TOOLS;

const CATALOG_TTL_MS = 15 * 60_000;
const CATALOG_MISS_TIMEOUT_MS = 2_500;
const CATALOG_REFRESH_TIMEOUT_MS = 10_000;
const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_CHALLENGES = 64;
const MAX_ARGUMENT_BYTES = 512 * 1024;
const MAX_RESULT_BYTES = 64 * 1024;
const DRAFT_TOOL = 'gmail__create_draft';
const UPSTREAM_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const DRAFT_FIELDS = new Set(['replyToMessageId', 'body', 'htmlBody']);
const LOCAL_ARGUMENT_KEYS = new Set([
  'account', '_meta', 'requestState', 'inputResponses', 'challengeId', 'callId',
  'caller', 'actor', 'askedBy', 'ownerKey', 'owner', 'deviceId', 'botId', 'botToken', 'callerSessionId',
  'backgroundProactive', 'interactiveApproval', 'acceptLanguage', 'signal',
  'oauthToken', 'accessToken', 'access_token', 'refreshToken', 'refresh_token', 'idToken', 'id_token',
  'clientSecret', 'client_secret', 'authorization', '__proto__', 'constructor', 'prototype',
]);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function resolveReadDraftPolicy(caller, getAssistantBinding) {
  const binding = getAssistantBinding?.();
  if (binding?.enabled !== true || !caller?.deviceId || !caller?.botId
    || binding.deviceId !== caller.deviceId || binding.botId !== caller.botId) {
    return { restricted: false, allowedAccounts: null, mode: null };
  }
  const mode = binding.mode ?? null;
  const restricted = mode === 'dedicated' || (mode === 'existing' && caller.backgroundProactive === true);
  const allowedAccounts = restricted && Array.isArray(binding.accounts)
    ? new Set(binding.accounts.filter(email => typeof email === 'string').map(email => email.trim().toLowerCase()).filter(Boolean))
    : null;
  return { restricted, allowedAccounts, mode };
}

function canInteract(caller, policy) {
  return caller?.interactiveApproval === true && caller?.backgroundProactive !== true && !policy.restricted;
}

function endpointMode(product, interactive) {
  return product === 'contacts' || interactive ? 'interactive' : 'self';
}

function allowedTool(product, name, restricted) {
  return !GOOGLE_BLOCKED_UPSTREAM_TOOLS.includes(name)
    && (product !== 'contacts' || GOOGLE_PEOPLE_ALLOWED_TOOLS.includes(name))
    && (!restricted || PROACTIVE_ASSISTANT_ALLOWED_TOOLS.includes(name));
}

function cleanArguments(args = {}) {
  if (!isObject(args)) fail('INVALID_ARGUMENT', 'Google tool arguments must be an object.');
  const clean = Object.fromEntries(Object.entries(args).filter(([key]) => !LOCAL_ARGUMENT_KEYS.has(key)));
  if (Buffer.byteLength(JSON.stringify(clean)) > MAX_ARGUMENT_BYTES) {
    fail('PAYLOAD_TOO_LARGE', 'Google tool arguments exceed 512 KiB.');
  }
  return clean;
}

function validateDraft(args) {
  if (typeof args.replyToMessageId !== 'string' || !args.replyToMessageId.trim()
    || !(typeof args.body === 'string' || typeof args.htmlBody === 'string')
    || Object.entries(args).some(([key, value]) => !DRAFT_FIELDS.has(key) || typeof value !== 'string')) {
    fail('FORBIDDEN', 'Assistant drafts must be in-thread replies with only replyToMessageId and body or htmlBody.');
  }
}

function trimResult(text) {
  const bytes = Buffer.from(text);
  if (bytes.length <= MAX_RESULT_BYTES) return text;
  const note = '\n[Google result truncated at 64 KiB.]';
  return new TextDecoder().decode(bytes.subarray(0, MAX_RESULT_BYTES - Buffer.byteLength(note)), { stream: true }) + note;
}

function textResult(text, isError) {
  return { content: [{ type: 'text', text: trimResult(text) }], ...(isError ? { isError: true } : {}) };
}

const BINARY_FIELD = /^(?:raw(?:Bytes)?|base64|[a-z]+Base64|blob|bytes|buffer|binary|b64)$/i;
const BASE64_TEXT = /^[A-Za-z0-9+/_-]+={0,2}$/;
const BINARY_OMITTED = '[Google binary payload omitted.]';

function resultText(value) {
  if (typeof value === 'string' && /^\s*[\[{]/.test(value)) {
    try { value = JSON.parse(value); } catch { /* Keep ordinary text. */ }
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value, (key, item) => {
    if (key === '_meta' || key === 'requestState' || key === 'inputResponses') return undefined;
    if (typeof item === 'string' && (BINARY_FIELD.test(key) || (key === 'data'
      && (item.endsWith('=') || item.length >= 16) && BASE64_TEXT.test(item)))) {
      return BINARY_OMITTED;
    }
    return item;
  });
  if (text?.length >= 256 && /[+/=]/.test(text) && BASE64_TEXT.test(text.trim())) return BINARY_OMITTED;
  return scrubGoogleSecrets(text).replace(/\bdata:[^,\s]+;base64,[A-Za-z0-9+/_=-]+/gi, BINARY_OMITTED);
}

function formatToolResult(raw) {
  const blocks = Array.isArray(raw?.content) ? raw.content : [];
  const texts = blocks.flatMap(block => {
    if (block?.type === 'text' && typeof block.text === 'string') return [resultText(block.text)];
    if (block?.type === 'image' || block?.type === 'audio') return [BINARY_OMITTED];
    if (block?.type === 'resource') return [typeof block.resource?.text === 'string' ? resultText(block.resource.text) : BINARY_OMITTED];
    return [];
  });
  const fallback = raw?.structuredContent ?? (Array.isArray(raw?.content) ? '' : raw);
  return textResult(texts.length ? texts.join('\n') : resultText(fallback), raw?.isError === true);
}

function formatToolError(error) {
  const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code) ? error.code : 'GOOGLE_TOOL_ERROR';
  const message = code === 'GOOGLE_TOOL_ERROR' && !(error instanceof GoogleMcpError)
    ? 'Google Workspace tool call failed.' : scrubGoogleSecrets(error?.message).slice(0, 600);
  // Only trusted Center grant resolution can produce an account picker.
  const accounts = code === 'GOOGLE_ACCOUNT_AMBIGUOUS' ? error.accounts?.slice(0, 16) : undefined;
  return {
    ...textResult(JSON.stringify({ error: { code, message, ...(accounts ? { accounts } : {}) } }), true),
    ...(accounts ? { _meta: { 'pibot/accountChoices': accounts } } : {}),
  };
}

export function createGoogleWorkspaceMcpAdapter({
  accounts, getAssistantBinding, fetchImpl, now = Date.now, onCatalogReady,
  catalogMissTimeoutMs = CATALOG_MISS_TIMEOUT_MS,
}) {
  const catalog = new Map();
  const catalogRequests = new Map();
  const challenges = new Map();
  const lifetime = new AbortController();
  let catalogVersion = 0;
  const policyFor = caller => resolveReadDraftPolicy(caller, getAssistantBinding);
  const requestSignal = signal => signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;

  function readyCatalog(key) {
    const entry = catalog.get(key);
    return entry && now() - entry.fetchedAt < CATALOG_TTL_MS ? entry.tools : undefined;
  }

  function grantsForDiscovery(product) {
    if (typeof accounts.listGrantsForProduct === 'function') {
      return accounts.listGrantsForProduct(product);
    }
    try {
      return [accounts.resolveGrant(undefined, { product })];
    } catch (error) {
      if (error?.code !== 'GOOGLE_ACCOUNT_AMBIGUOUS' || !Array.isArray(error.accounts)) throw error;
      return error.accounts.flatMap(entry => {
        try { return [accounts.resolveGrant(entry.id ?? entry.email, { product })]; }
        catch { return []; }
      });
    }
  }

  function refreshCatalogEntry(product, mode, { force, signal } = {}) {
    const key = `${product}:${mode}`;
    if (lifetime.signal.aborted || (!force && readyCatalog(key))) return;
    const inFlight = catalogRequests.get(key);
    if (inFlight && !inFlight.signal.aborted) return inFlight.pending;
    const deadline = AbortSignal.any([requestSignal(signal), AbortSignal.timeout(CATALOG_REFRESH_TIMEOUT_MS)]);
    const pending = (async () => {
      const prev = catalog.get(key);
      const prevFingerprint = prev?.fingerprint ?? '[]';
      const grants = grantsForDiscovery(product);
      for (const grant of grants) {
        if (deadline.aborted) return;
        try {
          const { tools } = await listGoogleMcpTools({
            url: googleMcpEndpointUrl(product, mode), product, getAccessToken: grant.getAccessToken, fetchImpl,
            elicitationForm: mode === 'interactive' && product !== 'contacts', signal: deadline,
          });
          if (!deadline.aborted && catalogRequests.get(key)?.pending === pending) {
            const fingerprint = JSON.stringify(tools);
            const changed = prevFingerprint !== fingerprint;
            catalog.set(key, { tools, fetchedAt: now(), fingerprint });
            if (changed) {
              catalogVersion += 1;
              onCatalogReady?.(product, mode);
            }
          }
          return;
        } catch {
          if (deadline.aborted) return;
        }
      }
    })().catch(() => {}).finally(() => {
      if (catalogRequests.get(key)?.pending === pending) catalogRequests.delete(key);
    });
    catalogRequests.set(key, { pending, signal: deadline });
    return pending;
  }

  async function refreshCatalog(products, { force = false, signal } = {}) {
    try {
      const requested = new Set(products ?? GOOGLE_PRODUCTS);
      const authorized = accounts.connectedProducts();
      await Promise.all(authorized.filter(product => requested.has(product)).flatMap(product => {
        const modes = product === 'contacts' ? ['interactive'] : ['interactive', 'self'];
        return modes.map(mode => refreshCatalogEntry(product, mode, { force, signal }));
      }));
    } catch {
      // Discovery is best effort and never required to use Center.
    }
  }

  function evictProductCatalog(product) {
    let evictedTools = false;
    for (const key of new Set([...catalog.keys(), ...catalogRequests.keys()])) {
      if (product == null || key.startsWith(`${product}:`)) {
        if (catalog.get(key)?.tools?.length) evictedTools = true;
        catalog.delete(key);
        catalogRequests.delete(key);
      }
    }
    if (evictedTools) catalogVersion += 1;
  }

  async function listTools(caller) {
    try {
      const products = accounts.connectedProducts();
      const policy = policyFor(caller);
      if (!products.length || policy.allowedAccounts?.size === 0 || lifetime.signal.aborted) return { tools: [] };
      const interactive = canInteract(caller, policy);
      const missing = products.filter(product => !readyCatalog(`${product}:${endpointMode(product, interactive)}`));
      if (missing.length) {
        let timer;
        try {
          await Promise.race([
            // Do not pass the short miss-wait timeout into refreshCatalogEntry: let the background
            // discovery finish under CATALOG_REFRESH_TIMEOUT_MS so it can cache tools and call onCatalogReady.
            Promise.all(missing.map(product => refreshCatalogEntry(product, endpointMode(product, interactive)))),
            // Do not hold Host prepare if obtaining an OAuth token takes longer than discovery's budget.
            new Promise(resolve => {
              timer = setTimeout(resolve, catalogMissTimeoutMs);
              timer.unref?.();
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      const currentPolicy = policyFor(caller);
      if (currentPolicy.allowedAccounts?.size === 0 || lifetime.signal.aborted) return { tools: [] };
      return { tools: accounts.connectedProducts().flatMap(product => {
        const mode = endpointMode(product, canInteract(caller, currentPolicy));
        return (readyCatalog(`${product}:${mode}`) ?? []).flatMap(tool => {
          if (typeof tool?.name !== 'string' || !UPSTREAM_TOOL_NAME.test(tool.name) || !isObject(tool.inputSchema)) return [];
          const name = formatGoogleToolName(product, tool.name);
          if (!allowedTool(product, name, currentPolicy.restricted)) return [];
          if (Object.hasOwn(tool.inputSchema.properties ?? {}, 'account')
            || (Array.isArray(tool.inputSchema.required) && tool.inputSchema.required.includes('account'))) {
            console.warn('[google-workspace] Skipped a tool whose upstream schema reserves account:', name);
            return [];
          }
          const inputSchema = structuredClone(tool.inputSchema);
          inputSchema.properties = {
            ...inputSchema.properties,
            account: { type: 'string', description: 'Connected Google account email or ID (required if more than one account can use this tool).' },
          };
          return [{ name, ...(typeof tool.description === 'string' ? { description: tool.description } : {}), inputSchema }];
        });
      }) };
    } catch {
      return { tools: [] };
    }
  }

  function deleteChallenge(challengeId) {
    const entry = challenges.get(challengeId);
    if (!entry) return;
    challenges.delete(challengeId);
    clearTimeout(entry.timer);
  }

  function approvalGrant(caller, entry) {
    const policy = policyFor(caller);
    if (caller?.backgroundProactive === true || policy.restricted || policy.mode !== entry.policyMode) {
      fail('FORBIDDEN', 'The Google tool approval policy has changed.');
    }
    const grant = accounts.getGrantBySub(entry.grantSub);
    if (!grant || grant.email !== entry.account
      || (entry.grantId !== undefined && grant.grantId !== entry.grantId)
      || !grantedGoogleProducts(grant.grantedScopes).includes(entry.product)) {
      fail('GOOGLE_ACCOUNT_NOT_CONNECTED', 'The Google grant for this approval is no longer available.');
    }
    return grant;
  }

  async function invoke(caller, entry, grant, params, { interactive, signal } = {}) {
    const activeSignal = requestSignal(signal);
    const raw = await callGoogleMcp({
      url: entry.url, product: entry.product, getAccessToken: grant.getAccessToken, method: 'tools/call', params,
      fetchImpl, signal: activeSignal, acceptLanguage: entry.acceptLanguage,
      elicitationForm: interactive && entry.product !== 'contacts',
    });
    if (raw?.resultType !== 'input_required') return formatToolResult(raw);
    if (!interactive) {
      fail('GOOGLE_APPROVAL_REQUIRED', 'Google requires human approval. The non-interactive request was skipped.');
    }
    const input = parseGoogleInputRequired(raw);
    activeSignal.throwIfAborted();
    if (!entry.deviceId || !entry.botId || typeof entry.callId !== 'string' || !entry.callId.trim()
      || !entry.callId.isWellFormed() || Buffer.byteLength(entry.callId) > 256) {
      fail('INVALID_ARGUMENT', 'An authenticated tool call ID is required for Google approval.');
    }
    approvalGrant(caller, entry);
    if (challenges.size >= MAX_CHALLENGES) fail('GOOGLE_RATE_LIMITED', 'Too many pending Google approvals.');
    const { requestState } = input;
    const allowedChoices = new Set(input.choices.map(({ value }) => value));
    if (input.choices.length > 8 || allowedChoices.size !== input.choices.length
      || input.choices.some(({ value }) => value.length > 256 || !value.isWellFormed() || value === requestState || scrubGoogleSecrets(value) !== value)) {
      fail('GOOGLE_UNSUPPORTED_ELICITATION', 'Google returned an unsupported approval choice.');
    }
    const safeText = value => scrubGoogleSecrets(value.replaceAll(requestState, '[redacted]')).toWellFormed();
    const title = safeText(input.title);
    const message = safeText(input.message);
    const choices = input.choices.map(({ value, label }) => ({ value, label: safeText(label || value) }));
    if (title.length > 300 || message.length > 4000 || choices.some(({ label }) => label.length > 300)) {
      fail('GOOGLE_APPROVAL_TOO_LARGE', 'Google approval details are too long to display completely. Narrow the request and try again.');
    }
    const challengeId = randomUUID();
    const expiresAt = now() + CHALLENGE_TTL_MS;
    const timer = setTimeout(() => deleteChallenge(challengeId), CHALLENGE_TTL_MS);
    timer.unref();
    challenges.set(challengeId, { ...entry, challengeId, expiresAt, requestState, allowedChoices, timer });
    return {
      kind: 'input_required', challengeId, expiresAt: new Date(expiresAt).toISOString(),
      account: entry.account, product: entry.product, toolName: entry.toolName,
      title, message, choices,
    };
  }

  async function callTool(caller, { name, args = {}, callId, signal }) {
    try {
      const parsed = parseGoogleToolName(name);
      if (!parsed || !UPSTREAM_TOOL_NAME.test(parsed.upstreamName)) fail('INVALID_ARGUMENT', 'Unknown Google Workspace tool name.');
      const { product, upstreamName } = parsed;
      const policy = policyFor(caller);
      if (!allowedTool(product, name, policy.restricted)) fail('FORBIDDEN', 'This Google tool is not available to this caller.');
      const cleanArgs = cleanArguments(args);
      if (policy.restricted && name === DRAFT_TOOL) validateDraft(cleanArgs);
      const grant = accounts.resolveGrant(args.account, { product, allowedAccounts: policy.allowedAccounts });
      const interactive = canInteract(caller, policy);
      const entry = {
        deviceId: caller?.deviceId, botId: caller?.botId, callId, grantSub: grant.sub, grantId: grant.grantId, account: grant.email,
        product, toolName: name, upstreamName, args: cleanArgs, policyMode: policy.mode,
        url: googleMcpEndpointUrl(product, endpointMode(product, interactive)), acceptLanguage: caller?.acceptLanguage,
      };
      return await invoke(caller, entry, grant, { name: upstreamName, arguments: cleanArgs }, { interactive, signal });
    } catch (error) {
      return formatToolError(error);
    }
  }

  async function resumeApproval(caller, { challengeId, callId, choice, cancelled = false, signal }) {
    const entry = challenges.get(challengeId);
    if (!entry || entry.expiresAt <= now()) {
      deleteChallenge(challengeId);
      fail('GOOGLE_APPROVAL_EXPIRED', 'This Google approval has expired or was already used.');
    }
    if (entry.deviceId !== caller?.deviceId || entry.botId !== caller?.botId || entry.callId !== callId) {
      fail('FORBIDDEN', 'Google approval does not belong to this caller.');
    }
    const grant = approvalGrant(caller, entry);
    if (!cancelled && !entry.allowedChoices.has(choice)) fail('INVALID_ARGUMENT', 'Unrecognized Google approval choice.');
    deleteChallenge(challengeId);
    const params = buildGoogleApprovalResumeParams({
      toolName: entry.upstreamName, args: entry.args, requestState: entry.requestState, choice, cancelled,
    });
    try {
      return await invoke(caller, entry, grant, params, { interactive: true, signal });
    } catch (error) {
      return formatToolError(error);
    }
  }

  async function callInternalRead({ sub, account, product, toolName, args, signal }) {
    const name = parseGoogleToolName(toolName) ? toolName : formatGoogleToolName(product, toolName);
    const parsed = parseGoogleToolName(name);
    if (!parsed || parsed.product !== product || name === DRAFT_TOOL || !allowedTool(product, name, true)) {
      fail('FORBIDDEN', 'This Google tool is not permitted for internal reads.');
    }
    if (!sub && !account) fail('INVALID_ARGUMENT', 'An internal Google read needs an account.');
    const grant = sub ? accounts.getGrantBySub(sub) : accounts.resolveGrant(account, { product });
    if (!grant || (sub && account && grant.email !== account.toLowerCase() && grant.id !== account)) {
      fail('GOOGLE_ACCOUNT_NOT_FOUND', 'The Google account for this read is no longer connected.');
    }
    if (!grantedGoogleProducts(grant.grantedScopes).includes(product)) fail('GOOGLE_SCOPE_DENIED', 'The Google product was not granted.');
    const raw = await callGoogleMcp({
      url: googleMcpEndpointUrl(product, endpointMode(product, false)), product, method: 'tools/call',
      params: { name: parsed.upstreamName, arguments: cleanArguments(args) },
      fetchImpl, getAccessToken: grant.getAccessToken, signal: requestSignal(signal), allowWriteRetry: true,
    });
    if (raw?.resultType === 'input_required') fail('GOOGLE_APPROVAL_REQUIRED', 'This Google read requires human approval.');
    if (raw?.isError === true) throw new GoogleMcpError('GOOGLE_TOOL_ERROR', formatToolResult(raw).content[0].text, { product });
    return raw;
  }

  function cancelChallengesForAccount(sub, email) {
    for (const [id, entry] of challenges) {
      if (entry.grantSub === sub || entry.account === email) deleteChallenge(id);
    }
  }

  async function close() {
    lifetime.abort();
    for (const id of challenges.keys()) deleteChallenge(id);
    evictProductCatalog();
  }

  return {
    installationId: GOOGLE_WORKSPACE_INSTALLATION_ID, version: GOOGLE_WORKSPACE_VERSION,
    catalogVersion: () => catalogVersion,
    refreshCatalog, evictProductCatalog, listTools, callTool, resumeApproval, callInternalRead,
    cancelChallengesForAccount, close,
  };
}
