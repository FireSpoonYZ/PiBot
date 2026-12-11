import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useChatComposer } from '../../desktop/web/src/chatComposer.ts';
import {
  canAdvanceComposerSubmission, composerRecordDisposition, matchesComposerInput, matchesComposerSubmission, matchesSubmissionOwner, readComposerReceipt,
} from '../src/connection/composerReceipt.ts';

const identity = { profileId: 'original-profile', targetDeviceId: 'original-host', kind: 'relay', generation: 4 };
const file = { type: 'centerFile', libraryId: '12345678-1234-4123-a123-123456789abc', fileId: 'abcdef00-1234-4123-a123-123456789abc', nameAtInsert: 'report' };
const images = ['a'.repeat(64), 'b'.repeat(64)];
const primary = { kind: 'primary', targetDeviceId: identity.targetDeviceId, botId: 'original-bot', requestId: 'request',
  text: '@report', bodyParts: [file], attachments: images };
const room = { kind: 'room', targetDeviceId: identity.targetDeviceId, scopeId: 'room', messageId: 'message', replyTo: 'parent', text: 'reply' };
const row = { ...primary, id: 'durable', state: 'pending', receipt: null, lastError: null };
const queued = { botId: primary.botId, requestId: primary.requestId, status: 'queued', submissionId: null, conversationId: null, answerText: null, reason: null };
const done = { ...queued, status: 'done', submissionId: 7, conversationId: 'conversation', answerText: 'answer' };

test('voice and typed direct submits require a complete receipt for the original Bot and request', () => {
  for (const receipt of [null, {}, { ...queued, botId: 'other' }, { ...done, requestId: 'other' },
    { ...queued, admission: { requestId: 'other', phase: 'failed' } }, { ...done, answerText: 123 }]) {
    assert.equal(matchesSubmissionOwner(receipt, primary.botId, primary.requestId), false);
    assert.equal(matchesComposerSubmission(receipt, primary), false);
  }
  assert.ok(matchesSubmissionOwner(done, primary.botId, primary.requestId));
  assert.ok(matchesComposerSubmission(done, primary));
  assert.equal(matchesComposerSubmission({ ...queued, text: 'another draft' }, primary), false);
});

// Only the ordered reads in the script exist. Any mutation, extra fallback, or retargeting fails the test.
function reads(...steps) {
  const api = {
    identity: { ...identity, targetDeviceId: 'relay-default' }, transportConnected: true,
    async pending(owner, op, args) {
      assert.deepEqual(owner, identity);
      const [expected, result, check] = steps.shift() ?? [];
      assert.equal(op, expected);
      check?.(args);
      return result;
    },
    async call(owner, op, args) {
      assert.deepEqual(args, { botId: primary.botId, requestId: primary.requestId });
      return this.pending(owner, op, args);
    },
  };
  return { api, async recover(input = primary, id = row.id, current = () => true, known) {
    const result = await readComposerReceipt(api, identity, input, id, current, known);
    assert.deepEqual(steps, []);
    return result;
  } };
}
const page = (...items) => ({ items, nextCursor: null });

test('composerRecordDisposition distinguishes durable queuing from Host admission and fails closed on new states', async () => {
  for (const [state, expected] of [['pending', 'queued'], ['accepted', 'accepted'], ['rejected', 'rejected'], ['sending', 'unconfirmed'], ['unconfirmed', 'unconfirmed'], ['new-state', 'unconfirmed']]) {
    assert.equal(composerRecordDisposition(state), expected);
    const script = reads(['pending_get', { ...row, state }]);
    script.api.transportConnected = false;
    const outcome = await script.recover();
    assert.equal(outcome.disposition, expected);
    assert.equal(outcome.action, expected === 'unconfirmed' ? 'kept' : 'finished');
    assert.equal(outcome.receipt, null);
  }
});

