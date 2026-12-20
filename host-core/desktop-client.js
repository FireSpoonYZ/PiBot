// host-core/desktop-client.js
// Module 17: client-only Node broker for the desktop Tauri client.
// Reuses existing fixed control clients (createLocalControlAdapter,
// openRemoteControl), pending outbox (openPendingClient), and private UI state
// store (openDesktopUiStore). Never starts a Host, Runtime, or model loop;
// close/disconnect aborts client transports and observations only.
import fs from 'node:fs';
import path from 'node:path';
import { connectCenter, validateCenterUrl } from './center-client.js';
import { CENTER_FILES_SSE_EVENT } from '../center-contract/files.js';
import {
  CENTER_BOT_DIRECTORY_CHANGED_EVENT,
  CENTER_HOST_CAPABILITIES_EVENT,
  CENTER_TASKS_CHANGED_EVENT,
  normalizeTaskChangesResult,
} from '../center-contract/host-events.js';
import { createHash } from 'node:crypto';
import { assertId } from './message-protocol.js';
import { assertPendingBusinessKey, assertUuid } from './pending-store.js';
import { openPendingClient } from './pending-client.js';
import { BROWSER_SETUP_ERROR_CODES } from './browser-setup-protocol.js';
import { browserEgressIdentityDigest, createBrowserEgressClient } from './bot-browser/egress-client.js';
import { collectBotDirectory } from './bot-directory.js';
import {
  botDirectoryKey,
  compareBotDirectoryEntries,
  copyDirectoryBot,
  createBotSyncState,
} from './bot-directory-sync.js';
import { createLocalControlAdapter } from './local-control-adapter.js';
import { openRemoteControl } from './remote-control-client.js';
import {
  CONTROL_ERROR_CODES,
  CONTROL_OUTCOMES,
  CONTROL_CLIENT_TIMEOUT_MS,
  controlBrokerTimeoutMs,
  normalizeControlCall,
} from './remote-control-protocol.js';
import {
  LIVE_MAX_CLIENT_SUBSCRIPTIONS,
  LIVE_MAX_CLIENT_SCOPE_SUBSCRIPTIONS,
  normalizeLiveTarget,
} from './remote-live-protocol.js';
import { parseRelayUrl, assertDeviceToken, isCertificateError } from './relay-protocol.js';
import {
  openDesktopUiStore,
  validateLocalControlUrl,
} from './desktop-ui-store.js';

export const DESKTOP_MAX_OBSERVATIONS = LIVE_MAX_CLIENT_SUBSCRIPTIONS; // 8
export const DESKTOP_MAX_SCOPE_OBSERVATIONS = LIVE_MAX_CLIENT_SCOPE_SUBSCRIPTIONS; // 32
export const DESKTOP_CALL_TIMEOUT_MS = CONTROL_CLIENT_TIMEOUT_MS; // 25000 for ordinary calls
export const INTENT_METHODS = new Set([
  'createBot',
  'createScope',
  'updateScope',
  'deleteScope',
  'setPrimaryBot',
  'archiveBot',
  'unarchiveBot',
  'deleteBot',
]);
const MAX_CA_PEM_BYTES = 65536; // 64 KiB
const MAX_ERROR_MESSAGE_BYTES = 512;
const STABLE_ERROR_CODES = new Set([...CONTROL_ERROR_CODES, 'REPLACED', 'PENDING_BUSY', 'CERTIFICATE_ERROR', 'OAUTH_ACCESS_REVOKED']);
const BROWSER_SETUP_RESPONDED_CODES = new Set(BROWSER_SETUP_ERROR_CODES);
const ADMIN_REQUEST_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const LOCAL_OFFLINE_OPS = new Set(['pending_enqueue', 'pending_get', 'pending_list', 'pending_cancel', 'ui_get', 'ui_set']);
const CENTER_LIFECYCLE_OPS = new Set(['center_connect', 'center_status', 'center_disconnect', 'center_store', 'status', 'disconnect', 'unobserve']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function brokerError(code, outcome, message) {
  const safeCode = typeof code === 'string' && STABLE_ERROR_CODES.has(code) ? code : 'INTERNAL';
  const safeOutcome = typeof outcome === 'string' && CONTROL_OUTCOMES.has(outcome) ? outcome : 'unconfirmed';
  const defaultMsg = `desktop client ${safeCode.toLowerCase().replace(/_/g, ' ')} (${safeOutcome})`;
  let safeMessage = typeof message === 'string' && message.isWellFormed() && message.trim() !== ''
    ? message
    : defaultMsg;
  if (Buffer.byteLength(safeMessage, 'utf8') > MAX_ERROR_MESSAGE_BYTES) {
    safeMessage = defaultMsg;
  }
  const err = new Error(safeMessage);
  err.name = 'DesktopClientError';
  err.code = safeCode;
  err.outcome = safeOutcome;
  return err;
}

function invalid(message) {
  return brokerError('INVALID_ARGUMENT', 'not-sent', message);
}

function rejectUnknownFields(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw invalid(`${label} has unknown field: ${key}`);
    }
  }
}

export function normalizeDesktopError(err, fallbackOutcome = 'unconfirmed') {
  if (err && err.name === 'DesktopClientError' && STABLE_ERROR_CODES.has(err.code) && CONTROL_OUTCOMES.has(err.outcome)) {
    return { code: err.code, message: err.message, outcome: err.outcome };
  }
  const rawCode = err && typeof err.code === 'string' ? err.code : null;
  const code = rawCode && STABLE_ERROR_CODES.has(rawCode) ? rawCode : 'INTERNAL';
  let outcome = fallbackOutcome;
  if (err && typeof err.outcome === 'string' && CONTROL_OUTCOMES.has(err.outcome)) {
    outcome = err.outcome;
  } else if (code === 'INVALID_ARGUMENT' || code === 'REQUEST_TOO_LARGE' || code === 'NOT_CONNECTED' || code === 'RPC_BUSY') {
    outcome = 'not-sent';
  } else if (
    code === 'REQUEST_CONFLICT' ||
    code === 'REVISION_CONFLICT' ||
    code === 'UNSUPPORTED_SCHEMA' ||
    code === 'STORE_FAILED' ||
    code === 'PENDING_BUSY' ||
    code === 'PRIMARY_BOT_PROTECTED' ||
    code === 'BOT_ARCHIVED' ||
    code === 'INVALID_STATE' ||
    code === 'OAUTH_ACCESS_REVOKED' ||
    code === 'CONTROL_UNAUTHORIZED' ||
    code === 'NOT_FOUND' ||
    code === 'FORBIDDEN' ||
    code === 'BAD_RESPONSE' ||
    BROWSER_SETUP_RESPONDED_CODES.has(code)
  ) {
    outcome = 'responded';
  }
  const defaultMsg = `desktop client ${code.toLowerCase().replace(/_/g, ' ')} (${outcome})`;
  const message =
    code !== 'INTERNAL' && err && typeof err.message === 'string' && err.message.isWellFormed() && err.message.trim() !== '' &&
    Buffer.byteLength(err.message, 'utf8') <= MAX_ERROR_MESSAGE_BYTES
      ? err.message
      : defaultMsg;
  return { code, message, outcome };
}

function validateCaPem(ca) {
  if (
    typeof ca !== 'string' ||
    !ca.isWellFormed() ||
    ca.trim() === '' ||
    Buffer.byteLength(ca, 'utf8') > MAX_CA_PEM_BYTES ||
    !ca.includes('-----BEGIN CERTIFICATE-----') ||
    !ca.includes('-----END CERTIFICATE-----')
  ) {
    throw invalid('ca must be a valid PEM certificate string of at most 64 KiB');
  }
  return ca;
}

function normalizeConnectionInput(raw) {
  if (!isPlainObject(raw)) throw invalid('connection must be a plain object');
  if (raw.kind === 'local') {
    rejectUnknownFields(raw, new Set(['kind', 'url', 'token', 'expectedDeviceId']), 'local connection');
    const url = validateLocalControlUrl(raw.url);
    try {
      assertDeviceToken(raw.token);
    } catch {
      throw invalid('token must be a URL-safe string of 32-512 characters');
    }
    let expectedDeviceId;
    if (raw.expectedDeviceId !== undefined) {
      try {
        assertId(raw.expectedDeviceId, 'expectedDeviceId');
      } catch (err) {
        throw invalid(err.message);
      }
      expectedDeviceId = raw.expectedDeviceId;
    }
    return {
      kind: 'local',
      url,
      token: raw.token,
      ...(expectedDeviceId !== undefined ? { expectedDeviceId } : {}),
    };
  }
  if (raw.kind === 'relay') {
    rejectUnknownFields(raw, new Set(['kind', 'url', 'deviceId', 'token', 'ca']), 'relay connection');
    try {
      parseRelayUrl(raw.url);
    } catch (err) {
      throw invalid(err.message);
    }
    try {
      assertId(raw.deviceId, 'deviceId');
    } catch (err) {
      throw invalid(err.message);
    }
    try {
      assertDeviceToken(raw.token);
    } catch {
      throw invalid('token must be a URL-safe string of 32-512 characters');
    }
    let ca;
    if (raw.ca !== undefined) {
      ca = validateCaPem(raw.ca);
    }
    return {
      kind: 'relay',
      url: raw.url,
      deviceId: raw.deviceId,
      token: raw.token,
      ...(ca !== undefined ? { ca } : {}),
    };
  }
  throw invalid("connection.kind must be 'local' or 'relay'");
}

export function derivePendingProfileKey(connection) {
  const tuple = connection.kind === 'local'
    ? ['local', connection.url, '']
    : ['relay', connection.url, connection.deviceId];
  return createHash('sha256').update(JSON.stringify(tuple), 'utf8').digest('hex');
}

function redactConnection(conn, resolvedDeviceId) {
  if (!conn) return null;
  if (conn.kind === 'local') {
    const out = { kind: 'local', url: conn.url };
    if (conn.expectedDeviceId !== undefined) out.expectedDeviceId = conn.expectedDeviceId;
    if (resolvedDeviceId) out.deviceId = resolvedDeviceId;
    return out;
  }
  return {
    kind: 'relay',
    url: conn.url,
    deviceId: conn.deviceId,
  };
}

