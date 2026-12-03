import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BROWSER_CONTROL_ACTIONS,
  BROWSER_ERROR_CODES,
  normalizeBrowserControl,
  safeBrowserControlError,
} from '../../host-core/browser-setup-protocol.js';
import {
  CONTROL_ERROR_CODES,
  CONTROL_MEMORY_BROKER_DEADLINE_MS,
  CONTROL_MEMORY_CLIENT_DEADLINE_MS,
  CONTROL_MEMORY_DEADLINE_MS,
  CONTROL_METHODS,
  CONTROL_TIMEOUT_MS,
  CONTROL_CLIENT_TIMEOUT_MS,
  controlBrokerTimeoutMs,
  controlClientTimeoutMs,
  controlMethodTimeoutMs,
  controlMethodVersion,
  normalizeControlCall,
} from '../../host-core/remote-control-protocol.js';
import { INTENT_METHODS } from '../../host-core/desktop-client.js';
import { normalizeDesktopUiState } from '../../host-core/desktop-ui-store.js';
import { BRIDGE_CLIENT_OPERATIONS, BRIDGE_ERROR_CODES } from '../../host-core/android-bridge-protocol.js';
import { openControlServer } from '../../host-core/control-server.js';
import { createControlClient } from '../../host-core/control-client.js';
import { createLocalControlAdapter } from '../../host-core/local-control-adapter.js';
import { createHostControlReceiver } from '../../host-core/host-control.js';
import { openRuntimeBrowserSetup } from '../../host-core/runtime-browser-setup.js';
import { createBotBrowserService } from '../../host-core/bot-browser/service.js';
import { createBotManagementSkillSection } from '../../host-core/bot-management-skill.js';
import { openHost } from '../../host-core/host.js';
import { PrimaryIndex } from '../../host-core/runtime-docs.js';
import { projectToolPresentation, normalizeToolPresentation } from '../../host-core/tool-presentation.js';

test('builtin skill catalog includes Google account connection without inlining its workflow', () => {
  const section = createBotManagementSkillSection();
  const catalog = section.render();
  assert.equal(section.key, 'bot-management-skill');
  assert.match(catalog, /<name>bot-management<\/name>/);
  assert.match(catalog, /<name>google-account-connection<\/name>/);
  assert.match(catalog, /连接谷歌账号/);
  assert.match(catalog, /GOOGLE_ACCOUNT_NOT_CONNECTED/);
  assert.match(catalog, /google-account-connection[\\/]SKILL\.md/);
  assert.ok(!catalog.includes('# Google account connection'));
});
/**
 * Minimal deterministic in-memory browser provider for headless runtime tests
 * (exercises the real createBotBrowserService state machine without spawning
 * an OS browser binary).
 */
function createFakeInteractiveProvider(tracker) {
  let tabs = [];
  let activePageId = null;
  let seq = 0;
  let docGen = 1;
  let closed = false;
  tracker.created += 1;

  return {
    async perform(input) {
      if (closed) throw new Error('provider closed');
      tracker.calls.push(input.action);
      if (input.action === 'status') {
        return {
          available: true,
          canStreamInteract: true,
          sessionId: 'sess-fake-1',
          pageId: activePageId,
          documentGeneration: docGen,
          tabs,
        };
      }
      if (input.action === 'open') {
        seq += 1;
        const pageId = `page-${seq}`;
        const url = input.url || 'https://example.com/';
        tabs = [...tabs, { id: pageId, title: 'Example', url }];
        activePageId = pageId;
        docGen += 1;
        return {
          available: true,
          canStreamInteract: true,
          sessionId: 'sess-fake-1',
          pageId,
          url,
          title: 'Example',
          documentGeneration: docGen,
          tabs,
        };
      }
      if (input.action === 'navigate') {
        const pageId = input.pageId || activePageId || 'page-1';
        const url = input.url || 'https://example.com/';
        tabs = tabs.some((t) => t.id === pageId)
          ? tabs.map((t) => (t.id === pageId ? { ...t, url } : t))
          : [...tabs, { id: pageId, title: 'Nav', url }];
        activePageId = pageId;
        docGen += 1;
        return {
          available: true,
          canStreamInteract: true,
          sessionId: 'sess-fake-1',
          pageId,
          url,
          title: 'Nav',
          documentGeneration: docGen,
          tabs,
        };
      }
      if (input.action === 'closeTab') {
        tabs = tabs.filter((tab) => tab.id !== input.pageId);
        if (activePageId === input.pageId) activePageId = tabs.at(-1)?.id ?? null;
        docGen += 1;
      }
      if (input.action === 'input') {
        return { ok: true, pageId: input.pageId || activePageId };
      }
      if (input.action === 'frame') {
        return {
          pageId: activePageId,
          documentGeneration: docGen,
          mimeType: 'image/jpeg',
          data: '/9j/2Q==',
          width: 1280,
          height: 800,
        };
      }
      if (input.action === 'snapshot') {
        return {
          pageId: activePageId,
          url: tabs.find((t) => t.id === activePageId)?.url ?? 'https://example.com/',
          title: 'Example',
          documentGeneration: docGen,
          snapshot: { text: 'Example heading', refs: {} },
        };
      }
      return {
        available: true,
        canStreamInteract: true,
        sessionId: 'sess-fake-1',
        pageId: activePageId,
        documentGeneration: docGen,
        tabs,
      };
    },
    async close() {
      if (!closed) {
        closed = true;
        tracker.closed += 1;
      }
    },
  };
}