test('readComposerReceipt fences known IDs, logical keys, payload and reply target before any weaker lookup', async () => {
  for (const change of [ { id: 'other' }, { targetDeviceId: 'elsewhere' }, { kind: 'room' }, { botId: 'other' }, { requestId: 'other' },
    { text: 'different' }, { bodyParts: [{ ...file, fileId: file.libraryId }] }, { attachments: [...images].reverse() }, { delivery: 'steer' } ]) {
    const bad = { ...row, ...change, state: 'accepted' };
    assert.notEqual((await reads(['pending_get', bad]).recover()).action, 'finished');
  }
  assert.ok(matchesComposerInput({ ...row, delivery: 'followUp' }, primary));
  for (const change of [{ scopeId: 'other' }, { messageId: 'other' }, { replyTo: null }, { targetDeviceId: 'other' }]) {
    assert.ok(!matchesComposerInput({ ...room, id: 'row', state: 'pending', ...change }, room));
  }
  assert.ok(matchesComposerInput({ ...room, id: 'row', replyTo: null }, { ...room, replyTo: undefined }));
  const wrongImages = { ...row, state: 'unconfirmed', attachments: [...images].reverse() };
  assert.notEqual((await reads(['pending_list', page(wrongImages)]).recover(primary, null)).action, 'finished');
  assert.notEqual((await reads(['pending_get', null], ['pending_list', page({ ...row, id: 'replacement' })]).recover()).action, 'finished');
});

test('readComposerReceipt paginates by business key and rechecks the ID and payload returned by reconcile', async () => {
  const cursor = { deviceId: 'client', afterId: 'cursor', state: null };
  const original = { ...row, state: 'sending' };
  for (const [response, expected] of [[{ ...row, state: 'accepted', receipt: done }, 'accepted'],
    [row, 'queued'], [{ ...row, state: 'rejected' }, 'rejected'], [original, 'unconfirmed'],
    [{ ...row, id: 'wrong-row' }, 'unconfirmed'], [{ ...row, text: 'wrong' }, 'unconfirmed'], [null, 'unconfirmed']]) {
    const out = await reads(['pending_list', { items: [{ ...row, botId: 'unrelated' }], nextCursor: cursor }],
      ['pending_list', page(original), args => assert.deepEqual(args.options.cursor, cursor)],
      ['pending_reconcile', response, args => assert.deepEqual(args, { id: row.id })]).recover(primary, null);
    assert.equal(out.disposition, expected);
    assert.equal(out.restoreRejected, expected === 'rejected');
  }
  const cancel = { ...row, state: 'rejected', lastError: { code: 'CANCELLED', outcome: 'not-sent' } };
  const out = await reads(['pending_get', cancel]).recover();
  assert.equal(out.action, 'finished');
  assert.equal(out.restoreRejected, false);
});

test('readComposerReceipt accepts a scoped legacy Host receipt only after an exhaustive, non-conflicting search', async () => {
  const echo = { ...done, bodyParts: [file], attachments: images.map(id => ({ id, name: 'image.png', mimeType: 'image/png', size: 20, width: 1, height: 1 })), delivery: 'followUp', text: primary.text };
  for (const receipt of [queued, done, echo]) {
    const out = await reads(['pending_get', null], ['pending_list', page()], ['getSubmission', receipt]).recover();
    assert.equal(out.action, 'finished');
    assert.equal(out.disposition, 'accepted');
    assert.equal(out.recordId, null);
    assert.equal(out.receipt, receipt);
  }
  for (const receipt of [null, { requestId: primary.requestId }, { ...done, requestId: 'other' }, { ...done, botId: 'other' },
    { ...done, status: 'unknown' }, { ...done, targetDeviceId: 'other' }, { ...done, admission: { requestId: 'other', phase: 'queued' } }, { ...echo, text: 'other' },
    { ...echo, attachments: [...echo.attachments].reverse() }, { ...echo, bodyParts: [] }, { ...echo, delivery: 'steer' }]) {
    const out = await reads(['pending_list', page()], ['getSubmission', receipt]).recover(primary, null);
    assert.equal(out.disposition, 'unconfirmed');
    if (receipt) {
      const confirmed = await reads(['pending_get', { ...row, state: 'accepted', receipt }]).recover();
      assert.equal(confirmed.disposition, 'accepted');  // durable, fully matching row
      assert.equal(confirmed.receipt, null);            // unusable details cannot update the conversation
    }
  }
  const pages = Array.from({ length: 20 }, (_, i) => ['pending_list', { items: [], nextCursor: { afterId: String(i) } }]);
  assert.notEqual((await reads(...pages).recover(primary, null)).action, 'finished');
});

