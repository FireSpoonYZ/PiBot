// Targeted regression tests for Host-scoped room directory short summaries,
// change-driven scope-directory-v1 live updates, device/scope-bound tailCursor
// detail convergence, authority + offline-replica / offline-deletion merging,
// quota isolation from primary/work/browser, and rolling upgrade compatibility.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openHost } from '../../host-core/host.js';
import { openMessageLog } from '../../host-core/messages.js';
import {
  MAX_SCOPE_PREVIEW_BYTES,
  MAX_SCOPE_PREVIEW_CHARS,
  buildScopePreview,
  emptyScopeSummary,
  normalizeScopeSummary,
} from '../../host-core/scope-protocol.js';
import { createScopeLive } from '../../host-core/runtime-scope-live.js';
import { openRuntime } from '../../host-core/runtime.js';
import { openControlServer } from '../../host-core/control-server.js';
import { serveScopesLive } from '../../host-core/control-live.js';
import { createControlClient } from '../../host-core/control-client.js';
import { openDeviceLink } from '../../host-core/device-link.js';
import { openRelayRegistry } from '../../host-core/relay-registry.js';
import { openRelayServer } from '../../host-core/relay-server.js';
import { openRemoteControl } from '../../host-core/remote-control-client.js';
import {
  ALL_LIVE_EXTENSIONS,
  LIVE_EXTENSIONS_HEADER,
  LIVE_EXT_SCOPE_DIRECTORY,
  LIVE_MAX_CLIENT_SUBSCRIPTIONS,
  LIVE_MAX_HOST_SUBSCRIPTIONS,
  NO_LIVE_EXTENSIONS,
  formatLiveExtensionsHeader,
  intersectLiveExtensions,
  normalizeLiveFrame,
  normalizeLiveTarget,
  parseLiveExtensionsHeader,
  readLiveClientFrame,
} from '../../host-core/remote-live-protocol.js';
import { openLiveRoutes } from '../../host-core/relay-live.js';
import { createHostLiveReceiver } from '../../host-core/host-live.js';
import { installRemoteLive } from '../../host-core/remote-live-client.js';
import {
  RELAY_CLOSE,
  encodeRelayFrame,
  readClientFrame,
  readServerFrame,
} from '../../host-core/relay-protocol.js';
import { createHandlers as createCollaborationHandlers } from '../../center-server/operations/collaboration.js';
import {
  LIVE_RECONNECT_INITIAL_MS,
  LIVE_RECONNECT_MAX_MS,
  WATCH_OPEN_CONCURRENCY,
  applyScopeDirectorySnapshot,
  applyScopeDirectoryUpdate,
  applyTruncatedDirectoryFrameToItems,
  computeScopeReconnectBackoff,
  createScopeDetailSyncState,
  createSourceDirectoryState,
  createTruncatedCatchUpState,
  createWatchOpenGate,
  deriveOnlineScopeError,
  hasScopeSummary,
  isBoundScopeTailCursor,
  isScopeDirectoryUnsupportedError,
  isScopeLiveRevokedError,
  isScopePeerOfflineError,
  isScopeTransientCongestionError,
  mergeScopeDirectoryRecords,
  onScopeDetailHint,
  onScopeDetailLiveMode,
  onScopeDetailReadFinished,
  onScopeDetailReadStarted,
  onScopeSourceReadFailure,
  onScopeSourceWatchOpen,
  onTruncatedCatchUpFinished,
  onTruncatedCatchUpRetryStart,
  onTruncatedSourceDirty,
  openScopeDirectoryWatchGroup,
  prioritizeScopeWatchSources,
  scopeInfoFromDirectoryEntry,
  shouldPollScopeDetailLegacy,
} from '../src/gbot-ui/scopeDirectorySync.ts';

// ws is installed inside host-core; resolve from host-core/package.json.
const wsModule = createRequire(new URL('../../host-core/package.json', import.meta.url))('ws');
const WebSocket = wsModule.default ?? wsModule;
const { WebSocketServer } = wsModule;

function makeToken() {
  return randomBytes(24).toString('base64url');
}

function createHostWithBots(root, name, roles = ['Alpha', 'Beta']) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const host = openHost({ dataRoot: dir });
  const deviceId = host.deviceId;
  const bots = roles.map((role, idx) =>
    host.createBot({ requestId: `req-${name}-${idx + 1}`, role }),
  );
  host.close();
  return { dir, deviceId, bots };
}

function minimalPrimaryState() {
  return {
    history: [{
      id: 1,
      kind: 'host.user-message',
      messages: [{ role: 'user', text: 'hello primary', truncated: false }],
    }],
    historyTruncated: false,
    lastEntryId: 1,
    generation: null,
    tools: [],
    toolsTruncated: false,
    busy: false,
    queuedCount: 0,
    activity: { phase: 'idle', source: null, scopeId: null, requestId: null, startedAt: null },
  };
}

function waitForOnline(link) {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(
      () => reject(new Error(`device link did not become online (phase=${link.getStatus().phase}, lastError=${link.getStatus().lastError})`)),
      5000,
    );
    const poll = setInterval(() => {
      const status = link.getStatus();
      if (status.phase === 'online') {
        clearTimeout(deadline);
        clearInterval(poll);
        resolve();
      } else if (status.phase === 'blocked') {
        clearTimeout(deadline);
        clearInterval(poll);
        reject(new Error(`device link blocked: ${status.lastError}`));
      }
    }, 15);
  });
}

function makeWatchCollector(watch) {
  const frames = [];
  const waiters = [];
  watch.start((frame) => {
    if (waiters.length > 0) waiters.shift()(frame);
    else frames.push(frame);
  });
  return {
    frames,
    next(timeoutMs = 4000) {
      if (frames.length > 0) return Promise.resolve(frames.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onFrame);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error('timed out waiting for scope-live frame'));
        }, timeoutMs);
        const onFrame = (frame) => {
          clearTimeout(timer);
          resolve(frame);
        };
        waiters.push(onFrame);
      });
    },
  };
}

function makeLiveSource() {
  const queue = [];
  const waiters = [];
  let ended = false;
  const finish = () => {
    ended = true;
    while (waiters.length > 0) waiters.shift()({ value: undefined, done: true });
  };
  return {
    push(frame) {
      if (waiters.length > 0) waiters.shift()({ value: frame, done: false });
      else queue.push(frame);
    },
    observe(_target, { signal }) {
      signal.addEventListener('abort', finish, { once: true });
      const iterator = {
        next() {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => waiters.push(resolve));
        },
        return() {
          finish();
          return Promise.resolve({ value: undefined, done: true });
        },
        [Symbol.asyncIterator]() { return iterator; },
      };
      return iterator;
    },
  };
}

/**
 * Loopback control server backed by real openMessageLog + createScopeLive +
 * serveScopesLive for /v1/scopes and /v1/scopes/live, plus /v1/bots/:botId/live.
 * Tracks every scopeHistory call to assert zero per-room history reads when idle.
 */
async function startScopeControlServer({ deviceId, token, defaultWorkspace, botId, log, scopeLive }) {
  const botSubscribers = new Set();
  let scopeHistoryCalls = 0;
  let listScopeStatesCalls = 0;

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'unauthorized' } }));
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/host') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        protocolVersion: 1,
        deviceId,
        defaultWorkspace,
        displayName: 'Scope Live Host',
        platform: process.platform,
        arch: process.arch,
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/scopes') {
      listScopeStatesCalls += 1;
      const limitRaw = url.searchParams.get('limit');
      const cursorRaw = url.searchParams.get('cursor');
      const options = {
        ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
        ...(cursorRaw !== null ? { cursor: JSON.parse(cursorRaw) } : {}),
      };
      const page = log.listScopeStates(options);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(page));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/scopes/live') {
      const scopeKind = url.searchParams.get('scopeKind');
      const scopeId = url.searchParams.get('scopeId');
      const opts = {
        ...(scopeKind ? { scopeKind } : {}),
        ...(scopeId ? { scopeId } : {}),
      };
      serveScopesLive(req, res, { watchScopes: (o) => scopeLive.watchScopes(o) }, opts).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'INTERNAL', message: 'scopes live error' } }));
        }
      });
      return;
    }
    if (req.method === 'GET' && /^\/v1\/scopes\/[^/]+\/history\/?$/.test(url.pathname)) {
      scopeHistoryCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [], nextCursor: null, tailCursor: null, streams: [] }));
      return;
    }
    if (req.method === 'GET' && url.pathname === `/v1/bots/${botId}/live`) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.flushHeaders();
      const sub = { res, seq: 1 };
      botSubscribers.add(sub);
      const snapshot = {
        type: 'snapshot',
        botId,
        conversationId: 'conv-scope-test-1',
        sequence: sub.seq,
        state: minimalPrimaryState(),
      };
      res.write(`event: bot-live\ndata: ${JSON.stringify(snapshot)}\n\n`);
      res.on('close', () => botSubscribers.delete(sub));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'not found' } }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    get scopeHistoryCalls() { return scopeHistoryCalls; },
    get listScopeStatesCalls() { return listScopeStatesCalls; },
    async close() {
      for (const sub of botSubscribers) {
        try { sub.res.end(); } catch { /* ignore */ }
      }
      botSubscribers.clear();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    },
  };
}

/**
 * Legacy strict relay simulator (pre-scope-directory-v1):
 * - Never echoes X-PiBot-Live-Extensions on 101 upgrade.
 * - Parses every inbound frame with NO_LIVE_EXTENSIONS (rejecting scopes targets
 *   with 4400 BAD_FRAME if any client ever sends them).
 * - Still forwards standard control-call / control-result and primary live.
 */
async function startLegacyStrictRelay({ devices }) {
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  const hosts = new Map();
  const liveRoutes = new Map();
  const controlRoutes = new Map();
  let badFrameCloses = 0;

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/v1/link') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      let authed = null;
      ws.on('message', (data, isBinary) => {
        let frame;
        try {
          frame = readClientFrame(data, isBinary, { liveExtensions: NO_LIVE_EXTENSIONS });
        } catch {
          badFrameCloses += 1;
          ws.close(RELAY_CLOSE.BAD_FRAME);
          return;
        }
        if (!authed) {
          if (frame.type !== 'hello' || devices.get(frame.deviceId) !== frame.token) {
            ws.close(RELAY_CLOSE.UNAUTHORIZED);
            return;
          }
          authed = { deviceId: frame.deviceId, role: frame.role ?? 'host' };
          if (authed.role === 'host') hosts.set(authed.deviceId, ws);
          const ready = { type: 'ready', protocolVersion: 1, deviceId: authed.deviceId };
          if (authed.role === 'client') ready.role = 'client';
          if (frame.scopeProtocol === 1) ready.scopeProtocol = 1;
          if (frame.controlProtocol === 2) ready.controlProtocol = 2;
          ws.send(encodeRelayFrame(ready));
          return;
        }
        if (frame.type === 'control-call') {
          const hostWs = hosts.get(frame.targetDeviceId);
          if (!hostWs) {
            ws.send(encodeRelayFrame({
              type: 'control-result',
              callId: frame.callId,
              targetDeviceId: frame.targetDeviceId,
              ok: false,
              code: 'OFFLINE',
              outcome: 'not-sent',
            }));
            return;
          }
          const routeId = `legacy-ctrl-${controlRoutes.size + 1}`;
          controlRoutes.set(routeId, { clientWs: ws, callId: frame.callId, targetDeviceId: frame.targetDeviceId });
          hostWs.send(encodeRelayFrame({
            type: 'control-request',
            routeId,
            fromDeviceId: authed.deviceId,
            method: frame.method,
            params: frame.params,
          }));
          return;
        }
        if (frame.type === 'control-result') {
          const route = controlRoutes.get(frame.routeId);
          if (!route) return;
          controlRoutes.delete(frame.routeId);
          route.clientWs.send(encodeRelayFrame(
            frame.ok
              ? { type: 'control-result', callId: route.callId, targetDeviceId: route.targetDeviceId, ok: true, result: frame.result }
              : { type: 'control-result', callId: route.callId, targetDeviceId: route.targetDeviceId, ok: false, code: frame.code, outcome: frame.outcome },
          ));
          return;
        }
        if (frame.type === 'live-open') {
          const hostWs = hosts.get(frame.targetDeviceId);
          if (!hostWs) {
            ws.send(encodeRelayFrame({ type: 'live-end', watchId: frame.watchId, targetDeviceId: frame.targetDeviceId, reason: 'error', code: 'OFFLINE' }));
            return;
          }
          const routeId = `legacy-live-${liveRoutes.size + 1}`;
          liveRoutes.set(routeId, { clientWs: ws, watchId: frame.watchId, hostWs, targetDeviceId: frame.targetDeviceId });
          hostWs.send(encodeRelayFrame({ type: 'live-request', routeId, fromDeviceId: authed.deviceId, target: frame.target }));
          return;
        }
        if (frame.type === 'live-frame') {
          const route = liveRoutes.get(frame.routeId);
          if (!route) return;
          route.clientWs.send(encodeRelayFrame({
            type: 'live-frame',
            watchId: route.watchId,
            targetDeviceId: route.targetDeviceId,
            frame: frame.frame,
          }));
          return;
        }
        if (frame.type === 'live-end') {
          const route = liveRoutes.get(frame.routeId);
          if (!route) return;
          liveRoutes.delete(frame.routeId);
          route.clientWs.send(encodeRelayFrame({
            type: 'live-end',
            watchId: route.watchId,
            targetDeviceId: route.targetDeviceId,
            reason: frame.reason,
            ...(frame.code !== undefined ? { code: frame.code } : {}),
          }));
        }
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `ws://127.0.0.1:${port}/v1/link`,
    get badFrameCloses() { return badFrameCloses; },
    async close() {
      for (const client of wss.clients) {
        try { client.terminate(); } catch { /* ignore */ }
      }
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    },
  };
}

function connectRawLegacyPeer({ url, hello }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    let upgradeHeaders = null;
    const queue = [];
    const waiters = [];
    let closedCode = null;
    const closeWaiters = [];

    const deliver = (item) => {
      if (waiters.length > 0) waiters.shift()(item);
      else queue.push(item);
    };

    ws.on('upgrade', (res) => { upgradeHeaders = res.headers; });
    ws.on('open', () => { ws.send(encodeRelayFrame(hello)); });
    ws.on('message', (data, isBinary) => {
      try {
        const frame = readServerFrame(data, isBinary, { liveExtensions: NO_LIVE_EXTENSIONS });
        deliver({ ok: true, frame });
      } catch (err) {
        deliver({ ok: false, err });
      }
    });
    ws.on('close', (code) => {
      closedCode = code;
      while (closeWaiters.length > 0) closeWaiters.shift()(code);
    });
    ws.on('error', reject);

    const nextFrame = (timeoutMs = 5000) => new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('timed out waiting for raw WS frame')), timeoutMs);
      const wrap = (item) => {
        clearTimeout(timer);
        if (item.ok) res(item.frame);
        else rej(item.err);
      };
      if (queue.length > 0) wrap(queue.shift());
      else waiters.push(wrap);
    });

    const waitClose = (timeoutMs = 5000) => new Promise((res, rej) => {
      if (closedCode !== null) return res(closedCode);
      const timer = setTimeout(() => rej(new Error('timed out waiting for raw WS close')), timeoutMs);
      closeWaiters.push((code) => { clearTimeout(timer); res(code); });
    });

    nextFrame().then((ready) => {
      resolve({
        ws,
        ready,
        upgradeHeaders,
        sendRaw: (obj) => ws.send(encodeRelayFrame(obj)),
        nextFrame,
        waitClose,
        close: () => { try { ws.terminate(); } catch { /* ignore */ } },
      });
    }, reject);
  });
}

