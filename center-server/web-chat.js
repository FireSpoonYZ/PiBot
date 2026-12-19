// Same-origin owner sessions can use existing Host private chats, not arbitrary Relay methods.
import { checkSchema } from './routes.js';
import { assertId } from '../host-core/message-protocol.js';
import {
  CONTROL_ERROR_CODES,
  CONTROL_OUTCOMES,
  MAX_CONTROL_JSON_BYTES,
  normalizeControlCall,
} from '../host-core/remote-control-protocol.js';
import {
  MAX_LIVE_JSON_BYTES,
  normalizeLiveTarget,
} from '../host-core/remote-live-protocol.js';
import { errorStatus as controlErrorStatus } from '../host-core/control-http.js';
import {
  OPERATION_ERROR_MESSAGES,
  OPERATION_ERROR_STATUS,
} from './operations/errors.js';

export const WEB_CHAT_ALLOWED_METHODS = Object.freeze(new Set([
  'history',
  'submit',
  'getSubmission',
  'abort',
  'contextStatus',
  'uploadAttachment',
  'getAttachment',
  'editMessage',
  'withdrawQueued',
  'steerQueued',
  'compact',
  'clearHistory',
  'getBotBoard',
  'callCapabilityAction',
]));

const CALL_BODY_LIMIT = MAX_CONTROL_JSON_BYTES + 4096;
const LIVE_BODY_LIMIT = 16 * 1024;
const DEFAULT_HEARTBEAT_MS = 15 * 1000;
const DEFAULT_MAX_LIFETIME_MS = 60 * 60 * 1000;
const DEFAULT_BACKPRESSURE_TIMEOUT_MS = 15 * 1000;
const DEFAULT_MAX_BUFFERED_BYTES = MAX_LIVE_JSON_BYTES * 2;
const GRACE_DESTROY_MS = 2000;

const QUESTIONNAIRE_ACTION = 'answerQuestionnaire';
const CALL_BODY_KEYS = new Set(['targetDeviceId', 'method', 'params']);
const LIVE_BODY_KEYS = new Set(['targetDeviceId', 'target']);
const QUESTIONNAIRE_REQUEST_KEYS = new Set(['requestId', 'deviceId', 'botId', 'input']);

const LIVE_NORMAL_END_REASONS = new Set([
  'stopped',
  'cancelled',
  'session_closed',
  'retired',
  'listener_error',
  'session_failed',
]);

const BRIDGE_ERROR_STATUS = Object.freeze({
  ...controlErrorStatus,
  ...OPERATION_ERROR_STATUS,
  INVALID_UTF8: 400,
  INVALID_JSON: 400,
  INVALID_BODY: 400,
  TURN_RECOVERY_REQUIRED: 403,
  GOOGLE_WORKSPACE_PRIVACY_BLOCKED: 403,
  TURN_SET_CHANGED: 409,
  TURN_SYNC_FAILED: 409,
  GOOGLE_APPROVAL_EXPIRED: 409,
  REQUEST_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RPC_BUSY: 429,
  OFFLINE: 503,
  NOT_CONNECTED: 503,
  DISCONNECTED: 503,
  CONNECT_FAILED: 503,
  BACKPRESSURE: 503,
  GOOGLE_WORKSPACE_PRIVACY_UNAVAILABLE: 503,
  COMPACTION_FAILED: 502,
  WORK_GENERATION_FAILED: 502,
  STORE_FAILED: 502,
  INTERNAL: 502,
});

class WebChatError extends Error {
  constructor(status, code, outcome = 'not-sent') {
    super(safeMessageForCode(code));
    this.status = status;
    this.code = code;
    this.outcome = outcome;
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertOnlyKeys(obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new WebChatError(400, 'INVALID_ARGUMENT');
    }
  }
}

function safeMessageForCode(code) {
  if (Object.hasOwn(OPERATION_ERROR_MESSAGES, code)) return OPERATION_ERROR_MESSAGES[code];
  if (code === 'INTERNAL_ERROR') return 'Internal error';
  if (code === 'UNAUTHENTICATED') return 'Authentication required';
  if (code === 'CSRF_INVALID') return 'Invalid CSRF token';
  return code.replaceAll('_', ' ').toLowerCase();
}

function sendChatError(reply, status, code, outcome = 'not-sent') {
  return reply.code(status).send({
    error: {
      code,
      message: safeMessageForCode(code),
      details: { outcome },
    },
  });
}

