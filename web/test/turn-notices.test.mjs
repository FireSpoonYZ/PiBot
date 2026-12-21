import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '../../host-core/node_modules/@earendil-works/chord/dist/context/index.js';
import { createModels } from '../../host-core/node_modules/@earendil-works/pi-ai/dist/models.js';
import {
  Harness,
  MemoryStorage,
  SessionFailed,
  createRegistry,
} from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';
import { mergeTurnNotices } from '../../host-core/turn-notices.js';
import { TurnNoticeState, readTaskTurnNotices, recordTurnNotices } from '../../host-core/generation-failure.js';
import { readPrimaryHistory } from '../../host-core/runtime-history.js';
import { createRuntimeLive } from '../../host-core/runtime-live.js';
import { projectLiveState, diffLiveState } from '../../host-core/runtime-live-projection.js';
import {
  ALL_LIVE_EXTENSIONS,
  LIVE_EXT_TURN_NOTICES,
  NO_LIVE_EXTENSIONS,
  formatLiveExtensionsHeader,
  intersectLiveExtensions,
  normalizeLiveSnapshot,
  normalizeLiveUpdate,
  parseLiveExtensionsHeader,
  projectLiveSnapshotForPeer,
  projectLiveUpdateForPeer,
} from '../../host-core/remote-live-protocol.js';
import {
  chatTurnsWithoutToolOutput,
  hasAssistantVisibleContent,
  mergePrimaryHistoryEntries,
  parseHistoryEntries,
  resolveAssistantCopyText,
  resolveTurnNoticeText,
} from '../src/chatTurnModel.ts';

const zh = (z) => z;
const en = (_z, e) => e;

