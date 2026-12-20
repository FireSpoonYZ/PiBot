import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createChatClient,
  MAX_LIVE_LINE_BYTES,
  MAX_LIVE_OBSERVATIONS,
} from '../../center-web/chat/transport.ts';
import { createMemoryPendingOutbox } from '../../center-web/chat/pending.ts';
import { CenterApiError } from '../src/center-admin/transport.ts';
import { BrokerClient } from '../src/connection/brokerClient.ts';
import { DesktopRemoteError } from '../src/connection/remoteError.ts';
import {
  acceptedComposerSubmission,
  shouldRestoreComposerRejection,
} from '../src/connection/composerReceipt.ts';
import {
  pendingRecordPolicy,
  runPendingRecordAction,
} from '../src/connection/pendingRecords.ts';
import { useChatComposer } from '../src/chatComposer.ts';
import { settleComposerAttempt } from '../src/chatComposerDelivery.ts';
import { targetApi } from '../../desktop/web/src/targetApi.ts';
import { terminalPendingRejection } from '../../host-core/pending-record-state.js';

const FILE_PART = {
  type: 'centerFile',
  libraryId: '12345678-1234-4123-a123-123456789abc',
  fileId: 'abcdef00-1234-4123-a123-123456789abc',
  nameAtInsert: 'report.pdf',
};
const IMAGE_IDS = ['a'.repeat(64), 'b'.repeat(64)];
const IMAGE_METAS = IMAGE_IDS.map((id, idx) => ({
  id,
  name: `img-${idx}.png`,
  mimeType: 'image/png',
  size: 1024,
  width: 100,
  height: 100,
}));

function makeReceipt(overrides = {}) {
  return {
    botId: 'bot-1',
    conversationId: 'conv-1',
    requestId: 'req-1',
    submissionId: 7,
    status: 'queued',
    answerText: null,
    reason: null,
    ...overrides,
  };
}

function createMockTransport(handler) {
  const calls = [];
  return {
    calls,
    async request(method, path, body) {
      calls.push({ method, path, body: body === undefined ? undefined : structuredClone(body) });
      return handler(method, path, body);
    },
  };
}

function createControlledStream() {
  let controller;
  let cancelled = false;
  let cancelReason;
  const stream = new ReadableStream({
    start(c) {
      controller = c;
    },
    cancel(reason) {
      cancelled = true;
      cancelReason = reason;
    },
  });
  const encoder = new TextEncoder();
  return {
    stream,
    get cancelled() {
      return cancelled;
    },
    get cancelReason() {
      return cancelReason;
    },
    pushBytes(bytes) {
      controller.enqueue(bytes);
    },
    pushText(text) {
      controller.enqueue(encoder.encode(text));
    },
    close() {
      controller.close();
    },
    error(err) {
      controller.error(err);
    },
  };
}

function ndjsonResponse(stream, headers = { 'content-type': 'application/x-ndjson; charset=utf-8' }) {
  return new Response(stream, { status: 200, headers });
}

