// Regression tests for Mobile Tauri IPC priority-lane scheduler, Singleflight
// read coalescing, safe not-sent busy retry, center-change DOM event bridging
// into shared task/bot-directory change feeds, and Android Node bridge 64-call
// concurrency + delta sync ops + center_event forwarding.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  CENTER_BOT_DIRECTORY_CHANGED_EVENT,
  CENTER_HOST_CAPABILITIES_EVENT,
  CENTER_HOST_EVENTS_PROTOCOL,
  CENTER_TASK_CHANGES_PATH,
  CENTER_TASKS_CHANGED_EVENT,
} from '../../center-contract/host-events.js';
import {
  BRIDGE_CENTER_EVENTS,
  BRIDGE_CLIENT_OPERATIONS,
  BRIDGE_MAX_CONTROL_CALLS,
  encodeCenterEventFrame,
} from '../../host-core/android-bridge-protocol.js';
import { createAndroidBridge } from '../../host-core/android-runtime.js';
import { openRelayRegistry } from '../../host-core/relay-registry.js';
import { openRelayServer } from '../../host-core/relay-server.js';
import {
  DESKTOP_BOT_DIRECTORY_EVENTS,
  createDesktopBotDirectoryChangeFeed,
} from '../../desktop/web/src/botDirectoryFeed.ts';
import {
  DESKTOP_TASK_EVENTS,
  createDesktopTaskChangeFeed,
} from '../../desktop/web/src/taskChangeFeed.ts';
import { createDesktopFilesTransport } from '../../desktop/web/src/centerFilesApi.ts';
import { createWebFilesTransport } from '../src/center-files/webTransport.ts';
import {
  MAX_CONCURRENT_IPC,
  P0_RESERVED,
  classifyIpcPriority,
  createMobileFilesTransport,
  createTauriBotHost,
  listenCenterChange,
  mobileClientRequest,
  mobileLocalRequest,
  mobileUiSettings,
  onboardingAction,
  phoneAppSettings,
} from '../src/native/tauri-host.ts';

const settle = () => new Promise((resolve) => setImmediate(resolve));

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function removeDirSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function waitFor(predicate, { timeoutMs = 6000, intervalMs = 15, label = 'condition' } = {}) {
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

function attachJsonlReader(stream) {
  const frames = [];
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        frames.push(JSON.parse(line));
      }
    }
  });
  return {
    frames,
    waitForFrame(predicate, label, timeoutMs = 6000) {
      return waitFor(() => frames.find(predicate), { timeoutMs, label });
    },
  };
}

function installMockTauriWindow(t, invokeHandler) {
  const target = new EventTarget();
  const callbacks = new Map();
  let nextCbId = 1;
  const internals = {
    invoke: (cmd, args, options) => invokeHandler(cmd, args, options),
    transformCallback(fn, once = false) {
      const id = nextCbId++;
      callbacks.set(id, { fn, once });
      return id;
    },
    unregisterCallback(id) {
      callbacks.delete(id);
    },
  };
  const win = {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    __TAURI_INTERNALS__: internals,
  };

  const saved = new Map();
  for (const key of ['window', '__TAURI_INTERNALS__', 'isTauri']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: win });
  Object.defineProperty(globalThis, '__TAURI_INTERNALS__', {
    configurable: true,
    writable: true,
    value: internals,
  });

  t.after(() => {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });
  return { win, target, callbacks };
}

