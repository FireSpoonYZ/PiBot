import { sameBrokerTarget } from '../src/connection/identity.ts';
import { confirmFoundCreateBot, pendingIntentPolicy, runPendingIntentAction } from '../src/connection/pendingRecords.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDesktopUiStore } from '../../host-core/desktop-ui-store.js';
import { openHost } from '../../host-core/host.js';
import { openMessageLog } from '../../host-core/messages.js';
import { BrokerClient } from '../src/connection/brokerClient.ts';
import { createFailureOutcome, describeCreateFailure, dispatchCreate, isUnresolvedCreateBotIntent } from '../src/connection/createOutcome.ts';
import { freezeGroupCreateAttempt, groupCreateInput, prepareGroupCreateDraft } from '../src/gbot-ui/groupCreate.ts';

const storeFailed = { code: 'STORE_FAILED', outcome: 'responded' };
const en = (_zh, english) => english;

test('create failures use admission evidence, not the mere presence of a response', () => {
  for (const [error, status] of [
    [{ ...storeFailed, outcome: 'not-sent' }, 'not-sent'],
    [{ code: 'INVALID_ARGUMENT', outcome: 'responded' }, 'rejected'],
    [{ code: 'INVALID_CWD', outcome: 'responded' }, 'rejected'],
    [{ code: 'SCOPE_FORBIDDEN' }, 'rejected'],
    [{ code: 'INVALID_ARGUMENT', outcome: 'unconfirmed' }, 'unconfirmed'],
    [storeFailed, 'unconfirmed'], [{ code: 'RESPONSE_TOO_LARGE', outcome: 'responded' }, 'unconfirmed'],
    [new Error('lost reply'), 'unconfirmed'],
  ]) {
    assert.equal(createFailureOutcome(error), status);
    for (const method of ['createScope', 'createBot']) {
      assert.equal(describeCreateFailure(status, 'detail', method, en).includes('may exist'), status === 'unconfirmed');
    }
  }
  assert.equal(isUnresolvedCreateBotIntent({ method: 'createScope', outcome: 'unconfirmed' }), false);
  assert.equal(isUnresolvedCreateBotIntent({ method: 'createBot', outcome: 'responded', result: { botId: 'done' } }), false);
  assert.equal(isUnresolvedCreateBotIntent({ method: 'createBot', outcome: 'responded', error: { code: 'INVALID_CWD', outcome: 'responded' } }), false);
});

