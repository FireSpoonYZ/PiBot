// host-core/local-control-adapter.js
// Module 9: authenticated target-local loopback Host control adapter. Talks
// only to the local control server via createControlClient over a bounded
// fetch; never opens Runtime, files, or other local state. All errors carry a
// fixed .code and .outcome (not-sent / unconfirmed / responded).
import { createHash, randomUUID } from 'node:crypto';
import { on } from 'node:events';
import WebSocket from 'ws';
import { inputMessage, receiveShowerMessage } from './shower-rustdesk.js';
import { setTimeout as delay } from 'node:timers/promises';
import { createControlClient, ControlApiError } from './control-client.js';
import { assertId } from './message-protocol.js';
import {
  MAX_CONTROL_JSON_BYTES,
  normalizeControlCall,
} from './remote-control-protocol.js';
import { normalizeLiveTarget } from './remote-live-protocol.js';
import { SHOWER_ERROR_CODES } from './shower-protocol.js';
import { VAULT_ERROR_CODES } from './vault-protocol.js';
import { BROWSER_SETUP_ERROR_CODES } from './browser-setup-protocol.js';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,512}$/;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', '[::1]']);
const LOCAL_BROWSER_FRAME_INTERVAL_MS = 60;
const BROWSER_FRAME_REFRESH_MS = 2000;
const BROWSER_FRAME_EVENT_WAIT_MS = 1000;

// Local domain codes the control server may return; forwarded unchanged with
// outcome responded. Everything else (transport/protocol) is mapped below.
const LOCAL_DOMAIN_CODES = new Set([
  'CENTER_OFFLINE',
  'INVALID_ARGUMENT',
  'INVALID_CWD',
  'REQUEST_CONFLICT',
  'REVISION_CONFLICT',
  'NOT_FOUND',
  'FORBIDDEN',
  'BOT_NOT_FOUND',
  'BOT_REQUEST_NOT_FOUND',
  'SUBMISSION_NOT_FOUND',
  'TASK_NOT_FOUND',
  'MODEL_REQUIRED',
  'MODEL_NOT_FOUND',
  'AGY_HISTORY_CHANGED',
  'COMPACTION_FAILED',
  'RUNTIME_BUSY',
  'PRIMARY_BOT_PROTECTED',
  'BOT_ARCHIVED',
  'INVALID_STATE',
  'UNSUPPORTED_SCHEMA',
  'INTERNAL',
  'REQUEST_TOO_LARGE',
  'RESPONSE_TOO_LARGE',
  'INVALID_UTF8',
  'INVALID_JSON',
  'INVALID_BODY',
  'UNSUPPORTED_MEDIA_TYPE',
  'UNAUTHORIZED',
  'ORIGIN_FORBIDDEN',
  'CONTROL_UNAVAILABLE',
  'SCOPE_NOT_FOUND',
  'SCOPE_FORBIDDEN',
  'SCOPE_UNMANAGED',
  'SCOPE_AUTHORITY_REQUIRED',
  'WORK_CONTEXT_NOT_FOUND',
  'MESSAGE_NOT_FOUND',
  'DELIVERY_NOT_FOUND',
  'STORE_FAILED',
  'STALE_INPUT',
  'WORK_STOPPED',
  'WORK_CONTEXT_INACTIVE',
  'CONTEXT_LIMIT',
  'WORK_GENERATION_FAILED',
  'HINDSIGHT_NOT_CONFIGURED',
  'HINDSIGHT_SHARED_DISABLED',
  'HINDSIGHT_CLOSED',
  'HINDSIGHT_UNAVAILABLE',
  'HINDSIGHT_AUTH_FAILED',
  'HINDSIGHT_NOT_FOUND',
  'HINDSIGHT_CONFLICT',
  'HINDSIGHT_INVALID_REQUEST',
  'HINDSIGHT_PROTOCOL_ERROR',
  'HINDSIGHT_STORE_FAILED',
  'HINDSIGHT_BINDING_MISMATCH',
  'EXTENSION_DISABLED',
  'EXTENSION_READ_ONLY',
  'ATTACHMENT_NOT_FOUND',
  'MODEL_NO_VISION',
  'FILE_NOT_FOUND',
  'FILE_TOO_LARGE',
  'FILE_QUOTA_EXCEEDED',
  'STORAGE_FULL',
  'MCP_TRANSFER_TOO_LARGE',
  'FILE_CONFLICT',
  'FILE_IN_USE',
  'FILE_PREVIEW_UNAVAILABLE',
  ...SHOWER_ERROR_CODES,
  ...VAULT_ERROR_CODES,
  ...BROWSER_SETUP_ERROR_CODES,
  'GOOGLE_APPROVAL_EXPIRED',
  'GOOGLE_WORKSPACE_PRIVACY_BLOCKED',
  'GOOGLE_WORKSPACE_PRIVACY_UNAVAILABLE',
]);