test('readComposerReceipt never discards a matching known Host receipt for a stale ledger state or regressive Host status', async () => {
  for (const state of ['pending', 'sending', 'unconfirmed', 'accepted', 'rejected']) {
    const candidate = { ...row, state, receipt: state === 'accepted' ? queued : null };
    const out = await reads(['pending_get', candidate]).recover(primary, row.id, () => true, done);
    assert.equal(out.disposition, 'accepted');
    assert.equal(out.receipt, done);
    assert.equal(out.restoreRejected, false);
  }
  assert.equal(canAdvanceComposerSubmission(done, queued), false);
  assert.equal(canAdvanceComposerSubmission(queued, done), true);
  assert.equal(canAdvanceComposerSubmission({ ...done, status: 'placed' }, queued), false);
  assert.equal((await reads(['pending_get', { ...row, text: 'conflict' }]).recover(primary, row.id, () => true, done)).disposition, 'unconfirmed');
  assert.equal((await reads().recover(primary, row.id, () => true, { ...done, bodyParts: [] })).disposition, 'unconfirmed');
  const otherSubmission = { ...row, state: 'accepted', receipt: { ...done, submissionId: 99 } };
  assert.equal((await reads(['pending_get', otherSubmission]).recover(primary, row.id, () => true, done)).disposition, 'unconfirmed');
});

test('readComposerReceipt fences a stale editor/owner before and after each await, and never sends after a read failure', async () => {
  assert.equal((await reads().recover(primary, row.id, () => false)).found, false);
  for (const change of [{ profileId: 'new' }, { kind: 'local' }, { generation: 5 }]) {
    const env = reads(['pending_get', row, () => { env.api.identity = { ...identity, ...change }; }]);
    assert.notEqual((await env.recover()).action, 'finished');
  }
  let originalSession = true;
  const out = await reads(['pending_list', page()], ['getSubmission', done, () => { originalSession = false; }]).recover(primary, null, () => originalSession);
  assert.equal(out.found, false);
  await assert.rejects(reads(['pending_get', null, () => { throw Error('read failed'); }]).recover(), /read failed/);
});

// No DOM/visual assertions: new hook instances read the real module-level attempt across views.
function composerView(api) {
  let editor;
  renderToStaticMarkup(createElement(() => {
    editor = useChatComposer({ api, identity, target: { kind: 'primary', id: primary.botId } });
    return null;
  }));
  return editor;
}

test('useChatComposer.reconcile leaves a live send alone across remount, then releases the exact durable queued attempt', async () => {
  const { api } = reads(['pending_get', row]);
  const editor = composerView(api);
  const started = editor.beginSend(primary);
  const remount = composerView(api);
  const handle = { key: remount.key, attemptId: started.attempt.id };
  assert.notEqual(remount.key, started.key);
  assert.equal((await remount.reconcile(handle)).action, 'kept');
  const flight = Promise.withResolvers();
  const sending = (async () => {
    editor.setPending(started.handle, row.id);
    await flight.promise;
    editor.markUnconfirmed(started.handle);
  })();
  assert.equal((await remount.reconcile(handle)).action, 'kept');
  assert.equal(remount.beginSend(primary), null);
  flight.resolve();
  await sending;
  assert.equal((await remount.reconcile(handle)).disposition, 'queued');
  assert.equal(composerView(api).attempt, null);
});

test('useChatComposer.reconcile cannot release a replacement attempt when a suspended read completes', async () => {
  const late = Promise.withResolvers();
  const { api } = reads(['pending_get', late.promise]);
  const editor = composerView(api);
  const { handle } = editor.beginSend(primary);
  editor.setPending(handle, row.id);
  editor.markUnconfirmed(handle);
  const poll = editor.reconcile(handle);
  editor.finishSend(handle);
  const replacement = editor.beginSend({ ...primary, requestId: 'new-request' });
  late.resolve(row);
  assert.equal((await poll).action, 'kept');
  assert.equal(composerView(api).attempt.id, replacement.attempt.id);
  editor.finishSend(replacement.handle);
});