// ============================================================================
// 1. Bounded summary, 40 KB protection, and Center non-member Bot redaction
// ============================================================================

test('buildScopePreview and normalizeScopeSummary enforce UTF-16 and UTF-8 bounds safely', () => {
  const collapsed = buildScopePreview('  hello \r\n\t  world   ');
  assert.deepEqual(collapsed, { preview: 'hello world', truncated: false });

  const blank = buildScopePreview('   \n\t  ');
  assert.deepEqual(blank, { preview: '', truncated: false });

  const fortyKb = buildScopePreview('HEAD ' + 'x'.repeat(45_000) + ' TAIL');
  assert.equal(fortyKb.preview.length, MAX_SCOPE_PREVIEW_CHARS);
  assert.ok(Buffer.byteLength(fortyKb.preview, 'utf8') <= MAX_SCOPE_PREVIEW_BYTES);
  assert.equal(fortyKb.truncated, true);
  assert.equal(fortyKb.preview.includes('TAIL'), false);

  // Emoji (surrogate pair) straddling the 160-unit boundary must never be split.
  const surrogateEdge = buildScopePreview('a'.repeat(MAX_SCOPE_PREVIEW_CHARS - 1) + '🚀tail');
  assert.equal(surrogateEdge.preview.isWellFormed(), true);
  assert.equal(surrogateEdge.preview.length, MAX_SCOPE_PREVIEW_CHARS - 1);
  assert.equal(surrogateEdge.truncated, true);

  const emojiRun = buildScopePreview('🚀'.repeat(200));
  assert.equal(emojiRun.preview.isWellFormed(), true);
  assert.ok(emojiRun.preview.length <= MAX_SCOPE_PREVIEW_CHARS);
  assert.ok(Buffer.byteLength(emojiRun.preview, 'utf8') <= MAX_SCOPE_PREVIEW_BYTES);
  assert.equal(emojiRun.truncated, true);

  const preTruncated = buildScopePreview('short prefix', { sourceTruncated: true });
  assert.deepEqual(preTruncated, { preview: 'short prefix', truncated: true });

  assert.deepEqual(normalizeScopeSummary(emptyScopeSummary()), emptyScopeSummary());
  const valid = normalizeScopeSummary({
    lastLocalId: 7,
    lastMessageId: 'msg-7',
    lastActivityAt: '2026-06-01T12:00:00.000Z',
    lastPreview: 'hello',
    previewTruncated: false,
  });
  assert.equal(valid.lastLocalId, 7);

  // Reject inconsistent empty summaries, unknown fields, and oversized previews.
  assert.throws(() => normalizeScopeSummary({ ...emptyScopeSummary(), lastMessageId: 'msg-1' }));
  assert.throws(() => normalizeScopeSummary({ ...emptyScopeSummary(), lastPreview: 'non-empty' }));
  assert.throws(() => normalizeScopeSummary({ ...valid, extraField: true }));
  assert.throws(() => normalizeScopeSummary({ ...valid, lastPreview: 'a'.repeat(MAX_SCOPE_PREVIEW_CHARS + 1) }));
  assert.throws(() => normalizeScopeSummary({ ...valid, lastLocalId: -1 }));
});