function controlError(code, outcome) {
  const err = new Error(`local host control ${code.toLowerCase().replace(/_/g, ' ')} (${outcome})`);
  err.name = 'LocalControlError';
  err.code = code;
  err.outcome = outcome;
  return err;
}

/**
 * Synchronous config validation only; no network, files, or sockets here.
 * url must be plain loopback http with path exactly /, no userinfo/query/
 * fragment; token must be a URL-safe opaque string of 32-512 characters.
 */
function validateOptions(options) {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('createLocalControlAdapter: options must be an object');
  }
  const hasUrl = Object.prototype.hasOwnProperty.call(options, 'url');
  const hasToken = Object.prototype.hasOwnProperty.call(options, 'token');
  if (Object.keys(options).length !== 2 || !hasUrl || !hasToken) {
    throw new TypeError('createLocalControlAdapter: options must be exactly own { url, token }');
  }
  const { url: rawUrl, token } = options;
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    throw new TypeError('createLocalControlAdapter: token must be a URL-safe string of 32-512 characters');
  }
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new TypeError('createLocalControlAdapter: url must be a valid http URL');
  }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTNAMES.has(url.hostname)) {
    throw new TypeError('createLocalControlAdapter: url must be http://127.0.0.1 or http://[::1]');
  }
  if (url.pathname !== '/') {
    throw new TypeError('createLocalControlAdapter: url path must be exactly /');
  }
  if (url.username !== '' || url.password !== '') {
    throw new TypeError('createLocalControlAdapter: url must not contain user info');
  }
  if (url.search !== '') {
    throw new TypeError('createLocalControlAdapter: url must not contain a query string');
  }
  if (url.hash !== '') {
    throw new TypeError('createLocalControlAdapter: url must not contain a fragment');
  }
  return { url: rawUrl, token };
}