test('only Android passes through a single Center Files resolve response', async (t) => {
  const ids = Array.from({ length: 32 }, (_, i) =>
    `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
  );
  const mixed = ['', 17, 'not-a-uuid', ids[0], ids[0]];
  const raw = { libraryId: 'lib', items: null, extra: true };
  const normalized = { libraryId: 'lib', items: [] };
  const calls = [];
  installMockTauriWindow(t, (command, args) => {
    calls.push([command, args]);
    return raw;
  });
  globalThis.isTauri = true;
  t.mock.method(globalThis, 'fetch', async url => {
    const request = new URL(url, 'https://center.test');
    calls.push([request.pathname, request.searchParams.get('ids')]);
    return Response.json(raw);
  });

  const web = createWebFilesTransport({ getCsrfToken: () => null });
  assert.equal(await createMobileFilesTransport().resolve([...mixed, ...ids]), raw);
  assert.deepEqual(await createDesktopFilesTransport().resolve(mixed), normalized);
  assert.deepEqual(await web.resolve(mixed), normalized);
  assert.deepEqual(calls, [
    ['mobile_host_request', { method: 'centerFilesResolve', params: { ids } }],
    ['desktop_files_resolve', { ids: ['not-a-uuid', ids[0]] }],
    ['/api/files/resolve', `17,not-a-uuid,${ids[0]}`],
  ]);
});

test('desktop file commands map parameter and callback errors, not readiness or listener errors', async (t) => {
  const failure = new Error('test failure');
  const fail = () => {
    throw failure;
  };
  installMockTauriWindow(t, command => {
    if (command === 'plugin:event|listen') throw failure;
    assert.equal(command, 'desktop_files_pick_and_upload');
    return { skipped: ['directory'] };
  });
  globalThis.isTauri = true;

  const desktop = createDesktopFilesTransport({ onSkipped: fail });
  const mapped = { name: 'DesktopRemoteError', code: 'INTERNAL', message: 'INTERNAL: test failure' };
  const params = {
    get q() {
      throw failure;
    },
  };
  await assert.rejects(desktop.list(params), mapped);
  await assert.rejects(desktop.pickAndUpload(), mapped);
  await assert.rejects(desktop.pickAndUpload(() => {}), error => error === failure);
  const unavailable = createDesktopFilesTransport({ isAvailable: fail });
  await assert.rejects(unavailable.resolve([]), error => error === failure);
});

test('tauri-host classifyIpcPriority maps bypass, P0 interactive/mutations, P1 handshake/reads, P2 directory/sync, and P3 maintenance', () => {
  assert.equal(MAX_CONCURRENT_IPC, 12);
  assert.equal(P0_RESERVED, 3);

  for (const method of [
    'haptic',
    'hide',
    'reconnect',
    'pause',
    'cancelObservation',
    'clientUnobserve',
    'updateCancel',
    'centerFilesCancel',
    'pickImages',
    'centerFilesPickAndUpload',
    'scanPairingCode',
  ]) {
    assert.equal(classifyIpcPriority(method), 'bypass', `bypass: ${method}`);
  }

  // P0: interactive actions & mutations
  assert.equal(classifyIpcPriority('start'), 0);
  assert.equal(classifyIpcPriority('saveCenterSettings'), 0);
  assert.equal(classifyIpcPriority('settingsSet'), 0);
  assert.equal(classifyIpcPriority('clipboardSync', { action: 'sendNow' }), 0);
  assert.equal(classifyIpcPriority('phoneAppSettings', { group: 'notesRead', enabled: false, binding: 'local' }), 0);
  assert.equal(classifyIpcPriority('call', { method: 'submit', params: {} }), 0);
  assert.equal(classifyIpcPriority('call', { method: 'manageTasks', params: { action: 'create' } }), 0);
  assert.equal(classifyIpcPriority('clientRequest', { op: 'pending_send', params: {} }), 0);
  assert.equal(classifyIpcPriority('clientRequest', { op: 'global_tasks', params: { action: 'delete' } }), 0);
  assert.equal(classifyIpcPriority('clientRequest', { op: 'call', params: { method: 'submit' } }), 0);

  // P1: core handshake & primary read / live
  assert.equal(classifyIpcPriority('snapshot'), 1);
  assert.equal(classifyIpcPriority('status'), 1);
  assert.equal(classifyIpcPriority('centerSettings'), 1);
  assert.equal(classifyIpcPriority('observe', { target: { kind: 'primary', botId: 'b1' } }), 1);
  assert.equal(classifyIpcPriority('clientObserve', { target: { kind: 'connection' } }), 1);
  assert.equal(classifyIpcPriority('call', { method: 'listBots' }), 1);
  assert.equal(classifyIpcPriority('clientRequest', { op: 'center_status', params: {} }), 1);

  // P2: scope directory, bot directory & task delta sync
  assert.equal(classifyIpcPriority('observe', { target: { kind: 'scopes', scopeKind: 'room' } }), 2);
  assert.equal(classifyIpcPriority('clientObserve', { target: { kind: 'scopes', scopeKind: 'room' } }), 2);
  assert.equal(classifyIpcPriority('call', { method: 'listScopeStates' }), 2);
  assert.equal(classifyIpcPriority('call', { method: 'manageTasks', params: { action: 'list' } }), 2);
  assert.equal(classifyIpcPriority('clientRequest', { op: 'bot_directory', params: {} }), 2);
  assert.equal(classifyIpcPriority('clientRequest', { op: 'bot_sync', params: {} }), 2);
  assert.equal(classifyIpcPriority('clientRequest', { op: 'global_task_changes', params: {} }), 2);
  assert.equal(classifyIpcPriority('clientRequest', { op: 'global_tasks', params: { action: 'list' } }), 2);

  // P3: background maintenance
  assert.equal(classifyIpcPriority('uiSettings'), 3);
  assert.equal(classifyIpcPriority('updateStatus'), 3);
  assert.equal(classifyIpcPriority('updateCheck'), 3);
  assert.equal(classifyIpcPriority('centerFilesList'), 3);
  assert.equal(classifyIpcPriority('clipboardSync', { action: 'status' }), 3);
  assert.equal(classifyIpcPriority('phoneAppSettings'), 3);
  assert.equal(classifyIpcPriority('clientRequest', { op: 'center_bot_avatar_get', params: {} }), 3);
});

test('tauri-host priority lane scheduler lets P0 use reserved slots and jump ahead of queued P2/P3 bursts while bypass skips queue', async (t) => {
  const dispatched = [];
  installMockTauriWindow(t, (cmd, args) => {
    assert.equal(cmd, 'mobile_host_request');
    const gate = createDeferred();
    dispatched.push({ method: args.method, params: args.params, gate });
    return gate.promise;
  });

  const host = createTauriBotHost();
  const nonP0Cap = MAX_CONCURRENT_IPC - P0_RESERVED; // 9
  const pending = [];

  // 1) Fill all 9 non-P0 slots with P3 background preview reads (distinct params -> not singleflight).
  for (let i = 0; i < nonP0Cap; i += 1) {
    pending.push(mobileLocalRequest('centerFilesPreview', { fileId: `f-${i}` }));
  }
  await settle();
  assert.equal(dispatched.length, nonP0Cap);

  // 2) Queue 2 more P3 calls followed by 1 P2 call -> all 3 must wait because non-P0 slots (9) are full.
  pending.push(mobileLocalRequest('centerFilesPreview', { fileId: 'f-queued-p3-a' }));
  pending.push(mobileLocalRequest('centerFilesPreview', { fileId: 'f-queued-p3-b' }));
  pending.push(mobileClientRequest('bot_directory', { seq: 1 }));
  await settle();
  assert.equal(dispatched.length, nonP0Cap);

  // 3) Fire 3 P0 interactive/mutating calls -> all 3 dispatch IMMEDIATELY into the 3 reserved P0 slots!
  pending.push(host.saveCenterSettings({ input: { url: 'https://center.test', deviceToken: 'tok', ca: '' } }));
  pending.push(host.call({ method: 'submit', params: { botId: 'b1', text: 'hello' } }));
  pending.push(mobileClientRequest('pending_send', { id: 'p-1' }));
  await settle();
  assert.equal(dispatched.length, MAX_CONCURRENT_IPC);
  assert.deepEqual(
    dispatched.slice(nonP0Cap).map((d) => d.method),
    ['saveCenterSettings', 'call', 'clientRequest'],
  );

  // 4) Fire a 4th P0 call (queued at 12/12) and a bypass cleanup call (executes immediately even at 12/12).
  pending.push(host.settingsSet({ input: { expectedRevision: 1, settings: {} } }));
  pending.push(host.cancelObservation({ observationId: 'obs-urgent' }));
  await settle();
  assert.equal(dispatched.length, MAX_CONCURRENT_IPC + 1);
  assert.equal(dispatched.at(-1).method, 'cancelObservation');

  // 5) Complete 1 in-flight P3 slot (12 -> 11): the 4th P0 call jumps strictly AHEAD of earlier-queued P2/P3!
  dispatched[0].gate.resolve({ kind: 'none' });
  await settle();
  assert.equal(dispatched.length, MAX_CONCURRENT_IPC + 2);
  assert.equal(dispatched.at(-1).method, 'settingsSet');

  // 6) Complete 4 more in-flight slots so non-P0 count drops below 9 -> queued P2 (bot_directory)
  //    jumps strictly AHEAD of earlier-queued P3 (f-queued-p3-a / f-queued-p3-b)!
  dispatched[1].gate.resolve({ kind: 'none' });
  dispatched[2].gate.resolve({ kind: 'none' });
  dispatched[3].gate.resolve({ kind: 'none' });
  dispatched[4].gate.resolve({ kind: 'none' });
  await settle();
  assert.equal(dispatched.length, MAX_CONCURRENT_IPC + 3);
  assert.equal(dispatched.at(-1).method, 'clientRequest');
  assert.equal(dispatched.at(-1).params.op, 'bot_directory');

  // 7) Complete 2 more slots -> the two queued P3 calls drain in FIFO order.
  dispatched[5].gate.resolve({ kind: 'none' });
  dispatched[6].gate.resolve({ kind: 'none' });
  await settle();
  assert.equal(dispatched.length, MAX_CONCURRENT_IPC + 5);
  assert.equal(dispatched[dispatched.length - 2].params.fileId, 'f-queued-p3-a');
  assert.equal(dispatched[dispatched.length - 1].params.fileId, 'f-queued-p3-b');

  // Resolve all remaining in-flight invokes cleanly so scheduler returns to idle (0 in-flight).
  for (const item of dispatched) {
    item.gate.resolve(item.method === 'clientRequest' ? { value: { ok: true } } : { ok: true });
  }
  await Promise.all(pending);
});

test('phone settings may retry discovery, never local grants or system permission prompts', async (t) => {
  const calls = [];
  installMockTauriWindow(t, (_cmd, { method, params }) => {
    calls.push({ method, params });
    if (calls.length === 2) return { state: 'permission', enabled: [] };
    throw { code: 'RPC_BUSY', outcome: 'not-sent' };
  });
  assert.equal((await phoneAppSettings()).state, 'permission');
  const grant = { group: 'calendarWrite', enabled: true, binding: 'phone' };
  await assert.rejects(phoneAppSettings(grant), { code: 'RPC_BUSY' });
  const groups = ['expressWrite', 'expressDelete', 'locationRead'];
  const actions = ['shizuku-permission', 'location-permission', 'location-settings', 'location-app-settings'];
  for (const group of groups) await assert.rejects(phoneAppSettings({ ...grant, group }), { code: 'RPC_BUSY' });
  for (const action of actions) await assert.rejects(onboardingAction(action), { code: 'RPC_BUSY' });
  assert.deepEqual(calls, [
    { method: 'phoneAppSettings', params: {} },
    { method: 'phoneAppSettings', params: {} },
    { method: 'phoneAppSettings', params: grant },
    ...groups.map(group => ({ method: 'phoneAppSettings', params: { ...grant, group } })),
    ...actions.map(action => ({ method: 'onboardingAction', params: { action } })),
  ]);
});

test('tauri-host singleflight coalesces concurrent identical reads and safe retry backs off only on not-sent busy reads', async (t) => {
  const gatesByKey = new Map();
  const countsByKey = new Map();
  let busyAttempts = new Map();

  const origRandom = Math.random;
  Math.random = () => 0;
  t.after(() => { Math.random = origRandom; });

  installMockTauriWindow(t, (cmd, args) => {
    assert.equal(cmd, 'mobile_host_request');
    const key = args.method === 'clientRequest'
      ? `clientRequest:${args.params.op}:${JSON.stringify(args.params.params ?? {})}`
      : args.method === 'call'
        ? `call:${args.params.method}`
        : args.method;
    countsByKey.set(key, (countsByKey.get(key) ?? 0) + 1);

    if (busyAttempts.has(key)) {
      const plan = busyAttempts.get(key);
      const next = plan.shift();
      if (next && next.reject) {
        return Promise.reject(next.reject);
      }
      return Promise.resolve(next ? next.resolve : { ok: true });
    }

    let list = gatesByKey.get(key);
    if (!list) {
      list = [];
      gatesByKey.set(key, list);
    }
    const gate = createDeferred();
    list.push(gate);
    return gate.promise;
  });

  const host = createTauriBotHost();

  // 1) Concurrent identical status / snapshot / uiSettings / center_status({}) coalesce into 1 invoke each;
  //    center_status({ probe: true }) is NOT coalesced.
  const statusPromises = [host.status(), host.status(), host.status(), host.status()];
  const snapPromises = [host.snapshot(), host.snapshot(), host.snapshot()];
  const uiPromises = [mobileUiSettings(), mobileUiSettings(), mobileUiSettings()];
  const centerStatusPromises = [
    mobileClientRequest('center_status', {}),
    mobileClientRequest('center_status', {}),
  ];
  const probePromises = [
    mobileClientRequest('center_status', { probe: true }),
    mobileClientRequest('center_status', { probe: true }),
  ];

  await settle();
  assert.equal(countsByKey.get('status'), 1);
  assert.equal(countsByKey.get('snapshot'), 1);
  assert.equal(countsByKey.get('uiSettings'), 1);
  assert.equal(countsByKey.get('clientRequest:center_status:{}'), 1);
  assert.equal(countsByKey.get('clientRequest:center_status:{"probe":true}'), 2);

  gatesByKey.get('status')[0].resolve({ running: true });
  gatesByKey.get('snapshot')[0].resolve({ phase: 'running', deviceId: 'dev-1' });
  gatesByKey.get('uiSettings')[0].resolve({ language: 'zh', appearance: 'dark' });
  gatesByKey.get('clientRequest:center_status:{}')[0].resolve({ value: { state: 'ready' } });
  for (const g of gatesByKey.get('clientRequest:center_status:{"probe":true}')) {
    g.resolve({ value: { state: 'ready', probed: true } });
  }

  const statuses = await Promise.all(statusPromises);
  assert.deepEqual(statuses.map((s) => s.running), [true, true, true, true]);
  const snaps = await Promise.all(snapPromises);
  assert.deepEqual(snaps.map((s) => s.deviceId), ['dev-1', 'dev-1', 'dev-1']);
  const uis = await Promise.all(uiPromises);
  assert.deepEqual(uis.map((u) => u.language), ['zh', 'zh', 'zh']);
  const centerStatuses = await Promise.all(centerStatusPromises);
  assert.deepEqual(centerStatuses.map((c) => c.state), ['ready', 'ready']);
  await Promise.all(probePromises);

  // After settlement, a subsequent status() triggers a fresh invoke.
  await settle();
  const nextStatus = host.status();
  await settle();
  assert.equal(countsByKey.get('status'), 2);
  gatesByKey.get('status')[1].resolve({ running: false });
  assert.equal((await nextStatus).running, false);

  // 2) Safe retry: idempotent read retries on RPC_BUSY + outcome='not-sent' and succeeds on attempt 2.
  countsByKey.clear();
  busyAttempts = new Map([
    ['snapshot', [
      { reject: { code: 'RPC_BUSY', outcome: 'not-sent', message: 'busy' } },
      { resolve: { phase: 'running', deviceId: 'dev-retried' } },
    ]],
    ['call:submit', [
      { reject: { code: 'RPC_BUSY', outcome: 'not-sent', message: 'busy' } },
      { resolve: { ok: true } },
    ]],
    ['status', [
      { reject: { code: 'RPC_BUSY', outcome: 'unconfirmed', message: 'ambiguous' } },
      { resolve: { running: true } },
    ]],
  ]);

  const retriedSnap = await host.snapshot();
  assert.equal(retriedSnap.deviceId, 'dev-retried');
  assert.equal(countsByKey.get('snapshot'), 2);

  // Mutations MUST NEVER retry even on not-sent RPC_BUSY.
  await assert.rejects(
    () => host.call({ method: 'submit', params: { botId: 'b1', text: 'do-not-replay' } }),
    (err) => err?.code === 'RPC_BUSY' && err?.outcome === 'not-sent',
  );
  assert.equal(countsByKey.get('call:submit'), 1);

  // Reads with outcome='unconfirmed' MUST NEVER retry.
  await assert.rejects(
    () => host.status(),
    (err) => err?.code === 'RPC_BUSY' && err?.outcome === 'unconfirmed',
  );
  assert.equal(countsByKey.get('status'), 1);
});

test('tauri-host center-change envelope dispatches pibot DOM CustomEvents and feeds task/bot-directory change feeds on mobile', async (t) => {
  let capturedChannel = null;
  const ackedIds = [];
  let unlistened = 0;

  const { win } = installMockTauriWindow(t, async (cmd, args) => {
    if (cmd === 'mobile_host_listen') {
      capturedChannel = args.onEvent;
      return { listening: true, streamId: 'mobile-stream:1' };
    }
    if (cmd === 'mobile_host_ack') {
      ackedIds.push(args.deliveryId);
      return { acknowledged: true };
    }
    if (cmd === 'mobile_host_unlisten') {
      unlistened += 1;
      return {};
    }
    if (cmd === 'plugin:event|listen') {
      // Simulate Android mobile shell where desktop plugin:event is not registered.
      throw new Error('plugin:event unavailable on mobile');
    }
    throw new Error(`unexpected command: ${cmd}`);
  });

  const domEvents = [];
  for (const name of [
    DESKTOP_TASK_EVENTS.changed,
    DESKTOP_BOT_DIRECTORY_EVENTS.changed,
    DESKTOP_TASK_EVENTS.capabilities,
  ]) {
    win.addEventListener(name, () => domEvents.push(name));
  }

  createTauriBotHost();
  const rawCenterChanges = [];
  const handle = await listenCenterChange((ev) => rawCenterChanges.push(ev));
  assert.ok(capturedChannel && typeof capturedChannel.onmessage === 'function');

  const taskFeed = createDesktopTaskChangeFeed(async () => ({
    supported: true,
    epoch: 'ep-mobile',
    seq: 1,
    reset: false,
    tasks: [],
    removedIds: [],
  }));
  const dirFeed = createDesktopBotDirectoryChangeFeed();
  assert.ok(taskFeed, 'createDesktopTaskChangeFeed should be enabled via window DOM events on mobile');
  assert.ok(dirFeed, 'createDesktopBotDirectoryChangeFeed should be enabled via window DOM events on mobile');

  const taskSignals = [];
  const dirSignals = [];
  const unsubTask = taskFeed.subscribe((sig) => taskSignals.push(sig));
  const unsubDir = dirFeed.subscribe((sig) => dirSignals.push(sig));

  // Deliver all 3 whitelisted center-change events plus an unknown event name over the Tauri Channel.
  capturedChannel.onmessage({
    deliveryId: 'mobile-stream:1:1',
    event: 'center-change',
    data: { name: 'tasks-changed' },
  });
  // Duplicate tasks-changed in the same microtask is coalesced by taskChangeFeed.
  capturedChannel.onmessage({
    deliveryId: 'mobile-stream:1:2',
    event: 'center-change',
    data: { name: 'tasks-changed' },
  });
  capturedChannel.onmessage({
    deliveryId: 'mobile-stream:1:3',
    event: 'center-change',
    data: { name: 'bot-directory-changed' },
  });
  capturedChannel.onmessage({
    deliveryId: 'mobile-stream:1:4',
    event: 'center-change',
    data: { name: 'capabilities' },
  });
  capturedChannel.onmessage({
    deliveryId: 'mobile-stream:1:5',
    event: 'center-change',
    data: { name: 'ignored-unknown' },
  });

  await settle();
  assert.deepEqual(domEvents, [
    'pibot:tasks-changed',
    'pibot:tasks-changed',
    'pibot:bot-directory-changed',
    'pibot:center-capabilities',
  ]);
  assert.deepEqual(taskSignals, ['changed', 'capabilities']);
  assert.deepEqual(dirSignals, ['changed', 'capabilities']);
  assert.deepEqual(
    rawCenterChanges.map((ev) => ev.name),
    ['tasks-changed', 'tasks-changed', 'bot-directory-changed', 'capabilities', 'ignored-unknown'],
  );
  assert.deepEqual(ackedIds, [
    'mobile-stream:1:1',
    'mobile-stream:1:2',
    'mobile-stream:1:3',
    'mobile-stream:1:4',
    'mobile-stream:1:5',
  ]);

  // After microtask cooldown clears, a subsequent tasks-changed delivers again.
  capturedChannel.onmessage({
    deliveryId: 'mobile-stream:1:6',
    event: 'center-change',
    data: { name: 'tasks-changed' },
  });
  await settle();
  assert.deepEqual(taskSignals, ['changed', 'capabilities', 'changed']);

  unsubTask();
  unsubDir();
  await handle.remove();
  assert.equal(unlistened, 1);
});

test('a change subscription coalesces Tauri and DOM signals and releases late listeners', async (t) => {
  const native = new Map();
  const removed = [];
  const { win, callbacks } = installMockTauriWindow(t, (cmd, { event, handler }) => {
    if (cmd === 'plugin:event|listen') {
      native.set(event, callbacks.get(handler).fn);
      return handler;
    }
    if (cmd === 'plugin:event|unlisten') removed.push(event);
  });
  globalThis.isTauri = true;
  win.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };

  const { changed, capabilities } = DESKTOP_BOT_DIRECTORY_EVENTS;
  const signals = [];
  const unsubscribe = createDesktopBotDirectoryChangeFeed().subscribe((signal) => signals.push(signal));
  native.get(changed)();
  win.dispatchEvent(new Event(capabilities));
  win.dispatchEvent(new Event(changed));
  unsubscribe();
  await settle();
  native.get(changed)();
  assert.deepEqual(signals, ['changed', 'capabilities']);
  assert.deepEqual(removed.sort(), [changed, capabilities].sort());
});

test('android-runtime forwards tasks-changed/bot-directory-changed/capabilities center_events, allows global_task_changes & bot_sync, and supports 64 concurrent control calls', { timeout: 20_000 }, async () => {
  // 1) Protocol contract checks
  assert.equal(BRIDGE_MAX_CONTROL_CALLS, 64);
  assert.equal(BRIDGE_CLIENT_OPERATIONS.has('global_task_changes'), true);
  assert.equal(BRIDGE_CLIENT_OPERATIONS.has('bot_sync'), true);
  for (const ev of [
    'client-release-published',
    'files-changed',
    CENTER_TASKS_CHANGED_EVENT,
    CENTER_BOT_DIRECTORY_CHANGED_EVENT,
    CENTER_HOST_CAPABILITIES_EVENT,
  ]) {
    assert.equal(BRIDGE_CENTER_EVENTS.has(ev), true, `BRIDGE_CENTER_EVENTS missing ${ev}`);
  }
  assert.equal(BRIDGE_CENTER_EVENTS.has('config-changed'), false);
  assert.deepEqual(encodeCenterEventFrame('tasks-changed'), { type: 'center_event', event: 'tasks-changed' });

  // 2) Live createAndroidBridge client-mode integration test
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-android-bridge-64-'));
  const relayRoot = path.join(root, 'relay');
  const clientDataRoot = path.join(root, 'client');
  fs.mkdirSync(relayRoot, { recursive: true });
  fs.mkdirSync(clientDataRoot, { recursive: true });

  const cred = { deviceId: 'android-bridge-64-dev', token: randomBytes(32).toString('base64url') };
  const reg = openRelayRegistry({ dataRoot: relayRoot });
  try {
    reg.register(cred);
  } finally {
    reg.close();
  }

  let relay = null;
  let server = null;
  const sseStreams = [];
  let changesGate = null;
  let taskChangesHits = 0;
  let botDirHits = 0;

  const input = new PassThrough();
  const output = new PassThrough();
  const diagnostics = new PassThrough();
  input.on('error', () => {});
  output.on('error', () => {});
  diagnostics.on('error', () => {});
  diagnostics.resume();
  const reader = attachJsonlReader(output);

  const bridge = createAndroidBridge({ input, output, diagnostics, exitOnClose: false });
  const runPromise = bridge.run();

  try {
    relay = await openRelayServer({ dataRoot: relayRoot, port: 0, listenHost: '127.0.0.1' });
    server = http.createServer(async (req, res) => {
      if (req.url === '/api/host/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
        res.write('event: heartbeat\ndata: {}\n\n');
        res.write(
          `event: ${CENTER_HOST_CAPABILITIES_EVENT}\ndata: ${JSON.stringify({
            protocol: CENTER_HOST_EVENTS_PROTOCOL,
            events: [CENTER_TASKS_CHANGED_EVENT, CENTER_BOT_DIRECTORY_CHANGED_EVENT],
          })}\n\n`,
        );
        sseStreams.push(res);
        return;
      }
      if (req.url === '/api/host/connection') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ linkUrl: relay.url }));
        return;
      }
      if (req.url === CENTER_TASK_CHANGES_PATH && req.method === 'POST') {
        taskChangesHits += 1;
        // Drain body cleanly before optional gate.
        for await (const _chunk of req) { /* consume */ }
        const gate = changesGate;
        if (gate) await gate.promise;
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          epoch: 'android-task-ep-1',
          seq: 1,
          reset: true,
          tasks: [],
          removedIds: [],
        }));
        return;
      }
      if (req.url?.startsWith('/api/host/bot-directory') && req.method === 'GET') {
        botDirHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          epoch: 'android-dir-ep-1',
          seq: 2,
          mode: 'snapshot',
          devices: [{ deviceId: cred.deviceId, name: 'Android Phone', platform: 'android', online: false }],
          bots: [],
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const centerUrl = `http://127.0.0.1:${server.address().port}`;

    input.write(JSON.stringify({ type: 'init', protocol: 1, mode: 'client', dataRoot: clientDataRoot }) + '\n');
    const readyFrame = await reader.waitForFrame((f) => f.type === 'ready', 'android bridge ready');
    assert.equal(readyFrame.protocol, 1);

    input.write(JSON.stringify({
      type: 'call',
      id: 'call-connect',
      method: 'center_connect',
      params: { url: centerUrl, deviceId: cred.deviceId, deviceToken: cred.token },
    }) + '\n');
    const connFrame = await reader.waitForFrame((f) => f.type === 'result' && f.id === 'call-connect', 'center_connect result');
    assert.equal(connFrame.result.value.state, 'ready');

    // Initial capabilities event is forwarded verbatim once ready.
    const capEvent = await reader.waitForFrame(
      (f) => f.type === 'center_event' && f.event === CENTER_HOST_CAPABILITIES_EVENT,
      'capabilities center_event',
    );
    assert.deepEqual(capEvent, { type: 'center_event', event: 'capabilities' });

    // Forward tasks-changed and bot-directory-changed payload-free, while dropping non-whitelisted config-changed.
    sseStreams[0].write('event: config-changed\ndata: {}\n\n');
    sseStreams[0].write('event: tasks-changed\ndata: {"epoch":"android-task-ep-1","seq":2}\n\n');
    sseStreams[0].write('event: bot-directory-changed\ndata: {}\n\n');

    const tasksEvent = await reader.waitForFrame(
      (f) => f.type === 'center_event' && f.event === CENTER_TASKS_CHANGED_EVENT,
      'tasks-changed center_event',
    );
    assert.deepEqual(tasksEvent, { type: 'center_event', event: 'tasks-changed' });
    assert.deepEqual(Object.keys(tasksEvent).sort(), ['event', 'type']);

    const dirEvent = await reader.waitForFrame(
      (f) => f.type === 'center_event' && f.event === CENTER_BOT_DIRECTORY_CHANGED_EVENT,
      'bot-directory-changed center_event',
    );
    assert.deepEqual(dirEvent, { type: 'center_event', event: 'bot-directory-changed' });
    assert.deepEqual(Object.keys(dirEvent).sort(), ['event', 'type']);
    assert.equal(
      reader.frames.some((f) => f.type === 'center_event' && f.event === 'config-changed'),
      false,
    );

    // global_task_changes and bot_sync both succeed through client mode.
    input.write(JSON.stringify({ type: 'call', id: 'call-task-changes', method: 'global_task_changes', params: {} }) + '\n');
    const taskChangesFrame = await reader.waitForFrame(
      (f) => f.type === 'result' && f.id === 'call-task-changes',
      'global_task_changes result',
    );
    assert.equal(taskChangesFrame.result.value.supported, true);
    assert.equal(taskChangesFrame.result.value.epoch, 'android-task-ep-1');

    input.write(JSON.stringify({ type: 'call', id: 'call-bot-sync', method: 'bot_sync', params: {} }) + '\n');
    const botSyncFrame = await reader.waitForFrame(
      (f) => f.type === 'result' && f.id === 'call-bot-sync',
      'bot_sync result',
    );
    assert.equal(botSyncFrame.result.value.mode, 'snapshot');
    assert.equal(botSyncFrame.result.value.epoch, 'android-dir-ep-1');
    assert.equal(botDirHits, 1);

    // 64 concurrent control calls succeed in flight; 65th fails immediately with RPC_BUSY / not-sent.
    changesGate = createDeferred();
    let batch = '';
    for (let i = 0; i < BRIDGE_MAX_CONTROL_CALLS; i += 1) {
      batch += JSON.stringify({
        type: 'call',
        id: `conc-${i}`,
        method: 'global_task_changes',
        params: {},
      }) + '\n';
    }
    batch += JSON.stringify({
      type: 'call',
      id: 'conc-overflow',
      method: 'global_task_changes',
      params: {},
    }) + '\n';
    input.write(batch);

    const overflowFrame = await reader.waitForFrame(
      (f) => f.id === 'conc-overflow',
      '65th concurrent call RPC_BUSY error',
    );
    assert.equal(overflowFrame.type, 'error');
    assert.equal(overflowFrame.code, 'RPC_BUSY');
    assert.equal(overflowFrame.outcome, 'not-sent');

    // None of the 64 admitted calls should have failed with RPC_BUSY.
    assert.equal(
      reader.frames.some((f) => f.type === 'error' && typeof f.id === 'string' && f.id.startsWith('conc-') && f.id !== 'conc-overflow'),
      false,
    );

    changesGate.resolve();
    changesGate = null;

    await waitFor(
      () => {
        let okCount = 0;
        for (const frame of reader.frames) {
          if (frame.type === 'result' && typeof frame.id === 'string' && frame.id.startsWith('conc-')) {
            okCount += 1;
          }
        }
        return okCount === BRIDGE_MAX_CONTROL_CALLS;
      },
      { timeoutMs: 10_000, label: 'all 64 concurrent control calls complete' },
    );
    assert.ok(taskChangesHits >= BRIDGE_MAX_CONTROL_CALLS + 1);

    input.write(JSON.stringify({ type: 'shutdown', id: 'cmd-shutdown' }) + '\n');
    const closedFrame = await reader.waitForFrame((f) => f.type === 'closed' && f.id === 'cmd-shutdown', 'android closed');
    assert.equal(closedFrame.id, 'cmd-shutdown');
    await runPromise;
  } finally {
    changesGate?.resolve();
    if (!input.destroyed) input.destroy();
    await runPromise.catch(() => {});
    if (!output.destroyed) output.destroy();
    if (!diagnostics.destroyed) diagnostics.destroy();
    for (const s of sseStreams) {
      try { s.destroy(); } catch { /* ignore */ }
    }
    server?.closeAllConnections?.();
    if (server) await new Promise((resolve) => server.close(resolve));
    await relay?.close?.().catch(() => {});
    removeDirSafe(root);
  }
});
