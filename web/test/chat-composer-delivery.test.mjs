import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverComposerAttempt, settleComposerAttempt } from '../../desktop/web/src/chatComposerDelivery.ts';

const enqueue = ['pending_enqueue'];
const notified = [...enqueue, 'setPending', 'onQueued'];
const online = [...notified, 'transportConnected'];
const current = [...online, 'isCurrent'];
const delivered = [...current, 'pending_send'];
const notSent = Object.assign(new Error('not dispatched'), { outcome: 'not-sent' });
const unknown = new Error('receipt lost');

for (const [name, options, kind, expectedCalls] of [
  ['accepted on frozen relay target', { state: 'accepted', relay: true }, 'record', [...online, 'pending_send']],
  ['rejected room message', { state: 'rejected', room: true }, 'record', delivered],
  ['still pending locally', { state: 'pending', room: true }, 'record', delivered],
  ['explicit enqueue failure', { enqueueError: notSent }, 'not-sent', enqueue],
  ['same target, handler generation older than the attempt owner', { reconnected: true }, 'not-sent', enqueue],
  ['empty enqueue result never reaches the queued view or send', { empty: true }, 'enqueue-empty', enqueue],
  ['unknown enqueue outcome', { enqueueError: unknown }, 'enqueue-unknown', enqueue],
  ['responded is not proof of no record', { enqueueError: { outcome: 'responded' } }, 'enqueue-unknown', enqueue],
  ['disconnect in onQueued', { disconnect: true }, 'queued-offline', online],
  ['session changed in onQueued', { stale: true }, 'queued-offline', current],
  ['send RPC not dispatched', { sendError: notSent }, 'send-unknown', delivered],
  ['lost send receipt', { sendError: unknown }, 'send-unknown', delivered],
  ['view throws not-sent after enqueue', { viewError: notSent }, 'throws', notified],
]) {
  test(`deliverComposerAttempt: ${name}`, async () => {
    const calls = [];
    const caller = Object.freeze({ kind: 'relay', profileId: 'profile', generation: 1, targetDeviceId: 'original' });
    const owner = Object.freeze({ ...caller, generation: options.reconnected ? 2 : 1 });
    const input = Object.freeze(options.room
      ? { kind: 'room', targetDeviceId: 'original', scopeId: 'scope', messageId: 'message', replyTo: 'parent', text: 'reply' }
      : { kind: 'primary', targetDeviceId: 'original', botId: 'bot', requestId: 'request', text: 'draft', attachments: ['image'], delivery: 'steer' });
    const handle = { key: 'editor', attemptId: 'attempt' };
    const started = { handle, attempt: { owner, input } };
    const queued = { ...input, id: 'durable-id', state: 'pending' };
    const sent = { ...queued, state: options.state };
    let connected = true;
    const api = {
      identity: options.relay ? { ...owner, targetDeviceId: 'relay-default' } : owner,
      get transportConnected() { calls.push('transportConnected'); return connected; },
      async pending(identity, op, params) {
        calls.push(op);
        assert.equal(identity, caller);
        if (identity.generation !== api.identity.generation) throw notSent;
        if (op === 'pending_enqueue') {
          assert.deepEqual(params, { input });
          if (options.enqueueError) throw options.enqueueError;
          return options.empty ? null : queued;
        }
        assert.deepEqual(params, { id: queued.id });
        if (options.sendError) throw options.sendError;
        return sent;
      },
    };
    const composer = {
      setPending(h, id) {
        calls.push('setPending');
        assert.deepEqual([h, id], [handle, queued.id]);
      },
    };
    const delivery = deliverComposerAttempt(api, caller, composer, started, record => {
      calls.push('onQueued');
      assert.equal(record, queued);
      if (options.viewError) throw options.viewError;
      if (options.disconnect) connected = false;
      if (options.stale) api.identity = { ...owner, generation: 2 };
      if (options.relay) api.identity = { ...owner, targetDeviceId: 'switched' };
    }, options.relay ? undefined : () => {
      calls.push('isCurrent');
      return api.identity.generation === caller.generation;
    });
    if (kind === 'throws') await assert.rejects(delivery, error => error === options.viewError);
    else {
      const result = await delivery;
      assert.equal(result.kind, kind);
      if (kind === 'record') assert.equal(result.record, sent);
      if (options.enqueueError || options.sendError) assert.equal(result.error, options.enqueueError ?? options.sendError);
    }
    assert.deepEqual(calls, expectedCalls);
  });
}