function abortReason(signal) {
  if (signal && signal.reason !== undefined) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

/**
 * Bounded fetch: rejects redirects, and reads the response body with a real
 * <=MAX_CONTROL_JSON_BYTES byte cap. On excess, marks state.tooLarge, cancels the reader, and
 * throws with no partial body, so the caller's state check maps it to
 * RESPONSE_TOO_LARGE (ControlClient would otherwise report NETWORK/BAD_RESPONSE).
 * Normal bounded bodies are returned as a fresh Response built from the bytes.
 */
function boundedFetch(state, options = {}) {
  return async function fetchBounded(input, init = {}) {
    const signal = init.signal;
    const response = await globalThis.fetch(input, { ...init, redirect: 'error' });
    // 仅当请求本身是 SSE（Accept=text/event-stream）且响应 ok+SSE 时透传原始
    // Response 给 SSE parser；JSON preflight 不论 content-type 都按 MAX_CONTROL_JSON_BYTES 读取。
    const acceptHeader = init.headers && (init.headers.Accept ?? init.headers.accept);
    const wantsSse = options.sseOk && acceptHeader === 'text/event-stream';
    if (
      wantsSse &&
      response.ok &&
      (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() ===
        'text/event-stream'
    ) {
      return response;
    }
    if (!response.body) return response; // 204/HEAD: no body to bound
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        if (signal && signal.aborted) throw abortReason(signal);
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > (options.maxBytes ?? MAX_CONTROL_JSON_BYTES)) {
          state.tooLarge = true;
          await reader.cancel();
          throw new Error('host control response exceeds size limit');
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* lock already released */ }
    }
    const body = chunks.length === 0 ? null : concatChunks(chunks, size);
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

function concatChunks(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function pageOptions(params, signal) {
  const options = { signal };
  if (params.limit != null) options.limit = params.limit;
  if (params.cursor != null) options.cursor = params.cursor;
  return options;
}

// Unified Shower control calls take the Runtime target object plus the HTTP
// options arg last; the flat wire params are split into target/sessionId here.
function showerTarget(params) {
  return params.scopeId === undefined
    ? { botId: params.botId }
    : { botId: params.botId, scopeId: params.scopeId };
}

// Exact mapping to the native ControlClient surface; only method 'abort'
// calls the local abort API. getHostInfo is handled separately after identity
// verification. Map avoids inherited prototype keys being treated as methods.
const METHOD_HANDLERS = new Map([
  ['getServiceStatus', (control, params, signal) => control.getServiceStatus({ signal })],
  ['listBots', (control, params, signal) => control.listBots({ signal })],
  ['createBot', (control, params, signal) => control.createBot(params, { signal })],
  ['updateBotProfile', (control, params, signal) => control.updateBotProfile(params, { signal })],
  ['setBotComputerUseMode', (control, params, signal) => control.setBotComputerUseMode(params, { signal })],
  ['setPrimaryBot', (control, params, signal) => control.setPrimaryBot(params.botId, { signal })],
  ['archiveBot', (control, params, signal) => control.archiveBot(params.botId, { signal })],
  ['unarchiveBot', (control, params, signal) => control.unarchiveBot(params.botId, { signal })],
  ['deleteBot', (control, params, signal) => control.deleteBot(params.botId, { signal })],
  ['getBot', (control, params, signal) => control.getBot(params.botId, { signal })],
  ['findByRequest', (control, params, signal) => control.findByRequest(params.requestId, { signal })],
  ['submit', (control, params, signal) =>
    control.submit(
      params.botId,
      {
        requestId: params.requestId,
        text: params.text,
        ...(params.attachments !== undefined ? { attachments: params.attachments } : {}),
        ...(params.delivery !== undefined ? { delivery: params.delivery } : {}),
        ...(params.bodyParts !== undefined ? { bodyParts: params.bodyParts } : {}),
      },
      { signal },
    )],
  ['uploadAttachment', (control, params, signal) =>
    control.uploadAttachment(
      params.botId,
      { name: params.name, mimeType: params.mimeType, data: params.data },
      { signal },
    )],
  ['putBotFileChunk', (control, { botId, ...input }, signal) =>
    control.putBotFileChunk(botId, input, { signal })],
  ['getAttachment', (control, params, signal) =>
    control.getAttachment(params.botId, params.attachmentId, { signal })],
  ['getSubmission', (control, params, signal) =>
    control.getSubmission(params.botId, params.requestId, { signal })],
  ['history', (control, params, signal) => control.history(params.botId, { ...pageOptions(params, signal), chunked: params.chunked, googleApproval: params.googleApproval })],
  ['abort', (control, params, signal) => control.abort(params.botId, { signal })],
  ['withdrawQueued', (control, params, signal) =>
    control.withdrawQueued(
      params.botId,
      params.requestId !== undefined ? { requestId: params.requestId } : {},
      { signal },
    )],
  ['steerQueued', (control, params, signal) =>
    control.steerQueued(params.botId, { requestId: params.requestId }, { signal })],
  ['editMessage', (control, params, signal) =>
    control.editMessage(
      params.botId,
      {
        entryId: params.entryId,
        requestId: params.requestId,
        text: params.text,
        ...(params.attachments !== undefined ? { attachments: params.attachments } : {}),
        ...(params.bodyParts !== undefined ? { bodyParts: params.bodyParts } : {}),
      },
      { signal },
    )],
  ['getBotBoard', (control, params, signal) => control.getBotBoard(params, { signal })],
  ['clearHistory', (control, params, signal) => control.clearHistory(params.botId, { signal })],
  ['compact', (control, params, signal) => control.compact(params.botId, { signal })],
  ['assertModelSelectionAllowed', (control, params, signal) => control.assertModelSelectionAllowed(params.botId, params.modelRef, { signal })],
  ['contextStatus', (control, params, signal) => control.contextStatus(params.botId, { signal })],
  ['getModelCatalog', (control, params, signal) => control.getModelCatalog({ signal })],
  ['getWorkContext', (control, params, signal) => control.getWorkContext(params.botId, params.scopeId, { signal })],
  ['syncWorkContext', (control, params, signal) =>
    control.syncWorkContext(params.botId, params.scopeId, params.input ?? {}, { signal })],
  ['workHistory', (control, params, signal) =>
    control.workHistory(params.botId, params.scopeId, { ...pageOptions(params, signal), googleApproval: params.googleApproval })],
  ['workContextStatus', (control, params, signal) => control.workContextStatus(params.botId, params.scopeId, { signal })],
  ['getWorkActivity', (control, params, signal) => control.getWorkActivity(params.botId, params.scopeId, { signal })],
  ['stopWork', (control, params, signal) => control.stopWork(params.botId, params.scopeId, { signal })],
  ['resumeWork', (control, params, signal) => control.resumeWork(params.botId, params.scopeId, { signal })],
  ['listScopeStates', (control, params, signal) => control.listScopeStates(pageOptions(params, signal))],
  ['createScope', (control, params, signal) => control.createScope(params.input, { signal })],
  ['getScopeState', (control, params, signal) => control.getScopeState(params.scopeId, { signal })],
  ['updateScope', (control, params, signal) => control.updateScope(params.scopeId, params.input, { signal })],
  ['deleteScope', (control, params, signal) => control.deleteScope(params.scopeId, params.input, { signal })],
  ['publishUserMessage', (control, params, signal) =>
    control.publishUserMessage(params.scopeId, params.input, { signal })],
  ['listScopeReplicas', (control, params, signal) =>
    control.listScopeReplicas(params.scopeId, pageOptions(params, signal))],
  ['scopeHistory', (control, params, signal) =>
    control.scopeHistory(params.scopeId, {
      ...pageOptions(params, signal),
      ...(params.order !== undefined ? { order: params.order } : {}),
    })],
  ['getScopeMessage', (control, params, signal) => control.getScopeMessage(params.scopeId, params.messageId, { signal })],
  ['getScopeMessageDelivery', (control, params, signal) =>
    control.getScopeMessageDelivery(params.scopeId, params.messageId, { signal })],
  ['memoryStatus', (control, params, signal) => control.memoryStatus(params.botId, params.input ?? {}, { signal })],
  ['recallMemory', (control, params, signal) => control.recallMemory(params.botId, params.input, { signal })],
  ['reflectMemory', (control, params, signal) => control.reflectMemory(params.botId, params.input, { signal })],
  ['retainMemory', (control, params, signal) => control.retainMemory(params.botId, params.input, { signal })],
  ['getMemory', (control, params, signal) => control.getMemory(params.botId, params.input, { signal })],
  ['getMemorySource', (control, params, signal) => control.getMemorySource(params.botId, params.input, { signal })],
  ['correctMemory', (control, params, signal) => control.correctMemory(params.botId, params.input, { signal })],
  ['retryMemory', (control, params, signal) => control.retryMemory(params.botId, params.input, { signal })],
  ['getBotSoul', (control, params, signal) => control.getBotSoul(params.botId, { signal })],
  ['setBotSoul', (control, params, signal) => control.setBotSoul(params.botId, params.input, { signal })],
  ['manageBotLearning', (control, params, signal) => control.manageBotLearning(params.botId, params.input, { signal })],
  ['reviewBotSkills', (control, params, signal) => control.reviewBotSkills(params.botId, params.input, { signal })],
  ['scheduleTask', (control, params, signal) => control.scheduleTask(params.botId, params.input, { signal })],
  ['discoverProviderModels', (control, params, signal) => control.discoverProviderModels(params.input, { signal })],
  ['validateCenterProvider', (control, params, signal) => control.validateCenterProvider(params, { signal })],
  ['discoverCenterProviderModels', (control, params, signal) => control.discoverCenterProviderModels(params, { signal })],
  ['callCapabilityAction', (control, params, signal) => control.callCapabilityAction(params, { signal })],
  ['vaultControl', (control, params, signal) => control.vaultControl(params, { signal })],
  ['browserControl', (control, params, signal) => control.browserControl(params, { signal })],
  ['googleSetupControl', (control, { botId, ...input }, signal) => control.googleSetupControl(botId, input, { signal })],
  ['respondGoogleApproval', (control, params, signal) => control.respondGoogleApproval(params, { signal })],
  ['getShowerStatus', (control, params, signal) => control.getShowerStatus(showerTarget(params), { signal })],
  ['createShowerSession', (control, params, signal) =>
    control.createShowerSession(showerTarget(params), params.input ?? {}, { signal })],
  ['getShowerFrame', (control, params, signal) =>
    control.getShowerFrame(showerTarget(params), params.sessionId, params.limits ?? {}, { signal })],
  ['sendShowerInput', (control, params, signal) =>
    control.sendShowerInput(showerTarget(params), params.sessionId, params.input, { signal, viewId: params.viewId })],
  ['takeoverShower', (control, params, signal) =>
    control.takeoverShower(showerTarget(params), params.sessionId, { signal, viewId: params.viewId })],
  ['releaseShowerSession', (control, params, signal) =>
    control.releaseShowerSession(showerTarget(params), params.sessionId, { signal })],
  ['manageTasks', (control, params, signal) => control.manageTasks(params, { signal })],
]);

function requireValidId(value) {
  try {
    assertId(value, 'expectedDeviceId');
  } catch {
    throw controlError('INVALID_ARGUMENT', 'not-sent');
  }
}

// Preflight only verifies identity; nothing requested was dispatched, so every
// preflight failure is not-sent.
function preflightError(err, state, signal) {
  if (signal && signal.aborted) return controlError('CANCELLED', 'not-sent');
  if (state.tooLarge) return controlError('RESPONSE_TOO_LARGE', 'not-sent');
  if (err instanceof ControlApiError) {
    if (err.code === 'UNAUTHORIZED') return controlError('CONTROL_UNAUTHORIZED', 'not-sent');
    if (err.code === 'NETWORK' || err.code === 'BAD_RESPONSE') {
      return controlError('CONTROL_UNAVAILABLE', 'not-sent');
    }
  }
  return controlError('CONTROL_UNAVAILABLE', 'not-sent');
}

// Actual method dispatch has begun: transport failures are unconfirmed, and
// known local domain codes are forwarded as responded. Too-large responses are
// responded once dispatched (the host did answer).
function dispatchError(err, state, signal) {
  if (state.tooLarge) return controlError('RESPONSE_TOO_LARGE', 'responded');
  if (signal && signal.aborted) return controlError('CANCELLED', 'unconfirmed');
  if (err instanceof ControlApiError) {
    if (err.code === 'NETWORK') return controlError('NETWORK', 'unconfirmed');
    if (err.code === 'BAD_RESPONSE') return controlError('BAD_RESPONSE', 'unconfirmed');
    if (LOCAL_DOMAIN_CODES.has(err.code)) return controlError(err.code, 'responded');
  }
  return controlError('INTERNAL', 'unconfirmed');
}

async function requireControlIdentity(control, expectedDeviceId, state, signal) {
  let info;
  try {
    info = await control.getHostInfo({ signal });
  } catch (err) {
    throw preflightError(err, state, signal);
  }
  if (state.tooLarge) throw controlError('RESPONSE_TOO_LARGE', 'not-sent');
  if (info === null || typeof info !== 'object' || info.deviceId !== expectedDeviceId) {
    throw controlError('CONTROL_IDENTITY_MISMATCH', 'not-sent');
  }
  return info;
}

async function executeCall(config, expectedDeviceId, method, params, { signal, caller } = {}) {
  requireValidId(expectedDeviceId);
  // 先按协议表规范化（含方法参数形状/未知键/JSON 字节限制）再映射。
  let normalized;
  try {
    normalized = normalizeControlCall(method, params);
  } catch (err) {
    const code = err && err.code === 'REQUEST_TOO_LARGE' ? 'REQUEST_TOO_LARGE' : 'INVALID_ARGUMENT';
    throw controlError(code, 'not-sent');
  }
  method = normalized.method;
  params = normalized.params;
  const handler = METHOD_HANDLERS.get(method);

  // Per-call state + client: concurrent execute() calls must not share the
  // tooLarge flag. Preflight and dispatch of one call share the same signal.
  const state = { tooLarge: false };
  const control = createControlClient({
    url: config.url,
    token: config.token,
    fetch: boundedFetch(state),
    clientId: caller?.clientId ?? config.defaultClientId,
    controlTransport: caller?.transport ?? 'local',
  });

  const info = await requireControlIdentity(control, expectedDeviceId, state, signal);
  if (method === 'getHostInfo') return info;

  try {
    const result = await handler(control, params, signal);
    if (state.tooLarge) throw controlError('RESPONSE_TOO_LARGE', 'responded');
    return result;
  } catch (err) {
    throw dispatchError(err, state, signal);
  }
}

async function* openShower(config, expectedDeviceId, target, { signal, caller, onSend }) {
  const state = { tooLarge: false };
  const control = createControlClient({ ...config, fetch: boundedFetch(state) });
  await requireControlIdentity(control, expectedDeviceId, state, signal);
  const url = new URL('/v1/shower/live', config.url);
  url.protocol = 'ws:';
  const ws = new WebSocket(url, {
    headers: {
      Authorization: 'Bearer ' + config.token,
      'X-PiBot-Control-Client': caller?.clientId ?? config.defaultClientId,
      'X-PiBot-Control-Transport': caller?.transport ?? 'local',
    },
    perMessageDeflate: false,
  });
  let failure;
  ws.on('error', () => {});
  ws.once('close', (code, reason) => {
    if (code !== 1000 && !signal?.aborted) {
      const name = reason.toString();
      failure = controlError(SHOWER_ERROR_CODES.includes(name) ? name : 'DISCONNECTED', 'unconfirmed');
    }
  });
  ws.once('open', () => {
    ws.send(JSON.stringify(target));
    onSend(bytes => {
      if (ws.readyState === WebSocket.OPEN) ws.send(bytes);
    });
  });
  try {
    for await (const [bytes] of on(ws, 'message', { signal, close: ['close'], highWaterMark: 2, lowWaterMark: 1 })) {
      yield bytes;
    }
    if (failure) throw failure;
  } finally {
    ws.terminate();
  }
}

async function prepareBrowserFrames(config, expectedDeviceId, target, { signal, caller } = {}) {
  const { botId, pageId, sessionId, lease } = target;
  const input = {
    action: 'frame', botId, pageId, sessionId, stream: true,
    ...(lease ? { lease } : {}),
    format: 'jpeg',
  };
  const state = { tooLarge: false };
  const control = createControlClient({
    url: config.url,
    token: config.token,
    fetch: boundedFetch(state, { maxBytes: 1024 * 1024 }),
    clientId: caller?.clientId ?? config.defaultClientId,
    controlTransport: caller?.transport ?? 'local',
  });
  await requireControlIdentity(control, expectedDeviceId, state, signal);
  let captureSeq;
  return async ({ wait = true } = {}) => {
    try {
      const timeout = AbortSignal.timeout(10_000);
      const frameSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const request = wait && captureSeq !== undefined
        ? { ...input, sinceSeq: captureSeq, waitMs: BROWSER_FRAME_EVENT_WAIT_MS }
        : input;
      const frame = await control.browserControl(request, { signal: frameSignal });
      if (frame?.pageId === pageId && frame.frameUnchanged !== true) {
        // Only providers which actually publish repaint events opt in to waiting.
        captureSeq = Number.isSafeInteger(frame.captureSeq) && frame.captureSeq > 0 ? frame.captureSeq : undefined;
      }
      return frame;
    } catch (err) {
      throw dispatchError(err, state, signal);
    }
  };
}

/**
 * 本机 SSE 观察：先 bounded getHostInfo 身份 preflight，再按 target kind 选择
 * control.live / control.workLive。流请求经 boundedFetch(sseOk) 仅在 200 +
 * text/event-stream 时透传原始 Response，其余响应（含 JSON 错误）仍有界读取；
 * 始终 redirect:error。浏览器观察复用鉴权回环，桌面在重绘时交付下一帧。
 */
async function* live(config, expectedDeviceId, target, { signal, caller, onSend } = {}) {
  requireValidId(expectedDeviceId);
  let normTarget;
  try {
    normTarget = normalizeLiveTarget(target);
  } catch {
    throw controlError('INVALID_ARGUMENT', 'not-sent');
  }
  if (normTarget.kind === 'shower') {
    let write;
    const channel = openShower(config, expectedDeviceId, normTarget, {
      signal, caller, onSend(send) {
        write = send;
        onSend?.(event => send(inputMessage(event)));
      },
    });
    for await (const bytes of channel) {
      const event = receiveShowerMessage(bytes, normTarget, write);
      if (event) yield event;
    }
    yield { type: 'end', reason: 'session_closed' };
    return;
  }
  if (normTarget.kind === 'browser') {
    const capture = await prepareBrowserFrames(config, expectedDeviceId, normTarget, { signal, caller });
    let lastDigest;
    let lastRevision;
    let lastSentAt = 0;
    for (;;) {
      const frame = await capture();
      if (signal?.aborted) throw controlError('CANCELLED', 'unconfirmed');
      if (frame?.pageId !== normTarget.pageId) throw controlError('BROWSER_STALE_PAGE', 'responded');
      if (frame.frameUnchanged === true) {
        await delay(LOCAL_BROWSER_FRAME_INTERVAL_MS, undefined, { signal });
        continue;
      }
      if (typeof frame.data !== 'string') throw controlError('BAD_RESPONSE', 'responded');
      const digest = createHash('sha256').update(frame.data).digest('base64');
      const { captureSeq, ...streamFrame } = frame;
      if (digest !== lastDigest || frame.revision !== lastRevision || Date.now() - lastSentAt >= BROWSER_FRAME_REFRESH_MS) {
        lastDigest = digest;
        lastRevision = frame.revision;
        lastSentAt = Date.now();
        yield { type: 'browser-frame', frame: streamFrame };
        const remaining = lastSentAt + LOCAL_BROWSER_FRAME_INTERVAL_MS - Date.now();
        if (remaining > 0) await delay(remaining, undefined, { signal });
      } else if (captureSeq === undefined) {
        await delay(LOCAL_BROWSER_FRAME_INTERVAL_MS, undefined, { signal });
      }
    }
  }
  const state = { tooLarge: false };
  const control = createControlClient({
    url: config.url,
    token: config.token,
    fetch: boundedFetch(state, { sseOk: true }),
    clientId: caller?.clientId ?? config.defaultClientId,
    controlTransport: caller?.transport ?? 'local',
  });
  await requireControlIdentity(control, expectedDeviceId, state, signal);
  const liveOptions = { signal, googleApproval: normTarget.googleApproval };
  const iter =
    normTarget.kind === 'work'
      ? control.workLive(normTarget.botId, normTarget.scopeId, liveOptions)
      : normTarget.kind === 'scopes'
        ? control.scopesLive({
            ...(normTarget.scopeKind !== undefined ? { scopeKind: normTarget.scopeKind } : {}),
            ...(normTarget.scopeId !== undefined ? { scopeId: normTarget.scopeId } : {}),
            signal,
          })
        : control.live(normTarget.botId, liveOptions);
  try {
    for await (const frame of iter) {
      if (normTarget.kind === 'scopes' && frame.deviceId !== expectedDeviceId) {
        throw controlError('CONTROL_IDENTITY_MISMATCH', 'responded');
      }
      yield frame;
    }
  } catch (err) {
    if (err && err.name === 'LocalControlError') throw err;
    throw dispatchError(err, state, signal);
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyWellFormedString(value) {
  return typeof value === 'string' && value.isWellFormed() && value.trim() !== '';
}

function validateHostInfo(info) {
  if (
    !isPlainObject(info) ||
    Object.keys(info).length !== 6 ||
    info.protocolVersion !== 1 ||
    !isNonEmptyWellFormedString(info.deviceId) ||
    !isNonEmptyWellFormedString(info.defaultWorkspace) ||
    !isNonEmptyWellFormedString(info.displayName) ||
    !isNonEmptyWellFormedString(info.platform) ||
    !isNonEmptyWellFormedString(info.arch)
  ) {
    throw controlError('BAD_RESPONSE', 'responded');
  }
  try {
    assertId(info.deviceId, 'deviceId');
  } catch {
    throw controlError('BAD_RESPONSE', 'responded');
  }
  return {
    protocolVersion: 1,
    deviceId: info.deviceId,
    defaultWorkspace: info.defaultWorkspace,
    displayName: info.displayName,
    platform: info.platform,
    arch: info.arch,
  };
}

function validateSettingsUpdateInput(input) {
  if (!isPlainObject(input)) {
    throw controlError('INVALID_ARGUMENT', 'not-sent');
  }
  const keys = Object.keys(input);
  if (keys.length !== 2 || !keys.includes('expectedRevision') || !keys.includes('settings')) {
    throw controlError('INVALID_ARGUMENT', 'not-sent');
  }
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision <= 0) {
    throw controlError('INVALID_ARGUMENT', 'not-sent');
  }
  if (!isPlainObject(input.settings)) {
    throw controlError('INVALID_ARGUMENT', 'not-sent');
  }
  const normalized = { expectedRevision: input.expectedRevision, settings: input.settings };
  let json;
  try {
    json = JSON.stringify(normalized);
  } catch {
    throw controlError('INVALID_ARGUMENT', 'not-sent');
  }
  if (Buffer.byteLength(json, 'utf8') > MAX_CONTROL_JSON_BYTES) {
    throw controlError('REQUEST_TOO_LARGE', 'not-sent');
  }
  return normalized;
}

async function fetchHostInfo(config, { signal } = {}) {
  const state = { tooLarge: false };
  const control = createControlClient({
    url: config.url,
    token: config.token,
    fetch: boundedFetch(state),
  });
  let info;
  try {
    info = await control.getHostInfo({ signal });
  } catch (err) {
    throw preflightError(err, state, signal);
  }
  if (state.tooLarge) throw controlError('RESPONSE_TOO_LARGE', 'not-sent');
  return validateHostInfo(info);
}

async function executeLocalEndpoint(config, expectedDeviceId, invoke, { signal } = {}) {
  const state = { tooLarge: false };
  const control = createControlClient({
    url: config.url,
    token: config.token,
    fetch: boundedFetch(state),
  });
  let info;
  try {
    info = await control.getHostInfo({ signal });
  } catch (err) {
    throw preflightError(err, state, signal);
  }
  if (state.tooLarge) throw controlError('RESPONSE_TOO_LARGE', 'not-sent');
  if (info === null || typeof info !== 'object' || info.deviceId !== expectedDeviceId) {
    throw controlError('CONTROL_IDENTITY_MISMATCH', 'not-sent');
  }
  try {
    const result = await invoke(control, signal);
    if (state.tooLarge) throw controlError('RESPONSE_TOO_LARGE', 'responded');
    return result;
  } catch (err) {
    throw dispatchError(err, state, signal);
  }
}

async function getSettings(config, expectedDeviceId, callOptions = {}) {
  requireValidId(expectedDeviceId);
  return executeLocalEndpoint(
    config,
    expectedDeviceId,
    (control, signal) => control.getLocalSettings({ signal }),
    callOptions,
  );
}

async function setSettings(config, expectedDeviceId, input, callOptions = {}) {
  requireValidId(expectedDeviceId);
  const normalized = validateSettingsUpdateInput(input);
  return executeLocalEndpoint(
    config,
    expectedDeviceId,
    (control, signal) => control.replaceLocalSettings(normalized, { signal }),
    callOptions,
  );
}

async function getServiceStatus(config, expectedDeviceId, callOptions = {}) {
  requireValidId(expectedDeviceId);
  return executeLocalEndpoint(
    config,
    expectedDeviceId,
    (control, signal) => control.getServiceStatus({ signal }),
    callOptions,
  );
}

export function createLocalControlAdapter(options) {
  const config = { ...validateOptions(options), defaultClientId: `local-adapter:${randomUUID()}` };
  const execute = async function execute(expectedDeviceId, method, params, callOptions = {}) {
    return executeCall(config, expectedDeviceId, method, params, callOptions);
  };
  execute.live = (expectedDeviceId, target, liveOptions = {}) =>
    live(config, expectedDeviceId, target, liveOptions);
  execute.openShower = (expectedDeviceId, target, options) => openShower(config, expectedDeviceId, target, options);
  execute.prepareBrowserFrames = (expectedDeviceId, target, streamOptions) =>
    prepareBrowserFrames(config, expectedDeviceId, target, streamOptions);
  execute.getHostInfo = (callOptions = {}) => fetchHostInfo(config, callOptions);
  execute.getSettings = (expectedDeviceId, callOptions = {}) =>
    getSettings(config, expectedDeviceId, callOptions);
  execute.setSettings = (expectedDeviceId, input, callOptions = {}) =>
    setSettings(config, expectedDeviceId, input, callOptions);
  execute.getServiceStatus = (expectedDeviceId, callOptions = {}) =>
    getServiceStatus(config, expectedDeviceId, callOptions);
  return execute;
}