test('40 KB room message returns bounded summary in listScopeStates and redacts preview for non-member Center Bots', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-scope-summary-'));
  let log = null;
  try {
    const hostInfo = createHostWithBots(root, 'host-a', ['MemberOne', 'MemberTwo', 'Outsider']);
    log = openMessageLog({ dataRoot: hostInfo.dir });
    const [bot1, bot2, outsider] = hostInfo.bots;

    const created = log.createScope({
      requestId: randomUUID(),
      kind: 'room',
      title: 'Big Msg Room',
      members: [
        { deviceId: hostInfo.deviceId, botId: bot1.botId },
        { deviceId: hostInfo.deviceId, botId: bot2.botId },
      ],
    });
    assert.deepEqual(created.summary, emptyScopeSummary());

    const bigBody = 'START_40KB ' + 'Z'.repeat(45_000) + ' END_SECRET_TAIL';
    const stored = log.publish({
      messageId: randomUUID(),
      scopeId: created.scope.scopeId,
      author: { kind: 'user' },
      category: 'public',
      text: bigBody,
    });

    const page = log.listScopeStates({ limit: 50 });
    assert.equal(page.items.length, 1);
    const listed = page.items[0];
    assert.equal(hasScopeSummary(listed), true);
    assert.equal(listed.summary.lastLocalId, stored.localId);
    assert.equal(listed.summary.lastMessageId, stored.message.messageId);
    assert.equal(listed.summary.lastActivityAt, stored.message.createdAt);
    assert.equal(listed.summary.previewTruncated, true);
    assert.equal(listed.summary.lastPreview.length, MAX_SCOPE_PREVIEW_CHARS);
    assert.equal(listed.summary.lastPreview.includes('END_SECRET_TAIL'), false);

    const snap = log.readScopeDirectorySnapshot({ scopeKind: 'room' });
    assert.equal(snap.items.length, 1);
    assert.deepEqual(snap.items[0].summary, listed.summary);
    assert.ok(Buffer.byteLength(JSON.stringify(snap), 'utf8') < 2048);

    // Center collaboration handlers redact summary for non-member Bots while
    // keeping it for member Bots and owner-delegated OAuth callers.
    const bridge = {
      deviceId: 'center-local',
      listDevices: () => [{ deviceId: hostInfo.deviceId, online: true }],
      async call(_deviceId, method, params) {
        if (method === 'listScopeStates') return log.listScopeStates(params);
        if (method === 'getScopeState') return log.getScopeState(params.scopeId);
        throw new Error(`unexpected method ${method}`);
      },
    };
    const handlers = createCollaborationHandlers({ bridge });

    const outsiderList = await handlers.collaboration_list_scopes(
      { deviceId: hostInfo.deviceId },
      { kind: 'bot', deviceId: hostInfo.deviceId, botId: outsider.botId },
    );
    assert.equal(outsiderList.items.length, 1);
    assert.equal('summary' in outsiderList.items[0], false);

    const outsiderGet = await handlers.collaboration_get_scope(
      { deviceId: hostInfo.deviceId, scopeId: created.scope.scopeId },
      { kind: 'bot', deviceId: hostInfo.deviceId, botId: outsider.botId },
    );
    assert.equal('summary' in outsiderGet, false);

    const memberList = await handlers.collaboration_list_scopes(
      { deviceId: hostInfo.deviceId },
      { kind: 'bot', deviceId: hostInfo.deviceId, botId: bot1.botId },
    );
    assert.deepEqual(memberList.items[0].summary, listed.summary);

    const oauthGet = await handlers.collaboration_get_scope(
      { deviceId: hostInfo.deviceId, scopeId: created.scope.scopeId },
      { kind: 'oauth', clientId: 'owner-client-1' },
    );
    assert.deepEqual(oauthGet.summary, listed.summary);
  } finally {
    log?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. All mutation sources, scope.revision != message cursor, zero idle frames
// ============================================================================

test('createScopeLive handles create, publish, peer receive, replica import, rename, member update, delete tombstones, and stays silent when unchanged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-scope-live-mutations-'));
  let logA = null;
  let logA2 = null;
  let logB = null;
  let scopeLiveA = null;
  let scopeLiveB = null;
  try {
    const hostA = createHostWithBots(root, 'host-a', ['A1', 'A2', 'A3']);
    const hostB = createHostWithBots(root, 'host-b', ['B1']);
    logA = openMessageLog({ dataRoot: hostA.dir });
    // Second independent store connection on hostA verifies post-commit bus.
    logA2 = openMessageLog({ dataRoot: hostA.dir });
    logB = openMessageLog({ dataRoot: hostB.dir });

    scopeLiveA = createScopeLive({
      host: { deviceId: hostA.deviceId, dataRoot: hostA.dir },
      runMessageOperation: (fn) => Promise.resolve(fn(logA)),
    });
    scopeLiveB = createScopeLive({
      host: { deviceId: hostB.deviceId, dataRoot: hostB.dir },
      runMessageOperation: (fn) => Promise.resolve(fn(logB)),
    });

    const roomWatch = await scopeLiveA.watchScopes({ scopeKind: 'room' });
    const collectorA = makeWatchCollector(roomWatch);

    const initial = await collectorA.next();
    assert.equal(initial.type, 'scope-snapshot');
    assert.equal(initial.deviceId, hostA.deviceId);
    assert.equal(initial.scopeKind, 'room');
    assert.equal(initial.sequence, 0);
    assert.deepEqual(initial.items, []);
    assert.deepEqual(initial.deletedScopeIds, []);

    // Unchanged state must emit zero frames; DM creation must not leak to room watch.
    const dmScope = logA.createScope({
      requestId: randomUUID(),
      kind: 'dm',
      members: [
        { deviceId: hostA.deviceId, botId: hostA.bots[0].botId },
        { deviceId: hostA.deviceId, botId: hostA.bots[1].botId },
      ],
    });
    logA.publish({
      messageId: randomUUID(),
      scopeId: dmScope.scope.scopeId,
      author: { kind: 'bot', botId: hostA.bots[0].botId },
      category: 'request',
      text: 'dm secret should not emit on room watch',
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(collectorA.frames.length, 0);

    // 1) Room create via second connection (logA2) -> upsert with lastLocalId: 0.
    const created = logA2.createScope({
      requestId: randomUUID(),
      kind: 'room',
      title: 'Alpha Room',
      members: [
        { deviceId: hostA.deviceId, botId: hostA.bots[0].botId },
        { deviceId: hostB.deviceId, botId: hostB.bots[0].botId },
      ],
    });
    const roomId = created.scope.scopeId;
    const fCreate = await collectorA.next();
    assert.equal(fCreate.type, 'scope-update');
    assert.equal(fCreate.baseSequence, 0);
    assert.equal(fCreate.sequence, 1);
    assert.equal(fCreate.upsert.length, 1);
    assert.equal(fCreate.upsert[0].scope.scopeId, roomId);
    assert.equal(fCreate.upsert[0].scope.revision, 1);
    assert.equal(fCreate.upsert[0].scope.title, 'Alpha Room');
    assert.equal(fCreate.upsert[0].summary.lastLocalId, 0);

    // 2) Local publish -> advances summary.lastLocalId while scope.revision stays 1.
    const localMsg = logA.publish({
      messageId: randomUUID(),
      scopeId: roomId,
      author: { kind: 'user' },
      category: 'public',
      text: 'local hello',
    });
    const fPub = await collectorA.next();
    assert.equal(fPub.type, 'scope-update');
    assert.equal(fPub.baseSequence, 1);
    assert.equal(fPub.sequence, 2);
    assert.equal(fPub.upsert[0].scope.revision, 1);
    assert.equal(fPub.upsert[0].summary.lastLocalId, localMsg.localId);
    assert.equal(fPub.upsert[0].summary.lastMessageId, localMsg.message.messageId);
    assert.equal(fPub.upsert[0].summary.lastPreview, 'local hello');

    // Replicate scope record to hostB and start hostB room watch.
    const recordRev1 = logA.getScopeRecord(roomId);
    logB.acceptScopeOffer({ deviceId: hostA.deviceId }, recordRev1);
    const watchB = await scopeLiveB.watchScopes({ scopeKind: 'room' });
    const collectorB = makeWatchCollector(watchB);
    const initialB = await collectorB.next();
    assert.equal(initialB.type, 'scope-snapshot');
    assert.equal(initialB.items.length, 1);

    // 3) Peer receive -> hostB publishes, hostA receives -> advances lastLocalId without changing revision.
    const peerMsg1 = logB.publish({
      messageId: randomUUID(),
      scopeId: roomId,
      author: { kind: 'bot', botId: hostB.bots[0].botId },
      category: 'public',
      text: 'from peer B',
    });
    const bAfterPub = await collectorB.next();
    assert.equal(bAfterPub.upsert[0].summary.lastPreview, 'from peer B');

    logA.receive({ deviceId: hostB.deviceId }, peerMsg1.message);
    const recvStored = logA.getMessage(peerMsg1.message.messageId);
    assert.ok(recvStored.localId > localMsg.localId);
    const fRecv = await collectorA.next();
    assert.equal(fRecv.type, 'scope-update');
    assert.equal(fRecv.upsert[0].scope.revision, 1);
    assert.equal(fRecv.upsert[0].summary.lastLocalId, recvStored.localId);
    assert.equal(fRecv.upsert[0].summary.lastMessageId, peerMsg1.message.messageId);
    assert.equal(fRecv.upsert[0].summary.lastPreview, 'from peer B');

    // 4) Replica import -> hostB publishes seq=2, hostA imports replica page -> advances lastLocalId.
    const peerMsg2 = logB.publish({
      messageId: randomUUID(),
      scopeId: roomId,
      author: { kind: 'bot', botId: hostB.bots[0].botId },
      category: 'public',
      text: 'imported via replica sync',
    });
    await collectorB.next();

    const replicaQuery = {
      scopeId: roomId,
      revision: 1,
      sourceDeviceId: hostB.deviceId,
      afterSequence: 1,
      throughSequence: 2,
      limit: 50,
    };
    const replicaPage = logB.replicaHistory({ deviceId: hostA.deviceId }, replicaQuery);
    const imported = logA.importReplicaHistory({ deviceId: hostB.deviceId }, replicaQuery, replicaPage);
    assert.equal(imported.imported, 1);
    const importStored = logA.getMessage(peerMsg2.message.messageId);
    assert.ok(importStored.localId > recvStored.localId);

    const fImport = await collectorA.next();
    assert.equal(fImport.type, 'scope-update');
    assert.equal(fImport.upsert[0].scope.revision, 1);
    assert.equal(fImport.upsert[0].summary.lastLocalId, importStored.localId);
    assert.equal(fImport.upsert[0].summary.lastMessageId, peerMsg2.message.messageId);
    assert.equal(fImport.upsert[0].summary.lastPreview, 'imported via replica sync');

    // 5) Rename -> advances scope.revision to 2 while summary.lastLocalId stays unchanged.
    logA.updateScope(roomId, {
      requestId: randomUUID(),
      expectedRevision: 1,
      title: 'Alpha Renamed',
    });
    const fRename = await collectorA.next();
    assert.equal(fRename.type, 'scope-update');
    assert.equal(fRename.upsert[0].scope.revision, 2);
    assert.equal(fRename.upsert[0].scope.title, 'Alpha Renamed');
    assert.equal(fRename.upsert[0].summary.lastLocalId, importStored.localId);

    // 6) Member change -> advances scope.revision to 3 while summary.lastLocalId stays unchanged.
    logA.updateScope(roomId, {
      requestId: randomUUID(),
      expectedRevision: 2,
      members: [
        { deviceId: hostA.deviceId, botId: hostA.bots[0].botId },
        { deviceId: hostA.deviceId, botId: hostA.bots[2].botId },
        { deviceId: hostB.deviceId, botId: hostB.bots[0].botId },
      ],
    });
    const fMembers = await collectorA.next();
    assert.equal(fMembers.type, 'scope-update');
    assert.equal(fMembers.upsert[0].scope.revision, 3);
    assert.equal(fMembers.upsert[0].scope.members.length, 3);
    assert.equal(fMembers.upsert[0].summary.lastLocalId, importStored.localId);

    // 7) Authority delete tombstone -> emits deletedScopeIds on hostA AND propagates to hostB.
    logA.deleteScope(roomId, {
      requestId: randomUUID(),
      expectedRevision: 3,
    });
    const fDeleteA = await collectorA.next();
    assert.equal(fDeleteA.type, 'scope-update');
    assert.deepEqual(fDeleteA.upsert, []);
    assert.deepEqual(fDeleteA.deletedScopeIds, [roomId]);

    const tombstoneRecord = logA.getScopeRecord(roomId);
    logB.acceptScopeOffer({ deviceId: hostA.deviceId }, tombstoneRecord);
    const fDeleteB = await collectorB.next();
    assert.equal(fDeleteB.type, 'scope-update');
    assert.deepEqual(fDeleteB.upsert, []);
    assert.deepEqual(fDeleteB.deletedScopeIds, [roomId]);

    await roomWatch.stop();
    await watchB.stop();
  } finally {
    await scopeLiveA?.close();
    await scopeLiveB?.close();
    logA?.close();
    logA2?.close();
    logB?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Protocol negotiation, quota isolation, and slow-consumer coalescing
// ============================================================================

test('scope-directory-v1 negotiates cleanly, isolates quotas from primary/work/browser, and coalesces slow-consumer updates', async () => {
  assert.equal(LIVE_EXT_SCOPE_DIRECTORY, 'scope-directory-v1');
  assert.equal(ALL_LIVE_EXTENSIONS.scopeDirectory, true);
  assert.match(formatLiveExtensionsHeader(ALL_LIVE_EXTENSIONS), /(^|,)scope-directory-v1(,|$)/);
  assert.equal(parseLiveExtensionsHeader('scope-directory-v1').scopeDirectory, true);
  assert.equal(Boolean(intersectLiveExtensions(ALL_LIVE_EXTENSIONS, NO_LIVE_EXTENSIONS).scopeDirectory), false);

  // Target validation & wire gating.
  assert.deepEqual(normalizeLiveTarget({ kind: 'scopes' }), { kind: 'scopes' });
  assert.deepEqual(normalizeLiveTarget({ kind: 'scopes', scopeKind: 'room' }), { kind: 'scopes', scopeKind: 'room' });
  assert.deepEqual(normalizeLiveTarget({ kind: 'scopes', scopeId: 's-1' }), { kind: 'scopes', scopeId: 's-1' });
  assert.throws(() => normalizeLiveTarget({ kind: 'scopes', scopeKind: 'room', scopeId: 's-1' }));
  assert.throws(() => readLiveClientFrame(
    { type: 'live-open', watchId: 'w-1', targetDeviceId: 'host-1', target: { kind: 'scopes', scopeKind: 'room' } },
    { liveExtensions: NO_LIVE_EXTENSIONS },
  ));
  assert.deepEqual(
    readLiveClientFrame(
      { type: 'live-open', watchId: 'w-1', targetDeviceId: 'host-1', target: { kind: 'scopes', scopeKind: 'room' } },
      { liveExtensions: ALL_LIVE_EXTENSIONS },
    ).target,
    { kind: 'scopes', scopeKind: 'room' },
  );

  // Relay route table quota isolation: >8 scope routes do not consume primary/work/browser slots.
  const routes = openLiveRoutes();
  const clientConn = {};
  const hostConn = {};
  for (let i = 0; i < LIVE_MAX_HOST_SUBSCRIPTIONS + 2; i += 1) {
    const rec = routes.open(clientConn, `scope-w-${i}`, hostConn, 'host-q', { kind: 'scopes', scopeId: `s-${i}` });
    assert.ok(rec, `scope route ${i} should open within isolated scope quota`);
  }
  assert.equal(routes.scopeSize(), LIVE_MAX_HOST_SUBSCRIPTIONS + 2);
  assert.equal(routes.size(), 0);
  assert.equal(routes.countClient(clientConn), 0);
  assert.equal(routes.countHost(hostConn), 0);
  for (let i = 0; i < LIVE_MAX_CLIENT_SUBSCRIPTIONS; i += 1) {
    const rec = routes.open(clientConn, `primary-w-${i}`, hostConn, 'host-q', { kind: 'primary', botId: `bot-${i}` });
    assert.ok(rec, `primary route ${i} must still have all 8 slots available`);
  }
  assert.equal(routes.size(), LIVE_MAX_CLIENT_SUBSCRIPTIONS);

  // Host live receiver quota isolation.
  const sources = [];
  const hostSent = [];
  const receiver = createHostLiveReceiver({
    deviceId: 'host-q',
    observe: (target, opts) => {
      const s = makeLiveSource();
      sources.push({ target, s });
      return s.observe(target, opts);
    },
    send: (frame) => { hostSent.push(frame); return true; },
    liveExtensions: ALL_LIVE_EXTENSIONS,
  });
  try {
    for (let i = 0; i < LIVE_MAX_HOST_SUBSCRIPTIONS + 2; i += 1) {
      receiver.handle({
        type: 'live-request',
        routeId: `r-scope-${i}`,
        fromDeviceId: 'client-q',
        target: { kind: 'scopes', scopeId: `s-${i}` },
      });
    }
    receiver.handle({
      type: 'live-request',
      routeId: 'r-primary-1',
      fromDeviceId: 'client-q',
      target: { kind: 'primary', botId: 'bot-primary' },
    });
    assert.equal(sources.length, LIVE_MAX_HOST_SUBSCRIPTIONS + 3);
    assert.equal(hostSent.some((f) => f.type === 'live-end' && f.code === 'RPC_BUSY'), false);
  } finally {
    await receiver.close();
  }

  // Remote client quota isolation + slow-consumer scope-update coalescing.
  const sentWire = [];
  const mockClient = { closed: false, violated: false, liveExtensions: ALL_LIVE_EXTENSIONS };
  const liveManager = installRemoteLive(mockClient, {
    error: (code, outcome) => Object.assign(new Error(code), { code, outcome }),
    send: (frame) => { sentWire.push(frame); return { ok: true }; },
    violate: () => { mockClient.violated = true; },
  });

  const makeEntry = (scopeId, revision, lastLocalId, preview) => ({
    scope: {
      scopeId,
      kind: 'room',
      revision,
      members: [
        { deviceId: 'host-c', botId: 'b1' },
        { deviceId: 'host-c', botId: 'b2' },
      ],
    },
    authorityDeviceId: 'host-c',
    isAuthority: true,
    summary: lastLocalId === 0
      ? emptyScopeSummary()
      : {
          lastLocalId,
          lastMessageId: `msg-${scopeId}-${lastLocalId}`,
          lastActivityAt: '2026-06-01T12:00:00.000Z',
          lastPreview: preview,
          previewTruncated: false,
        },
  });

  const stream = liveManager.live('host-c', { kind: 'scopes', scopeKind: 'room' });
  const openMsg = sentWire[0];
  assert.equal(openMsg.type, 'live-open');
  const watchId = openMsg.watchId;

  // Opening 10 more scope streams must NOT block primary streams.
  const extraScopeStreams = [];
  for (let i = 0; i < LIVE_MAX_CLIENT_SUBSCRIPTIONS + 2; i += 1) {
    extraScopeStreams.push(liveManager.live('host-c', { kind: 'scopes', scopeId: `extra-${i}` }));
  }
  const primaryStream = liveManager.live('host-c', { kind: 'primary', botId: 'bot-1' });
  assert.ok(primaryStream);

  // Push snapshot (seq=1) -> consumer reads it -> push two updates (seq=2, seq=3) before consumer reads!
  const snap1 = normalizeLiveFrame(
    {
      type: 'scope-snapshot',
      deviceId: 'host-c',
      scopeKind: 'room',
      sequence: 1,
      items: [makeEntry('room-1', 1, 1, 'initial')],
      deletedScopeIds: [],
      truncated: false,
    },
    { kind: 'scopes', scopeKind: 'room' },
    { liveExtensions: ALL_LIVE_EXTENSIONS },
  );
  liveManager.handleFrame({ type: 'live-frame', watchId, targetDeviceId: 'host-c', frame: snap1 });
  const first = (await stream.next()).value;
  assert.equal(first.type, 'scope-snapshot');
  assert.equal(first.sequence, 1);

  liveManager.handleFrame({
    type: 'live-frame',
    watchId,
    targetDeviceId: 'host-c',
    frame: {
      type: 'scope-update',
      deviceId: 'host-c',
      scopeKind: 'room',
      sequence: 2,
      baseSequence: 1,
      upsert: [makeEntry('room-2', 1, 1, 'second room')],
      removedScopeIds: [],
      deletedScopeIds: [],
    },
  });
  liveManager.handleFrame({
    type: 'live-frame',
    watchId,
    targetDeviceId: 'host-c',
    frame: {
      type: 'scope-update',
      deviceId: 'host-c',
      scopeKind: 'room',
      sequence: 3,
      baseSequence: 2,
      upsert: [makeEntry('room-2', 2, 2, 'updated room-2')],
      removedScopeIds: [],
      deletedScopeIds: ['room-1'],
    },
  });

  const coalesced = (await stream.next()).value;
  assert.equal(mockClient.violated, false);
  assert.equal(coalesced.type, 'scope-update');
  assert.equal(coalesced.baseSequence, 1);
  assert.equal(coalesced.sequence, 3);
  assert.deepEqual(coalesced.deletedScopeIds, ['room-1']);
  assert.equal(coalesced.upsert.length, 1);
  assert.equal(coalesced.upsert[0].scope.scopeId, 'room-2');
  assert.equal(coalesced.upsert[0].scope.revision, 2);
  assert.equal(coalesced.upsert[0].summary.lastLocalId, 2);

  liveManager.terminateAll(new Error('done'));
});

// ============================================================================
// 4. End-to-end authenticated Host -> Relay -> Client (no Center broadcast)
// ============================================================================

test('authenticated Host -> Relay -> Client streams bounded scope-directory updates without bystander broadcast or scopeHistory reads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-scope-e2e-'));
  const relayDir = join(root, 'relay');
  mkdirSync(relayDir, { recursive: true });
  const hostInfo = createHostWithBots(root, 'host', ['Alpha', 'Beta']);
  const clientDeviceId = 'client-scope-1';
  const bystanderDeviceId = 'client-bystander-1';
  const hostToken = makeToken();
  const clientToken = makeToken();
  const bystanderToken = makeToken();
  const controlToken = makeToken();

  const reg = openRelayRegistry({ dataRoot: relayDir });
  reg.register({ deviceId: hostInfo.deviceId, token: hostToken });
  reg.register({ deviceId: clientDeviceId, token: clientToken });
  reg.register({ deviceId: bystanderDeviceId, token: bystanderToken });
  reg.close();

  const log = openMessageLog({ dataRoot: hostInfo.dir });
  const scopeLive = createScopeLive({
    host: { deviceId: hostInfo.deviceId, dataRoot: hostInfo.dir },
    runMessageOperation: (fn) => Promise.resolve(fn(log)),
  });
  const created = log.createScope({
    requestId: randomUUID(),
    kind: 'room',
    title: 'Ops Room',
    members: [
      { deviceId: hostInfo.deviceId, botId: hostInfo.bots[0].botId },
      { deviceId: hostInfo.deviceId, botId: hostInfo.bots[1].botId },
    ],
  });
  const roomId = created.scope.scopeId;

  const control = await startScopeControlServer({
    deviceId: hostInfo.deviceId,
    token: controlToken,
    defaultWorkspace: hostInfo.dir,
    botId: hostInfo.bots[0].botId,
    log,
    scopeLive,
  });
  const relay = await openRelayServer({ dataRoot: relayDir, port: 0, listenHost: '127.0.0.1' });
  let link = null;
  let client = null;
  let bystander = null;
  try {
    link = await openDeviceLink({
      dataRoot: hostInfo.dir,
      url: relay.url,
      token: hostToken,
      control: { url: control.url, token: controlToken },
    });
    await waitForOnline(link);

    bystander = await connectRawLegacyPeer({
      url: relay.url,
      hello: { type: 'hello', protocolVersion: 1, deviceId: bystanderDeviceId, token: bystanderToken, role: 'client', controlProtocol: 2 },
    });
    let bystanderSawFrame = false;
    bystander.ws.on('message', () => { bystanderSawFrame = true; });

    client = await openRemoteControl({ deviceId: clientDeviceId, url: relay.url, token: clientToken });

    // Primary live and scope directory live work concurrently on the same Host & Relay.
    const primaryStream = client.live(hostInfo.deviceId, { kind: 'primary', botId: hostInfo.bots[0].botId });
    const primarySnap = (await primaryStream.next()).value;
    assert.equal(primarySnap.type, 'snapshot');

    const scopeStream = client.live(hostInfo.deviceId, { kind: 'scopes', scopeKind: 'room' });
    const first = (await scopeStream.next()).value;
    assert.equal(first.type, 'scope-snapshot');
    assert.equal(first.deviceId, hostInfo.deviceId);
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].scope.scopeId, roomId);
    assert.equal(first.items[0].summary.lastLocalId, 0);

    // Publish a 40 KB message -> client receives bounded scope-update, zero scopeHistory calls.
    log.publish({
      messageId: randomUUID(),
      scopeId: roomId,
      author: { kind: 'user' },
      category: 'public',
      text: 'ALERT ' + 'M'.repeat(42_000) + ' END_BODY',
    });
    const update1 = (await scopeStream.next()).value;
    assert.equal(update1.type, 'scope-update');
    assert.equal(update1.baseSequence, first.sequence);
    assert.equal(update1.upsert.length, 1);
    assert.equal(update1.upsert[0].summary.lastLocalId, 1);
    assert.equal(update1.upsert[0].summary.previewTruncated, true);
    assert.equal(update1.upsert[0].summary.lastPreview.includes('END_BODY'), false);
    assert.ok(Buffer.byteLength(JSON.stringify(update1), 'utf8') < 2048);

    // Delete room -> client receives deleted tombstone in scope-update.
    log.deleteScope(roomId, { requestId: randomUUID(), expectedRevision: 1 });
    const update2 = (await scopeStream.next()).value;
    assert.equal(update2.type, 'scope-update');
    assert.deepEqual(update2.deletedScopeIds, [roomId]);

    assert.equal(control.scopeHistoryCalls, 0);
    assert.equal(control.listScopeStatesCalls, 0);
    assert.equal(bystanderSawFrame, false, 'scope directory updates must never broadcast to bystanders');

    await scopeStream.return();
    await primaryStream.return();
  } finally {
    bystander?.close();
    client?.close();
    await link?.close();
    await relay.close();
    await control.close();
    await scopeLive.close();
    log.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Rolling upgrade matrix (old Relay, old Host, old Client, old local server)
// ============================================================================

test('rolling upgrade: new Client + old strict Relay + new Host fails fast locally and keeps summary fallback + primary live working', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-scope-old-relay-'));
  const hostInfo = createHostWithBots(root, 'host', ['Alpha', 'Beta']);
  const clientDeviceId = 'client-new-old-relay';
  const hostToken = makeToken();
  const clientToken = makeToken();
  const controlToken = makeToken();

  const log = openMessageLog({ dataRoot: hostInfo.dir });
  const scopeLive = createScopeLive({
    host: { deviceId: hostInfo.deviceId, dataRoot: hostInfo.dir },
    runMessageOperation: (fn) => Promise.resolve(fn(log)),
  });
  const room = log.createScope({
    requestId: randomUUID(),
    kind: 'room',
    title: 'Fallback Room',
    members: [
      { deviceId: hostInfo.deviceId, botId: hostInfo.bots[0].botId },
      { deviceId: hostInfo.deviceId, botId: hostInfo.bots[1].botId },
    ],
  });
  log.publish({
    messageId: randomUUID(),
    scopeId: room.scope.scopeId,
    author: { kind: 'user' },
    category: 'public',
    text: 'hello over legacy relay',
  });

  const control = await startScopeControlServer({
    deviceId: hostInfo.deviceId,
    token: controlToken,
    defaultWorkspace: hostInfo.dir,
    botId: hostInfo.bots[0].botId,
    log,
    scopeLive,
  });
  const legacyRelay = await startLegacyStrictRelay({
    devices: new Map([[hostInfo.deviceId, hostToken], [clientDeviceId, clientToken]]),
  });
  let link = null;
  let client = null;
  try {
    link = await openDeviceLink({
      dataRoot: hostInfo.dir,
      url: legacyRelay.url,
      token: hostToken,
      control: { url: control.url, token: controlToken },
    });
    await waitForOnline(link);

    client = await openRemoteControl({ deviceId: clientDeviceId, url: legacyRelay.url, token: clientToken });

    // Local fast-fail without sending unknown scopes target to old strict Relay.
    // CONTROL_UNAVAILABLE is classified as peer-offline (NOT legacy unsupported fallback).
    assert.throws(
      () => client.live(hostInfo.deviceId, { kind: 'scopes', scopeKind: 'room' }),
      (err) => err?.code === 'CONTROL_UNAVAILABLE'
        && err?.outcome === 'not-sent'
        && !isScopeDirectoryUnsupportedError(err)
        && isScopePeerOfflineError(err),
    );
    assert.equal(legacyRelay.badFrameCloses, 0);

    // Fallback listScopeStates still carries bounded summary from new Host so UI skips per-room scopeHistory.
    const page = await client.call(hostInfo.deviceId, 'listScopeStates', { limit: 50 });
    assert.equal(page.items.length, 1);
    assert.equal(hasScopeSummary(page.items[0]), true);
    assert.equal(page.items[0].summary.lastPreview, 'hello over legacy relay');
    assert.equal(control.scopeHistoryCalls, 0);

    // Primary live continues cleanly over the old strict Relay.
    const primaryStream = client.live(hostInfo.deviceId, { kind: 'primary', botId: hostInfo.bots[0].botId });
    const snap = (await primaryStream.next()).value;
    assert.equal(snap.type, 'snapshot');
    assert.equal(legacyRelay.badFrameCloses, 0);
    await primaryStream.return();
  } finally {
    client?.close();
    await link?.close();
    await legacyRelay.close();
    await control.close();
    await scopeLive.close();
    log.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('rolling upgrade: new Client + new Relay + old Host rejects scopes live cleanly without disturbing old Host', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-scope-old-host-'));
  const relayDir = join(root, 'relay');
  mkdirSync(relayDir, { recursive: true });
  const oldHostId = 'host-old-scope';
  const clientDeviceId = 'client-new-old-host';
  const oldHostToken = makeToken();
  const clientToken = makeToken();

  const reg = openRelayRegistry({ dataRoot: relayDir });
  reg.register({ deviceId: oldHostId, token: oldHostToken });
  reg.register({ deviceId: clientDeviceId, token: clientToken });
  reg.close();

  const relay = await openRelayServer({ dataRoot: relayDir, port: 0, listenHost: '127.0.0.1' });
  let oldHost = null;
  let client = null;
  try {
    oldHost = await connectRawLegacyPeer({
      url: relay.url,
      hello: {
        type: 'hello',
        protocolVersion: 1,
        deviceId: oldHostId,
        token: oldHostToken,
        role: 'host',
        controlProtocol: 2,
        scopeProtocol: 1,
      },
    });
    assert.equal(oldHost.upgradeHeaders?.[LIVE_EXTENSIONS_HEADER], undefined);

    client = await openRemoteControl({ deviceId: clientDeviceId, url: relay.url, token: clientToken });

    // Relay refuses scopes live locally for old Host without forwarding live-request.
    await assert.rejects(
      client.live(oldHostId, { kind: 'scopes', scopeKind: 'room' }).next(),
      (err) => err?.code === 'CONTROL_UNAVAILABLE'
        && !isScopeDirectoryUnsupportedError(err)
        && isScopePeerOfflineError(err),
    );

    // Old Host stays connected and immediately receives a normal primary live-request.
    const primaryStream = client.live(oldHostId, { kind: 'primary', botId: 'bot-legacy' });
    const req = await oldHost.nextFrame();
    assert.equal(req.type, 'live-request');
    assert.deepEqual(req.target, { kind: 'primary', botId: 'bot-legacy' });
    oldHost.sendRaw({
      type: 'live-frame',
      routeId: req.routeId,
      frame: {
        type: 'snapshot',
        botId: 'bot-legacy',
        conversationId: 'conv-old-1',
        sequence: 1,
        state: minimalPrimaryState(),
      },
    });
    const first = (await primaryStream.next()).value;
    assert.equal(first.type, 'snapshot');
    await primaryStream.return();
  } finally {
    oldHost?.close();
    client?.close();
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('rolling upgrade: old Client + new Relay + new Host blocks forged scopes live and old local control server triggers fallback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-scope-old-client-'));
  const relayDir = join(root, 'relay');
  mkdirSync(relayDir, { recursive: true });
  const hostInfo = createHostWithBots(root, 'host', ['Alpha', 'Beta']);
  const oldClientId = 'client-old-scope';
  const hostToken = makeToken();
  const oldClientToken = makeToken();
  const controlToken = makeToken();

  const reg = openRelayRegistry({ dataRoot: relayDir });
  reg.register({ deviceId: hostInfo.deviceId, token: hostToken });
  reg.register({ deviceId: oldClientId, token: oldClientToken });
  reg.close();

  const log = openMessageLog({ dataRoot: hostInfo.dir });
  const scopeLive = createScopeLive({
    host: { deviceId: hostInfo.deviceId, dataRoot: hostInfo.dir },
    runMessageOperation: (fn) => Promise.resolve(fn(log)),
  });
  const control = await startScopeControlServer({
    deviceId: hostInfo.deviceId,
    token: controlToken,
    defaultWorkspace: hostInfo.dir,
    botId: hostInfo.bots[0].botId,
    log,
    scopeLive,
  });
  const relay = await openRelayServer({ dataRoot: relayDir, port: 0, listenHost: '127.0.0.1' });

  // Simulate an old local control server that lacks /v1/scopes/live (falls into /v1/scopes/:scopeKey -> 400 INVALID_ARGUMENT).
  const oldLocalToken = makeToken();
  const oldLocalServer = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${oldLocalToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'unauthorized' } }));
      return;
    }
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'INVALID_ARGUMENT', message: 'scope path segment must start with ~' } }));
  });
  await new Promise((resolve) => oldLocalServer.listen(0, '127.0.0.1', resolve));
  const oldLocalUrl = `http://127.0.0.1:${oldLocalServer.address().port}/`;

  let link = null;
  let oldClient = null;
  try {
    link = await openDeviceLink({
      dataRoot: hostInfo.dir,
      url: relay.url,
      token: hostToken,
      control: { url: control.url, token: controlToken },
    });
    await waitForOnline(link);

    oldClient = await connectRawLegacyPeer({
      url: relay.url,
      hello: { type: 'hello', protocolVersion: 1, deviceId: oldClientId, token: oldClientToken, role: 'client', controlProtocol: 2 },
    });
    assert.equal(oldClient.upgradeHeaders?.[LIVE_EXTENSIONS_HEADER], undefined);

    // Normal primary live works for old Client.
    oldClient.sendRaw({
      type: 'live-open',
      watchId: 'w-old-primary',
      targetDeviceId: hostInfo.deviceId,
      target: { kind: 'primary', botId: hostInfo.bots[0].botId },
    });
    const first = await oldClient.nextFrame();
    assert.equal(first.type, 'live-frame');
    assert.equal(first.frame.type, 'snapshot');

    // Forged unnegotiated scopes target closes old Client with BAD_FRAME; Host remains online.
    oldClient.sendRaw({
      type: 'live-open',
      watchId: 'w-old-forged-scopes',
      targetDeviceId: hostInfo.deviceId,
      target: { kind: 'scopes', scopeKind: 'room' },
    });
    const closeCode = await oldClient.waitClose();
    assert.equal(closeCode, RELAY_CLOSE.BAD_FRAME);
    assert.equal(link.getStatus().phase, 'online');

    // Old local control server returns INVALID_ARGUMENT on /v1/scopes/live -> classified as unsupported fallback.
    const localClient = createControlClient({ url: oldLocalUrl, token: oldLocalToken });
    await assert.rejects(
      async () => {
        for await (const _frame of localClient.scopesLive({ scopeKind: 'room' })) {
          // unreachable
        }
      },
      (err) => err?.code === 'INVALID_ARGUMENT' && isScopeDirectoryUnsupportedError(err),
    );
  } finally {
    oldClient?.close();
    await link?.close();
    await relay.close();
    await control.close();
    await new Promise((resolve) => {
      oldLocalServer.close(resolve);
      oldLocalServer.closeAllConnections?.();
    });
    await scopeLive.close();
    log.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. Detail tailCursor convergence & directory / offline-deletion merge
// ============================================================================

test('ScopeDetail tailCursor state machine converges across empty room, metadata-only, mid-read race, reconnect, rewind, invalid cursor, deletion, revocation, and fallback', () => {
  const DEV = 'dev-a';
  const SCOPE = 'scope-1';
  const cursor = (afterLocalId, deviceId = DEV, key = SCOPE) => ({
    deviceId,
    kind: 'history',
    key,
    afterLocalId,
  });
  const summary = (lastLocalId) => (
    lastLocalId === 0
      ? emptyScopeSummary()
      : {
          lastLocalId,
          lastMessageId: `m-${lastLocalId}`,
          lastActivityAt: '2026-06-01T12:00:00.000Z',
          lastPreview: `msg ${lastLocalId}`,
          previewTruncated: false,
        }
  );

  // Device + scope binding check for tailCursor.
  assert.equal(isBoundScopeTailCursor(cursor(5), DEV, SCOPE), true);
  assert.equal(isBoundScopeTailCursor(cursor(5, 'other-dev', SCOPE), DEV, SCOPE), false);
  assert.equal(isBoundScopeTailCursor(cursor(5, DEV, 'other-scope'), DEV, SCOPE), false);
  assert.equal(isBoundScopeTailCursor({ deviceId: DEV, kind: 'history-before', key: SCOPE, beforeLocalId: 5 }, DEV, SCOPE), false);
  assert.equal(isBoundScopeTailCursor(null, DEV, SCOPE), false);

  // Empty room initial load -> loaded=true, tailCursor=null -> first message triggers poll_new!
  let state = createScopeDetailSyncState(DEV, SCOPE, 1);
  state = onScopeDetailLiveMode(state, 'live');
  assert.equal(shouldPollScopeDetailLegacy(state), false);

  state = onScopeDetailReadStarted(state);
  let res = onScopeDetailReadFinished(state, { ok: true, tailCursor: null });
  state = res.state;
  assert.equal(res.action.type, 'noop');
  assert.equal(state.loaded, true);
  assert.equal(state.tailCursor, null);

  // First message arrives on empty room.
  res = onScopeDetailHint(state, { revision: 1, summary: summary(1) });
  state = res.state;
  assert.equal(res.action.type, 'poll_new');

  // Poll reads message 1.
  state = onScopeDetailReadStarted(state);
  res = onScopeDetailReadFinished(state, { ok: true, tailCursor: cursor(1) });
  state = res.state;
  assert.equal(res.action.type, 'noop');
  assert.equal(state.tailCursor.afterLocalId, 1);

  // Metadata-only update (revision 1 -> 2, lastLocalId still 1) -> zero body fetch!
  res = onScopeDetailHint(state, { revision: 2, summary: summary(1) });
  state = res.state;
  assert.equal(res.action.type, 'noop');
  assert.equal(state.revision, 2);

  // Reconnect snapshot with unchanged watermark -> zero body fetch!
  res = onScopeDetailHint(state, { revision: 2, summary: summary(1) });
  state = res.state;
  assert.equal(res.action.type, 'noop');

  // Mid-read notification Case A: message 3 arrives while pollNew is reading up to 2 -> follow-up poll_new!
  state = onScopeDetailReadStarted(state);
  res = onScopeDetailHint(state, { revision: 2, summary: summary(3) });
  state = res.state;
  assert.equal(res.action.type, 'noop');
  assert.equal(state.pendingCatchUp, true);

  res = onScopeDetailReadFinished(state, { ok: true, tailCursor: cursor(2) });
  state = res.state;
  assert.equal(res.action.type, 'poll_new');

  // Mid-read notification Case B: read finishes already covering observedLocalId=3 -> noop!
  state = onScopeDetailReadStarted(state);
  res = onScopeDetailReadFinished(state, { ok: true, tailCursor: cursor(3) });
  state = res.state;
  assert.equal(res.action.type, 'noop');

  // Mid-read race Case C: read sees message 4 BEFORE its live hint arrives -> no spurious reload!
  state = onScopeDetailReadStarted(state);
  res = onScopeDetailReadFinished(state, { ok: true, tailCursor: cursor(4) });
  state = res.state;
  assert.equal(res.action.type, 'noop');
  assert.equal(state.observedLocalId, 4);

  // Rewind hint (e.g. store reset to 1 while tailCursor=4) mid-read -> reload_history after finish!
  state = onScopeDetailReadStarted(state);
  res = onScopeDetailHint(state, { revision: 2, summary: summary(1) });
  state = res.state;
  assert.equal(res.action.type, 'noop');
  assert.equal(state.pendingReset, true);
  res = onScopeDetailReadFinished(state, { ok: true, tailCursor: cursor(4) });
  state = res.state;
  assert.equal(res.action.type, 'reload_history');

  // Invalid cursor error from server -> clears tailCursor and reloads history.
  state = onScopeDetailReadStarted(state);
  res = onScopeDetailReadFinished(state, { ok: false, tailCursor: null, invalidCursor: true });
  state = res.state;
  assert.equal(res.action.type, 'reload_history');
  assert.equal(state.tailCursor, null);
  assert.equal(state.loaded, false);

  // Legacy fallback vs revoked polling control.
  const fallbackState = onScopeDetailLiveMode(state, 'fallback');
  assert.equal(shouldPollScopeDetailLegacy(fallbackState), true);
  assert.equal(isScopeLiveRevokedError({ code: 'REVOKED' }), true);
  assert.equal(isScopeLiveRevokedError({ code: 'UNAUTHORIZED' }), true);
  assert.equal(isScopeLiveRevokedError({ code: 'CONTROL_UNAVAILABLE' }), false);
  const revokedState = onScopeDetailLiveMode(fallbackState, 'revoked');
  assert.equal(shouldPollScopeDetailLegacy(revokedState), false);

  // Deletion tombstone -> terminal deleted state, stops fallback polling.
  res = onScopeDetailHint(fallbackState, { deleted: true });
  assert.equal(res.action.type, 'deleted');
  assert.equal(res.state.deleted, true);
  assert.equal(shouldPollScopeDetailLegacy(res.state), false);
});

test('directory snapshot/update and multi-Host merge preserve authority metadata, fresher replica previews, and offline deletion tombstones', () => {
  const makeDirEntry = (scopeId, revision, authorityDeviceId, isAuthority, title, lastLocalId, lastActivityAt, lastPreview) => ({
    scope: {
      scopeId,
      kind: 'room',
      revision,
      ...(title ? { title } : {}),
      members: [
        { deviceId: 'host-auth', botId: 'b1' },
        { deviceId: 'host-rep', botId: 'b2' },
      ],
    },
    authorityDeviceId,
    isAuthority,
    summary: lastLocalId === 0
      ? emptyScopeSummary()
      : {
          lastLocalId,
          lastMessageId: `m-${scopeId}-${lastLocalId}`,
          lastActivityAt,
          lastPreview,
          previewTruncated: false,
        },
  });

  // Per-source snapshot/update state machine: device mismatch & sequence gap rejected,
  // vanished authoritative room in non-truncated snapshot promoted to deletedScopeIds.
  let src = createSourceDirectoryState('host-auth');
  const badDev = applyScopeDirectorySnapshot(src, {
    type: 'scope-snapshot',
    deviceId: 'host-wrong',
    sequence: 1,
    items: [],
    deletedScopeIds: [],
    truncated: false,
  });
  assert.equal(badDev.ok, false);

  const e1 = makeDirEntry('room-A', 1, 'host-auth', true, 'Old Title', 1, '2026-06-01T10:00:00.000Z', 'hello A');
  const e2 = makeDirEntry('room-B', 1, 'host-auth', true, 'Keep B', 1, '2026-06-01T10:05:00.000Z', 'hello B');
  const snap1 = applyScopeDirectorySnapshot(src, {
    type: 'scope-snapshot',
    deviceId: 'host-auth',
    sequence: 1,
    items: [e1, e2],
    deletedScopeIds: [],
    truncated: false,
  });
  assert.equal(snap1.ok, true);
  src = snap1.next;

  const gap = applyScopeDirectoryUpdate(src, {
    type: 'scope-update',
    deviceId: 'host-auth',
    sequence: 3,
    baseSequence: 2,
    upsert: [],
    removedScopeIds: [],
    deletedScopeIds: [],
  });
  assert.equal(gap.ok, false);
  assert.equal(gap.reason, 'sequence_gap');

  // Reconnect snapshot where authoritative room-A was deleted offline (even if tombstone list capped).
  const snap2 = applyScopeDirectorySnapshot(src, {
    type: 'scope-snapshot',
    deviceId: 'host-auth',
    sequence: 5,
    items: [e2],
    deletedScopeIds: [],
    truncated: false,
  });
  assert.equal(snap2.ok, true);
  assert.deepEqual(snap2.addedDeletedIds, ['room-A']);
  assert.equal(snap2.next.deletedScopeIds.has('room-A'), true);

  // Multi-Host merge:
  // - room-A: deleted on authority (in deletedScopeIds), still active on offline replica -> suppressed!
  // - room-B: authority has rev=2 renamed title with older activity; replica has rev=1 with fresher activity ->
  //   merged record keeps authority rev=2 title AND fresher replica preview/activity!
  const authRoomB = makeDirEntry('room-B', 2, 'host-auth', true, 'Renamed B', 1, '2026-06-01T10:05:00.000Z', 'older auth msg');
  const repRoomB = makeDirEntry('room-B', 1, 'host-auth', false, 'Keep B', 2, '2026-06-01T10:09:00.000Z', 'fresher replica msg');
  const staleRepRoomA = makeDirEntry('room-A', 1, 'host-auth', false, 'Old Title', 1, '2026-06-01T10:00:00.000Z', 'stale room A');

  const merged = mergeScopeDirectoryRecords(
    [
      {
        scope: scopeInfoFromDirectoryEntry(staleRepRoomA),
        lastPreview: staleRepRoomA.summary.lastPreview,
        lastActivityAt: staleRepRoomA.summary.lastActivityAt,
        online: false,
      },
      {
        scope: scopeInfoFromDirectoryEntry(authRoomB),
        lastPreview: authRoomB.summary.lastPreview,
        lastActivityAt: authRoomB.summary.lastActivityAt,
        online: true,
      },
      {
        scope: scopeInfoFromDirectoryEntry(repRoomB),
        lastPreview: repRoomB.summary.lastPreview,
        lastActivityAt: repRoomB.summary.lastActivityAt,
        online: false,
      },
    ],
    snap2.next.deletedScopeIds,
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0].scope.scope.scopeId, 'room-B');
  assert.equal(merged[0].scope.scope.revision, 2);
  assert.equal(merged[0].scope.scope.title, 'Renamed B');
  assert.equal(merged[0].scope.isAuthority, true);
  assert.equal(merged[0].lastPreview, 'fresher replica msg');
  assert.equal(merged[0].lastMessageId, repRoomB.summary.lastMessageId);
  assert.equal(merged[0].scope.summary.lastLocalId, authRoomB.summary.lastLocalId);
  assert.equal(merged[0].lastActivityAt, '2026-06-01T10:09:00.000Z');
});

