import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerAuth } from '../../center-server/auth.js';
import { PAIRING_CODE_PREFIX } from '../../center-server/pairing.js';
import { hashOwnerPassword } from '../../center-server/config.js';
import { registerRoutes } from '../../center-server/routes.js';
import { openOperations } from '../../center-server/operations/index.js';
import { errorStatus } from '../../center-server/server.js';
import { OPERATION_ERROR_MESSAGES } from '../../center-server/operations/errors.js';
import { registerWebChatRoutes, WEB_CHAT_ALLOWED_METHODS } from '../../center-server/web-chat.js';
import { openRelayServer } from '../../host-core/relay-server.js';
import {
  ALL_LIVE_EXTENSIONS,
  LIVE_EXTENSIONS_HEADER,
  LIVE_MAX_CLIENT_SUBSCRIPTIONS,
  formatLiveExtensionsHeader,
} from '../../host-core/remote-live-protocol.js';
import { requestDetails } from '../../plugins/ask-user-question/presentation.js';

const centerRequire = createRequire(new URL('../../center-server/package.json', import.meta.url));
const Fastify = centerRequire('fastify');
const wsModule = createRequire(new URL('../../host-core/package.json', import.meta.url))('ws');
const WebSocket = wsModule.default ?? wsModule;

const OWNER_PASSWORD = 'owner-password-for-web-chat-tests';
const PUBLIC_URL = 'https://center.example.test';
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1cAAAAASUVORK5CYII=';
const SHA256_ATTACHMENT = createHash('sha256').update(Buffer.from(PNG_1X1_BASE64, 'base64')).digest('hex');

const QUESTIONS = [{
  header: 'Mode',
  question: 'Proceed with rollout?',
  options: [
    { label: 'Yes', description: 'Continue' },
    { label: 'No', description: 'Pause' },
  ],
}];

const PENDING_GOOGLE_APPROVAL = {
  kind: 'google-approval',
  version: 1,
  challengeId: 'draft-approval-1',
  account: 'owner@example.com',
  product: 'gmail',
  toolName: 'gmail__create_draft',
  status: 'pending',
  title: 'Save draft?',
  message: 'Review before saving.',
  choices: [{ value: 'allow', label: 'Approve' }],
  expiresAt: '2099-01-01T00:00:00.000Z',
};

function cookieOf(res, previous = '') {
  const raw = typeof res.headers?.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : res.headers?.['set-cookie'];
  const list = (Array.isArray(raw) ? raw : [raw])
    .filter(Boolean)
    .map((value) => String(value).split(';')[0]);
  return list.length ? list.join('; ') : previous;
}

function removeDirSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  const finalValue = await predicate();
  if (finalValue) return finalValue;
  throw new Error(`Timed out waiting for ${label}`);
}

function makePrimarySnapshot(botId, sequence, overrides = {}) {
  return {
    type: 'snapshot',
    botId,
    conversationId: 'conv-primary-1',
    sequence,
    state: {
      history: [],
      historyTruncated: false,
      lastEntryId: null,
      generation: null,
      tools: [],
      toolsTruncated: false,
      busy: false,
      queuedCount: 0,
      activity: { phase: 'idle', source: null, scopeId: null, requestId: null, startedAt: null },
      ...overrides,
    },
  };
}

