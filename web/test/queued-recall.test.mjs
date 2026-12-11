import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openPendingClient } from '../../host-core/pending-client.js';
import { dedupeAttachmentMetas, HOST_ATTACHED_IMAGE_LINE_PREFIX, IMAGE_MAX_COUNT, mergeQueuedStripItems } from '../src/composerFlowControl.ts';
import { isQueueRecallEditorCurrent, mergeRecalledParts, recallQueuedSnapshot, stopWithQueueRecall } from '../src/queuedRecall.ts';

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
    outbox: { identity, botId, api: { identity, pending(owner, op, { id, options }) {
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
  const identity = { targetDeviceId: 'd', kind: 'local', profileId: 'p', generation: 1 };
  const target = {
    botId: 'original', t: (_, en) => en, editor: { current: () => true, handled: new Set() },
    outbox: { identity, botId: 'original', api: { identity, pending: () => page.promise } },
  };
  const stopped = stopWithQueueRecall(target, async () => { stops++; return { botId: 'original', withdrawn: [] }; });
  try { assert.equal(stops, 1); } finally { page.resolve({ items: [], nextCursor: null }); }
  assert.deepEqual(await stopped, []);
});

test('recallQueuedSnapshot follows confirmed SQLite outbox-to-Host handoffs by exact frozen requestId only', async t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'queue-recall-handoff-'));
  let submitCalls = 0;
  const client = openPendingClient({
    dataRoot,
    deviceId: 'client',
    call: async (_targetDeviceId, method, params) => {
      assert.equal(method, 'submit');
      submitCalls += 1;
      return {
        botId: params.botId,
        conversationId: null,
        requestId: params.requestId,
        submissionId: null,
        status: 'queued',
        ...(params.bodyParts ? { bodyParts: params.bodyParts } : {}),
        answerText: null,
        reason: null,
      };
    },
  });
  t.after(async () => { await client.close(); rmSync(dataRoot, { recursive: true, force: true }); });

  const botId = 'bot';
  const identity = { targetDeviceId: 'device', profileId: 'profile', generation: 1, kind: 'relay' };
  const chip = { type: 'centerFile', libraryId: '00000000-0000-4000-8000-000000000001', fileId: '00000000-0000-4000-8000-000000000002', nameAtInsert: 'notes' };
  const enqueue = (requestId, text, extras) => client.enqueue({ kind: 'primary', targetDeviceId: 'device', botId, requestId, text, ...extras });

  const dual = await enqueue('dual', 'seen on both');
  const beforeGet = await enqueue('handed-before-get', '@notes local text', { bodyParts: [chip, { type: 'text', text: ' local text' }] });
  const beforeCancel = await enqueue('handed-before-cancel', 'raced between get and cancel');
  const alreadyRan = await enqueue('handed-no-withdrawn', 'already executed on host');
  const forDiscard = await enqueue('handed-discard', 'discard after handoff');

  const strip = [
    ...mergeQueuedStripItems([{ requestId: 'dual' }], [dual, beforeGet, beforeCancel, alreadyRan], botId, 'device'),
    { source: 'host', requestId: 'dual' },
  ];
  // Rows hand off to Host after the user's strip snapshot was captured.
  await client.send(dual.id);
  await client.send(beforeGet.id);
  await client.send(alreadyRan.id);
  const submitsBeforeRecall = submitCalls;

  const merges = [];
  const cleared = [];
  const requested = [];
  let mutatedSnapshot = false;
  let racedOnce = false;
  const api = {
    identity,
    snapshot: { clientId: 'client' },
    async pending(owner, op, { id, options }) {
      assert.equal(owner, identity);
      if (op === 'pending_list') return client.list(options);
      if (op === 'pending_get') {
        if (!mutatedSnapshot) {
          mutatedSnapshot = true;
          strip.push({ source: 'host', requestId: 'injected-after-click' });
          strip[1].requestId = 'mutated-request-id';
          strip[1].outboxRecord.text = 'mutated-text';
        }
        return client.get(id);
      }
      assert.equal(op, 'pending_cancel');
      if (id === beforeCancel.id && !racedOnce) {
        racedOnce = true;
        // Real SQLite handoff between pending_get and pending_cancel: cancel throws REQUEST_CONFLICT.
        await client.send(beforeCancel.id);
      }
      return client.cancel(id);
    },
  };
  const target = {
    botId,
    t: (_, en) => en,
    onConfirmed: id => cleared.push(id),
    outbox: { identity, botId, api },
    editor: { handled: new Set(), current: () => true, attachments: () => [], merge: (...args) => merges.push(args) },
    fetchAttachment: async () => assert.fail('no attachments expected'),
  };
  const hostReplies = {
    dual: [{ requestId: 'dual', delivery: 'followUp', text: 'host dual' }],
    'handed-before-get': [{ requestId: 'handed-before-get', delivery: 'followUp', text: 'host before get' }],
    'handed-before-cancel': [{ requestId: 'handed-before-cancel', delivery: 'followUp', text: 'host before cancel' }],
    'handed-no-withdrawn': [{ requestId: 'unrelated-host-item', delivery: 'followUp', text: 'must ignore' }],
    'handed-discard': [{ requestId: 'handed-discard', delivery: 'followUp', text: 'must not restore' }],
  };
  const withdraw = async requestId => {
    assert.ok(typeof requestId === 'string' && requestId.length > 0);
    requested.push(requestId);
    return { botId, withdrawn: hostReplies[requestId] ?? [] };
  };

  await assert.rejects(recallQueuedSnapshot(target, strip, withdraw), /Host did not confirm/);
  assert.deepEqual(requested, ['dual', 'handed-before-get', 'handed-before-cancel', 'handed-no-withdrawn']);
  assert.deepEqual(cleared, ['dual', 'handed-before-get', 'handed-before-cancel']);
  assert.deepEqual(merges, [[['host dual', 'host before get', 'host before cancel'], [], [undefined, undefined, undefined]]]);
  // Only the simulated in-test race called send once; recall itself never resends.
  assert.equal(submitCalls, submitsBeforeRecall + 1);

  // Handoff doesn't lift the original outbox restore capacity check. Other frozen IDs still settle.
  const image = await enqueue('handed-image', '', { attachments: ['c'.repeat(64)] });
  const textRow = await enqueue('handed-text', 'still fits');
  await client.send(image.id);
  await client.send(textRow.id);
  target.editor.attachments = () => Array.from({ length: IMAGE_MAX_COUNT }, (_, n) => ({ id: String(n), size: 1 }));
  const withdrawnIds = [];
  await assert.rejects(recallQueuedSnapshot(target, mergeQueuedStripItems([], [image, textRow], botId, 'device'), async id => {
    withdrawnIds.push(id);
    return { botId, withdrawn: [{ requestId: id, text: textRow.text }] };
  }), /composer full/);
  assert.deepEqual(withdrawnIds, [textRow.requestId]);
  assert.equal(merges[1][0][0], textRow.text);
  const mixed = { ...target, outbox: { ...target.outbox, api: { identity,
    pending: async () => ({ ...image, state: 'sending' }),
  } } };
  const dualImageStrip = mergeQueuedStripItems([{ requestId: image.requestId, attachmentCount: 1 }], [image], botId, 'device');
  let dualImageWrites = 0;
  await assert.rejects(recallQueuedSnapshot(mixed, dualImageStrip, async () => {
    dualImageWrites++;
    return { botId, withdrawn: [] };
  }), /composer full/);
  assert.equal(dualImageWrites, 0, 'Host-visible image must fit even while the outbox still reports sending');
  // Explicit discard on a handed-off outbox row withdraws once on Host without writing back to draft.
  const discardStrip = mergeQueuedStripItems([], [forDiscard], botId, 'device');
  await client.send(forDiscard.id);
  const discarded = await recallQueuedSnapshot(target, discardStrip, withdraw, false);
  assert.deepEqual(discarded, ['handed-discard']);
  assert.deepEqual(requested.at(-1), 'handed-discard');
  assert.equal(merges.length, 2);
});