// ============================================================================
// 7. Real openRuntime & openControlServer lifecycle / isolation regressions
// ============================================================================

function minimalCenterRuntime() {
  return {
    snapshot: { protocol: 1 },
    centerUrl: 'https://center.example.test',
    installer: {},
    getClient: () => ({
      providerAuth: async () => ({ auth: { apiKey: 'fixture' }, source: 'center' }),
    }),
  };
}

test('real openRuntime isolates per-runtime scopeLive producers, emits snapshot + write updates, and closes watches cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-real-runtime-scope-live-'));
  let runtimeA = null;
  let runtimeB = null;
  try {
    const hostA = createHostWithBots(root, 'host-a', ['A1', 'A2']);
    const hostB = createHostWithBots(root, 'host-b', ['B1', 'B2']);

    runtimeA = await openRuntime({
      dataRoot: hostA.dir,
      nativeBridge: async () => ({}),
      centerRuntime: minimalCenterRuntime(),
    });
    runtimeB = await openRuntime({
      dataRoot: hostB.dir,
      nativeBridge: async () => ({}),
      centerRuntime: minimalCenterRuntime(),
    });

    await runtimeA.applyCenterSnapshot({
      protocol: 1,
      deviceId: hostA.deviceId,
      revision: 1,
      providers: [],
      models: {},
      bots: [],
    });
    await runtimeA.restoreTurns();
    await runtimeA.setCenterOnline(true);

    await runtimeB.applyCenterSnapshot({
      protocol: 1,
      deviceId: hostB.deviceId,
      revision: 1,
      providers: [],
      models: {},
      bots: [],
    });
    await runtimeB.restoreTurns();
    await runtimeB.setCenterOnline(true);

    const watchA = await runtimeA.watchScopes({ scopeKind: 'room' });
    const watchB = await runtimeB.watchScopes({ scopeKind: 'room' });
    const collectorA = makeWatchCollector(watchA);
    const collectorB = makeWatchCollector(watchB);

    const snapA = await collectorA.next();
    assert.equal(snapA.type, 'scope-snapshot');
    assert.equal(snapA.deviceId, hostA.deviceId);
    assert.equal(snapA.scopeKind, 'room');
    assert.equal(snapA.sequence, 0);
    assert.deepEqual(snapA.items, []);

    const snapB = await collectorB.next();
    assert.equal(snapB.type, 'scope-snapshot');
    assert.equal(snapB.deviceId, hostB.deviceId);
    assert.equal(snapB.scopeKind, 'room');
    assert.equal(snapB.sequence, 0);
    assert.deepEqual(snapB.items, []);

    const createdA = await runtimeA.createScope({
      requestId: randomUUID(),
      kind: 'room',
      title: 'Real Runtime Room',
      members: [
        { deviceId: hostA.deviceId, botId: hostA.bots[0].botId },
        { deviceId: hostA.deviceId, botId: hostA.bots[1].botId },
      ],
    });
    const updCreateA = await collectorA.next();
    assert.equal(updCreateA.type, 'scope-update');
    assert.equal(updCreateA.baseSequence, 0);
    assert.equal(updCreateA.sequence, 1);
    assert.equal(updCreateA.upsert.length, 1);
    assert.equal(updCreateA.upsert[0].scope.scopeId, createdA.scope.scopeId);
    assert.equal(updCreateA.upsert[0].summary.lastLocalId, 0);

    const pubA = await runtimeA.publishUserMessage(createdA.scope.scopeId, {
      messageId: randomUUID(),
      text: 'real runtime write ' + 'W'.repeat(1024),
    });
    const updPubA = await collectorA.next();
    assert.equal(updPubA.type, 'scope-update');
    assert.equal(updPubA.baseSequence, 1);
    assert.equal(updPubA.sequence, 2);
    assert.equal(updPubA.upsert[0].summary.lastLocalId, pubA.localId);
    assert.equal(updPubA.upsert[0].summary.previewTruncated, true);
    assert.equal(updPubA.upsert[0].summary.lastPreview.length, MAX_SCOPE_PREVIEW_CHARS);

    // No cross-Host producer sharing: writes on runtimeA must not emit on runtimeB.
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(collectorB.frames.length, 0);

    // Closing runtimeA cleanly shuts down watchA without disturbing runtimeB.
    await runtimeA.close();
    runtimeA = null;
    const closedA = await watchA.closed;
    assert.equal(closedA.reason, 'session_closed');

    const createdB = await runtimeB.createScope({
      requestId: randomUUID(),
      kind: 'room',
      title: 'Host B Room',
      members: [
        { deviceId: hostB.deviceId, botId: hostB.bots[0].botId },
        { deviceId: hostB.deviceId, botId: hostB.bots[1].botId },
      ],
    });
    const updCreateB = await collectorB.next();
    assert.equal(updCreateB.type, 'scope-update');
    assert.equal(updCreateB.upsert[0].scope.scopeId, createdB.scope.scopeId);

    await runtimeB.close();
    runtimeB = null;
    const closedB = await watchB.closed;
    assert.equal(closedB.reason, 'session_closed');
  } finally {
    await runtimeA?.close().catch(() => {});
    await runtimeB?.close().catch(() => {});
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('serveScopesLive sends the truncated snapshot before end when the watch closes before its first frame', async () => {
  const token = makeToken();
  const snapshot = {
    type: 'scope-snapshot', deviceId: 'host-a', sequence: 7, scopeKind: 'room',
    items: [], deletedScopeIds: ['old-room'], truncated: true,
  };
  const control = await startScopeControlServer({
    token,
    scopeLive: {
      watchScopes: () => ({
        value: { deviceId: 'host-a', sequence: 7, scopeKind: 'room', scopeId: null },
        snapshotFrame: () => snapshot,
        closed: Promise.resolve({ reason: 'session_closed' }),
        start() {}, // An already closed watch delivers no callback.
        async stop() {},
      }),
    },
  });
  try {
    const response = await fetch(new URL('/v1/scopes/live?scopeKind=room', control.url), {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(await response.text(),
      `event: scope-live\ndata: ${JSON.stringify(snapshot)}\n\n` +
      'event: scope-live\ndata: {"type":"end","deviceId":"host-a","sequence":7,"scopeKind":"room","reason":"session_closed"}\n\n');
  } finally {
    await control.close();
  }
});

test('real openControlServer + createControlClient streams scopesLive snapshot, write updates, and closes cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-real-control-scope-live-'));
  const token = makeToken();
  const ac = new AbortController();
  let control = null;
  let iter = null;
  try {
    const hostInfo = createHostWithBots(root, 'host-ctrl', ['C1', 'C2']);
    control = await openControlServer({
      dataRoot: hostInfo.dir,
      token,
      port: 0,
      deferResume: true,
      nativeBridge: async () => ({}),
      centerRuntime: minimalCenterRuntime(),
    });
    await control.applyCenterSnapshot({
      protocol: 1,
      deviceId: control.deviceId,
      revision: 1,
      providers: [],
      models: {},
      bots: [],
    });
    await control.restoreTurns();
    await control.setCenterOnline(true);

    const local = createControlClient({ url: control.url, token });
    iter = local.scopesLive({ scopeKind: 'room', signal: ac.signal })[Symbol.asyncIterator]();

    const first = (await iter.next()).value;
    assert.equal(first.type, 'scope-snapshot');
    assert.equal(first.deviceId, control.deviceId);
    assert.equal(first.scopeKind, 'room');
    assert.equal(first.sequence, 0);
    assert.deepEqual(first.items, []);

    const created = await local.createScope({
      requestId: randomUUID(),
      kind: 'room',
      title: 'Control SSE Room',
      members: [
        { deviceId: control.deviceId, botId: hostInfo.bots[0].botId },
        { deviceId: control.deviceId, botId: hostInfo.bots[1].botId },
      ],
    });
    const upd1 = (await iter.next()).value;
    assert.equal(upd1.type, 'scope-update');
    assert.equal(upd1.baseSequence, 0);
    assert.equal(upd1.sequence, 1);
    assert.equal(upd1.upsert.length, 1);
    assert.equal(upd1.upsert[0].scope.scopeId, created.scope.scopeId);

    const stored = await local.publishUserMessage(created.scope.scopeId, {
      messageId: randomUUID(),
      text: 'hello over real control SSE',
    });
    const upd2 = (await iter.next()).value;
    assert.equal(upd2.type, 'scope-update');
    assert.equal(upd2.baseSequence, 1);
    assert.equal(upd2.sequence, 2);
    assert.equal(upd2.upsert[0].summary.lastLocalId, stored.localId);
    assert.equal(upd2.upsert[0].summary.lastPreview, 'hello over real control SSE');

    ac.abort();
    await iter.return().catch(() => {});
    iter = null;
    await control.close();
    control = null;
  } finally {
    ac.abort();
    await iter?.return().catch(() => {});
    await control?.close().catch(() => {});
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ============================================================================
// 8. Center collaboration write-receipt summary redaction & truncated (>200) sync
// ============================================================================

test('Center collaboration write receipts redact summary for non-member Bots (including leave_room and idempotent replays) while preserving member/OAuth behavior', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-center-write-redact-'));
  let log = null;
  try {
    const hostInfo = createHostWithBots(root, 'host-c', ['Bot1', 'Bot2', 'Bot3', 'Outsider']);
    log = openMessageLog({ dataRoot: hostInfo.dir });
    const [bot1, bot2, bot3, outsider] = hostInfo.bots;
    const deviceId = hostInfo.deviceId;

    const bridge = {
      deviceId: 'center-local',
      listDevices: () => [{ deviceId, online: true }],
      async call(_deviceId, method, params) {
        if (method === 'listScopeStates') return log.listScopeStates(params);
        if (method === 'getScopeState') return log.getScopeState(params.scopeId);
        if (method === 'createScope') return log.createScope(params.input);
        if (method === 'updateScope') return log.updateScope(params.scopeId, params.input);
        if (method === 'deleteScope') return log.deleteScope(params.scopeId, params.input);
        throw new Error(`unexpected host method: ${method}`);
      },
    };
    const handlers = createCollaborationHandlers({ bridge });
    const outsiderActor = { kind: 'bot', deviceId, botId: outsider.botId };
    const member1Actor = { kind: 'bot', deviceId, botId: bot1.botId };
    const member3Actor = { kind: 'bot', deviceId, botId: bot3.botId };
    const oauthActor = { kind: 'oauth', clientId: 'owner-client-write' };

    // 1) collaboration_create_room: non-member Bot omits summary (initial + idempotent replay after messages exist);
    //    member Bot and OAuth retain summary.
    const createReqId = randomUUID();
    const createArgs = {
      deviceId,
      requestId: createReqId,
      title: 'Delegated Room',
      members: [
        { deviceId, botId: bot1.botId },
        { deviceId, botId: bot2.botId },
      ],
    };
    const createdByOutsider = await handlers.collaboration_create_room(createArgs, outsiderActor);
    assert.equal(createdByOutsider.requestId, createReqId);
    assert.equal(createdByOutsider.scope.title, 'Delegated Room');
    assert.equal('summary' in createdByOutsider, false);

    const roomId = createdByOutsider.scope.scopeId;
    log.publish({
      messageId: randomUUID(),
      scopeId: roomId,
      author: { kind: 'user' },
      category: 'public',
      text: 'PRIVATE_ROOM_SECRET_MESSAGE',
    });

    // Idempotent replay after room already has messages must still omit summary for non-member Bot.
    const createReplay = await handlers.collaboration_create_room(createArgs, outsiderActor);
    assert.equal(createReplay.requestId, createReqId);
    assert.equal(createReplay.scope.scopeId, roomId);
    assert.equal('summary' in createReplay, false);

    const createdByMember = await handlers.collaboration_create_room(
      {
        deviceId,
        requestId: randomUUID(),
        title: 'Member Room',
        members: [
          { deviceId, botId: bot1.botId },
          { deviceId, botId: bot2.botId },
        ],
      },
      member1Actor,
    );
    assert.equal(hasScopeSummary(createdByMember), true);

    const createdByOAuth = await handlers.collaboration_create_room(
      {
        deviceId,
        requestId: randomUUID(),
        title: 'OAuth Room',
        members: [
          { deviceId, botId: bot1.botId },
          { deviceId, botId: bot2.botId },
        ],
      },
      oauthActor,
    );
    assert.equal(hasScopeSummary(createdByOAuth), true);

    // 2) collaboration_rename_room: non-member Bot omits summary (initial + replay); member/OAuth retain it.
    const renameReqId = randomUUID();
    const renameArgs = {
      deviceId,
      scopeId: roomId,
      expectedRevision: 1,
      title: 'Renamed By Outsider',
      requestId: renameReqId,
    };
    const renamedByOutsider = await handlers.collaboration_rename_room(renameArgs, outsiderActor);
    assert.equal(renamedByOutsider.requestId, renameReqId);
    assert.equal(renamedByOutsider.scope.revision, 2);
    assert.equal(renamedByOutsider.scope.title, 'Renamed By Outsider');
    assert.equal('summary' in renamedByOutsider, false);

    const renameReplay = await handlers.collaboration_rename_room(renameArgs, outsiderActor);
    assert.equal(renameReplay.requestId, renameReqId);
    assert.equal('summary' in renameReplay, false);

    const renamedByMember = await handlers.collaboration_rename_room(
      {
        deviceId,
        scopeId: roomId,
        expectedRevision: 2,
        title: 'Renamed By Member',
        requestId: randomUUID(),
      },
      member1Actor,
    );
    assert.equal(renamedByMember.scope.revision, 3);
    assert.equal(renamedByMember.summary.lastPreview, 'PRIVATE_ROOM_SECRET_MESSAGE');

    const renamedByOAuth = await handlers.collaboration_rename_room(
      {
        deviceId,
        scopeId: roomId,
        expectedRevision: 3,
        title: 'Renamed By OAuth',
        requestId: randomUUID(),
      },
      oauthActor,
    );
    assert.equal(renamedByOAuth.scope.revision, 4);
    assert.equal(renamedByOAuth.summary.lastPreview, 'PRIVATE_ROOM_SECRET_MESSAGE');

    // 3) collaboration_update_room_members: evaluated on RETURNED membership state.
    const addBot3ReqId = randomUUID();
    const addBot3Args = {
      deviceId,
      scopeId: roomId,
      expectedRevision: 4,
      members: [
        { deviceId, botId: bot1.botId },
        { deviceId, botId: bot2.botId },
        { deviceId, botId: bot3.botId },
      ],
      requestId: addBot3ReqId,
    };
    const updatedByOutsider = await handlers.collaboration_update_room_members(addBot3Args, outsiderActor);
    assert.equal(updatedByOutsider.requestId, addBot3ReqId);
    assert.equal(updatedByOutsider.scope.revision, 5);
    assert.equal('summary' in updatedByOutsider, false);

    const updateReplay = await handlers.collaboration_update_room_members(addBot3Args, outsiderActor);
    assert.equal(updateReplay.requestId, addBot3ReqId);
    assert.equal('summary' in updateReplay, false);

    // Outsider adds itself -> returned state includes outsider -> summary retained.
    const addedSelf = await handlers.collaboration_update_room_members(
      {
        deviceId,
        scopeId: roomId,
        expectedRevision: 5,
        members: [
          { deviceId, botId: bot1.botId },
          { deviceId, botId: bot2.botId },
          { deviceId, botId: bot3.botId },
          { deviceId, botId: outsider.botId },
        ],
        requestId: randomUUID(),
      },
      outsiderActor,
    );
    assert.equal(addedSelf.scope.revision, 6);
    assert.equal(addedSelf.summary.lastPreview, 'PRIVATE_ROOM_SECRET_MESSAGE');

    // Outsider removes itself -> returned state excludes outsider -> summary redacted.
    const removedSelf = await handlers.collaboration_update_room_members(
      {
        deviceId,
        scopeId: roomId,
        expectedRevision: 6,
        members: [
          { deviceId, botId: bot1.botId },
          { deviceId, botId: bot2.botId },
          { deviceId, botId: bot3.botId },
        ],
        requestId: randomUUID(),
      },
      outsiderActor,
    );
    assert.equal(removedSelf.scope.revision, 7);
    assert.equal('summary' in removedSelf, false);

    // 4) collaboration_leave_room: leaving Bot is no longer a member in returned state -> summary omitted (initial + replay),
    //    while leftMember and requestId are preserved; OAuth retains summary.
    const leaveReqId = randomUUID();
    const leaveArgs = {
      deviceId,
      scopeId: roomId,
      expectedRevision: 7,
      requestId: leaveReqId,
    };
    const leftReceipt = await handlers.collaboration_leave_room(leaveArgs, member3Actor);
    assert.equal(leftReceipt.requestId, leaveReqId);
    assert.deepEqual(leftReceipt.leftMember, { deviceId, botId: bot3.botId });
    assert.equal(leftReceipt.scope.revision, 8);
    assert.equal('summary' in leftReceipt, false);

    const leaveReplay = await handlers.collaboration_leave_room(leaveArgs, member3Actor);
    assert.equal(leaveReplay.requestId, leaveReqId);
    assert.deepEqual(leaveReplay.leftMember, { deviceId, botId: bot3.botId });
    assert.equal('summary' in leaveReplay, false);

    // Re-add bot3 via OAuth, then have OAuth remove bot3 via leave_room -> OAuth retains summary.
    await handlers.collaboration_update_room_members(
      {
        deviceId,
        scopeId: roomId,
        expectedRevision: 8,
        members: [
          { deviceId, botId: bot1.botId },
          { deviceId, botId: bot2.botId },
          { deviceId, botId: bot3.botId },
        ],
        requestId: randomUUID(),
      },
      oauthActor,
    );
    const oauthLeave = await handlers.collaboration_leave_room(
      {
        deviceId,
        scopeId: roomId,
        expectedRevision: 9,
        member: { deviceId, botId: bot3.botId },
        requestId: randomUUID(),
      },
      oauthActor,
    );
    assert.deepEqual(oauthLeave.leftMember, { deviceId, botId: bot3.botId });
    assert.equal(oauthLeave.summary.lastPreview, 'PRIVATE_ROOM_SECRET_MESSAGE');

    // 5) collaboration_delete_room: non-member Bot omits summary (initial + replay); member and OAuth keep it.
    const deleteReqId = randomUUID();
    const deleteArgs = {
      deviceId,
      scopeId: roomId,
      expectedRevision: 10,
      requestId: deleteReqId,
    };
    const deletedByOutsider = await handlers.collaboration_delete_room(deleteArgs, outsiderActor);
    assert.equal(deletedByOutsider.requestId, deleteReqId);
    assert.ok(deletedByOutsider.scope.deletedAt);
    assert.equal('summary' in deletedByOutsider, false);

    const deleteReplay = await handlers.collaboration_delete_room(deleteArgs, outsiderActor);
    assert.equal(deleteReplay.requestId, deleteReqId);
    assert.equal('summary' in deleteReplay, false);

    const deletedByMember = await handlers.collaboration_delete_room(
      {
        deviceId,
        scopeId: createdByMember.scope.scopeId,
        expectedRevision: 1,
        requestId: randomUUID(),
      },
      member1Actor,
    );
    assert.deepEqual(deletedByMember.summary, emptyScopeSummary());

    const deletedByOAuth = await handlers.collaboration_delete_room(
      {
        deviceId,
        scopeId: createdByOAuth.scope.scopeId,
        expectedRevision: 1,
        requestId: randomUUID(),
      },
      oauthActor,
    );
    assert.deepEqual(deletedByOAuth.summary, emptyScopeSummary());
  } finally {
    log?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('truncated (>200 rooms) scope live emits body-free invalidation on out-of-window changes, stays silent on idle/unrelated writes, and settles on shrink', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-scope-truncated-live-'));
  let logA = null;
  let logA2 = null;
  let scopeLive = null;
  try {
    const hostA = createHostWithBots(root, 'host-a', ['A1', 'A2']);
    const hostB = createHostWithBots(root, 'host-b', ['B1']);
    logA = openMessageLog({ dataRoot: hostA.dir });
    logA2 = openMessageLog({ dataRoot: hostA.dir });

    const createdIds = [];
    for (let i = 0; i < 205; i += 1) {
      const created = logA.createScope({
        requestId: `req-trunc-${i}`,
        kind: 'room',
        title: `Room ${i}`,
        members: [
          { deviceId: hostA.deviceId, botId: hostA.bots[0].botId },
          { deviceId: hostB.deviceId, botId: hostB.bots[0].botId },
        ],
      });
      createdIds.push(created.scope.scopeId);
    }
    createdIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const inWindowId = createdIds[0];
    const outWindowMsgId = createdIds[204];
    const outWindowRenameId = createdIds[203];
    const outWindowDeleteId = createdIds[202];
    const remainingExtraIds = [createdIds[200], createdIds[201], outWindowRenameId, outWindowMsgId];

    scopeLive = createScopeLive({
      host: { deviceId: hostA.deviceId, dataRoot: hostA.dir },
      runMessageOperation: (fn) => Promise.resolve(fn(logA)),
    });
    const roomWatch = await scopeLive.watchScopes({ scopeKind: 'room' });
    const collector = makeWatchCollector(roomWatch);

    const initial = await collector.next();
    assert.equal(initial.type, 'scope-snapshot');
    assert.equal(initial.sequence, 0);
    assert.equal(initial.truncated, true);
    assert.equal(initial.items.length, 200);
    assert.equal(initial.items.some((item) => item.scope.scopeId === outWindowMsgId), false);

    // Unrelated SQLite writes (DM creation/message + scope delivery ACK on a second connection
    // that bumps PRAGMA data_version) must emit ZERO frames even across the 500ms data_version tick.
    const dm = logA2.createScope({
      requestId: randomUUID(),
      kind: 'dm',
      members: [
        { deviceId: hostA.deviceId, botId: hostA.bots[0].botId },
        { deviceId: hostA.deviceId, botId: hostA.bots[1].botId },
      ],
    });
    logA2.publish({
      messageId: randomUUID(),
      scopeId: dm.scope.scopeId,
      author: { kind: 'bot', botId: hostA.bots[0].botId },
      category: 'request',
      text: 'dm unrelated to room directory',
    });
    const offer = logA2.scopeOffers({ limit: 1 }).items[0];
    assert.ok(offer);
    logA2.acknowledgeScope(
      { deviceId: offer.targetDeviceId },
      {
        scopeId: offer.record.scope.scopeId,
        revision: offer.record.scope.revision,
        digest: offer.digest,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 650));
    assert.equal(collector.frames.length, 0);

    // Out-of-window (#205) 40 KB message emits tiny body-free invalidation with truncated: true.
    const outMsg = logA.publish({
      messageId: randomUUID(),
      scopeId: outWindowMsgId,
      author: { kind: 'user' },
      category: 'public',
      text: 'OUT_WINDOW_40KB ' + 'Q'.repeat(42_000) + ' END_SECRET',
    });
    const fOutMsg = await collector.next();
    assert.equal(fOutMsg.type, 'scope-update');
    assert.equal(fOutMsg.baseSequence, 0);
    assert.equal(fOutMsg.sequence, 1);
    assert.equal(fOutMsg.truncated, true);
    assert.deepEqual(fOutMsg.upsert, []);
    assert.deepEqual(fOutMsg.removedScopeIds, []);
    assert.deepEqual(fOutMsg.deletedScopeIds, []);
    assert.ok(Buffer.byteLength(JSON.stringify(fOutMsg), 'utf8') < 512);

    // Paginated listScopeStates catch-up retrieves all 205 rooms with bounded summary (zero scopeHistory needed).
    const allRooms = [];
    let cursor = null;
    do {
      const page = logA.listScopeStates({ limit: 100, cursor });
      for (const item of page.items) {
        if (item.scope.kind === 'room') allRooms.push(item);
      }
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(allRooms.length, 205);
    assert.equal(allRooms.every((item) => hasScopeSummary(item)), true);
    const outRoomState = allRooms.find((item) => item.scope.scopeId === outWindowMsgId);
    assert.equal(outRoomState.summary.lastLocalId, outMsg.localId);
    assert.equal(outRoomState.summary.previewTruncated, true);
    assert.equal(outRoomState.summary.lastPreview.includes('END_SECRET'), false);

    // Out-of-window (#204) rename emits body-free invalidation with truncated: true.
    logA.updateScope(outWindowRenameId, {
      requestId: randomUUID(),
      expectedRevision: 1,
      title: 'Renamed Beyond 200',
    });
    const fOutRename = await collector.next();
    assert.equal(fOutRename.type, 'scope-update');
    assert.equal(fOutRename.baseSequence, 1);
    assert.equal(fOutRename.sequence, 2);
    assert.equal(fOutRename.truncated, true);
    assert.deepEqual(fOutRename.upsert, []);

    // In-window (#1) message emits direct upsert while keeping truncated: true.
    logA.publish({
      messageId: randomUUID(),
      scopeId: inWindowId,
      author: { kind: 'user' },
      category: 'public',
      text: 'in-window update',
    });
    const fInMsg = await collector.next();
    assert.equal(fInMsg.type, 'scope-update');
    assert.equal(fInMsg.baseSequence, 2);
    assert.equal(fInMsg.sequence, 3);
    assert.equal(fInMsg.truncated, true);
    assert.equal(fInMsg.upsert.length, 1);
    assert.equal(fInMsg.upsert[0].scope.scopeId, inWindowId);
    assert.equal(fInMsg.upsert[0].summary.lastPreview, 'in-window update');

    // Out-of-window (#203) delete emits deletedScopeIds with truncated: true (still 204 rooms).
    logA.deleteScope(outWindowDeleteId, {
      requestId: randomUUID(),
      expectedRevision: 1,
    });
    const fOutDel = await collector.next();
    assert.equal(fOutDel.type, 'scope-update');
    assert.equal(fOutDel.truncated, true);
    assert.deepEqual(fOutDel.deletedScopeIds, [outWindowDeleteId]);

    // Deleting 4 more rooms shrinks 204 -> 200 and transitions truncated: true -> false.
    let lastShrinkFrame = null;
    for (const sid of remainingExtraIds) {
      const expectedRevision = sid === outWindowRenameId ? 2 : 1;
      logA.deleteScope(sid, { requestId: randomUUID(), expectedRevision });
      lastShrinkFrame = await collector.next();
    }
    assert.equal(lastShrinkFrame.type, 'scope-update');
    assert.equal(lastShrinkFrame.truncated, false);

    // Idle after shrinking must emit zero frames.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(collector.frames.length, 0);

    await roomWatch.stop();
  } finally {
    await scopeLive?.close();
    logA?.close();
    logA2?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('frontend truncated directory overlay and single-flight catch-up keep extra (>200) rooms across updates, discard stale races, and recover on retry', () => {
  const makeEntry = (idx, overrides = {}) => {
    const scopeId = `room-${String(idx).padStart(3, '0')}`;
    const lastLocalId = overrides.lastLocalId ?? 0;
    return {
      scope: {
        scopeId,
        kind: 'room',
        revision: overrides.revision ?? 1,
        title: overrides.title ?? `Room ${idx}`,
        members: [
          { deviceId: 'host-big', botId: 'b1' },
          { deviceId: 'host-big', botId: 'b2' },
        ],
      },
      authorityDeviceId: 'host-big',
      isAuthority: true,
      summary: lastLocalId === 0
        ? emptyScopeSummary()
        : {
            lastLocalId,
            lastMessageId: `m-${scopeId}-${lastLocalId}`,
            lastActivityAt: overrides.lastActivityAt ?? '2026-06-01T12:00:00.000Z',
            lastPreview: overrides.lastPreview ?? `preview ${idx}`,
            previewTruncated: false,
          },
    };
  };
  const toItem = (entry) => ({
    scope: scopeInfoFromDirectoryEntry(entry),
    lastPreview: entry.summary.lastPreview,
    lastActivityAt: entry.summary.lastActivityAt,
  });

  // 1) Initial >200 snapshot renders first 200 rooms immediately and starts single-flight catch-up v1.
  const first200 = Array.from({ length: 200 }, (_, i) => makeEntry(i + 1));
  const extra5 = Array.from({ length: 5 }, (_, i) => makeEntry(201 + i));
  const snapFrame = {
    type: 'scope-snapshot',
    deviceId: 'host-big',
    scopeKind: 'room',
    sequence: 0,
    items: first200,
    deletedScopeIds: [],
    truncated: true,
  };
  let items = applyTruncatedDirectoryFrameToItems([], snapFrame, {
    kind: 'room',
    deletedScopeIds: new Set(),
    toItem,
  });
  assert.equal(items.length, 200);

  let catchUp = createTruncatedCatchUpState();
  let dirty = onTruncatedSourceDirty(catchUp);
  catchUp = dirty.state;
  assert.equal(dirty.startFetch, true);
  assert.equal(dirty.fetchVersion, 1);

  // Full paginated listScopeStates returns all 205 rooms.
  let settled = onTruncatedCatchUpFinished(catchUp, {
    fetchedVersion: 1,
    ok: true,
    stillTruncated: true,
  });
  catchUp = settled.state;
  assert.equal(settled.action, 'idle');
  assert.equal(settled.applyItems, true);
  items = [...first200, ...extra5].map(toItem);
  assert.equal(items.length, 205);

  // 2) In-window scope-update updates room-001 in-place and MUST NOT drop rooms 201..205.
  const inWindowUpdate = {
    type: 'scope-update',
    deviceId: 'host-big',
    scopeKind: 'room',
    sequence: 1,
    baseSequence: 0,
    upsert: [makeEntry(1, { lastLocalId: 10, lastPreview: 'fresh in-window' })],
    removedScopeIds: [],
    deletedScopeIds: [],
    truncated: true,
  };
  items = applyTruncatedDirectoryFrameToItems(items, inWindowUpdate, {
    kind: 'room',
    deletedScopeIds: new Set(),
    toItem,
  });
  assert.equal(items.length, 205);
  assert.equal(items.find((i) => i.scope.scope.scopeId === 'room-001').lastPreview, 'fresh in-window');
  assert.equal(items.some((i) => i.scope.scope.scopeId === 'room-205'), true);

  // Start single-flight catch-up v2.
  dirty = onTruncatedSourceDirty(catchUp);
  catchUp = dirty.state;
  assert.equal(dirty.startFetch, true);
  assert.equal(dirty.fetchVersion, 2);

  // 3) Out-of-window invalidation arrives WHILE v2 is in-flight -> coalesces to v3 (no concurrent fetch),
  //    keeps all 205 items, and when stale v2 completes it is DISCARDED and immediately refetches v3!
  const outWindowUpdate = {
    type: 'scope-update',
    deviceId: 'host-big',
    scopeKind: 'room',
    sequence: 2,
    baseSequence: 1,
    upsert: [],
    removedScopeIds: [],
    deletedScopeIds: [],
    truncated: true,
  };
  items = applyTruncatedDirectoryFrameToItems(items, outWindowUpdate, {
    kind: 'room',
    deletedScopeIds: new Set(),
    toItem,
  });
  assert.equal(items.length, 205);

  dirty = onTruncatedSourceDirty(catchUp);
  catchUp = dirty.state;
  assert.equal(dirty.startFetch, false);
  assert.equal(dirty.fetchVersion, 3);

  settled = onTruncatedCatchUpFinished(catchUp, {
    fetchedVersion: 2,
    ok: true,
    stillTruncated: true,
  });
  catchUp = settled.state;
  assert.equal(settled.applyItems, false);
  assert.equal(settled.action, 'refetch');
  assert.equal(settled.fetchVersion, 3);

  // 4) Transient failure during v3 keeps existing 205 rooms and backs off cleanly, then succeeds on retry.
  settled = onTruncatedCatchUpFinished(catchUp, {
    fetchedVersion: 3,
    ok: false,
    stillTruncated: true,
    initialRetryMs: 1500,
    maxRetryMs: 15000,
  });
  catchUp = settled.state;
  assert.equal(settled.applyItems, false);
  assert.equal(settled.action, 'retry');
  assert.equal(settled.retryDelayMs, 1500);

  let retry = onTruncatedCatchUpRetryStart(catchUp);
  catchUp = retry.state;
  assert.equal(retry.startFetch, true);
  assert.equal(retry.fetchVersion, 3);

  settled = onTruncatedCatchUpFinished(catchUp, {
    fetchedVersion: 3,
    ok: false,
    stillTruncated: true,
    initialRetryMs: 1500,
    maxRetryMs: 15000,
  });
  catchUp = settled.state;
  assert.equal(settled.action, 'retry');
  assert.equal(settled.retryDelayMs, 3000);

  retry = onTruncatedCatchUpRetryStart(catchUp);
  catchUp = retry.state;
  assert.equal(retry.startFetch, true);
  settled = onTruncatedCatchUpFinished(catchUp, {
    fetchedVersion: 3,
    ok: true,
    stillTruncated: true,
  });
  catchUp = settled.state;
  assert.equal(settled.action, 'idle');
  assert.equal(settled.applyItems, true);
  assert.equal(catchUp.syncedVersion, 3);
  assert.equal(catchUp.consecutiveFailures, 0);

  // 5) Window shift (removedScopeIds) keeps shifted room-200 until pagination settles; deletedScopeIds removes room-205 immediately.
  const shiftAndDelete = {
    type: 'scope-update',
    deviceId: 'host-big',
    scopeKind: 'room',
    sequence: 3,
    baseSequence: 2,
    upsert: [makeEntry(0, { title: 'Room 000' })],
    removedScopeIds: ['room-200'],
    deletedScopeIds: ['room-205'],
    truncated: true,
  };
  items = applyTruncatedDirectoryFrameToItems(items, shiftAndDelete, {
    kind: 'room',
    deletedScopeIds: new Set(['room-205']),
    toItem,
  });
  assert.equal(items.length, 205);
  assert.equal(items.some((i) => i.scope.scope.scopeId === 'room-000'), true);
  assert.equal(items.some((i) => i.scope.scope.scopeId === 'room-200'), true);
  assert.equal(items.some((i) => i.scope.scope.scopeId === 'room-205'), false);

  // 6) If source shrinks to non-truncated while a catch-up fetch is in-flight, stale fetch is discarded cleanly.
  dirty = onTruncatedSourceDirty(catchUp);
  catchUp = dirty.state;
  settled = onTruncatedCatchUpFinished(catchUp, {
    fetchedVersion: dirty.fetchVersion,
    ok: true,
    stillTruncated: false,
  });
  assert.equal(settled.action, 'idle');
  assert.equal(settled.applyItems, false);
  assert.equal(settled.state.dirtyVersion, 0);
  assert.equal(settled.state.inFlight, false);
});

// ============================================================================
// 9. Bounded watch concurrency, jittered transient retry, sticky-error clearing
//    and CONTROL_UNAVAILABLE classification regressions
// ============================================================================

test('openScopeDirectoryWatchGroup bounds concurrent observe handshakes to 2, prioritizes local Host first, and cancels queued watches on dispose', async () => {
  assert.equal(WATCH_OPEN_CONCURRENCY, 2);

  const makeDeferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const makeSnapshotFrame = (deviceId, scopeId) => ({
    type: 'scope-snapshot',
    deviceId,
    scopeKind: 'room',
    sequence: 1,
    items: [{
      scope: {
        scopeId,
        kind: 'room',
        revision: 1,
        title: `Room on ${deviceId}`,
        members: [{ deviceId, botId: 'b1' }, { deviceId, botId: 'b2' }],
      },
      authorityDeviceId: deviceId,
      isAuthority: true,
      summary: emptyScopeSummary(),
    }],
    deletedScopeIds: [],
    truncated: false,
  });

  // 6 online hosts with local placed after remote hosts in input order.
  const specs = [
    { key: 'remote:h1', kind: 'remote', deviceId: 'h1', label: 'Remote 1' },
    { key: 'remote:h2', kind: 'remote', deviceId: 'h2', label: 'Remote 2' },
    { key: 'local:self', kind: 'local', deviceId: 'self', label: 'Local Host' },
    { key: 'remote:h3', kind: 'remote', deviceId: 'h3', label: 'Remote 3' },
    { key: 'remote:h4', kind: 'remote', deviceId: 'h4', label: 'Remote 4' },
    { key: 'remote:h5', kind: 'remote', deviceId: 'h5', label: 'Remote 5' },
  ];
  assert.deepEqual(
    prioritizeScopeWatchSources(specs.map((s) => ({ key: s.key, identity: { kind: s.kind } }))).map((s) => s.key),
    ['local:self', 'remote:h1', 'remote:h2', 'remote:h3', 'remote:h4', 'remote:h5'],
  );

  const observedOrder = [];
  const controllers = new Map();
  let inFlightHandshakes = 0;
  let maxConcurrentHandshakes = 0;
  const closedKeys = [];

  const sources = specs.map((spec) => ({
    key: spec.key,
    identity: { kind: spec.kind, targetDeviceId: spec.deviceId },
    label: spec.label,
    isConnected: () => true,
    observe(onEvent) {
      observedOrder.push(spec.key);
      inFlightHandshakes += 1;
      maxConcurrentHandshakes = Math.max(maxConcurrentHandshakes, inFlightHandshakes);
      const ready = makeDeferred();
      let settled = false;
      const markSettled = () => {
        if (!settled) {
          settled = true;
          inFlightHandshakes -= 1;
        }
      };
      const ctrl = {
        onEvent,
        resolveReady() {
          markSettled();
          ready.resolve();
        },
        emitSnapshot() {
          markSettled();
          onEvent({ frame: makeSnapshotFrame(spec.deviceId, `room-${spec.deviceId}`) });
        },
      };
      controllers.set(spec.key, ctrl);
      return {
        ready: ready.promise,
        async close() {
          markSettled();
          closedKeys.push(spec.key);
        },
      };
    },
  }));

  const states = new Map();
  const dirs = new Map();
  const settledSources = new Set();
  const appliedSnapshots = [];

  const group = openScopeDirectoryWatchGroup({
    sources,
    states,
    dirs,
    settledSources,
    onSnapshotApplied: (sk) => appliedSnapshots.push(sk),
    onUpdateApplied: () => {},
    onFallbackTriggered: () => assert.fail('unexpected fallback'),
    onStateChanged: () => {},
  });

  // Only 2 handshakes start immediately, with local Host strictly first.
  assert.deepEqual(observedOrder, ['local:self', 'remote:h1']);
  assert.equal(group.gate.inFlight, 2);
  assert.equal(group.gate.pending, 4);
  assert.equal(maxConcurrentHandshakes, 2);

  // First snapshot on local:self releases its permit immediately (before ready resolves), opening remote:h2.
  controllers.get('local:self').emitSnapshot();
  assert.deepEqual(observedOrder, ['local:self', 'remote:h1', 'remote:h2']);
  assert.equal(group.gate.inFlight, 2);
  assert.equal(group.gate.pending, 3);

  // Resolving local:self ready afterward is idempotent (must NOT double-release permit).
  controllers.get('local:self').resolveReady();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(observedOrder, ['local:self', 'remote:h1', 'remote:h2']);
  assert.equal(group.gate.inFlight, 2);
  assert.equal(group.gate.pending, 3);

  // Settling remote:h1 via ready opens remote:h3 without exceeding concurrency 2.
  controllers.get('remote:h1').resolveReady();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(observedOrder, ['local:self', 'remote:h1', 'remote:h2', 'remote:h3']);
  assert.equal(group.gate.inFlight, 2);
  assert.equal(group.gate.pending, 2);

  // Settle remaining hosts one by one and emit snapshots.
  controllers.get('remote:h2').emitSnapshot();
  controllers.get('remote:h2').resolveReady();
  controllers.get('remote:h3').resolveReady();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(observedOrder, ['local:self', 'remote:h1', 'remote:h2', 'remote:h3', 'remote:h4', 'remote:h5']);

  for (const key of ['remote:h1', 'remote:h3', 'remote:h4', 'remote:h5']) {
    controllers.get(key).emitSnapshot();
    controllers.get(key).resolveReady();
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(maxConcurrentHandshakes, 2);
  assert.equal(group.gate.inFlight, 0);
  assert.equal(group.gate.pending, 0);
  assert.equal(appliedSnapshots.length, 6);
  for (const spec of specs) {
    assert.equal(states.get(spec.key)?.status, 'live');
    assert.equal(states.get(spec.key)?.error, null);
  }
  group.dispose();
  assert.equal(closedKeys.length, 6);

  // Disposing while 4 hosts are still queued cancels them cleanly without invoking observe().
  const queuedObserved = [];
  const queuedClosed = [];
  const cancelGroup = openScopeDirectoryWatchGroup({
    sources: specs.map((spec) => ({
      key: spec.key,
      identity: { kind: spec.kind, targetDeviceId: spec.deviceId },
      label: spec.label,
      isConnected: () => true,
      observe() {
        queuedObserved.push(spec.key);
        return {
          ready: new Promise(() => {}),
          async close() {
            queuedClosed.push(spec.key);
          },
        };
      },
    })),
    states: new Map(),
    dirs: new Map(),
    settledSources: new Set(),
    onSnapshotApplied: () => {},
    onUpdateApplied: () => {},
    onFallbackTriggered: () => {},
    onStateChanged: () => {},
  });
  assert.deepEqual(queuedObserved, ['local:self', 'remote:h1']);
  assert.equal(cancelGroup.gate.pending, 4);
  cancelGroup.dispose();
  assert.deepEqual(queuedObserved, ['local:self', 'remote:h1']);
  assert.deepEqual(queuedClosed, ['local:self', 'remote:h1']);

  // Direct createWatchOpenGate smoke check for idempotent release & cancellation.
  const gate = createWatchOpenGate(2);
  const started = [];
  let releaseA;
  gate.acquire((rel) => { started.push('A'); releaseA = rel; });
  gate.acquire(() => { started.push('B'); });
  const cancelC = gate.acquire(() => { started.push('C'); });
  gate.acquire(() => { started.push('D'); });
  assert.deepEqual(started, ['A', 'B']);
  cancelC();
  releaseA();
  releaseA(); // idempotent second call
  assert.deepEqual(started, ['A', 'B', 'D']);
  gate.dispose();
});

test('transient RPC_BUSY/BUSY/TIMEOUT triggers silent jittered reconnect keeping cached rooms, clears sticky errors on peer-offline, and never misclassifies CONTROL_UNAVAILABLE as legacy fallback', async () => {
  // 1) Error classification contract: CONTROL_UNAVAILABLE is peer-offline, NOT legacy unsupported.
  assert.equal(isScopeDirectoryUnsupportedError({ code: 'CONTROL_UNAVAILABLE' }), false);
  assert.equal(isScopePeerOfflineError({ code: 'CONTROL_UNAVAILABLE' }), true);
  assert.equal(isScopePeerOfflineError({ code: 'OFFLINE' }), true);
  assert.equal(isScopePeerOfflineError({ code: 'DISCONNECTED' }), true);

  for (const unsupported of ['NOT_FOUND', 'INVALID_ARGUMENT', 'UNSUPPORTED_SCHEMA']) {
    assert.equal(isScopeDirectoryUnsupportedError({ code: unsupported }), true, unsupported);
    assert.equal(isScopePeerOfflineError({ code: unsupported }), false, unsupported);
  }
  for (const transient of ['RPC_BUSY', 'BUSY', 'TIMEOUT', 'NOT_CONNECTED', 'EVENT_STREAM_CLOSED', 'BACKPRESSURE', 'TRANSPORT_RESET']) {
    assert.equal(isScopeTransientCongestionError({ code: transient }), true, transient);
    assert.equal(isScopeDirectoryUnsupportedError({ code: transient }), false, transient);
  }

  // Full Jitter backoff bounds: [0.5 * base, 1.0 * base] capped at LIVE_RECONNECT_MAX_MS.
  assert.deepEqual(computeScopeReconnectBackoff(LIVE_RECONNECT_INITIAL_MS, () => 0), {
    delayMs: Math.round(LIVE_RECONNECT_INITIAL_MS * 0.5),
    nextBackoffMs: LIVE_RECONNECT_INITIAL_MS * 2,
  });
  assert.deepEqual(computeScopeReconnectBackoff(LIVE_RECONNECT_INITIAL_MS, () => 1), {
    delayMs: LIVE_RECONNECT_INITIAL_MS,
    nextBackoffMs: LIVE_RECONNECT_INITIAL_MS * 2,
  });
  assert.deepEqual(computeScopeReconnectBackoff(LIVE_RECONNECT_MAX_MS, () => 0.5), {
    delayMs: Math.round(LIVE_RECONNECT_MAX_MS * 0.75),
    nextBackoffMs: LIVE_RECONNECT_MAX_MS,
  });

  // 2) Live watch group: transient RPC_BUSY/BUSY/TIMEOUT, sticky-error clearing, and CONTROL_UNAVAILABLE vs INVALID_ARGUMENT.
  const timers = [];
  let nextTimerId = 1;
  const setTimeoutFn = (fn, ms) => {
    const entry = { id: nextTimerId++, fn, ms, cleared: false };
    timers.push(entry);
    return entry;
  };
  const clearTimeoutFn = (entry) => {
    if (entry) entry.cleared = true;
  };

  let onEventA = null;
  let observeCallsA = 0;
  let onEventLegacy = null;
  const fallbackSources = [];
  const states = new Map();
  const dirs = new Map();
  const settledSources = new Set();

  const onlineSources = [
    {
      key: 'remote:host-a',
      identity: { kind: 'remote', targetDeviceId: 'host-a' },
      label: 'Host A',
      isConnected: () => true,
      observe(onEvent) {
        observeCallsA += 1;
        onEventA = onEvent;
        return { ready: Promise.resolve(), close: async () => {} };
      },
    },
    {
      key: 'remote:host-legacy',
      identity: { kind: 'remote', targetDeviceId: 'host-legacy' },
      label: 'Legacy Host',
      isConnected: () => true,
      observe(onEvent) {
        onEventLegacy = onEvent;
        return { ready: Promise.resolve(), close: async () => {} };
      },
    },
  ];

  const group = openScopeDirectoryWatchGroup({
    sources: onlineSources,
    states,
    dirs,
    settledSources,
    onSnapshotApplied: () => {},
    onUpdateApplied: () => {},
    onFallbackTriggered: (sk) => fallbackSources.push(sk),
    onStateChanged: () => {},
    randomFn: () => 0.5,
    setTimeoutFn,
    clearTimeoutFn,
  });

  await new Promise((r) => setImmediate(r));
  assert.equal(observeCallsA, 1);

  // Deliver initial snapshot on Host A so cached rooms exist in dirs.
  onEventA({
    frame: {
      type: 'scope-snapshot',
      deviceId: 'host-a',
      scopeKind: 'room',
      sequence: 1,
      items: [{
        scope: {
          scopeId: 'room-cached-1',
          kind: 'room',
          revision: 1,
          title: 'Cached Room',
          members: [{ deviceId: 'host-a', botId: 'b1' }, { deviceId: 'host-a', botId: 'b2' }],
        },
        authorityDeviceId: 'host-a',
        isAuthority: true,
        summary: emptyScopeSummary(),
      }],
      deletedScopeIds: [],
      truncated: false,
    },
  });
  assert.equal(states.get('remote:host-a')?.status, 'live');
  assert.equal(dirs.get('remote:host-a')?.entries.has('room-cached-1'), true);

  // Transient RPC_BUSY, BUSY, TIMEOUT -> silent jittered retry (error === null), cached rooms intact, NO fallback!
  for (const [idx, code] of ['RPC_BUSY', 'BUSY', 'TIMEOUT'].entries()) {
    const timersBefore = timers.length;
    onEventA({ error: Object.assign(new Error(`transient ${code}`), { code }) });
    assert.equal(states.get('remote:host-a')?.status, 'retrying');
    assert.equal(states.get('remote:host-a')?.error, null);
    assert.equal(deriveOnlineScopeError(onlineSources, (s) => s.key, states), null);
    assert.equal(dirs.get('remote:host-a')?.entries.has('room-cached-1'), true, 'cached rooms must remain intact');
    assert.deepEqual(fallbackSources, []);
    assert.equal(timers.length, timersBefore + 1);
    const expectedBase = Math.min(LIVE_RECONNECT_INITIAL_MS * 2 ** idx, LIVE_RECONNECT_MAX_MS);
    assert.equal(timers.at(-1).ms, Math.round(expectedBase * 0.75));
    timers.at(-1).fn();
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(observeCallsA, 4);

  // Sticky error regression in live watch:
  // First trigger a genuine unexpected error -> error surfaces via deriveOnlineScopeError.
  onEventA({ error: Object.assign(new Error('unexpected protocol fault'), { code: 'BAD_RESPONSE' }) });
  assert.equal(states.get('remote:host-a')?.status, 'error');
  assert.match(deriveOnlineScopeError(onlineSources, (s) => s.key, states) ?? '', /Host A: BAD_RESPONSE/);
  timers.at(-1).fn();
  await new Promise((r) => setImmediate(r));

  // Subsequent peer-offline failures (OFFLINE / CONTROL_UNAVAILABLE / DISCONNECTED) unconditionally clear error to null,
  // schedule live reconnect (NOT legacy fallback), and error is NOT resurrected on subsequent watch opens/reconciles!
  for (const offlineCode of ['OFFLINE', 'CONTROL_UNAVAILABLE', 'DISCONNECTED']) {
    // Re-seed an error first to prove each offline code independently clears a sticky error.
    onEventA({ error: Object.assign(new Error('prior error'), { code: 'INTERNAL' }) });
    assert.ok(deriveOnlineScopeError(onlineSources, (s) => s.key, states));
    timers.at(-1).fn();
    await new Promise((r) => setImmediate(r));

    const timersBefore = timers.length;
    onEventA({ error: Object.assign(new Error(`peer ${offlineCode}`), { code: offlineCode }) });
    assert.equal(states.get('remote:host-a')?.status, 'offline');
    assert.equal(states.get('remote:host-a')?.transport, 'connecting');
    assert.equal(states.get('remote:host-a')?.error, null);
    assert.equal(deriveOnlineScopeError(onlineSources, (s) => s.key, states), null);
    assert.deepEqual(fallbackSources, [], `${offlineCode} must NEVER downgrade to legacy fallback`);
    assert.equal(timers.length, timersBefore + 1, `${offlineCode} must schedule live reconnect`);

    // Reopening watch after offline must keep error === null (no resurrection).
    const nextOpenState = onScopeSourceWatchOpen(states.get('remote:host-a'));
    assert.equal(nextOpenState.error, null);
    timers.at(-1).fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(deriveOnlineScopeError(onlineSources, (s) => s.key, states), null);
  }

  // Contrast: genuine legacy unsupported error (INVALID_ARGUMENT) DOES downgrade to fallback with zero reconnect timer.
  const timersBeforeLegacy = timers.length;
  onEventLegacy({ error: Object.assign(new Error('unsupported endpoint'), { code: 'INVALID_ARGUMENT' }) });
  assert.deepEqual(states.get('remote:host-legacy'), { status: 'fallback', transport: 'fallback', error: null });
  assert.deepEqual(fallbackSources, ['remote:host-legacy']);
  assert.equal(timers.length, timersBeforeLegacy);
  assert.equal(deriveOnlineScopeError(onlineSources, (s) => s.key, states), null);

  // Sticky error regression in refresh() / readRoundRef path (onScopeSourceReadFailure):
  const prevErrored = { status: 'error', transport: 'connecting', error: 'Host A: INTERNAL: prior error' };
  for (const code of ['OFFLINE', 'CONTROL_UNAVAILABLE', 'DISCONNECTED']) {
    const cleared = onScopeSourceReadFailure(prevErrored, { code }, { label: 'Host A', mode: 'all', identityKind: 'remote' });
    assert.equal(cleared.status, 'offline');
    assert.equal(cleared.error, null);
    const checkMap = new Map([['remote:host-a', cleared]]);
    assert.equal(deriveOnlineScopeError([onlineSources[0]], (s) => s.key, checkMap), null);
  }
  // Local RPC_BUSY / BUSY during explicit refresh ('all') and transient congestion during background 'fallback' also clear error.
  for (const busyCode of ['RPC_BUSY', 'BUSY']) {
    const clearedBusy = onScopeSourceReadFailure(prevErrored, { code: busyCode }, { label: 'Host A', mode: 'all', identityKind: 'remote' });
    assert.equal(clearedBusy.error, null);
  }
  const clearedFallbackTimeout = onScopeSourceReadFailure(
    { status: 'error', transport: 'fallback', error: 'Legacy Host: old error' },
    { code: 'TIMEOUT' },
    { label: 'Legacy Host', mode: 'fallback', identityKind: 'remote' },
  );
  assert.equal(clearedFallbackTimeout.error, null);

  // Permanent revoked error surfaces actionable error and stops reconnecting.
  const timersBeforeRevoked = timers.length;
  onEventA({ error: Object.assign(new Error('token revoked'), { code: 'REVOKED' }) });
  assert.equal(states.get('remote:host-a')?.status, 'revoked');
  assert.match(deriveOnlineScopeError(onlineSources, (s) => s.key, states) ?? '', /Host A: REVOKED/);
  assert.equal(timers.length, timersBeforeRevoked);

  group.dispose();
});
