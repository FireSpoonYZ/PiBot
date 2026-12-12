import assert from 'node:assert/strict';
import test from 'node:test';
import { botCreateAttempt, botCreateReceipt, initialBotModelPatch, pendingBotCreation } from '../src/center-admin/createBot.ts';

const device = { deviceId: 'original', name: 'Desktop' };

test('Center keeps a lost or mismatched create receipt bound to the submitted device and parameters', () => {
  const form = new FormData();
  form.set('role', ' Alpha ');
  form.set('cwd', ' /workspace ');
  form.set('modelRef', 'custom');
  form.set('makePrimary', 'on');
  const attempt = botCreateAttempt(device, form, 'first');
  form.set('role', 'different');
  assert.deepEqual(attempt.body, { requestId: 'first', role: 'Alpha', cwd: '/workspace', makePrimary: true });
  assert.equal(attempt.modelRef, 'custom');
  assert.equal(pendingBotCreation([{ status: 'sending', attempt }], device.deviceId), true);
  for (const receipt of [
    botCreateReceipt(attempt, undefined, { code: 'CENTER_OFFLINE' }),
    botCreateReceipt(attempt, undefined, { code: 'INVALID_ARGUMENT', outcome: 'unconfirmed' }),
    botCreateReceipt(attempt, { deviceId: 'other', botId: 'same-name', name: 'Alpha' }),
    botCreateReceipt(attempt, { deviceId: device.deviceId, botId: ' ', name: 'Alpha' }),
  ]) {
    assert.deepEqual(receipt, { status: 'unconfirmed', attempt });
    assert.equal(pendingBotCreation([receipt], device.deviceId), true);
    assert.equal(pendingBotCreation([receipt], 'other'), false);
  }
  assert.equal(botCreateReceipt(attempt, undefined, { code: 'INVALID_CWD' }), null);
});

test('Center commits the Bot identity before a conflicting model setup can fail', () => {
  const form = new FormData();
  form.set('role', 'Alpha');
  form.set('modelRef', 'custom');
  const attempt = botCreateAttempt(device, form, 'second');
  const bot = { deviceId: device.deviceId, botId: 'created', name: 'Alpha' };
  const receipt = botCreateReceipt(attempt, bot);
  assert.deepEqual(receipt, { status: 'setting-model', bot });
  assert.throws(() => initialBotModelPatch({ overrides: { modelRef: 'other' }, revision: 1 }, attempt.modelRef, (_, en) => en), /not overwritten/);
  assert.equal(receipt.bot.botId, 'created');
  assert.equal('attempt' in receipt, false);
});