const identity = { kind: 'relay', profileId: 'original-account', generation: 1, targetDeviceId: 'original-host' };
const input = {
  kind: 'primary', targetDeviceId: identity.targetDeviceId, botId: 'bot', requestId: 'request',
  text: 'send @file', bodyParts: [{ type: 'text', text: 'send ' }, {
    type: 'centerFile', libraryId: '1c6edc74-0424-4d24-8b09-4d00131f83d4', fileId: '41b87afb-67a7-4583-a97c-bc35bc89b123', nameAtInsert: 'file',
  }], attachments: ['a'.repeat(64)], delivery: 'steer',
};
const row = { ...input, id: 'durable-id', deviceId: 'outbox-owner', state: 'pending' };
const receipt = {
  requestId: input.requestId, botId: input.botId, status: 'queued', submissionId: null, conversationId: null,
  admission: { requestId: input.requestId, phase: 'checking' }, answerText: null, reason: null,
};

// Observe the actual lock operations, durable ID and RPCs, not just the classification returned to the view.
async function settle(options = {}) {
  const handle = { key: 'original-editor', attemptId: 'original-attempt' };
  const started = { handle, attempt: { input, owner: identity } };
  const calls = [];
  let active = true;
  const composer = {
    hasAttempt(h) { assert.equal(h, handle); return active; },
    setPending(h, id) { assert.equal(h, handle); assert.equal(id, row.id); calls.push('publish'); },
    releaseIfNotSent(h, confirmed) { assert.equal(h, handle); assert.equal(confirmed, true); calls.push('release-unsent'); return { ok: !options.existingId }; },
    finishSend(h, restoreRejected) { assert.equal(h, handle); calls.push(restoreRejected ? 'restore-rejected' : 'finish'); },
    markUnconfirmed(h) { assert.equal(h, handle); calls.push('freeze'); },
  };
  const api = {
    identity: { ...identity, targetDeviceId: 'relay-default' }, snapshot: { clientId: row.deviceId },
    transportConnected: !options.offline,
    async pending(owner, op, params) {
      assert.equal(owner, identity);
      calls.push(op);
      if (op === 'pending_enqueue') {
        assert.equal(params.input, input);
        if (options.enqueueError) throw options.enqueueError;
        if (options.superseded === 'enqueue') active = false;
        return 'queued' in options ? options.queued : row;
      }
      assert.equal(op, 'pending_send');
      assert.deepEqual(params, { id: row.id });
      if (options.sendError) throw options.sendError;
      if (options.superseded === 'send') active = false;
      return options.sent;
    },
    reportError() { calls.push('report'); if (options.brokenReporter) throw notSent; },
  };
  const result = await settleComposerAttempt(api, identity, composer, started, () => {
    if (options.superseded === 'observer') active = false;
    if (options.newGeneration) api.identity = { ...api.identity, generation: 2 };
    if (options.newProfile) api.identity = { ...api.identity, profileId: 'other-account' };
    if (options.onQueuedError) throw options.onQueuedError;
  }, () => !options.leftPage, options.prepare);
  return { calls, result };
}