test('browserControl normalizes supported actions and rejects spoofing or secrets', () => {
  for (const action of BROWSER_CONTROL_ACTIONS) {
    const base = { action, botId: 'bot-1' };
    if (action === 'navigate') base.url = 'https://console.cloud.google.com/';
    if (['input', 'select', 'closeTab'].includes(action)) base.pageId = 'page-1';
    if (action === 'input') Object.assign(base, { lease: 'fixture-lease', revision: 2, event: { kind: 'click', x: 0.5, y: 0.25 } });
    if (action === 'reload') base.ignoreCache = true;
    if (action === 'frame') {
      base.format = 'jpeg';
      base.quality = 80;
      base.revision = 2;
    }
    if (action === 'takeover') {
      base.resume = true;
      base.revision = 2;
    }
    if (action === 'open' || action === 'release') {
      base.pageId = 'page-1';
      base.revision = 2;
    }
    const normalized = normalizeBrowserControl(base);
    assert.equal(normalized.action, action);
    assert.equal(normalized.botId, 'bot-1');
    assert.deepEqual(normalizeBrowserControl(normalized), normalized);
    if (action === 'frame') assert.equal(normalized.quality, 80);
  }

  assert.deepEqual(normalizeBrowserControl({ action: 'takeover', botId: 'bot-1', shared: true }), {
    action: 'takeover', botId: 'bot-1', shared: true,
  });
  assert.throws(() => normalizeBrowserControl({ action: 'takeover', botId: 'bot-1', shared: 'true' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => normalizeBrowserControl({ action: 'status', botId: 'bot-1', shared: true }), { code: 'INVALID_ARGUMENT' });

  // Reject clientId/authority/actor/eval/cookie/CDP spoofing on browserControl
  for (const forbidden of [
    { action: 'status', botId: 'bot-1', clientId: 'local:victim' },
    { action: 'status', botId: 'bot-1', authority: { role: 'owner' } },
    { action: 'status', botId: 'bot-1', actor: 'owner' },
    { action: 'open', botId: 'bot-1', eval: 'alert(1)' },
    { action: 'open', botId: 'bot-1', cookies: [] },
    { action: 'input', botId: 'bot-1', event: { kind: 'click', x: 1.5, y: 0.2 } },
    { action: 'input', botId: 'bot-1', event: { kind: 'wheel', deltaX: 0, deltaY: 0 } },
    { action: 'navigate', botId: 'bot-1' },
  ]) {
    assert.throws(() => normalizeBrowserControl(forbidden), (err) => err?.code === 'INVALID_ARGUMENT');
  }

  // Error sanitization preserves real codes and never echoes secret text
  const browserErr = Object.assign(new Error('leak: my-secret-keystroke'), { code: 'BROWSER_LEASE_CONFLICT' });
  const safeBrowser = safeBrowserControlError(browserErr);
  assert.equal(safeBrowser.code, 'BROWSER_LEASE_CONFLICT');
  assert.doesNotMatch(safeBrowser.message, /my-secret-keystroke/);

});

test('respondGoogleApproval accepts one owner decision and rejects spoofed or malformed params', () => {
  const method = 'respondGoogleApproval';
  const challengeId = 'approval-1';
  for (const params of [{ challengeId, choice: 'allow' }, { challengeId, cancelled: true }]) {
    assert.deepEqual(normalizeControlCall(method, params), { method, params });
  }
  for (const params of [
    { challengeId },
    { challengeId, choice: ' ' },
    { challengeId, cancelled: true, choice: 'allow' },
    { challengeId, cancelled: 'true' },
    { challengeId: '账'.repeat(86), choice: 'allow' },
    { challengeId, choice: 'allow', requestState: 'upstream-only' },
    { challengeId, choice: 'allow', clientId: 'spoofed-client' },
    { challengeId, choice: 'allow', botId: 'forged-bot' },
  ]) {
    assert.throws(() => normalizeControlCall(method, params), { code: 'INVALID_ARGUMENT' });
  }
});

test('owner RPC registration, timeout budgets, real error codes, and outbox exclusion across protocol and bridges', () => {
  for (const method of ['browserControl', 'respondGoogleApproval']) {
    assert.equal(CONTROL_METHODS.includes(method), true);
    assert.equal(controlMethodVersion(method), 2);
  }
  assert.equal(controlMethodTimeoutMs('browserControl'), CONTROL_MEMORY_DEADLINE_MS);
  assert.equal(controlClientTimeoutMs('browserControl'), CONTROL_MEMORY_CLIENT_DEADLINE_MS);
  assert.equal(controlBrokerTimeoutMs('browserControl'), CONTROL_MEMORY_BROKER_DEADLINE_MS);
  assert.equal(controlMethodTimeoutMs('respondGoogleApproval'), CONTROL_TIMEOUT_MS);
  assert.equal(controlClientTimeoutMs('respondGoogleApproval'), CONTROL_CLIENT_TIMEOUT_MS);
  assert.equal(controlBrokerTimeoutMs('respondGoogleApproval'), CONTROL_CLIENT_TIMEOUT_MS);

  for (const code of [...BROWSER_ERROR_CODES, 'GOOGLE_APPROVAL_EXPIRED']) {
    assert.equal(CONTROL_ERROR_CODES.has(code), true, `CONTROL_ERROR_CODES missing ${code}`);
    assert.equal(BRIDGE_ERROR_CODES.has(code), true, `BRIDGE_ERROR_CODES missing ${code}`);
  }
  assert.equal(BROWSER_ERROR_CODES.includes('BROWSER_PAUSED_FOR_HUMAN'), true);
  assert.equal(BROWSER_ERROR_CODES.includes('BROWSER_LEASE_CONFLICT'), true);
  const browserCall = normalizeControlCall('browserControl', {
    action: 'input',
    botId: 'bot-1',
    pageId: 'page-1',
    lease: 'lease-token-1234',
    revision: 3,
    frameSeq: 2,
    event: { kind: 'text', text: 'hello' },
  });
  assert.equal(browserCall.method, 'browserControl');
  assert.equal(browserCall.params.event.kind, 'text');

  // Volatile RPCs must NEVER enter persistent desktop intent/outbox stores
  for (const [method, params] of [
    ['browserControl', { action: 'status', botId: 'bot-1' }],
    ['respondGoogleApproval', { challengeId: 'approval-1', choice: 'allow' }],
  ]) {
    assert.equal(INTENT_METHODS.has(method), false);
    assert.throws(() => normalizeDesktopUiState({
      version: 1,
      profiles: [],
      intents: [{ id: 'intent-1', profileId: 'prof-1', targetDeviceId: 'dev-1', method, params, outcome: 'unconfirmed' }],
    }), { code: 'INVALID_ARGUMENT' });
  }

  assert.equal(BRIDGE_CLIENT_OPERATIONS.has('call'), true);
  assert.equal(BRIDGE_CLIENT_OPERATIONS.has('center_admin_request'), true);
  const bridgeRs = fs.readFileSync(new URL('../../desktop/src-tauri/src/bridge.rs', import.meta.url), 'utf8');
  assert.match(bridgeRs, /"call"/);
  assert.match(bridgeRs, /"center_admin_request"/);
  assert.match(bridgeRs, /"browserControl"/);
});

test('runtime Bot Browser checks agent identity, isolates sensitive pages and preserves shared input and leases', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'pibot-runtime-browser-'));
  const host = openHost({ dataRoot: join(rootDir, 'host') });
  const providerTracker = { created: 0, closed: 0, calls: [] };
  const browserEvents = [];
  let browserClock = 10_000;
  let coordinator;
  try {
    const botA = host.createBot({ requestId: 'req-real-a', role: 'Bot A', cwd: rootDir });
    const botB = host.createBot({ requestId: 'req-real-b', role: 'Bot B', cwd: rootDir });
    let currentConvOwner = botA.botId;
    coordinator = await openRuntimeBrowserSetup({
      host,
      registry: { install() {} },
      getHarness: () => ({
        snapshot: async (doc) => doc === PrimaryIndex
          ? { byPrimary: { [botA.primaryConversationId]: 1, [botB.primaryConversationId]: 2 } }
          : null,
      }),
      getWorkContexts: () => null,
      resolveConversationBot: async () => currentConvOwner,
      isMaintenance: () => false,
      abortBotTurn: async () => {},
      context: {},
      onBrowserEvent: (event) => browserEvents.push(event),
      createBotBrowserService: (options) => createBotBrowserService({ ...options, now: () => browserClock, leaseTtlMs: 1_000 }),
      createBrowserProvider: () => createFakeInteractiveProvider(providerTracker),
    });

    const browserTool = coordinator.extensionsForBot(botA.botId).flatMap(({ tools }) => tools)
      .find(({ name }) => name === 'bot_browser');
    assert.ok(browserTool);
    const publishedDetails = [];
    const api = {
      conversationId: 1, taskId: 'task-1', callId: 'call-1',
      async details(payload) { publishedDetails.push(payload); },
    };
    const run = (input) => browserTool.execute(input, api, {});
    const ownerBrowser = (input) => coordinator.browserControl(
      { botId: botA.botId, ...input }, { clientId: 'local:desktop-1', transport: 'local' },
    );

    currentConvOwner = botB.botId;
    await assert.rejects(() => run({ action: 'status' }), { code: 'BOT_CONTEXT_REQUIRED' });
    currentConvOwner = botA.botId;
    const opened = await run({ action: 'open', url: 'https://example.com/' });
    assert.notEqual(opened.isError, true);
    const { pageId } = JSON.parse(opened.output[0].text);
    const shared = await ownerBrowser({ action: 'takeover', pageId, shared: true });
    assert.equal(shared.sharedInput, true);
    assert.equal(JSON.parse((await run({ action: 'status' })).output[0].text).pausedForHuman, false);
    assert.deepEqual(publishedDetails, [], 'shared input does not pause the Bot or open a takeover card');

    const signIn = await ownerBrowser({
      action: 'navigate', pageId, lease: shared.lease,
      url: 'https://accounts.google.com/v3/signin/identifier?service=cloudconsole',
    });
    assert.equal(signIn.sensitive, true);
    const blocked = await run({ action: 'snapshot' });
    assert.equal(JSON.parse(blocked.output[0].text).status, 'PAUSED_FOR_HUMAN');
    const card = normalizeToolPresentation(projectToolPresentation(publishedDetails.at(-1)));
    assert.equal(card.kind, 'google-browser-takeover');
    assert.equal(card.botId, botA.botId);

    const exclusive = await ownerBrowser({ action: 'takeover', pageId, force: true });
    const protectedPage = await ownerBrowser({
      action: 'navigate', pageId, lease: exclusive.lease, url: 'https://console.cloud.google.com/auth/clients/create',
    });
    assert.equal(protectedPage.secretRisk, true);
    await assert.rejects(() => ownerBrowser({ action: 'frame', pageId, lease: exclusive.lease }), {
      code: 'BROWSER_SECRET_STEP_BLOCKED',
    });
    await ownerBrowser({ action: 'navigate', pageId, lease: exclusive.lease, url: 'https://example.com/' });
    const returned = await ownerBrowser({ action: 'handback', pageId, lease: exclusive.lease });
    assert.equal(returned.phase, 'bot');
    assert.equal(returned.isHolder, false);
    assert.equal(returned.sensitive, false);
    assert.equal(JSON.parse((await run({ action: 'snapshot' })).output[0].text).pageId, pageId);

    await ownerBrowser({ action: 'takeover', pageId });
    browserClock += 1_001;
    assert.equal((await ownerBrowser({ action: 'status' })).reason, 'disconnected_hold');
    assert.ok(browserEvents.length > 0);
    assert.ok(browserEvents.every((event) => !Object.hasOwn(event, 'url')));
  } finally {
    await coordinator?.close();
    host.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
  assert.ok(providerTracker.created > 0);
  assert.equal(providerTracker.closed, providerTracker.created);
});

