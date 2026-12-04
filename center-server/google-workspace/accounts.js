// Adapted from stablyai/orca@e64e561738d8d465ab459e7e3f9e46d08b6396ea (MIT License, Copyright (c) 2026 Lovecast Inc.)
// Center-side shared Google Web OAuth client & multi-account encrypted grant manager.
//
// Security & architectural invariants:
// - Single Web application OAuth client + shared multi-account pool in Center (no per-Bot toggles).
// - All client secrets and OAuth tokens are stored exclusively under `center-internal-*`
//   credential IDs in Center's encrypted SQLite store (AES-256-GCM + AAD in /data),
//   blocked from generic /api/credentials/:id, device snapshots, and Host turn bundles
//   by `assertPublicCredentialId`.
// - Redirect URI is derived strictly from Center's fixed HTTPS `publicUrl`.
// - All token exchange, refresh, revoke, and API requests go strictly to hardcoded Google
//   endpoints; auth_uri / token_uri in uploaded JSON files are ignored.
// - OAuth sign-in flows are bound to the initiating `ownerKey`, use 5-minute TTL + PKCE S256
//   + single-use `state`, and strictly validate OIDC ID token `iss`, `aud`/`azp`, `exp`,
//   `iat`/`nbf`, `sub`, and verified `email`.
// - Tool calls resolve a current grant for their product and never guess among eligible accounts.

import { randomUUID } from 'node:crypto';
import {
  parseGoogleClientConfigureInput,
  resolveGoogleRedirectUri,
} from './client-config.js';
import {
  GOOGLE_REFRESH_AHEAD_MS,
  GOOGLE_SIGN_IN_TTL_MS,
  GoogleTokenError,
  buildGoogleAuthorizeUrl,
  createPkceSecrets,
  exchangeGoogleCode,
  parseGoogleTokenEndpointIdToken,
  refreshGoogleAccessToken,
  revokeGoogleToken,
} from './token-client.js';
import {
  GOOGLE_SERVICE_CHOICES,
  googleChoices,
  googleSignInScopes,
  grantedGoogleChoices,
  grantedGoogleProducts,
} from '../../center-contract/google-workspace.js';
import { checkGoogleServices } from './scopes-readiness.js';

export const GOOGLE_CLIENT_CREDENTIAL_ID = 'center-internal-google-workspace-client';
export const GOOGLE_ACCOUNTS_CREDENTIAL_ID = 'center-internal-google-workspace-accounts';

const MAX_PENDING_FLOWS = 32;
const MAX_PENDING_PER_OWNER = 8;
const MAX_STORED_FLOWS = 128;
const SETTLED_FLOW_RETENTION_MS = 10 * 60 * 1000;
const CAS_MAX_RETRIES = 4;
const EMAIL_HINT_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const GOOGLE_CALLBACK_REFUSALS = Object.freeze({
  access_denied: 'Google sign-in was cancelled, or access was not allowed.',
  admin_policy_enforced: "Your organization's Google admin blocked this app. Ask them to allow it.",
  org_internal:
    'This Google OAuth app is limited to its own organization. Sign in with an account from that organization.',
});