function mapBridgeCallError(err) {
  const code = err?.code === 'DEVICE_OFFLINE' || CONTROL_ERROR_CODES.has(err?.code) ? err.code : 'INTERNAL_ERROR';
  const outcome = CONTROL_OUTCOMES.has(err?.outcome) ? err.outcome
    : code === 'DEVICE_OFFLINE' ? 'not-sent' : 'unconfirmed';
  // A Host authentication failure must not sign the owner out of Center.
  const status = BRIDGE_ERROR_STATUS[code] ?? 502;
  return new WebChatError(status === 401 ? 502 : status, code, outcome);
}

function checkQuestionnaireAction(store, { installationId, action, request }, targetDeviceId) {
  if (request.deviceId !== targetDeviceId) {
    throw new WebChatError(403, 'FORBIDDEN');
  }
  assertOnlyKeys(request, QUESTIONNAIRE_REQUEST_KEYS);
  try {
    assertId(request.requestId, 'request.requestId');
    assertId(request.botId, 'request.botId');
  } catch {
    throw new WebChatError(400, 'INVALID_ARGUMENT');
  }
  const installation = store.getInstallation(installationId);
  if (installation?.packageId !== 'e-launcher.ask-user-question' || installation.kind !== 'plugin' ||
      installation.target !== 'host' || !store.isActive(installation) ||
      !store.getBotCapability(targetDeviceId, request.botId, installationId).enabled) {
    throw new WebChatError(403, 'FORBIDDEN');
  }
  // Check the installed version, not a second copy of the questionnaire schema.
  const version = store.getPackageVersion(installation.packageId, installation.targetVersion);
  const declared = version?.manifest.actions?.find(item => item.id === action);
  if (!declared?.inputSchema) throw new WebChatError(403, 'FORBIDDEN');
  const { input } = request;
  if (!checkSchema(declared.inputSchema, input) || !Number.isSafeInteger(input.conversationId) ||
      !input.requestId.trim() || (input.cancelled && input.answers.length) ||
      ![input.requestId, input.globalNote, ...input.answers.flatMap(a => [a.customText, a.notes])]
        .every(value => value === undefined || value.isWellFormed())) {
    throw new WebChatError(400, 'INVALID_ARGUMENT');
  }
}

