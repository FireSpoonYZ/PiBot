import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverComposerAttempt } from '../../desktop/web/src/chatComposerDelivery.ts';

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
