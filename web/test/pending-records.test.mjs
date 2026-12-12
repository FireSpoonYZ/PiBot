import { sameBrokerTarget } from '../src/connection/identity.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openPendingClient } from '../../host-core/pending-client.js';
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
  assert.deepEqual(pendingRecordPolicy(rejected('REQUEST_CONFLICT', 'responded')), { status: 'rejected', primary: null, canCancel: false });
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
  for (const item of [
    { ...pending, state: 'sending' },
    { ...pending, state: 'unconfirmed' },
    rejected('TIMEOUT', 'unconfirmed'),
  ]) {
    const api = recordApi();
    assert.deepEqual(pendingRecordPolicy(item), { status: item.state, primary: 'pending_reconcile', canCancel: false });
    await runPendingRecordAction(api, target, item, 'pending_send', visible);
    await runPendingRecordAction(api, target, item, 'pending_cancel', visible);
    await runPendingRecordAction(api, target, item, 'pending_reconcile', visible);
    assert.deepEqual(api.calls, ['pending_reconcile']);
  }
  for (const terminal of [cancelled, rejected('REQUEST_CONFLICT', 'responded'), { ...cancelled, receipt: { status: 'queued' } }]) {
    const api = recordApi();
    await runPendingRecordAction(api, target, terminal, 'pending_reconcile', visible);
    assert.deepEqual(api.calls, []);
  }
  const api = recordApi();
  api.transportConnected = false;
  await runPendingRecordAction(api, target, pending, 'pending_send', visible);
  assert.equal(await runPendingRecordAction(api, target, pending, 'pending_cancel', visible), cancelled);
  assert.deepEqual(api.calls, ['pending_cancel']);
});