function jsonErrorResponse(status, error) {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function waitFor(predicate, timeoutMs = 1000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function initConnectedClient(t, {
  transportHandler = () => {
    throw new Error('unexpected transport call');
  },
  getCsrfToken = () => 'csrf-token-1',
  onUnauthorized = () => {},
} = {}) {
  const transport = createMockTransport(transportHandler);
  const client = createChatClient(transport, getCsrfToken, onUnauthorized);
  t.after(() => client.dispose());
  const snapshot = await client.api.init();
  client.api.setIdentity({
    profileId: snapshot.clientId,
    kind: 'relay',
    targetDeviceId: '',
  });
  client.api.setTransportConnected(true);
  return { client, transport, snapshot };
}

test('createChatClient initializes unique relay profile snapshots, keeps connection watch local, and blocks non-business ops', async (t) => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('unexpected fetch');
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { client: c1, transport: t1, snapshot: snap1 } = await initConnectedClient(t);
  const { client: c2, snapshot: snap2 } = await initConnectedClient(t);

  assert.ok(c1.api instanceof BrokerClient);
  assert.notEqual(snap1.clientId, snap2.clientId);
  assert.equal(snap1.revision, 1);
  assert.equal(snap1.state.version, 1);
  assert.deepEqual(snap1.state.intents, []);
  assert.equal(snap1.state.profiles.length, 1);
  assert.equal(snap1.state.profiles[0].id, snap1.clientId);
  assert.equal(snap1.state.profiles[0].kind, 'relay');
  assert.equal(snap1.state.profiles[0].deviceId, snap1.clientId);
  assert.ok(snap1.state.profiles[0].url.length > 0);
  assert.equal(c1.api.pickImages, undefined);
  assert.equal(c1.api.taskChangeFeedAvailable, false);
  assert.equal(c1.api.botDirectoryChangeFeedAvailable, false);
  assert.equal(c1.api.transportConnected, true);
  assert.equal(fetchCalls, 0);
  assert.equal(t1.calls.length, 0);

  // Target wrapper routes per-device online state while keeping shared relay session identity.
  const onlineHost = targetApi(c1.api, 'host-1', true);
  const offlineHost = targetApi(c1.api, 'host-2', false);
  assert.equal(onlineHost.transportConnected, true);
  assert.equal(onlineHost.identity.targetDeviceId, 'host-1');
  assert.equal(offlineHost.transportConnected, false);
  assert.equal(offlineHost.identity.targetDeviceId, 'host-2');

  await assert.rejects(
    () => c1.api.pickFile(),
    (err) => err instanceof DesktopRemoteError && err.code === 'FILE_PICK_UNSUPPORTED' && err.outcome === 'not-sent',
  );

  // Disallow non-business/proxy operations from leaking through broker().
  for (const [op, params] of [
    ['center_admin_request', { method: 'GET', path: '/api/providers' }],
    ['ui_set', { expectedRevision: 1, state: snap1.state }],
    ['devices', {}],
    ['bot_directory', {}],
    ['settings_set', { targetDeviceId: 'host-1', input: {} }],
  ]) {
    await assert.rejects(
      () => onlineHost.broker(onlineHost.identity, op, params),
      (err) => err instanceof DesktopRemoteError && err.code === 'UNSUPPORTED_OPERATION' && err.outcome === 'not-sent',
    );
  }
  assert.equal(t1.calls.length, 0);
  assert.equal(fetchCalls, 0);
  assert.equal(c2.api.transportConnected, true);
});

test('op call forwards POST /api/chat/call once and restores CenterApiError.details.outcome into DesktopRemoteError', async (t) => {
  let behavior;
  const { client, transport } = await initConnectedClient(t, {
    transportHandler: async (method, path, body) => {
      assert.equal(method, 'POST');
      assert.equal(path, '/api/chat/call');
      return behavior(body);
    },
  });
  const hostApi = targetApi(client.api, 'host-1', true);

  behavior = (body) => {
    assert.deepEqual(body, { targetDeviceId: 'host-1', method: 'history', params: { botId: 'bot-1' } });
    return { botId: 'bot-1', conversationId: 'conv-1', items: [], nextCursor: null };
  };
  assert.deepEqual(await hostApi.call(hostApi.identity, 'history', { botId: 'bot-1' }), {
    botId: 'bot-1', conversationId: 'conv-1', items: [], nextCursor: null,
  });

  // Preserve null result verbatim (e.g. getSubmission missing).
  behavior = () => null;
  assert.equal(
    await hostApi.call(hostApi.identity, 'getSubmission', { botId: 'bot-1', requestId: 'req-missing' }),
    null,
  );

  // Restore exact outcomes from CenterApiError.details.outcome without retrying.
  for (const [code, status, details, expectedOutcome] of [
    ['OFFLINE', 503, { outcome: 'not-sent' }, 'not-sent'],
    ['TIMEOUT', 504, { outcome: 'unconfirmed' }, 'unconfirmed'],
    ['MODEL_NO_VISION', 400, { outcome: 'responded' }, 'responded'],
    ['CENTER_OFFLINE', 503, undefined, 'unconfirmed'],
    ['INTERNAL', 500, { outcome: 'bogus-outcome' }, 'unconfirmed'],
    ['CSRF_INVALID', 403, undefined, 'not-sent'],
    ['UNAUTHENTICATED', 401, undefined, 'not-sent'],
  ]) {
    const beforeCount = transport.calls.length;
    behavior = () => {
      throw new CenterApiError(code, `${code} happened`, status, details);
    };
    await assert.rejects(
      () => hostApi.call(hostApi.identity, 'abort', { botId: 'bot-1' }),
      (err) => {
        assert.ok(err instanceof DesktopRemoteError);
        assert.equal(err.code, code);
        assert.equal(err.outcome, expectedOutcome);
        return true;
      },
    );
    assert.equal(transport.calls.length, beforeCount + 1, 'call must never blindly replay');
  }
});

test('center model picker, bot model, star, and capabilities ops reuse createCenterApi endpoints', async (t) => {
  const responses = new Map([
    ['GET /api/model-picker', { models: [], starredModels: ['p/m1'] }],
    ['PUT /api/model-stars', { starredModels: ['p/m1', 'p/m2'] }],
    ['GET /api/devices/host-1/bots/bot-1/model-config', { global: {}, overrides: {}, effective: {}, revision: 2 }],
    ['PUT /api/devices/host-1/bots/bot-1/model-config', { global: {}, overrides: { modelRef: 'p/m2' }, effective: { modelRef: 'p/m2' }, revision: 3 }],
    ['GET /api/devices/host-1/bots/bot-1/capabilities', [{ installation: { installationId: 'i1' }, config: { enabled: true } }]],
  ]);
  const { client, transport } = await initConnectedClient(t, {
    transportHandler: async (method, path) => {
      const key = `${method} ${path}`;
      if (!responses.has(key)) throw new CenterApiError('NOT_FOUND', key, 404);
      return responses.get(key);
    },
  });
  const id = client.api.identity;

  assert.deepEqual(await client.api.broker(id, 'center_model_picker_get', {}), {
    models: [],
    starredModels: ['p/m1'],
  });
  assert.deepEqual(
    await client.api.broker(id, 'center_model_star_set', { modelRef: 'p/m2', starred: true }),
    { starredModels: ['p/m1', 'p/m2'] },
  );
  assert.deepEqual(
    await client.api.broker(id, 'center_bot_model_get', { deviceId: 'host-1', botId: 'bot-1' }),
    { global: {}, overrides: {}, effective: {}, revision: 2 },
  );
  assert.deepEqual(
    await client.api.broker(id, 'center_bot_model_set', {
      deviceId: 'host-1',
      botId: 'bot-1',
      expectedRevision: 2,
      value: { modelRef: 'p/m2' },
    }),
    { global: {}, overrides: { modelRef: 'p/m2' }, effective: { modelRef: 'p/m2' }, revision: 3 },
  );
  assert.deepEqual(
    await client.api.broker(id, 'center_bot_capabilities_get', { deviceId: 'host-1', botId: 'bot-1' }),
    [{ installation: { installationId: 'i1' }, config: { enabled: true } }],
  );

  assert.deepEqual(transport.calls, [
    { method: 'GET', path: '/api/model-picker', body: undefined },
    { method: 'PUT', path: '/api/model-stars', body: { modelRef: 'p/m2', starred: true } },
    { method: 'GET', path: '/api/devices/host-1/bots/bot-1/model-config', body: undefined },
    {
      method: 'PUT',
      path: '/api/devices/host-1/bots/bot-1/model-config',
      body: { expectedRevision: 2, value: { modelRef: 'p/m2' } },
    },
    { method: 'GET', path: '/api/devices/host-1/bots/bot-1/capabilities', body: undefined },
  ]);

  // Reject path traversal and invalid model params locally before touching transport.
  const countBefore = transport.calls.length;
  await assert.rejects(
    () => client.api.broker(id, 'center_bot_model_get', { deviceId: '..', botId: 'bot-1' }),
    (err) => err instanceof DesktopRemoteError && err.code === 'INVALID_ARGUMENT' && err.outcome === 'not-sent',
  );
  await assert.rejects(
    () => client.api.broker(id, 'center_model_star_set', { modelRef: 'invalid-ref', starred: true }),
    (err) => err instanceof DesktopRemoteError && err.code === 'INVALID_ARGUMENT' && err.outcome === 'not-sent',
  );
  assert.equal(transport.calls.length, countBefore);
});

test('primary observe streams arbitrarily chunked NDJSON with split UTF-8, heartbeats, normal end, and ignores late frames', async (t) => {
  const originalFetch = globalThis.fetch;
  const seenFetch = [];
  const controlled = createControlledStream();

  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init.headers);
    seenFetch.push({
      url: String(url),
      method: init.method,
      credentials: init.credentials,
      cache: init.cache,
      csrf: headers.get('x-csrf-token'),
      contentType: headers.get('content-type'),
      accept: headers.get('accept'),
      body: JSON.parse(init.body),
    });
    return ndjsonResponse(controlled.stream);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { client } = await initConnectedClient(t, { getCsrfToken: () => 'live-csrf-abc' });
  const hostApi = targetApi(client.api, 'host-1', true);
  const events = [];

  const handle = hostApi.observe(
    hostApi.identity,
    { kind: 'primary', botId: 'bot-1', googleApproval: true },
    (ev) => events.push(ev),
  );
  await handle.ready;

  assert.deepEqual(seenFetch, [
    {
      url: '/api/chat/live',
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      csrf: 'live-csrf-abc',
      contentType: 'application/json',
      accept: 'application/x-ndjson',
      body: { targetDeviceId: 'host-1', target: { kind: 'primary', botId: 'bot-1', googleApproval: true } },
    },
  ]);

  const snapLine = JSON.stringify({
    type: 'snapshot',
    botId: 'bot-1',
    conversationId: 'conv-1',
    sequence: 1,
    state: { busy: true, text: '你好世界😀' },
  });
  const updateLine = JSON.stringify({
    type: 'update',
    botId: 'bot-1',
    conversationId: 'conv-1',
    sequence: 2,
    changes: { text: '完成🎉' },
  });
  const endLine = JSON.stringify({ type: 'end', reason: 'stopped' });
  const lateLine = JSON.stringify({
    type: 'update',
    botId: 'bot-1',
    conversationId: 'conv-1',
    sequence: 3,
    changes: { text: 'late-must-ignore' },
  });

  // Split multibyte UTF-8 down to one byte per read, mixed with empty heartbeats.
  controlled.pushText('\n   \r\n');
  const snapBytes = new TextEncoder().encode(`${snapLine}\r\n`);
  for (let i = 0; i < snapBytes.byteLength; i += 1) {
    controlled.pushBytes(snapBytes.subarray(i, i + 1));
  }
  // Grow the split-line buffer across multiple reads, including a split CRLF.
  controlled.pushText(updateLine + ' '.repeat(5_000));
  controlled.pushText(' '.repeat(8_000) + '\r');
  controlled.pushText(`\n\n${endLine}\n${lateLine}\n`);

  await waitFor(() => events.length >= 3);
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(events.length, 3);
  assert.equal(events[0].frame.type, 'snapshot');
  assert.equal(events[0].frame.state.text, '你好世界😀');
  assert.equal(events[1].frame.type, 'update');
  assert.equal(events[1].frame.changes.text, '完成🎉');
  assert.deepEqual(events[2].frame, { type: 'end', reason: 'stopped' });
  assert.equal(controlled.cancelled, true);

  await handle.close();
});

