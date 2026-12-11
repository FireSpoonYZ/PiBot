import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openPendingClient } from '../../host-core/pending-client.js';
import { HOST_ATTACHED_IMAGE_LINE_PREFIX, mergeQueuedStripItems } from '../src/composerFlowControl.ts';
import { mergeRecalledParts, recallQueuedSnapshot, stopWithQueueRecall } from '../src/queuedRecall.ts';

test('queue recall: SQLite cancellation and Host withdrawals restore only confirmed input to the originating editor', async t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'queue-recall-'));
  const client = openPendingClient({ dataRoot, deviceId: 'client', call: () => assert.fail('must not send') });
  t.after(async () => { await client.close(); rmSync(dataRoot, { recursive: true, force: true }); });
  const botId = 'bot';
  const identity = { targetDeviceId: 'device', profileId: 'profile', generation: 1, kind: 'relay' };
  const enqueue = (requestId, text, extras) => client.enqueue({ kind: 'primary', targetDeviceId: 'device', botId, requestId, text, ...extras });
  const chip = { type: 'centerFile', libraryId: '00000000-0000-4000-8000-000000000001', fileId: '00000000-0000-4000-8000-000000000002', nameAtInsert: 'notes' };
  const tail = `\nMy own line:\n${HOST_ATTACHED_IMAGE_LINE_PREFIX}/my/path`;
  const text = `@notes${tail}`;
  const parts = [chip, { type: 'text', text: tail }];
  assert.deepEqual(mergeRecalledParts('legacy draft', [], [text], [parts]), {
    text: text + '\nlegacy draft', bodyParts: [chip, { type: 'text', text: tail + '\nlegacy draft' }],
  });
  const a = await enqueue('local', text, { bodyParts: parts });
  const b = await enqueue('both', 'queued twice');
  const photo = { id: 'b'.repeat(64), name: 'b.png', mimeType: 'image/png', size: 68, width: 1, height: 1 };
  const goodImage = await enqueue('image-only', '', { attachments: [photo.id] });
  const imageId = 'a'.repeat(64);
  const missing = await enqueue('missing-image', '', { attachments: [imageId] });
  const other = await enqueue('not-shown', 'not in the snapshot');
  const bad = await enqueue('not-cancelled', 'no proof');
  const merges = [];
  const cleared = [];
  const reads = [];
  let current = true;
  const target = {
    botId,
    t: (_, en) => en,
    onConfirmed: id => cleared.push(id),
    outbox: { identity, botId, api: { pending(owner, op, { id, options }) {
      assert.equal(owner, identity);
      if (op === 'pending_list') return client.list(options);
      if (op === 'pending_get') return client.get(id);
      assert.equal(op, 'pending_cancel');
      if (id === bad.id) return { ...bad, state: 'rejected', lastError: { code: 'REQUEST_CONFLICT', outcome: 'responded' } };
      return client.cancel(id);
    } } },
    editor: { handled: new Set(), current: () => current, attachments: () => [], merge: (...args) => merges.push(args) },
    fetchAttachment: async id => {
      reads.push(id);
      if (id === photo.id) return { ...photo, data: 'not retained' };
      throw Error('missing image');
    },
  };
  const strip = mergeQueuedStripItems(['both', 'unreachable'].map(requestId => ({ requestId })), [a, b, goodImage, missing, bad], botId, 'device');
  const requested = [];
  const withdrawn = { requestId: 'both', delivery: 'followUp', text: b.text };
  const withdraw = async id => {
    requested.push(id);
    if (id === 'unreachable') throw Error('disconnected');
    return { botId, withdrawn: [withdrawn, withdrawn] };
  };
  await assert.rejects(recallQueuedSnapshot(target, strip, withdraw), error =>
    error.message.includes('Images unavailable') && error.message.includes('not confirmed') && error.message.includes('disconnected'));
  assert.deepEqual(requested, ['both', 'unreachable']);
  assert.deepEqual(cleared, ['both', 'local', 'image-only']);
  assert.deepEqual(merges, [[[b.text, text, ''], [photo], [undefined, parts, undefined]]]);
  assert.deepEqual(reads, [photo.id, imageId]);
  assert.equal((await client.get(missing.id)).state, 'pending');
  assert.equal((await client.get(other.id)).state, 'pending');
  assert.equal((await client.get(a.id)).lastError.code, 'CANCELLED');

  // Explicit discard doesn't need images and must never write the original input back.
  await recallQueuedSnapshot(target, strip.filter(item => item.requestId === 'missing-image'), withdraw, false);
  assert.equal((await client.get(missing.id)).lastError.code, 'CANCELLED');
  assert.deepEqual(reads, [photo.id, imageId]);
  assert.equal(merges.length, 1);

  // Stop covers the remaining local queue, not the strip; a failed abort cannot swallow its successful cancellations.
  let stops = 0;
  await assert.rejects(stopWithQueueRecall(target, async () => { stops++; throw Error('abort failed'); }), /abort failed/);
  assert.equal(stops, 1);
  assert.deepEqual(merges[1][0], [other.text]);
  assert.equal((await client.get(bad.id)).state, 'pending');

  // Host data already withdrawn is irreversible; a late image reply cannot hydrate a replacement editor.
  target.fetchAttachment = async id => {
    current = false;
    return { id, name: 'image.png', mimeType: 'image/png', size: 68, width: 1, height: 1 };
  };
  await assert.rejects(recallQueuedSnapshot(target, [{ source: 'host', requestId: 'old-editor' }], async requestId =>
    ({ botId, withdrawn: [{ requestId, text: '', delivery: 'followUp', attachments: [imageId] }] })), /original composer changed/);
  assert.equal(merges.length, 2);
});

test('stop dispatches at confirmation without waiting for local queue reads', async () => {
  const page = Promise.withResolvers();
  let stops = 0;
  const target = {
    botId: 'original', t: (_, en) => en, editor: { current: () => true, handled: new Set() },
    outbox: { identity: { targetDeviceId: 'd' }, botId: 'original', api: { pending: () => page.promise } },
  };
  const stopped = stopWithQueueRecall(target, async () => { stops++; return { botId: 'original', withdrawn: [] }; });
  try { assert.equal(stops, 1); } finally { page.resolve({ items: [], nextCursor: null }); }
  assert.deepEqual(await stopped, []);
});
