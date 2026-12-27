import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AMAP_SETTINGS_TIMEOUT_MS,
  CenterApiError,
  TAXI_DECISION_TIMEOUT_MS,
  TAXI_PENDING_TIMEOUT_MS,
  createBrokerCenterTransport,
  createCenterApi,
  createFetchCenterTransport,
} from '../src/center-admin/transport.ts';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function abortablePending(signal) {
  const abortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(abortError()), { once: true });
  });
}

test('connector admin writes use only the explicit grant, revision, scoped pending query or proposal id', async () => {
  const calls = [];
  const api = createCenterApi(createBrokerCenterTransport(async (op, params) => {
    assert.equal(op, 'center_admin_request');
    calls.push(params);
  }));
  const amap = '/api/connectors/amap';
  const mijia = '/api/connectors/mijia';
  const initial = { revision: null, mapEnabled: false, taxiEnabled: false };
  const key = 'x'.repeat(32);
  const selections = [
    { homeId: 'home-1', deviceIds: ['dev-1'] },
    { homeId: 'home-2', deviceIds: ['dev-2', 'dev-3'] },
  ];
  await api.getAmap();
  await api.saveAmap({ ...initial, configured: false }, key);
  await api.saveAmap({ ...initial, revision: 0, configured: true, taxiEnabled: true });
  await api.getPendingTaxi({ deviceId: 'dev 1', botId: 'bot/2', conversationId: 'conv-3' });
  await api.getPendingTaxi({ proposalId: 'proposal-1' });
  await api.decideTaxi('proposal', false);
  await api.removeAmap(1);
  await api.getMijia();
  await api.loginMijia(null);
  await api.selectMijia(1, selections);
  await api.selectMijia(2, []);
  await api.selectMijia(3, 'home', ['device']);
  await api.selectMijia(4, 'home', []);
  await api.disconnectMijia(5);
  assert.deepEqual(calls, [
    { method: 'GET', path: amap },
    { method: 'PUT', path: amap, body: { ...initial, key } },
    { method: 'PUT', path: amap, body: { revision: 0, mapEnabled: false, taxiEnabled: true } },
    { method: 'GET', path: `${amap}/pending?deviceId=dev+1&botId=bot%2F2&conversationId=conv-3` },
    { method: 'GET', path: `${amap}/pending?proposalId=proposal-1` },
    { method: 'POST', path: `${amap}/decision`, body: { id: 'proposal', approve: false } },
    { method: 'DELETE', path: amap, body: { revision: 1 } },
    { method: 'GET', path: mijia },
    { method: 'POST', path: `${mijia}/login`, body: { revision: null } },
    { method: 'PUT', path: mijia, body: { revision: 1, selections } },
    { method: 'PUT', path: mijia, body: { revision: 2, selections: [] } },
    { method: 'PUT', path: mijia, body: { revision: 3, homeId: 'home', deviceIds: ['device'] } },
    { method: 'PUT', path: mijia, body: { revision: 4, homeId: 'home', deviceIds: [] } },
    { method: 'DELETE', path: mijia, body: { revision: 5 } },
  ]);
});

test('getPendingTaxi rejects missing, incomplete or mixed scope queries before calling transport', async () => {
  let callCount = 0;
  const api = createCenterApi(createBrokerCenterTransport(async () => {
    callCount += 1;
    return { pending: null };
  }));
  const invalidQueries = [
    undefined,
    null,
    {},
    { deviceId: 'dev-1', botId: 'bot-1', conversationId: '   ' },
    { deviceId: 'dev-1', botId: '', conversationId: 'conv-1' },
    { proposalId: '' },
    { proposalId: '   ' },
    { proposalId: 'prop-1', deviceId: 'dev-1', botId: 'bot-1', conversationId: 'conv-1' },
  ];
  for (const query of invalidQueries) {
    await assert.rejects(
      api.getPendingTaxi(query),
      err => err instanceof CenterApiError && err.code === 'INVALID_ARGUMENT' && err.status === 400,
    );
  }
  assert.equal(callCount, 0);
});