test('primary observe handles error end frames, disconnects, malformed frames, bounded line cap, and slot release', async (t) => {
  const originalFetch = globalThis.fetch;
  const streams = [];
  globalThis.fetch = async () => {
    const s = createControlledStream();
    streams.push(s);
    return ndjsonResponse(s.stream);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let unauthorizedCount = 0;
  const { client } = await initConnectedClient(t, {
    onUnauthorized: () => {
      unauthorizedCount += 1;
    },
  });
  const hostApi = targetApi(client.api, 'host-1', true);

  // 1. Error end frame carrying code maps to DesktopObservationEvent error (not plain end).
  const errEvents = [];
  const h1 = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, (ev) => errEvents.push(ev));
  await h1.ready;
  streams[0].pushText(`${JSON.stringify({ type: 'end', reason: 'session_failed', code: 'BOT_NOT_FOUND' })}\n`);
  await waitFor(() => errEvents.length === 1);
  assert.equal(errEvents[0].error.code, 'BOT_NOT_FOUND');
  assert.equal(errEvents[0].error.outcome, 'unconfirmed');
  assert.equal(unauthorizedCount, 0);

  // 2. Error end frame with UNAUTHENTICATED triggers onUnauthorized.
  const unauthEvents = [];
  const h2 = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, (ev) => unauthEvents.push(ev));
  await h2.ready;
  streams[1].pushText(`${JSON.stringify({ type: 'end', reason: 'session_closed', code: 'UNAUTHENTICATED' })}\n`);
  await waitFor(() => unauthEvents.length === 1);
  assert.equal(unauthEvents[0].error.code, 'UNAUTHENTICATED');
  assert.equal(unauthorizedCount, 1);

  // 3. Unexpected EOF without end frame -> DISCONNECTED.
  const eofEvents = [];
  const h3 = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, (ev) => eofEvents.push(ev));
  await h3.ready;
  streams[2].close();
  await waitFor(() => eofEvents.length === 1);
  assert.equal(eofEvents[0].error.code, 'DISCONNECTED');

  // 4. Mid-stream network error -> DISCONNECTED.
  const dropEvents = [];
  const h4 = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, (ev) => dropEvents.push(ev));
  await h4.ready;
  streams[3].error(new Error('socket reset'));
  await waitFor(() => dropEvents.length === 1);
  assert.equal(dropEvents[0].error.code, 'DISCONNECTED');

  // 5. Truncated trailing JSON at EOF -> BAD_FRAME.
  const truncEvents = [];
  const h5 = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, (ev) => truncEvents.push(ev));
  await h5.ready;
  streams[4].pushText('{"type":"snapshot"');
  streams[4].close();
  await waitFor(() => truncEvents.length === 1);
  assert.equal(truncEvents[0].error.code, 'BAD_FRAME');

  // 6. Oversize line without newline triggers RESPONSE_TOO_LARGE immediately (bounded buffer).
  const bigEvents = [];
  const h6 = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, (ev) => bigEvents.push(ev));
  await h6.ready;
  const oneMiB = new Uint8Array(1024 * 1024).fill(0x61);
  const chunksNeeded = Math.floor(MAX_LIVE_LINE_BYTES / oneMiB.byteLength) + 1;
  for (let i = 0; i < chunksNeeded; i += 1) {
    streams[5].pushBytes(oneMiB);
  }
  await waitFor(() => bigEvents.length === 1 && streams[5].cancelled);
  assert.equal(bigEvents[0].error.code, 'RESPONSE_TOO_LARGE');
  assert.equal(streams[5].cancelled, true);

  // 7. All prior 6 ended observations released their slots; opening MAX_LIVE_OBSERVATIONS succeeds and the next fails RPC_BUSY.
  const liveHandles = [];
  for (let i = 0; i < MAX_LIVE_OBSERVATIONS; i += 1) {
    const h = hostApi.observe(hostApi.identity, { kind: 'primary', botId: `bot-${i}` }, () => {});
    await h.ready;
    liveHandles.push(h);
  }
  const extra = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-extra' }, () => {});
  await assert.rejects(
    () => extra.ready,
    (err) => err instanceof DesktopRemoteError && err.code === 'RPC_BUSY' && err.outcome === 'not-sent',
  );
  await Promise.all(liveHandles.map((h) => h.close()));
});

