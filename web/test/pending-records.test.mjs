import { sameBrokerTarget } from '../src/connection/identity.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { BrokerClient } from '../src/connection/brokerClient.ts';
import {
  pendingIntentInProfile, pendingIntentPolicy, pendingRecordPolicy, pendingViewStates, readPendingInboxPage,
  runPendingIntentAction, runPendingRecordAction,
} from '../src/connection/pendingRecords.ts';

const owner = Object.freeze({ profileId: 'original', kind: 'relay', targetDeviceId: 'directory', generation: 1 });
const target = Object.freeze({ ...owner, targetDeviceId: 'host' });
const pending = Object.freeze({ id: 'stored-id', targetDeviceId: 'host', kind: 'primary', botId: 'bot', requestId: 'request',
  state: 'pending', receipt: null, lastError: null, createdAt: '2026-01-01' });
const accepted = { ...pending, state: 'accepted', receipt: { status: 'queued' } };
const rejected = (code, outcome) => ({ ...pending, state: 'rejected', lastError: { code, outcome } });
const cancelled = rejected('CANCELLED', 'not-sent');
const visible = () => true;

function recordApi(get) {
  const calls = [];
  return { calls, identity: owner, transportConnected: true, async pending(identity, op, params) {
    calls.push(op);
    assert.equal(identity, target);
    assert.deepEqual(params, { id: pending.id });
    if (op === 'pending_get') return get();
    return op === 'pending_cancel' ? cancelled : accepted;
  } };
}

test('a stale Send click returns the current row (or absence) without sending or auto-reconciling', async () => {
  for (const latest of [null, accepted, cancelled, rejected('REQUEST_CONFLICT', 'responded'),
    rejected('TIMEOUT', 'unconfirmed'), { ...pending, state: 'rejected' },
    { ...pending, state: 'sending' }, { ...pending, state: 'unconfirmed' }]) {
    const api = recordApi(() => latest);
    assert.equal(await runPendingRecordAction(api, target, pending, 'pending_send', visible), latest);
    assert.deepEqual(api.calls, ['pending_get']);
    if (latest) {
      assert.notEqual(pendingRecordPolicy(latest).primary, 'pending_send');
      await runPendingRecordAction(api, target, latest, 'pending_send', visible);
      assert.deepEqual(api.calls, ['pending_get']);
    }
  }
  assert.deepEqual(pendingRecordPolicy(cancelled), { status: 'cancelled', primary: null, canCancel: false });
  assert.equal(pendingRecordPolicy(rejected('CANCELLED', 'responded')).status, 'rejected');
  for (const receipt of [undefined, { status: 'queued' }]) {
    assert.deepEqual(pendingRecordPolicy({ ...cancelled, receipt }), { status: 'rejected', primary: null, canCancel: false });
  }
  assert.ok(pendingViewStates.history.includes(cancelled.state));
});

test('only explicit send/retry sends the same durable ID; checks never send, and cancellation works offline', async () => {
  for (const item of [pending, rejected('MODEL_REQUIRED', 'responded'), rejected('OFFLINE', 'not-sent')]) {
    const api = recordApi(() => item);
    assert.equal(pendingRecordPolicy(item).primary, 'pending_send');
    assert.equal(await runPendingRecordAction(api, target, item, 'pending_send', visible), accepted);
    assert.deepEqual(api.calls, ['pending_get', 'pending_send']);
  }
  for (const state of ['sending', 'unconfirmed']) {
    const item = { ...pending, state };
    const api = recordApi();
    assert.deepEqual(pendingRecordPolicy(item), { status: state, primary: 'pending_reconcile', canCancel: false });
    await runPendingRecordAction(api, target, item, 'pending_cancel', visible);
    await runPendingRecordAction(api, target, item, 'pending_reconcile', visible);
    assert.deepEqual(api.calls, ['pending_reconcile']);
  }
  const api = recordApi();
  api.transportConnected = false;
  await runPendingRecordAction(api, target, pending, 'pending_send', visible);
  assert.equal(await runPendingRecordAction(api, target, pending, 'pending_cancel', visible), cancelled);
  assert.deepEqual(api.calls, ['pending_cancel']);
});