test('recallQueuedSnapshot refuses withdraw for missing, mismatched, unconfirmed, or stale-session outbox rows', async t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'queue-recall-guards-'));
  const client = openPendingClient({ dataRoot, deviceId: 'client', call: () => assert.fail('must not send') });
  t.after(async () => { await client.close(); rmSync(dataRoot, { recursive: true, force: true }); });

  const botId = 'bot';
  const identity = { targetDeviceId: 'device', profileId: 'profile', generation: 1, kind: 'relay' };
  const chip = { type: 'centerFile', libraryId: '00000000-0000-4000-8000-000000000001', fileId: '00000000-0000-4000-8000-000000000002', nameAtInsert: 'notes' };
  const imgId = 'c'.repeat(64);
  const base = await client.enqueue({
    kind: 'primary',
    targetDeviceId: 'device',
    botId,
    requestId: 'req-base',
    text: '@notes body',
    bodyParts: [chip, { type: 'text', text: ' body' }],
    attachments: [imgId],
    delivery: 'followUp',
  });
  const receipt = {
    botId,
    conversationId: null,
    requestId: base.requestId,
    submissionId: null,
    status: 'queued',
    bodyParts: base.bodyParts,
    answerText: null,
    reason: null,
  };

  let withdrawals = 0;
  let merges = 0;
  const withdraw = async () => { withdrawals += 1; return { botId, withdrawn: [] }; };

  const badReads = [
    null,
    { ...base, id: 'other-row-id', state: 'accepted', receipt },
    { ...base, deviceId: 'other-client', state: 'accepted', receipt },
    { ...base, targetDeviceId: 'other-device', state: 'accepted', receipt },
    { ...base, botId: 'other-bot', state: 'accepted', receipt },
    { ...base, requestId: 'other-request', state: 'accepted', receipt },
    { ...base, text: 'different text', state: 'accepted', receipt },
    { ...base, bodyParts: [{ type: 'text', text: base.text }], state: 'accepted', receipt },
    { ...base, attachments: [], state: 'accepted', receipt },
    { ...base, delivery: 'steer', state: 'accepted', receipt },
    { ...base, state: 'accepted', receipt: { ...receipt, botId: 'other-bot' } },
    { ...base, state: 'accepted', receipt: { ...receipt, requestId: 'other-request' } },
    { ...base, state: 'accepted', receipt: { ...receipt, text: 'other text' } },
    { ...base, state: 'accepted', receipt: null },
    { ...base, state: 'sending', receipt: null },
    { ...base, state: 'unconfirmed', receipt: null },
    { ...base, state: 'rejected', receipt: null, lastError: { code: 'CANCELLED', outcome: 'not-sent' } },
    { ...base, state: 'rejected', receipt: null, lastError: { code: 'REQUEST_CONFLICT', outcome: 'responded' } },
  ];

  for (const response of badReads) {
    const api = {
      identity,
      snapshot: { clientId: 'client' },
      pending: async (_owner, op) => {
        assert.equal(op, 'pending_get');
        return response;
      },
    };
    const target = {
      botId,
      t: (_, en) => en,
      outbox: { identity, botId, api },
      editor: { handled: new Set(), current: () => true, attachments: () => [], merge: () => { merges += 1; } },
      fetchAttachment: async () => assert.fail('must not fetch images'),
    };
    await assert.rejects(
      recallQueuedSnapshot(target, [{ source: 'outbox', requestId: base.requestId, outboxRecord: base }], withdraw),
      /Pending record changed/,
    );
  }
  assert.equal(withdrawals, 0);
  assert.equal(merges, 0);

  // Missing or mismatched snapshot outboxRecord never reads or withdraws.
  let pendingReads = 0;
  const untouchedTarget = {
    botId,
    t: (_, en) => en,
    outbox: { identity, botId, api: { identity, snapshot: { clientId: 'client' }, pending: async () => { pendingReads += 1; return null; } } },
    editor: { handled: new Set(), current: () => true, attachments: () => [], merge: () => { merges += 1; } },
    fetchAttachment: async () => assert.fail('must not fetch images'),
  };
  for (const badItem of [
    { source: 'outbox', requestId: 'missing-record' },
    { source: 'outbox', requestId: 'other-request', outboxRecord: base },
    { source: 'outbox', requestId: base.requestId, outboxRecord: { ...base, botId: 'other-bot' } },
    { source: 'outbox', requestId: base.requestId, outboxRecord: { ...base, targetDeviceId: 'other-device' } },
  ]) {
    await assert.rejects(recallQueuedSnapshot(untouchedTarget, [badItem], withdraw), /Pending record changed/);
  }
  assert.equal(pendingReads, 0);
  assert.equal(withdrawals, 0);

  // Cancel failure followed by an unconfirmed re-read must not escalate to Host withdraw.
  let getCount = 0;
  const unconfirmedRaceTarget = {
    botId,
    t: (_, en) => en,
    outbox: {
      identity,
      botId,
      api: {
        identity,
        snapshot: { clientId: 'client' },
        pending: async (_owner, op) => {
          if (op === 'pending_get') {
            getCount += 1;
            return getCount === 1 ? { ...base, attachments: undefined } : { ...base, attachments: undefined, state: 'unconfirmed', receipt: null };
          }
          throw Error('cannot cancel pending record in state unconfirmed');
        },
      },
    },
    editor: { handled: new Set(), current: () => true, attachments: () => [], merge: () => { merges += 1; } },
    fetchAttachment: async () => assert.fail('must not fetch images'),
  };
  await assert.rejects(
    recallQueuedSnapshot(unconfirmedRaceTarget, [{ source: 'outbox', requestId: base.requestId, outboxRecord: { ...base, attachments: undefined } }], withdraw),
    /Local cancellation not confirmed/,
  );
  assert.equal(withdrawals, 0);

  // Session invalidation (editor switch, account switch, or generation bump) during pending_get blocks withdraw.
  for (const invalidate of [
    ctx => { ctx.current = false; },
    ctx => { ctx.api.identity = { ...identity, generation: 2 }; },
    ctx => { ctx.api.identity = { ...identity, profileId: 'other-profile' }; },
  ]) {
    const ctx = { current: true, api: null };
    ctx.api = {
      identity,
      snapshot: { clientId: 'client' },
      pending: async () => {
        invalidate(ctx);
        return { ...base, state: 'accepted', receipt };
      },
    };
    const staleTarget = {
      botId,
      t: (_, en) => en,
      outbox: { identity, botId, api: ctx.api },
      editor: { handled: new Set(), current: () => ctx.current, attachments: () => [], merge: () => { merges += 1; } },
      fetchAttachment: async () => assert.fail('must not fetch images'),
    };
    const res = await recallQueuedSnapshot(staleTarget, [{ source: 'outbox', requestId: base.requestId, outboxRecord: base }], withdraw);
    assert.deepEqual(res, []);
  }
  assert.equal(withdrawals, 0);
  assert.equal(merges, 0);
});