test('primary observe enforces 401/403 CSRF, rejects non-primary targets and non-NDJSON, and ignores late chunks after cancel', async (t) => {
  const originalFetch = globalThis.fetch;
  let nextFetch;
  let fetchCount = 0;
  globalThis.fetch = async (url, init) => {
    fetchCount += 1;
    return nextFetch(url, init);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let csrf = null;
  let unauthorizedCount = 0;
  const { client } = await initConnectedClient(t, {
    getCsrfToken: () => csrf,
    onUnauthorized: () => {
      unauthorizedCount += 1;
    },
  });
  const hostApi = targetApi(client.api, 'host-1', true);

  // Missing CSRF token fails closed without calling fetch or onUnauthorized.
  const hMissingCsrf = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, () => {});
  await assert.rejects(
    () => hMissingCsrf.ready,
    (err) => err instanceof DesktopRemoteError && err.code === 'CSRF_INVALID' && err.outcome === 'not-sent',
  );
  assert.equal(fetchCount, 0);
  assert.equal(unauthorizedCount, 0);

  // Non-primary targets are rejected locally without network calls.
  csrf = 'valid-csrf';
  for (const target of [
    { kind: 'work', botId: 'bot-1', scopeId: 'scope-1' },
    { kind: 'scopes', scopeKind: 'room' },
    { kind: 'browser', botId: 'bot-1', pageId: 'p1', sessionId: 's1' },
  ]) {
    const h = hostApi.observe(hostApi.identity, target, () => {});
    await assert.rejects(
      () => h.ready,
      (err) => err instanceof DesktopRemoteError && err.code === 'UNSUPPORTED_TARGET' && err.outcome === 'not-sent',
    );
  }
  assert.equal(fetchCount, 0);

  // HTTP 401 triggers onUnauthorized once and rejects ready.
  nextFetch = async () => jsonErrorResponse(401, { code: 'UNAUTHENTICATED', message: 'Login required' });
  const h401 = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, () => {});
  await assert.rejects(
    () => h401.ready,
    (err) => err instanceof DesktopRemoteError && err.code === 'UNAUTHENTICATED' && err.outcome === 'not-sent',
  );
  assert.equal(unauthorizedCount, 1);

  // A stale CSRF token invalidates the workspace just like other Center requests.
  nextFetch = async () => jsonErrorResponse(403, { code: 'CSRF_INVALID', message: 'Invalid CSRF token' });
  const h403 = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, () => {});
  await assert.rejects(
    () => h403.ready,
    (err) => err instanceof DesktopRemoteError && err.code === 'CSRF_INVALID' && err.outcome === 'not-sent',
  );
  assert.equal(unauthorizedCount, 2);

  // Non-NDJSON 200 (e.g. SPA fallback HTML) fails closed with BAD_RESPONSE and cancels body.
  const htmlStream = createControlledStream();
  nextFetch = async () => new Response(htmlStream.stream, { status: 200, headers: { 'content-type': 'text/html' } });
  const hHtml = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, () => {});
  await assert.rejects(
    () => hHtml.ready,
    (err) => err instanceof DesktopRemoteError && err.code === 'BAD_RESPONSE' && err.outcome === 'unconfirmed',
  );
  await waitFor(() => htmlStream.cancelled);
  assert.equal(htmlStream.cancelled, true);

  // Reject other conversations and updates without a baseline before they reach the transcript.
  for (const invalid of [
    { type: 'snapshot', botId: 'other', state: {} },
    { type: 'snapshot', botId: 'bot-1', scopeId: 'room', state: {} },
    { type: 'update', botId: 'bot-1', changes: {} },
  ]) {
    const source = createControlledStream();
    nextFetch = async () => ndjsonResponse(source.stream);
    const events = [];
    const watch = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, event => events.push(event));
    await watch.ready;
    source.pushText(JSON.stringify(invalid) + '\n');
    await waitFor(() => source.cancelled);
    assert.deepEqual(events.map(event => event.error?.code), ['BAD_FRAME']);
  }

  // Explicit close aborts AbortSignal, cancels stream, and ignores late frames.
  let aborted = false;
  const liveStream = createControlledStream();
  nextFetch = async (_url, init) => {
    init.signal.addEventListener('abort', () => {
      aborted = true;
    });
    return ndjsonResponse(liveStream.stream);
  };
  const received = [];
  const hCancel = hostApi.observe(hostApi.identity, { kind: 'primary', botId: 'bot-1' }, (ev) => received.push(ev));
  await hCancel.ready;
  liveStream.pushText(`${JSON.stringify({ type: 'snapshot', botId: 'bot-1', conversationId: 'c1', sequence: 1, state: { busy: false } })}\n`);
  await waitFor(() => received.length === 1);

  await hCancel.close();
  await waitFor(() => liveStream.cancelled);
  assert.equal(aborted, true);
  assert.equal(liveStream.cancelled, true);
  try {
    liveStream.pushText(`${JSON.stringify({ type: 'update', botId: 'bot-1', conversationId: 'c1', sequence: 2, changes: { busy: true } })}\n`);
  } catch {
    /* stream already cancelled */
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(received.length, 1);
});

