import assert from 'node:assert/strict';
import test from 'node:test';
import { submitAdmissionRetry } from '../src/composerFlowControl.ts';

const original = {
  botId: 'bot-A', requestId: 'failed-A', text: ' quoted draft ', attachments: ['first', 'second'],
  bodyParts: [{ type: 'text', text: ' quoted draft ' }], delivery: 'steer',
};
const accepted = { botId: original.botId, requestId: original.requestId, status: 'queued', submissionId: null, conversationId: null, answerText: null, reason: null };
const failed = { phase: 'failed', requestId: original.requestId };
const record = Object.freeze({ ...original, pendingId: 'outbox', phase: 'accepted', receipt: accepted });

test('admission retry sends only the original submit fields for the displayed failure', async () => {
  const calls = [];
  const submit = async params => { calls.push(params); return accepted; };
  assert.equal(await submitAdmissionRetry(original.botId, record, () => ({ ...failed, requestId: 'other' }), submit), null);
  assert.equal(await submitAdmissionRetry(original.botId, record, () => failed, submit), accepted);
  assert.equal(await submitAdmissionRetry(original.botId, record, () => ({ ...failed, phase: 'checking' }), submit), null);
  assert.deepEqual(calls, [original]);
});

test('a same-request live advance before the reply does not discard the accepted retry receipt', async () => {
  let current = failed;
  const receipt = await submitAdmissionRetry(original.botId, record, () => current, async () => {
    current = { ...failed, phase: 'checking' };
    return accepted;
  });
  assert.equal(receipt, accepted);
});

test('not-sent and unknown retry outcomes leave the original acceptance intact', async () => {
  for (const outcome of ['not-sent', 'unconfirmed']) {
    const error = Object.assign(new Error('retry failed'), { outcome });
    await assert.rejects(submitAdmissionRetry(original.botId, record, () => failed, async () => { throw error; }), e => e === error);
    assert.equal(record.phase, 'accepted');
    assert.equal(record.receipt, accepted);
  }
});

test('admission retry ignores a mismatched receipt and late success or failure after replacement', async () => {
  for (const wrong of [{ requestId: 'other' }, { botId: 'other' }, { status: 'invalid' }, { text: 'different' }, { attachments: [{ id: 'second' }, { id: 'first' }] }]) {
    assert.equal(await submitAdmissionRetry(original.botId, record, () => failed, async () => ({ ...accepted, ...wrong })), null);
  }
  for (const settle of [d => d.resolve(accepted), d => d.reject(new Error('old retry'))]) {
    let current = failed;
    const deferred = Promise.withResolvers();
    const retry = submitAdmissionRetry(original.botId, record, () => current, () => deferred.promise);
    current = null;
    settle(deferred);
    assert.equal(await retry, null);
  }
});