test('browser connector grants require CSRF; uncertain ride decisions and amap writes are not replayed', async t => {
  const transport = createFetchCenterTransport();
  const api = createCenterApi(transport);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  await assert.rejects(api.loginMijia(null), { code: 'CSRF_INVALID', status: 403 });
  await assert.rejects(api.selectMijia(1, [{ homeId: 'home-1', deviceIds: ['dev-1'] }]), { code: 'CSRF_INVALID', status: 403 });
  await assert.rejects(api.saveAmap({ revision: 0, configured: true, mapEnabled: true, taxiEnabled: false }), { code: 'CSRF_INVALID', status: 403 });
  await assert.rejects(api.removeAmap(1), { code: 'CSRF_INVALID', status: 403 });
  await assert.rejects(api.decideTaxi('proposal', true), { code: 'CSRF_INVALID', status: 403 });
  assert.equal(fetch.mock.callCount(), 0);
  transport.setCsrfToken('test');
  await assert.rejects(api.decideTaxi('proposal', true), { code: 'CENTER_OFFLINE', status: 503 });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, '/api/connectors/amap/decision');
  assert.equal(options.headers.get('x-csrf-token'), 'test');
  assert.deepEqual(JSON.parse(options.body), { id: 'proposal', approve: true });
  await assert.rejects(
    api.saveAmap({ revision: 0, configured: true, mapEnabled: true, taxiEnabled: false }),
    { code: 'CENTER_OFFLINE', status: 503 },
  );
  assert.equal(fetch.mock.callCount(), 2);
});

test('fetch transport bounds amap settings and taxi waits without replaying, marking center offline, or timing out unrelated routes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let offlineCount = 0;
  const transport = createFetchCenterTransport({
    onOffline: () => { offlineCount += 1; },
  });
  transport.setCsrfToken('test');
  const api = createCenterApi(transport);
  const signals = [];
  const mijiaDeferred = deferred();
  const fetchMock = t.mock.method(globalThis, 'fetch', (url, init = {}) => {
    signals.push(init.signal ?? null);
    if (url === '/api/connectors/amap' && init.method === 'GET') {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => abortablePending(init.signal),
      });
    }
    if (url === '/api/connectors/mijia') {
      return mijiaDeferred.promise;
    }
    return abortablePending(init.signal);
  });

  try {
    assert.equal(AMAP_SETTINGS_TIMEOUT_MS, 15_000);
    assert.equal(TAXI_PENDING_TIMEOUT_MS, 15_000);
    assert.equal(TAXI_DECISION_TIMEOUT_MS, 30_000);

    // 1) Amap settings write times out at 15s, aborts fetch, does not replay, does not trigger onOffline.
    const saveAssertion = assert.rejects(
      api.saveAmap({ revision: 0, configured: true, mapEnabled: true, taxiEnabled: false }),
      err => err instanceof CenterApiError && err.code === 'TIMEOUT' && err.status === 504,
    );
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(signals[0]?.aborted, false);
    t.mock.timers.tick(AMAP_SETTINGS_TIMEOUT_MS - 1);
    assert.equal(signals[0]?.aborted, false);
    t.mock.timers.tick(1);
    await saveAssertion;
    assert.equal(signals[0]?.aborted, true);
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(offlineCount, 0);

    // 2) Amap settings GET body-read stall also times out at 15s without marking center offline.
    const bodyReadAssertion = assert.rejects(
      api.getAmap(),
      err => err instanceof CenterApiError && err.code === 'TIMEOUT' && err.status === 504,
    );
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(signals[1]?.aborted, false);
    t.mock.timers.tick(AMAP_SETTINGS_TIMEOUT_MS);
    await bodyReadAssertion;
    assert.equal(signals[1]?.aborted, true);
    assert.equal(fetchMock.mock.callCount(), 2);
    assert.equal(offlineCount, 0);

    // 3) Scoped taxi pending GET times out at 15s.
    const pendingAssertion = assert.rejects(
      api.getPendingTaxi({ deviceId: 'dev-1', botId: 'bot-1', conversationId: 'conv-1' }),
      err => err instanceof CenterApiError && err.code === 'TIMEOUT' && err.status === 504,
    );
    t.mock.timers.tick(TAXI_PENDING_TIMEOUT_MS);
    await pendingAssertion;
    assert.equal(signals[2]?.aborted, true);
    assert.equal(fetchMock.mock.callCount(), 3);
    assert.equal(offlineCount, 0);

    // 4) Taxi decision POST waits past server's 20s upstream timeout, converges at 30s, never replays.
    const decideAssertion = assert.rejects(
      api.decideTaxi('proposal-1', true),
      err => err instanceof CenterApiError && err.code === 'TIMEOUT' && err.status === 504,
    );
    t.mock.timers.tick(20_000);
    assert.equal(signals[3]?.aborted, false);
    t.mock.timers.tick(TAXI_DECISION_TIMEOUT_MS - 20_000);
    await decideAssertion;
    assert.equal(signals[3]?.aborted, true);
    assert.equal(fetchMock.mock.callCount(), 4);
    assert.equal(offlineCount, 0);

    // 5) Unrelated routes keep existing behavior (no amap timeout abort signal attached).
    const mijiaPromise = api.getMijia();
    assert.equal(signals[4], null);
    t.mock.timers.tick(TAXI_DECISION_TIMEOUT_MS * 2);
    mijiaDeferred.resolve({
      ok: true,
      status: 200,
      json: async () => ({ revision: 1, state: 'disconnected', homeId: '', deviceIds: [], homes: [], devices: [] }),
    });
    const mijiaStatus = await mijiaPromise;
    assert.equal(mijiaStatus.revision, 1);
  } finally {
    mijiaDeferred.resolve({ ok: true, status: 204, json: async () => undefined });
    t.mock.timers.reset();
  }
});

