import { sameBrokerTarget } from '../src/connection/identity.ts';
import { confirmFoundCreateBot } from '../src/connection/pendingRecords.ts';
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
