import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { encodeErrorFrame } from '../../host-core/android-bridge-protocol.js';
import { openPendingClient } from '../../host-core/pending-client.js';
import { readControlHostFrame } from '../../host-core/remote-control-protocol.js';
import { isDefiniteSendFailure } from '../src/botOperations.ts';

function openOutbox(t, call) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-message-rejections-'));
  const outbox = openPendingClient({ dataRoot, deviceId: 'client', call });
  t.after(async () => {
    await outbox.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return outbox;
}

test('message write failures: direct submit draft vs. primary and room outbox states', async t => {
  let failure;
  const outbox = openOutbox(t, async () => { throw failure; });
  const responded = code => ({ code, outcome: 'responded' });
  let id = 0;
  // Error, release direct-submit draft?, durable submit state, durable room publish state.
  for (const [error, draft, primary, room] of [
    ...['INVALID_ARGUMENT', 'REQUEST_CONFLICT'].map(code => [responded(code), true, 'rejected', 'rejected']),
    ...['INVALID_CWD', 'BOT_NOT_FOUND', 'BOT_ARCHIVED', 'MODEL_REQUIRED', 'MODEL_NOT_FOUND', 'AGY_HISTORY_CHANGED',
      'MODEL_NO_VISION', 'ATTACHMENT_NOT_FOUND'].map(code => [responded(code), true, 'rejected', 'unconfirmed']),
    ...['SCOPE_NOT_FOUND', 'SCOPE_FORBIDDEN', 'MESSAGE_NOT_FOUND'].map(code => [responded(code), false, 'unconfirmed', 'rejected']),
    ...['STORE_FAILED', 'BAD_RESPONSE', 'SUBMISSION_NOT_FOUND', 'RESPONSE_TOO_LARGE', 'SCOPE_DELETED', 'RUNTIME_BUSY', 'CENTER_OFFLINE'].map(code =>
      [responded(code), false, 'unconfirmed', 'unconfirmed']),
    [{ code: 'OFFLINE', outcome: 'not-sent' }, true, 'pending', 'pending'],
    [{ code: 'MODEL_NO_VISION' }, false, 'unconfirmed', 'unconfirmed'],
    [{ code: 'MODEL_NO_VISION', status: 409 }, false, 'rejected', 'unconfirmed'],
    [{ code: 'MESSAGE_NOT_FOUND', status: 404 }, false, 'unconfirmed', 'rejected'],
    [{ code: 'MODEL_NO_VISION', status: 500 }, false, 'unconfirmed', 'unconfirmed'],
    [{ code: 'BOT_ARCHIVED', status: 409, outcome: 'unconfirmed' }, false, 'unconfirmed', 'unconfirmed'],
    [{ code: 'BOT_ARCHIVED', status: 409, outcome: 'invalid' }, false, 'unconfirmed', 'unconfirmed'],
  ]) {
    failure = error;
    const label = JSON.stringify(error);
    assert.equal(isDefiniteSendFailure(error), draft, label);
    for (const [kind, expected] of [['primary', primary], ['room', room]]) {
      const key = String(++id);
      const target = kind === 'primary' ? { botId: 'bot', requestId: key } : { scopeId: 'room', messageId: key };
      const row = await outbox.enqueue({ kind, targetDeviceId: 'host', text: 'message', ...target });
      const sent = await outbox.send(row.id);
      assert.equal(sent.state, expected, `${kind}: ${label}`);
      assert.equal(sent.lastError.code, error.code === 'SCOPE_DELETED' ? 'INTERNAL' : error.code, label);
      if (error.outcome === 'responded' || error.outcome === 'not-sent') {
        assert.equal(sent.lastError.outcome, error.outcome, label);
      }
    }
  }
});

test('new rejection evidence fits existing remote Control and Android bridge error frames', () => {
  const wire = code => readControlHostFrame({ type: 'control-result', routeId: 'route', ok: false, code, outcome: 'responded' });
  const mobile = code => encodeErrorFrame('call', code, 'responded');
  for (const code of ['BOT_ARCHIVED', 'MODEL_NO_VISION', 'ATTACHMENT_NOT_FOUND', 'MESSAGE_NOT_FOUND']) {
    assert.equal(wire(code).code, code);
    assert.equal(mobile(code).code, code);
  }
  // The ledger has a tombstone code, but neither wire can convey it. Do not expand the protocol here.
  assert.throws(() => wire('SCOPE_DELETED'), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => mobile('SCOPE_DELETED'), { code: 'INTERNAL' });
});

test('room read miss permits explicit resend only on confirmed, matching lookup; missing replyTo rejects the write', async t => {
  const methods = [];
  let lookupError;
  const outbox = openOutbox(t, async (_target, method) => {
    methods.push(method);
    if (method === 'getScopeMessage') throw lookupError;
    if (methods.length === 1) throw { code: 'TIMEOUT', outcome: 'unconfirmed' };
    throw { code: 'MESSAGE_NOT_FOUND', outcome: 'responded' };
  });
  const row = await outbox.enqueue({ kind: 'room', targetDeviceId: 'host', scopeId: 'room', messageId: 'reply', text: 'reply', replyTo: 'parent' });
  assert.equal((await outbox.send(row.id)).state, 'unconfirmed');
  for (const error of [{ code: 'MESSAGE_NOT_FOUND', status: 404, outcome: 'unconfirmed' },
    { code: 'SUBMISSION_NOT_FOUND', outcome: 'responded' }]) {
    lookupError = error;
    assert.equal((await outbox.send(row.id)).state, 'unconfirmed');
  }
  lookupError = { code: 'MESSAGE_NOT_FOUND', status: 404 };
  assert.equal((await outbox.reconcile(row.id)).state, 'unconfirmed');
  assert.equal((await outbox.send(row.id)).state, 'rejected');
  assert.deepEqual(methods, ['publishUserMessage', 'getScopeMessage', 'getScopeMessage', 'getScopeMessage', 'getScopeMessage', 'publishUserMessage']);
});

test('lost submit response recovers the accepted receipt even when its later admission failed', async t => {
  const methods = [];
  const receipt = { botId: 'bot', requestId: 'request', conversationId: null, submissionId: null, status: 'queued',
    answerText: null, reason: null, admission: { requestId: 'request', phase: 'failed',
      error: { code: 'MODEL_NO_VISION', message: 'model does not accept image input' } } };
  const outbox = openOutbox(t, async (_target, method) => {
    methods.push(method);
    if (method === 'submit') throw { code: 'STORE_FAILED', outcome: 'responded' };
    return receipt;
  });
  const row = await outbox.enqueue({ kind: 'primary', targetDeviceId: 'host', botId: 'bot', requestId: 'request', text: 'message' });
  assert.equal((await outbox.send(row.id)).state, 'unconfirmed');
  const recovered = await outbox.send(row.id);
  assert.equal(recovered.state, 'accepted');
  assert.deepEqual(recovered.receipt, receipt);
  assert.deepEqual(await outbox.send(row.id), recovered);
  assert.deepEqual(methods, ['submit', 'getSubmission']);
});