test('dispose aborts live observations, clears identity, invalidates subsequent calls, and is idempotent', async (t) => {
  const originalFetch = globalThis.fetch;
  let aborted = false;
  const liveStream = createControlledStream();
  globalThis.fetch = async (_url, init) => {
    init.signal.addEventListener('abort', () => {
      aborted = true;
    });
    return ndjsonResponse(liveStream.stream);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const { client } = await initConnectedClient(t, {
    transportHandler: async () => ({ ok: true }),
  });
  const hostApi = targetApi(client.api, 'host-1', true);
  const frozenIdentity = hostApi.identity;

  const events = [];
  const handle = hostApi.observe(frozenIdentity, { kind: 'primary', botId: 'bot-1' }, (ev) => events.push(ev));
  await handle.ready;

  client.dispose();
  client.dispose(); // idempotent

  await waitFor(() => liveStream.cancelled);
  assert.equal(aborted, true);
  assert.equal(liveStream.cancelled, true);
  assert.equal(client.api.identity, null);
  assert.equal(client.api.transportConnected, false);

  await assert.rejects(
    () => client.api.call(frozenIdentity, 'getBot', { botId: 'bot-1' }),
    (err) => err instanceof DesktopRemoteError && err.code === 'IDENTITY_CHANGED' && err.outcome === 'not-sent',
  );
  await assert.rejects(
    () => client.api.pickFile(),
    (err) => err instanceof DesktopRemoteError && err.code === 'NOT_CONNECTED' && err.outcome === 'not-sent',
  );

  // Even attempting to re-bind identity after dispose cannot re-enable requests or connection watches.
  const reIdentity = client.api.setIdentity({
    profileId: client.api.snapshot.clientId,
    kind: 'relay',
    targetDeviceId: 'host-1',
  });
  client.api.setTransportConnected(true);
  await waitFor(() => client.api.transportConnected === false);
  await assert.rejects(
    () => client.api.broker(reIdentity, 'center_model_picker_get', {}),
    (err) => err instanceof DesktopRemoteError && err.code === 'IDENTITY_CHANGED' && err.outcome === 'not-sent',
  );
  assert.equal(events.length, 0);
});

test('pending outbox serializes same requestId, separates unconfirmed/rejected/not-sent, reconciles via getSubmission only, and protects payloads', async (t) => {
  const rpcLog = [];
  let submitBehavior;
  let getSubmissionBehavior;

  const { client } = await initConnectedClient(t, {
    transportHandler: async (_method, path, body) => {
      assert.equal(path, '/api/chat/call');
      rpcLog.push({ method: body.method, targetDeviceId: body.targetDeviceId, params: structuredClone(body.params) });
      if (body.method === 'submit') return submitBehavior(body.params);
      if (body.method === 'getSubmission') return getSubmissionBehavior(body.params);
      throw new Error(`unexpected RPC ${body.method}`);
    },
  });
  const hostApi = targetApi(client.api, 'host-1', true);
  const id = hostApi.identity;

  // Room messages are rejected in web primary-only subset.
  await assert.rejects(
    () =>
      hostApi.pending(id, 'pending_enqueue', {
        input: {
          kind: 'room',
          targetDeviceId: 'host-1',
          scopeId: 'scope-1',
          messageId: 'msg-1',
          text: 'hello group',
        },
      }),
    (err) => err instanceof DesktopRemoteError && err.code === 'INVALID_ARGUMENT' && err.outcome === 'not-sent',
  );

  // Enqueue with text + attachments + bodyParts + steer; verify idempotency, conflict, and defensive cloning.
  const input = {
    kind: 'primary',
    targetDeviceId: 'host-1',
    botId: 'bot-1',
    requestId: 'req-concurrent',
    text: 'check @report.pdf',
    attachments: [...IMAGE_IDS],
    delivery: 'steer',
    bodyParts: [{ type: 'text', text: 'check ' }, { ...FILE_PART }],
  };
  const first = await hostApi.pending(id, 'pending_enqueue', { input });
  input.attachments.push('c'.repeat(64));
  input.bodyParts[0].text = 'mutated';

  const same = await hostApi.pending(id, 'pending_enqueue', {
    input: {
      kind: 'primary',
      targetDeviceId: 'host-1',
      botId: 'bot-1',
      requestId: 'req-concurrent',
      text: 'check @report.pdf',
      attachments: [...IMAGE_IDS],
      delivery: 'steer',
      bodyParts: [{ type: 'text', text: 'check ' }, { ...FILE_PART }],
    },
  });
  assert.equal(same.id, first.id);
  assert.deepEqual(same.attachments, IMAGE_IDS);
  assert.deepEqual(same.bodyParts, [{ type: 'text', text: 'check ' }, FILE_PART]);

  await assert.rejects(
    () =>
      hostApi.pending(id, 'pending_enqueue', {
        input: {
          kind: 'primary',
          targetDeviceId: 'host-1',
          botId: 'bot-1',
          requestId: 'req-concurrent',
          text: 'different text',
        },
      }),
    (err) => err instanceof DesktopRemoteError && err.code === 'REQUEST_CONFLICT' && err.outcome === 'responded',
  );

  // Concurrent pending_send for same requestId must never send duplicate concurrent submit RPCs.
  const gate = Promise.withResolvers();
  let submitCalls = 0;
  submitBehavior = async (params) => {
    submitCalls += 1;
    assert.deepEqual(params.attachments, IMAGE_IDS);
    assert.deepEqual(params.bodyParts, [{ type: 'text', text: 'check ' }, FILE_PART]);
    assert.equal(params.delivery, 'steer');
    await gate.promise;
    return makeReceipt({
      requestId: 'req-concurrent',
      attachments: IMAGE_METAS,
      bodyParts: [{ type: 'text', text: 'check ' }, FILE_PART],
    });
  };

  const p1 = hostApi.pending(id, 'pending_send', { id: first.id });
  const p2 = hostApi.pending(id, 'pending_send', { id: first.id });
  await waitFor(() => submitCalls === 1);
  gate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(submitCalls, 1);
  assert.equal(r1.state, 'accepted');
  assert.equal(r2.state, 'accepted');
  assert.ok(acceptedComposerSubmission(r1));

  // Timeout -> unconfirmed; reconcile calls getSubmission ONLY; contradicting receipt -> REQUEST_CONFLICT.
  const rowTimeout = await hostApi.pending(id, 'pending_enqueue', {
    input: {
      kind: 'primary',
      targetDeviceId: 'host-1',
      botId: 'bot-1',
      requestId: 'req-timeout',
      text: 'needs check',
      attachments: [IMAGE_IDS[0]],
    },
  });
  submitBehavior = () => {
    throw new CenterApiError('TIMEOUT', 'timed out', 504, { outcome: 'unconfirmed' });
  };
  const afterTimeout = await hostApi.pending(id, 'pending_send', { id: rowTimeout.id });
  assert.equal(afterTimeout.state, 'unconfirmed');
  assert.deepEqual(afterTimeout.lastError, { code: 'TIMEOUT', outcome: 'unconfirmed' });

  // Reconcile missing (null) keeps unconfirmed without auto-sending submit.
  const logBeforeReconcile = rpcLog.length;
  getSubmissionBehavior = () => null;
  const afterMissing = await hostApi.pending(id, 'pending_reconcile', { id: rowTimeout.id });
  assert.equal(afterMissing.state, 'unconfirmed');
  assert.deepEqual(
    rpcLog.slice(logBeforeReconcile).map((c) => c.method),
    ['getSubmission'],
  );

  // Reconcile returning contradicting attachment IDs -> rejected REQUEST_CONFLICT.
  getSubmissionBehavior = () =>
    makeReceipt({
      requestId: 'req-timeout',
      attachments: [IMAGE_METAS[1]], // wrong image!
    });
  const afterConflict = await hostApi.pending(id, 'pending_reconcile', { id: rowTimeout.id });
  assert.equal(afterConflict.state, 'rejected');
  assert.deepEqual(afterConflict.lastError, { code: 'REQUEST_CONFLICT', outcome: 'responded' });
  assert.equal(terminalPendingRejection(afterConflict), 'conflict');
  assert.equal(shouldRestoreComposerRejection(afterConflict), true);

  // Explicit write rejection (MODEL_NO_VISION) -> rejected, and failed reconcile preserves lastError.
  const rowRejected = await hostApi.pending(id, 'pending_enqueue', {
    input: {
      kind: 'primary',
      targetDeviceId: 'host-1',
      botId: 'bot-1',
      requestId: 'req-vision',
      text: 'see image',
      attachments: [IMAGE_IDS[0]],
    },
  });
  submitBehavior = () => {
    throw new CenterApiError('MODEL_NO_VISION', 'no vision', 400, { outcome: 'responded' });
  };
  const rejected = await hostApi.pending(id, 'pending_send', { id: rowRejected.id });
  assert.equal(rejected.state, 'rejected');
  assert.deepEqual(rejected.lastError, { code: 'MODEL_NO_VISION', outcome: 'responded' });
  assert.equal(shouldRestoreComposerRejection(rejected), true);

  getSubmissionBehavior = () => {
    throw new CenterApiError('TIMEOUT', 'lookup timeout', 504, { outcome: 'unconfirmed' });
  };
  const stillRejected = await hostApi.pending(id, 'pending_reconcile', { id: rowRejected.id });
  assert.equal(stillRejected.state, 'rejected');
  assert.deepEqual(stillRejected.lastError, { code: 'MODEL_NO_VISION', outcome: 'responded' });

  // Non-rejection responded error (e.g. INTERNAL) stays unconfirmed rather than rejected.
  const rowInternal = await hostApi.pending(id, 'pending_enqueue', {
    input: {
      kind: 'primary',
      targetDeviceId: 'host-1',
      botId: 'bot-1',
      requestId: 'req-internal',
      text: 'ambiguous error',
    },
  });
  submitBehavior = () => {
    throw new CenterApiError('INTERNAL', 'internal failure', 500, { outcome: 'responded' });
  };
  const afterInternal = await hostApi.pending(id, 'pending_send', { id: rowInternal.id });
  assert.equal(afterInternal.state, 'unconfirmed');
  assert.deepEqual(afterInternal.lastError, { code: 'INTERNAL', outcome: 'responded' });

  // OFFLINE not-sent stays pending and supports offline pending_cancel.
  const rowOffline = await hostApi.pending(id, 'pending_enqueue', {
    input: {
      kind: 'primary',
      targetDeviceId: 'host-1',
      botId: 'bot-1',
      requestId: 'req-offline',
      text: 'wait for host',
    },
  });
  submitBehavior = () => {
    throw new CenterApiError('OFFLINE', 'host offline', 503, { outcome: 'not-sent' });
  };
  const stillPending = await hostApi.pending(id, 'pending_send', { id: rowOffline.id });
  assert.equal(stillPending.state, 'pending');
  assert.deepEqual(stillPending.lastError, { code: 'OFFLINE', outcome: 'not-sent' });

  client.api.setTransportConnected(false);
  const offlineHostApi = targetApi(client.api, 'host-1', false);
  const cancelled = await offlineHostApi.pending(offlineHostApi.identity, 'pending_cancel', { id: rowOffline.id });
  assert.equal(cancelled.state, 'rejected');
  assert.deepEqual(cancelled.lastError, { code: 'CANCELLED', outcome: 'not-sent' });
  assert.equal(terminalPendingRejection(cancelled), 'cancelled');
  assert.equal(shouldRestoreComposerRejection(cancelled), false);
});

test('memory pending outbox enforces bounded capacity without evicting unresolved records', async () => {
  const outbox = createMemoryPendingOutbox({
    clientId: 'web-client-1',
    maxRecords: 2,
    call: async (_target, method, params) => {
      if (method === 'submit') {
        return makeReceipt({ botId: params.botId, requestId: params.requestId });
      }
      return null;
    },
  });

  const r1 = await outbox.enqueue({
    kind: 'primary',
    targetDeviceId: 'host-1',
    botId: 'bot-1',
    requestId: 'cap-1',
    text: 'one',
  });
  const r2 = await outbox.enqueue({
    kind: 'primary',
    targetDeviceId: 'host-1',
    botId: 'bot-1',
    requestId: 'cap-2',
    text: 'two',
  });

  // Both rows are pending (unresolved): 3rd distinct enqueue must fail closed with not-sent.
  await assert.rejects(
    () =>
      outbox.enqueue({
        kind: 'primary',
        targetDeviceId: 'host-1',
        botId: 'bot-1',
        requestId: 'cap-3',
        text: 'three',
      }),
    (err) => err instanceof DesktopRemoteError && err.code === 'STORE_FAILED' && err.outcome === 'not-sent',
  );

  // Once r1 settles as accepted, r1 is evicted to admit cap-3 while pending r2 remains protected.
  await outbox.send(r1.id);
  const r3 = await outbox.enqueue({
    kind: 'primary',
    targetDeviceId: 'host-1',
    botId: 'bot-1',
    requestId: 'cap-3',
    text: 'three',
  });
  assert.equal(await outbox.get(r1.id), null);
  assert.equal((await outbox.get(r2.id))?.state, 'pending');
  assert.equal((await outbox.get(r3.id))?.state, 'pending');

  // Pagination & cursor validation work cleanly.
  const page1 = await outbox.list({ state: 'pending', limit: 1 });
  assert.equal(page1.items.length, 1);
  assert.ok(page1.nextCursor);
  const page2 = await outbox.list({ state: 'pending', limit: 1, cursor: page1.nextCursor });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.nextCursor, null);
  assert.notEqual(page1.items[0].id, page2.items[0].id);

  await assert.rejects(
    () => outbox.list({ state: 'accepted', limit: 1, cursor: page1.nextCursor }),
    (err) => err instanceof DesktopRemoteError && err.code === 'INVALID_ARGUMENT' && err.outcome === 'not-sent',
  );
  await assert.rejects(
    () => outbox.list({ state: 'pending', limit: 1, cursor: { ...page1.nextCursor, deviceId: 'other-client' } }),
    (err) => err instanceof DesktopRemoteError && err.code === 'INVALID_ARGUMENT' && err.outcome === 'not-sent',
  );
});