test('stop during history edit restores to the owning normal draft without touching the edit buffer, while manual recall stays gated', async t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'queue-recall-stop-edit-'));
  const client = openPendingClient({ dataRoot, deviceId: 'client', call: () => assert.fail('must not send') });
  t.after(async () => { await client.close(); rmSync(dataRoot, { recursive: true, force: true }); });

  const botId = 'bot';
  const identity = { targetDeviceId: 'device', profileId: 'profile', generation: 1, kind: 'relay' };
  const chip = { type: 'centerFile', libraryId: '00000000-0000-4000-8000-000000000001', fileId: '00000000-0000-4000-8000-000000000002', nameAtInsert: 'notes' };
  const mkImage = (ch, size = 100) => ({ id: ch.repeat(64), name: `${ch}.png`, mimeType: 'image/png', size, width: 1, height: 1 });
  const existingNormalImg = mkImage('1');
  const recalledImg = mkImage('2');
  const editOnlyImages = Array.from({ length: IMAGE_MAX_COUNT }, (_, i) => mkImage(i.toString(16)));

  const normalDraft = { text: 'legacy normal draft', bodyParts: [], attachments: [existingNormalImg] };
  const editBuffer = { entryId: 7, text: 'editing history turn', attachments: [...editOnlyImages] };
  const handled = new Set();
  let draftOwnerValid = true;
  let editing = true;

  const createEditor = mode => ({
    handled,
    current: () => isQueueRecallEditorCurrent(mode, () => draftOwnerValid, () => editing),
    attachments: () => normalDraft.attachments,
    merge(texts, images, parts) {
      const next = mergeRecalledParts(normalDraft.text, normalDraft.bodyParts, texts, parts);
      normalDraft.text = next.text;
      normalDraft.bodyParts = next.bodyParts;
      normalDraft.attachments = dedupeAttachmentMetas(normalDraft.attachments, images, IMAGE_MAX_COUNT);
    },
  });

  const localRow = await client.enqueue({
    kind: 'primary',
    targetDeviceId: 'device',
    botId,
    requestId: 'local-pending',
    text: 'local queued',
    attachments: [recalledImg.id],
  });

  const events = [];
  const pendingListGate = Promise.withResolvers();
  let gateList = false;
  const api = {
    identity,
    snapshot: { clientId: 'client' },
    async pending(owner, op, { id, options }) {
      assert.equal(owner, identity);
      events.push(op);
      if (op === 'pending_list') {
        if (gateList) await pendingListGate.promise;
        return client.list(options);
      }
      if (op === 'pending_get') return client.get(id);
      assert.equal(op, 'pending_cancel');
      return client.cancel(id);
    },
  };
  const fetchAttachment = async id => {
    if (id === recalledImg.id) return { ...recalledImg, data: 'not retained' };
    throw Error('missing');
  };

  // Manual recall stays blocked while history editing is active.
  let manualWithdraws = 0;
  const manualEditor = createEditor('manual');
  assert.equal(manualEditor.current(), false);
  const manualConfirmed = await recallQueuedSnapshot(
    { botId, editor: manualEditor, outbox: { identity, botId, api }, fetchAttachment, t: (_, en) => en },
    [
      { source: 'outbox', requestId: localRow.requestId, outboxRecord: localRow },
      { source: 'host', requestId: 'host-queued' },
    ],
    async () => { manualWithdraws += 1; return { botId, withdrawn: [] }; },
  );
  assert.deepEqual(manualConfirmed, []);
  assert.equal(manualWithdraws, 0);
  assert.deepEqual(events, []);
  assert.equal(normalDraft.text, 'legacy normal draft');
  assert.equal(editBuffer.text, 'editing history turn');

  // Stop while editing dispatches abort before pending_list, scans local SQLite outbox,
  // merges confirmed items into the normal draft (not editBuffer), and measures capacity against normalDraft.
  gateList = true;
  const stopEditor = createEditor('stop');
  assert.equal(stopEditor.current(), true);
  const stopPromise = stopWithQueueRecall(
    { botId, editor: stopEditor, outbox: { identity, botId, api }, fetchAttachment, t: (_, en) => en },
    async () => {
      events.push('abort');
      return {
        botId,
        withdrawn: [{ requestId: 'host-queued', delivery: 'followUp', text: '@notes from host', bodyParts: [chip, { type: 'text', text: ' from host' }] }],
      };
    },
  );
  assert.equal(events[0], 'abort');
  pendingListGate.resolve();
  const stopConfirmed = await stopPromise;
  assert.deepEqual(stopConfirmed, ['host-queued', 'local-pending']);
  assert.equal((await client.get(localRow.id)).lastError.code, 'CANCELLED');
  assert.equal(normalDraft.text, '@notes from host\nlocal queued\nlegacy normal draft');
  assert.equal(normalDraft.bodyParts[0].type, 'centerFile');
  assert.deepEqual(normalDraft.attachments.map(a => a.id), [recalledImg.id, existingNormalImg.id]);
  assert.equal(editBuffer.text, 'editing history turn');
  assert.equal(editBuffer.attachments.length, IMAGE_MAX_COUNT);

  // Exiting history edit mid-stop does not create a new normal draft; withdrawn text still restores.
  gateList = false;
  const secondConfirmed = await stopWithQueueRecall(
    { botId, editor: createEditor('stop'), outbox: { identity, botId, api }, fetchAttachment, t: (_, en) => en },
    async () => {
      editing = false;
      return { botId, withdrawn: [{ requestId: 'host-after-exit', delivery: 'followUp', text: 'after edit exit' }] };
    },
  );
  assert.deepEqual(secondConfirmed, ['host-after-exit']);
  assert.ok(normalDraft.text.startsWith('after edit exit\n'));
  assert.equal(editBuffer.text, 'editing history turn');

  // Real session loss (page leave / unmount / account or generation change) mid-stop blocks restoration.
  editing = true;
  const draftBeforeLoss = normalDraft.text;
  await assert.rejects(
    stopWithQueueRecall(
      { botId, editor: createEditor('stop'), outbox: { identity, botId, api }, fetchAttachment, t: (_, en) => en },
      async () => {
        draftOwnerValid = false;
        return { botId, withdrawn: [{ requestId: 'host-after-leave', delivery: 'followUp', text: 'must not leak' }] };
      },
    ),
    /original composer changed/,
  );
  assert.equal(normalDraft.text, draftBeforeLoss);
  assert.equal(editBuffer.text, 'editing history turn');

  // Re-establishing a valid session and then changing identity generation mid-stop also blocks restoration.
  draftOwnerValid = true;
  await assert.rejects(
    stopWithQueueRecall(
      { botId, editor: createEditor('stop'), outbox: { identity, botId, api }, fetchAttachment, t: (_, en) => en },
      async () => {
        api.identity = { ...identity, generation: 2 };
        return { botId, withdrawn: [{ requestId: 'host-after-gen', delivery: 'followUp', text: 'must not leak gen' }] };
      },
    ),
    /original composer changed/,
  );
  assert.equal(normalDraft.text, draftBeforeLoss);

  // Normal draft image capacity (16) is still enforced during stop even when editBuffer is empty.
  api.identity = identity;
  editBuffer.attachments = [];
  normalDraft.attachments = Array.from({ length: IMAGE_MAX_COUNT }, (_, i) => mkImage(i.toString(16)));
  const seventeenthImg = { id: 'a0'.repeat(32), name: '17.png', mimeType: 'image/png', size: 256, width: 1, height: 1 };
  await assert.rejects(
    stopWithQueueRecall(
      {
        botId,
        editor: createEditor('stop'),
        fetchAttachment: async id => {
          assert.equal(id, seventeenthImg.id);
          return { ...seventeenthImg, data: 'not retained' };
        },
        t: (_, en) => en,
      },
      async () => ({
        botId,
        withdrawn: [{ requestId: 'host-over-cap', delivery: 'followUp', text: 'over cap text', attachments: [seventeenthImg.id] }],
      }),
    ),
    /did not fit in the composer/,
  );
  assert.equal(normalDraft.attachments.length, IMAGE_MAX_COUNT);
  assert.ok(normalDraft.text.startsWith('over cap text\n'));
  assert.equal(editBuffer.text, 'editing history turn');
  assert.equal(editBuffer.attachments.length, 0);
});