test('getByKey reads the exact local primary or room row, isolated by target and conversation', async t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-pending-key-'));
  const client = openPendingClient({ dataRoot, deviceId: 'client', call: () => assert.fail('unexpected transport') });
  t.after(async () => {
    await client.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const primary = { kind: 'primary', targetDeviceId: 'host', botId: 'chat', requestId: 'shared' };
  const room = { kind: 'room', targetDeviceId: 'host', scopeId: 'chat', messageId: 'shared' };
  const direct = await client.enqueue({ ...primary, text: 'direct', delivery: 'steer' });
  const group = await client.enqueue({ ...room, text: 'group', replyTo: 'previous' });
  assert.deepEqual(await client.getByKey(primary), direct);
  assert.deepEqual(await client.getByKey(room), group);
  for (const key of [
    { ...primary, targetDeviceId: 'other' }, { ...primary, botId: 'other' }, { ...primary, requestId: 'other' },
    { ...room, targetDeviceId: 'other' }, { ...room, scopeId: 'other' }, { ...room, messageId: 'other' },
  ]) {
    assert.equal(await client.getByKey(key), null);
  }
  assert.deepEqual(await client.get(direct.id), direct);
  const withdrawn = await client.cancel(group.id);
  assert.deepEqual(await client.getByKey(room), withdrawn);

  for (const key of [
    null, [], {}, { ...room, kind: 'dm' }, { ...primary, scopeId: 'chat' }, { ...room, requestId: 'shared' },
    { ...primary, text: 'direct' }, { ...primary, targetDeviceId: ' ' }, { ...primary, botId: 1 },
    { ...primary, requestId: '\ud800' }, { ...room, scopeId: '界'.repeat(86) }, { ...room, messageId: undefined },
  ]) {
    await assert.rejects(client.getByKey(key), { code: 'INVALID_ARGUMENT' });
  }
});

test('reconcile failures preserve rejected row evidence across SQLite reopens without enabling resend or forging terminal state', async t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-pending-reconcile-'));
  let client = null;
  const open = call => (client = openPendingClient({ dataRoot, deviceId: 'client', call }));
  const close = async () => { if (client) { const active = client; client = null; await active.close(); } };
  t.after(async () => {
    await close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  let reply;
  const methods = [];
  const call = async (_target, method) => {
    methods.push(method);
    return reply(method);
  };

  open(call);
  const timeoutRow = await client.enqueue({ kind: 'primary', targetDeviceId: 'host', botId: 'bot', requestId: 'legacy-1', text: 'hello' });
  const conflictRow = await client.enqueue({ kind: 'primary', targetDeviceId: 'host', botId: 'bot', requestId: 'legacy-2', text: 'conflict' });
  const uncertain = await client.enqueue({ kind: 'primary', targetDeviceId: 'host', botId: 'bot', requestId: 'uncertain-1', text: 'pending' });
  const definite = await client.enqueue({ kind: 'primary', targetDeviceId: 'host', botId: 'bot', requestId: 'definite-1', text: 'rejected' });
  const withdrawn = await client.enqueue({ kind: 'primary', targetDeviceId: 'host', botId: 'bot', requestId: 'cancel-1', text: 'cancel' });
  await client.cancel(withdrawn.id);
  reply = () => { throw { code: 'TIMEOUT', outcome: 'unconfirmed' }; };
  assert.equal((await client.send(uncertain.id)).state, 'unconfirmed');
  reply = () => { throw { code: 'MODEL_REQUIRED', outcome: 'responded' }; };
  assert.equal((await client.send(definite.id)).state, 'rejected');
  await close();

  const db = new DatabaseSync(join(dataRoot, 'client-pending.sqlite'));
  try {
    const stmt = db.prepare("UPDATE pending_rows SET state = 'rejected', receipt_json = NULL, last_error_json = ? WHERE id = ?");
    const errJson = JSON.stringify({ code: 'TIMEOUT', outcome: 'unconfirmed' });
    stmt.run(errJson, timeoutRow.id);
    stmt.run(errJson, conflictRow.id);
  } finally {
    db.close();
  }

  open(call);
  assert.deepEqual(pendingRecordPolicy(await client.get(timeoutRow.id)), { status: 'rejected', primary: 'pending_reconcile', canCancel: false });
  for (const fail of [
    () => { throw { code: 'OFFLINE', outcome: 'not-sent' }; },
    () => undefined,
    () => ({ bad: true }),
    () => { throw { code: 'CANCELLED', outcome: 'not-sent' }; },
    () => { throw { code: 'REQUEST_CONFLICT', outcome: 'responded' }; },
  ]) {
    reply = fail;
    const after = await client.reconcile(timeoutRow.id);
    assert.equal(after.state, 'rejected');
    assert.deepEqual(after.lastError, { code: 'TIMEOUT', outcome: 'unconfirmed' });
    assert.deepEqual(pendingRecordPolicy(after), { status: 'rejected', primary: 'pending_reconcile', canCancel: false });
  }
  methods.length = 0;
  reply = () => { throw { code: 'OFFLINE', outcome: 'not-sent' }; };
  const blockedSend = await client.send(timeoutRow.id);
  assert.deepEqual(methods, []);
  assert.deepEqual(blockedSend.lastError, { code: 'TIMEOUT', outcome: 'unconfirmed' });

  reply = () => { throw { code: 'CANCELLED', outcome: 'not-sent' }; };
  const keptDefinite = await client.reconcile(definite.id);
  assert.equal(keptDefinite.state, 'rejected');
  assert.deepEqual(keptDefinite.lastError, { code: 'MODEL_REQUIRED', outcome: 'responded' });
  assert.equal(pendingRecordPolicy(keptDefinite).primary, 'pending_send');

  reply = () => { throw { code: 'OFFLINE', outcome: 'not-sent' }; };
  const diag = await client.reconcile(uncertain.id);
  assert.equal(diag.state, 'unconfirmed');
  assert.deepEqual(diag.lastError, { code: 'OFFLINE', outcome: 'not-sent' });
  assert.equal(pendingRecordPolicy(diag).primary, 'pending_reconcile');

  await close();
  open(call);
  const reopened = await client.get(timeoutRow.id);
  assert.equal(reopened.state, 'rejected');
  assert.deepEqual(reopened.lastError, { code: 'TIMEOUT', outcome: 'unconfirmed' });
  assert.deepEqual(pendingRecordPolicy(reopened), { status: 'rejected', primary: 'pending_reconcile', canCancel: false });

  const receipt = { botId: 'bot', conversationId: null, requestId: 'legacy-1', submissionId: null, status: 'queued', answerText: null, reason: null };
  reply = () => receipt;
  const settled = await client.reconcile(timeoutRow.id);
  assert.equal(settled.state, 'accepted');
  assert.deepEqual(pendingRecordPolicy(settled), { status: 'accepted', primary: null, canCancel: false });

  reply = () => ({ ...receipt, requestId: 'other-request' });
  const conflicted = await client.reconcile(conflictRow.id);
  assert.equal(conflicted.state, 'rejected');
  assert.deepEqual(conflicted.lastError, { code: 'REQUEST_CONFLICT', outcome: 'responded' });
  assert.deepEqual(pendingRecordPolicy(conflicted), { status: 'rejected', primary: null, canCancel: false });

  methods.length = 0;
  assert.deepEqual(await client.reconcile(conflictRow.id), conflicted);
  assert.equal((await client.reconcile(withdrawn.id)).lastError.code, 'CANCELLED');
  assert.deepEqual(methods, []);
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