test('broker transport bounds amap slot queueing without ghost writes, preserves in-flight host calls, and maps TIMEOUT to 504', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dispatched = [];
  const pendingCalls = [];
  const api = createCenterApi(createBrokerCenterTransport((_op, params) => {
    const entry = { params, d: deferred() };
    dispatched.push(entry);
    return entry.d.promise;
  }));

  try {
    // Saturate all 5 broker admin concurrency slots.
    const blockers = Array.from({ length: 5 }, () => {
      const p = api.getMijia();
      pendingCalls.push(p);
      return p;
    });
    assert.equal(dispatched.length, 5);

    // Queue amap settings write (15s), taxi decision (30s), and a following unrelated read behind the full slots.
    const queuedSaveAssertion = assert.rejects(
      api.saveAmap({ revision: 0, configured: true, mapEnabled: true, taxiEnabled: false }),
      err => err instanceof CenterApiError && err.code === 'TIMEOUT' && err.status === 504,
    );
    const queuedDecideAssertion = assert.rejects(
      api.decideTaxi('proposal-2', true),
      err => err instanceof CenterApiError && err.code === 'TIMEOUT' && err.status === 504,
    );
    const queuedMijia = api.getMijia();
    pendingCalls.push(queuedMijia);
    assert.equal(dispatched.length, 5);

    t.mock.timers.tick(AMAP_SETTINGS_TIMEOUT_MS);
    await queuedSaveAssertion;
    assert.equal(dispatched.length, 5);

    t.mock.timers.tick(TAXI_DECISION_TIMEOUT_MS - AMAP_SETTINGS_TIMEOUT_MS);
    await queuedDecideAssertion;
    assert.equal(dispatched.length, 5);

    // Freeing one slot wakes the live Mijia waiter; timed-out amap writes never dispatch later.
    dispatched[0].d.resolve({ revision: 0 });
    await blockers[0];
    for (let i = 0; i < 3; i += 1) await Promise.resolve();
    assert.equal(dispatched.length, 6);
    assert.equal(dispatched[5].params.path, '/api/connectors/mijia');

    for (let i = 1; i < dispatched.length; i += 1) {
      dispatched[i].d.resolve({ revision: i });
    }
    await Promise.all(pendingCalls);

    // Once an amap write acquires a slot and is in flight, it is not abandoned via Promise.race.
    const inflightWrite = api.saveAmap({ revision: 0, configured: true, mapEnabled: true, taxiEnabled: false });
    pendingCalls.push(inflightWrite);
    assert.equal(dispatched.length, 7);
    assert.equal(dispatched[6].params.method, 'PUT');
    assert.equal(dispatched[6].params.path, '/api/connectors/amap');
    let settled = false;
    inflightWrite.then(() => { settled = true; }, () => { settled = true; });
    t.mock.timers.tick(AMAP_SETTINGS_TIMEOUT_MS * 2);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(settled, false);
    dispatched[6].d.resolve({ revision: 1, configured: true, mapEnabled: true, taxiEnabled: false });
    const saved = await inflightWrite;
    assert.equal(saved.revision, 1);

    // Broker TIMEOUT errors (both thrown and error-envelope) map to HTTP 504.
    const thrownTimeoutApi = createCenterApi(createBrokerCenterTransport(async () => {
      throw Object.assign(new Error('upstream timed out'), { code: 'TIMEOUT' });
    }));
    await assert.rejects(
      thrownTimeoutApi.getAmap(),
      err => err instanceof CenterApiError && err.code === 'TIMEOUT' && err.status === 504,
    );
    const envelopeTimeoutApi = createCenterApi(createBrokerCenterTransport(async () => ({
      error: { code: 'TIMEOUT', message: 'upstream timed out' },
    })));
    await assert.rejects(
      envelopeTimeoutApi.getAmap(),
      err => err instanceof CenterApiError && err.code === 'TIMEOUT' && err.status === 504,
    );
  } finally {
    for (const entry of dispatched) entry.d.resolve({ revision: 0 });
    await Promise.allSettled(pendingCalls);
    t.mock.timers.reset();
  }
});