test('a failed local intent write is not-sent; a committed bot with a failed Host response or receipt write reconciles by the original ID', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-create-outcome-'));
  const host = openHost({ dataRoot });
  const store = openDesktopUiStore({ dataRoot });
  let fault = 'before-call';
  let creates = 0;
  try {
    const api = new BrokerClient({
      async request(op, input) {
        if (op === 'ui_get') return store.get();
        if (op === 'ui_set') {
          if (fault === 'before-call' || (fault === 'receipt' && input.state.intents.at(-1)?.result)) throw storeFailed;
          return store.replace(input);
        }
        assert.equal(op, 'call');
        assert.equal(input.targetDeviceId, host.deviceId);
        if (input.method === 'findByRequest') return host.findByRequest(input.params.requestId);
        assert.equal(input.method, 'createBot');
        creates++;
        const bot = host.createBot(input.params);
        if (fault === 'after-commit') throw storeFailed;
        return bot;
      },
    });
    const snap = store.get();
    store.replace({ expectedRevision: snap.revision, state: { ...snap.state,
      profiles: [{ id: 'original', title: 'Local', kind: 'local', url: 'http://127.0.0.1:61000' }] } });
    const identity = api.setIdentity({ kind: 'local', profileId: 'original', targetDeviceId: host.deviceId });
    api.setTransportConnected(true);
    const create = requestId => dispatchCreate(() => api.mutateIntent(identity, 'createBot', { requestId, role: 'Test' }));
    assert.equal((await create('not-dispatched')).status, 'not-sent');
    assert.equal(creates, 0);
    assert.deepEqual(store.get().state.intents, []);
    for (const stage of ['after-commit', 'receipt']) {
      fault = stage;
      const requestId = `bot-${stage}`;
      assert.equal((await create(requestId)).status, 'unconfirmed');
      const intent = store.get().state.intents.at(-1);
      assert.equal(intent.outcome, stage === 'after-commit' ? 'responded' : 'unconfirmed');
      assert.equal(isUnresolvedCreateBotIntent(intent), true);
      const bot = await api.call(identity, 'findByRequest', { requestId });
      assert.equal(bot.deviceId, host.deviceId);
      fault = '';
      for (const other of [{ ...identity, profileId: 'other' }, { ...identity, targetDeviceId: 'other' }]) {
        assert.equal(await confirmFoundCreateBot(api, other, requestId, bot, () => true), false);
        assert.equal(isUnresolvedCreateBotIntent(store.get().state.intents.at(-1)), true);
      }
      assert.equal(await confirmFoundCreateBot(api, identity, requestId, bot, () => true), true);
      const confirmed = store.get().state.intents.at(-1);
      assert.equal(confirmed.result.botId, bot.botId);
      assert.equal(confirmed.error, undefined);
      assert.equal(isUnresolvedCreateBotIntent(confirmed), false);
    }
    assert.equal(creates, 2);
    assert.equal(host.listBots().length, 2);
    api.setTransportConnected(false);
    assert.equal(sameBrokerTarget(identity, api.identity), false);
    api.setTransportConnected(true);
    assert.equal((await create('stale-view')).status, 'not-sent');
    assert.equal(creates, 2);
  } finally {
    store.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('a not-sent or rejected retry cannot supersede a prior committed group; replaying the frozen request yields the same room', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-create-room-'));
  const host = openHost({ dataRoot });
  const log = openMessageLog({ dataRoot });
  try {
    const members = ['first', 'second'].map(role => host.createBot({ role, requestId: role }));
    const attempt = freezeGroupCreateAttempt(prepareGroupCreateDraft(members, 'team'), host.deviceId, 'room-request');
    const send = () => log.createScope(groupCreateInput(attempt));
    let committed;
    const lost = await dispatchCreate(async () => { committed = send(); throw storeFailed; });
    assert.equal(lost.status, 'unconfirmed');
    for (const error of [{ code: 'OFFLINE', outcome: 'not-sent' }, { code: 'CENTER_OFFLINE', outcome: 'responded' }]) {
      const retry = await dispatchCreate(async () => { throw error; }, true);
      assert.equal(retry.status, createFailureOutcome(error));
      assert.equal(retry.mayExist, true);
      const message = describeCreateFailure(retry.status, error.code, 'createScope', en, retry.mayExist);
      assert.match(message, /was (not sent|rejected).*group may exist/);
    }
    assert.deepEqual(await dispatchCreate(async () => send(), true), { status: 'created', value: committed });
    assert.equal(log.listScopeStates({}).items.length, 1);
  } finally {
    log.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('mobile create ownership survives profile changes on the native device, but never changes foreign records or later attempts', async () => {
  const { CREATE_ATTEMPT_KEY, createBotOwner, changeCreateBotAttempt, readCreateBotAttempt } = await import('../src/hub/createBotAttempt.ts');
  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  const id = { kind: 'relay', profileId: 'original', targetDeviceId: '', generation: 1 };
  const local = createBotOwner('local', 'dev', 'C', id);
  const old = { target: 'local', requestId: 'legacy', profileId: 'logged-out' };
  data.set(CREATE_ATTEMPT_KEY, JSON.stringify(old));
  assert.equal(readCreateBotAttempt(local, storage).requestId, old.requestId);
  assert.deepEqual(createBotOwner('local', 'dev', 'D', null), local);
  const other = createBotOwner('local', 'different-device', 'C', id);
  assert.ok(changeCreateBotAttempt(other, old.requestId, null, storage));
  assert.equal(readCreateBotAttempt(other, storage), null);
  assert.equal(readCreateBotAttempt(local, storage).requestId, old.requestId);
  assert.ok(changeCreateBotAttempt(local, old.requestId, { ...old, createdBotId: 'found-on-dev' }, storage));
  assert.equal(readCreateBotAttempt(local, storage).createdBotId, 'found-on-dev');
  assert.equal(data.has(CREATE_ATTEMPT_KEY), false);

  const owner = createBotOwner('host', 'dev', 'C', id);
  assert.deepEqual(createBotOwner('host', 'dev', 'https://CENTER.example:443/', id),
    createBotOwner('host', 'dev', 'https://center.example', id));
  const alias = 'bot-hub-create-attempt-v2:' + JSON.stringify(['remote', 'https://CENTER.example:443/', 'relay', id.profileId, 'host']);
  const route = createBotOwner('host', 'dev', 'https://center.example', id);
  const enumerable = { ...storage, get length() { return data.size; }, key: i => [...data.keys()][i] ?? null };
  data.set(alias, JSON.stringify({ target: 'host', requestId: 'spelling' }));
  assert.equal(readCreateBotAttempt(route, enumerable).requestId, 'spelling');
  assert.equal(readCreateBotAttempt(createBotOwner('host', 'dev', 'https://different.example', id), enumerable), null);
  assert.equal(changeCreateBotAttempt(route, null, { target: 'host', requestId: 'duplicate' }, enumerable), false);
  assert.ok(changeCreateBotAttempt(route, 'spelling', { target: 'host', requestId: 'spelling', createdBotId: 'found' }, enumerable));
  assert.equal(data.has(alias), false);
  assert.equal(readCreateBotAttempt(route, enumerable).createdBotId, 'found');

  const attempt = { target: 'host', requestId: 'first' };
  assert.ok(changeCreateBotAttempt(owner, null, attempt, storage));
  assert.equal(changeCreateBotAttempt(owner, null, attempt, storage), false);
  for (const foreign of [createBotOwner('host', 'dev', 'D', id), createBotOwner('host', 'dev', 'C', { ...id, profileId: 'other' }),
    createBotOwner('other', 'dev', 'C', id), createBotOwner('host', 'dev', 'C', { ...id, kind: 'local', targetDeviceId: 'host' })]) {
    assert.equal(readCreateBotAttempt(foreign, storage), null);
    assert.equal(changeCreateBotAttempt(foreign, attempt.requestId, null, storage), false);
  }
  assert.ok(changeCreateBotAttempt(owner, attempt.requestId, null, storage));
  assert.ok(changeCreateBotAttempt(owner, null, { ...attempt, requestId: 'replacement' }, storage));
  assert.equal(changeCreateBotAttempt(owner, attempt.requestId, null, storage), false);
  assert.equal(readCreateBotAttempt(createBotOwner('host', 'dev', 'C', { ...id, generation: 9 }), storage).requestId, 'replacement');
});

test('a late group retry timeout remains an attempt receipt, not a second unresolved business request', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-group-receipts-'));
  const host = openHost({ dataRoot: root }), groups = openMessageLog({ dataRoot: root });
  let store = openDesktopUiStore({ dataRoot: root });
  t.after(() => { store.close(); groups.close(); host.close(); rmSync(root, { recursive: true, force: true }); });
  const base = store.get();
  store.replace({ expectedRevision: base.revision, state: { ...base.state, profiles: [{ id: 'p', title: 'test', kind: 'local', url: 'http://127.0.0.1:61000' }] } });
  const members = ['first', 'second'].map(role => host.createBot({ role, requestId: role }));
  const input = groupCreateInput(freezeGroupCreateAttempt(prepareGroupCreateDraft(members, 'team'), host.deviceId, 'group-id'));
  let calls = 0;
  const transport = { async request(op, params) {
    if (op === 'ui_get') return store.get();
    if (op === 'ui_set') return store.replace(params);
    assert.equal(op, 'call');
    assert.equal(params.method, 'createScope');
    const result = groups.createScope(params.params.input);
    if (++calls === 2) throw { code: 'TIMEOUT', outcome: 'unconfirmed' };
    return result;
  } };
  const sender = new BrokerClient(transport);
  const owner = { kind: 'local', profileId: 'p', targetDeviceId: host.deviceId };
  const original = sender.setIdentity(owner);
  sender.setTransportConnected(true);
  await sender.mutateIntent(original, 'createScope', { input });
  await assert.rejects(sender.mutateIntent(original, 'createScope', { input }));
  sender.setTransportConnected(false);
  store.close(); store = openDesktopUiStore({ dataRoot: root });
  const api = new BrokerClient(transport);
  const target = api.setIdentity(owner);
  const rows = (await api.init()).state.intents, [ok, unknown] = rows;
  assert.equal(rows.length, 2);
  assert.notEqual(ok.id, unknown.id);
  assert.equal(ok.outcome, 'responded');
  assert.equal(unknown.outcome, 'unconfirmed');
  assert.equal(unknown.error.code, 'TIMEOUT');
  for (const foreign of [
    { ...ok, profileId: 'other' }, { ...ok, targetDeviceId: 'other' },
    { ...ok, params: { input: { ...input, title: 'other' } } },
    { ...ok, result: { ...ok.result, scope: { ...ok.result.scope, members: [] } } },
    { ...ok, result: { ...ok.result, authorityDeviceId: 'other' } },
  ]) assert.equal(pendingIntentPolicy(unknown, [foreign, unknown]).view, 'attention');
  assert.equal(pendingIntentPolicy(ok, rows).action, null, 'keep the only proof while another row needs it');
  assert.deepEqual(pendingIntentPolicy(unknown, rows), { view: 'history', status: 'verified-retry', action: 'confirm-group' });
  assert.equal(await runPendingIntentAction(api, target, unknown, 'confirm-group', () => true), 'confirmed');
  const settled = store.get().state.intents;
  assert.equal(settled.length, 2);
  assert.deepEqual(settled[1].result, settled[0].result);
  assert.equal(settled[1].error, undefined);
  assert.equal(pendingIntentPolicy(settled[0], settled).action, 'remove');
  assert.equal(await runPendingIntentAction(api, target, settled[1], 'remove', () => true), 'removed');
  assert.equal(calls, 2, 'local confirmation and cleanup never send createScope');
  assert.equal(groups.listScopeStates({}).items.length, 1);
});