async function flushTicks(turns = 5) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('mergeTurnNotices strips arbitrary fields, validates fixed codes/impacts, deduplicates and merges impacts', () => {
  const sanitized = mergeTurnNotices([
    {
      capability: 'hindsight',
      installationId: 'e-launcher.hindsight',
      code: 'MEMORY_UNAVAILABLE',
      impact: 'recall_only',
      message: 'Bearer sk-secret-token-123 SQLITE_CORRUPT',
    },
    { capability: 'hindsight', installationId: 'h-2', code: 'MEMORY_UNAVAILABLE', impact: 'retain_only' },
    { capability: 'unknown', code: 'MEMORY_UNAVAILABLE' },
    { code: 'RAW_ERROR' },
    { code: 'MEMORY_UNAVAILABLE', impact: 'saved' },
    { code: 'MEMORY_RECALL_UNAVAILABLE' },
  ]);
  assert.deepEqual(sanitized, [
    { capability: 'hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'recall_and_retain' },
    { capability: 'hindsight', code: 'MEMORY_RECALL_UNAVAILABLE', impact: 'recall_only' },
  ]);
  assert.equal(JSON.stringify(sanitized).includes('sk-secret'), false);
});

test('recordTurnNotices isolates conversations/tasks, deduplicates tool loops, propagates SessionFailed, and forks asOf', async (t) => {
  const harness = await Harness.open(
    new MemoryStorage(),
    { registry: createRegistry(), models: createModels() },
    context,
  );
  t.after(() => harness.close(context));

  let convA;
  let convB;
  let entryTurn1;
  await harness.commit(async (tx) => {
    convA = (await tx.createConversation({ ownership: { kind: 'ownerless' } })).id;
    convB = (await tx.createConversation({ ownership: { kind: 'ownerless' } })).id;
  }, context);

  // Healthy turn causes zero writes (pi-durable snapshot returns undefined for unwritten docs).
  assert.equal(await recordTurnNotices(harness, { conversationId: convA, taskId: 10 }, [], context), false);
  assert.equal(await harness.snapshot(TurnNoticeState, convA, context), undefined);

  // Turn 1 writes once and is idempotent on repeat.
  const storeFault = [{ capability: 'hindsight', code: 'MEMORY_STORE_FAILED', impact: 'recall_and_retain', message: 'secret leak' }];
  assert.equal(await recordTurnNotices(harness, { conversationId: convA, taskId: 101 }, storeFault, context), true);
  assert.equal(await recordTurnNotices(harness, { conversationId: convA, taskId: 101 }, storeFault, context), false);

  await harness.commit(async (tx) => {
    entryTurn1 = (await tx.appendEntry(convA, {
      kind: 'pi.assistant',
      model: [{ role: 'assistant', content: [{ type: 'text', text: 'Turn 1' }] }],
    })).id;
  }, context);

  // Turn 2 writes separately; convB remains untouched.
  assert.equal(
    await recordTurnNotices(harness, { conversationId: convA, taskId: 102 }, [{ code: 'MEMORY_RECALL_UNAVAILABLE' }], context),
    true,
  );

  const docA = await harness.snapshot(TurnNoticeState, convA, context);
  assert.equal(await harness.snapshot(TurnNoticeState, convB, context), undefined);
  assert.deepEqual(readTaskTurnNotices(docA, 101), [{ capability: 'hindsight', code: 'MEMORY_STORE_FAILED', impact: 'recall_and_retain' }]);
  assert.deepEqual(readTaskTurnNotices(docA, 102), [{ capability: 'hindsight', code: 'MEMORY_RECALL_UNAVAILABLE', impact: 'recall_only' }]);
  assert.deepEqual(readTaskTurnNotices(docA, 103), []);
  assert.equal(JSON.stringify(docA).includes('secret leak'), false);

  // Fork at entryTurn1 keeps Turn 1 notice and drops Turn 2 notice.
  let forkedConvId;
  await harness.commit(async (tx) => {
    forkedConvId = (await tx.forkConversation(convA, entryTurn1, { ownership: { kind: 'ownerless' } })).id;
  }, context);
  const forkedDoc = await harness.snapshot(TurnNoticeState, forkedConvId, context);
  assert.equal(readTaskTurnNotices(forkedDoc, 101)[0]?.code, 'MEMORY_STORE_FAILED');
  assert.deepEqual(readTaskTurnNotices(forkedDoc, 102), []);

  // SessionFailed propagates; non-SessionFailed returns false without blocking chat.
  await assert.rejects(
    () => recordTurnNotices(
      { async commit() { throw new SessionFailed(new Error('offline')); } },
      { conversationId: convA, taskId: 104 },
      [{ code: 'MEMORY_UNAVAILABLE' }],
      context,
    ),
    SessionFailed,
  );
  assert.equal(
    await recordTurnNotices(
      { async commit() { throw new Error('transient'); } },
      { conversationId: convA, taskId: 104 },
      [{ code: 'MEMORY_UNAVAILABLE' }],
      context,
    ),
    false,
  );
});

test('runtime-live-projection, runtime-live cold reconnect, and runtime-history project turnNotices safely across resets', async () => {
  const noticeDoc = {
    byTaskId: {
      '50': [{ capability: 'hindsight', code: 'MEMORY_NOT_READY', impact: 'recall_and_retain' }],
      '101': [{ capability: 'hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'recall_and_retain' }],
    },
  };
  const preReset = { id: 5, kind: 'pi.assistant', byTaskId: 50, model: [{ role: 'assistant', content: [{ type: 'text', text: 'Old' }] }] };
  const reset = { id: 10, kind: 'pi.reset', model: [] };
  const user = { id: 11, kind: 'host.user-message', byTaskId: 101, model: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] };
  const assistant = { id: 12, kind: 'pi.assistant', byTaskId: 101, model: [{ role: 'assistant', content: [{ type: 'text', text: 'Reply ok.' }] }] };
  const healthy = { id: 13, kind: 'pi.assistant', byTaskId: 999, model: [{ role: 'assistant', content: [{ type: 'text', text: 'Healthy.' }] }] };
  const idleView = {
    entries: [preReset, reset, user, assistant, healthy],
    docs: { 'pi.live': { run: null, tools: [], nestedTools: [] }, 'pi.inbox': { items: [] } },
  };

  const liveState = projectLiveState(idleView, { clearedThroughEntryId: 10 }, { turnNoticesDoc: noticeDoc });
  assert.deepEqual(liveState.history.map((item) => item.id), [10, 11, 12, 13]);
  assert.equal(liveState.history[0].turnNotices, undefined);
  assert.equal(liveState.history[1].turnNotices, undefined);
  assert.deepEqual(liveState.history[2].turnNotices, [{ capability: 'hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'recall_and_retain' }]);
  assert.equal(liveState.history[2].messages[0].isError, undefined);
  assert.equal(liveState.history[3].turnNotices, undefined);

  const withoutNotices = projectLiveState(idleView, { clearedThroughEntryId: 10 }, { turnNoticesDoc: null });
  assert.ok(diffLiveState(withoutNotices, liveState)?.history);

  // runtime-live delivers persisted notices on an idle cold reconnect.
  const runtimeLive = createRuntimeLive({
    host: { getBot: () => ({ botId: 'bot-1', primaryConversationId: 'pub-1' }) },
    getHarness: () => ({
      async snapshot(token) {
        if (token.definition.kind === 'host.primary-index') return { byPrimary: { 'pub-1': 11 } };
        if (token.definition.kind === 'host.bot-session') return { clearedThroughEntryId: 10 };
        if (token.definition.kind === 'host.turn-notices') return noticeDoc;
        return undefined;
      },
      async conversation() {
        return { id: 11, async watch() { return { value: idleView, closed: new Promise(() => {}), start() {}, async stop() {} }; } };
      },
    }),
    resolveWorkContext: async () => null,
  });
  const frames = [];
  const watch = await runtimeLive.watch('bot-1');
  try {
    watch.start((frame) => frames.push(frame));
    await flushTicks();
    assert.equal(frames.length, 1);
    assert.equal(frames[0].state.history[2].turnNotices?.[0]?.code, 'MEMORY_UNAVAILABLE');
  } finally {
    await watch.stop();
    await runtimeLive.close();
  }

  // readPrimaryHistory attaches data.turnNotices on full & chunked reads and respects afterReset.
  const stored = [preReset, reset, user, assistant, healthy];
  const conv = {
    id: 11,
    async entries(query, limit, cursor) {
      if (query.order === 'descending') return { items: [...stored].reverse().slice(0, limit), next: null };
      const list = stored.filter((e) => !query.minEntryId || e.id >= query.minEntryId);
      const offset = cursor?.offset ?? 0;
      const items = list.slice(offset, offset + limit);
      return { items, next: offset + items.length < list.length ? { offset: offset + items.length } : null };
    },
  };
  const histHarness = { async snapshot(token) { return token.definition.kind === 'host.turn-notices' ? noticeDoc : undefined; } };
  const full = await readPrimaryHistory(conv, { limit: 20 }, {}, { afterReset: true, harness: histHarness, botId: 'bot-1' });
  assert.deepEqual(full.items.map((e) => e.id), [11, 12, 13]);
  assert.equal(full.items[0].data?.turnNotices, undefined);
  assert.equal(full.items[1].data?.turnNotices?.[0]?.code, 'MEMORY_UNAVAILABLE');
  assert.equal(full.items[2].data?.turnNotices, undefined);

  const chunked = await readPrimaryHistory(conv, { limit: 20, chunked: true }, {}, { afterReset: true, harness: histHarness, botId: 'bot-1' });
  assert.equal(chunked.items[1].data?.turnNotices?.[0]?.code, 'MEMORY_UNAVAILABLE');
});

test('remote-live-protocol negotiates turn-notices-v1, validates strictly, and strips for legacy peers', () => {
  assert.equal(LIVE_EXT_TURN_NOTICES, 'turn-notices-v1');
  assert.equal(ALL_LIVE_EXTENSIONS.turnNotices, true);
  assert.match(formatLiveExtensionsHeader(ALL_LIVE_EXTENSIONS), /(^|,)turn-notices-v1(,|$)/);
  assert.equal(parseLiveExtensionsHeader('durable-waits-v1, turn-notices-v1').turnNotices, true);
  assert.equal(Boolean(intersectLiveExtensions(ALL_LIVE_EXTENSIONS, NO_LIVE_EXTENSIONS).turnNotices), false);

  const notice = { capability: 'hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'recall_and_retain' };
  const snapshot = {
    type: 'snapshot',
    botId: 'bot-1',
    conversationId: 'conv-1',
    sequence: 1,
    state: {
      history: [
        { id: 1, kind: 'host.user-message', messages: [{ role: 'user', text: 'hi', truncated: false }] },
        { id: 2, kind: 'pi.assistant', messages: [{ role: 'assistant', text: 'hello', truncated: false }], turnNotices: [notice] },
      ],
      historyTruncated: false,
      lastEntryId: 2,
      generation: null,
      tools: [],
      toolsTruncated: false,
      busy: false,
      queuedCount: 0,
      activity: { phase: 'idle', source: null, scopeId: null, requestId: null, startedAt: null },
      durableWaits: [],
    },
  };
  const update = {
    type: 'update',
    botId: 'bot-1',
    conversationId: 'conv-1',
    sequence: 2,
    baseSequence: 1,
    changes: { history: snapshot.state.history },
  };

  assert.deepEqual(
    normalizeLiveSnapshot(structuredClone(snapshot), { kind: 'primary', botId: 'bot-1' }, { liveExtensions: ALL_LIVE_EXTENSIONS }).state.history[1].turnNotices,
    [notice],
  );
  assert.deepEqual(
    normalizeLiveUpdate(structuredClone(update), { kind: 'primary', botId: 'bot-1' }, { liveExtensions: ALL_LIVE_EXTENSIONS }).changes.history[1].turnNotices,
    [notice],
  );

  assert.throws(() => normalizeLiveSnapshot(structuredClone(snapshot), undefined, { liveExtensions: NO_LIVE_EXTENSIONS }));
  const downgraded = projectLiveSnapshotForPeer(structuredClone(snapshot), NO_LIVE_EXTENSIONS);
  assert.equal(downgraded.state.history[1].turnNotices, undefined);
  assert.doesNotThrow(() => normalizeLiveSnapshot(downgraded, undefined, { liveExtensions: NO_LIVE_EXTENSIONS }));

  const legacyDelta = { durableWaits: false, hostSources: true, primaryDelta: true };
  assert.throws(() => normalizeLiveUpdate(structuredClone(update), undefined, { liveExtensions: legacyDelta }));
  const downgradedUpdate = projectLiveUpdateForPeer(structuredClone(update), legacyDelta);
  assert.equal(downgradedUpdate.changes.history[1].turnNotices, undefined);
  assert.doesNotThrow(() => normalizeLiveUpdate(downgradedUpdate, undefined, { liveExtensions: legacyDelta }));

  for (const mutate of [
    (s) => { s.state.history[0].turnNotices = [notice]; },
    (s) => { s.state.history[1].turnNotices = [notice, notice]; },
    (s) => { s.state.history[1].turnNotices = [{ ...notice, code: 'RAW_ERR' }]; },
    (s) => { s.state.history[1].turnNotices = [{ ...notice, message: 'forged' }]; },
  ]) {
    const forged = structuredClone(snapshot);
    mutate(forged);
    assert.throws(() => normalizeLiveSnapshot(forged, undefined, { liveExtensions: ALL_LIVE_EXTENSIONS }));
  }
});

test('chatTurnModel merges live+history notices, preserves succeeded turns as non-error, and renders factual bilingual copy', () => {
  const step1 = { capability: 'hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'recall_only' };
  const step2 = { capability: 'hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'retain_only' };

  const rawEntries = [
    { id: 20, kind: 'host.user-message', model: [{ role: 'user', content: [{ type: 'text', text: 'Summarize' }], timestamp: 1000 }] },
    { id: 21, kind: 'pi.assistant', data: { turnNotices: [step1] }, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: 'read', arguments: {} }], timestamp: 1010 }] },
    { id: 22, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'tc-1', toolName: 'read', content: [{ type: 'text', text: 'ok' }], timestamp: 1020 }] },
    { id: 23, kind: 'pi.assistant', data: { turnNotices: [step2] }, model: [{ role: 'assistant', content: [{ type: 'text', text: 'Summary complete.' }], timestamp: 1030 }] },
  ];
  const liveHistory = [
    { id: 23, kind: 'pi.assistant', messages: [{ role: 'assistant', text: 'Summary complete.', truncated: false }], turnNotices: [step2] },
  ];

  const turns = parseHistoryEntries(mergePrimaryHistoryEntries(rawEntries, liveHistory, []), 0);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].error, undefined);
  assert.deepEqual(turns[1].notices, [{ capability: 'hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'recall_and_retain' }]);
  assert.equal(resolveAssistantCopyText(turns[1]), 'Summary complete.');
  assert.equal(hasAssistantVisibleContent(turns[1]), true);
  assert.equal(chatTurnsWithoutToolOutput(turns)[1].notices?.length, 1);

  // Merge retains live-only notice when cached raw entry lacked it.
  const rawMissing = [{ id: 30, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'Done' }] }] }];
  const liveOnly = [{ id: 30, kind: 'pi.assistant', messages: [{ role: 'assistant', text: 'Done', truncated: false }], turnNotices: [step2] }];
  const catchup = parseHistoryEntries(mergePrimaryHistoryEntries(rawMissing, liveOnly, []), 0);
  assert.deepEqual(catchup[0].notices, [step2]);

  // Factual copy: MEMORY_RECALL_UNAVAILABLE never claims memory was saved.
  const recallNotice = { capability: 'hindsight', code: 'MEMORY_RECALL_UNAVAILABLE', impact: 'recall_only' };
  assert.match(resolveTurnNoticeText(recallNotice, zh), /未能读取历史记忆.*无法确认.*聊天正常继续/);
  assert.match(resolveTurnNoticeText(recallNotice, en), /saving could not be confirmed.*Chat continued normally/);
});