function withCallTimeout(parentSignal, ms) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  let onParentAbort = null;
  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else {
      onParentAbort = () => controller.abort();
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      if (onParentAbort && parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

export function openDesktopClient(options) {
  if (!isPlainObject(options)) {
    throw invalid('openDesktopClient: options must be a plain object');
  }
  rejectUnknownFields(options, new Set(['dataRoot', 'onEvent', 'persistCenterCredentials']), 'openDesktopClient options');
  const { dataRoot, onEvent, persistCenterCredentials = true } = options;
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '' || !path.isAbsolute(dataRoot)) {
    throw invalid('openDesktopClient: dataRoot must be a non-empty absolute path');
  }
  if (onEvent !== undefined && typeof onEvent !== 'function') {
    throw invalid('openDesktopClient: onEvent must be a function when provided');
  }
  if (typeof persistCenterCredentials !== 'boolean') {
    throw invalid('openDesktopClient: persistCenterCredentials must be a boolean');
  }

  const resolvedDataRoot = path.resolve(dataRoot);
  const uiStore = openDesktopUiStore({ dataRoot: resolvedDataRoot });
  const clientId = uiStore.clientId;
  const emitEvent = onEvent ?? (() => {});
  // Payload-free Center change notification for the page (names only).
  const emitCenterEvent = (event) => {
    if (closed) return;
    try {
      void Promise.resolve(emitEvent({ type: 'center_event', event })).catch(() => {});
    } catch {
      /* ignore event listener errors */
    }
  };
  // Enumerated Center change events forwarded through this broker. All listed
  // events share the same per-connection capabilities announcement lifecycle.
  const DESKTOP_ADVERTISED_CHANGE_EVENTS = [
    CENTER_TASKS_CHANGED_EVENT,
    CENTER_BOT_DIRECTORY_CHANGED_EVENT,
  ];
  let changeFeedAnnounced = false;
  // Center-authoritative incremental bot directory cache, strictly scoped to
  // (centerGeneration, centerClient, sessionGeneration, centerUrl, deviceId).
  let directoryCache = null;
  const resetDirectoryCache = () => {
    directoryCache = null;
  };
  const markDirectoryCacheDirty = (gen, client) => {
    if (
      directoryCache &&
      directoryCache.centerGeneration === gen &&
      directoryCache.centerClient === client
    ) {
      directoryCache.dirty = true;
      directoryCache.relayDevicesDirty = true;
    }
  };
  const announceChangeFeed = (client) => {
    if (closed || !client || centerClient !== client || centerState !== 'ready') return;
    if (!DESKTOP_ADVERTISED_CHANGE_EVENTS.some((name) => client.supportsEvent?.(name) === true)) return;
    changeFeedAnnounced = true;
    emitCenterEvent(CENTER_HOST_CAPABILITIES_EVENT);
  };
  const endChangeFeed = () => {
    if (!changeFeedAnnounced) return;
    changeFeedAnnounced = false;
    emitCenterEvent(CENTER_HOST_CAPABILITIES_EVENT);
  };

  let closed = false;
  let closePromise = null;

  // Connection state & generation fence
  let generation = 0;
  let phase = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'failed'
  let redactedConn = null;
  let lastObservedAt = null;
  let errorCode = null;
  let activeSession = null; // { generation, kind, adapter?, remote?, localDeviceId?, connectController? }
  let localBrowserRoute = null;
  const browserProxies = new Map();
  const browserRenderers = new Map();
  let browserEgressPool = null;
  let browserWindowClosed = false;
  let centerClient = null;
  let centerGeneration = 0;
  let centerState = 'disconnected';
  let centerUrl = '';
  let centerError = null;
  let centerCredentials = null;
  let centerRelayConnection = null;
  let centerAttempt = null;
  let centerAttemptChain = Promise.resolve();
  let centerProbe = null;
  let centerRetryTimer = null;
  let centerRetryCount = 0;
  let selectedCenterKey = null;
  const credentialsFile = path.join(resolvedDataRoot, 'center-credentials.json');

  function readSavedCenterCredentials() {
    if (!persistCenterCredentials) return null;
    try {
      if (!fs.existsSync(credentialsFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(credentialsFile, 'utf8'));
      if (!isPlainObject(parsed) || typeof parsed.url !== 'string' || typeof parsed.deviceId !== 'string' || typeof parsed.deviceToken !== 'string') {
        return null;
      }
      return {
        url: parsed.url,
        deviceId: parsed.deviceId,
        deviceToken: parsed.deviceToken,
        ca: typeof parsed.ca === 'string' ? parsed.ca : '',
        ...(typeof parsed.oauthToken === 'string' && parsed.oauthToken !== '' ? { oauthToken: parsed.oauthToken } : {}),
      };
    } catch {
      return null;
    }
  }

  // strict=false: best-effort persist (normal connect path) — returns whether
  // the record landed. strict=true: throws STORE_FAILED so center_store can
  // report honestly. Writes go through a same-dir unique tmp + atomic rename so
  // a crash never leaves a truncated credentials file.
  function writeSavedCenterCredentials(record, strict = false) {
    const fail = () => {
      if (strict) throw brokerError('STORE_FAILED', 'not-sent', 'failed to persist center credentials');
      return false;
    };
    if (!persistCenterCredentials) return fail();
    const toWrite = {
      url: record.url,
      deviceId: record.deviceId,
      deviceToken: record.deviceToken,
      ca: typeof record.ca === 'string' ? record.ca : '',
      ...(typeof record.oauthToken === 'string' && record.oauthToken !== '' ? { oauthToken: record.oauthToken } : {}),
    };
    const tmpFile = credentialsFile + '.' + process.pid + '.' + Date.now() + '.tmp';
    try {
      fs.mkdirSync(resolvedDataRoot, { recursive: true });
      fs.writeFileSync(tmpFile, JSON.stringify(toWrite), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpFile, credentialsFile);
      return true;
    } catch {
      try { fs.unlinkSync(tmpFile); } catch { /* best-effort cleanup */ }
      return fail();
    }
  }

  function clearSavedCenterCredentials() {
    if (!persistCenterCredentials) return;
    try {
      if (fs.existsSync(credentialsFile)) fs.unlinkSync(credentialsFile);
    } catch {
      /* ignore unlink errors */
    }
  }

  function centerProfileKey(credentials) {
    const origin = validateCenterUrl(credentials.url).origin;
    assertId(credentials.deviceId, 'deviceId');
    assertDeviceToken(credentials.deviceToken);
    if (credentials.ca !== '') validateCaPem(credentials.ca);
    return createHash('sha256').update(JSON.stringify([origin, credentials.deviceId, credentials.ca]), 'utf8').digest('hex');
  }

  function readCenterPendingProfile(centerKey, credentials) {
    try {
      const file = path.join(resolvedDataRoot, 'pending', 'center-profiles', centerKey + '.json');
      const { centerUrl, deviceId, relayUrl } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (centerUrl !== validateCenterUrl(credentials.url).origin || deviceId !== credentials.deviceId) return null;
      parseRelayUrl(relayUrl);
      const profileKey = derivePendingProfileKey({ kind: 'relay', url: relayUrl, deviceId });
      return fs.existsSync(path.join(resolvedDataRoot, 'pending', profileKey, 'client-pending.sqlite')) ? profileKey : null;
    } catch {
      return null;
    }
  }

  function writeCenterPendingProfile(centerKey, credentials, relayUrl) {
    try {
      const directory = path.join(resolvedDataRoot, 'pending', 'center-profiles');
      fs.mkdirSync(directory, { recursive: true });
      const mapping = { centerUrl: validateCenterUrl(credentials.url).origin, deviceId: credentials.deviceId, relayUrl };
      fs.writeFileSync(path.join(directory, centerKey + '.json'), JSON.stringify(mapping), { encoding: 'utf8', mode: 0o600 });
    } catch {
      /* An unavailable mapping must not affect the authenticated connection. */
    }
  }

  function describeCenterFailure(error) {
    if (error?.code === 'CERTIFICATE_ERROR' || isCertificateError(error)) {
      return { code: 'CERTIFICATE_ERROR', message: 'center or relay certificate validation failed', permanent: true };
    }
    if (error?.code === 'UNAUTHORIZED' || error?.code === 'REVOKED') {
      return { code: error.code, message: 'center or relay authentication was rejected', permanent: true };
    }
    if (error?.code === 'INVALID_ARGUMENT' || error?.code === 'CONTROL_IDENTITY_MISMATCH') {
      return { code: 'INVALID_ARGUMENT', message: 'invalid center or relay connection parameters', permanent: true };
    }
    return { code: 'CENTER_OFFLINE', message: 'center or relay unavailable', permanent: false };
  }

  function cancelCenterRetry() {
    if (centerRetryTimer) clearTimeout(centerRetryTimer);
    centerRetryTimer = null;
    if (centerAttempt) centerAttempt.controller.abort();
  }

  function abortCenterRequests() {
    for (const record of inflightRequests.values()) {
      if (!CENTER_LIFECYCLE_OPS.has(record.op) && !LOCAL_OFFLINE_OPS.has(record.op)) record.controller.abort();
    }
  }

  function endConnectionObservations(error) {
    for (const record of observations.values()) {
      if (record.connection && !record.settled) {
        record.settled = true;
        void Promise.resolve(emitEvent({ type: 'event', observationId: record.id, error })).catch(() => {});
        record.controller.abort();
      }
    }
  }

  function scheduleCenterRetry(myGeneration) {
    if (closed || myGeneration !== centerGeneration || !centerCredentials || centerRetryTimer || centerAttempt) return;
    const base = Math.min(30000, 1000 * 2 ** Math.min(centerRetryCount++, 5));
    const delay = Math.min(30000, Math.round(base * (0.75 + Math.random() * 0.5)));
    centerRetryTimer = setTimeout(() => {
      centerRetryTimer = null;
      void startCenterAttempt(myGeneration).catch(() => {});
    }, delay);
    centerRetryTimer.unref?.();
  }

  function failCenter(error, myGeneration) {
    if (closed || myGeneration !== centerGeneration) return;
    const failure = describeCenterFailure(error);
    centerError = { code: failure.code, message: failure.message };
    centerState = failure.permanent ? 'disconnected' : 'connecting';
    endConnectionObservations({ ...centerError, outcome: 'unconfirmed' });
    dropTransportForCenter({ preserveBrowser: !failure.permanent });
    abortCenterRequests();
    const previous = centerClient;
    centerClient = null;
    resetDirectoryCache();
    if (previous) void previous.close();
    // The confirmed change feed ended with this connection: pages fall back to
    // their legacy poll until a new connection confirms it again.
    endChangeFeed();
    if (failure.permanent) {
      centerCredentials = null;
      cancelCenterRetry();
      phase = 'failed';
      errorCode = failure.code;
    } else {
      scheduleCenterRetry(myGeneration);
    }
  }

  function startCenterAttempt(myGeneration, rec) {
    if (centerAttempt?.generation === myGeneration && !centerAttempt.controller.signal.aborted) return centerAttempt.promise;
    const credentials = centerCredentials;
    const attempt = { generation: myGeneration, controller: new AbortController(), failure: null, promise: null };
    const run = centerAttemptChain.then(async () => {
      if (closed || myGeneration !== centerGeneration || attempt.controller.signal.aborted) {
        throw brokerError('CANCELLED', 'not-sent', 'center connection superseded');
      }
      let client = null;
      try {
        const centerKey = centerProfileKey(credentials);
        selectedCenterKey = centerKey;
        const savedProfile = readCenterPendingProfile(centerKey, credentials);
        if (savedProfile) await ensurePendingProfile(savedProfile, centerKey, myGeneration);
        if (closed || myGeneration !== centerGeneration || attempt.controller.signal.aborted) {
          throw brokerError('CANCELLED', 'not-sent', 'center connection superseded');
        }
        client = await connectCenter({
          centerUrl: credentials.url, deviceId: credentials.deviceId, deviceToken: credentials.deviceToken,
          ca: credentials.ca || undefined,
          oauthToken: credentials.oauthToken || undefined,
          onOAuthToken: (tok) => {
            if (closed || myGeneration !== centerGeneration) return;
            const nextToken = typeof tok === 'string' ? tok : '';
            credentials.oauthToken = nextToken;
            if (
              centerCredentials &&
              centerCredentials.url === credentials.url &&
              centerCredentials.deviceId === credentials.deviceId &&
              centerCredentials.deviceToken === credentials.deviceToken
            ) {
              centerCredentials.oauthToken = nextToken;
            }
            if (centerState === 'ready') {
              writeSavedCenterCredentials(credentials);
            }
          },
          signal: attempt.controller.signal,
          onDisconnect: (error) => {
            if (myGeneration !== centerGeneration || (centerAttempt !== attempt && centerClient !== client)) return;
            attempt.failure = error;
            attempt.controller.abort();
            failCenter(error, myGeneration);
          },
          onChange: () => {},
          onClientReleasePublished: () => {
            if (closed || !client || centerClient !== client || myGeneration !== centerGeneration || centerState !== 'ready') return;
            try {
              void Promise.resolve(emitEvent({ type: 'center_event', event: 'client-release-published' })).catch(() => {});
            } catch {
              /* ignore event listener errors */
            }
          },
          onFilesChanged: () => {
            if (closed || !client || centerClient !== client || myGeneration !== centerGeneration || centerState !== 'ready') return;
            try {
              void Promise.resolve(emitEvent({ type: 'center_event', event: CENTER_FILES_SSE_EVENT })).catch(() => {});
            } catch {
              /* ignore event listener errors */
            }
          },
          // Task list invalidation (no payload); the page pulls the delta itself.
          onTasksChanged: () => {
            if (closed || !client || centerClient !== client || myGeneration !== centerGeneration || centerState !== 'ready') return;
            emitCenterEvent(CENTER_TASKS_CHANGED_EVENT);
          },
          // Bot directory / device online / capability invalidation (no payload).
          onBotDirectoryChanged: () => {
            if (closed || !client || centerClient !== client || myGeneration !== centerGeneration) return;
            markDirectoryCacheDirty(myGeneration, client);
            if (centerState !== 'ready') return;
            emitCenterEvent(CENTER_BOT_DIRECTORY_CHANGED_EVENT);
          },
          // Per-connection handshake: the page re-probes change-feed support.
          // Before `ready` it is announced when the connection becomes ready.
          onCapabilities: () => {
            if (closed || myGeneration !== centerGeneration) return;
            announceChangeFeed(client);
          },
        });
        if (closed || myGeneration !== centerGeneration || attempt.controller.signal.aborted) {
          await client.close();
          throw brokerError('CANCELLED', 'not-sent', 'center connection superseded');
        }
        centerClient = client;
        const { linkUrl } = await client.getConnection(attempt.controller.signal);
        if (closed || myGeneration !== centerGeneration || centerClient !== client || attempt.controller.signal.aborted) {
          throw brokerError('CANCELLED', 'not-sent', 'center connection superseded');
        }
        await opConnect({ connection: { kind: 'relay', url: linkUrl, deviceId: credentials.deviceId,
          token: credentials.deviceToken, ...(credentials.ca ? { ca: credentials.ca } : {}) } },
        attempt.controller.signal, rec, true);
        if (closed || myGeneration !== centerGeneration || centerClient !== client || attempt.controller.signal.aborted) {
          throw brokerError('CANCELLED', 'not-sent', 'center connection superseded');
        }
        centerRelayConnection = { url: linkUrl, deviceId: credentials.deviceId, ca: credentials.ca };
        centerState = 'ready';
        centerError = null;
        centerRetryCount = 0;
        writeCenterPendingProfile(centerKey, credentials, linkUrl);
        writeSavedCenterCredentials(credentials);
        // Capability may have been confirmed before `ready`; let the page re-probe.
        announceChangeFeed(client);
        return centerStatus();
      } catch (error) {
        if (client && centerClient !== client) await client.close();
        if (!closed && myGeneration === centerGeneration) {
          const failure = describeCenterFailure(attempt.failure || error);
          failCenter(attempt.failure || error, myGeneration);
          throw brokerError(failure.permanent ? failure.code : 'NOT_CONNECTED', 'not-sent', failure.message);
        }
        throw brokerError('CANCELLED', 'not-sent', 'center connection superseded');
      } finally {
        if (centerAttempt === attempt) {
          centerAttempt = null;
          if (centerState === 'connecting') scheduleCenterRetry(myGeneration);
        }
      }
    });
    attempt.promise = run;
    centerAttempt = attempt;
    centerAttemptChain = run.catch(() => {});
    return run;
  }

  async function opCenterConnect(params, reqSignal, rec) {
    rejectUnknownFields(params, new Set(['url', 'deviceId', 'deviceToken', 'ca', 'oauthToken']), 'center_connect params');
    if (params.oauthToken !== undefined && (typeof params.oauthToken !== 'string' || !params.oauthToken.isWellFormed())) {
      throw invalid('oauthToken must be a string');
    }
    const saved = readSavedCenterCredentials();
    const sameSavedTarget = Boolean(
      saved &&
      saved.url === params.url &&
      saved.deviceId === params.deviceId &&
      saved.ca === (params.ca || ''),
    );
    let effectiveToken = params.deviceToken;
    const passedNewDeviceToken = effectiveToken !== '' && effectiveToken !== undefined && (!sameSavedTarget || effectiveToken !== saved.deviceToken);
    if (effectiveToken === '' || effectiveToken === undefined) {
      if (sameSavedTarget && saved.deviceToken) {
        effectiveToken = saved.deviceToken;
      }
    }
    let effectiveOAuthToken = '';
    if (typeof params.oauthToken === 'string' && params.oauthToken !== '') {
      effectiveOAuthToken = params.oauthToken;
    } else if (!passedNewDeviceToken && sameSavedTarget && saved?.oauthToken) {
      effectiveOAuthToken = saved.oauthToken;
    }
    const credentials = {
      url: params.url,
      deviceId: params.deviceId,
      deviceToken: effectiveToken,
      ca: params.ca ?? '',
      oauthToken: effectiveOAuthToken,
    };
    if (
      centerCredentials &&
      centerCredentials.url === credentials.url &&
      centerCredentials.deviceId === credentials.deviceId &&
      centerCredentials.deviceToken === credentials.deviceToken &&
      centerCredentials.ca === credentials.ca &&
      (!credentials.oauthToken || centerCredentials.oauthToken === credentials.oauthToken)
    ) {
      if (centerState === 'ready') return centerStatus();
      if (centerAttempt?.generation === centerGeneration && !centerAttempt.controller.signal.aborted) return centerAttempt.promise;
      if (centerRetryTimer) {
        clearTimeout(centerRetryTimer);
        centerRetryTimer = null;
        return startCenterAttempt(centerGeneration, rec);
      }
    }

    cancelCenterRetry();
    const myGeneration = ++centerGeneration;
    centerCredentials = credentials;
    selectedCenterKey = null;
    centerState = 'connecting';
    centerError = null;
    centerRetryCount = 0;
    centerUrl = '';
    try {
      const parsed = new URL(params.url);
      if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) centerUrl = parsed.origin;
    } catch { /* connectCenter rejects invalid input */ }
    endConnectionObservations({ code: 'CANCELLED', message: 'center connection replaced', outcome: 'unconfirmed' });
    dropTransportForCenter();
    abortCenterRequests();
    const previous = centerClient;
    centerClient = null;
    resetDirectoryCache();
    endChangeFeed();
    if (previous) await previous.close();
    if (closed || myGeneration !== centerGeneration || reqSignal?.aborted) {
      throw brokerError('CANCELLED', 'not-sent', 'center connection superseded');
    }
    return startCenterAttempt(myGeneration, rec);
  }

  function centerStatus() {
    const saved = readSavedCenterCredentials();
    return {
      state: centerState,
      centerUrl,
      appliedRevision: null,
      error: centerError,
      clientId,
      ...(saved ? { savedConnection: { url: saved.url, deviceId: saved.deviceId, ca: saved.ca } } : {}),
    };
  }

  function cancelCenterProbe() {
    const probe = centerProbe;
    centerProbe = null;
    if (probe) probe.controller.abort();
  }

  function probeReadyCenter() {
    if (centerProbe) return centerProbe.promise;
    const myGeneration = centerGeneration;
    const client = centerClient;
    const session = activeSession;
    const transportGeneration = generation;
    if (!client || phase !== 'connected' || session?.kind !== 'relay' || !session.remote) {
      failCenter(brokerError('NOT_CONNECTED', 'not-sent', 'center or relay unavailable'), myGeneration);
      return Promise.resolve();
    }
    const probe = { controller: new AbortController(), promise: null };
    const timeout = withCallTimeout(probe.controller.signal, 5000);
    centerProbe = probe;
    probe.promise = (async () => {
      try {
        await Promise.all([
          client.getConnection(timeout.signal),
          session.remote.listDevices({ limit: 1, signal: timeout.signal }),
        ]);
      } catch (error) {
        if (!probe.controller.signal.aborted && !closed && centerState === 'ready' &&
            myGeneration === centerGeneration && centerClient === client &&
            activeSession === session && generation === transportGeneration) {
          failCenter(error, myGeneration);
        }
      } finally {
        probe.controller.abort();
        timeout.cleanup();
        if (centerProbe === probe) centerProbe = null;
      }
    })();
    return probe.promise;
  }

  async function opCenterStatus(params) {
    rejectUnknownFields(params, new Set(['probe']), 'center_status params');
    if (params.probe !== undefined && typeof params.probe !== 'boolean') throw invalid('probe must be a boolean');
    if (params.probe && centerState === 'ready') {
      await probeReadyCenter();
    }
    // A failed foreground/manual probe must also bypass the retry backoff.
    if (params.probe && centerState === 'connecting' && centerCredentials) {
      if (centerRetryTimer) clearTimeout(centerRetryTimer);
      centerRetryTimer = null;
      void startCenterAttempt(centerGeneration).catch(() => {});
    }
    return centerStatus();
  }

  async function opCenterDisconnect(params) {
    rejectUnknownFields(params, new Set(), 'center_disconnect params');
    clearSavedCenterCredentials();
    cancelCenterRetry();
    centerGeneration += 1;
    centerCredentials = null;
    centerState = 'disconnected';
    centerError = null;
    endConnectionObservations({ code: 'CANCELLED', message: 'center disconnected', outcome: 'unconfirmed' });
    dropTransportForCenter();
    abortCenterRequests();
    const previous = centerClient;
    centerClient = null;
    resetDirectoryCache();
    endChangeFeed();
    if (previous) await previous.close();
    return centerStatus();
  }

  // UI-local: persists user-authorized device credentials for later reconnects
  // (invoked by desktop_host_pair/adopt after the launcher registered). No
  // network and no Host lifecycle — but any in-flight center session for the
  // previous binding is torn down first so a late success cannot overwrite the
  // new record.
  async function opCenterStore(params) {
    rejectUnknownFields(params, new Set(['url', 'deviceId', 'deviceToken', 'ca', 'oauthToken']), 'center_store params');
    if (params.oauthToken !== undefined && (typeof params.oauthToken !== 'string' || !params.oauthToken.isWellFormed())) {
      throw invalid('oauthToken must be a string');
    }
    const saved = readSavedCenterCredentials();
    const sameSavedCredentials = Boolean(
      saved &&
      saved.url === params.url &&
      saved.deviceId === params.deviceId &&
      saved.deviceToken === params.deviceToken &&
      saved.ca === (params.ca ?? ''),
    );
    const oauthToken = typeof params.oauthToken === 'string' && params.oauthToken !== ''
      ? params.oauthToken
      : (params.oauthToken === undefined && sameSavedCredentials && saved?.oauthToken ? saved.oauthToken : '');
    const credentials = {
      url: params.url,
      deviceId: params.deviceId,
      deviceToken: params.deviceToken,
      ca: params.ca ?? '',
      ...(oauthToken ? { oauthToken } : {}),
    };
    validateCenterUrl(credentials.url);
    try {
      assertId(credentials.deviceId, 'deviceId');
      assertDeviceToken(credentials.deviceToken);
    } catch (err) {
      throw invalid(err.message);
    }
    if (credentials.ca !== '') validateCaPem(credentials.ca);
    cancelCenterRetry();
    const myGeneration = (centerGeneration += 1);
    centerCredentials = null;
    centerState = 'disconnected';
    centerError = null;
    endConnectionObservations({ code: 'CANCELLED', message: 'center credentials replaced', outcome: 'unconfirmed' });
    dropTransportForCenter();
    abortCenterRequests();
    const previous = centerClient;
    centerClient = null;
    resetDirectoryCache();
    endChangeFeed();
    if (previous) await previous.close();
    // A concurrent connect/store could have bumped the generation while we were
    // closing — if so, let it win instead of overwriting it with this record.
    if (centerGeneration !== myGeneration) {
      throw brokerError('CANCELLED', 'not-sent', 'center store superseded');
    }
    writeSavedCenterCredentials(credentials, true);
    return centerStatus();
  }

  async function ownerOperation(params, signal, kind) {
    const allowed = kind === 'session' ? [] : kind === 'login' ? ['password'] : kind === 'get' ? ['deviceId', 'botId'] : ['deviceId', 'botId', 'expectedRevision', 'value'];
    rejectUnknownFields(params, new Set(allowed), `center owner ${kind} params`);
    if (kind === 'login' && (typeof params.password !== 'string' || params.password.length > 1024)) throw invalid('invalid administrator password');
    if (kind === 'get' || kind === 'set') {
      try { assertId(params.deviceId, 'deviceId'); assertId(params.botId, 'botId'); } catch (err) { throw invalid(err.message); }
      if (['.', '..'].includes(params.deviceId) || ['.', '..'].includes(params.botId)) throw invalid('invalid model target');
    }
    if (kind === 'set') {
      if (!Number.isSafeInteger(params.expectedRevision) || params.expectedRevision < 0) throw invalid('invalid expectedRevision');
      if (!isPlainObject(params.value)) throw invalid('model selection must be an object');
      rejectUnknownFields(params.value, new Set(['modelRef', 'thinkingLevel', 'codemode', 'codemodeOnly']), 'model selection');
      for (const [key, value] of Object.entries(params.value)) {
        if (key === 'codemode' || key === 'codemodeOnly') {
          if (value !== null && typeof value !== 'boolean') throw invalid('invalid model selection');
        } else if (value !== null && (typeof value !== 'string' || !value.length)) {
          throw invalid('invalid model selection');
        }
      }
    }
    const client = centerClient;
    try {
      if (kind === 'session') return await client.ownerSession(signal);
      if (kind === 'login') return await client.ownerLogin(params.password, signal);
      if (kind === 'get') return await client.botModelGet(params.deviceId, params.botId, signal);
      return await client.botModelSet(params.deviceId, params.botId, { expectedRevision: params.expectedRevision, value: params.value }, signal);
    } catch (err) {
      const norm = normalizeDesktopError(err, 'unconfirmed');
      throw brokerError(norm.code, norm.code === 'REQUEST_CONFLICT' || norm.code === 'CONTROL_UNAUTHORIZED' || norm.code === 'BAD_RESPONSE' ? 'responded' : norm.outcome, norm.message);
    }
  }

  function requireCenter() {
    if (centerState !== 'ready') throw brokerError('NOT_CONNECTED', 'not-sent', 'center is disconnected');
  }

  // Device-token-first center reads/writes on fixed paths built from validated ids,
  // with fallback to ownerRequest for older center servers or test mocks.
  async function runCenterAction(action) {
    const client = centerClient;
    try {
      return await action(client);
    } catch (err) {
      const norm = normalizeDesktopError(err, 'unconfirmed');
      throw brokerError(
        norm.code,
        norm.code === 'REQUEST_CONFLICT' || norm.code === 'CONTROL_UNAUTHORIZED' || norm.code === 'BAD_RESPONSE' ? 'responded' : norm.outcome,
        norm.message,
      );
    }
  }

  function isBoundCenterRelay() {
    return Boolean(
      centerState === 'ready' &&
      centerClient &&
      activeSession?.kind === 'relay' &&
      centerRelayConnection &&
      redactedConn?.kind === 'relay' &&
      redactedConn.url === centerRelayConnection.url &&
      redactedConn.deviceId === centerRelayConnection.deviceId,
    );
  }

  function syncReading(params, signal) {
    if (!isBoundCenterRelay()) throw brokerError('NOT_CONNECTED', 'not-sent', 'reading sync requires the active Center relay');
    rejectUnknownFields(params, new Set(['groupId', 'keys', 'updates', 'pins']), 'reading sync');
    const validKey = key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
    const validKeys = (keys, limit) => Array.isArray(keys) && keys.length <= limit && keys.every(validKey);
    const { keys, groupId, updates, pins } = params;
    if (!validKeys(keys, 256) || (groupId !== undefined &&
        (typeof groupId !== 'string' || !groupId || groupId.length > 128))) throw invalid('invalid reading query');
    if (updates !== undefined) {
      if (!Array.isArray(updates) || updates.length > 256) throw invalid('invalid reading updates');
      for (const update of updates) {
        if (!isPlainObject(update) || !validKey(update.key) || !Number.isSafeInteger(update.position) ||
            update.position <= 0) throw invalid('invalid reading position');
        rejectUnknownFields(update, new Set(['key', 'position']), 'reading update');
      }
    }
    if (pins !== undefined) {
      if (!isPlainObject(pins) || !Number.isSafeInteger(pins.revision) || pins.revision < 0 ||
          !validKeys(pins.keys, 128) || new Set(pins.keys).size !== pins.keys.length) throw invalid('invalid pin order');
      rejectUnknownFields(pins, new Set(['revision', 'keys']), 'reading pins');
    }
    return runCenterAction(client => client.syncReading(params, signal));
  }

  async function modelPickerOperation(params, signal, write) {
    rejectUnknownFields(params, new Set(write ? ['modelRef', 'starred'] : []), 'model picker params');
    if (write && (typeof params.modelRef !== 'string' || params.modelRef.length > 512 ||
        !params.modelRef.isWellFormed() || !/^[^/\s]+\/.+$/u.test(params.modelRef) || typeof params.starred !== 'boolean')) {
      throw invalid('invalid model star');
    }
    return runCenterAction(client => write
      ? client.modelStarSet({ modelRef: params.modelRef, starred: params.starred }, signal)
      : client.modelPickerGet(signal));
  }

  function pathId(value, name) {
    try {
      assertId(value, name);
    } catch (err) {
      throw invalid(err.message);
    }
    if (value === '.' || value === '..') throw invalid(`invalid ${name}`);
    return value;
  }

  const capabilityPath = (targetDeviceId, botId) =>
    '/api/devices/' + encodeURIComponent(targetDeviceId) + '/bots/' + encodeURIComponent(botId) + '/capabilities';

  async function opCenterBotPresetsGet(params, reqSignal) {
    rejectUnknownFields(params, new Set(), 'center_bot_presets_get params');
    return runCenterAction((client) =>
      typeof client.botPresetsGet === 'function'
        ? client.botPresetsGet(reqSignal)
        : client.ownerRequest('/api/bot-presets', { signal: reqSignal }),
    );
  }

  async function opCenterBotCapabilitiesGet(params, reqSignal) {
    rejectUnknownFields(params, new Set(['deviceId', 'botId']), 'center_bot_capabilities_get params');
    const deviceId = pathId(params.deviceId, 'deviceId');
    const botId = pathId(params.botId, 'botId');
    return runCenterAction((client) =>
      typeof client.botCapabilitiesGet === 'function'
        ? client.botCapabilitiesGet(deviceId, botId, reqSignal)
        : client.ownerRequest(capabilityPath(deviceId, botId), { signal: reqSignal }),
    );
  }

  async function opCenterBotCapabilitySet(params, reqSignal) {
    rejectUnknownFields(
      params,
      new Set(['deviceId', 'botId', 'installationId', 'expectedRevision', 'enabled', 'overrides']),
      'center_bot_capability_set params',
    );
    const deviceId = pathId(params.deviceId, 'deviceId');
    const botId = pathId(params.botId, 'botId');
    const installationId = pathId(params.installationId, 'installationId');
    if (!Number.isSafeInteger(params.expectedRevision) || params.expectedRevision < 0) {
      throw invalid('expectedRevision must be a non-negative safe integer');
    }
    if (typeof params.enabled !== 'boolean') throw invalid('enabled must be a boolean');
    if (!isPlainObject(params.overrides)) throw invalid('overrides must be a plain object');
    let text;
    const payload = { expectedRevision: params.expectedRevision, enabled: params.enabled, overrides: params.overrides };
    try {
      text = JSON.stringify(payload);
    } catch {
      throw invalid('overrides must be serializable JSON');
    }
    if (Buffer.byteLength(text, 'utf8') > 64 * 1024) throw invalid('capability write must be at most 64 KiB');
    return runCenterAction((client) =>
      typeof client.botCapabilitySet === 'function'
        ? client.botCapabilitySet(deviceId, botId, installationId, payload, reqSignal)
        : client.ownerRequest(capabilityPath(deviceId, botId) + '/' + encodeURIComponent(installationId), {
          method: 'PUT', body: payload, signal: reqSignal,
        }),
    );
  }

  async function opCenterBotCwd(params, reqSignal, write) {
    requireCenter();
    rejectUnknownFields(params, new Set(write ? ['deviceId', 'botId', 'expectedRevision', 'value'] : ['deviceId', 'botId']), 'center bot cwd params');
    const deviceId = pathId(params.deviceId, 'deviceId');
    const botId = pathId(params.botId, 'botId');
    if (write) {
      if (!Number.isSafeInteger(params.expectedRevision) || params.expectedRevision < 0) throw invalid('invalid expectedRevision');
      if (typeof params.value !== 'string' || params.value.length === 0 || params.value.length > 1024 ||
          params.value.trim() !== params.value || /[\x00-\x1f]/.test(params.value) ||
          !(params.value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(params.value) || /^\\\\[^\\/]+[\\/]+[^\\/]+/.test(params.value))) {
        throw invalid('cwd must be a non-empty absolute path on the target Host');
      }
    }
    return runCenterAction(client => write
      ? client.botCwdSet(deviceId, botId, { expectedRevision: params.expectedRevision, value: params.value }, reqSignal)
      : client.botCwdGet(deviceId, botId, reqSignal));
  }

  async function avatarOperation(params, reqSignal, write) {
    requireCenter();
    rejectUnknownFields(params, new Set(write ? ['deviceId', 'botId', 'expectedRevision', 'value'] : ['deviceId', 'botId']), 'bot avatar params');
    const deviceId = pathId(params.deviceId, 'deviceId');
    const botId = pathId(params.botId, 'botId');
    if (write) {
      if (!Number.isSafeInteger(params.expectedRevision) || params.expectedRevision < 0) throw invalid('invalid expectedRevision');
      if (params.value !== null && !isPlainObject(params.value)) throw invalid('invalid avatar');
    }
    return runCenterAction(client => write
      ? client.botAvatarSet(deviceId, botId, { expectedRevision: params.expectedRevision, value: params.value }, reqSignal)
      : client.botAvatarGet(deviceId, botId, reqSignal));
  }

  async function opCenterRuntimeStatus(params, reqSignal) {
    rejectUnknownFields(params, new Set(['deviceId']), 'center_runtime_status params');
    const deviceId = pathId(params.deviceId, 'deviceId');
    return runCenterAction((client) =>
      typeof client.runtimeStatus === 'function'
        ? client.runtimeStatus(deviceId, reqSignal)
        : client.ownerRequest('/api/devices/' + encodeURIComponent(deviceId) + '/runtime-status', { signal: reqSignal }),
    );
  }

  function boundErrorMessage(text) {
    if (typeof text !== 'string' || !text.isWellFormed() || text.trim() === '') return null;
    if (Buffer.byteLength(text, 'utf8') <= MAX_ERROR_MESSAGE_BYTES) return text;
    let out = '';
    for (const ch of text) {
      const next = out + ch;
      if (Buffer.byteLength(next, 'utf8') > MAX_ERROR_MESSAGE_BYTES - 3) break;
      out = next;
    }
    return out ? out + '...' : null;
  }

  async function runAdminAction(action) {
    requireCenter();
    const client = centerClient;
    try {
      return await action(client);
    } catch (err) {
      if (err && typeof err.code === 'string' && !STABLE_ERROR_CODES.has(err.code) && err.code !== 'INTERNAL') {
        const msg = boundErrorMessage(err.message) ?? err.code;
        throw brokerError('BAD_RESPONSE', 'responded', msg);
      }
      const norm = normalizeDesktopError(err, 'unconfirmed');
      const bounded = boundErrorMessage(err?.message);
      throw brokerError(norm.code, norm.outcome, bounded ?? norm.message);
    }
  }

  function validateAdminPath(rawPath) {
    if (
      typeof rawPath !== 'string' ||
      !rawPath.isWellFormed() ||
      rawPath.length === 0 ||
      rawPath.length > 2048 ||
      !rawPath.startsWith('/api/') ||
      rawPath.startsWith('//') ||
      rawPath.includes('\\') ||
      /[\s\x00-\x1f\x7f]/.test(rawPath)
    ) {
      throw invalid('center_admin_request path must be a valid /api/ path without whitespace or protocol prefixes');
    }
    let resolved;
    try {
      resolved = new URL(rawPath, 'https://center.invalid');
    } catch {
      throw invalid('center_admin_request path must be a valid /api/ path');
    }
    if (resolved.origin !== 'https://center.invalid' || !resolved.pathname.startsWith('/api/')) {
      throw invalid('center_admin_request path must stay under /api/');
    }
    if (resolved.pathname === '/api/oauth/google/callback' || resolved.pathname.startsWith('/api/oauth/google/callback/')) {
      throw invalid('center_admin_request cannot invoke OAuth callback endpoints directly');
    }
    return rawPath;
  }

  async function opCenterAdminRequest(params, reqSignal) {
    rejectUnknownFields(params, new Set(['method', 'path', 'body']), 'center_admin_request params');
    if (typeof params.method !== 'string' || !ADMIN_REQUEST_METHODS.has(params.method)) {
      throw invalid('center_admin_request method must be GET, POST, PUT, PATCH, or DELETE');
    }
    const adminPath = validateAdminPath(params.path);
    if (params.method === 'GET' && params.body !== undefined) {
      throw invalid('center_admin_request GET request must not include body');
    }
    if (params.body !== undefined) {
      try {
        JSON.stringify(params.body);
      } catch {
        throw invalid('center_admin_request body must be serializable JSON');
      }
    }
    const result = await runAdminAction((client) =>
      client.adminRequest(adminPath, {
        method: params.method,
        ...(params.body !== undefined ? { body: params.body } : {}),
        signal: reqSignal,
      }),
    );
    return result === undefined ? null : result;
  }

  async function opCenterQrLoginApprove(params, reqSignal) {
    rejectUnknownFields(params, new Set(['challengeId', 'qrNonce']), 'center_qr_login_approve params');
    if (
      typeof params.challengeId !== 'string' ||
      !params.challengeId.isWellFormed() ||
      params.challengeId.trim() === '' ||
      params.challengeId.length > 128
    ) {
      throw invalid('challengeId must be a non-empty string');
    }
    if (
      typeof params.qrNonce !== 'string' ||
      !params.qrNonce.isWellFormed() ||
      params.qrNonce.trim() === '' ||
      params.qrNonce.length > 128
    ) {
      throw invalid('qrNonce must be a non-empty string');
    }
    await runAdminAction((client) =>
      client.approveQrLogin({ challengeId: params.challengeId, qrNonce: params.qrNonce }, reqSignal),
    );
    return { approved: true };
  }

  function dropTransportForCenter({ preserveBrowser = false } = {}) {
    if (!preserveBrowser) clearBrowserRoutes();
    cancelCenterProbe();
    centerRelayConnection = null;
    generation += 1;
    resetDirectoryCache();
    phase = 'disconnected';
    redactedConn = null;
    abortAllObservations();
    if (activeSession) {
      closeTransportSession(activeSession);
      activeSession = null;
    }
  }

  // Synchronous connect/disconnect switch guard: overlapping lifecycle switches
  // fail fast with RPC_BUSY instead of interleaving session teardown.
  let switching = false;

  // Pending profile management
  let currentProfileKey = null;
  let pendingCenterKey = null;
  let pendingClient = null;
  let pendingSwitchChain = Promise.resolve();

  // In-flight requests and bounded observations
  const inflightRequests = new Map(); // internalId -> { controller, promise }
  let nextInternalRequestId = 1;
  const observations = new Map(); // observationId -> { id, controller, generation, promise, settled }

  function buildStatusSnapshot() {
    return {
      clientId,
      phase,
      connection: redactedConn ? { ...redactedConn } : null,
      generation,
      lastObservedAt,
      errorCode,
    };
  }

  function markObserved(gen) {
    if (gen === generation) {
      lastObservedAt = new Date().toISOString();
    }
  }

  function abortAllObservations() {
    for (const obs of observations.values()) {
      obs.controller.abort();
    }
  }

  async function joinObservations() {
    await Promise.allSettled([...observations.values()].map((obs) => obs.promise));
  }

  async function cancelAndJoinInflight(excludeRec, preserveCenterOps = false) {
    const pending = [];
    for (const rec of inflightRequests.values()) {
      if (rec !== excludeRec && !(preserveCenterOps && (CENTER_LIFECYCLE_OPS.has(rec.op) || LOCAL_OFFLINE_OPS.has(rec.op)))) {
        rec.controller.abort();
        pending.push(rec.promise);
      }
    }
    await Promise.allSettled(pending);
  }

  function closeTransportSession(session) {
    if (!session) return;
    if (session.connectController) {
      session.connectController.abort();
    }
    if (session.remote) {
      try {
        session.remote.close();
      } catch {
        /* best effort */
      }
      session.remote = null;
    }
    session.adapter = null;
  }

  // Injected transport for PendingClient: routes through the active session
  // when connected; fails fast with {code:'NOT_CONNECTED', outcome:'not-sent'}
  // when disconnected/connecting/failed so offline enqueue/get/list remain usable
  // and accidental offline send never mutates or hangs.
  async function pendingTransportCall(targetDeviceId, method, params, callOpts = {}) {
    requireCenter();
    if (closed || phase !== 'connected' || !activeSession) {
      throw brokerError('NOT_CONNECTED', 'not-sent', 'desktop client is not connected');
    }
    await requireTargetReady(targetDeviceId, callOpts.signal);
    requireCenter();
    const session = activeSession;
    const sessionGen = session.generation;
    const timeout = withCallTimeout(callOpts.signal, controlBrokerTimeoutMs(method));
    try {
      let res;
      if (session.kind === 'local') {
        res = await session.adapter(targetDeviceId, method, params, { signal: timeout.signal });
      } else {
        res = await session.remote.call(targetDeviceId, method, params, { signal: timeout.signal });
      }
      markObserved(sessionGen);
      return res;
    } catch (err) {
      if (timeout.wasTimedOut() && !(callOpts.signal && callOpts.signal.aborted)) {
        throw brokerError('TIMEOUT', 'unconfirmed', 'control call timed out');
      }
      const norm = normalizeDesktopError(err, 'unconfirmed');
      if (sessionGen === generation && session.kind === 'local' && (norm.code === 'DISCONNECTED' || norm.code === 'REPLACED' || norm.code === 'REVOKED' || norm.code === 'BAD_FRAME')) {
        phase = 'failed';
        errorCode = norm.code;
      }
      throw brokerError(norm.code, norm.outcome, norm.message);
    } finally {
      timeout.cleanup();
    }
  }

  async function ensurePendingProfile(profileKey, centerKey = selectedCenterKey, myGeneration = centerGeneration) {
    const run = pendingSwitchChain.then(async () => {
      const checkCurrent = () => {
        if (closed || myGeneration !== centerGeneration || !centerKey || centerKey !== selectedCenterKey) {
          throw brokerError('CANCELLED', 'not-sent', 'pending profile selection superseded');
        }
      };
      checkCurrent();
      if (currentProfileKey === profileKey && pendingClient) {
        pendingCenterKey = centerKey;
        return pendingClient;
      }
      if (pendingClient) {
        const old = pendingClient;
        pendingClient = null;
        currentProfileKey = null;
        pendingCenterKey = null;
        await old.close();
      }
      checkCurrent();
      const profileDir = path.join(resolvedDataRoot, 'pending', profileKey);
      pendingClient = openPendingClient({
        dataRoot: profileDir,
        deviceId: clientId,
        call: pendingTransportCall,
      });
      currentProfileKey = profileKey;
      pendingCenterKey = centerKey;
      return pendingClient;
    });
    pendingSwitchChain = run.catch(() => {});
    return run;
  }

  function requirePendingClient() {
    if (!pendingClient || !selectedCenterKey || pendingCenterKey !== selectedCenterKey) {
      throw brokerError('NOT_CONNECTED', 'not-sent', 'no connection profile has been configured for pending operations');
    }
    return pendingClient;
  }

  function requireConnectedSession() {
    if (phase !== 'connected' || !activeSession) {
      throw brokerError('NOT_CONNECTED', 'not-sent', 'desktop client is not connected');
    }
    return activeSession;
  }

  function requireLocalSession(targetDeviceId) {
    try {
      assertId(targetDeviceId, 'targetDeviceId');
    } catch (err) {
      throw invalid(err.message);
    }
    const session = requireConnectedSession();
    if (session.kind !== 'local' || !session.adapter) {
      throw invalid('operation is supported only on a local Host connection');
    }
    return session;
  }

  // ---- Operations ----

  async function opConnect(params, reqSignal, rec, centerManaged = false) {
    if (switching) {
      throw brokerError('RPC_BUSY', 'not-sent', 'another connect/disconnect is already in progress');
    }
    switching = true;
    try {
      rejectUnknownFields(params, new Set(['connection']), 'connect params');
      let rawConnection = params.connection;
      if (isPlainObject(rawConnection) && (rawConnection.token === '' || rawConnection.token === undefined)) {
        if (persistCenterCredentials) {
          const saved = readSavedCenterCredentials();
          if (saved?.deviceToken) rawConnection = { ...rawConnection, token: saved.deviceToken };
        } else if (
          rawConnection.kind === 'relay' && centerState === 'ready' && centerClient && centerCredentials &&
          phase === 'connected' && activeSession?.kind === 'relay' && activeSession.remote &&
          centerRelayConnection && redactedConn?.kind === 'relay' &&
          rawConnection.url === centerRelayConnection.url && rawConnection.url === redactedConn.url &&
          rawConnection.deviceId === centerRelayConnection.deviceId && rawConnection.deviceId === redactedConn.deviceId &&
          (rawConnection.ca === undefined ? '' : rawConnection.ca) === centerRelayConnection.ca
        ) {
          rawConnection = { ...rawConnection, token: centerCredentials.deviceToken };
        }
      }
      const conn = normalizeConnectionInput(rawConnection);
      const profileKey = derivePendingProfileKey(conn);
      if (!centerManaged) clearBrowserRoutes();
      cancelCenterProbe();

      // Update phase after validation but before the first await so concurrent
      // requests never target the old session during the drain.
      phase = 'connecting';
      redactedConn = redactConnection(conn, null);
      errorCode = null;

      generation += 1;
      const myGen = generation;
      // Issue every abort before joining; then re-check close/supersede before
      // publishing the new session so a concurrent close cannot be overwritten.
      abortAllObservations();
      await cancelAndJoinInflight(rec, centerManaged);
      await joinObservations();
      if (closed || (reqSignal && reqSignal.aborted) || myGen !== generation) {
        throw brokerError('CANCELLED', 'not-sent', 'connect superseded or cancelled');
      }
      if (activeSession) {
        closeTransportSession(activeSession);
        activeSession = null;
      }

      const connectController = new AbortController();
      const onReqAbort = () => connectController.abort();
      if (reqSignal) {
        if (reqSignal.aborted) connectController.abort();
        else reqSignal.addEventListener('abort', onReqAbort, { once: true });
      }

      const session = {
        generation: myGen,
        kind: conn.kind,
        adapter: null,
        remote: null,
        localDeviceId: null,
        connectController,
      };
      activeSession = session;
      resetDirectoryCache();

      try {
        await ensurePendingProfile(profileKey);
        if (myGen !== generation || connectController.signal.aborted || closed) {
          throw brokerError('CANCELLED', 'not-sent', 'connect superseded or cancelled');
        }

        if (conn.kind === 'local') {
          const adapter = createLocalControlAdapter({ url: conn.url, token: conn.token });
          const timeout = withCallTimeout(connectController.signal, DESKTOP_CALL_TIMEOUT_MS);
          let info;
          try {
            info = await adapter.getHostInfo({ signal: timeout.signal });
          } catch (err) {
            if (timeout.wasTimedOut() && !connectController.signal.aborted) {
              throw brokerError('TIMEOUT', 'not-sent', 'local host discovery timed out');
            }
            throw err;
          } finally {
            timeout.cleanup();
          }
          if (myGen !== generation || connectController.signal.aborted || closed) {
            throw brokerError('CANCELLED', 'not-sent', 'connect superseded or cancelled');
          }
          if (conn.expectedDeviceId !== undefined && info.deviceId !== conn.expectedDeviceId) {
            throw brokerError('CONTROL_IDENTITY_MISMATCH', 'not-sent', 'local host deviceId does not match expectedDeviceId');
          }
          session.adapter = adapter;
          session.localDeviceId = info.deviceId;
          session.connectController = null;
          phase = 'connected';
          redactedConn = redactConnection(conn, info.deviceId);
          lastObservedAt = new Date().toISOString();
          errorCode = null;
          return buildStatusSnapshot();
        }

        // WebView2 keeps the loopback proxy URL for the life of its guest.
        const browserKey = browserEgressIdentityDigest(['relay', new URL(conn.url).href, conn.deviceId, conn.token, conn.ca ?? '']);
        if (browserEgressPool?.key !== browserKey) {
          if (browserEgressPool) clearBrowserRoutes();
          browserEgressPool = { key: browserKey, client: createBrowserEgressClient({ identity: browserKey }) };
        }
        session.browserKey = browserKey;
        const timeout = withCallTimeout(connectController.signal, DESKTOP_CALL_TIMEOUT_MS);
        const sessionCenterGeneration = centerGeneration;
        let remote;
        try {
          remote = await openRemoteControl({
            deviceId: conn.deviceId,
            url: conn.url,
            token: conn.token,
            ...(conn.ca !== undefined ? { ca: conn.ca } : {}),
            browserEgress: browserEgressPool.client,
            signal: timeout.signal,
            onClose: (err) => {
              if (activeSession !== session || myGen !== generation || closed) return;
              const error = normalizeDesktopError(err, 'unconfirmed');
              session.terminalError = error;
              phase = 'failed';
              errorCode = error.code;
              for (const record of observations.values()) {
                if (record.connection && record.generation === myGen) {
                  record.settled = true;
                  void Promise.resolve(emitEvent({ type: 'event', observationId: record.id, error })).catch(() => {});
                  record.controller.abort();
                }
              }
              if (centerManaged && sessionCenterGeneration === centerGeneration) {
                if (centerAttempt) centerAttempt.failure = err;
                failCenter(err, sessionCenterGeneration);
              }
            },
          });
        } catch (err) {
          if (timeout.wasTimedOut() && !connectController.signal.aborted) {
            throw brokerError('TIMEOUT', 'not-sent', 'relay connect timed out');
          }
          throw err;
        } finally {
          timeout.cleanup();
        }

        if (myGen !== generation || connectController.signal.aborted || closed) {
          try { remote.close(); } catch { /* ignore */ }
          throw brokerError('CANCELLED', 'not-sent', 'connect superseded or cancelled');
        }

        if (session.terminalError) {
          remote.close();
          throw brokerError(session.terminalError.code, session.terminalError.outcome, session.terminalError.message);
        }
        session.remote = remote;
        session.connectController = null;
        phase = 'connected';
        redactedConn = redactConnection(conn, null);
        lastObservedAt = new Date().toISOString();
        errorCode = null;
        return buildStatusSnapshot();
      } catch (err) {
        const norm = normalizeDesktopError(err, 'not-sent');
        if (myGen === generation) {
          closeTransportSession(session);
          activeSession = null;
          phase = 'failed';
          errorCode = norm.code;
        }
        throw brokerError(norm.code, norm.outcome, norm.message);
      } finally {
        if (reqSignal) reqSignal.removeEventListener('abort', onReqAbort);
      }
    } finally {
      switching = false;
    }
  }

  async function opDisconnect(params) {
    rejectUnknownFields(params, new Set(), 'disconnect params');
    cancelCenterRetry();
    centerGeneration += 1;
    centerCredentials = null;
    centerState = 'disconnected';
    centerError = null;
    errorCode = null;
    const oldObservations = [...observations.values()].map((obs) => obs.promise);
    endConnectionObservations({ code: 'CANCELLED', message: 'center disconnected', outcome: 'unconfirmed' });
    dropTransportForCenter();
    abortCenterRequests();
    const previous = centerClient;
    centerClient = null;
    resetDirectoryCache();
    endChangeFeed();
    if (previous) await previous.close();
    await Promise.allSettled(oldObservations);
    return buildStatusSnapshot();
  }

  async function opStatus(params) {
    rejectUnknownFields(params, new Set(), 'status params');
    return buildStatusSnapshot();
  }

  async function opDevices(params, reqSignal) {
    rejectUnknownFields(params, new Set(['limit', 'cursor']), 'devices params');
    let limit = 20;
    if (params.limit !== undefined) {
      if (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 200) {
        throw invalid('limit must be a positive integer between 1 and 200');
      }
      limit = params.limit;
    }
    let cursor = null;
    if (params.cursor !== undefined && params.cursor !== null) {
      if (!isPlainObject(params.cursor) || Object.keys(params.cursor).length !== 1 || !('afterDeviceId' in params.cursor)) {
        throw invalid('cursor must be {afterDeviceId} or null');
      }
      try {
        assertId(params.cursor.afterDeviceId, 'cursor.afterDeviceId');
      } catch (err) {
        throw invalid(err.message);
      }
      cursor = { afterDeviceId: params.cursor.afterDeviceId };
    }

    const session = requireConnectedSession();
    const sessionGen = session.generation;
    const timeout = withCallTimeout(reqSignal, DESKTOP_CALL_TIMEOUT_MS);
    try {
      if (session.kind === 'local') {
        const info = await session.adapter.getHostInfo({ signal: timeout.signal });
        if (session.localDeviceId && info.deviceId !== session.localDeviceId) {
          throw brokerError('CONTROL_IDENTITY_MISMATCH', 'not-sent', 'local host deviceId changed');
        }
        session.localDeviceId = info.deviceId;
        if (redactedConn && redactedConn.kind === 'local') {
          redactedConn.deviceId = info.deviceId;
        }
        markObserved(sessionGen);
        const row = {
          deviceId: info.deviceId,
          displayName: info.displayName || info.deviceId,
          ...(info.platform ? { platform: info.platform } : {}),
          online: true,
          controlProtocol: 2,
          scopeProtocol: 1,
        };
        const include =
          cursor === null ||
          Buffer.compare(Buffer.from(info.deviceId, 'utf8'), Buffer.from(cursor.afterDeviceId, 'utf8')) > 0;
        return {
          items: include ? [row] : [],
          nextCursor: null,
        };
      }

      const page = await session.remote.listDevices({
        limit,
        ...(cursor !== null ? { cursor } : {}),
        signal: timeout.signal,
      });
      markObserved(sessionGen);
      return page;
    } catch (err) {
      if (timeout.wasTimedOut() && !(reqSignal && reqSignal.aborted)) {
        throw brokerError('TIMEOUT', 'unconfirmed', 'devices query timed out');
      }
      const norm = normalizeDesktopError(err, 'unconfirmed');
      if (sessionGen === generation && session.kind === 'local' && (norm.code === 'DISCONNECTED' || norm.code === 'REPLACED' || norm.code === 'REVOKED' || norm.code === 'BAD_FRAME')) {
        phase = 'failed';
        errorCode = norm.code;
      }
      throw brokerError(norm.code, norm.outcome, norm.message);
    } finally {
      timeout.cleanup();
    }
  }

  function nonEmptyText(value) {
    return typeof value === 'string' && value.trim() !== '' ? value : '';
  }

  function getValidDirectoryCache(myCenterGen, myClient, mySessionGen, myCenterUrl, myDeviceId) {
    if (
      !directoryCache ||
      directoryCache.centerGeneration !== myCenterGen ||
      directoryCache.centerClient !== myClient ||
      directoryCache.sessionGeneration !== mySessionGen ||
      directoryCache.centerUrl !== myCenterUrl ||
      directoryCache.deviceId !== myDeviceId
    ) {
      return null;
    }
    return directoryCache;
  }

  function isCompleteCenterBot(bot) {
    return Boolean(
      bot &&
      typeof bot.botId === 'string' && bot.botId.length > 0 &&
      typeof bot.name === 'string' &&
      typeof bot.primaryConversationId === 'string' && bot.primaryConversationId.length > 0,
    );
  }

  function buildHostProbeSignature(centerDevice, centerBots) {
    const botSig = centerBots
      .map((b) => [
        b.botId,
        b.name ?? '',
        b.description ?? '',
        b.isPrimary ? 1 : 0,
        b.archivedAt ?? '',
        b.lastActivityAt ?? '',
        b.lastPreview ?? null,
        b.lastReply ?? null,
        b.primaryConversationId ?? '',
      ])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return JSON.stringify([
      centerDevice.online ? 1 : 0,
      centerDevice.controlProtocol,
      centerDevice.scopeProtocol,
      centerDevice.hostSessionSeq ?? 0,
      botSig,
    ]);
  }

  function toBotDirectoryEntry(bot, device, online) {
    const resolvedModel = bot.resolvedModel ?? undefined;
    const effectiveRef = resolvedModel ? resolvedModel.effectiveModelRef : (bot.modelRef ?? null);
    const deviceName = device?.displayName || nonEmptyText(bot.deviceName) || bot.deviceId;
    const platform = nonEmptyText(device?.platform) || nonEmptyText(bot.platform);
    return {
      ...bot,
      role: typeof bot.role === 'string' && bot.role ? bot.role : (typeof bot.name === 'string' ? bot.name : bot.botId),
      description: bot.description ?? '',
      cwd: bot.cwd ?? '',
      modelRef: effectiveRef,
      ...(resolvedModel ? { resolvedModel } : {}),
      primaryConversationId: bot.primaryConversationId ?? '',
      createdAt: bot.createdAt ?? '',
      isPrimary: Boolean(bot.isPrimary),
      lastActivityAt: bot.lastActivityAt ?? null,
      lastPreview: bot.lastPreview ?? null,
      archivedAt: bot.archivedAt ?? null,
      deviceName,
      ...(platform ? { platform } : {}),
      online: Boolean(online),
      avatar: bot.avatar ?? null,
      avatarRevision: bot.avatarRevision ?? 0,
      cwdRevision: bot.cwdRevision ?? 0,
    };
  }

  function mergeLiveBotsWithCenter(liveBots, device, knownByKey) {
    return liveBots.map((rawBot) => {
      const bot = {
        ...copyDirectoryBot(rawBot),
        description: rawBot.description ?? '',
        isPrimary: Boolean(rawBot.isPrimary),
        lastActivityAt: rawBot.lastActivityAt ?? null,
        lastPreview: rawBot.lastPreview ?? null,
        archivedAt: rawBot.archivedAt ?? null,
        deviceName: device.displayName || device.deviceId,
        ...(device.platform ? { platform: device.platform } : {}),
        online: true,
      };
      const shared = knownByKey.get(botDirectoryKey(bot.deviceId, bot.botId));
      if (!shared) return bot;
      const resolvedModel = shared.resolvedModel ?? undefined;
      const effectiveRef = resolvedModel ? resolvedModel.effectiveModelRef : (shared.modelRef ?? bot.modelRef ?? null);
      // 中心权威字段覆盖 Host 本地报告：avatar、cwd 与模型真值都以中心为准。
      return {
        ...bot,
        avatar: shared.avatar ?? null,
        avatarRevision: shared.avatarRevision ?? 0,
        ...(shared.cwd !== undefined ? { cwd: shared.cwd } : {}),
        cwdRevision: shared.cwdRevision ?? 0,
        modelRef: effectiveRef,
        ...(resolvedModel ? { resolvedModel } : {}),
      };
    });
  }

  async function collectRelayDevicesMap(reqSignal) {
    const byId = new Map();
    let cursor = null;
    do {
      const page = await opDevices({ limit: 200, cursor }, reqSignal);
      for (const item of page.items) {
        if (item && typeof item.deviceId === 'string' && item.deviceId !== '') {
          byId.set(item.deviceId, item);
        }
      }
      cursor = page.nextCursor;
    } while (cursor !== null);
    return byId;
  }

  async function runIncrementalCenterBotDirectory(reqSignal) {
    const myCenterGen = centerGeneration;
    const myClient = centerClient;
    const mySessionGen = activeSession.generation;
    const myCenterUrl = centerUrl;
    const myDeviceId = redactedConn.deviceId;
    const stillCurrent = () =>
      !closed &&
      !reqSignal?.aborted &&
      centerState === 'ready' &&
      centerClient === myClient &&
      centerGeneration === myCenterGen &&
      activeSession?.kind === 'relay' &&
      activeSession.generation === mySessionGen &&
      centerUrl === myCenterUrl &&
      redactedConn?.kind === 'relay' &&
      redactedConn.deviceId === myDeviceId;

    let cache = getValidDirectoryCache(myCenterGen, myClient, mySessionGen, myCenterUrl, myDeviceId);
    if (!cache) {
      cache = {
        centerGeneration: myCenterGen,
        centerClient: myClient,
        sessionGeneration: mySessionGen,
        centerUrl: myCenterUrl,
        deviceId: myDeviceId,
        syncState: createBotSyncState(),
        dirty: true,
        hostProbes: new Map(),
        relayDevicesById: null,
        relayDevicesDirty: true,
        syncChain: Promise.resolve(),
      };
      directoryCache = cache;
    }

    const execute = async () => {
      if (!stillCurrent()) throw brokerError('CANCELLED', 'not-sent', 'bot directory superseded');
      if (directoryCache !== cache) {
        return runIncrementalCenterBotDirectory(reqSignal);
      }

      cache.dirty = false;
      const cursor = cache.syncState.getCursor();
      let central = await myClient.getBotSync(cursor, reqSignal);
      if (!stillCurrent()) throw brokerError('CANCELLED', 'not-sent', 'bot directory superseded');

      let applied = cache.syncState.apply(central);
      if (!applied.ok && applied.needsSnapshot) {
        // Never accept an unanchored, gapped, or mismatched diff as a full directory:
        // keep prior cursor/cache intact while reloading a snapshot once.
        central = await myClient.getBotSync({}, reqSignal);
        if (!stillCurrent()) throw brokerError('CANCELLED', 'not-sent', 'bot directory superseded');
        if (central?.mode !== 'diff') applied = cache.syncState.apply(central);
        if (!applied.ok) throw brokerError('BAD_FRAME', 'responded', 'invalid Center bot directory snapshot');
      }
      if (!cache.syncState.hasAuthoritativeDevices || !cache.syncState.hasSnapshot) {
        if (!cache.syncState.hasSnapshot && directoryCache === cache) directoryCache = null;
        return null;
      }
      if (applied.mode === 'snapshot') {
        cache.hostProbes.clear();
        cache.relayDevicesDirty = true;
      } else {
        for (const removedId of applied.removedDeviceIds) {
          cache.hostProbes.delete(removedId);
        }
        if (applied.changedDeviceIds.size > 0) {
          cache.relayDevicesDirty = true;
        }
      }

      const centerDevices = cache.syncState.getDevices();
      const needsRelayProtocols = centerDevices.some((d) => d.online && !d.hasProtocols);
      if (needsRelayProtocols && (cache.relayDevicesDirty || !cache.relayDevicesById)) {
        const relayMap = await collectRelayDevicesMap(reqSignal);
        if (!stillCurrent()) throw brokerError('CANCELLED', 'not-sent', 'bot directory superseded');
        cache.relayDevicesById = relayMap;
        cache.relayDevicesDirty = false;
      } else if (!needsRelayProtocols) {
        cache.relayDevicesById = null;
        cache.relayDevicesDirty = false;
      }

      const relayById = cache.relayDevicesById;
      const devices = centerDevices.map((centerDevice) => {
        const relayDevice = relayById?.get(centerDevice.deviceId);
        const relayName = nonEmptyText(relayDevice?.displayName);
        const centerName = centerDevice.rawName;
        const displayName =
          (centerName && centerName !== centerDevice.deviceId ? centerName : '') ||
          (relayName && relayName !== centerDevice.deviceId ? relayName : '') ||
          centerName ||
          relayName ||
          centerDevice.deviceId;
        const platform = nonEmptyText(centerDevice.platform) || nonEmptyText(relayDevice?.platform);
        const online = centerDevice.hasProtocols
          ? centerDevice.online
          : (relayDevice ? Boolean(relayDevice.online) : false);
        const controlProtocol = online
          ? (centerDevice.hasProtocols ? centerDevice.controlProtocol : (relayDevice?.controlProtocol ?? 0))
          : 0;
        const scopeProtocol = online
          ? (centerDevice.hasProtocols ? centerDevice.scopeProtocol : (relayDevice?.scopeProtocol ?? 0))
          : 0;
        return {
          deviceId: centerDevice.deviceId,
          displayName,
          ...(platform ? { platform } : {}),
          online,
          controlProtocol,
          scopeProtocol,
        };
      });

      const centerDeviceById = new Map(centerDevices.map((d) => [d.deviceId, d]));
      const centerBots = cache.syncState.getBots();
      const centerBotsByDevice = new Map();
      const knownByKey = new Map();
      for (const bot of centerBots) {
        knownByKey.set(botDirectoryKey(bot.deviceId, bot.botId), bot);
        let list = centerBotsByDevice.get(bot.deviceId);
        if (!list) {
          list = [];
          centerBotsByDevice.set(bot.deviceId, list);
        }
        list.push(bot);
      }

      // Targeted per-Host queries ONLY for online Hosts with controlProtocol >= 1
      // whose Center records are empty or incomplete (e.g. missing primaryConversationId),
      // and only when not already probed for this exact device/bot signature.
      const toProbe = [];
      for (const device of devices) {
        const devBots = centerBotsByDevice.get(device.deviceId) ?? [];
        if (!device.online || device.controlProtocol === 0) {
          cache.hostProbes.delete(device.deviceId);
          continue;
        }
        const completeInCenter = devBots.length > 0 && devBots.every(isCompleteCenterBot);
        if (completeInCenter) {
          cache.hostProbes.delete(device.deviceId);
          continue;
        }
        const centerDevice = centerDeviceById.get(device.deviceId);
        const sig = buildHostProbeSignature(
          {
            ...centerDevice,
            online: device.online,
            controlProtocol: device.controlProtocol,
            scopeProtocol: device.scopeProtocol,
          },
          devBots,
        );
        const cachedProbe = cache.hostProbes.get(device.deviceId);
        if (!cachedProbe || cachedProbe.signature !== sig) {
          toProbe.push({ device, signature: sig });
        }
      }

      const probeErrorsByDevice = new Map();
      if (toProbe.length > 0) {
        let nextIdx = 0;
        const runProbes = async () => {
          while (nextIdx < toProbe.length) {
            const { device, signature } = toProbe[nextIdx++];
            try {
              // Goes through opCall so requireTargetReady + requireCenter identity/auth checks are never skipped.
              const liveBots = await opCall(
                { targetDeviceId: device.deviceId, method: 'listBots', params: {} },
                reqSignal,
              );
              if (!stillCurrent()) return;
              cache.hostProbes.set(device.deviceId, {
                signature,
                liveBots: Array.isArray(liveBots) ? liveBots : [],
              });
            } catch (err) {
              if (!stillCurrent()) return;
              cache.hostProbes.delete(device.deviceId);
              probeErrorsByDevice.set(device.deviceId, {
                deviceId: device.deviceId,
                code: typeof err?.code === 'string' ? err.code : 'INTERNAL',
                ...(typeof err?.message === 'string' ? { message: err.message } : {}),
              });
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, toProbe.length) }, runProbes));
        if (!stillCurrent()) throw brokerError('CANCELLED', 'not-sent', 'bot directory superseded');
      }

      const bots = [];
      const errors = [];
      for (const device of devices) {
        const devBots = centerBotsByDevice.get(device.deviceId) ?? [];
        const probeError = probeErrorsByDevice.get(device.deviceId);
        if (probeError) {
          errors.push(probeError);
          for (const bot of devBots) {
            bots.push(toBotDirectoryEntry(bot, device, false));
          }
          continue;
        }
        if (!device.online || device.controlProtocol === 0) {
          for (const bot of devBots) {
            bots.push(toBotDirectoryEntry(bot, device, false));
          }
          continue;
        }
        const probed = cache.hostProbes.get(device.deviceId);
        if (probed) {
          bots.push(...mergeLiveBotsWithCenter(probed.liveBots, device, knownByKey));
        } else {
          for (const bot of devBots) {
            bots.push(toBotDirectoryEntry(bot, device, true));
          }
        }
      }
      bots.sort(compareBotDirectoryEntries);
      return { devices, bots, errors, changeFeed: 'push' };
    };

    const run = cache.syncChain.then(execute);
    cache.syncChain = run.then(() => undefined, () => undefined);
    return run;
  }

  function alignCenterDirectory(directory, central) {
    const hasAuthoritativeDevices = Boolean(
      central &&
      typeof central === 'object' &&
      Array.isArray(central.devices) &&
      (central.mode === undefined || central.mode === 'snapshot'),
    );
    if (!hasAuthoritativeDevices) return directory;

    const relayById = new Map();
    for (const device of Array.isArray(directory.devices) ? directory.devices : []) {
      if (device && typeof device === 'object' && typeof device.deviceId === 'string' && device.deviceId !== '') {
        relayById.set(device.deviceId, device);
      }
    }
    const seen = new Set();
    const devices = [];
    for (const centerDevice of central.devices) {
      if (!centerDevice || typeof centerDevice !== 'object') continue;
      const deviceId = nonEmptyText(centerDevice.deviceId);
      if (!deviceId || seen.has(deviceId)) continue;
      seen.add(deviceId);

      const relayDevice = relayById.get(deviceId);
      const relayName = nonEmptyText(relayDevice?.displayName);
      const centerName = nonEmptyText(centerDevice.displayName) || nonEmptyText(centerDevice.name);
      const displayName =
        (centerName && centerName !== deviceId ? centerName : '') ||
        (relayName && relayName !== deviceId ? relayName : '') ||
        centerName ||
        relayName ||
        deviceId;
      const platform = nonEmptyText(relayDevice?.platform) || nonEmptyText(centerDevice.platform);

      if (relayDevice) {
        const next = { ...relayDevice, deviceId, displayName };
        if (platform) next.platform = platform;
        else delete next.platform;
        devices.push(next);
      } else {
        devices.push({
          deviceId,
          displayName,
          ...(platform ? { platform } : {}),
          online: false,
          controlProtocol: 0,
          scopeProtocol: 0,
        });
      }
    }
    const allowedDeviceIds = new Set(devices.map((device) => device.deviceId));
    return {
      devices,
      bots: Array.isArray(directory.bots)
        ? directory.bots.filter((bot) => bot && allowedDeviceIds.has(bot.deviceId))
        : [],
      errors: Array.isArray(directory.errors)
        ? directory.errors.filter((err) => err && allowedDeviceIds.has(err.deviceId))
        : [],
    };
  }

  async function opBotDirectory(params, reqSignal) {
    rejectUnknownFields(params, new Set(), 'bot_directory params');
    const isCenterRelaySession = isBoundCenterRelay();
    const supportsDirectoryPush = Boolean(
      isCenterRelaySession &&
      typeof centerClient.getBotSync === 'function' &&
      centerClient.supportsEvent?.(CENTER_BOT_DIRECTORY_CHANGED_EVENT) === true,
    );
    if (supportsDirectoryPush) {
      const incremental = await runIncrementalCenterBotDirectory(reqSignal);
      if (incremental) return incremental;
    } else {
      resetDirectoryCache();
    }
    const [rawDirectory, central] = await Promise.all([
      collectBotDirectory({
        listDevices: (options) => opDevices(options, reqSignal),
        listBots: (deviceId) => opCall({ targetDeviceId: deviceId, method: 'listBots', params: {} }, reqSignal),
      }),
      centerState === 'ready' ? centerClient.getBotSync({}, reqSignal) : null,
    ]);
    if (!central) {
      rawDirectory.bots = rawDirectory.bots.map((bot) => {
        const ref = typeof bot.modelRef === 'string' && bot.modelRef.trim() !== '' ? bot.modelRef : null;
        const resolvedModel = ref
          ? {
              effectiveModelRef: ref,
              effectiveModelName: ref.split('/').pop() || ref,
              effectiveProviderName: ref.includes('/') ? ref.split('/')[0] : null,
              source: 'bot',
              available: true,
            }
          : {
              effectiveModelRef: null,
              effectiveModelName: null,
              effectiveProviderName: null,
              source: 'unset',
              available: false,
            };
        return {
          ...bot,
          resolvedModel,
        };
      });
      return rawDirectory;
    }
    const directory = isCenterRelaySession
      ? alignCenterDirectory(rawDirectory, central)
      : rawDirectory;
    const centralBots = Array.isArray(central.bots) ? central.bots : [];
    const deviceById = new Map(directory.devices.map(device => [device.deviceId, device]));
    const known = new Map(centralBots.map(bot => [JSON.stringify([bot.deviceId, bot.botId]), bot]));
    directory.bots = directory.bots.map(bot => {
      const shared = known.get(JSON.stringify([bot.deviceId, bot.botId]));
      const device = deviceById.get(bot.deviceId);
      const deviceName = device?.displayName || bot.deviceName || bot.deviceId;
      if (!shared) return deviceName === bot.deviceName ? bot : { ...bot, deviceName };
      const resolvedModel = shared.resolvedModel ?? undefined;
      const effectiveRef = resolvedModel ? resolvedModel.effectiveModelRef : (shared.modelRef ?? bot.modelRef ?? null);
      // 中心权威字段覆盖 Host 本地报告：avatar、cwd 与模型真值都以中心为准。
      return {
        ...bot,
        deviceName,
        avatar: shared.avatar ?? null, avatarRevision: shared.avatarRevision ?? 0,
        ...(shared.cwd !== undefined ? { cwd: shared.cwd } : {}),
        cwdRevision: shared.cwdRevision ?? 0,
        modelRef: effectiveRef,
        ...(resolvedModel ? { resolvedModel } : {}),
      };
    });
    const unavailable = new Set(directory.devices.filter(device => !device.online).map(device => device.deviceId));
    for (const err of directory.errors) unavailable.add(err.deviceId);
    for (const bot of centralBots) {
      if (!unavailable.has(bot.deviceId)) continue;
      const device = deviceById.get(bot.deviceId);
      directory.bots.push({
        ...copyDirectoryBot(bot), role: bot.name, description: bot.description ?? '', cwd: bot.cwd ?? '',
        modelRef: bot.resolvedModel?.effectiveModelRef ?? bot.modelRef ?? null,
        ...(bot.resolvedModel ? { resolvedModel: bot.resolvedModel } : {}),
        primaryConversationId: bot.primaryConversationId ?? '',
        createdAt: bot.createdAt ?? '', isPrimary: Boolean(bot.isPrimary),
        lastActivityAt: bot.lastActivityAt ?? null, lastPreview: bot.lastPreview ?? null,
        archivedAt: bot.archivedAt ?? null,
        deviceName: device?.displayName || bot.deviceName || bot.deviceId,
        online: false,
        avatar: bot.avatar ?? null, avatarRevision: bot.avatarRevision ?? 0,
        cwdRevision: bot.cwdRevision ?? 0,
      });
    }
    return directory;
  }

  async function opBotSync(params, reqSignal) {
    rejectUnknownFields(params, new Set(['epoch', 'sinceSeq']), 'bot_sync params');
    requireCenter();
    const client = centerClient;
    if (!client || typeof client.getBotSync !== 'function') {
      throw brokerError('NOT_CONNECTED', 'not-sent', 'center is disconnected');
    }
    return client.getBotSync(
      {
        epoch: typeof params.epoch === 'string' ? params.epoch : undefined,
        sinceSeq: Number.isSafeInteger(params.sinceSeq) ? params.sinceSeq : undefined,
      },
      reqSignal,
    );
  }

  const GLOBAL_TASK_ACTIONS = new Set([
    'list',
    'get',
    'create',
    'update',
    'assign',
    'confirm_plan',
    'answer_prompt',
    'resolve_adoption_scope',
    'dismiss_adoption',
    'delete',
  ]);

  async function opGlobalTasks(params, reqSignal) {
    if (!isPlainObject(params) || typeof params.action !== 'string' || !GLOBAL_TASK_ACTIONS.has(params.action)) {
      throw invalid('global_tasks action must be a valid global task action');
    }
    requireCenter();
    return runCenterAction((client) => {
      if (!client || typeof client.globalTasks !== 'function') {
        throw brokerError('NOT_CONNECTED', 'not-sent', 'center is disconnected');
      }
      return client.globalTasks(params, reqSignal);
    });
  }

  // Task change cursor for pages. `supported: false` (older Center, or no
  // capabilities handshake on this connection yet) keeps the caller on its
  // legacy poll; support is never inferred from timing.
  async function opGlobalTaskChanges(params, reqSignal) {
    rejectUnknownFields(params, new Set(['epoch', 'seq']), 'global_task_changes params');
    if (params.epoch !== undefined && params.epoch !== null && (typeof params.epoch !== 'string' || params.epoch.length === 0 || params.epoch.length > 128)) {
      throw invalid('invalid task change epoch');
    }
    if (params.seq !== undefined && params.seq !== null && (!Number.isSafeInteger(params.seq) || params.seq < 0)) {
      throw invalid('invalid task change seq');
    }
    requireCenter();
    const client = centerClient;
    if (!client || typeof client.globalTaskChanges !== 'function' || client.supportsEvent?.(CENTER_TASKS_CHANGED_EVENT) !== true) {
      return { supported: false };
    }
    const since = typeof params.epoch === 'string' && Number.isSafeInteger(params.seq)
      ? { epoch: params.epoch, seq: params.seq }
      : {};
    const raw = await runCenterAction((current) => current.globalTaskChanges(since, reqSignal));
    const result = normalizeTaskChangesResult(raw);
    if (!result) throw brokerError('BAD_RESPONSE', 'responded', 'invalid task changes response');
    return { supported: true, ...result };
  }

  async function opRenameDevice(params, reqSignal) {
    rejectUnknownFields(params, new Set(['deviceId', 'displayName']), 'rename_device params');
    const session = requireConnectedSession();
    if (session.kind !== 'relay') throw invalid('central device rename requires a relay connection');
    const timeout = withCallTimeout(reqSignal, DESKTOP_CALL_TIMEOUT_MS);
    try {
      const result = await session.remote.renameDevice(
        { deviceId: params.deviceId, displayName: params.displayName }, { signal: timeout.signal },
      );
      markObserved(session.generation);
      return result;
    } catch (err) {
      if (timeout.wasTimedOut() && !(reqSignal && reqSignal.aborted)) {
        throw brokerError('TIMEOUT', 'unconfirmed', 'device rename timed out');
      }
      const norm = normalizeDesktopError(err, 'unconfirmed');
      throw brokerError(norm.code, norm.outcome, norm.message);
    } finally {
      timeout.cleanup();
    }
  }

  function isLocalOfflineControlCall(op, params) {
    return op === 'call' &&
      (params.method === 'vaultControl' || params.method === 'googleSetupControl') &&
      phase === 'connected' &&
      activeSession?.kind === 'local' &&
      typeof activeSession.adapter === 'function';
  }

  function browserAdapter(targetDeviceId) {
    if (activeSession?.kind === 'local' && activeSession.localDeviceId === targetDeviceId) return activeSession.adapter;
    if (!localBrowserRoute || !centerCredentials || localBrowserRoute.deviceId !== targetDeviceId ||
        centerCredentials.deviceId !== targetDeviceId ||
        centerCredentials.url !== localBrowserRoute.centerUrl) return null;
    return localBrowserRoute.adapter;
  }

  async function opBrowserLocalRoute(params) {
    rejectUnknownFields(params, new Set(['deviceId', 'centerUrl', 'url', 'token']), 'browser local route');
    if (!params.deviceId) {
      localBrowserRoute = null;
      return { deviceId: null };
    }
    assertId(params.deviceId, 'deviceId');
    const parsed = new URL(params.url);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') throw invalid('browser route is not local');
    const adapter = createLocalControlAdapter({ url: params.url, token: params.token });
    const info = await adapter.getHostInfo({ signal: AbortSignal.timeout(2_000) });
    if (info.deviceId !== params.deviceId) throw invalid('local browser Host identity changed');
    const key = browserEgressIdentityDigest(['local-browser-route', params.deviceId, params.centerUrl, parsed.href, params.token]);
    localBrowserRoute = { deviceId: params.deviceId, centerUrl: params.centerUrl.replace(/\/+$/, ''), adapter, key };
    return { deviceId: browserAdapter(params.deviceId) ? params.deviceId : null };
  }

  function browserBinding(targetDeviceId, record) {
    if (record?.kind !== 'relay') {
      const adapter = browserAdapter(targetDeviceId);
      const key = activeSession?.adapter === adapter ? activeSession : localBrowserRoute?.key;
      if (adapter && (!record || record.key === key)) return { kind: 'direct', key, adapter };
      if (record) return null;
    }
    const session = activeSession;
    if (phase === 'connected' && session?.kind === 'relay' && session.remote &&
        (!record || record.key === session.browserKey)) {
      return { kind: 'relay', key: session.browserKey, session };
    }
    return null;
  }

  function closeBrowserProxy(rendererId) {
    browserProxies.get(rendererId)?.close();
    browserProxies.delete(rendererId);
  }

  function clearBrowserRoutes() {
    browserRenderers.clear();
    browserProxies.clear();
    browserEgressPool?.client.reset();
    browserEgressPool = null;
  }

  function callBrowserOnBinding(binding, targetDeviceId, params, signal) {
    if (binding.kind === 'direct') {
      return binding.adapter(targetDeviceId, 'browserControl', params, {
        signal, caller: { transport: 'local', clientId: `local:${clientId}` },
      });
    }
    return binding.session.remote.call(targetDeviceId, 'browserControl', params, { signal });
  }

  function closeRenderer(binding, record) {
    if (!record.windowCloseSupported || !binding ||
        (binding.kind === 'relay' && !binding.session.remote.browserWindowLifecycle)) return;
    return callBrowserOnBinding(binding, record.targetDeviceId,
      { action: 'rendererClose', botId: record.botId, rendererId: record.rendererId },
      AbortSignal.timeout(700));
  }

  async function opBrowserWindowClose(params) {
    rejectUnknownFields(params, new Set(), 'browser_window_close params');
    if (browserWindowClosed) return { ok: true };
    browserWindowClosed = true;
    const closing = [...browserRenderers.values()].map(async record =>
      closeRenderer(browserBinding(record.targetDeviceId, record), record));
    clearBrowserRoutes();
    for (const rec of inflightRequests.values()) {
      if (rec.browserIo) rec.controller.abort();
    }
    await Promise.allSettled(closing);
    return { ok: true };
  }

  async function opBrowserEgressOpen(params, signal) {
    rejectUnknownFields(params, new Set(['targetDeviceId', 'botId', 'rendererId']), 'browser egress');
    const { targetDeviceId, botId, rendererId } = params;
    const renderer = browserRenderers.get(rendererId);
    if (!renderer || renderer.targetDeviceId !== targetDeviceId || renderer.botId !== botId) {
      throw brokerError('BROWSER_FORBIDDEN', 'not-sent', 'browser renderer is not attached');
    }
    const binding = browserBinding(targetDeviceId, renderer);
    if (binding?.kind === 'direct') return { proxyUrl: null };
    if (!binding || browserProxies.size >= 8 || browserProxies.has(rendererId)) {
      throw brokerError('CONTROL_UNAVAILABLE', 'not-sent', 'browser network route is unavailable');
    }
    const proxy = await binding.session.remote.openBrowserEgress(params);
    if (browserWindowClosed || binding.session !== activeSession || signal.aborted ||
        browserRenderers.get(rendererId) !== renderer || browserProxies.has(rendererId)) {
      proxy.close();
      throw brokerError('CANCELLED', 'not-sent');
    }
    browserProxies.set(rendererId, proxy);
    return { proxyUrl: proxy.proxyUrl };
  }

  function opBrowserEgressClose(params) {
    rejectUnknownFields(params, new Set(['rendererId']), 'browser egress close');
    closeBrowserProxy(params.rendererId);
    return { ok: true };
  }

  async function opBrowserControl(targetDeviceId, params, signal) {
    const { action, botId, rendererId } = params;
    const renderer = rendererId ? browserRenderers.get(rendererId) : undefined;
    if ((renderer && (renderer.targetDeviceId !== targetDeviceId || renderer.botId !== botId)) ||
        (rendererId && !renderer && action !== 'rendererAttach') ||
        (action === 'rendererClose' && !renderer?.windowCloseSupported)) {
      throw brokerError('BROWSER_FORBIDDEN', 'not-sent', 'browser renderer is not attached');
    }
    if (action === 'rendererAttach' && !renderer && browserRenderers.size >= 16) {
      throw brokerError('RPC_BUSY', 'not-sent', 'too many attached browser renderers');
    }
    // Use the same authenticated route for the page and its renderer even if local
    // route discovery completes after this window has already attached by relay.
    const pageRenderer = renderer ?? [...browserRenderers.values()].find(record =>
      record.targetDeviceId === targetDeviceId && record.botId === botId);
    const binding = browserBinding(targetDeviceId, pageRenderer);
    if (!binding) {
      const code = renderer && browserBinding(targetDeviceId) ? 'BROWSER_FORBIDDEN' : 'NOT_CONNECTED';
      if (code === 'BROWSER_FORBIDDEN') {
        browserRenderers.delete(rendererId);
        closeBrowserProxy(rendererId);
      }
      throw brokerError(code, 'not-sent');
    }
    const timeout = withCallTimeout(signal, controlBrokerTimeoutMs('browserControl'));
    try {
      if (binding.kind === 'relay') {
        await requireTargetReady(targetDeviceId, timeout.signal);
        requireCenter();
      }
      if (browserWindowClosed || timeout.signal.aborted ||
          browserBinding(targetDeviceId, binding)?.key !== binding.key ||
          (binding.kind === 'relay' && binding.session !== activeSession)) {
        throw brokerError('CANCELLED', 'not-sent');
      }
      const result = await callBrowserOnBinding(binding, targetDeviceId, params, timeout.signal);
      if (action === 'rendererAttach' && result.accepted) {
        const record = {
          kind: binding.kind, key: binding.key, targetDeviceId, botId, rendererId,
          windowCloseSupported: result.windowCloseProtocol === 1,
        };
        if (browserWindowClosed) {
          await closeRenderer(browserBinding(targetDeviceId, record), record);
        } else if (!timeout.signal.aborted && browserBinding(targetDeviceId, record) &&
            (binding.kind === 'direct' || binding.session === activeSession)) {
          browserRenderers.set(rendererId, record);
        }
      } else if ((action === 'rendererDetach' || action === 'rendererClose') &&
          result.ok && browserRenderers.get(rendererId) === renderer) {
        browserRenderers.delete(rendererId);
        closeBrowserProxy(rendererId);
      }
      if (binding.kind === 'relay') markObserved(binding.session.generation);
      return result;
    } catch (err) {
      if (err?.code === 'BROWSER_FORBIDDEN' && action === 'rendererNext' &&
          browserRenderers.get(rendererId) === renderer) {
        browserRenderers.delete(rendererId);
        closeBrowserProxy(rendererId);
      }
      if (timeout.wasTimedOut() && !signal.aborted) throw brokerError('TIMEOUT', 'unconfirmed', 'browser control timed out');
      throw err;
    } finally {
      timeout.cleanup();
    }
  }

  async function opCall(params, reqSignal) {
    rejectUnknownFields(params, new Set(['targetDeviceId', 'method', 'params']), 'call params');
    try {
      assertId(params.targetDeviceId, 'targetDeviceId');
    } catch (err) {
      throw invalid(err.message);
    }
    let normalized;
    try {
      normalized = normalizeControlCall(params.method, params.params);
    } catch (err) {
      const code = err && err.code === 'REQUEST_TOO_LARGE' ? 'REQUEST_TOO_LARGE' : 'INVALID_ARGUMENT';
      throw brokerError(code, 'not-sent', err.message);
    }
    if (normalized.method === 'browserControl') {
      return opBrowserControl(params.targetDeviceId, normalized.params, reqSignal);
    }
    if (!isLocalOfflineControlCall('call', params)) {
      await requireTargetReady(params.targetDeviceId, reqSignal);
      requireCenter();
    }
    const session = requireConnectedSession();
    const sessionGen = session.generation;
    const timeout = withCallTimeout(reqSignal, controlBrokerTimeoutMs(normalized.method));
    try {
      let res;
      if (session.kind === 'local') {
        res = await session.adapter(params.targetDeviceId, normalized.method, normalized.params, {
          signal: timeout.signal,
          caller: { transport: 'local', clientId: `local:${clientId}` },
        });
      } else {
        res = await session.remote.call(params.targetDeviceId, normalized.method, normalized.params, { signal: timeout.signal });
      }
      markObserved(sessionGen);
      if (
        directoryCache &&
        (normalized.method === 'createBot' ||
          normalized.method === 'deleteBot' ||
          normalized.method === 'archiveBot' ||
          normalized.method === 'unarchiveBot' ||
          normalized.method === 'updateBot' ||
          normalized.method === 'updateBotProfile' ||
          normalized.method === 'setPrimaryBot')
      ) {
        directoryCache.hostProbes.delete(params.targetDeviceId);
      }
      return res;
    } catch (err) {
      if (timeout.wasTimedOut() && !(reqSignal && reqSignal.aborted)) {
        throw brokerError('TIMEOUT', 'unconfirmed', 'control call timed out');
      }
      const norm = normalizeDesktopError(err, 'unconfirmed');
      if (sessionGen === generation && session.kind === 'local' && (norm.code === 'DISCONNECTED' || norm.code === 'REPLACED' || norm.code === 'REVOKED' || norm.code === 'BAD_FRAME')) {
        phase = 'failed';
        errorCode = norm.code;
      }
      throw brokerError(norm.code, norm.outcome, norm.message);
    } finally {
      timeout.cleanup();
    }
  }

  async function opSettingsGet(params, reqSignal) {
    rejectUnknownFields(params, new Set(['targetDeviceId']), 'settings_get params');
    const session = requireLocalSession(params.targetDeviceId);
    const sessionGen = session.generation;
    const timeout = withCallTimeout(reqSignal, DESKTOP_CALL_TIMEOUT_MS);
    try {
      const res = await session.adapter.getSettings(params.targetDeviceId, { signal: timeout.signal });
      markObserved(sessionGen);
      return res;
    } catch (err) {
      if (timeout.wasTimedOut() && !(reqSignal && reqSignal.aborted)) {
        throw brokerError('TIMEOUT', 'unconfirmed', 'settings_get timed out');
      }
      const norm = normalizeDesktopError(err, 'unconfirmed');
      throw brokerError(norm.code, norm.outcome, norm.message);
    } finally {
      timeout.cleanup();
    }
  }

  async function opServiceStatus(params, reqSignal) {
    rejectUnknownFields(params, new Set(['targetDeviceId']), 'service_status params');
    try { assertId(params.targetDeviceId, 'targetDeviceId'); } catch (err) { throw invalid(err.message); }
    const session = requireConnectedSession();
    const sessionGen = session.generation;
    const timeout = withCallTimeout(reqSignal, DESKTOP_CALL_TIMEOUT_MS);
    try {
      const res = session.kind === 'local'
        ? await session.adapter.getServiceStatus(params.targetDeviceId, { signal: timeout.signal })
        : await session.remote.call(params.targetDeviceId, 'getServiceStatus', {}, { signal: timeout.signal });
      markObserved(sessionGen);
      return res;
    } catch (err) {
      if (timeout.wasTimedOut() && !(reqSignal && reqSignal.aborted)) {
        throw brokerError('TIMEOUT', 'unconfirmed', 'service_status timed out');
      }
      const norm = normalizeDesktopError(err, 'unconfirmed');
      throw brokerError(norm.code, norm.outcome, norm.message);
    } finally {
      timeout.cleanup();
    }
  }

  async function requireTargetReady(targetDeviceId, signal) {
    const status = await opServiceStatus({ targetDeviceId }, signal);
    let matches = false;
    try {
      matches = status?.center?.state === 'ready' && new URL(status.center.centerUrl).origin === new URL(centerUrl).origin;
    } catch { /* A malformed remote status cannot establish readiness. */ }
    if (!matches) throw brokerError('NOT_CONNECTED', 'not-sent', 'target Host is not connected to this center');
  }

  async function opPendingEnqueue(params) {
    rejectUnknownFields(params, new Set(['input']), 'pending_enqueue params');
    const pending = requirePendingClient();
    try {
      return await pending.enqueue(params.input);
    } catch (err) {
      const norm = normalizeDesktopError(err, 'not-sent');
      throw brokerError(norm.code, norm.outcome, norm.message);
    }
  }

  async function opPendingGet(params) {
    rejectUnknownFields(params, new Set(['id', 'key']), 'pending_get params');
    const byKey = Object.hasOwn(params, 'key');
    if (byKey === Object.hasOwn(params, 'id')) throw invalid('pending_get requires exactly one of id or key');
    try {
      if (byKey) assertPendingBusinessKey(params.key);
      else assertUuid(params.id, 'id');
    } catch (err) {
      throw invalid(err.message);
    }
    const pending = requirePendingClient();
    try {
      return await (byKey ? pending.getByKey(params.key) : pending.get(params.id));
    } catch (err) {
      const norm = normalizeDesktopError(err, 'not-sent');
      throw brokerError(norm.code, norm.outcome, norm.message);
    }
  }

  async function opPendingList(params) {
    rejectUnknownFields(params, new Set(['options']), 'pending_list params');
    const pending = requirePendingClient();
    try {
      return await pending.list(params.options === undefined ? {} : params.options);
    } catch (err) {
      const norm = normalizeDesktopError(err, 'not-sent');
      throw brokerError(norm.code, norm.outcome, norm.message);
    }
  }

  async function opPendingSend(params, reqSignal) {
    rejectUnknownFields(params, new Set(['id']), 'pending_send params');
    try {
      assertUuid(params.id, 'id');
    } catch (err) {
      throw invalid(err.message);
    }
    const pending = requirePendingClient();
    try {
      return await pending.send(params.id, { signal: reqSignal });
    } catch (err) {
      const norm = normalizeDesktopError(err, 'unconfirmed');
      throw brokerError(norm.code, norm.outcome, norm.message);
    }
  }

  async function opPendingReconcile(params, reqSignal) {
    rejectUnknownFields(params, new Set(['id']), 'pending_reconcile params');
    try {
      assertUuid(params.id, 'id');
    } catch (err) {
      throw invalid(err.message);
    }
    const pending = requirePendingClient();
    try {
      return await pending.reconcile(params.id, { signal: reqSignal });
    } catch (err) {
      const norm = normalizeDesktopError(err, 'unconfirmed');
      throw brokerError(norm.code, norm.outcome, norm.message);
    }
  }

  async function opPendingCancel(params) {
    rejectUnknownFields(params, new Set(['id']), 'pending_cancel params');
    try {
      assertUuid(params.id, 'id');
    } catch (err) {
      throw invalid(err.message);
    }
    const pending = requirePendingClient();
    try {
      return await pending.cancel(params.id);
    } catch (err) {
      const norm = normalizeDesktopError(err, 'not-sent');
      throw brokerError(norm.code, norm.outcome, norm.message);
    }
  }

  async function opUiGet(params) {
    rejectUnknownFields(params, new Set(), 'ui_get params');
    try {
      return uiStore.get();
    } catch (err) {
      const norm = normalizeDesktopError(err, 'responded');
      throw brokerError(norm.code, norm.outcome, norm.message);
    }
  }

  async function opUiSet(params) {
    rejectUnknownFields(params, new Set(['expectedRevision', 'state']), 'ui_set params');
    try {
      return uiStore.replace(params);
    } catch (err) {
      const norm = normalizeDesktopError(err, 'responded');
      throw brokerError(norm.code, norm.outcome, norm.message);
    }
  }

  async function opObserve(params) {
    rejectUnknownFields(params, new Set(['observationId', 'targetDeviceId', 'target']), 'observe params');
    try {
      assertUuid(params.observationId, 'observationId');
      assertId(params.targetDeviceId, 'targetDeviceId');
    } catch (err) {
      throw invalid(err.message);
    }
    const connection = isPlainObject(params.target) && params.target.kind === 'connection';
    let normTarget;
    if (connection) {
      rejectUnknownFields(params.target, new Set(['kind']), 'connection observation target');
    } else {
      try {
        normTarget = normalizeLiveTarget(params.target);
      } catch (err) {
        throw invalid(err.message);
      }
    }
    if (observations.has(params.observationId)) {
      throw invalid(`observationId already active: ${params.observationId}`);
    }
    const isScope = normTarget?.kind === 'scopes';
    const isShower = normTarget?.kind === 'shower';
    if (connection) {
      for (const obs of observations.values()) {
        if (obs.connection) {
          obs.settled = true;
          obs.controller.abort();
          observations.delete(obs.id);
        }
      }
    } else if (!isShower &&
      [...observations.values()].filter(obs => !obs.connection && !obs.isShower && obs.isScope === isScope).length >=
      (isScope ? DESKTOP_MAX_SCOPE_OBSERVATIONS : DESKTOP_MAX_OBSERVATIONS)
    ) {
      throw brokerError('RPC_BUSY', 'not-sent', 'maximum concurrent observations reached');
    }

    const directBrowser = normTarget?.kind === 'browser' ? browserAdapter(params.targetDeviceId) : null;
    if (!directBrowser) {
      if (!connection) await requireTargetReady(params.targetDeviceId);
      requireCenter();
    }
    const session = directBrowser ? activeSession : requireConnectedSession();
    const sessionGen = session?.generation ?? generation;
    const controller = new AbortController();
    const observationId = params.observationId;

    // Install observation record before starting the live stream so routing is
    // ready before any synchronous or immediate snapshot arrives.
    const record = {
      id: observationId,
      controller,
      generation: sessionGen,
      isScope, isShower,
      promise: null,
      settled: false,
    };
    observations.set(observationId, record);
    if (connection) {
      record.connection = true;
      record.promise = new Promise((resolve) => {
        controller.signal.addEventListener('abort', () => {
          if (observations.get(observationId) === record) observations.delete(observationId);
          resolve();
        }, { once: true });
      });
      return { observationId };
    }

    let iterable;
    try {
      if (directBrowser || session?.kind === 'local') {
        iterable = (directBrowser ?? session.adapter).live(params.targetDeviceId, normTarget, {
          signal: controller.signal,
          ...(normTarget.kind === 'browser' || normTarget.kind === 'shower' ? { caller: { transport: 'local', clientId: `local:${clientId}` } } : {}),
          onSend: write => { record.sendShower = write; },
        });
      } else {
        // 主私聊选用字段增量：UI 已按 snapshot/update 合并本机流，同一契约用于远端，
        // 避免小字段变化在 broker→UI 再展开为完整快照。
        iterable = session.remote.live(params.targetDeviceId, normTarget, {
          signal: controller.signal,
          ...(normTarget.kind === 'primary' ? { deltas: true } : {}),
        });
        if (normTarget.kind === 'shower') record.sendShower = iterable.send;
      }
    } catch (err) {
      observations.delete(observationId);
      const norm = normalizeDesktopError(err, 'not-sent');
      throw brokerError(norm.code, norm.outcome, norm.message);
    }

    record.promise = (async () => {
      const iter = iterable[Symbol.asyncIterator]();
      try {
        for (;;) {
          const { value: frame, done } = await iter.next();
          if (done) break;
          if (record.settled || closed || sessionGen !== generation) break;
          markObserved(sessionGen);
          if (frame && frame.type === 'end') {
            record.settled = true;
            await emitEvent({ type: 'event', observationId, frame });
            return;
          }
          await emitEvent({ type: 'event', observationId, frame });
        }
        if (!record.settled && !closed) {
          record.settled = true;
          const error = controller.signal.aborted
            ? { code: 'CANCELLED', message: 'observation cancelled', outcome: 'unconfirmed' }
            : { code: 'BAD_RESPONSE', message: 'live stream ended without an end frame', outcome: 'unconfirmed' };
          await emitEvent({ type: 'event', observationId, error });
        }
      } catch (err) {
        if (!record.settled && !closed) {
          record.settled = true;
          let error;
          if (controller.signal.aborted || (err && err.name === 'AbortError')) {
            error = { code: 'CANCELLED', message: 'observation cancelled', outcome: 'unconfirmed' };
          } else {
            error = normalizeDesktopError(err, 'unconfirmed');
          }
          // Relay transport failures are handled by onClose; a target may fail independently.
          if (sessionGen === generation && session?.kind === 'local' && (error.code === 'DISCONNECTED' || error.code === 'REPLACED' || error.code === 'REVOKED' || error.code === 'BAD_FRAME')) {
            phase = 'failed';
            errorCode = error.code;
          }
          await emitEvent({ type: 'event', observationId, error });
        }
      } finally {
        if (observations.get(observationId) === record) observations.delete(observationId);
        try {
          await iter.return?.();
        } catch {
          /* best effort */
        }
      }
    })();
    record.promise.catch(() => {});

    return { observationId };
  }

  // Input follows the already-open route. Acknowledges local enqueue, not remote execution.
  function opShowerSend({ observationId, events }) {
    const record = observations.get(observationId);
    if (!record?.sendShower || record.settled || record.controller.signal.aborted) {
      throw brokerError('SHOWER_SESSION_MISMATCH', 'not-sent', 'Shower viewer closed');
    }
    for (const event of events) record.sendShower(event);
    return {};
  }

  async function opUnobserve(params) {
    rejectUnknownFields(params, new Set(['observationId']), 'unobserve params');
    try {
      assertUuid(params.observationId, 'observationId');
    } catch (err) {
      throw invalid(err.message);
    }
    const obs = observations.get(params.observationId);
    if (obs) {
      obs.controller.abort();
    }
    return { observationId: params.observationId };
  }

  const OP_HANDLERS = new Map([
    ['center_connect', opCenterConnect],
    ['center_status', opCenterStatus],
    ['center_disconnect', opCenterDisconnect],
    ['center_store', opCenterStore],
    ['center_owner_session', (params, signal) => ownerOperation(params, signal, 'session')],
    ['center_owner_login', (params, signal) => ownerOperation(params, signal, 'login')],
    ['center_reading_sync', syncReading],
    ['center_model_picker_get', (params, signal) => modelPickerOperation(params, signal, false)],
    ['center_model_star_set', (params, signal) => modelPickerOperation(params, signal, true)],
    ['center_bot_model_get', (params, signal) => ownerOperation(params, signal, 'get')],
    ['center_bot_model_set', (params, signal) => ownerOperation(params, signal, 'set')],
    ['center_bot_avatar_get', (params, signal) => avatarOperation(params, signal, false)],
    ['center_bot_avatar_set', (params, signal) => avatarOperation(params, signal, true)],
    ['center_bot_cwd_get', (params, signal) => opCenterBotCwd(params, signal, false)],
    ['center_bot_cwd_set', (params, signal) => opCenterBotCwd(params, signal, true)],
    ['center_bot_presets_get', opCenterBotPresetsGet],
    ['center_bot_capabilities_get', opCenterBotCapabilitiesGet],
    ['center_bot_capability_set', opCenterBotCapabilitySet],
    ['center_runtime_status', opCenterRuntimeStatus],
    ['center_admin_request', opCenterAdminRequest],
    ['center_qr_login_approve', opCenterQrLoginApprove],
    ['connect', opConnect],
    ['disconnect', opDisconnect],
    ['status', opStatus],
    ['devices', opDevices],
    ['bot_directory', opBotDirectory],
    ['bot_sync', opBotSync],
    ['global_tasks', opGlobalTasks],
    ['global_task_changes', opGlobalTaskChanges],
    ['rename_device', opRenameDevice],
    ['call', opCall],
    ['browser_local_route', opBrowserLocalRoute],
    ['browser_window_close', opBrowserWindowClose],
    ['browser_egress_open', opBrowserEgressOpen],
    ['browser_egress_close', opBrowserEgressClose],
    ['settings_get', opSettingsGet],
    ['settings_set', null], // Known operation; request rejects it before dispatch.
    ['service_status', opServiceStatus],
    ['pending_enqueue', opPendingEnqueue],
    ['pending_get', opPendingGet],
    ['pending_list', opPendingList],
    ['pending_send', opPendingSend],
    ['pending_reconcile', opPendingReconcile],
    ['pending_cancel', opPendingCancel],
    ['ui_get', opUiGet],
    ['ui_set', opUiSet],
    ['observe', opObserve],
    ['shower_send', opShowerSend],
    ['unobserve', opUnobserve],
  ]);

  async function request(op, params = {}) {
    if (closed) {
      throw brokerError('NOT_CONNECTED', 'not-sent', 'desktop client is closed');
    }
    if (typeof op !== 'string' || !OP_HANDLERS.has(op)) {
      throw invalid(`unknown desktop client operation: ${String(op)}`);
    }
    if (params === undefined) params = {};
    if (!isPlainObject(params)) {
      throw invalid(`${op} params must be a plain object`);
    }
    if (op === 'browser_window_close') return opBrowserWindowClose(params);
    const browserIo = op === 'browser_local_route' || op === 'browser_egress_open' ||
      (op === 'call' && params.method === 'browserControl') || (op === 'observe' && params.target?.kind === 'browser');
    if (browserWindowClosed && browserIo) throw brokerError('NOT_CONNECTED', 'not-sent', 'desktop browser window is closed');
    const localBrowser = (op === 'call' && params.method === 'browserControl' ||
      op === 'observe' && params.target?.kind === 'browser') && browserAdapter(params.targetDeviceId);
    if (!CENTER_LIFECYCLE_OPS.has(op) && !LOCAL_OFFLINE_OPS.has(op) && !isLocalOfflineControlCall(op, params) &&
        !localBrowser && op !== 'browser_local_route' && op !== 'browser_egress_close') requireCenter();
    if (op === 'settings_set') throw brokerError('NOT_CONNECTED', 'not-sent', 'settings are managed by the center');
    // unobserve only aborts a local subscription synchronously (no network, no wait): it must
    // never be blocked by a connect/disconnect switch (a switch already aborts every client
    // observation before its first await), or a cancelled client observation would leak its
    // broker slot. It cannot accumulate: opUnobserve returns at once.
    const localCancel = op === 'unobserve';
    if (
      !localCancel && switching && !CENTER_LIFECYCLE_OPS.has(op) && !LOCAL_OFFLINE_OPS.has(op) &&
      op !== 'connect'
    ) {
      throw brokerError('RPC_BUSY', 'not-sent', 'desktop client is switching connections');
    }

    const handler = OP_HANDLERS.get(op);
    const internalId = nextInternalRequestId++;
    const controller = new AbortController();
    const rec = { controller, promise: null, op, browserIo };
    inflightRequests.set(internalId, rec);

    rec.promise = (async () => {
      try {
        return await handler(params, controller.signal, rec);
      } finally {
        inflightRequests.delete(internalId);
      }
    })();

    return rec.promise;
  }

  function close() {
    if (!closePromise) {
      closePromise = (async () => {
        closed = true;
        clearBrowserRoutes();
        cancelCenterProbe();
        cancelCenterRetry();
        centerRelayConnection = null;
        centerGeneration += 1;
        centerCredentials = null;
        centerState = 'disconnected';
        const previousCenter = centerClient;
        centerClient = null;
        generation += 1;
        // Abort all in-flight broker requests and observations
        for (const rec of inflightRequests.values()) {
          rec.controller.abort();
        }
        abortAllObservations();
        if (activeSession) {
          closeTransportSession(activeSession);
          activeSession = null;
        }
        phase = 'disconnected';

        if (previousCenter) await previousCenter.close();
        await centerAttemptChain;
        await Promise.allSettled([...inflightRequests.values()].map((r) => r.promise));
        await Promise.allSettled([...observations.values()].map((r) => r.promise));

        // Wait for any in-flight pending profile switch, then close pendingClient
        try {
          await pendingSwitchChain;
        } catch {
          /* ignore */
        }
        if (pendingClient) {
          const p = pendingClient;
          pendingClient = null;
          currentProfileKey = null;
          pendingCenterKey = null;
          try {
            await p.close();
          } catch {
            /* best effort */
          }
        }
        try {
          uiStore.close();
        } catch {
          /* best effort */
        }
      })();
    }
    return closePromise;
  }

  const savedCenter = readSavedCenterCredentials();
  if (savedCenter) void opCenterConnect(savedCenter).catch(() => {});

  return {
    request,
    close,
  };
}
