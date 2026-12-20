import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { assertDeviceToken } from './relay-protocol.js';
import { assertId } from './message-protocol.js';
import { normalizeConfigTag, sameConfigTag } from './center-config-sync.js';
import {
  MCP_DISPATCH_CAPABILITY_HEADER,
  MCP_DISPATCH_SESSION_ISOLATION,
} from './mcp-dispatch-policy.js';
import {
  ANTIGRAVITY_RUN_PATH,
  ANTIGRAVITY_TOOL_RESULT_PATH,
  ANTIGRAVITY_STEER_PATH,
  ANTIGRAVITY_CANCEL_PATH,
  ANTIGRAVITY_MAX_FRAME_BYTES,
} from '../center-contract/antigravity.js';
import {
  CENTER_FILES_SSE_EVENT,
  isUuid,
  validateCenterFileName,
} from '../center-contract/files.js';
import {
  CENTER_BOT_DIRECTORY_CHANGED_EVENT,
  CENTER_HOST_CAPABILITIES_EVENT,
  CENTER_TASKS_CHANGED_EVENT,
  CENTER_TASK_CHANGES_PATH,
  isKnownCenterChangeEvent,
  parseCenterHostCapabilities,
  parseTaskChangeCursor,
} from '../center-contract/host-events.js';

const GOOGLE_ASSISTANT_POLL_HEADER = 'x-pibot-google-assistant';
const GOOGLE_ASSISTANT_POLL_VALUE = 'batch-v1';
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function parseSha256FromEtag(etag) {
  if (typeof etag !== 'string') return null;
  let cleaned = etag.trim();
  if (cleaned.startsWith('W/')) cleaned = cleaned.slice(2).trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (cleaned.toLowerCase().startsWith('sha256:')) {
    cleaned = cleaned.slice(7).trim();
  }
  const lower = cleaned.toLowerCase();
  return SHA256_HEX_RE.test(lower) ? lower : null;
}

function parseFilenameFromContentDisposition(header) {
  if (typeof header !== 'string' || !header.trim()) return null;
  const starMatch = /;\s*filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\s]+)/i.exec(header);
  if (starMatch) {
    try {
      const decoded = decodeURIComponent(starMatch[1]);
      if (decoded.trim()) return decoded;
    } catch { /* fall back to quoted filename */ }
  }
  const quotedMatch = /;\s*filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(header);
  if (quotedMatch) {
    const unescaped = quotedMatch[1].replace(/\\(.)/g, '$1');
    if (unescaped.trim()) return unescaped;
  }
  const bareMatch = /;\s*filename\s*=\s*([^;\s]+)/i.exec(header);
  if (bareMatch && bareMatch[1].trim()) return bareMatch[1].trim();
  return null;
}

function waitForStreamDrain(req, signal) {
  return new Promise((resolve, reject) => {
    if (req.destroyed || req.writableEnded) {
      resolve();
      return;
    }
    const cleanup = () => {
      req.removeListener('drain', onDrain);
      req.removeListener('response', onResponse);
      req.removeListener('close', onClose);
      req.removeListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onResponse = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); resolve(); };
    const onError = (err) => { cleanup(); reject(err); };
    const onAbort = () => {
      cleanup();
      reject(Object.assign(new Error('Request was aborted'), { name: 'AbortError' }));
    };
    req.once('drain', onDrain);
    req.once('response', onResponse);
    req.once('close', onClose);
    req.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function centerError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function validateCenterUrl(centerUrl) {
  let base;
  try { base = new URL(centerUrl); } catch { throw centerError('INVALID_ARGUMENT', 'invalid center URL'); }
  if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(base.hostname))) ||
      base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw centerError('INVALID_ARGUMENT', 'center URL must be an HTTPS origin or loopback HTTP origin');
  }
  return base;
}