function fail(code, message, extra) {
  const err = Object.assign(new Error(message), { code });
  if (extra && typeof extra === 'object') {
    Object.assign(err, extra);
  }
  return err;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertStore(store) {
  if (
    !store ||
    typeof store.getCredential !== 'function' ||
    typeof store.putCredential !== 'function' ||
    typeof store.resolveCredential !== 'function' ||
    typeof store.deleteCredential !== 'function'
  ) {
    throw fail('INVALID_ARGUMENT', 'A valid Center credential store is required.');
  }
}

function assertOwnerKey(ownerKey) {
  if (typeof ownerKey !== 'string' || ownerKey.trim().length === 0 || ownerKey.length > 256) {
    throw fail('FORBIDDEN', 'Authenticated owner context is required.');
  }
  return ownerKey.trim();
}

function assertBoundedString(value, name, maxLen = 320) {
  if (typeof value !== 'string') {
    throw fail('INVALID_ARGUMENT', `${name} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) {
    throw fail('INVALID_ARGUMENT', `${name} must be 1-${maxLen} characters.`);
  }
  return trimmed;
}

function assertAllowedKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw fail('INVALID_ARGUMENT', `Unexpected field "${key}" in ${label}.`);
    }
  }
}

function normalizeCallbackParams(input) {
  if (input instanceof URL) {
    return normalizeCallbackParams(input.searchParams);
  }
  if (input instanceof URLSearchParams) {
    const seen = new Set();
    for (const key of input.keys()) {
      if (seen.has(key)) {
        throw fail('INVALID_ARGUMENT', `Duplicate OAuth callback parameter: ${key}`);
      }
      seen.add(key);
    }
    return input;
  }
  if (typeof input === 'string') {
    return normalizeCallbackParams(new URLSearchParams(input));
  }
  if (isPlainObject(input)) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input)) {
      if (Array.isArray(value)) {
        throw fail('INVALID_ARGUMENT', `Duplicate OAuth callback parameter: ${key}`);
      }
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string') {
        throw fail('INVALID_ARGUMENT', `Invalid OAuth callback parameter: ${key}`);
      }
      params.set(key, value);
    }
    return params;
  }
  throw fail('INVALID_ARGUMENT', 'Invalid OAuth callback parameters.');
}

function sanitizeServiceView(entry) {
  return {
    service: entry.service,
    state: entry.state,
    ...(entry.detail ? { detail: entry.detail } : {}),
    ...(entry.enableUrl ? { enableUrl: entry.enableUrl } : {}),
  };
}

function accountView(record) {
  return {
    id: record.id,
    email: record.email,
    status: record.status,
    ...(record.reason ? { reason: record.reason } : {}),
    choices: [...(record.choices ?? [])],
    services: Array.isArray(record.services) ? record.services.map(sanitizeServiceView) : [],
    ...(record.checkedAt !== undefined ? { checkedAt: record.checkedAt } : {}),
    connectedAt: record.connectedAt,
  };
}

function formatExchangeError(error) {
  if (error instanceof GoogleTokenError) {
    if (error.oauthError === 'invalid_client' || error.oauthError === 'unauthorized_client') {
      return 'Google rejected the configured Web OAuth client credentials. Check the client ID and secret in Center.';
    }
    if (error.oauthError === 'redirect_uri_mismatch') {
      return 'Google rejected the callback URL. Verify the Authorized redirect URI in Google Cloud Console matches Center.';
    }
    if (error.oauthError === 'invalid_grant') {
      return 'Google authorization code expired or was already used. Start sign-in again.';
    }
    return `Google sign-in failed (${error.oauthError}).`;
  }
  return "Couldn't complete Google sign-in. Check Center connectivity to Google and try again.";
}

function uniqueNonEmptyStrings(items) {
  const result = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

export function connectedGoogleProducts(records) {
  const scopes = records.filter(record => record?.status === 'connected').flatMap(record => record.grantedScopes ?? []);
  return grantedGoogleProducts(scopes).sort();
}

export function openGoogleAccounts({
  store,
  publicUrl,
  fetchImpl,
  now = Date.now,
  onPurgeGrant,
  onReconnectRequired,
  onAccountRenamed,
  onAccountConnected,
}) {
  assertStore(store);
  const runTx = typeof store.transaction === 'function' ? fn => store.transaction(fn) : fn => fn();
  const redirectUri = resolveGoogleRedirectUri(publicUrl);
  const http = fetchImpl ?? ((input, init) => fetch(input, init));
  if (typeof http !== 'function') {
    throw fail('INVALID_ARGUMENT', 'fetchImpl must be a function.');
  }
  if (typeof now !== 'function') {
    throw fail('INVALID_ARGUMENT', 'now must be a function.');
  }

  const serviceAbort = new AbortController();
  const flowsById = new Map();
  const statesByValue = new Map();
  const refreshInFlight = new Map();
  const removedAtBySub = new Map();
  let opSeq = 0;
  let closed = false;

  function assertOpen() {
    if (closed) {
      throw fail('INVALID_STATE', 'Google accounts service is closed.');
    }
  }

  function readInternalRecord(credentialId) {
    const meta = store.getCredential(credentialId);
    if (!meta || !meta.configured) {
      return { revision: meta?.revision ?? null, data: null };
    }
    let parsed;
    try {
      parsed = JSON.parse(store.resolveCredential(credentialId));
    } catch {
      throw fail('INTERNAL_ERROR', 'Stored Google workspace state is unreadable.');
    }
    if (!isPlainObject(parsed)) {
      throw fail('INTERNAL_ERROR', 'Stored Google workspace state is corrupted.');
    }
    return { revision: meta.revision, data: parsed };
  }

  function mutateInternalRecord(credentialId, updater) {
    for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt += 1) {
      const { revision, data } = readInternalRecord(credentialId);
      const next = updater(data);
      if (next === undefined) {
        return data;
      }
      try {
        store.putCredential(credentialId, {
          expectedRevision: revision,
          value: JSON.stringify(next),
        });
        return next;
      } catch (err) {
        if (err?.code === 'REVISION_CONFLICT' && attempt < CAS_MAX_RETRIES - 1) {
          continue;
        }
        throw err;
      }
    }
    throw fail('REVISION_CONFLICT', 'Concurrent update to Google workspace state.');
  }

  function readClientConfig() {
    const { data } = readInternalRecord(GOOGLE_CLIENT_CREDENTIAL_ID);
    if (!data || typeof data.clientId !== 'string' || typeof data.clientSecret !== 'string') {
      return null;
    }
    return data;
  }

  function readAccountsMap() {
    const { data } = readInternalRecord(GOOGLE_ACCOUNTS_CREDENTIAL_ID);
    if (!data || !isPlainObject(data.accounts)) {
      return {};
    }
    return data.accounts;
  }

  function listAccountRecords() {
    return Object.values(readAccountsMap())
      .filter((entry) => isPlainObject(entry) && typeof entry.id === 'string' && typeof entry.email === 'string')
      .sort((a, b) => a.email.localeCompare(b.email) || a.id.localeCompare(b.id));
  }

  function findAccountRecord(accountsMap, identifier) {
    const trimmed = identifier.trim();
    if (!trimmed) return null;
    if (Object.hasOwn(accountsMap, trimmed)) {
      return accountsMap[trimmed];
    }
    const lower = trimmed.toLowerCase();
    for (const record of Object.values(accountsMap)) {
      if (isPlainObject(record) && record.email === lower) {
        return record;
      }
    }
    return null;
  }

  function clientView(client) {
    if (!client) {
      return {
        configured: false,
        redirectUri,
      };
    }
    return {
      configured: true,
      clientId: client.clientId,
      ...(client.projectId ? { projectId: client.projectId } : {}),
      redirectUri,
      ...(client.savedAt !== undefined ? { savedAt: client.savedAt } : {}),
    };
  }

  function status() {
    const client = readClientConfig();
    const accounts = listAccountRecords().map(accountView);
    return {
      client: clientView(client),
      accounts,
    };
  }

  function wasRemovedAfterFlowStart(sub, flow) {
    if (!sub) return false;
    const entry = removedAtBySub.get(sub);
    if (!entry) return false;
    return flow.createdAt < entry.at || (flow.createdAt === entry.at && flow.createdSeq < entry.seq);
  }

  function cancelFlowsForRemovedAccount({ sub, email, nowMs = now() }) {
    const lowerEmail = typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null;
    if (sub) {
      removedAtBySub.set(sub, { at: nowMs, seq: ++opSeq });
    }
    for (const flow of flowsById.values()) {
      if (flow.phase !== 'pending') continue;
      const matchesSub = Boolean(sub) && (flow.expectedSub === sub || flow.resolvedSub === sub);
      const matchesEmail = Boolean(lowerEmail) && (flow.expectedEmail === lowerEmail || flow.resolvedEmail === lowerEmail);
      if (!matchesSub && !matchesEmail) continue;
      statesByValue.delete(flow.state);
      flow.cancelled = true;
      flow.phase = 'cancelled';
      flow.error = 'Google sign-in was cancelled because the account was removed.';
      flow.settledAt = nowMs;
      flow.abortController.abort();
    }
  }

  function revokeCancelledFlowToken(flow, tokens, identitySub) {
    const tokenToRevoke = tokens?.refreshToken ?? tokens?.accessToken;
    if (!tokenToRevoke) return;
    let resolvedSub = identitySub ?? flow.resolvedSub ?? null;
    if (!resolvedSub && tokens?.idToken) {
      try {
        resolvedSub = parseGoogleTokenEndpointIdToken(tokens, {
          expectedClientId: flow.client.clientId,
          nowMs: now(),
        }).sub;
      } catch {
        // Fall back to expectedSub check if the ID token cannot be parsed.
      }
    }
    if (flow.expectedSub && resolvedSub && resolvedSub !== flow.expectedSub) {
      return;
    }
    let accountsMap;
    try {
      accountsMap = readAccountsMap();
    } catch {
      return;
    }
    const resolvedAccount = resolvedSub && Object.hasOwn(accountsMap, resolvedSub)
      ? accountsMap[resolvedSub]
      : null;
    const expectedAccount = flow.expectedSub && Object.hasOwn(accountsMap, flow.expectedSub)
      ? accountsMap[flow.expectedSub]
      : null;
    const shouldRevoke = resolvedSub
      ? resolvedAccount?.status !== 'connected'
      : (!flow.expectedSub || expectedAccount?.status !== 'connected');
    if (shouldRevoke) {
      void revokeGoogleToken(http, tokenToRevoke).catch(() => {});
    }
  }

  function pruneFlows(currentNow = now()) {
    for (const [sub, entry] of removedAtBySub.entries()) {
      if (currentNow - entry.at >= SETTLED_FLOW_RETENTION_MS) {
        removedAtBySub.delete(sub);
      }
    }
    for (const flow of flowsById.values()) {
      if (flow.phase === 'pending' && !flow.consuming && currentNow >= flow.expiresAt) {
        statesByValue.delete(flow.state);
        flow.phase = 'failed';
        flow.error = 'Google sign-in expired. Start again.';
        flow.settledAt = currentNow;
      }
    }
    for (const [id, flow] of flowsById.entries()) {
      if (
        flow.phase !== 'pending' &&
        flow.settledAt !== null &&
        currentNow - flow.settledAt >= SETTLED_FLOW_RETENTION_MS
      ) {
        flowsById.delete(id);
      }
    }
    if (flowsById.size > MAX_STORED_FLOWS) {
      for (const [id, flow] of flowsById.entries()) {
        if (flow.phase !== 'pending') {
          flowsById.delete(id);
          if (flowsById.size <= MAX_STORED_FLOWS) break;
        }
      }
    }
  }

  function flowView(flow) {
    return {
      flowId: flow.flowId,
      phase: flow.phase,
      ...(flow.error ? { error: flow.error } : {}),
      ...(flow.account ? { account: flow.account } : {}),
    };
  }

  function getOwnedFlow(flowId, ownerKey) {
    const id = assertBoundedString(flowId, 'flowId', 128);
    pruneFlows();
    const flow = flowsById.get(id);
    if (!flow || flow.ownerKey !== ownerKey) {
      throw fail('NOT_FOUND', 'Google OAuth flow not found.');
    }
    return flow;
  }

  function configure(input) {
    const parsed = parseGoogleClientConfigureInput(input, redirectUri);
    const saved = {
      version: 1,
      clientId: parsed.clientId,
      clientSecret: parsed.clientSecret,
      ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
      savedAt: now(),
    };
    mutateInternalRecord(GOOGLE_CLIENT_CREDENTIAL_ID, (current) => {
      if (input.ifUnconfigured === true && current) {
        throw fail('REQUEST_CONFLICT', 'Center already has a Google Web OAuth client. Initial configuration will not replace it.');
      }
      return saved;
    });
    return status();
  }

  function authorize(input, ownerKey) {
    const body = input === undefined || input === null ? {} : input;
    if (!isPlainObject(body)) {
      throw fail('INVALID_ARGUMENT', 'Expected an authorization request object.');
    }
    assertAllowedKeys(body, new Set(['choices', 'account']), 'authorize');

    const client = readClientConfig();
    if (!client) {
      throw fail('INVALID_STATE', 'Configure a Google Web OAuth client in Center first.');
    }

    const currentNow = now();
    pruneFlows(currentNow);

    let totalPending = 0;
    let ownerPending = 0;
    for (const existingFlow of flowsById.values()) {
      if (existingFlow.phase === 'pending') {
        totalPending += 1;
        if (existingFlow.ownerKey === ownerKey) ownerPending += 1;
      }
    }
    if (totalPending >= MAX_PENDING_FLOWS || ownerPending >= MAX_PENDING_PER_OWNER) {
      throw fail('REQUEST_CONFLICT', 'Too many pending Google sign-in flows. Finish or cancel one first.');
    }

    const accountsMap = readAccountsMap();
    let existingAccount = null;
    let loginHint;
    if (body.account !== undefined && body.account !== null && body.account !== '') {
      const accountRef = assertBoundedString(body.account, 'account', 320);
      existingAccount = findAccountRecord(accountsMap, accountRef);
      if (existingAccount) {
        loginHint = existingAccount.email;
      } else if (EMAIL_HINT_PATTERN.test(accountRef)) {
        loginHint = accountRef.toLowerCase();
      } else {
        throw fail('NOT_FOUND', 'Google account not found.');
      }
    }

    const existingChoices = Array.isArray(existingAccount?.choices)
      ? existingAccount.choices
      : existingAccount
        ? grantedGoogleChoices(existingAccount.grantedScopes ?? [])
        : [];

    let requestedChoices;
    if (body.choices !== undefined) {
      if (!Array.isArray(body.choices) || body.choices.length === 0) {
        throw fail('INVALID_ARGUMENT', 'choices must be a non-empty array of Google service groups.');
      }
      for (const item of body.choices) {
        if (typeof item !== 'string' || !GOOGLE_SERVICE_CHOICES.includes(item)) {
          throw fail('INVALID_ARGUMENT', `Invalid Google service choice: ${String(item)}`);
        }
      }
      requestedChoices = body.choices;
    } else {
      requestedChoices = existingChoices.length > 0 ? existingChoices : GOOGLE_SERVICE_CHOICES;
    }

    const choices = googleChoices([...requestedChoices, ...existingChoices]);
    const scopes = googleSignInScopes(choices);
    const { state, codeVerifier, codeChallenge } = createPkceSecrets();
    const flowId = randomUUID();
    const expiresAt = currentNow + GOOGLE_SIGN_IN_TTL_MS;

    const authorizationUrl = buildGoogleAuthorizeUrl({
      clientId: client.clientId,
      redirectUri,
      scopes,
      state,
      codeChallenge,
      loginHint,
    });

    const flow = {
      flowId,
      ownerKey,
      state,
      codeVerifier,
      choices,
      client: {
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        ...(client.projectId ? { projectId: client.projectId } : {}),
      },
      createdAt: currentNow,
      createdSeq: ++opSeq,
      expectedSub: existingAccount ? (existingAccount.sub ?? existingAccount.id) : null,
      expectedGrantId: existingAccount?.grantId ?? null,
      expectedEmail: existingAccount?.email?.toLowerCase() ?? loginHint ?? null,
      resolvedSub: null,
      resolvedEmail: null,
      expiresAt,
      phase: 'pending',
      consuming: false,
      cancelled: false,
      error: null,
      account: null,
      settledAt: null,
      abortController: new AbortController(),
    };

    flowsById.set(flowId, flow);
    statesByValue.set(state, flow);

    return {
      flowId,
      authorizationUrl,
      expiresAt,
    };
  }

  function inspectFlow(input, ownerKey) {
    if (!isPlainObject(input)) {
      throw fail('INVALID_ARGUMENT', 'Expected a flow lookup object.');
    }
    assertAllowedKeys(input, new Set(['flowId']), 'flow');
    const flow = getOwnedFlow(input.flowId, ownerKey);
    return flowView(flow);
  }

  function cancelFlow(input, ownerKey) {
    if (!isPlainObject(input)) {
      throw fail('INVALID_ARGUMENT', 'Expected a cancel request object.');
    }
    assertAllowedKeys(input, new Set(['flowId']), 'cancel');
    const flow = getOwnedFlow(input.flowId, ownerKey);
    if (flow.phase === 'pending') {
      statesByValue.delete(flow.state);
      flow.cancelled = true;
      flow.phase = 'cancelled';
      flow.settledAt = now();
      flow.abortController.abort();
    }
    return flowView(flow);
  }

  async function callback(searchParams) {
    const params = normalizeCallbackParams(searchParams);
    const state = params.get('state');
    if (!state) {
      throw fail('INVALID_ARGUMENT', 'Missing OAuth state.');
    }

    const flow = statesByValue.get(state);
    if (!flow) {
      throw fail('INVALID_ARGUMENT', 'Invalid, expired, or already used OAuth state.');
    }
    // Single-use consumption synchronously before any await.
    statesByValue.delete(state);

    if (closed) {
      throw fail('INVALID_STATE', 'Google accounts service is closed.');
    }
    if (flow.cancelled || flow.phase !== 'pending') {
      throw fail('INVALID_STATE', 'Google OAuth flow is no longer active.');
    }
    const receivedAt = now();
    if (receivedAt >= flow.expiresAt) {
      flow.phase = 'failed';
      flow.error = 'Google sign-in expired. Start again.';
      flow.settledAt = receivedAt;
      throw fail('INVALID_STATE', flow.error);
    }

    flow.consuming = true;
    try {
      const oauthError = params.get('error');
      if (oauthError) {
        const message =
          GOOGLE_CALLBACK_REFUSALS[oauthError] ??
          `Google refused the sign-in (${oauthError.slice(0, 64)}).`;
        flow.phase = 'failed';
        flow.error = message;
        flow.settledAt = now();
        return { ok: false, phase: 'failed', error: message };
      }

      const code = params.get('code');
      if (!code) {
        const message = 'Google did not return an authorization code.';
        flow.phase = 'failed';
        flow.error = message;
        flow.settledAt = now();
        return { ok: false, phase: 'failed', error: message };
      }

      const signal = AbortSignal.any([serviceAbort.signal, flow.abortController.signal]);
      let tokens;
      try {
        tokens = await exchangeGoogleCode(
          http,
          flow.client,
          { code, codeVerifier: flow.codeVerifier, redirectUri },
          signal
        );
      } catch (error) {
        if (flow.cancelled || closed) {
          flow.phase = 'cancelled';
          flow.settledAt ??= now();
          return { ok: false, phase: 'cancelled', error: flow.error ?? 'Google sign-in was cancelled.' };
        }
        const message = formatExchangeError(error);
        flow.phase = 'failed';
        flow.error = message;
        flow.settledAt = now();
        return { ok: false, phase: 'failed', error: message };
      }

      if (flow.cancelled || closed) {
        revokeCancelledFlowToken(flow, tokens);
        flow.phase = 'cancelled';
        flow.settledAt ??= now();
        return { ok: false, phase: 'cancelled', error: flow.error ?? 'Google sign-in was cancelled.' };
      }

      let identity;
      try {
        // Trust boundary (OIDC Core §3.1.3.7): `tokens` came directly over TLS from
        // hardcoded GOOGLE_TOKEN_URL via `exchangeGoogleCode` (never frontend-supplied).
        identity = parseGoogleTokenEndpointIdToken(tokens, {
          expectedClientId: flow.client.clientId,
          nowMs: now(),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Google ID token validation failed.';
        flow.phase = 'failed';
        flow.error = message;
        flow.settledAt = now();
        return { ok: false, phase: 'failed', error: message };
      }

      flow.resolvedSub = identity.sub;
      flow.resolvedEmail = identity.email;

      if (flow.expectedSub && identity.sub !== flow.expectedSub) {
        const message = flow.expectedEmail && identity.email !== flow.expectedEmail
          ? `Signed in as ${identity.email}, expected ${flow.expectedEmail}. Select the matching Google account and try again.`
          : 'Signed in with a different Google account than expected. Select the target Google account and try again.';
        flow.phase = 'failed';
        flow.error = message;
        flow.settledAt = now();
        return { ok: false, phase: 'failed', error: message };
      }

      const removedAfterStartBeforeProbe = wasRemovedAfterFlowStart(identity.sub, flow);
      if (flow.cancelled || closed || removedAfterStartBeforeProbe) {
        revokeCancelledFlowToken(flow, tokens, identity.sub);
        flow.cancelled = true;
        flow.phase = 'cancelled';
        flow.error ??= removedAfterStartBeforeProbe
          ? 'Google sign-in was cancelled because the account was removed.'
          : 'Google sign-in was cancelled.';
        flow.settledAt ??= now();
        return { ok: false, phase: 'cancelled', error: flow.error };
      }

      const grantedScopes = uniqueNonEmptyStrings((tokens.scope ?? '').split(/\s+/));
      const choices = googleChoices([
        ...flow.choices,
        ...(readAccountsMap()[identity.sub]?.choices ?? []),
        ...grantedGoogleChoices(grantedScopes),
      ]);
      const services = await checkGoogleServices({
        http, accessToken: tokens.accessToken, grantedScopes, choices, projectId: flow.client.projectId, signal,
      });

      const removedAfterStartAfterProbe = wasRemovedAfterFlowStart(identity.sub, flow);
      if (flow.cancelled || closed || removedAfterStartAfterProbe) {
        revokeCancelledFlowToken(flow, tokens, identity.sub);
        flow.cancelled = true;
        flow.phase = 'cancelled';
        flow.error ??= removedAfterStartAfterProbe
          ? 'Google sign-in was cancelled because the account was removed.'
          : 'Google sign-in was cancelled.';
        flow.settledAt ??= now();
        return { ok: false, phase: 'cancelled', error: flow.error };
      }

      const savedAt = now();
      let savedRecord = null;
      let abortReason = null;
      let wasReconnecting = false;
      let previousEmail = null;
      const replacedRecords = [];
      runTx(() => {
        mutateInternalRecord(GOOGLE_ACCOUNTS_CREDENTIAL_ID, (current) => {
          savedRecord = null;
          abortReason = null;
          wasReconnecting = false;
          previousEmail = null;
          replacedRecords.length = 0;

          if (wasRemovedAfterFlowStart(identity.sub, flow)) {
            abortReason = 'removed';
            return undefined;
          }
          if (flow.cancelled || closed) {
            abortReason = 'cancelled';
            return undefined;
          }
          const accounts = isPlainObject(current?.accounts) ? { ...current.accounts } : {};
          if (flow.expectedSub) {
            const target = Object.hasOwn(accounts, flow.expectedSub) ? accounts[flow.expectedSub] : null;
            if (!target) {
              abortReason = 'removed';
              return undefined;
            }
            if (flow.expectedGrantId && target.grantId !== flow.expectedGrantId) {
              abortReason = 'superseded';
              return undefined;
            }
          }
          const prev = Object.hasOwn(accounts, identity.sub) ? accounts[identity.sub] : null;
          const refreshToken = tokens.refreshToken ?? (prev?.status === 'connected' && prev.client?.clientId === flow.client.clientId
            ? prev.refreshToken
            : null);
          if (!refreshToken) {
            abortReason = 'missing_refresh_token';
            return undefined;
          }
          wasReconnecting = Boolean(prev && prev.status !== 'connected');
          const listeningSinceMs = wasReconnecting
            ? savedAt
            : (typeof prev?.listeningSinceMs === 'number' ? prev.listeningSinceMs : undefined);
          previousEmail = prev?.email && prev.email !== identity.email ? prev.email : null;
          for (const [subKey, existing] of Object.entries(accounts)) {
            if (subKey !== identity.sub && existing?.email === identity.email) {
              replacedRecords.push(existing);
              delete accounts[subKey];
            }
          }
          savedRecord = {
            id: identity.sub,
            sub: identity.sub,
            email: identity.email,
            grantId: randomUUID(),
            client: {
              clientId: flow.client.clientId,
              clientSecret: flow.client.clientSecret,
            },
            ...(flow.client.projectId ? { projectId: flow.client.projectId } : {}),
            refreshToken,
            accessToken: tokens.accessToken,
            expiresAt: savedAt + tokens.expiresIn * 1000,
            grantedScopes,
            choices,
            status: 'connected',
            services: services.map(sanitizeServiceView),
            checkedAt: savedAt,
            connectedAt: typeof prev?.connectedAt === 'number' ? prev.connectedAt : savedAt,
            ...(typeof listeningSinceMs === 'number' ? { listeningSinceMs } : {}),
            updatedAt: savedAt,
          };
          return { version: 1, accounts: { ...accounts, [identity.sub]: savedRecord } };
        });
        if (!savedRecord) return;
        for (const replaced of replacedRecords) {
          store.purgeGoogleAccountData?.({ sub: replaced.sub ?? replaced.id, email: replaced.email, nowMs: savedAt });
        }
        if (previousEmail) {
          store.renameGoogleAccountData?.({ sub: identity.sub, previousEmail, email: identity.email, nowMs: savedAt });
        }
        if (wasReconnecting) {
          store.advanceGoogleAccountListeningSince?.({
            sub: identity.sub,
            email: identity.email,
            listeningSinceMs: savedAt,
            nowMs: savedAt,
          });
        }
      });
      if (!savedRecord) {
        if (abortReason === 'cancelled' || abortReason === 'removed') {
          revokeCancelledFlowToken(flow, tokens, identity.sub);
          flow.cancelled = true;
          flow.phase = 'cancelled';
          flow.error ??= abortReason === 'removed'
            ? 'Google sign-in was cancelled because the account was removed.'
            : 'Google sign-in was cancelled.';
          flow.settledAt ??= now();
          return { ok: false, phase: 'cancelled', error: flow.error };
        }
        if (abortReason === 'superseded') {
          const message = 'Google account state changed during sign-in. Start again.';
          flow.phase = 'failed';
          flow.error = message;
          flow.settledAt = now();
          return { ok: false, phase: 'failed', error: message };
        }
        const message = "Google didn't return a lasting sign-in (missing refresh token). Try again.";
        flow.phase = 'failed';
        flow.error = message;
        flow.settledAt = now();
        return { ok: false, phase: 'failed', error: message };
      }
      refreshInFlight.delete(identity.sub);
      for (const replaced of replacedRecords) {
        const replacedSub = replaced.sub ?? replaced.id;
        refreshInFlight.delete(replacedSub);
        const token = replaced.refreshToken ?? replaced.accessToken;
        try {
          onPurgeGrant?.({ sub: replacedSub, email: replaced.email, reason: 'replaced' });
        } finally {
          if (token) void revokeGoogleToken(http, token, serviceAbort.signal);
        }
      }
      if (previousEmail) {
        onAccountRenamed?.({ sub: identity.sub, previousEmail, email: identity.email });
      }

      const view = accountView(savedRecord);
      flow.account = view;
      flow.phase = 'connected';
      flow.settledAt = savedAt;
      onAccountConnected?.({ sub: identity.sub, email: identity.email, reconnected: wasReconnecting });
      return {
        ok: true,
        phase: 'connected',
        account: view,
      };
    } finally {
      if (flow.phase === 'pending') {
        flow.phase = 'failed';
        flow.error = 'Google sign-in failed.';
        flow.settledAt = now();
      }
    }
  }

  function purgeGrant({ sub, email, reason }) {
    const purgedAt = now();
    let removed = null;
    runTx(() => {
      mutateInternalRecord(GOOGLE_ACCOUNTS_CREDENTIAL_ID, (current) => {
        removed = null;
        const accounts = { ...current?.accounts };
        const candidate = Object.hasOwn(accounts, sub) ? accounts[sub] : null;
        if (!candidate || candidate.email !== email) return undefined;
        removed = candidate;
        delete accounts[sub];
        return { version: 1, accounts };
      });
      if (removed && removed.email === email) {
        store.purgeGoogleAccountData?.({ sub, email, nowMs: purgedAt });
      }
    });
    if (!removed || removed.email !== email) return null;
    if (reason === 'removed') {
      cancelFlowsForRemovedAccount({ sub, email, nowMs: purgedAt });
    }
    refreshInFlight.delete(sub);
    const token = removed.refreshToken ?? removed.accessToken;
    let revocation = null;
    try {
      onPurgeGrant?.({ sub, email, reason });
    } finally {
      if (token) revocation = revokeGoogleToken(http, token, serviceAbort.signal);
    }
    return revocation;
  }

  function markReconnectRequired({ sub, expectedRefreshToken, expectedGrantId, error, reason }) {
    const markedAt = now();
    const resolvedReason = reason ?? 'Google access ended. Reconnect this account in Center.';
    let marked = null;
    runTx(() => {
      mutateInternalRecord(GOOGLE_ACCOUNTS_CREDENTIAL_ID, (current) => {
        marked = null;
        const accounts = isPlainObject(current?.accounts) ? { ...current.accounts } : {};
        const latest = Object.hasOwn(accounts, sub) ? accounts[sub] : null;
        const isCurrentGrant = latest?.status === 'connected'
          && latest.refreshToken === expectedRefreshToken
          && latest.grantId === expectedGrantId;
        if (!isCurrentGrant) {
          return undefined;
        }
        marked = {
          id: latest.id,
          sub: latest.sub ?? sub,
          email: latest.email,
          grantId: randomUUID(),
          ...(latest.client ? { client: latest.client } : {}),
          ...(latest.projectId ? { projectId: latest.projectId } : {}),
          grantedScopes: Array.isArray(latest.grantedScopes) ? latest.grantedScopes : [],
          choices: Array.isArray(latest.choices) ? latest.choices : [],
          status: 'reconnect',
          reason: resolvedReason,
          services: Array.isArray(latest.services) ? latest.services : [],
          ...(latest.checkedAt !== undefined ? { checkedAt: latest.checkedAt } : {}),
          connectedAt: latest.connectedAt,
          ...(typeof latest.listeningSinceMs === 'number' ? { listeningSinceMs: latest.listeningSinceMs } : {}),
          updatedAt: markedAt,
        };
        return { version: 1, accounts: { ...accounts, [sub]: marked } };
      });
      if (marked) {
        store.cancelPendingGoogleAccountEvents?.({
          sub,
          email: marked.email,
          reason: 'GOOGLE_RECONNECT_REQUIRED',
          detail: marked.reason,
          nowMs: markedAt,
        });
      }
    });
    if (!marked) {
      return { outcome: 'superseded' };
    }
    refreshInFlight.delete(sub);
    onReconnectRequired?.({ sub, email: marked.email, reason: error ?? 'invalid_grant' });
    return { outcome: 'ended', reason: resolvedReason };
  }

  async function refreshAccountOnce(accountId, force) {
    const record = readAccountsMap()[accountId];
    if (!record || record.status !== 'connected' || !record.refreshToken) {
      return { outcome: 'none' };
    }
    const currentNow = now();
    const isDue = !record.accessToken || record.expiresAt - currentNow <= GOOGLE_REFRESH_AHEAD_MS;
    if (!force && !isDue) {
      return { outcome: 'fresh' };
    }

    const currentClient = readClientConfig();
    const clientSecret =
      currentClient && currentClient.clientId === record.client.clientId
        ? currentClient.clientSecret
        : record.client.clientSecret;
    const usedRefreshToken = record.refreshToken;

    const refreshed = await refreshGoogleAccessToken(
      http,
      {
        clientId: record.client.clientId,
        clientSecret,
        refreshToken: usedRefreshToken,
      },
      serviceAbort.signal
    );

    if (refreshed.kind === 'offline') {
      return { outcome: 'offline' };
    }

    // A reauthorization may keep the same refresh token, but never the same grant ID.
    const isCurrentGrant = latest => latest?.status === 'connected'
      && latest.refreshToken === usedRefreshToken && latest.grantId === record.grantId;
    if (refreshed.kind === 'client_error') {
      return { outcome: 'client_error', reason: refreshed.reason };
    }
    if (refreshed.kind === 'ended') {
      return markReconnectRequired({
        sub: accountId,
        expectedRefreshToken: usedRefreshToken,
        expectedGrantId: record.grantId,
        error: refreshed.error,
        reason: refreshed.reason,
      });
    }

    let outcome;
    mutateInternalRecord(GOOGLE_ACCOUNTS_CREDENTIAL_ID, (current) => {
      const accounts = { ...current?.accounts };
      const latest = accounts[accountId];
      if (!isCurrentGrant(latest)) {
        outcome = 'superseded';
        return undefined;
      }
      const updatedAt = now();
      accounts[accountId] = {
        ...latest,
        accessToken: refreshed.tokens.accessToken,
        refreshToken: refreshed.tokens.refreshToken ?? latest.refreshToken,
        expiresAt: updatedAt + refreshed.tokens.expiresIn * 1000,
        grantedScopes: refreshed.tokens.scope
          ? uniqueNonEmptyStrings(refreshed.tokens.scope.split(/\s+/))
          : latest.grantedScopes,
        updatedAt,
      };
      outcome = 'refreshed';
      return { version: 1, accounts };
    });
    return { outcome };
  }

  function serializedRefresh(accountId, force) {
    let pending = refreshInFlight.get(accountId);
    if (!pending) {
      pending = refreshAccountOnce(accountId, force).finally(() => {
        if (refreshInFlight.get(accountId) === pending) {
          refreshInFlight.delete(accountId);
        }
      });
      refreshInFlight.set(accountId, pending);
    }
    return pending;
  }

  function currentGrant(accountId, grantId, product) {
    const record = readAccountsMap()[accountId];
    if (!record || record.grantId !== grantId) {
      throw fail('GOOGLE_ACCOUNT_NOT_FOUND', 'Google account grant is no longer connected in Center.');
    }
    if (record.status !== 'connected' || !record.refreshToken) {
      throw fail('GOOGLE_RECONNECT_REQUIRED', record.reason ?? 'Google access ended. Reconnect this account in Center.');
    }
    if (product && !grantedGoogleProducts(record.grantedScopes ?? []).includes(product)) {
      throw fail('GOOGLE_SCOPE_DENIED', 'This account has not granted the required Google product access.');
    }
    return record;
  }

  async function getAccessTokenForAccount(accountId, force, grantId, product) {
    assertOpen();
    const initial = currentGrant(accountId, grantId, product);
    if (!force && initial.accessToken && initial.expiresAt - now() > GOOGLE_REFRESH_AHEAD_MS) {
      return initial.accessToken;
    }

    const { outcome, reason } = await serializedRefresh(accountId, force);
    if (outcome === 'ended') throw fail('GOOGLE_RECONNECT_REQUIRED', reason);
    if (outcome === 'client_error') throw fail('GOOGLE_AUTH_FAILED', reason);
    const latest = currentGrant(accountId, grantId, product);
    if (outcome === 'offline' && (force || !latest.accessToken || latest.expiresAt <= now())) {
      throw fail('GOOGLE_UNAVAILABLE', "Couldn't reach Google to renew this account's sign-in. Try again later.");
    }
    return latest.accessToken;
  }

  async function probeCatalogForAccount(accountId) {
    const snapshot = readAccountsMap()[accountId];
    if (snapshot?.status !== 'connected') return;
    const services = await checkGoogleServices({
      http,
      getAccessToken: force => getAccessTokenForAccount(accountId, force, snapshot.grantId),
      grantedScopes: snapshot.grantedScopes,
      choices: snapshot.choices,
      projectId: snapshot.projectId,
      signal: serviceAbort.signal,
    });

    const checkedAt = now();
    mutateInternalRecord(GOOGLE_ACCOUNTS_CREDENTIAL_ID, (current) => {
      const latest = current?.accounts?.[accountId];
      if (latest?.status !== 'connected' || latest.grantId !== snapshot.grantId) return undefined;
      return { version: 1, accounts: { ...current.accounts, [accountId]: { ...latest, services, checkedAt } } };
    });
    return services;
  }

  async function check(input) {
    const body = input === undefined || input === null ? {} : input;
    if (!isPlainObject(body)) {
      throw fail('INVALID_ARGUMENT', 'Expected a check request object.');
    }
    assertAllowedKeys(body, new Set(['account']), 'check');

    const accountsMap = readAccountsMap();
    if (body.account !== undefined && body.account !== null && body.account !== '') {
      const ref = assertBoundedString(body.account, 'account', 320);
      const target = findAccountRecord(accountsMap, ref);
      if (!target) {
        throw fail('NOT_FOUND', 'Google account not found.');
      }
      await probeCatalogForAccount(target.id);
      const updated = readAccountsMap()[target.id];
      const currentStatus = status();
      return {
        ...currentStatus,
        ...(updated ? { account: accountView(updated) } : {}),
      };
    }

    await Promise.all(listAccountRecords().map(record => probeCatalogForAccount(record.id)));
    return status();
  }

  async function remove(input) {
    if (!isPlainObject(input)) {
      throw fail('INVALID_ARGUMENT', 'Expected a remove request object.');
    }
    assertAllowedKeys(input, new Set(['account', 'revoke']), 'remove');

    const accountRef = assertBoundedString(input.account, 'account', 320);
    if (input.revoke !== undefined && input.revoke !== true) {
      throw fail('INVALID_ARGUMENT', 'Removing a Google account also attempts to revoke its Google grant.');
    }
    const record = findAccountRecord(readAccountsMap(), accountRef);
    if (!record) throw fail('NOT_FOUND', 'Google account not found.');
    const result = await purgeGrant({ sub: record.id, email: record.email, reason: 'removed' });
    return {
      removed: true,
      accountId: record.id,
      email: record.email,
      revokeRequested: true,
      revoked: result?.ok ?? null,
      revokeStatus: !result ? 'no-token' : result.ok ? 'revoked' : 'failed',
      ...(result && !result.ok ? { revokeError: result.reason } : {}),
    };
  }

  async function manage(action, input, ownerKey) {
    if (action === 'status') {
      return status();
    }
    assertOpen();
    const owner = assertOwnerKey(ownerKey);
    switch (action) {
      case 'configure':
        return configure(input);
      case 'authorize':
        return authorize(input, owner);
      case 'flow':
        return inspectFlow(input, owner);
      case 'cancel':
        return cancelFlow(input, owner);
      case 'check':
        return check(input);
      case 'remove':
        return remove(input);
      default:
        throw fail('INVALID_ARGUMENT', `Unsupported Google accounts action: ${String(action)}`);
    }
  }

  function connectedProducts() {
    return connectedGoogleProducts(listAccountRecords());
  }

  function grantView(record, product) {
    const { id, sub, email, projectId, grantedScopes = [], grantId, listeningSinceMs } = record;
    return {
      id, sub, email, projectId, grantedScopes, grantId,
      ...(typeof listeningSinceMs === 'number' ? { listeningSinceMs } : {}),
      getAccessToken: force => getAccessTokenForAccount(id, force === true, grantId, product),
    };
  }

  function listGrantsForProduct(product) {
    assertOpen();
    const candidates = listAccountRecords().filter(
      record => record.status === 'connected' && grantedGoogleProducts(record.grantedScopes ?? []).includes(product),
    );
    const serviceState = record => record.services?.find(item => item.service === product)?.state;
    const rank = record => (serviceState(record) === 'ready' ? 0 : serviceState(record) ? 2 : 1);
    candidates.sort((a, b) => rank(a) - rank(b) || a.email.localeCompare(b.email));
    return candidates.map(record => grantView(record, product));
  }

  function resolveGrant(account, { product, allowedAccounts } = {}) {
    assertOpen();
    const allowed = allowedAccounts == null ? null : new Set(Array.from(allowedAccounts, ref => ref.toLowerCase()));
    const connected = listAccountRecords().filter(record => record.status === 'connected'
      && (!allowed || allowed.has(record.email.toLowerCase()) || allowed.has(record.id.toLowerCase())));
    const hasProduct = record => !product || grantedGoogleProducts(record.grantedScopes ?? []).includes(product);
    if (account != null && account !== '') {
      const ref = assertBoundedString(account, 'account');
      if (/[\x00-\x1f\x7f]/.test(ref)) throw fail('INVALID_ARGUMENT', 'Invalid Google account identifier.');
      const record = connected.find(entry => entry.id === ref || entry.email.toLowerCase() === ref.toLowerCase());
      if (!record) {
        throw fail(allowed ? 'FORBIDDEN' : 'GOOGLE_ACCOUNT_NOT_FOUND', 'The selected Google account is not available.');
      }
      if (!hasProduct(record)) throw fail('GOOGLE_SCOPE_DENIED', 'This account has not granted the required Google product access.');
      return grantView(record, product);
    }
    if (!connected.length) {
      throw fail(allowed ? 'FORBIDDEN' : 'GOOGLE_ACCOUNT_NOT_CONNECTED', 'No eligible Google account is connected in Center.');
    }
    const candidates = connected.filter(hasProduct);
    if (!candidates.length) throw fail('GOOGLE_SCOPE_DENIED', 'No eligible account has granted this Google product access.');
    if (candidates.length > 1) {
      throw fail('GOOGLE_ACCOUNT_AMBIGUOUS', 'Specify which Google account to use.', {
        accounts: candidates.map(({ id, email, status }) => ({ id, email, status })),
      });
    }
    return grantView(candidates[0], product);
  }

  function getGrantBySub(sub) {
    assertOpen();
    const accounts = readAccountsMap();
    const record = Object.hasOwn(accounts, sub) ? accounts[sub] : null;
    return record?.status === 'connected' ? grantView(record) : null;
  }

  function close() {
    if (closed) return;
    closed = true;
    const closedAt = now();
    serviceAbort.abort();
    for (const flow of flowsById.values()) {
      if (flow.phase === 'pending') {
        flow.cancelled = true;
        flow.phase = 'cancelled';
        flow.settledAt = closedAt;
        flow.abortController.abort();
      }
    }
    statesByValue.clear();
  }

  return {
    status,
    manage,
    callback,
    connectedProducts,
    listGrantsForProduct,
    resolveGrant,
    getGrantBySub,
    probeCatalogForAccount,
    setOnPurgeGrant(fn) { onPurgeGrant = fn; },
    setOnReconnectRequired(fn) { onReconnectRequired = fn; },
    setOnAccountRenamed(fn) { onAccountRenamed = fn; },
    setOnAccountConnected(fn) { onAccountConnected = fn; },
    close,
  };
}