test('a read error, changed session, closed view or going offline during preflight never dispatches', async () => {
  const failed = recordApi(() => { throw new Error('read failed'); });
  await assert.rejects(runPendingRecordAction(failed, target, pending, 'pending_send', visible), /read failed/);
  assert.deepEqual(failed.calls, ['pending_get']);
  for (const change of [{ profileId: 'other' }, { generation: 2 }, { kind: 'local' }, { targetDeviceId: 'other' }, 'offline', 'closed']) {
    const read = Promise.withResolvers();
    const api = recordApi(() => read.promise);
    let open = true;
    const result = runPendingRecordAction(api, target, pending, 'pending_send', () => open && sameBrokerTarget(owner, api.identity));
    if (change === 'offline') api.transportConnected = false;
    else if (change === 'closed') open = false;
    else api.identity = { ...owner, ...change };
    read.resolve(pending);
    assert.equal(await result, undefined);
    assert.deepEqual(api.calls, ['pending_get']);
  }
});

const legacy = { id: 'intent', profileId: owner.profileId, targetDeviceId: target.targetDeviceId, method: 'createBot',
  params: { requestId: 'frozen', role: 'Helper' }, outcome: 'responded', error: { code: 'STORE_FAILED', outcome: 'responded' } };
const bot = { botId: 'created', deviceId: target.targetDeviceId };
function intentApi(entry, lookup) {
  const calls = [];
  const other = { ...entry, id: 'keep', profileId: 'other' };
  return { calls, identity: owner, transportConnected: true, snapshot: { state: { intents: [entry, other] } },
    async call(identity, method, params) {
      calls.push(method);
      assert.equal(identity, target);
      assert.deepEqual(params, { requestId: 'frozen' });
      return lookup();
    },
    async queueWrite(mutate) {
      this.snapshot.state = mutate(structuredClone(this.snapshot.state));
      calls.push('ui_set');
      assert.deepEqual(this.snapshot.state.intents.find(it => it.id === 'keep'), other);
    },
  };
}

test('ambiguous legacy create receipt stays in attention; only findByRequest confirms it and clears the old error', async () => {
  for (const entry of [legacy, { ...legacy, outcome: 'unconfirmed' }]) {
    const api = intentApi(entry, () => bot);
    assert.deepEqual(pendingIntentPolicy(entry), { view: 'attention', status: 'unconfirmed', action: 'confirm' });
    await runPendingIntentAction(api, target, entry, 'remove', visible);
    assert.equal(await runPendingIntentAction(api, target, entry, 'confirm', visible), 'confirmed');
    const [settled] = api.snapshot.state.intents;
    assert.deepEqual(settled.result, bot);
    assert.equal(settled.error, undefined);
    assert.deepEqual(pendingIntentPolicy(settled), { view: 'history', status: 'responded', action: 'remove' });
    api.transportConnected = false;
    await runPendingIntentAction(api, target, settled, 'remove', () => false);
    await runPendingIntentAction(api, target, settled, 'remove', visible);
    assert.deepEqual(api.calls, ['findByRequest', 'ui_set', 'ui_set']);
    assert.deepEqual(api.snapshot.state.intents.map(it => it.id), ['keep']);
  }
  const definitive = { ...legacy, error: { code: 'REQUEST_CONFLICT', outcome: 'responded' } };
  assert.deepEqual(pendingIntentPolicy(definitive), { view: 'history', status: 'failed', action: 'remove' });
  const scope = { ...legacy, method: 'createScope', params: { input: { requestId: 'frozen' } }, outcome: 'unconfirmed' };
  const api = intentApi(scope);
  for (const action of ['confirm', 'remove']) await runPendingIntentAction(api, target, scope, action, visible);
  assert.deepEqual(api.calls, []);
});

test('foreign or no longer visible intents cannot be looked up, overwritten or removed by id', async () => {
  assert.ok(pendingIntentInProfile(legacy, owner)); // relay receipts do not require a current directory entry
  assert.ok(!pendingIntentInProfile(legacy, { ...owner, kind: 'local' }));
  for (const entry of [legacy, { ...legacy, result: bot, error: undefined }]) {
    const foreign = { ...entry, profileId: 'other' };
    assert.ok(!pendingIntentInProfile(foreign, owner));
    for (const [clicked, stored] of [[foreign, foreign], [foreign, entry], [entry, foreign], [entry, { ...entry, targetDeviceId: 'other' }]]) {
      const api = intentApi(stored);
      await runPendingIntentAction(api, target, clicked, pendingIntentPolicy(clicked).action, visible);
      assert.deepEqual(api.calls, []);
    }
  }
  for (const change of ['closed', 'generation', 'profile', 'resolved', 'removed', 'different request', 'not found', 'wrong host']) {
    const read = Promise.withResolvers();
    const api = intentApi(legacy, () => read.promise);
    let open = true;
    const result = runPendingIntentAction(api, target, legacy, 'confirm', () => open);
    if (change === 'closed') open = false;
    if (change === 'generation') api.identity = { ...owner, generation: 2 };
    if (change === 'profile') api.identity = { ...owner, profileId: 'other' };
    if (change === 'resolved') api.snapshot.state.intents = [{ ...legacy, result: bot, error: undefined }];
    if (change === 'removed') api.snapshot.state.intents = [];
    if (change === 'different request') api.snapshot.state.intents = [{ ...legacy, params: { ...legacy.params, requestId: 'new' } }];
    read.resolve(change === 'not found' ? null : change === 'wrong host' ? { ...bot, deviceId: 'other' } : bot);
    await result;
    assert.deepEqual(api.calls, ['findByRequest'], change);
  }
});