test('real openControlServer + control-client + local-control-adapter + relay host-control isolate client leases, never leak lease on status, and close cleanly without masking errors', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'pibot-real-control-http-'));
  const token = 'test_control_token_0123456789abcdef0123456789';
  const providerTracker = { created: 0, closed: 0, calls: [] };
  const centerRuntime = {
    snapshot: { protocol: 1 },
    installer: {},
    getClient: () => ({ providerAuth: async () => ({ auth: { apiKey: 'mock' }, source: 'center' }) }),
  };

  let server = null;
  let serverClosed = false;
  try {
    server = await openControlServer({
      port: 0,
      token,
      deferResume: true,
      dataRoot: join(rootDir, 'host-data'),
      // Skip external CUA desktop binary probe on CI while keeping the real Bot Browser service.
      nativeBridge: async () => ({}),
      centerRuntime,
      createBrowserProvider: () => createFakeInteractiveProvider(providerTracker),
    });

    await server.applyCenterSnapshot({
      protocol: 1,
      deviceId: server.deviceId,
      revision: 1,
      providers: [],
      models: {},
      bots: [],
    });
    await server.setCenterOnline(true);
    await server.restoreTurns();
    server.resume();

    // Two distinct authenticated local control clients + one local adapter for Relay
    const desktopCaller = { clientId: 'local:desktop-a', transport: 'local' };
    const clientA = createControlClient({
      url: server.url, token, clientId: desktopCaller.clientId, controlTransport: desktopCaller.transport,
    });
    const clientB = createControlClient({ url: server.url, token });
    const relayAdapter = createLocalControlAdapter({ url: server.url, token });

    const createdBot = await clientA.createBot({
      requestId: 'req-real-http-bot',
      role: 'RealTransportBot',
      cwd: rootDir,
      makePrimary: true,
    });
    const botId = createdBot.botId;

    // Real browserControl multi-client lease isolation:
    // Client A opens a page and takes over -> receives lease token.
    const opened = await clientA.browserControl({ action: 'open', botId, url: 'https://example.com/' });
    assert.equal(opened.available, true);
    assert.ok(opened.pageId);

    const takenByA = await clientA.browserControl({
      action: 'takeover',
      botId,
      pageId: opened.pageId,
      holderLabel: 'Desktop-A',
    });
    assert.equal(takenByA.phase, 'human');
    assert.equal(takenByA.isLeaseHolder, true);
    assert.equal(typeof takenByA.lease, 'string');
    assert.ok(takenByA.lease.length >= 8);
    const target = { kind: 'browser', botId, pageId: takenByA.pageId, sessionId: takenByA.sessionId, lease: takenByA.lease };
    const localFrames = relayAdapter.live(server.deviceId, target, { caller: desktopCaller });
    try {
      const firstFrame = await localFrames.next();
      assert.equal(firstFrame.value.type, 'browser-frame');
      assert.equal(firstFrame.value.frame.pageId, takenByA.pageId);
    } finally {
      await localFrames.return();
    }
    const staleFrames = relayAdapter.live(server.deviceId, { ...target, sessionId: 'different-session' }, { caller: desktopCaller });
    await assert.rejects(() => staleFrames.next(), { code: 'BROWSER_STALE_PAGE' });

    // Client B queries status -> MUST NOT receive lease token and MUST NOT be lease holder.
    const statusByB = await clientB.browserControl({ action: 'status', botId });
    assert.equal(statusByB.phase, 'human');
    assert.equal(statusByB.isLeaseHolder, false);
    assert.equal(statusByB.lease, undefined);

    // Client B trying to send input (even with Client A's token) MUST fail with BROWSER_LEASE_CONFLICT.
    await assert.rejects(
      () =>
        clientB.browserControl({
          action: 'input',
          botId,
          pageId: takenByA.pageId,
          lease: takenByA.lease,
          revision: takenByA.revision,
          event: { kind: 'click', x: 0.5, y: 0.5 },
        }),
      (err) => err?.code === 'BROWSER_LEASE_CONFLICT',
    );

    // Client B trying non-force takeover MUST fail with BROWSER_LEASE_CONFLICT.
    await assert.rejects(
      () => clientB.browserControl({ action: 'takeover', botId, holderLabel: 'Desktop-B' }),
      (err) => err?.code === 'BROWSER_LEASE_CONFLICT',
    );

    // Remote Relay client C via real createHostControlReceiver carries authenticated fromDeviceId:
    const relayReplies = [];
    const receiver = createHostControlReceiver({
      deviceId: server.deviceId,
      execute: relayAdapter,
      send: (frame) => {
        relayReplies.push(frame);
        return true;
      },
    });
    const waitReply = (routeId) =>
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const poll = () => {
          const hit = relayReplies.find((f) => f.routeId === routeId);
          if (hit) return resolve(hit);
          if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${routeId}`));
          setTimeout(poll, 10);
        };
        poll();
      });

    receiver.handle({
      type: 'control-request',
      routeId: 'route-status-c',
      fromDeviceId: 'remote-android-client-c',
      method: 'browserControl',
      params: { action: 'status', botId },
    });
    const statusReplyC = await waitReply('route-status-c');
    assert.equal(statusReplyC.ok, true);
    assert.equal(statusReplyC.result.isLeaseHolder, false);
    assert.equal(statusReplyC.result.lease, undefined);

    // Explicit preemption from remote Relay client C transfers lease away from Client A.
    receiver.handle({
      type: 'control-request',
      routeId: 'route-preempt-c',
      fromDeviceId: 'remote-android-client-c',
      method: 'browserControl',
      params: { action: 'takeover', botId, preempt: true, holderLabel: 'Android-C' },
    });
    const preemptReplyC = await waitReply('route-preempt-c');
    assert.equal(preemptReplyC.ok, true);
    assert.equal(preemptReplyC.result.phase, 'human');
    assert.equal(preemptReplyC.result.isLeaseHolder, true);
    assert.equal(typeof preemptReplyC.result.lease, 'string');
    assert.notEqual(preemptReplyC.result.lease, takenByA.lease);

    const approval = { challengeId: 'unknown-approval', choice: 'allow' };
    await assert.rejects(clientA.respondGoogleApproval(approval), { code: 'GOOGLE_APPROVAL_EXPIRED' });
    receiver.handle({
      type: 'control-request', routeId: 'route-google-approval',
      fromDeviceId: 'remote-android-client-c', method: 'respondGoogleApproval', params: approval,
    });
    assert.deepEqual(await waitReply('route-google-approval'), {
      type: 'control-result', routeId: 'route-google-approval', ok: false,
      code: 'GOOGLE_APPROVAL_EXPIRED', outcome: 'responded',
    });

    // Unknown bot rejected cleanly across adapter with BOT_NOT_FOUND + outcome 'responded'.
    await assert.rejects(
      () => relayAdapter(server.deviceId, 'browserControl', { action: 'status', botId: 'unknown-bot-id' }),
      (err) => err?.code === 'BOT_NOT_FOUND' && err?.outcome === 'responded',
    );

    // Explicit close inside try so any failure is never masked by finally.
    await server.close();
    serverClosed = true;
    assert.equal(providerTracker.created >= 1, true);
    assert.equal(providerTracker.closed, providerTracker.created);
  } finally {
    if (server && !serverClosed) {
      await server.close().catch(() => {});
    }
    rmSync(rootDir, { recursive: true, force: true });
  }
});