export async function connectCenter({ centerUrl, deviceId, deviceToken, ca, signal, oauthToken, onOAuthToken, onDisconnect, onChange, onWebhookReady, onTaskReady, onClientReleasePublished, onFilesChanged, onTasksChanged, onBotDirectoryChanged, onCapabilities }) {
  const base = validateCenterUrl(centerUrl);
  assertId(deviceId, 'deviceId');
  assertDeviceToken(deviceToken);
  const transport = base.protocol === 'https:' ? https : http;
  const agent = base.protocol === 'https:'
    ? new https.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 12, ca })
    : new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 12 });
  const requests = new Set();
  let closed = false;
  let events;
  let watchdog;
  let ownerCookie = '';
  let ownerCsrf = '';
  let currentOAuthToken = typeof oauthToken === 'string' && oauthToken.trim() !== '' ? oauthToken : '';
  let oauthTokenPromise = null;
  let ownerQueue = Promise.resolve();
  // Named events the Center explicitly advertised on THIS stream (capabilities
  // frame). An event counts as supported only when it is also delivered to a
  // consumer here, so unwired callers keep their legacy polling.
  let advertisedEvents = new Set();
  const deliveredEvents = new Set();
  if (typeof onTasksChanged === 'function') deliveredEvents.add(CENTER_TASKS_CHANGED_EVENT);
  if (typeof onBotDirectoryChanged === 'function') deliveredEvents.add(CENTER_BOT_DIRECTORY_CHANGED_EVENT);
  const disconnect = (error) => {
    if (closed) return;
    closed = true;
    clearTimeout(watchdog);
    ownerCookie = '';
    ownerCsrf = '';
    currentOAuthToken = '';
    oauthTokenPromise = null;
    for (const active of requests) active.destroy();
    events?.destroy();
    agent.destroy();
    onDisconnect?.(error);
  };
  const headers = { Authorization: `Bearer ${deviceToken}`, 'X-Device-Id': deviceId };
  const start = (path, { method = 'GET', body, signal, headers: extraHeaders, agent: overrideAgent = agent } = {}) => {
    if (closed) throw centerError('CENTER_OFFLINE', 'center is disconnected');
    const req = transport.request(new URL(path, base), {
      method,
      agent: overrideAgent,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(extraHeaders ?? {}),
      },
      ca, signal,
    });
    requests.add(req);
    req.once('close', () => requests.delete(req));
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
    return req;
  };
  const readStructuredError = async (response, { allowedCodePattern = /^[A-Z][A-Z0-9_]{1,63}$/, blockedCodes = null, requireJsonContentType = false } = {}) => {
    if (requireJsonContentType) {
      const contentType = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'application/json' && !contentType.endsWith('+json')) {
        response.resume();
        return { code: null, message: null };
      }
    }
    const chunks = [];
    let totalBytes = 0;
    let oversized = false;
    for await (const chunk of response) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > 65536) {
        oversized = true;
        response.destroy();
        break;
      }
      chunks.push(buf);
    }
    if (oversized || totalBytes === 0) return { code: null, message: null };
    try {
      const parsed = JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8'));
      if (
        parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
        parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
      ) {
        const rawCode = parsed.error.code;
        const rawMsg = parsed.error.message;
        const validCode = typeof rawCode === 'string' && allowedCodePattern.test(rawCode) && (!blockedCodes || !blockedCodes.has(rawCode));
        const validMsg = typeof rawMsg === 'string' && rawMsg.trim() !== '' && rawMsg.length <= 512;
        return {
          code: validCode ? rawCode : null,
          message: validMsg ? rawMsg : null,
        };
      }
    } catch { /* 非 JSON 错误体按状态码兜底 */ }
    return { code: null, message: null };
  };
  const request = async (path, options = {}) => {
    // 条件读（仅配置快照/部署计划）：只在调用方给出有界标签时发送 If-None-Match；
    // 304 只在发送过标签时才接受，服务端在设备鉴权通过后才会回 304。
    const conditionalTag = options.conditional ? normalizeConfigTag(options.ifNoneMatch) : null;
    const req = start(path, conditionalTag ? { ...options, headers: { ...(options.headers ?? {}), 'If-None-Match': conditionalTag } } : options);
    req.setTimeout(30000, () => req.destroy(centerError('CENTER_OFFLINE', 'center request timed out')));
    const response = await new Promise((resolve, reject) => { req.once('response', resolve); req.once('error', reject); });
    if (conditionalTag && response.statusCode === 304) {
      response.resume();
      // 保守策略：304 必须回显与请求等价的 ETag（强/弱形式等价）；缺失或显式不同均拒绝，
      // 不在此盲目重复请求，由调用方作废稳定基准并在下一轮无条件整包读取。
      const responseTag = normalizeConfigTag(response.headers.etag);
      if (!sameConfigTag(responseTag, conditionalTag)) {
        throw centerError('CENTER_REQUEST_FAILED', 'center not-modified response is not verifiable');
      }
      return { notModified: true, etag: responseTag };
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      const isOAuthTokenPath = path === '/api/oauth/token';
      const isTaskPath = path.startsWith('/api/host/tasks/') || path.startsWith('/api/host/task-dispatches/');
      // turn 准入端点透传服务端类型化错误码（TURN_SET_CHANGED/TURN_SYNC_FAILED 等）；
      // bot 管理端点同样透传有界类型码，REVISION_CONFLICT 等 CAS 失败不会丢成
      // BAD_RESPONSE。其他路径保持既有 CENTER_REQUEST_FAILED 语义及 ownerRequest 回退。
      const isOperationPath = path === '/api/host/operations/call';
      const typedTurnError = isOperationPath || path.startsWith('/api/host/turns/') ||
        isTaskPath ||
        /^\/api\/host\/devices\/[^/]+\/bots\/[^/]+\/(skills|skill-reviews|learning|installations)$/.test(path);
      // /api/host/vault/* 只透传固定 VAULT_* 码/消息；其他错误仍走状态码兜底。
      const typedVaultError = path.startsWith('/api/host/vault/');
      let errorCode = null;
      let errorMessage = null;
      if (isOAuthTokenPath && response.statusCode === 403) {
        const { code } = await readStructuredError(response);
        if (code === 'OAUTH_ACCESS_REVOKED') {
          throw centerError('OAUTH_ACCESS_REVOKED', '此设备的中心管理权限已被停用');
        }
      } else if (path.endsWith('/tools/approval') && response.statusCode >= 400 && response.statusCode < 500 && response.statusCode !== 401) {
        const { code } = await readStructuredError(response, {
          allowedCodePattern: /^GOOGLE_APPROVAL_EXPIRED$/, requireJsonContentType: true,
        });
        if (code) throw centerError(code, 'The Google approval has expired.');
      } else if (typedTurnError || typedVaultError) {
        // 任务路径仅透传真实 Center 应用层 4xx JSON 错误（保留 401 断连兜底，拒绝 5xx/网关错误页透传）。
        const allowStatus = !isTaskPath || (response.statusCode >= 400 && response.statusCode < 500 && response.statusCode !== 401);
        if (allowStatus) {
          const { code, message } = await readStructuredError(response, {
            allowedCodePattern: typedVaultError ? /^VAULT_[A-Z0-9_]{1,60}$/ : /^[A-Z][A-Z0-9_]{1,63}$/,
            blockedCodes: isTaskPath ? new Set([
              'CENTER_OFFLINE',
              'NOT_CONNECTED',
              'UNAUTHORIZED',
              'RUNTIME_BUSY',
              'BAD_RESPONSE',
              'CENTER_REQUEST_FAILED',
            ]) : null,
            requireJsonContentType: isTaskPath || isOperationPath,
          });
          if (code) {
            errorCode = code;
            errorMessage = message;
          }
        } else {
          response.resume();
        }
      } else {
        response.resume();
      }
      if (errorCode) throw centerError(errorCode, errorMessage ?? 'center request failed');
      if (typedVaultError && response.statusCode === 404) {
        throw centerError('CENTER_VAULT_UNSUPPORTED', 'center does not support vault service');
      }
      if (response.statusCode === 409) throw centerError('REQUEST_CONFLICT', 'center revision conflict; reload before saving');
      if (response.statusCode === 401 || (response.statusCode === 403 && !path.startsWith('/api/host/devices/'))) {
        const error = centerError('UNAUTHORIZED', 'center authentication failed');
        if (response.statusCode === 401 || path === '/api/host/connection' || path.startsWith('/api/host/bot-directory')) disconnect(error);
        throw error;
      }
      if (path.startsWith('/api/host/devices/') && response.statusCode !== 404) {
        throw centerError('BAD_RESPONSE', `center request failed (${response.statusCode})`);
      }
      throw centerError('CENTER_REQUEST_FAILED', 'center request failed');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > (options.binary ? 256 * 1024 * 1024 : 16 * 1024 * 1024)) {
        response.destroy();
        throw centerError('CENTER_REQUEST_FAILED', 'center response too large');
      }
      chunks.push(chunk);
    }
    const result = Buffer.concat(chunks);
    if (options.binary) return result;
    if (response.statusCode === 204) {
      if (options.conditional) throw centerError('CENTER_REQUEST_FAILED', 'invalid center response');
      return;
    }
    let parsed;
    try { parsed = JSON.parse(result.toString('utf8')); }
    catch { throw centerError('CENTER_REQUEST_FAILED', 'invalid center response'); }
    // 旧 Center 不回 ETag：etag 为 null，调用方按原契约每次完整应用。
    if (options.conditional) return { notModified: false, etag: normalizeConfigTag(response.headers.etag), value: parsed };
    return parsed;
  };
  const ensureOAuthToken = async (signal) => {
    if (closed || signal?.aborted) throw centerError('CENTER_OFFLINE', 'center is disconnected');
    if (currentOAuthToken) return currentOAuthToken;
    if (!oauthTokenPromise) {
      const pending = (async () => {
        try {
          const result = await request('/api/oauth/token', { method: 'POST', body: {} });
          if (closed) throw centerError('CENTER_OFFLINE', 'center is disconnected');
          if (result && typeof result.accessToken === 'string' && result.accessToken.trim() !== '') {
            currentOAuthToken = result.accessToken;
            try {
              const maybePromise = onOAuthToken?.(currentOAuthToken);
              if (maybePromise && typeof maybePromise.then === 'function') {
                maybePromise.catch(() => {});
              }
            } catch { /* ignore persistence errors */ }
            return currentOAuthToken;
          }
          return null;
        } catch (err) {
          if (err?.code === 'OAUTH_ACCESS_REVOKED') throw err;
          if (err?.code === 'CENTER_REQUEST_FAILED') return null;
          throw err;
        } finally {
          if (oauthTokenPromise === pending) oauthTokenPromise = null;
        }
      })();
      oauthTokenPromise = pending;
    }
    if (!signal) return oauthTokenPromise;
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(centerError('CENTER_OFFLINE', 'center is disconnected'));
        return;
      }
      const onAbort = () => reject(centerError('CENTER_OFFLINE', 'center is disconnected'));
      signal.addEventListener('abort', onAbort, { once: true });
      oauthTokenPromise.then(
        (token) => {
          signal.removeEventListener('abort', onAbort);
          resolve(token);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  };
  const rawOwnerRequest = async (path, { method = 'GET', body, signal, useOAuth = true, passthroughErrors = false } = {}) => {
    // Node does not default to chunked framing for DELETE. Keep retries byte-identical.
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const sendOnce = async (usedOAuthToken) => {
      if (closed || signal?.aborted) throw centerError('CENTER_OFFLINE', 'center is disconnected');
      const req = transport.request(new URL(path, base), {
        method, agent, ca, signal,
        headers: {
          ...(usedOAuthToken ? { Authorization: `Bearer ${usedOAuthToken}` } : {}),
          ...(ownerCookie ? { Cookie: ownerCookie } : {}),
          ...(method !== 'GET' && !usedOAuthToken ? { 'X-CSRF-Token': ownerCsrf } : {}),
          ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': payload.length }),
        },
      });
      requests.add(req);
      req.once('close', () => requests.delete(req));
      req.setTimeout(30000, () => req.destroy(centerError('CENTER_OFFLINE', 'center request timed out')));
      req.end(payload);
      const response = await new Promise((resolve, reject) => { req.once('response', resolve); req.once('error', reject); });
      if (closed || signal?.aborted) { response.resume(); throw centerError('CENTER_OFFLINE', 'center is disconnected'); }
      if (!usedOAuthToken) {
        const cookies = response.headers['set-cookie'];
        if (cookies?.length) ownerCookie = cookies.map(cookie => cookie.split(';', 1)[0]).join('; ');
      }
      return response;
    };
    const executeOwnerCall = async (usedOAuthToken, hadCachedOAuth) => {
      let response = await sendOnce(usedOAuthToken);
      if (response.statusCode === 401 && usedOAuthToken && hadCachedOAuth) {
        response.on('error', () => {});
        response.resume();
        if (currentOAuthToken === usedOAuthToken) currentOAuthToken = '';
        const refreshed = await ensureOAuthToken(signal);
        usedOAuthToken = refreshed || '';
        response = await sendOnce(usedOAuthToken);
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        const { code: serverCode, message: serverMessage } = await readStructuredError(response);
        if (passthroughErrors && serverCode) {
          throw Object.assign(
            centerError(serverCode, serverMessage ?? `center request failed (${response.statusCode})`),
            { statusCode: response.statusCode },
          );
        }
        const code = response.statusCode === 409 ? 'REQUEST_CONFLICT'
          : response.statusCode === 401 || response.statusCode === 403 ? 'CONTROL_UNAUTHORIZED'
          : (passthroughErrors && response.statusCode === 404) ? 'NOT_FOUND'
          : 'BAD_RESPONSE';
        const defaultMsg = response.statusCode === 409 ? 'center revision conflict; reload before saving'
          : response.statusCode === 401 || response.statusCode === 403 ? 'center administrator authentication failed'
          : `center request failed (${response.statusCode})`;
        throw Object.assign(
          centerError(code, serverMessage ?? defaultMsg),
          { statusCode: response.statusCode },
        );
      }
      if (response.statusCode === 204) {
        response.resume();
        return undefined;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) { response.destroy(); throw centerError('BAD_RESPONSE', 'center response too large'); }
        chunks.push(chunk);
      }
      let result;
      try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw centerError('BAD_RESPONSE', 'invalid center response'); }
      if (closed || signal?.aborted) throw centerError('CENTER_OFFLINE', 'center is disconnected');
      if (path === '/api/session') {
        // SessionInfo.csrfToken 在未认证时为 null：Cookie 会话要求已认证时拿到 CSRF 令牌，Bearer OAuth 无需 CSRF。
        if (typeof result?.authenticated !== 'boolean' ||
            (!usedOAuthToken && result.authenticated && (typeof result.csrfToken !== 'string' || !result.csrfToken))) {
          throw centerError('BAD_RESPONSE', 'invalid center session');
        }
        if (typeof result.csrfToken === 'string' && result.csrfToken) ownerCsrf = result.csrfToken;
      }
      return result;
    };
    if (useOAuth && path !== '/api/session') {
      return (async () => {
        if (closed || signal?.aborted) throw centerError('CENTER_OFFLINE', 'center is disconnected');
        const hadCachedOAuth = Boolean(currentOAuthToken);
        const token = await ensureOAuthToken(signal);
        if (typeof token === 'string' && token !== '') {
          return executeOwnerCall(token, hadCachedOAuth);
        }
        const run = ownerQueue.then(async () => {
          if (closed || signal?.aborted) throw centerError('CENTER_OFFLINE', 'center is disconnected');
          return executeOwnerCall('', false);
        });
        ownerQueue = run.catch(() => {});
        return run;
      })();
    }
    const run = ownerQueue.then(async () => {
      if (closed || signal?.aborted) throw centerError('CENTER_OFFLINE', 'center is disconnected');
      let usedOAuthToken = '';
      const hadCachedOAuth = Boolean(currentOAuthToken);
      if (useOAuth) {
        const token = await ensureOAuthToken(signal);
        if (token) usedOAuthToken = token;
      }
      return executeOwnerCall(usedOAuthToken, hadCachedOAuth);
    });
    ownerQueue = run.catch(() => {});
    return run;
  };
  const ownerRequest = (path, options = {}) => rawOwnerRequest(path, { ...options, useOAuth: true, passthroughErrors: false });
  const adminRequest = (path, options = {}) => rawOwnerRequest(path, { ...options, useOAuth: true, passthroughErrors: true });
  const fetchOwnerSession = async (signal) => {
    const session = await ownerRequest('/api/session', { signal });
    return { authenticated: session.authenticated };
  };
  // 真实中心会话探测：有 OAuth 令牌时带 Bearer 验证并直接返回 { authenticated: true }，旧中心回退 Cookie 会话。
  const ownerSession = async (signal) => {
    if (closed || signal?.aborted) throw centerError('CENTER_OFFLINE', 'center is disconnected');
    return fetchOwnerSession(signal);
  };
  const botModelPath = (targetDeviceId, botId) => '/api/devices/' + encodeURIComponent(targetDeviceId) + '/bots/' + encodeURIComponent(botId) + '/model-config';
  const hostBotModelPath = (targetDeviceId, botId) => '/api/host/devices/' + encodeURIComponent(targetDeviceId) + '/bots/' + encodeURIComponent(botId) + '/model-config';
  const botCwdPath = (targetDeviceId, botId) => '/api/devices/' + encodeURIComponent(targetDeviceId) + '/bots/' + encodeURIComponent(botId) + '/cwd';
  const hostBotCwdPath = (targetDeviceId, botId) => '/api/host/devices/' + encodeURIComponent(targetDeviceId) + '/bots/' + encodeURIComponent(botId) + '/cwd';
  const botCapabilitiesPath = (targetDeviceId, botId) => '/api/devices/' + encodeURIComponent(targetDeviceId) + '/bots/' + encodeURIComponent(botId) + '/capabilities';
  const hostBotCapabilitiesPath = (targetDeviceId, botId) => '/api/host/devices/' + encodeURIComponent(targetDeviceId) + '/bots/' + encodeURIComponent(botId) + '/capabilities';
  const runtimeStatusPath = (targetDeviceId) => '/api/devices/' + encodeURIComponent(targetDeviceId) + '/runtime-status';
  const hostRuntimeStatusPath = (targetDeviceId) => '/api/host/devices/' + encodeURIComponent(targetDeviceId) + '/runtime-status';
  const hostBotManagePath = (targetDeviceId, botId, domain) => '/api/host/devices/' + encodeURIComponent(targetDeviceId) + '/bots/' + encodeURIComponent(botId) + '/' + domain;
  try {
    const req = start('/api/host/events', { signal, agent: false });
    req.setTimeout(15000, () => req.destroy(centerError('CENTER_OFFLINE', 'center connection timed out')));
    events = await new Promise((resolve, reject) => { req.once('response', resolve); req.once('error', reject); });
    req.setTimeout(0);
    if (events.statusCode !== 200 || !String(events.headers['content-type'] ?? '').startsWith('text/event-stream')) {
      events.resume();
      throw events.statusCode === 401 || events.statusCode === 403
        ? centerError('UNAUTHORIZED', 'center authentication failed')
        : centerError('CENTER_OFFLINE', 'center event stream unavailable');
    }
    let buffer = '';
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => events.destroy(), 45000);
      watchdog.unref?.();
    };
    const disconnected = () => disconnect(centerError('CENTER_OFFLINE', 'center event stream disconnected'));
    events.setEncoding('utf8');
    events.on('data', (chunk) => {
      if (closed) return;
      arm();
      buffer += chunk;
      if (buffer.length > 65536) { events.destroy(); return; }
      let end;
      while (!closed && (end = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const frame = buffer.slice(0, end);
        const separator = /^\r?\n\r?\n/.exec(buffer.slice(end))[0];
        buffer = buffer.slice(end + separator.length);
        const lines = frame.split(/\r?\n/);
        const hasEvent = (name) => lines.includes(`event: ${name}`) || lines.includes(`event:${name}`);
        const frameData = () => lines
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n');
        if (hasEvent('config-changed')) onChange?.();
        if (hasEvent('webhook-ready')) onWebhookReady?.();
        if (hasEvent('task-ready')) onTaskReady?.();
        if (hasEvent('client-release-published')) onClientReleasePublished?.();
        if (hasEvent(CENTER_FILES_SSE_EVENT)) onFilesChanged?.();
        if (hasEvent(CENTER_HOST_CAPABILITIES_EVENT)) {
          const capabilities = parseCenterHostCapabilities(frameData());
          advertisedEvents = new Set((capabilities?.events ?? []).filter(isKnownCenterChangeEvent));
          try { onCapabilities?.({ protocol: capabilities?.protocol ?? 0, events: [...advertisedEvents] }); } catch { /* listener errors stay local */ }
        }
        if (hasEvent(CENTER_TASKS_CHANGED_EVENT)) {
          try { onTasksChanged?.(parseTaskChangeCursor(frameData())); } catch { /* listener errors stay local */ }
        }
        if (hasEvent(CENTER_BOT_DIRECTORY_CHANGED_EVENT)) {
          try { onBotDirectoryChanged?.(); } catch { /* listener errors stay local */ }
        }
      }
    });
    events.once('end', disconnected);
    events.once('error', disconnected);
    events.once('close', disconnected);
    arm();
  } catch (error) {
    closed = true;
    for (const active of requests) active.destroy();
    agent.destroy();
    throw error;
  }
  return {
    ownerSession,
    // Fixed-path owner management requests (capabilities/runtime status). The caller
    // owns path construction and argument validation; no arbitrary owner HTTP surface.
    ownerRequest,
    adminRequest,
    approveQrLogin: ({ challengeId, qrNonce }, signal) =>
      adminRequest('/api/oauth/qr-approve', { method: 'POST', body: { challengeId, qrNonce }, signal }),
    async ownerLogin(password, signal) {
      // 未认证时 GET /api/session 可能 401：探测仅用于取 CSRF，失败不阻断登录本身。
      try { await rawOwnerRequest('/api/session', { signal, useOAuth: false }); } catch { /* 登录 POST 会给出真实结果 */ }
      if (closed || signal?.aborted) throw centerError('CENTER_OFFLINE', 'center is disconnected');
      const session = await rawOwnerRequest('/api/session', { method: 'POST', body: { password }, signal, useOAuth: false });
      return { authenticated: session.authenticated };
    },
    botAvatarGet: (targetDeviceId, botId, signal) => request('/api/host/devices/' + encodeURIComponent(targetDeviceId) + '/bots/' + encodeURIComponent(botId) + '/avatar', { signal }),
    botAvatarSet: (targetDeviceId, botId, input, signal) => request('/api/host/devices/' + encodeURIComponent(targetDeviceId) + '/bots/' + encodeURIComponent(botId) + '/avatar', { method: 'PUT', body: input, signal }),
    syncReading: (input, signal) => request('/api/host/reading-sync', { method: 'POST', body: input, signal }),
    modelPickerGet: signal => request('/api/host/model-picker', { signal }),
    botPresetsGet: signal => request('/api/host/bot-presets', { signal }).catch(err => err?.code === 'CENTER_REQUEST_FAILED' ? ownerRequest('/api/bot-presets', { signal }) : Promise.reject(err)),
    providerAuth: (providerId, signal) => request('/api/host/providers/' + encodeURIComponent(providerId) + '/auth', { signal }),
    modelStarSet: (input, signal) => request('/api/host/model-stars', { method: 'PUT', body: input, signal }),
    botModelGet: (targetDeviceId, botId, signal) => request(hostBotModelPath(targetDeviceId, botId), { signal }).catch(err => err?.code === 'CENTER_REQUEST_FAILED' ? ownerRequest(botModelPath(targetDeviceId, botId), { signal }) : Promise.reject(err)),
    botModelSet: (targetDeviceId, botId, input, signal) => request(hostBotModelPath(targetDeviceId, botId), { method: 'PUT', body: input, signal }).catch(err => err?.code === 'CENTER_REQUEST_FAILED' ? ownerRequest(botModelPath(targetDeviceId, botId), { method: 'PUT', body: input, signal }) : Promise.reject(err)),
    botCwdGet: (targetDeviceId, botId, signal) => request(hostBotCwdPath(targetDeviceId, botId), { signal }).catch(err => err?.code === 'CENTER_REQUEST_FAILED' ? ownerRequest(botCwdPath(targetDeviceId, botId), { signal }) : Promise.reject(err)),
    botCwdSet: (targetDeviceId, botId, input, signal) => request(hostBotCwdPath(targetDeviceId, botId), { method: 'PUT', body: input, signal }).catch(err => err?.code === 'CENTER_REQUEST_FAILED' ? ownerRequest(botCwdPath(targetDeviceId, botId), { method: 'PUT', body: input, signal }) : Promise.reject(err)),
    botCapabilitiesGet: (targetDeviceId, botId, signal) => request(hostBotCapabilitiesPath(targetDeviceId, botId), { signal }).catch(err => {
      if (err?.code !== 'CENTER_REQUEST_FAILED') return Promise.reject(err);
      return ownerRequest(botCapabilitiesPath(targetDeviceId, botId), { signal }).catch(async (ownerErr) => {
        if (ownerErr?.statusCode !== 404 && (ownerErr?.code !== 'BAD_RESPONSE' || !String(ownerErr.message).includes('(404)'))) throw ownerErr;
        const installations = await ownerRequest('/api/capabilities', { signal });
        if (!Array.isArray(installations)) throw ownerErr;
        return Promise.all(installations.map(async (installation) => {
          const id = encodeURIComponent(installation.installationId);
          const [config, global] = await Promise.all([
            ownerRequest(botCapabilitiesPath(targetDeviceId, botId) + '/' + id, { signal }),
            ownerRequest('/api/installations/' + id + '/config', { signal }),
          ]);
          return {
            installation: {
              ...installation,
              activation: installation.activation ?? {
                status: installation.enabled ? 'enabled' : 'disabled',
                error: null,
                updatedAt: installation.updatedAt ?? null,
              },
            },
            config,
            ...(global?.uiSchema === undefined ? {} : { uiSchema: global.uiSchema }),
          };
        }));
      });
    }),
    botCapabilitySet: (targetDeviceId, botId, installationId, input, signal) => request(hostBotCapabilitiesPath(targetDeviceId, botId) + '/' + encodeURIComponent(installationId), { method: 'PUT', body: input, signal }).catch(err => err?.code === 'CENTER_REQUEST_FAILED' ? ownerRequest(botCapabilitiesPath(targetDeviceId, botId) + '/' + encodeURIComponent(installationId), { method: 'PUT', body: input, signal }) : Promise.reject(err)),
    runtimeStatus: (targetDeviceId, signal) => request(hostRuntimeStatusPath(targetDeviceId), { signal }).catch(err => err?.code === 'CENTER_REQUEST_FAILED' ? ownerRequest(runtimeStatusPath(targetDeviceId), { signal }) : Promise.reject(err)),
    // Bot-scoped management: fixed POST paths only; typed errors preserve CAS
    // conflicts and service codes. No ownerRequest fallback — both route sets
    // ship together, so a missing endpoint is an honest CENTER_REQUEST_FAILED.
    botSkill: (targetDeviceId, botId, input, signal) => request(hostBotManagePath(targetDeviceId, botId, 'skills'), { method: 'POST', body: input, signal }),
    botSkillReview: (botId, input) => request(hostBotManagePath(deviceId, botId, 'skill-reviews'), { method: 'POST', body: input }),
    botSkillUse: (targetDeviceId, botId, input, signal) => request('/api/host/devices/' + encodeURIComponent(targetDeviceId) + '/bots/' + encodeURIComponent(botId) + '/skills/usage', { method: 'POST', body: input, signal }),
    botLearning: (targetDeviceId, botId, input, signal) => request(hostBotManagePath(targetDeviceId, botId, 'learning'), { method: 'POST', body: input, signal }),
    botInstallation: (targetDeviceId, botId, input, signal) => request(hostBotManagePath(targetDeviceId, botId, 'installations'), { method: 'POST', body: input, signal }),
    bootstrap: (bots) => request('/api/host/bootstrap', { method: 'POST', body: { deviceId, capabilityProtocol: 1, bots } }),
    syncBots: (bots) => request('/api/host/bots-sync', { method: 'POST', body: { deviceId, bots } }).catch(() => request('/api/host/bootstrap', { method: 'POST', body: { deviceId, capabilityProtocol: 1, bots } })),
    getBotSync: ({ epoch, sinceSeq } = {}, signal) => {
      const qs = new URLSearchParams();
      if (typeof epoch === 'string' && epoch) qs.set('epoch', epoch);
      if (Number.isSafeInteger(sinceSeq) && sinceSeq >= 0) qs.set('sinceSeq', String(sinceSeq));
      const query = qs.toString();
      return request('/api/host/bot-directory' + (query ? '?' + query : ''), { signal });
    },
    getConnection: (signal) => request('/api/host/connection', { signal }),
    getSnapshot: () => request('/api/host/snapshot'),
    /** 条件读配置快照：返回 { notModified, etag, value }；etag 只是服务端不透明标签，仅存内存。 */
    getSnapshotIfChanged: (etag) => request('/api/host/snapshot', { conditional: true, ifNoneMatch: etag }),
    reportRuntime: (receipt) => request('/api/host/receipt', { method: 'POST', body: receipt }),
    getDeployments: () => request('/api/host/deployments'),
    /** 条件读部署计划：与配置快照分开校验，返回 { notModified, etag, value }。 */
    getDeploymentsIfChanged: (etag) => request('/api/host/deployments', { conditional: true, ifNoneMatch: etag }),
    reportDeployment: (receipt) => request('/api/host/deployments/receipt', { method: 'POST', body: receipt }),
    fetchArtifact: (ref, options = {}) => {
      const query = typeof options.admissionId === 'string' && options.admissionId
        ? '?admissionId=' + encodeURIComponent(options.admissionId) : '';
      return request('/api/host/artifacts/' + encodeURIComponent(ref) + query, { binary: true, signal: options.signal });
    },
    pollWebhookEvents: (options = {}) => request('/api/host/webhook-events/poll', {
      method: 'POST',
      body: { cursor: options.cursor },
      headers: {
        [MCP_DISPATCH_CAPABILITY_HEADER]: MCP_DISPATCH_SESSION_ISOLATION,
        [GOOGLE_ASSISTANT_POLL_HEADER]: GOOGLE_ASSISTANT_POLL_VALUE,
      },
      signal: options.signal,
    }),
    stopWebhookEvents: (input, options = {}) => request('/api/host/webhook-events/stop', { method: 'POST', body: { botId: input.botId, stopEpoch: input.stopEpoch }, signal: options.signal }),
    reportWebhookEvent: (eventId, input, options = {}) => request('/api/host/webhook-events/' + encodeURIComponent(eventId) + '/receipt', { method: 'POST', body: input, signal: options.signal }),
    prepareTurn: (input, options = {}) => request('/api/host/turns/prepare', { method: 'POST', body: input, signal: options.signal }),
    confirmTurn: (input, options = {}) => request('/api/host/turns/confirm', { method: 'POST', body: input, signal: options.signal }),
    restoreTurn: (input, options = {}) => request('/api/host/turns/restore', { method: 'POST', body: input, signal: options.signal }),
    callOperation: (body, signal) => request('/api/host/operations/call', { method: 'POST', body, signal }),
    /**
     * Stream a Bot workspace file as multipart/form-data to POST /api/host/bots/:botId/files
     * without buffering the whole file in memory.
     */
    async uploadBotCenterFile(botId, stream, meta = {}) {
      if (closed) throw centerError('CENTER_OFFLINE', 'center is disconnected');
      assertId(botId, 'botId');
      if (!stream || typeof stream.pipe !== 'function' || typeof stream[Symbol.asyncIterator] !== 'function') {
        throw centerError('INVALID_ARGUMENT', 'upload stream must be a Readable stream');
      }
      const name = validateCenterFileName(meta?.name);
      const signal = meta?.signal;
      if (signal?.aborted) {
        throw Object.assign(new Error('Request was aborted'), { name: 'AbortError' });
      }
      const boundary = '----PiBotCenterFile' + randomBytes(16).toString('hex');
      const asciiFilename = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file';
      const encodedName = encodeURIComponent(name);
      const rfc5987Name = encodedName.replace(
        /[!'()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      const preamble = Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${asciiFilename}"; filename*=UTF-8''${rfc5987Name}\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
        'utf8',
      );
      const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      const knownSize = Number.isSafeInteger(meta?.sizeBytes) && meta.sizeBytes >= 0 ? meta.sizeBytes : null;
      const contentLength = knownSize !== null ? preamble.length + knownSize + epilogue.length : null;
      const path = `/api/host/bots/${encodeURIComponent(botId)}/files?name=${encodedName}`;
      const req = transport.request(new URL(path, base), {
        method: 'POST',
        agent,
        ca,
        signal,
        headers: {
          ...headers,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          ...(contentLength !== null ? { 'Content-Length': String(contentLength) } : {}),
        },
      });
      requests.add(req);
      req.once('close', () => requests.delete(req));

      let earlyResponse = null;
      const responsePromise = new Promise((resolve, reject) => {
        req.once('response', (res) => {
          earlyResponse = res;
          resolve(res);
        });
        req.once('error', reject);
      });
      responsePromise.catch(() => {});

      let writeErr = null;
      try {
        if (!req.write(preamble)) {
          await waitForStreamDrain(req, signal);
        }
        for await (const chunk of stream) {
          if (closed) throw centerError('CENTER_OFFLINE', 'center is disconnected');
          if (signal?.aborted) {
            throw Object.assign(new Error('Request was aborted'), { name: 'AbortError' });
          }
          if (earlyResponse !== null || req.destroyed) {
            if (typeof stream.destroy === 'function') stream.destroy();
            break;
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buf.length === 0) continue;
          if (!req.write(buf)) {
            await waitForStreamDrain(req, signal);
          }
        }
        if (earlyResponse === null && !req.destroyed) {
          if (!req.write(epilogue)) {
            await waitForStreamDrain(req, signal);
          }
          req.end();
        }
      } catch (err) {
        writeErr = err;
        if (typeof stream.destroy === 'function') stream.destroy();
        if (earlyResponse === null) req.destroy(err);
      }

      let response;
      try {
        response = earlyResponse ?? await responsePromise;
      } catch (err) {
        if (typeof stream.destroy === 'function') stream.destroy();
        throw writeErr ?? err;
      }
      req.on('error', () => {});

      if (response.statusCode < 200 || response.statusCode >= 300) {
        if (typeof stream.destroy === 'function') stream.destroy();
        const { code, message } = await readStructuredError(response);
        if (response.statusCode === 401) {
          const authErr = centerError('UNAUTHORIZED', message ?? 'center authentication failed');
          disconnect(authErr);
          throw authErr;
        }
        if (code) throw centerError(code, message ?? `center file upload failed (${response.statusCode})`);
        if (response.statusCode === 413) throw centerError('FILE_TOO_LARGE', message ?? 'file exceeds Center size limit');
        if (response.statusCode === 507) throw centerError('FILE_QUOTA_EXCEEDED', message ?? 'Center file storage quota exceeded');
        if (response.statusCode === 404) throw centerError('FILE_NOT_FOUND', message ?? 'bot or file target not found');
        if (response.statusCode === 409) throw centerError('FILE_CONFLICT', message ?? 'Center file conflict');
        throw centerError('CENTER_REQUEST_FAILED', message ?? `center file upload failed (${response.statusCode})`);
      }

      if (writeErr) {
        response.resume();
        throw writeErr;
      }

      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > 1024 * 1024) {
          response.destroy();
          throw centerError('BAD_RESPONSE', 'center file upload response too large');
        }
        chunks.push(buf);
      }
      try {
        return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
      } catch {
        throw centerError('BAD_RESPONSE', 'invalid center file upload response');
      }
    },
    /**
     * Stream GET /api/host/bots/:botId/files/:fileId/content directly into destStream
     * while computing SHA-256 and byte count without buffering the whole file in memory.
     */
    async downloadBotCenterFile(botId, fileId, destStream, options = {}) {
      if (closed) throw centerError('CENTER_OFFLINE', 'center is disconnected');
      assertId(botId, 'botId');
      if (!isUuid(fileId)) throw centerError('INVALID_ARGUMENT', 'fileId must be a valid UUID');
      if (!destStream || typeof destStream.write !== 'function') {
        throw centerError('INVALID_ARGUMENT', 'destStream must be a Writable stream');
      }
      const signal = options?.signal;
      const maxBytes = options?.maxBytes;
      if (signal?.aborted) {
        throw Object.assign(new Error('Request was aborted'), { name: 'AbortError' });
      }
      const path = `/api/host/bots/${encodeURIComponent(botId)}/files/${encodeURIComponent(fileId)}/content`;
      const req = start(path, { method: 'GET', signal });
      req.setTimeout(30000, () => req.destroy(centerError('CENTER_OFFLINE', 'center file download timed out')));
      const response = await new Promise((resolve, reject) => {
        req.once('response', resolve);
        req.once('error', reject);
      });
      req.setTimeout(0);
      req.on('error', () => {});

      if (response.statusCode < 200 || response.statusCode >= 300) {
        const { code, message } = await readStructuredError(response);
        if (response.statusCode === 401) {
          const authErr = centerError('UNAUTHORIZED', message ?? 'center authentication failed');
          disconnect(authErr);
          throw authErr;
        }
        if (code) throw centerError(code, message ?? `center file download failed (${response.statusCode})`);
        if (response.statusCode === 404) throw centerError('FILE_NOT_FOUND', message ?? 'Center file not found');
        throw centerError('CENTER_REQUEST_FAILED', message ?? `center file download failed (${response.statusCode})`);
      }

      const rawLength = response.headers['content-length'];
      const parsedLength = typeof rawLength === 'string' && /^\d+$/.test(rawLength.trim())
        ? Number(rawLength.trim())
        : null;
      const contentLength = parsedLength !== null && Number.isSafeInteger(parsedLength) ? parsedLength : null;
      if (Number.isSafeInteger(maxBytes) && contentLength !== null && contentLength > maxBytes) {
        response.destroy();
        throw centerError('FILE_TOO_LARGE', `Center file exceeds the ${maxBytes} byte limit`);
      }

      const etag = typeof response.headers.etag === 'string' ? response.headers.etag : null;
      const expectedSha256 = parseSha256FromEtag(etag);
      const filename = parseFilenameFromContentDisposition(response.headers['content-disposition']);
      const contentType = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() || null;

      const hash = createHash('sha256');
      let sizeBytes = 0;
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          sizeBytes += buf.length;
          if (Number.isSafeInteger(maxBytes) && sizeBytes > maxBytes) {
            callback(centerError('FILE_TOO_LARGE', `Center file exceeds the ${maxBytes} byte limit`));
            return;
          }
          hash.update(buf);
          callback(null, buf);
        },
      });

      await pipeline(response, meter, destStream, { signal });

      if (contentLength !== null && sizeBytes !== contentLength) {
        throw centerError('BAD_RESPONSE', 'Center file download ended before expected Content-Length');
      }
      return {
        sizeBytes,
        sha256: hash.digest('hex'),
        expectedSha256,
        etag,
        filename,
        contentType,
        contentLength,
      };
    },
    globalTasks: (body, signal) => request('/api/host/tasks/action', { method: 'POST', body, signal }),
    /** True only after this stream's capabilities frame listed a known `name` and a consumer for it was wired. */
    supportsEvent: (name) => !closed && isKnownCenterChangeEvent(name) && advertisedEvents.has(name) && deliveredEvents.has(name),
    // Task change cursor (new Centers only: call after supportsEvent('tasks-changed')).
    globalTaskChanges: (body, signal) => request(CENTER_TASK_CHANGES_PATH, { method: 'POST', body, signal }),
    pollTaskDispatches: (body, signal) => request('/api/host/task-dispatches/poll', { method: 'POST', body, signal }),
    reportTaskDispatch: (id, body, signal) => request('/api/host/task-dispatches/' + encodeURIComponent(id) + '/receipt', { method: 'POST', body, signal }),
    // 中心外部密码库：device 认证固定路径，typed VAULT_* 码透传；密码路径不自动重试。
    vaultControl: (input, options = {}) => request('/api/host/vault/control', { method: 'POST', body: input, signal: options.signal }),
    vaultFind: (input, options = {}) => request('/api/host/vault/find', { method: 'POST', body: input, signal: options.signal }),
    vaultResolve: (input, options = {}) => request('/api/host/vault/resolve', { method: 'POST', body: input, signal: options.signal }),
    // 中心共享 Google Workspace 状态（只读，复用 device Bearer 认证，不授予普通 Host owner 凭据）。
    getGoogleStatus: (options = {}) => request('/api/host/google/status', { signal: options?.signal }),
    listCapabilityTools: (id, botId, options = {}) => request('/api/host/capabilities/' + encodeURIComponent(id) + '/tools/list', {
      method: 'POST',
      body: {
        botId,
        ...(typeof options.backgroundProactive === 'boolean' ? { backgroundProactive: options.backgroundProactive } : {}),
        ...(typeof options.interactiveApproval === 'boolean' ? { interactiveApproval: options.interactiveApproval } : {}),
        ...(typeof options.acceptLanguage === 'string' ? { acceptLanguage: options.acceptLanguage } : {}),
      },
      signal: options.signal,
    }),
    callCapabilityTool: (id, botId, name, args, callId, options = {}) => request('/api/host/capabilities/' + encodeURIComponent(id) + '/tools/call', {
      method: 'POST',
      body: {
        botId,
        name,
        args,
        callId,
        ...(typeof options.backgroundProactive === 'boolean' ? { backgroundProactive: options.backgroundProactive } : {}),
        ...(typeof options.interactiveApproval === 'boolean' ? { interactiveApproval: options.interactiveApproval } : {}),
        ...(typeof options.acceptLanguage === 'string' ? { acceptLanguage: options.acceptLanguage } : {}),
      },
      signal: options.signal,
    }),
    resumeCapabilityApproval: (id, botId, { callId, challengeId, choice, cancelled }, options = {}) => request(
      '/api/host/capabilities/' + encodeURIComponent(id) + '/tools/approval', {
        method: 'POST',
        body: { botId, callId, challengeId, ...(cancelled === true ? { cancelled: true } : { choice }) },
        signal: options.signal,
      },
    ),
    antigravity: (() => {
      const readAntigravityError = async (response) => {
        const chunks = [];
        let totalBytes = 0;
        for await (const chunk of response) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (totalBytes + buf.length > 65536) {
            chunks.push(buf.subarray(0, 65536 - totalBytes));
            totalBytes = 65536;
            response.destroy();
            break;
          }
          chunks.push(buf);
          totalBytes += buf.length;
        }
        let code = null;
        let message = null;
        if (totalBytes > 0) {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const nested = parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
                ? parsed.error
                : null;
              const rawCode = nested ? nested.code : parsed.code;
              const rawMsg = nested
                ? nested.message
                : (typeof parsed.error === 'string' ? parsed.error : parsed.message);
              if (typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(rawCode)) {
                code = rawCode;
              }
              if (typeof rawMsg === 'string' && rawMsg.trim() !== '' && rawMsg.length <= 512) {
                message = rawMsg;
              }
            }
          } catch { /* non-JSON error body */ }
        }
        return { code, message };
      };

      const throwAntigravityHttpError = async (response, fallbackPrefix) => {
        const { code, message } = await readAntigravityError(response);
        if (response.statusCode === 401) {
          const authError = Object.assign(
            centerError('UNAUTHORIZED', message ?? 'center authentication failed'),
            { statusCode: 401 },
          );
          disconnect(authError);
          throw authError;
        }
        throw Object.assign(
          centerError(code ?? 'CENTER_REQUEST_FAILED', message ?? `${fallbackPrefix} (${response.statusCode})`),
          { statusCode: response.statusCode },
        );
      };

      const postJson = async (path, payload, { signal, timeoutMs = 30_000 } = {}) => {
        if (closed) throw centerError('CENTER_OFFLINE', 'center is disconnected');
        if (signal?.aborted) {
          throw Object.assign(new Error('Request was aborted'), { name: 'AbortError' });
        }
        let req = null;
        let timer;
        try {
          req = start(path, { method: 'POST', body: payload, signal });
          timer = setTimeout(() => {
            req?.destroy(centerError('CENTER_OFFLINE', 'center request timed out'));
          }, timeoutMs);
          timer.unref?.();
          const response = await new Promise((resolve, reject) => {
            req.once('response', resolve);
            req.once('error', reject);
          });
          req.on('error', () => {});
          if (response.statusCode < 200 || response.statusCode >= 300) {
            await throwAntigravityHttpError(response, 'center antigravity request failed');
          }
          if (response.statusCode === 204) {
            response.resume();
            return undefined;
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of response) {
            size += chunk.length;
            if (size > 16 * 1024 * 1024) {
              response.destroy();
              throw centerError('CENTER_REQUEST_FAILED', 'center response too large');
            }
            chunks.push(chunk);
          }
          if (size === 0) return undefined;
          try {
            return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
          } catch {
            throw centerError('CENTER_REQUEST_FAILED', 'invalid center response');
          }
        } finally {
          clearTimeout(timer);
        }
      };

      const cancel = async (payload) => {
        const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : '';
        if (closed || !sessionId) return;
        const runId = typeof payload?.runId === 'string' && payload.runId.trim() ? payload.runId : undefined;
        let timer;
        try {
          const cancelReq = start(ANTIGRAVITY_CANCEL_PATH, {
            method: 'POST',
            body: { sessionId, ...(runId !== undefined ? { runId } : {}) },
          });
          cancelReq.on('error', () => {});
          timer = setTimeout(() => cancelReq.destroy(centerError('CENTER_OFFLINE', 'center cancel timed out')), 5000);
          timer.unref?.();
          const cancelRes = await new Promise((resolve, reject) => {
            cancelReq.once('response', resolve);
            cancelReq.once('error', reject);
          });
          cancelRes.on('error', () => {});
          cancelRes.resume();
        } catch {
          // Best-effort cancel; never throw.
        } finally {
          clearTimeout(timer);
        }
      };

      async function* run(payload, { signal } = {}) {
        if (closed) throw centerError('CENTER_OFFLINE', 'center is disconnected');
        if (signal?.aborted) {
          throw Object.assign(new Error('Request was aborted'), { name: 'AbortError' });
        }
        if (
          !payload || typeof payload !== 'object' || Array.isArray(payload) ||
          typeof payload.sessionId !== 'string' || !payload.sessionId.trim() ||
          typeof payload.runId !== 'string' || !payload.runId.trim() ||
          typeof payload.modelId !== 'string' || !payload.modelId.trim()
        ) {
          throw centerError('INVALID_ARGUMENT', 'invalid antigravity run payload');
        }

        let terminalSeen = false;
        let cancelTriggered = false;
        let started = false;
        let req = null;
        let response = null;
        const triggerCancel = () => {
          if (terminalSeen || cancelTriggered) return;
          cancelTriggered = true;
          req?.destroy();
          response?.destroy();
          if (started) {
            void cancel({ sessionId: payload.sessionId, runId: payload.runId });
          }
        };
        const onAbort = () => triggerCancel();
        signal?.addEventListener('abort', onAbort, { once: true });

        try {
          req = start(ANTIGRAVITY_RUN_PATH, {
            method: 'POST',
            body: payload,
            signal,
            headers: { Accept: 'application/x-ndjson' },
          });
          started = true;
          response = await new Promise((resolve, reject) => {
            req.once('response', resolve);
            req.once('error', reject);
          });
          req.setTimeout(0);
          req.on('error', () => {});

          if (response.statusCode < 200 || response.statusCode >= 300) {
            await throwAntigravityHttpError(response, 'center antigravity run failed');
          }

          const contentType = String(response.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
          if (contentType !== 'application/x-ndjson') {
            response.destroy();
            throw centerError('CENTER_REQUEST_FAILED', 'invalid antigravity run content-type');
          }

          const decoder = new TextDecoder('utf-8', { fatal: true });
          let lineChunks = [];
          let lineBytes = 0;

          const parseLine = (rawLine) => {
            const trimmed = rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
              ? rawLine.subarray(0, rawLine.length - 1)
              : rawLine;
            if (trimmed.length === 0) return null;
            const text = decoder.decode(trimmed);
            if (!text.trim()) return null;
            let parsed;
            try {
              parsed = JSON.parse(text);
            } catch {
              throw centerError('CENTER_REQUEST_FAILED', 'invalid antigravity run frame');
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.type !== 'string') {
              throw centerError('CENTER_REQUEST_FAILED', 'invalid antigravity run event');
            }
            return parsed;
          };

          for await (const chunk of response) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            let offset = 0;
            while (offset < buf.length) {
              const nl = buf.indexOf(0x0a, offset);
              if (nl === -1) {
                const tail = buf.subarray(offset);
                if (lineBytes + tail.length > ANTIGRAVITY_MAX_FRAME_BYTES) {
                  response.destroy();
                  throw centerError('CENTER_REQUEST_FAILED', 'antigravity stream frame exceeded max size');
                }
                lineChunks.push(tail);
                lineBytes += tail.length;
                break;
              }
              const slice = buf.subarray(offset, nl);
              if (lineBytes + slice.length > ANTIGRAVITY_MAX_FRAME_BYTES) {
                response.destroy();
                throw centerError('CENTER_REQUEST_FAILED', 'antigravity stream frame exceeded max size');
              }
              const lineBuf = lineChunks.length === 0
                ? slice
                : Buffer.concat([...lineChunks, slice], lineBytes + slice.length);
              lineChunks = [];
              lineBytes = 0;
              offset = nl + 1;
              const event = parseLine(lineBuf);
              if (!event) continue;
              if (event.type === 'turn_done' || event.type === 'error') {
                terminalSeen = true;
              }
              yield event;
              if (terminalSeen) {
                response.on('error', () => {});
                response.destroy();
                return;
              }
            }
          }

          if (lineBytes > 0) {
            const tailBuf = lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineBytes);
            lineChunks = [];
            lineBytes = 0;
            const event = parseLine(tailBuf);
            if (event) {
              if (event.type === 'turn_done' || event.type === 'error') {
                terminalSeen = true;
              }
              yield event;
              if (terminalSeen) return;
            }
          }

          if (!terminalSeen) {
            if (signal?.aborted) {
              throw Object.assign(new Error('Request was aborted'), { name: 'AbortError' });
            }
            throw centerError('CENTER_REQUEST_FAILED', 'antigravity stream ended without a terminal event');
          }
        } finally {
          signal?.removeEventListener('abort', onAbort);
          if (!terminalSeen) {
            if (signal?.aborted) {
              triggerCancel();
            } else {
              req?.destroy();
              response?.destroy();
            }
          }
        }
      }

      return {
        run,
        toolResult: (payload, options = {}) => postJson(ANTIGRAVITY_TOOL_RESULT_PATH, payload, { signal: options?.signal, timeoutMs: 30_000 }),
        steer: (payload, options = {}) => postJson(ANTIGRAVITY_STEER_PATH, payload, { signal: options?.signal, timeoutMs: 30_000 }),
        cancel,
      };
    })(),
    async close() { closed = true; clearTimeout(watchdog); ownerCookie = ''; ownerCsrf = ''; currentOAuthToken = ''; oauthTokenPromise = null; for (const active of requests) active.destroy(); events.destroy(); agent.destroy(); },
  };
}