test('createChatClient integrates end-to-end with useChatComposer, settleComposerAttempt, and PendingPanel actions', async (t) => {
  let submitHandler;
  let getSubmissionHandler;
  const { client } = await initConnectedClient(t, {
    transportHandler: async (_method, path, body) => {
      assert.equal(path, '/api/chat/call');
      if (body.method === 'submit') return submitHandler(body.params);
      if (body.method === 'getSubmission') return getSubmissionHandler(body.params);
      throw new Error(`unexpected ${body.method}`);
    },
  });
  const hostApi = targetApi(client.api, 'host-1', true);

  function mountComposer(botId) {
    let editor;
    renderToStaticMarkup(
      createElement(() => {
        editor = useChatComposer({
          api: hostApi,
          identity: hostApi.identity,
          target: { kind: 'primary', id: botId, conversationId: `conv-${botId}` },
        });
        return null;
      }),
    );
    return editor;
  }

  // Relay profile from ui_get satisfies useChatComposer cacheable owner check.
  const editor = mountComposer('bot-1');
  assert.ok(editor.key);
  assert.notEqual(editor.editorKey, editor.key);

  // 1. Timeout -> settleComposerAttempt locks attempt as unconfirmed; reconcile via getSubmission finishes as accepted.
  submitHandler = () => {
    throw new CenterApiError('TIMEOUT', 'timeout', 504, { outcome: 'unconfirmed' });
  };
  const payload = {
    kind: 'primary',
    targetDeviceId: 'host-1',
    botId: 'bot-1',
    requestId: 'composer-req-1',
    text: 'send @report.pdf',
    attachments: [IMAGE_IDS[0]],
    bodyParts: [{ type: 'text', text: 'send ' }, FILE_PART],
  };
  const started = editor.beginSend(payload);
  assert.ok(started);
  let queuedId = null;
  const settled = await settleComposerAttempt(
    hostApi,
    hostApi.identity,
    editor,
    started,
    (rec) => {
      queuedId = rec.id;
    },
    () => true,
  );
  assert.equal(settled.kind, 'unconfirmed');
  assert.ok(queuedId);
  assert.equal(mountComposer('bot-1').attempt?.phase, 'unconfirmed');

  // Reconcile through useChatComposer.reconcile (uses pending_get -> pending_reconcile -> getSubmission).
  getSubmissionHandler = (params) => {
    assert.deepEqual(params, { botId: 'bot-1', requestId: 'composer-req-1' });
    return makeReceipt({
      botId: 'bot-1',
      requestId: 'composer-req-1',
      attachments: [IMAGE_METAS[0]],
      bodyParts: [{ type: 'text', text: 'send ' }, FILE_PART],
    });
  };
  const reconciled = await editor.reconcile(started.handle);
  assert.equal(reconciled.action, 'finished');
  assert.equal(reconciled.disposition, 'accepted');
  assert.equal(mountComposer('bot-1').attempt, null);

  // 2. PendingPanel manual resend via runPendingRecordAction after OFFLINE not-sent.
  const editor2 = mountComposer('bot-2');
  submitHandler = () => {
    throw new CenterApiError('OFFLINE', 'host offline', 503, { outcome: 'not-sent' });
  };
  const started2 = editor2.beginSend({
    kind: 'primary',
    targetDeviceId: 'host-1',
    botId: 'bot-2',
    requestId: 'composer-req-2',
    text: 'retry from panel',
  });
  const settled2 = await settleComposerAttempt(
    hostApi,
    hostApi.identity,
    editor2,
    started2,
    () => {},
    () => true,
  );
  assert.equal(settled2.kind, 'queued');
  assert.equal(pendingRecordPolicy(settled2.record).primary, 'pending_send');
  assert.equal(pendingRecordPolicy(settled2.record).canCancel, true);

  submitHandler = (params) => makeReceipt({ botId: params.botId, requestId: params.requestId });
  const resent = await runPendingRecordAction(
    hostApi,
    hostApi.identity,
    settled2.record,
    'pending_send',
    () => true,
  );
  assert.equal(resent?.state, 'accepted');
});