function makeRichPrimarySnapshot(botId, sequence) {
  const waitPresentation = requestDetails('ask-inst-1', 11, '55', QUESTIONS).presentation;
  return makePrimarySnapshot(botId, sequence, {
    lastEntryId: 5,
    durableWaits: [{ installationId: 'ask-inst-1', conversationId: 11, requestId: '55' }],
    history: [
      {
        id: 1,
        kind: 'host.user-message',
        attribution: { kind: 'host', channel: 'primary', sourceType: 'schedule' },
        messages: [{
          role: 'user',
          text: 'Check @report.pdf',
          truncated: false,
          bodyParts: [
            { type: 'text', text: 'Check ' },
            {
              type: 'centerFile',
              libraryId: '11111111-1111-4111-8111-111111111111',
              fileId: '22222222-2222-4222-8222-222222222222',
              nameAtInsert: 'report.pdf',
            },
          ],
        }],
      },
      {
        id: 2,
        kind: 'host.user-message',
        attribution: { kind: 'host', channel: 'primary', sourceType: 'task_dispatch' },
        messages: [{ role: 'user', text: 'Run task', truncated: false }],
      },
      {
        id: 3,
        kind: 'pi.tool-result',
        messages: [{
          role: 'toolResult',
          toolName: 'ask_user_question',
          toolCallId: 'q1',
          text: 'Waiting for user.',
          truncated: false,
          durableWait: true,
          presentation: waitPresentation,
        }],
      },
      {
        id: 4,
        kind: 'pi.tool-result',
        messages: [{
          role: 'toolResult',
          toolName: 'gmail__create_draft',
          toolCallId: 'g1',
          text: 'Approval required.',
          truncated: false,
          presentation: PENDING_GOOGLE_APPROVAL,
        }],
      },
      {
        id: 5,
        kind: 'pi.assistant',
        messages: [{ role: 'assistant', text: 'Reply ok.', truncated: false }],
        turnNotices: [{ capability: 'hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'recall_and_retain' }],
      },
    ],
  });
}

async function openTestCenter({ webChatOptions = {} } = {}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-web-chat-test-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  app.addHook('onRequest', (req, reply, done) => {
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    done();
  });
  app.setErrorHandler((error, _req, reply) => {
    let code = error.code;
    if (code === 'FST_CSRF_INVALID_TOKEN' || code === 'FST_CSRF_MISSING_SECRET') code = 'CSRF_INVALID';
    else if (error.statusCode === 429) code = 'RATE_LIMITED';
    else if (error.statusCode === 413 && !Object.hasOwn(errorStatus, code)) code = 'PAYLOAD_TOO_LARGE';
    else if (error.statusCode === 400 && !Object.hasOwn(errorStatus, code)) code = 'INVALID_ARGUMENT';
    else if (['OFFLINE', 'NOT_CONNECTED', 'DISCONNECTED', 'CONNECT_FAILED'].includes(code)) code = 'DEVICE_OFFLINE';
    if (!Object.hasOwn(errorStatus, code)) code = 'INTERNAL_ERROR';
    const message = code === 'AGY_HISTORY_CHANGED'
      ? OPERATION_ERROR_MESSAGES[code]
      : code === 'INTERNAL_ERROR'
        ? 'Internal error'
        : code.replaceAll('_', ' ').toLowerCase();
    reply.code(errorStatus[code] || 500).send({ error: { code, message } });
  });

  let relay;
  let bridge;
  let routes;
  let webChat;
  const mockHosts = new Set();

  try {
    relay = await openRelayServer({ dataRoot, httpServer: app.server });
    bridge = openHostBridge({ dataRoot, store, relay });
    await registerAuth(app, {
      sessionKey: randomBytes(32),
      ownerPasswordHash: hashOwnerPassword(OWNER_PASSWORD),
      onOwnerLogout: (ownerSessionId) => webChat?.closeOwnerSession?.(ownerSessionId),
    });
    routes = registerRoutes(app, {
      store,
      packages: {},
      bridge,
      execution: {},
      oauth: {},
      linkUrl: 'wss://center.example.test/v1/link',
      turns: {},
      catalog: { status: () => ({ source: 'test' }) },
      publicUrl: PUBLIC_URL,
      createOperations: openOperations,
    });
    webChat = registerWebChatRoutes(app, {
      store,
      bridge,
      publicUrl: PUBLIC_URL,
      ...webChatOptions,
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const relayWsUrl = `ws://127.0.0.1:${port}/v1/link`;

    async function request(urlPath, { method = 'GET', headers = {}, body, rawBody } = {}) {
      const reqHeaders = { ...headers };
      let payload = rawBody;
      if (rawBody === undefined && body !== undefined) {
        payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
        if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
          reqHeaders['content-type'] = 'application/json';
        }
      }
      return fetch(new URL(urlPath, baseUrl), {
        method,
        headers: reqHeaders,
        redirect: 'manual',
        ...(payload !== undefined ? { body: payload } : {}),
      });
    }

    async function loginOwner() {
      const first = await request('/api/session');
      assert.equal(first.status, 200);
      let cookie = cookieOf(first);
      const firstBody = await first.json();
      const login = await request('/api/session', {
        method: 'POST',
        headers: { cookie, 'x-csrf-token': firstBody.csrfToken },
        body: { password: OWNER_PASSWORD },
      });
      assert.equal(login.status, 200);
      cookie = cookieOf(login, cookie);
      const check = await request('/api/session', { headers: { cookie } });
      assert.equal(check.status, 200);
      const checkBody = await check.json();
      assert.equal(checkBody.authenticated, true);
      return { cookie: cookieOf(check, cookie), csrfToken: checkBody.csrfToken };
    }

    function ownerHeaders(session, extra = {}) {
      return {
        cookie: session.cookie,
        'x-csrf-token': session.csrfToken,
        ...extra,
      };
    }

    async function registerDevice(session, { deviceId, displayName = 'Remote Host', platform = 'linux', bots = [] } = {}) {
      const res = await request('/api/devices', {
        method: 'POST',
        headers: ownerHeaders(session),
        body: { displayName, platform, ...(deviceId ? { deviceId } : {}) },
      });
      assert.equal(res.status, 201);
      const created = await res.json();
      if (bots.length > 0) {
        store.replaceDeviceBots(
          created.deviceId,
          bots.map((bot, idx) => ({
            deviceId: created.deviceId,
            botId: typeof bot === 'string' ? bot : bot.botId,
            name: typeof bot === 'string' ? `Bot ${bot}` : (bot.name ?? `Bot ${bot.botId}`),
            isPrimary: typeof bot === 'string' ? idx === 0 : Boolean(bot.isPrimary),
            ...(typeof bot === 'object' && bot.archivedAt ? { archivedAt: bot.archivedAt } : {}),
          })),
        );
      }
      return created;
    }

    async function connectMockHost({
      deviceId,
      deviceToken,
      controlProtocol = 2,
      extensions = ALL_LIVE_EXTENSIONS,
      onControlRequest = null,
      onLiveRequest = null,
    }) {
      const extHeader = formatLiveExtensionsHeader(extensions);
      const ws = new WebSocket(relayWsUrl, {
        headers: extHeader ? { [LIVE_EXTENSIONS_HEADER]: extHeader } : {},
      });
      const controlRequests = [];
      const liveRequests = [];
      const liveCancels = [];
      let controlHandler = onControlRequest;
      let liveHandler = onLiveRequest;

      const sendFrame = (frame) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(frame));
        }
      };

      const readyPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Host ${deviceId} ready timed out`)), 5000);
        ws.once('error', (err) => { clearTimeout(timer); reject(err); });
        ws.once('open', () => {
          sendFrame({
            type: 'hello',
            protocolVersion: 1,
            deviceId,
            token: deviceToken,
            role: 'host',
            controlProtocol,
          });
        });
        ws.on('message', (data) => {
          const frame = JSON.parse(data.toString('utf8'));
          if (frame.type === 'ready') {
            clearTimeout(timer);
            resolve(frame);
            return;
          }
          if (frame.type === 'control-request') {
            controlRequests.push(frame);
            if (controlHandler) {
              Promise.resolve(controlHandler(frame, {
                ok: (result) => sendFrame({ type: 'control-result', routeId: frame.routeId, ok: true, result }),
                fail: (code, outcome = 'responded') => sendFrame({
                  type: 'control-result',
                  routeId: frame.routeId,
                  ok: false,
                  code,
                  outcome,
                }),
                close: () => ws.terminate(),
              })).catch(() => {});
            } else {
              sendFrame({
                type: 'control-result',
                routeId: frame.routeId,
                ok: true,
                result: { echoedMethod: frame.method, echoedParams: frame.params },
              });
            }
            return;
          }
          if (frame.type === 'live-request') {
            liveRequests.push(frame);
            if (liveHandler) {
              Promise.resolve(liveHandler(frame, {
                sendSnapshot: (snapshot) => sendFrame({ type: 'live-frame', routeId: frame.routeId, frame: snapshot }),
                sendUpdate: (update) => sendFrame({ type: 'live-frame', routeId: frame.routeId, frame: update }),
                sendEnd: (reason, code) => sendFrame({
                  type: 'live-end',
                  routeId: frame.routeId,
                  reason,
                  ...(code !== undefined ? { code } : {}),
                }),
                terminate: () => ws.terminate(),
              })).catch(() => {});
            }
            return;
          }
          if (frame.type === 'live-cancel') {
            liveCancels.push(frame);
          }
        });
      });

      await readyPromise;
      await waitFor(() => relay.getStatus().onlineDeviceIds.includes(deviceId), { label: `${deviceId} online` });

      const host = {
        deviceId,
        ws,
        controlRequests,
        liveRequests,
        liveCancels,
        setControlHandler(fn) { controlHandler = fn; },
        setLiveHandler(fn) { liveHandler = fn; },
        sendFrame,
        async close() {
          mockHosts.delete(host);
          if (ws.readyState === WebSocket.CLOSED) return;
          await new Promise((resolve) => {
            ws.once('close', resolve);
            ws.terminate();
          });
        },
      };
      mockHosts.add(host);
      return host;
    }

    function openNdjsonStream(urlPath, { headers = {}, body } = {}) {
      const frames = [];
      let heartbeats = 0;
      let buffer = '';
      let ended = false;
      let statusCode = 0;
      let responseHeaders = {};
      let response = null;
      let rawText = '';

      const payload = JSON.stringify(body);
      const req = http.request(new URL(urlPath, baseUrl), {
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...headers,
        },
      });

      req.on('error', () => { ended = true; });
      const connected = new Promise((resolve, reject) => {
        const onConnectError = (err) => {
          ended = true;
          reject(err);
        };
        req.once('error', onConnectError);
        req.once('response', (res) => {
          req.off('error', onConnectError);
          response = res;
          statusCode = res.statusCode ?? 0;
          responseHeaders = res.headers;
          res.setEncoding('utf8');
          res.on('error', () => { ended = true; });
          res.on('data', (chunk) => {
            rawText += chunk;
            if (!String(responseHeaders['content-type'] || '').startsWith('application/x-ndjson')) {
              return;
            }
            buffer += chunk;
            let idx;
            while ((idx = buffer.indexOf('\n')) !== -1) {
              const line = buffer.slice(0, idx).replace(/\r$/, '');
              buffer = buffer.slice(idx + 1);
              if (line === '') {
                heartbeats += 1;
              } else {
                frames.push(JSON.parse(line));
              }
            }
          });
          res.on('end', () => { ended = true; });
          res.on('close', () => { ended = true; });
          resolve({ statusCode, headers: responseHeaders });
        });
      });

      req.end(payload);

      return {
        connected,
        get frames() { return frames; },
        get heartbeats() { return heartbeats; },
        get ended() { return ended; },
        get statusCode() { return statusCode; },
        get headers() { return responseHeaders; },
        get rawText() { return rawText; },
        get res() { return response; },
        pause() { response?.pause(); },
        resume() { response?.resume(); },
        abort() {
          req.destroy();
          response?.destroy();
        },
        waitForFrames(count, timeoutMs = 4000) {
          return waitFor(() => (frames.length >= count ? frames : null), { timeoutMs, label: `${count} NDJSON frames` });
        },
        waitForHeartbeats(count, timeoutMs = 4000) {
          return waitFor(() => (heartbeats >= count ? heartbeats : null), { timeoutMs, label: `${count} heartbeats` });
        },
        waitForEnd(timeoutMs = 4000) {
          return waitFor(() => ended, { timeoutMs, label: 'NDJSON stream end' });
        },
      };
    }

    async function close() {
      for (const host of [...mockHosts]) {
        try { await host.close(); } catch { /* ignore */ }
      }
      for (const fn of [
        () => webChat?.close(),
        () => routes?.close(),
        () => relay?.close(),
        () => app?.close(),
        () => bridge?.close(),
        () => store?.close(),
      ]) {
        try { await fn(); } catch { /* ignore */ }
      }
      removeDirSafe(dataRoot);
    }

    return {
      app,
      store,
      relay,
      bridge,
      routes,
      webChat,
      baseUrl,
      request,
      loginOwner,
      ownerHeaders,
      registerDevice,
      connectMockHost,
      openNdjsonStream,
      close,
    };
  } catch (err) {
    for (const host of [...mockHosts]) {
      try { await host.close(); } catch { /* ignore */ }
    }
    try { webChat?.close(); } catch { /* ignore */ }
    try { routes?.close(); } catch { /* ignore */ }
    try { await relay?.close(); } catch { /* ignore */ }
    try { await app?.close(); } catch { /* ignore */ }
    try { bridge?.close(); } catch { /* ignore */ }
    try { store?.close(); } catch { /* ignore */ }
    removeDirSafe(dataRoot);
    throw err;
  }
}

test('auth, CSRF, same-origin, content-type and surface isolation on /api/chat/call and /api/chat/live', async () => {
  const center = await openTestCenter();
  try {
    const session = await center.loginOwner();
    const device = await center.registerDevice(session, {
      deviceId: 'host-auth-1',
      bots: ['bot-1'],
    });
    const host = await center.connectMockHost(device);

    // Mint a real device OAuth Bearer token via pairing and verify it works on /api/devices.
    const pairRes = await center.request('/api/pairing-codes', {
      method: 'POST',
      headers: center.ownerHeaders(session),
      body: {},
    });
    assert.equal(pairRes.status, 201);
    const pairBody = await pairRes.json();
    const pairPayload = JSON.parse(Buffer.from(pairBody.code.slice(PAIRING_CODE_PREFIX.length), 'base64url').toString('utf8'));
    const oauthDeviceId = 'device-oauth-only';
    const oauthDeviceToken = randomBytes(32).toString('base64url');
    const redeemRes = await center.request('/api/pairing/redeem', {
      method: 'POST',
      body: {
        code: pairPayload.c,
        deviceId: oauthDeviceId,
        deviceToken: oauthDeviceToken,
        displayName: 'OAuth Phone',
        platform: 'android',
      },
    });
    assert.equal(redeemRes.status, 201);
    const tokenRes = await center.request('/api/oauth/token', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${oauthDeviceToken}`,
        'x-device-id': oauthDeviceId,
      },
      body: {},
    });
    assert.equal(tokenRes.status, 200);
    const { accessToken } = await tokenRes.json();
    assert.ok(accessToken.startsWith('pboauth_'));
    const devicesCheck = await center.request('/api/devices', {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(devicesCheck.status, 200);

    const callPayload = {
      targetDeviceId: device.deviceId,
      method: 'contextStatus',
      params: { botId: 'bot-1' },
    };
    const livePayload = {
      targetDeviceId: device.deviceId,
      target: { kind: 'primary', botId: 'bot-1' },
    };

    // 1. Unauthenticated requests -> 401
    for (const [urlPath, payload] of [['/api/chat/call', callPayload], ['/api/chat/live', livePayload]]) {
      const res = await center.request(urlPath, { method: 'POST', body: payload });
      assert.equal(res.status, 401);
      const errBody = await res.json();
      assert.equal(errBody.error.code, 'UNAUTHENTICATED');
      assert.equal(errBody.error.details.outcome, 'not-sent');
      assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    }

    // 2. Device OAuth Bearer rejected even alone OR alongside valid owner cookie + CSRF -> 401
    for (const [urlPath, payload] of [['/api/chat/call', callPayload], ['/api/chat/live', livePayload]]) {
      const oauthOnly = await center.request(urlPath, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}` },
        body: payload,
      });
      assert.equal(oauthOnly.status, 401);
      assert.equal((await oauthOnly.json()).error.code, 'UNAUTHENTICATED');

      const oauthWithCookie = await center.request(urlPath, {
        method: 'POST',
        headers: center.ownerHeaders(session, { authorization: `Bearer ${accessToken}` }),
        body: payload,
      });
      assert.equal(oauthWithCookie.status, 401);
      assert.equal((await oauthWithCookie.json()).error.code, 'UNAUTHENTICATED');

      const hostBearer = await center.request(urlPath, {
        method: 'POST',
        headers: { authorization: `Bearer ${device.deviceToken}`, 'x-device-id': device.deviceId },
        body: payload,
      });
      assert.equal(hostBearer.status, 401);
    }

    // 3. Missing or invalid CSRF token -> 403 CSRF_INVALID
    for (const [urlPath, payload] of [['/api/chat/call', callPayload], ['/api/chat/live', livePayload]]) {
      const missingCsrf = await center.request(urlPath, {
        method: 'POST',
        headers: { cookie: session.cookie },
        body: payload,
      });
      assert.equal(missingCsrf.status, 403);
      const missingBody = await missingCsrf.json();
      assert.equal(missingBody.error.code, 'CSRF_INVALID');
      assert.equal(missingBody.error.details.outcome, 'not-sent');

      const wrongCsrf = await center.request(urlPath, {
        method: 'POST',
        headers: { cookie: session.cookie, 'x-csrf-token': 'invalid-token' },
        body: payload,
      });
      assert.equal(wrongCsrf.status, 403);
      assert.equal((await wrongCsrf.json()).error.code, 'CSRF_INVALID');
    }

    // 4. Cross-origin Origin header rejected -> 403 FORBIDDEN; matching Origin allowed
    const badOrigin = await center.request('/api/chat/call', {
      method: 'POST',
      headers: center.ownerHeaders(session, { origin: 'https://evil.example' }),
      body: callPayload,
    });
    assert.equal(badOrigin.status, 403);
    assert.equal((await badOrigin.json()).error.code, 'FORBIDDEN');

    const goodOrigin = await center.request('/api/chat/call', {
      method: 'POST',
      headers: center.ownerHeaders(session, { origin: PUBLIC_URL }),
      body: callPayload,
    });
    assert.equal(goodOrigin.status, 200);

    // 5. Non-JSON Content-Type rejected -> 415
    const plainText = await center.request('/api/chat/call', {
      method: 'POST',
      headers: center.ownerHeaders(session, { 'content-type': 'text/plain' }),
      rawBody: JSON.stringify(callPayload),
    });
    assert.equal(plainText.status, 415);
    assert.equal((await plainText.json()).error.code, 'UNSUPPORTED_MEDIA_TYPE');

    // Only the single valid goodOrigin call reached the Host.
    assert.equal(host.controlRequests.length, 1);
  } finally {
    await center.close();
  }
});

test('POST /api/chat/call enforces strict whitelist, target device/bot boundaries, getBotBoard and answerQuestionnaire', async () => {
  const center = await openTestCenter();
  try {
    const session = await center.loginOwner();
    const deviceA = await center.registerDevice(session, {
      deviceId: 'host-a',
      bots: ['bot-a1', 'bot-a2'],
    });
    const deviceB = await center.registerDevice(session, {
      deviceId: 'host-b',
      bots: ['bot-b1'],
    });
    const revoked = await center.registerDevice(session, {
      deviceId: 'host-revoked',
      bots: ['bot-r1'],
    });
    const delRes = await center.request(`/api/devices/${revoked.deviceId}`, {
      method: 'DELETE',
      headers: center.ownerHeaders(session),
    });
    assert.equal(delRes.status, 204);

    const hostA = await center.connectMockHost(deviceA);
    const hostB = await center.connectMockHost(deviceB);

    const postCall = (body) => center.request('/api/chat/call', {
      method: 'POST',
      headers: center.ownerHeaders(session),
      body,
    });

    // Non-whitelisted methods must be rejected with 403 FORBIDDEN before touching the Host.
    const forbiddenMethods = [
      ['createBot', { requestId: 'r1', role: 'assistant' }],
      ['deleteBot', { botId: 'bot-a1' }],
      ['listBots', {}],
      ['getHostInfo', {}],
      ['vaultControl', { action: 'status' }],
      ['browserControl', { action: 'status' }],
      ['googleSetupControl', { action: 'status' }],
      ['respondGoogleApproval', { challengeId: 'c1', cancelled: true }],
      ['workHistory', { botId: 'bot-a1', scopeId: 'scope-1' }],
      ['listScopeStates', {}],
      ['takeoverShower', { botId: 'bot-a1', sessionId: 's1' }],
      ['memoryStatus', { botId: 'bot-a1' }],
      ['manageTasks', { action: 'list' }],
      ['getBotSoul', { botId: 'bot-a1' }],
      ['setBotSoul', { botId: 'bot-a1', input: { expectedRevision: '0'.repeat(64), text: 'x' } }],
    ];
    for (const [method, params] of forbiddenMethods) {
      assert.equal(WEB_CHAT_ALLOWED_METHODS.has(method), false);
      const res = await postCall({ targetDeviceId: deviceA.deviceId, method, params });
      assert.equal(res.status, 403, `expected 403 for ${method}`);
      const payload = await res.json();
      assert.equal(payload.error.code, 'FORBIDDEN');
      assert.equal(payload.error.details.outcome, 'not-sent');
    }

    // Internal relay device, unregistered device, and revoked device -> 404 NOT_FOUND
    for (const badDeviceId of [center.bridge.deviceId, 'non-existent-host', revoked.deviceId]) {
      const res = await postCall({
        targetDeviceId: badDeviceId,
        method: 'contextStatus',
        params: { botId: 'bot-a1' },
      });
      assert.equal(res.status, 404, `expected 404 for ${badDeviceId}`);
      const payload = await res.json();
      assert.equal(payload.error.code, 'NOT_FOUND');
      assert.equal(payload.error.details.outcome, 'not-sent');
    }

    // Cross-device bot (exists on host-b, not host-a) and unknown bot -> 404 BOT_NOT_FOUND
    for (const badBotId of ['bot-b1', 'bot-missing']) {
      const res = await postCall({
        targetDeviceId: deviceA.deviceId,
        method: 'contextStatus',
        params: { botId: badBotId },
      });
      assert.equal(res.status, 404);
      const payload = await res.json();
      assert.equal(payload.error.code, 'BOT_NOT_FOUND');
      assert.equal(payload.error.details.outcome, 'not-sent');
    }

    // getBotBoard requires explicit non-empty botIds all present in target device directory
    const emptyBoard = await postCall({
      targetDeviceId: deviceA.deviceId,
      method: 'getBotBoard',
      params: { botIds: [] },
    });
    assert.equal(emptyBoard.status, 400);
    assert.equal((await emptyBoard.json()).error.code, 'INVALID_ARGUMENT');

    const mixedBoard = await postCall({
      targetDeviceId: deviceA.deviceId,
      method: 'getBotBoard',
      params: { botIds: ['bot-a1', 'bot-b1'] },
    });
    assert.equal(mixedBoard.status, 404);
    assert.equal((await mixedBoard.json()).error.code, 'BOT_NOT_FOUND');

    // callCapabilityAction strictly allows answerQuestionnaire with matching deviceId, known botId, valid input
    const badAction = await postCall({
      targetDeviceId: deviceA.deviceId,
      method: 'callCapabilityAction',
      params: {
        installationId: 'inst-1',
        action: 'listTools',
        request: { requestId: 'req-1', deviceId: deviceA.deviceId, botId: 'bot-a1', input: {} },
      },
    });
    assert.equal(badAction.status, 403);
    assert.equal((await badAction.json()).error.code, 'FORBIDDEN');

    const wrongDeviceAction = await postCall({
      targetDeviceId: deviceA.deviceId,
      method: 'callCapabilityAction',
      params: {
        installationId: 'ask-inst-1',
        action: 'answerQuestionnaire',
        request: {
          requestId: 'req-2',
          deviceId: deviceB.deviceId,
          botId: 'bot-a1',
          input: { conversationId: 11, requestId: '55', cancelled: true, answers: [] },
        },
      },
    });
    assert.equal(wrongDeviceAction.status, 403);
    assert.equal((await wrongDeviceAction.json()).error.code, 'FORBIDDEN');

    const wrongBotAction = await postCall({
      targetDeviceId: deviceA.deviceId,
      method: 'callCapabilityAction',
      params: {
        installationId: 'ask-inst-1',
        action: 'answerQuestionnaire',
        request: {
          requestId: 'req-3',
          deviceId: deviceA.deviceId,
          botId: 'bot-b1',
          input: { conversationId: 11, requestId: '55', cancelled: true, answers: [] },
        },
      },
    });
    assert.equal(wrongBotAction.status, 404);
    assert.equal((await wrongBotAction.json()).error.code, 'BOT_NOT_FOUND');

    // Only the active questionnaire installation bound to this bot is usable.
    const manifest = JSON.parse(fs.readFileSync(new URL('../../plugins/ask-user-question/capability.json', import.meta.url), 'utf8'));
    center.store.putPackageVersion({
      packageId: manifest.id, version: manifest.version, kind: manifest.kind, manifest,
      configSchema: { type: 'object', additionalProperties: false },
    });
    center.store.putInstallation({
      installationId: 'ask-inst-1', packageId: manifest.id, kind: 'plugin', target: 'host',
      targetVersion: manifest.version, displayName: manifest.displayName, enabled: true,
      source: { type: 'artifact', artifactRef: 'art-ask' },
    }, null);
    const unbound = await postCall({
      targetDeviceId: deviceA.deviceId, method: 'callCapabilityAction',
      params: {
        installationId: 'ask-inst-1', action: 'answerQuestionnaire',
        request: {
          requestId: 'req-unbound', deviceId: deviceA.deviceId, botId: 'bot-a1',
          input: { conversationId: 11, requestId: '55', cancelled: true, answers: [] },
        },
      },
    });
    assert.equal(unbound.status, 403);
    center.store.putBotCapability(deviceA.deviceId, 'bot-a1', 'ask-inst-1', {
      expectedRevision: 0, enabled: true, overrides: {},
    });

    const badInputCases = [
      { conversationId: 0, requestId: '55', cancelled: true, answers: [] },
      { conversationId: 11, requestId: '55', cancelled: true, answers: [{ questionIndex: 0, selectedOptions: [0] }] },
      { conversationId: 11, requestId: '55', cancelled: false, answers: [{ questionIndex: 9, selectedOptions: [0] }] },
      { conversationId: 11, requestId: '55', cancelled: true, answers: [], extra: true },
    ];
    for (const badInput of badInputCases) {
      const res = await postCall({
        targetDeviceId: deviceA.deviceId,
        method: 'callCapabilityAction',
        params: {
          installationId: 'ask-inst-1',
          action: 'answerQuestionnaire',
          request: {
            requestId: 'req-bad',
            deviceId: deviceA.deviceId,
            botId: 'bot-a1',
            input: badInput,
          },
        },
      });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'INVALID_ARGUMENT');
    }

    // None of the rejected calls should ever have reached either Host.
    assert.equal(hostA.controlRequests.length, 0);
    assert.equal(hostB.controlRequests.length, 0);

    // Valid getBotBoard and valid answerQuestionnaire succeed and return raw Host result.
    const boardRes = await postCall({
      targetDeviceId: deviceA.deviceId,
      method: 'getBotBoard',
      params: { botIds: ['bot-a1', 'bot-a2'] },
    });
    assert.equal(boardRes.status, 200);
    assert.deepEqual(await boardRes.json(), {
      echoedMethod: 'getBotBoard',
      echoedParams: { botIds: ['bot-a1', 'bot-a2'] },
    });

    const qaRes = await postCall({
      targetDeviceId: deviceA.deviceId,
      method: 'callCapabilityAction',
      params: {
        installationId: 'ask-inst-1',
        action: 'answerQuestionnaire',
        request: {
          requestId: 'req-ok',
          deviceId: deviceA.deviceId,
          botId: 'bot-a1',
          input: {
            conversationId: 11,
            requestId: '55',
            cancelled: false,
            answers: [{ questionIndex: 0, selectedOptions: [0], notes: 'ship it' }],
            globalNote: 'looks good',
          },
        },
      },
    });
    assert.equal(qaRes.status, 200);
    const qaBody = await qaRes.json();
    assert.equal(qaBody.echoedMethod, 'callCapabilityAction');
    assert.equal(qaBody.echoedParams.action, 'answerQuestionnaire');
    assert.equal(qaBody.echoedParams.request.deviceId, deviceA.deviceId);
    assert.equal(qaBody.echoedParams.request.botId, 'bot-a1');
  } finally {
    await center.close();
  }
});

test('POST /api/chat/call forwards whitelisted DM methods, handles >1 MiB images, preserves outcomes, and never leaks or logs out on Host errors', async () => {
  const center = await openTestCenter();
  try {
    const session = await center.loginOwner();
    const onlineDev = await center.registerDevice(session, {
      deviceId: 'host-dm-1',
      bots: ['bot-1'],
    });
    const offlineDev = await center.registerDevice(session, {
      deviceId: 'host-offline-1',
      bots: ['bot-off'],
    });
    const host = await center.connectMockHost(onlineDev);

    const postCall = (body) => center.request('/api/chat/call', {
      method: 'POST',
      headers: center.ownerHeaders(session),
      body,
    });

    // Forward every whitelisted primary DM method and verify raw result passthrough.
    const validCalls = [
      ['history', { botId: 'bot-1', limit: 20, googleApproval: true }],
      ['submit', { botId: 'bot-1', requestId: 'sub-1', text: 'hello bot' }],
      ['getSubmission', { botId: 'bot-1', requestId: 'sub-1' }],
      ['abort', { botId: 'bot-1' }],
      ['contextStatus', { botId: 'bot-1' }],
      ['editMessage', { botId: 'bot-1', entryId: 2, requestId: 'edit-1', text: 'edited' }],
      ['withdrawQueued', { botId: 'bot-1', requestId: 'sub-1' }],
      ['steerQueued', { botId: 'bot-1', requestId: 'sub-1' }],
      ['compact', { botId: 'bot-1' }],
      ['clearHistory', { botId: 'bot-1' }],
      ['getAttachment', { botId: 'bot-1', attachmentId: SHA256_ATTACHMENT }],
    ];
    for (const [method, params] of validCalls) {
      const res = await postCall({ targetDeviceId: onlineDev.deviceId, method, params });
      assert.equal(res.status, 200, `method ${method} failed`);
      const result = await res.json();
      assert.equal(result.echoedMethod, method);
      if (method === 'history') {
        // Internal client does not negotiate googleApproval -> relay strips it before Host.
        assert.equal(Object.hasOwn(result.echoedParams, 'googleApproval'), false);
      }
    }

    // Image attachment > 1 MiB (exceeds global Fastify 1 MiB bodyLimit, within 16 MiB / 32 MiB limits) succeeds.
    const largeImageBase64 = Buffer.alloc(1.5 * 1024 * 1024, 0xab).toString('base64');
    host.setControlHandler((req, reply) => {
      if (req.method === 'uploadAttachment') {
        reply.ok({ id: SHA256_ATTACHMENT, size: Buffer.from(req.params.data, 'base64').byteLength });
        return;
      }
      reply.ok({ ok: true });
    });
    const uploadOk = await postCall({
      targetDeviceId: onlineDev.deviceId,
      method: 'uploadAttachment',
      params: {
        botId: 'bot-1',
        name: 'big.png',
        mimeType: 'image/png',
        data: largeImageBase64,
      },
    });
    assert.equal(uploadOk.status, 200);
    assert.deepEqual(await uploadOk.json(), { id: SHA256_ATTACHMENT, size: 1.5 * 1024 * 1024 });

    // Decoded image exceeding 16 MiB rejected by protocol check before sending to Host.
    const countBeforeOversize = host.controlRequests.length;
    const tooLargeImageBase64 = Buffer.alloc(16 * 1024 * 1024 + 3, 0xcd).toString('base64');
    const uploadTooBig = await postCall({
      targetDeviceId: onlineDev.deviceId,
      method: 'uploadAttachment',
      params: {
        botId: 'bot-1',
        name: 'huge.png',
        mimeType: 'image/png',
        data: tooLargeImageBase64,
      },
    });
    assert.equal(uploadTooBig.status, 400);
    const tooBigBody = await uploadTooBig.json();
    assert.equal(tooBigBody.error.code, 'INVALID_ARGUMENT');
    assert.equal(tooBigBody.error.details.outcome, 'not-sent');
    assert.equal(host.controlRequests.length, countBeforeOversize);

    // Offline registered device -> 503 DEVICE_OFFLINE with outcome not-sent
    const offlineRes = await postCall({
      targetDeviceId: offlineDev.deviceId,
      method: 'contextStatus',
      params: { botId: 'bot-off' },
    });
    assert.equal(offlineRes.status, 503);
    assert.deepEqual(await offlineRes.json(), {
      error: {
        code: 'DEVICE_OFFLINE',
        message: 'Device offline',
        details: { outcome: 'not-sent' },
      },
    });

    // Host domain error preserves code + outcome 'responded'
    host.setControlHandler((_req, reply) => reply.fail('BOT_ARCHIVED', 'responded'));
    const archivedRes = await postCall({
      targetDeviceId: onlineDev.deviceId,
      method: 'submit',
      params: { botId: 'bot-1', requestId: 'sub-arch', text: 'TOP_SECRET_USER_BODY_TEXT' },
    });
    assert.equal(archivedRes.status, 409);
    const archivedBody = await archivedRes.json();
    assert.equal(archivedBody.error.code, 'BOT_ARCHIVED');
    assert.equal(archivedBody.error.details.outcome, 'responded');
    assert.equal(JSON.stringify(archivedBody).includes('TOP_SECRET_USER_BODY_TEXT'), false);

    // Host auth/revocation errors MUST NOT return HTTP 401 (no accidental webpage logout).
    for (const hostAuthCode of ['UNAUTHORIZED', 'CONTROL_UNAUTHORIZED', 'REVOKED']) {
      host.setControlHandler((_req, reply) => reply.fail(hostAuthCode, 'responded'));
      const res = await postCall({
        targetDeviceId: onlineDev.deviceId,
        method: 'contextStatus',
        params: { botId: 'bot-1' },
      });
      assert.notEqual(res.status, 401, `Host error ${hostAuthCode} must never map to HTTP 401`);
      assert.equal(res.status, 502);
      const body = await res.json();
      assert.equal(body.error.code, hostAuthCode);
      assert.equal(body.error.details.outcome, 'responded');
    }

    // Owner session remains authenticated after Host auth errors.
    const sessionCheck = await center.request('/api/session', {
      headers: { cookie: session.cookie },
    });
    assert.equal(sessionCheck.status, 200);
    assert.equal((await sessionCheck.json()).authenticated, true);

    // Host disconnect mid-flight preserves outcome 'unconfirmed'.
    host.setControlHandler((_req, reply) => reply.close());
    const disconnectedRes = await postCall({
      targetDeviceId: onlineDev.deviceId,
      method: 'submit',
      params: { botId: 'bot-1', requestId: 'sub-drop', text: 'PRIVATE_BODY_DO_NOT_LEAK' },
    });
    assert.equal(disconnectedRes.status, 503);
    const disconnectedBody = await disconnectedRes.json();
    assert.equal(disconnectedBody.error.code, 'DISCONNECTED');
    assert.equal(disconnectedBody.error.details.outcome, 'unconfirmed');
    assert.equal(JSON.stringify(disconnectedBody).includes('PRIVATE_BODY_DO_NOT_LEAK'), false);
  } finally {
    await center.close();
  }
});

test('POST /api/chat/live streams primary snapshot/update/end, filters extensions, sends empty-line heartbeat, and rejects non-primary targets', async () => {
  const center = await openTestCenter({
    webChatOptions: { heartbeatMs: 40, maxLifetimeMs: 30_000 },
  });
  try {
    const session = await center.loginOwner();
    const device = await center.registerDevice(session, {
      deviceId: 'host-live-1',
      bots: ['bot-1'],
    });
    const offlineDev = await center.registerDevice(session, {
      deviceId: 'host-live-off',
      bots: ['bot-off'],
    });

    // Reject non-primary live targets with 403 JSON before hijacking.
    for (const forbiddenTarget of [
      { kind: 'work', botId: 'bot-1', scopeId: 'scope-1' },
      { kind: 'browser', botId: 'bot-1', pageId: 'p1', sessionId: 's1' },
      { kind: 'scopes', scopeKind: 'room' },
    ]) {
      const res = await center.request('/api/chat/live', {
        method: 'POST',
        headers: center.ownerHeaders(session),
        body: { targetDeviceId: device.deviceId, target: forbiddenTarget },
      });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error.code, 'FORBIDDEN');
    }

    // Reject unknown device, internal device, and unknown bot with 404 JSON.
    for (const [targetDeviceId, botId, expectedCode] of [
      [center.bridge.deviceId, 'bot-1', 'NOT_FOUND'],
      ['unknown-host', 'bot-1', 'NOT_FOUND'],
      [device.deviceId, 'unknown-bot', 'BOT_NOT_FOUND'],
    ]) {
      const res = await center.request('/api/chat/live', {
        method: 'POST',
        headers: center.ownerHeaders(session),
        body: { targetDeviceId, target: { kind: 'primary', botId } },
      });
      assert.equal(res.status, 404);
      assert.equal((await res.json()).error.code, expectedCode);
    }

    // Offline host returns NDJSON error end frame via fetch() and closes cleanly.
    const offlineFetchRes = await center.request('/api/chat/live', {
      method: 'POST',
      headers: center.ownerHeaders(session),
      body: { targetDeviceId: offlineDev.deviceId, target: { kind: 'primary', botId: 'bot-off' } },
    });
    assert.equal(offlineFetchRes.status, 200);
    assert.match(offlineFetchRes.headers.get('content-type') ?? '', /^application\/x-ndjson\b/);
    assert.match(offlineFetchRes.headers.get('cache-control') ?? '', /no-store/);
    assert.equal(offlineFetchRes.headers.get('x-accel-buffering'), 'no');
    const offlineLines = (await offlineFetchRes.text()).trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(offlineLines, [{ type: 'end', reason: 'error', code: 'OFFLINE' }]);

    // Online host: primary-delta, durableWaits, hostSources, centerFiles kept; googleApproval stripped.
    let activeLiveHelpers = null;
    const host = await center.connectMockHost({
      ...device,
      onLiveRequest(req, helpers) {
        activeLiveHelpers = { req, helpers };
        helpers.sendSnapshot(makeRichPrimarySnapshot('bot-1', 1));
      },
    });

    const stream = center.openNdjsonStream('/api/chat/live', {
      headers: center.ownerHeaders(session),
      body: {
        targetDeviceId: device.deviceId,
        target: { kind: 'primary', botId: 'bot-1', googleApproval: true },
      },
    });
    const meta = await stream.connected;
    assert.equal(meta.statusCode, 200);
    assert.match(meta.headers['content-type'] ?? '', /^application\/x-ndjson\b/);
    assert.match(meta.headers['cache-control'] ?? '', /no-store/);
    assert.equal(meta.headers['x-accel-buffering'], 'no');

    await stream.waitForFrames(1);
    assert.equal(host.liveRequests.length, 1);
    assert.equal(host.liveRequests[0].delta, true);
    assert.deepEqual(host.liveRequests[0].target, { kind: 'primary', botId: 'bot-1' });

    const snap = stream.frames[0];
    assert.equal(snap.type, 'snapshot');
    assert.equal(snap.botId, 'bot-1');
    assert.equal(snap.sequence, 1);
    assert.deepEqual(snap.state.durableWaits, [{ installationId: 'ask-inst-1', conversationId: 11, requestId: '55' }]);
    assert.equal(snap.state.history[0].attribution.sourceType, 'schedule');
    assert.equal(snap.state.history[0].messages[0].bodyParts.length, 2);
    assert.equal(snap.state.history[1].attribution.sourceType, 'task_dispatch');
    assert.equal(snap.state.history[2].messages[0].durableWait, true);
    assert.equal(snap.state.history[2].messages[0].presentation.kind, 'questionnaire');
    // Native Google approval presentation must be stripped by relay projection.
    assert.equal(snap.state.history[3].messages[0].presentation, undefined);
    // Non-blocking turnNotices must pass through internalLive for standalone center-web.
    assert.deepEqual(snap.state.history[4].turnNotices, [
      { capability: 'hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'recall_and_retain' },
    ]);

    // Wait for at least one empty-line heartbeat while idle.
    await stream.waitForHeartbeats(1);
    assert.ok(stream.heartbeats >= 1);

    // Host sends a primary-delta update (including assistant turnNotices) followed by normal end.
    const updatedHistory = [
      {
        id: 5,
        kind: 'pi.assistant',
        messages: [{ role: 'assistant', text: 'Reply ok.', truncated: false }],
        turnNotices: [{ capability: 'hindsight', code: 'MEMORY_RECALL_UNAVAILABLE', impact: 'recall_only' }],
      },
    ];
    activeLiveHelpers.helpers.sendUpdate({
      type: 'update',
      botId: 'bot-1',
      conversationId: 'conv-primary-1',
      sequence: 2,
      baseSequence: 1,
      changes: { busy: true, durableWaits: [], history: updatedHistory },
    });
    await stream.waitForFrames(2);
    assert.deepEqual(stream.frames[1], {
      type: 'update',
      botId: 'bot-1',
      conversationId: 'conv-primary-1',
      sequence: 2,
      baseSequence: 1,
      changes: { busy: true, durableWaits: [], history: updatedHistory },
    });

    activeLiveHelpers.helpers.sendEnd('stopped');
    await stream.waitForFrames(3);
    await stream.waitForEnd();
    assert.deepEqual(stream.frames[2], { type: 'end', reason: 'stopped' });
  } finally {
    await center.close();
  }
});

test('POST /api/chat/live enforces relay quota, client abort cancel, owner logout isolation, device revocation and host disconnect', async () => {
  const center = await openTestCenter({
    webChatOptions: { heartbeatMs: 10_000, maxLifetimeMs: 30_000 },
  });
  try {
    const sessionA = await center.loginOwner();
    const sessionB = await center.loginOwner();
    const device = await center.registerDevice(sessionA, {
      deviceId: 'host-lifecycle-1',
      bots: ['bot-1'],
    });
    const host = await center.connectMockHost({
      ...device,
      onLiveRequest(req, helpers) {
        helpers.sendSnapshot(makePrimarySnapshot(req.target.botId, 1));
      },
    });

    // 1. Relay quota enforcement (LIVE_MAX_CLIENT_SUBSCRIPTIONS = 8): 9th concurrent stream gets RPC_BUSY.
    const quotaStreams = [];
    for (let i = 0; i < LIVE_MAX_CLIENT_SUBSCRIPTIONS; i += 1) {
      const s = center.openNdjsonStream('/api/chat/live', {
        headers: center.ownerHeaders(sessionA),
        body: { targetDeviceId: device.deviceId, target: { kind: 'primary', botId: 'bot-1' } },
      });
      await s.connected;
      await s.waitForFrames(1);
      quotaStreams.push(s);
    }
    const overflow = center.openNdjsonStream('/api/chat/live', {
      headers: center.ownerHeaders(sessionA),
      body: { targetDeviceId: device.deviceId, target: { kind: 'primary', botId: 'bot-1' } },
    });
    await overflow.connected;
    await overflow.waitForEnd();
    assert.deepEqual(overflow.frames, [{ type: 'end', reason: 'error', code: 'RPC_BUSY' }]);

    // 2. Client abort sends live-cancel to Host and frees relay quota slots.
    const cancelsBefore = host.liveCancels.length;
    for (const s of quotaStreams) s.abort();
    await waitFor(() => host.liveCancels.length >= cancelsBefore + quotaStreams.length, {
      label: 'live-cancel for all aborted streams',
    });

    // 3. Owner logout closes only that ownerSessionId's stream and sends live-cancel.
    const streamA = center.openNdjsonStream('/api/chat/live', {
      headers: center.ownerHeaders(sessionA),
      body: { targetDeviceId: device.deviceId, target: { kind: 'primary', botId: 'bot-1' } },
    });
    const streamB = center.openNdjsonStream('/api/chat/live', {
      headers: center.ownerHeaders(sessionB),
      body: { targetDeviceId: device.deviceId, target: { kind: 'primary', botId: 'bot-1' } },
    });
    await Promise.all([streamA.connected, streamB.connected]);
    await Promise.all([streamA.waitForFrames(1), streamB.waitForFrames(1)]);

    const cancelsBeforeLogout = host.liveCancels.length;
    const logoutRes = await center.request('/api/session', {
      method: 'DELETE',
      headers: center.ownerHeaders(sessionA),
    });
    assert.equal(logoutRes.status, 204);

    await streamA.waitForEnd();
    assert.deepEqual(streamA.frames[streamA.frames.length - 1], {
      type: 'end',
      reason: 'error',
      code: 'CANCELLED',
    });
    await waitFor(() => host.liveCancels.length >= cancelsBeforeLogout + 1, {
      label: 'live-cancel on owner logout',
    });
    assert.equal(streamB.ended, false);

    // 4. Bot removal from directory sends live-cancel to still-online Host and ends stream with BOT_NOT_FOUND.
    center.store.replaceDeviceBots(device.deviceId, [
      { deviceId: device.deviceId, botId: 'bot-1', name: 'Bot 1', isPrimary: true },
      { deviceId: device.deviceId, botId: 'bot-2', name: 'Bot 2', isPrimary: false },
    ]);
    const streamBot2 = center.openNdjsonStream('/api/chat/live', {
      headers: center.ownerHeaders(sessionB),
      body: { targetDeviceId: device.deviceId, target: { kind: 'primary', botId: 'bot-2' } },
    });
    await streamBot2.connected;
    await streamBot2.waitForFrames(1);
    const cancelsBeforeBotRemove = host.liveCancels.length;
    center.store.replaceDeviceBots(device.deviceId, [
      { deviceId: device.deviceId, botId: 'bot-1', name: 'Bot 1', isPrimary: true },
    ]);
    await streamBot2.waitForEnd();
    assert.deepEqual(streamBot2.frames[streamBot2.frames.length - 1], {
      type: 'end',
      reason: 'error',
      code: 'BOT_NOT_FOUND',
    });
    await waitFor(() => host.liveCancels.length >= cancelsBeforeBotRemove + 1, {
      label: 'live-cancel on bot removal',
    });
    assert.equal(streamB.ended, false);

    // 5. Device revocation immediately ends remaining live stream with REVOKED and disconnects revoked Host.
    const revokeRes = await center.request(`/api/devices/${device.deviceId}`, {
      method: 'DELETE',
      headers: center.ownerHeaders(sessionB),
    });
    assert.equal(revokeRes.status, 204);
    await streamB.waitForEnd();
    assert.deepEqual(streamB.frames[streamB.frames.length - 1], {
      type: 'end',
      reason: 'error',
      code: 'REVOKED',
    });
    await waitFor(() => !center.relay.getStatus().onlineDeviceIds.includes(device.deviceId), {
      label: 'revoked host removed from onlineDeviceIds',
    });

    // 6. Host disconnect mid-stream ends live stream with DISCONNECTED.
    const device2 = await center.registerDevice(sessionB, {
      deviceId: 'host-disconnect-1',
      bots: ['bot-2'],
    });
    const host2 = await center.connectMockHost({
      ...device2,
      onLiveRequest(req, helpers) {
        helpers.sendSnapshot(makePrimarySnapshot(req.target.botId, 1));
      },
    });
    const dropStream = center.openNdjsonStream('/api/chat/live', {
      headers: center.ownerHeaders(sessionB),
      body: { targetDeviceId: device2.deviceId, target: { kind: 'primary', botId: 'bot-2' } },
    });
    await dropStream.connected;
    await dropStream.waitForFrames(1);
    await host2.close();
    await dropStream.waitForEnd();
    assert.deepEqual(dropStream.frames[dropStream.frames.length - 1], {
      type: 'end',
      reason: 'error',
      code: 'DISCONNECTED',
    });
  } finally {
    await center.close();
  }
});

test('POST /api/chat/live enforces bounded lifetime, backpressure cancellation, and clean server close', async () => {
  // 1. Bounded lifetime
  const lifetimeCenter = await openTestCenter({
    webChatOptions: { heartbeatMs: 10_000, maxLifetimeMs: 80 },
  });
  try {
    const session = await lifetimeCenter.loginOwner();
    const device = await lifetimeCenter.registerDevice(session, {
      deviceId: 'host-lifetime-1',
      bots: ['bot-1'],
    });
    const host = await lifetimeCenter.connectMockHost({
      ...device,
      onLiveRequest(req, helpers) {
        helpers.sendSnapshot(makePrimarySnapshot(req.target.botId, 1));
      },
    });
    const stream = lifetimeCenter.openNdjsonStream('/api/chat/live', {
      headers: lifetimeCenter.ownerHeaders(session),
      body: { targetDeviceId: device.deviceId, target: { kind: 'primary', botId: 'bot-1' } },
    });
    await stream.connected;
    await stream.waitForEnd();
    assert.deepEqual(stream.frames[stream.frames.length - 1], {
      type: 'end',
      reason: 'error',
      code: 'TIMEOUT',
    });
    await waitFor(() => host.liveCancels.length >= 1, { label: 'live-cancel on bounded lifetime expiry' });
  } finally {
    await lifetimeCenter.close();
  }

  // 2. Backpressure cancels Host route and emits BACKPRESSURE end frame
  const bpCenter = await openTestCenter({
    webChatOptions: { heartbeatMs: 10_000, maxLifetimeMs: 30_000, maxBufferedBytes: 1024, backpressureTimeoutMs: 500 },
  });
  try {
    const session = await bpCenter.loginOwner();
    const device = await bpCenter.registerDevice(session, {
      deviceId: 'host-bp-1',
      bots: ['bot-1'],
    });
    let liveHelpers = null;
    const host = await bpCenter.connectMockHost({
      ...device,
      onLiveRequest(req, helpers) {
        liveHelpers = helpers;
        helpers.sendSnapshot(makePrimarySnapshot(req.target.botId, 1));
      },
    });
    const stream = bpCenter.openNdjsonStream('/api/chat/live', {
      headers: bpCenter.ownerHeaders(session),
      body: { targetDeviceId: device.deviceId, target: { kind: 'primary', botId: 'bot-1' } },
    });
    await stream.connected;
    await stream.waitForFrames(1);

    // Push an update larger than the test's 1 KiB buffer cap to trigger backpressure deterministically.
    liveHelpers.sendUpdate({
      type: 'update',
      botId: 'bot-1',
      conversationId: 'conv-primary-1',
      sequence: 2,
      baseSequence: 1,
      changes: { generation: { text: 'x'.repeat(2048), truncated: false } },
    });
    await stream.waitForEnd();
    assert.deepEqual(stream.frames[stream.frames.length - 1], {
      type: 'end',
      reason: 'error',
      code: 'BACKPRESSURE',
    });
    await waitFor(() => host.liveCancels.length >= 1, { label: 'live-cancel on backpressure' });
  } finally {
    await bpCenter.close();
  }

  // 3. Server close tears down active live stream cleanly with DISCONNECTED and sends live-cancel
  const closeCenter = await openTestCenter({
    webChatOptions: { heartbeatMs: 10_000, maxLifetimeMs: 30_000 },
  });
  let closedCleanly = false;
  try {
    const session = await closeCenter.loginOwner();
    const device = await closeCenter.registerDevice(session, {
      deviceId: 'host-close-1',
      bots: ['bot-1'],
    });
    const host = await closeCenter.connectMockHost({
      ...device,
      onLiveRequest(req, helpers) {
        helpers.sendSnapshot(makePrimarySnapshot(req.target.botId, 1));
      },
    });
    const stream = closeCenter.openNdjsonStream('/api/chat/live', {
      headers: closeCenter.ownerHeaders(session),
      body: { targetDeviceId: device.deviceId, target: { kind: 'primary', botId: 'bot-1' } },
    });
    await stream.connected;
    await stream.waitForFrames(1);

    closeCenter.webChat.close();
    await stream.waitForEnd();
    assert.deepEqual(stream.frames[stream.frames.length - 1], {
      type: 'end',
      reason: 'error',
      code: 'DISCONNECTED',
    });
    await waitFor(() => host.liveCancels.length >= 1, { label: 'live-cancel on webChat.close()' });
    closedCleanly = true;
  } finally {
    await closeCenter.close();
  }
  assert.equal(closedCleanly, true);
});