export function registerWebChatRoutes(app, {
  store,
  bridge,
  publicUrl,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  maxLifetimeMs = DEFAULT_MAX_LIFETIME_MS,
  backpressureTimeoutMs = DEFAULT_BACKPRESSURE_TIMEOUT_MS,
  maxBufferedBytes = DEFAULT_MAX_BUFFERED_BYTES,
}) {
  const allowedPublicOrigin = new URL(publicUrl).origin;
  let closed = false;
  // Relay already bounds the number of watches per internal client.
  const allStreams = new Set();

  function assertChatTarget(targetDeviceId, botIds) {
    const device = bridge.registry.get(targetDeviceId);
    if (!device || device.revokedAt !== null || targetDeviceId === bridge.deviceId) {
      throw new WebChatError(404, 'NOT_FOUND');
    }
    const known = new Set(store.listDeviceBots(targetDeviceId).map(bot => bot.botId));
    if (botIds.some(id => !known.has(id))) throw new WebChatError(404, 'BOT_NOT_FOUND');
  }

  function checkStreamTargetInvalid(targetDeviceId, botId) {
    try {
      assertChatTarget(targetDeviceId, [botId]);
      return null;
    } catch (error) {
      if (!(error instanceof WebChatError)) return 'INTERNAL';
      return error.code === 'NOT_FOUND' ? 'REVOKED' : error.code;
    }
  }

  function sweepInvalidStreams() {
    if (closed || allStreams.size === 0) return;
    for (const stream of allStreams) {
      const code = checkStreamTargetInvalid(stream.targetDeviceId, stream.botId);
      if (code !== null) {
        stream.teardown({
          cancelWatch: true,
          endFrame: { type: 'end', reason: 'error', code },
        });
      }
    }
  }

  const unsubStoreDir = store.onBotDirectoryChanged(sweepInvalidStreams);
  const unsubBridgeDir = bridge.onDirectoryChange(sweepInvalidStreams);

  function requireOwnerCookieOnly(req, reply, done) {
    reply.header('Cache-Control', 'private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    // Reject any Authorization header (including device OAuth Bearer) and non-cookie sessions.
    if (req.headers.authorization !== undefined || req.oauthDeviceId || req.session?.get('owner') !== true) {
      return sendChatError(reply, 401, 'UNAUTHENTICATED');
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== allowedPublicOrigin && origin !== `${req.protocol}://${req.headers.host}`) {
      return sendChatError(reply, 403, 'FORBIDDEN');
    }
    done();
  }

  function requireJsonContentType(req, reply, done) {
    const contentType = req.headers['content-type'];
    if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/i.test(contentType.trim())) {
      return sendChatError(reply, 415, 'UNSUPPORTED_MEDIA_TYPE');
    }
    done();
  }

  function chatErrorHandler(error, _req, reply) {
    if (reply.sent) return;
    if (error instanceof WebChatError) {
      return sendChatError(reply, error.status, error.code, error.outcome);
    }
    const rawCode = error?.code;
    if (rawCode === 'FST_CSRF_INVALID_TOKEN' || rawCode === 'FST_CSRF_MISSING_SECRET') {
      return sendChatError(reply, 403, 'CSRF_INVALID');
    }
    if (error?.statusCode === 413 || rawCode === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return sendChatError(reply, 413, 'REQUEST_TOO_LARGE');
    }
    if (error?.statusCode === 415 || rawCode === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return sendChatError(reply, 415, 'UNSUPPORTED_MEDIA_TYPE');
    }
    if (
      error?.statusCode === 400
      || rawCode === 'FST_ERR_CTP_INVALID_JSON_BODY'
      || rawCode === 'FST_ERR_CTP_EMPTY_JSON_BODY'
    ) {
      return sendChatError(reply, 400, 'INVALID_JSON');
    }
    if (error?.statusCode === 429) {
      return sendChatError(reply, 429, 'RATE_LIMITED');
    }
    return sendChatError(reply, 500, 'INTERNAL_ERROR');
  }

  function openLiveStream({ req, res, ownerSessionId, targetDeviceId, target }) {
    let finished = false;
    let receivedSnapshot = false;
    let blocked = false;
    let watch = null;
    let heartbeatTimer = null;
    let lifetimeTimer = null;
    let drainTimer = null;
    let graceDestroyTimer = null;

    function scheduleGraceDestroy() {
      if (graceDestroyTimer || res.destroyed) return;
      graceDestroyTimer = setTimeout(() => {
        graceDestroyTimer = null;
        if (!res.destroyed && !res.writableFinished) {
          try { res.destroy(); } catch { /* ignore */ }
        }
      }, GRACE_DESTROY_MS);
      graceDestroyTimer.unref?.();
    }

    function clearTimers() {
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      if (lifetimeTimer) { clearTimeout(lifetimeTimer); lifetimeTimer = null; }
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
    }

    function startDrainTimer() {
      if (drainTimer || finished) return;
      drainTimer = setTimeout(() => {
        drainTimer = null;
        teardown({
          cancelWatch: true,
          endFrame: { type: 'end', reason: 'error', code: 'BACKPRESSURE' },
          forceGraceDestroy: true,
        });
      }, backpressureTimeoutMs);
      drainTimer.unref?.();
    }

    function onDrain() {
      blocked = false;
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
    }

    function onDisconnect() {
      teardown({ cancelWatch: true, destroyRes: true });
    }

    function onResponseClose() {
      if (!res.writableFinished) onDisconnect();
    }

    function onResponseFinish() {
      if (graceDestroyTimer) {
        clearTimeout(graceDestroyTimer);
        graceDestroyTimer = null;
      }
    }

    function teardown({ cancelWatch = false, endFrame = null, destroyRes = false, forceGraceDestroy = false } = {}) {
      if (finished) return;
      finished = true;
      clearTimers();
      req.raw.off('aborted', onDisconnect);
      res.off('drain', onDrain);
      res.off('close', onResponseClose);
      res.off('error', onDisconnect);
      allStreams.delete(stream);
      if (cancelWatch) {
        try { watch?.cancel(); } catch { /* ignore */ }
      }
      if (destroyRes) {
        res.off('finish', onResponseFinish);
        if (graceDestroyTimer) { clearTimeout(graceDestroyTimer); graceDestroyTimer = null; }
        if (!res.destroyed) {
          try { res.destroy(); } catch { /* ignore */ }
        }
        return;
      }
      if (!res.destroyed && !res.writableEnded) {
        try {
          if (endFrame !== null) {
            res.write(JSON.stringify(endFrame) + '\n');
          }
          res.end();
          if (blocked || forceGraceDestroy) scheduleGraceDestroy();
        } catch {
          try { res.destroy(); } catch { /* ignore */ }
        }
      }
    }

    const stream = {
      ownerSessionId,
      targetDeviceId,
      botId: target.botId,
      teardown,
    };
    allStreams.add(stream);

    req.raw.on('aborted', onDisconnect);
    res.on('drain', onDrain);
    res.on('close', onResponseClose);
    res.on('error', onDisconnect);
    res.once('finish', onResponseFinish);

    heartbeatTimer = setInterval(() => {
      if (finished || closed || res.destroyed || res.writableEnded) {
        teardown({ cancelWatch: true, destroyRes: true });
        return;
      }
      const invalidCode = checkStreamTargetInvalid(targetDeviceId, target.botId);
      if (invalidCode !== null) {
        teardown({
          cancelWatch: true,
          endFrame: { type: 'end', reason: 'error', code: invalidCode },
        });
        return;
      }
      if (blocked) return;
      try {
        if (!res.write('\n')) {
          blocked = true;
          startDrainTimer();
        }
      } catch {
        teardown({ cancelWatch: true, destroyRes: true });
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();

    lifetimeTimer = setTimeout(() => {
      teardown({
        cancelWatch: true,
        endFrame: { type: 'end', reason: 'error', code: 'TIMEOUT' },
      });
    }, maxLifetimeMs);
    lifetimeTimer.unref?.();

    try {
      watch = bridge.live(targetDeviceId, target, {
        onFrame(frame) {
          if (finished || closed || res.destroyed || res.writableEnded) {
            teardown({ cancelWatch: true, destroyRes: true });
            return false;
          }
          if (
            !isPlainObject(frame)
            || (frame.type !== 'snapshot' && frame.type !== 'update')
            || frame.botId !== target.botId
            || frame.scopeId !== undefined
            || (frame.type === 'update' && !receivedSnapshot)
          ) {
            teardown({
              cancelWatch: true,
              endFrame: { type: 'end', reason: 'error', code: 'BAD_FRAME' },
            });
            return false;
          }
          if (frame.type === 'snapshot') receivedSnapshot = true;
          const line = JSON.stringify(frame) + '\n';
          const lineBytes = Buffer.byteLength(line, 'utf8');
          if (res.writableLength + lineBytes > maxBufferedBytes) {
            teardown({
              cancelWatch: true,
              endFrame: { type: 'end', reason: 'error', code: 'BACKPRESSURE' },
              forceGraceDestroy: true,
            });
            return false;
          }
          try {
            if (!res.write(line)) {
              blocked = true;
              startDrainTimer();
            }
            return true;
          } catch {
            teardown({ cancelWatch: true, destroyRes: true });
            return false;
          }
        },
        onEnd(endFrame) {
          if (finished) return;
          let outboundEnd;
          if (endFrame?.reason === 'error') {
            const code = typeof endFrame.code === 'string' && CONTROL_ERROR_CODES.has(endFrame.code)
              ? endFrame.code
              : 'INTERNAL';
            outboundEnd = { type: 'end', reason: 'error', code };
          } else if (!receivedSnapshot || !LIVE_NORMAL_END_REASONS.has(endFrame?.reason)) {
            outboundEnd = { type: 'end', reason: 'error', code: 'BAD_RESPONSE' };
          } else {
            outboundEnd = { type: 'end', reason: endFrame.reason };
          }
          teardown({ cancelWatch: false, endFrame: outboundEnd });
        },
      });
      if (finished) {
        try { watch?.cancel(); } catch { /* ignore */ }
      }
    } catch (err) {
      const code = typeof err?.code === 'string' && CONTROL_ERROR_CODES.has(err.code)
        ? err.code
        : err?.code === 'DEVICE_OFFLINE'
          ? 'OFFLINE'
          : 'INTERNAL';
      teardown({
        cancelWatch: false,
        endFrame: { type: 'end', reason: 'error', code },
      });
    }
  }

  const hooks = [requireOwnerCookieOnly, app.csrfProtection, requireJsonContentType];

  app.post('/api/chat/call', {
    onRequest: hooks,
    bodyLimit: CALL_BODY_LIMIT,
    errorHandler: chatErrorHandler,
  }, async (req, reply) => {
    if (closed) {
      throw new WebChatError(503, 'DISCONNECTED');
    }
    const body = req.body;
    if (!isPlainObject(body)) {
      throw new WebChatError(400, 'INVALID_ARGUMENT');
    }
    assertOnlyKeys(body, CALL_BODY_KEYS);
    let targetDeviceId;
    try {
      assertId(body.targetDeviceId, 'targetDeviceId');
      targetDeviceId = body.targetDeviceId;
    } catch {
      throw new WebChatError(400, 'INVALID_ARGUMENT');
    }
    if (typeof body.method !== 'string' || !body.method.isWellFormed() || body.method.trim() === '') {
      throw new WebChatError(400, 'INVALID_ARGUMENT');
    }
    if (!WEB_CHAT_ALLOWED_METHODS.has(body.method)) {
      throw new WebChatError(403, 'FORBIDDEN');
    }
    if (!isPlainObject(body.params)) {
      throw new WebChatError(400, 'INVALID_ARGUMENT');
    }

    let normalized;
    try {
      normalized = normalizeControlCall(body.method, body.params);
    } catch (err) {
      if (err?.code === 'REQUEST_TOO_LARGE') {
        throw new WebChatError(413, 'REQUEST_TOO_LARGE');
      }
      throw new WebChatError(400, 'INVALID_ARGUMENT');
    }

    const callParams = normalized.params;
    let targetBotIds;
    if (normalized.method === 'getBotBoard') {
      if (callParams.botIds.length === 0) {
        throw new WebChatError(400, 'INVALID_ARGUMENT');
      }
      targetBotIds = callParams.botIds;
    } else if (normalized.method === 'callCapabilityAction') {
      if (callParams.action !== QUESTIONNAIRE_ACTION) throw new WebChatError(403, 'FORBIDDEN');
      targetBotIds = [callParams.request.botId];
    } else {
      targetBotIds = [callParams.botId];
    }

    assertChatTarget(targetDeviceId, targetBotIds);
    if (normalized.method === 'callCapabilityAction') checkQuestionnaireAction(store, callParams, targetDeviceId);

    try {
      return await bridge.call(targetDeviceId, normalized.method, callParams);
    } catch (err) {
      throw mapBridgeCallError(err);
    }
  });

  app.post('/api/chat/live', {
    onRequest: hooks,
    bodyLimit: LIVE_BODY_LIMIT,
    errorHandler: chatErrorHandler,
  }, (req, reply) => {
    if (closed) {
      throw new WebChatError(503, 'DISCONNECTED');
    }
    const ownerSessionId = req.session?.get?.('ownerSessionId');
    if (typeof ownerSessionId !== 'string' || !ownerSessionId) {
      throw new WebChatError(401, 'UNAUTHENTICATED');
    }
    const body = req.body;
    if (!isPlainObject(body)) {
      throw new WebChatError(400, 'INVALID_ARGUMENT');
    }
    assertOnlyKeys(body, LIVE_BODY_KEYS);
    let targetDeviceId;
    let normalizedTarget;
    try {
      assertId(body.targetDeviceId, 'targetDeviceId');
      targetDeviceId = body.targetDeviceId;
      normalizedTarget = normalizeLiveTarget(body.target);
    } catch {
      throw new WebChatError(400, 'INVALID_ARGUMENT');
    }
    if (normalizedTarget.kind !== 'primary') {
      throw new WebChatError(403, 'FORBIDDEN');
    }

    assertChatTarget(targetDeviceId, [normalizedTarget.botId]);

    if (req.raw.aborted || req.raw.destroyed || reply.raw.destroyed) {
      reply.hijack();
      if (!reply.raw.destroyed) reply.raw.destroy();
      return;
    }

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.setTimeout?.(0);
    req.raw.socket?.setTimeout?.(0);

    openLiveStream({ req, res, ownerSessionId, targetDeviceId, target: normalizedTarget });
  });

  function closeOwnerSession(ownerSessionId) {
    if (typeof ownerSessionId !== 'string' || !ownerSessionId) return;
    for (const stream of allStreams) {
      if (stream.ownerSessionId !== ownerSessionId) continue;
      stream.teardown({
        cancelWatch: true,
        endFrame: { type: 'end', reason: 'error', code: 'CANCELLED' },
        forceGraceDestroy: true,
      });
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    try { unsubStoreDir(); } catch { /* ignore */ }
    try { unsubBridgeDir(); } catch { /* ignore */ }
    for (const stream of allStreams) {
      stream.teardown({
        cancelWatch: true,
        endFrame: { type: 'end', reason: 'error', code: 'DISCONNECTED' },
        forceGraceDestroy: true,
      });
    }
  }

  return {
    closeOwnerSession,
    close,
  };
}