const send = [...enqueue, 'publish', 'pending_send'];
for (const [name, options, kind, expected] of [
  ['preflight throws', { prepare: async () => { throw unknown; } }, 'not-sent', ['release-unsent']],
  ['not queued', { enqueueError: notSent }, 'not-sent', [...enqueue, 'release-unsent']],
  ['known ID prevents unsent release', { enqueueError: notSent, existingId: true }, 'unconfirmed', [...enqueue, 'release-unsent', 'freeze']],
  ['empty enqueue', { queued: null }, 'unconfirmed', [...enqueue, 'freeze']],
  ['foreign enqueue', { queued: { ...row, deviceId: 'another-owner' } }, 'unconfirmed', [...enqueue, 'freeze']],
  ['wrong chips', { queued: { ...row, bodyParts: [{ type: 'text', text: row.text }] } }, 'unconfirmed', [...enqueue, 'freeze']],
  ['missing ID', { queued: { ...row, id: ' ' } }, 'unconfirmed', [...enqueue, 'freeze']],
  ['left editor after enqueue, same authorized session sends once', { leftPage: true, sent: { ...row, state: 'accepted', receipt } }, 'accepted', [...send, 'finish']],
  ['left editor and changed profile, never dispatch', { leftPage: true, newProfile: true }, 'queued', [...enqueue, 'publish', 'finish']],
  ['offline', { offline: true }, 'queued', [...enqueue, 'publish', 'finish']],
  ['disconnected generation', { newGeneration: true }, 'queued', [...enqueue, 'publish', 'finish']],
  ['account changed', { newProfile: true }, 'queued', [...enqueue, 'publish', 'finish']],
  ['queue observer throws not-sent', { onQueuedError: notSent, brokenReporter: true }, 'queued', [...enqueue, 'publish', 'report', 'finish']],
  ['superseded before publishing ID', { superseded: 'enqueue' }, 'superseded', enqueue],
  ['superseded before dispatch', { superseded: 'observer' }, 'superseded', [...enqueue, 'publish']],
  ['superseded before acceptance callbacks', { superseded: 'send', sent: { ...row, state: 'accepted', receipt } }, 'superseded', send],
  ['older accepted row offline', { offline: true, queued: { ...row, state: 'accepted' } }, 'accepted', [...enqueue, 'publish', 'finish']],
  ['older rejected row online', { queued: { ...row, state: 'rejected' } }, 'rejected', [...enqueue, 'publish', 'restore-rejected']],
  ['older in-flight row online', { queued: { ...row, state: 'sending' } }, 'unconfirmed', [...enqueue, 'publish', 'freeze']],
  ['older unknown row offline', { offline: true, queued: { ...row, state: 'unconfirmed' } }, 'unconfirmed', [...enqueue, 'publish', 'freeze']],
  ['matching pending after send', { sent: row }, 'queued', [...send, 'finish']],
  ['matching sending after send', { sent: { ...row, state: 'sending' } }, 'unconfirmed', [...send, 'freeze']],
  ['unknown record state', { sent: { ...row, state: 'future-state' } }, 'unconfirmed', [...send, 'freeze']],
  ['empty send response', { sent: null }, 'unconfirmed', [...send, 'freeze']],
  ['foreign response', { sent: { ...row, deviceId: 'another-owner', state: 'accepted' } }, 'unconfirmed', [...send, 'freeze']],
  ['another durable ID', { sent: { ...row, id: 'foreign-id', state: 'rejected' } }, 'unconfirmed', [...send, 'freeze']],
  ['another delivery mode', { sent: { ...row, delivery: 'followUp', state: 'accepted' } }, 'unconfirmed', [...send, 'freeze']],
  ['another image', { sent: { ...row, attachments: [], state: 'accepted' } }, 'unconfirmed', [...send, 'freeze']],
  ['send RPC throws not-sent', { sendError: notSent }, 'unconfirmed', [...send, 'freeze']],
  ['withdrawn draft is not restored twice', { sent: { ...row, state: 'rejected', lastError: { code: 'CANCELLED', outcome: 'not-sent' } } }, 'rejected', [...send, 'finish']],
]) {
  test(`settleComposerAttempt: ${name}`, async () => {
    const { result, calls } = await settle(options);
    assert.equal(result.kind, kind);
    assert.deepEqual(calls, expected);
  });
}

test('settleComposerAttempt: accepted row unlocks independently from optional Host details', async () => {
  for (const [candidate, expected] of [[receipt, receipt], [null, null], [{}, null], [{ ...receipt, requestId: 'foreign' }, null],
    [{ ...receipt, admission: { requestId: 'another-turn', phase: 'checking' } }, null]]) {
    const { calls, result } = await settle({ sent: { ...row, state: 'accepted', receipt: candidate } });
    assert.deepEqual(calls, [...send, 'finish']);
    assert.equal(result.kind, 'accepted');
    assert.deepEqual(result.receipt, expected);
  }
});