test('the broker write slot rechecks the latest row; no stale overwrite, pruning or no-op revision', async () => {
  const settled = { ...legacy, result: bot, error: undefined };
  for (const [action, before, after] of [['confirm', legacy, settled], ['remove', settled, legacy]]) {
    const gate = Promise.withResolvers();
    let writes = 0;
    const api = new BrokerClient({ async request(op, params) {
      if (op === 'ui_get') return { revision: 1, state: { version: 1, profiles: [], intents: [before] } };
      if (op === 'call') { assert.equal(params.method, 'findByRequest'); return bot; }
      assert.equal(op, 'ui_set');
      writes += 1;
      await gate.promise;
      return { revision: params.expectedRevision + 1, state: params.state };
    } });
    await api.init();
    const local = api.setIdentity({ profileId: owner.profileId, targetDeviceId: 'host', kind: 'local' });
    api.setTransportConnected(true);
    const earlier = api.queueWrite(state => ({ ...state, intents: [after] }));
    const later = runPendingIntentAction(api, local, before, action, visible);
    await new Promise(resolve => setImmediate(resolve));
    gate.resolve();
    await earlier;
    assert.equal(await later, undefined);
    assert.deepEqual(api.snapshot.state.intents, [after]);
    assert.equal(writes, 1);
  }
  const api = intentApi(legacy, () => bot);
  const conflict = new Error('CAS conflict');
  api.queueWrite = async () => { throw conflict; };
  await assert.rejects(runPendingIntentAction(api, target, legacy, 'confirm', visible), error => error === conflict);
});

test('an empty filtered inbox page retains its cursor; only explicit More continues the original targets/profile', async () => {
  const cursor = { deviceId: 'client', state: null, afterId: 'last-row' };
  const calls = [];
  const api = { identity: owner, identityForTarget(targetDeviceId) { return { ...this.identity, targetDeviceId }; },
    async pending(identity, op, { options }) {
      assert.equal(op, 'pending_list');
      assert.equal(options.limit, 50);
      calls.push([identity.targetDeviceId, options.cursor]);
      if (identity.targetDeviceId === 'unavailable') throw new Error('list failed');
      return { items: options.cursor ? [pending] : [], nextCursor: options.cursor ? null : cursor };
    } };
  const devices = ['unavailable', target.targetDeviceId];
  const first = await readPendingInboxPage(api, owner, devices);
  assert.deepEqual(first.items, []);
  assert.deepEqual([...first.cursors], [['host', cursor]]);
  assert.deepEqual(calls, [['unavailable', null], ['host', null]]);
  const next = await readPendingInboxPage(api, owner, devices, first);
  assert.deepEqual(next.items, [pending]);
  assert.equal(next.cursors.size, 0);
  assert.ok(next.failures.has('unavailable'));
  assert.deepEqual(calls.slice(2), [['host', cursor]]);
  api.identity = { ...target, profileId: 'other', kind: 'local', generation: 2 };
  assert.equal(await readPendingInboxPage(api, owner, devices), undefined);
  assert.equal(await readPendingInboxPage(api, api.identity, devices, first), undefined);
  assert.equal(calls.length, 3);
  await readPendingInboxPage(api, api.identity, devices);
  assert.deepEqual(calls.slice(3), [['host', null]]);
  const delayed = Promise.withResolvers();
  api.pending = () => delayed.promise;
  const stale = readPendingInboxPage(api, api.identity, devices);
  api.identity = owner;
  delayed.resolve({ items: [pending], nextCursor: null });
  assert.equal(await stale, undefined);
});
