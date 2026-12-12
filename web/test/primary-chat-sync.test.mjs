import assert from 'node:assert/strict';
import test from 'node:test';
import { advancePrimaryHistoryCatchUp, readHistoryLineage } from '../src/history.ts';
import {
  PRIMARY_LIVE_MAX_AUTO_RETRIES,
  PRIMARY_LIVE_RETRY_BASE_MS,
  PRIMARY_LIVE_STABLE_RESET_MS,
  advanceChatBoardRefresh,
  appendPrimaryHistoryTail,
  createPrimaryLiveRecoveryState,
  durableWaitsSignature,
  hasPendingWaitOverlay,
  isPermanentPrimaryLiveErrorCode,
  mergePrimaryHistoryTail,
  onPrimaryLiveDisconnected,
  onPrimaryLiveSnapshot,
  primaryHistoryTailKey,
  readPrimaryHistoryTailCursor,
  trackLiveEntryForDirectory,
} from '../../desktop/web/src/primaryChatSync.ts';

const idOf = (item) => item.id;

test('primaryChatSync exports expected recovery constants', () => {
  assert.equal(PRIMARY_LIVE_MAX_AUTO_RETRIES, 3);
  assert.equal(PRIMARY_LIVE_RETRY_BASE_MS, 1_000);
  assert.equal(PRIMARY_LIVE_STABLE_RESET_MS, 10_000);
});

test('primaryHistoryTailKey, readHistoryLineage and readPrimaryHistoryTailCursor validate inputs', () => {
  assert.equal(primaryHistoryTailKey('s1', 'b1'), '["s1","b1"]');
  assert.notEqual(primaryHistoryTailKey('s1', 'b1'), primaryHistoryTailKey('s2', 'b1'));
  assert.notEqual(primaryHistoryTailKey('a:b', 'c'), primaryHistoryTailKey('a', 'b:c'));

  assert.equal(readHistoryLineage('lineage-1'), 'lineage-1');
  assert.equal(readHistoryLineage(''), undefined);
  assert.equal(readHistoryLineage(null), undefined);
  assert.equal(readHistoryLineage(undefined), undefined);
  assert.equal(readHistoryLineage(42), undefined);

  const zeroCursor = { kind: 'primary-history-tail', afterEntryId: 0, lineage: 'l0' };
  assert.deepEqual(readPrimaryHistoryTailCursor(zeroCursor), { cursor: zeroCursor, afterEntryId: 0 });
  const validCursor = { kind: 'primary-history-tail', afterEntryId: 42, waitsDigest: '' };
  assert.deepEqual(readPrimaryHistoryTailCursor(validCursor), { cursor: validCursor, afterEntryId: 42 });

  for (const invalid of [
    null,
    undefined,
    'cursor',
    [],
    { kind: 'other', afterEntryId: 1 },
    { kind: 'primary-history-tail', afterEntryId: -1 },
    { kind: 'primary-history-tail', afterEntryId: 1.5 },
    { kind: 'primary-history-tail', afterEntryId: Number.MAX_SAFE_INTEGER + 1 },
    { kind: 'primary-history-tail', afterEntryId: '5' },
    { kind: 'primary-history-tail', afterEntryId: Number.NaN },
  ]) {
    assert.equal(readPrimaryHistoryTailCursor(invalid), null);
  }
});

test('appendPrimaryHistoryTail and mergePrimaryHistoryTail preserve monotonic order and reject stale anchors', () => {
  const prev = [
    { id: 1, v: 'a' },
    { id: 2, v: 'b' },
    { id: 3, v: 'c' },
  ];

  assert.equal(appendPrimaryHistoryTail(prev, [], 3, idOf), prev);
  assert.deepEqual(
    appendPrimaryHistoryTail(prev, [{ id: 4, v: 'd' }, { id: 5, v: 'e' }], 3, idOf),
    [
      { id: 1, v: 'a' },
      { id: 2, v: 'b' },
      { id: 3, v: 'c' },
      { id: 4, v: 'd' },
      { id: 5, v: 'e' },
    ],
  );
  assert.equal(appendPrimaryHistoryTail(prev, [{ id: 3, v: 'dup' }], 3, idOf), null);
  assert.equal(appendPrimaryHistoryTail(prev, [{ id: 5, v: 'e' }, { id: 4, v: 'd' }], 3, idOf), null);
  assert.equal(appendPrimaryHistoryTail(prev, [{ id: 4, v: 'd' }], 2, idOf), null);

  assert.deepEqual(
    mergePrimaryHistoryTail(prev, [{ id: 2, v: 'b2' }, { id: 4, v: 'd' }], 2, idOf),
    [
      { id: 1, v: 'a' },
      { id: 2, v: 'b2' },
      { id: 4, v: 'd' },
    ],
  );
  assert.equal(mergePrimaryHistoryTail(prev, [], 2, idOf), null);
  assert.equal(mergePrimaryHistoryTail(prev, [{ id: 3, v: 'c2' }], 2, idOf), null);
  assert.equal(mergePrimaryHistoryTail(prev, [{ id: 9, v: 'x' }], 9, idOf), null);
  assert.equal(mergePrimaryHistoryTail(prev, [{ id: 2, v: 'b2' }, { id: 2, v: 'dup' }], 2, idOf), null);
});

test('hasPendingWaitOverlay and durableWaitsSignature cover durable and legacy wait states', () => {
  assert.equal(hasPendingWaitOverlay([], false), false);
  assert.equal(
    hasPendingWaitOverlay(
      [{ model: null }, { model: [null, { role: 'assistant', durableWait: true }] }],
      false,
    ),
    false,
  );
  assert.equal(
    hasPendingWaitOverlay([{ model: [{ role: 'toolResult', durableWait: true }] }], true),
    true,
  );
  assert.equal(
    hasPendingWaitOverlay([{ model: [{ role: 'toolResult', durableWait: true }] }], false),
    true,
  );

  const legacyPending = [
    {
      model: [
        {
          role: 'toolResult',
          toolName: 'ask_user_question',
          details: { presentation: { kind: 'questionnaire', status: 'pending' } },
        },
      ],
    },
  ];
  assert.equal(hasPendingWaitOverlay(legacyPending, false), true);
  assert.equal(hasPendingWaitOverlay(legacyPending, true), false);

  const settled = [
    {
      model: [
        {
          role: 'toolResult',
          toolName: 'ask_user_question',
          durableWait: false,
          details: { presentation: { kind: 'questionnaire', status: 'answered' } },
        },
      ],
    },
  ];
  assert.equal(hasPendingWaitOverlay(settled, false), false);
  assert.equal(hasPendingWaitOverlay(settled, true), false);

  assert.equal(durableWaitsSignature(null), null);
  assert.equal(durableWaitsSignature(undefined), null);
  assert.equal(durableWaitsSignature({}), null);
  assert.equal(durableWaitsSignature([]), '[]');
  const waitA = { installationId: 'i1', conversationId: 1, requestId: 'r1' };
  const waitB = { installationId: 'i1', conversationId: 1, requestId: 'r2' };
  assert.equal(durableWaitsSignature([waitA, waitB]), durableWaitsSignature([waitB, waitA]));
  assert.notEqual(durableWaitsSignature([waitA]), durableWaitsSignature([waitA, waitB]));
  assert.equal(
    durableWaitsSignature([{}]),
    durableWaitsSignature([{ installationId: null, conversationId: null, requestId: null }]),
  );
});

test('trackLiveEntryForDirectory and advanceChatBoardRefresh keep existing baseline and settle behavior', () => {
  const d0 = trackLiveEntryForDirectory(null, 's1', 10);
  assert.deepEqual(d0, { baseline: { session: 's1', lastEntryId: 10 }, changed: false });
  assert.equal(trackLiveEntryForDirectory(d0.baseline, 's1', 10).changed, false);
  assert.equal(trackLiveEntryForDirectory(d0.baseline, 's1', 11).changed, true);
  assert.deepEqual(trackLiveEntryForDirectory(d0.baseline, 's1', -1), {
    baseline: { session: 's1', lastEntryId: null },
    changed: true,
  });
  assert.deepEqual(trackLiveEntryForDirectory(d0.baseline, 's2', 11), {
    baseline: { session: 's2', lastEntryId: 11 },
    changed: false,
  });

  const b0 = advanceChatBoardRefresh(null, 'k1', null);
  assert.deepEqual(b0, { key: 'k1', seq: 0, seenLive: false, wasBusy: false, lastEntryId: null });
  const b1 = advanceChatBoardRefresh(b0, 'k1', { busy: false, lastEntryId: 5 });
  assert.deepEqual(b1, { key: 'k1', seq: 0, seenLive: true, wasBusy: false, lastEntryId: 5 });
  const b2 = advanceChatBoardRefresh(b1, 'k1', { busy: true, lastEntryId: 6 });
  assert.equal(b2.seq, 0);
  const b3 = advanceChatBoardRefresh(b2, 'k1', { busy: false, lastEntryId: 6 });
  assert.equal(b3.seq, 1);
  const b4 = advanceChatBoardRefresh(b3, 'k1', { busy: false, lastEntryId: 9 });
  assert.equal(b4.seq, 2);
  const b5 = advanceChatBoardRefresh(b4, 'k2', { busy: false, lastEntryId: 9 });
  assert.equal(b5.seq, 0);
  assert.equal(b5.key, 'k2');
});

test('advancePrimaryHistoryCatchUp handles initial mount, streaming, settle, coalesced fast turn, clear and scope switch', () => {
  // Null/undefined live keeps baseline without triggering catch-up (even if reconnected flag is set).
  const initNull = advancePrimaryHistoryCatchUp(null, 'k1', null);
  assert.deepEqual(initNull, {
    state: { key: 'k1', seenLive: false, wasBusy: false, lastEntryId: null },
    shouldCatchUp: false,
  });
  const initUndefReconnected = advancePrimaryHistoryCatchUp(null, 'k1', undefined, { reconnected: true });
  assert.deepEqual(initUndefReconnected, {
    state: { key: 'k1', seenLive: false, wasBusy: false, lastEntryId: null },
    shouldCatchUp: false,
  });

  // First normal live frame seeds baseline without triggering a redundant mount read.
  const firstIdle = advancePrimaryHistoryCatchUp(initNull.state, 'k1', { busy: false, lastEntryId: 10 });
  assert.deepEqual(firstIdle, {
    state: { key: 'k1', seenLive: true, wasBusy: false, lastEntryId: 10 },
    shouldCatchUp: false,
  });
  const firstBusy = advancePrimaryHistoryCatchUp(null, 'k-busy', { busy: true, lastEntryId: 10 });
  assert.deepEqual(firstBusy, {
    state: { key: 'k-busy', seenLive: true, wasBusy: true, lastEntryId: 10 },
    shouldCatchUp: false,
  });

  // Null live on an active scope preserves baseline and never triggers catch-up.
  const midNull = advancePrimaryHistoryCatchUp(firstIdle.state, 'k1', null, { reconnected: true });
  assert.deepEqual(midNull, { state: firstIdle.state, shouldCatchUp: false });

  // Idle frame with unchanged lastEntryId does not catch up.
  const sameIdle = advancePrimaryHistoryCatchUp(firstIdle.state, 'k1', { busy: false, lastEntryId: 10 });
  assert.equal(sameIdle.shouldCatchUp, false);

  // Coalesced fast turn (idle@10 -> idle@80, skipping busy:true) triggers catch-up.
  const coalesced = advancePrimaryHistoryCatchUp(sameIdle.state, 'k1', { busy: false, lastEntryId: 80 });
  assert.deepEqual(coalesced, {
    state: { key: 'k1', seenLive: true, wasBusy: false, lastEntryId: 80 },
    shouldCatchUp: true,
  });

  // Repeated idle@80 does not re-trigger.
  const steady80 = advancePrimaryHistoryCatchUp(coalesced.state, 'k1', { busy: false, lastEntryId: 80 });
  assert.equal(steady80.shouldCatchUp, false);

  // Entering busy and streaming updates with advancing lastEntryId must NOT trigger catch-up.
  const startBusy = advancePrimaryHistoryCatchUp(steady80.state, 'k1', { busy: true, lastEntryId: 81 });
  assert.deepEqual(startBusy, {
    state: { key: 'k1', seenLive: true, wasBusy: true, lastEntryId: 81 },
    shouldCatchUp: false,
  });
  const stillBusy = advancePrimaryHistoryCatchUp(startBusy.state, 'k1', { busy: true, lastEntryId: 85 });
  assert.deepEqual(stillBusy, {
    state: { key: 'k1', seenLive: true, wasBusy: true, lastEntryId: 85 },
    shouldCatchUp: false,
  });

  // Settling (busy: true -> false) triggers catch-up even when lastEntryId did not move on the final frame.
  const settled = advancePrimaryHistoryCatchUp(stillBusy.state, 'k1', { busy: false, lastEntryId: 85 });
  assert.deepEqual(settled, {
    state: { key: 'k1', seenLive: true, wasBusy: false, lastEntryId: 85 },
    shouldCatchUp: true,
  });

  // Clear while idle (lastEntryId moves to null or 0) triggers catch-up; invalid values normalize to null.
  const cleared = advancePrimaryHistoryCatchUp(settled.state, 'k1', { busy: false, lastEntryId: null });
  assert.deepEqual(cleared, {
    state: { key: 'k1', seenLive: true, wasBusy: false, lastEntryId: null },
    shouldCatchUp: true,
  });
  const invalidNoOp = advancePrimaryHistoryCatchUp(cleared.state, 'k1', { busy: false, lastEntryId: -1 });
  assert.deepEqual(invalidNoOp, {
    state: { key: 'k1', seenLive: true, wasBusy: false, lastEntryId: null },
    shouldCatchUp: false,
  });
  const zeroEntry = advancePrimaryHistoryCatchUp(invalidNoOp.state, 'k1', { busy: false, lastEntryId: 0 });
  assert.deepEqual(zeroEntry, {
    state: { key: 'k1', seenLive: true, wasBusy: false, lastEntryId: 0 },
    shouldCatchUp: true,
  });

  // Switching scope resets baseline so a busy->idle across different keys does not spuriously catch up.
  const switched = advancePrimaryHistoryCatchUp(stillBusy.state, 'k2', { busy: false, lastEntryId: 85 });
  assert.deepEqual(switched, {
    state: { key: 'k2', seenLive: true, wasBusy: false, lastEntryId: 85 },
    shouldCatchUp: false,
  });
  const switchedNull = advancePrimaryHistoryCatchUp(stillBusy.state, 'k3', null);
  assert.deepEqual(switchedNull, {
    state: { key: 'k3', seenLive: false, wasBusy: false, lastEntryId: null },
    shouldCatchUp: false,
  });
});

test('advancePrimaryHistoryCatchUp always triggers once when options.reconnected is true', () => {
  // First frame on a fresh scope after reconnect (idle or busy) must catch up.
  const freshIdle = advancePrimaryHistoryCatchUp(
    null,
    'k1',
    { busy: false, lastEntryId: 12 },
    { reconnected: true },
  );
  assert.deepEqual(freshIdle, {
    state: { key: 'k1', seenLive: true, wasBusy: false, lastEntryId: 12 },
    shouldCatchUp: true,
  });

  const freshBusy = advancePrimaryHistoryCatchUp(
    null,
    'k2',
    { busy: true, lastEntryId: 12 },
    { reconnected: true },
  );
  assert.deepEqual(freshBusy, {
    state: { key: 'k2', seenLive: true, wasBusy: true, lastEntryId: 12 },
    shouldCatchUp: true,
  });

  // Existing scope after reconnect: even unchanged idle@12 or still-busy@12 must catch up.
  const sameIdleReconnected = advancePrimaryHistoryCatchUp(
    freshIdle.state,
    'k1',
    { busy: false, lastEntryId: 12 },
    { reconnected: true },
  );
  assert.equal(sameIdleReconnected.shouldCatchUp, true);

  const sameBusyReconnected = advancePrimaryHistoryCatchUp(
    freshBusy.state,
    'k2',
    { busy: true, lastEntryId: 12 },
    { reconnected: true },
  );
  assert.equal(sameBusyReconnected.shouldCatchUp, true);

  // Subsequent normal frame without reconnected returns to normal steady-state gating.
  assert.equal(
    advancePrimaryHistoryCatchUp(sameIdleReconnected.state, 'k1', { busy: false, lastEntryId: 12 }).shouldCatchUp,
    false,
  );
  assert.equal(
    advancePrimaryHistoryCatchUp(sameBusyReconnected.state, 'k2', { busy: true, lastEntryId: 13 }).shouldCatchUp,
    false,
  );
});

test('isPermanentPrimaryLiveErrorCode classifies deterministic vs retryable codes accurately', () => {
  const permanentCodes = [
    'BOT_NOT_FOUND',
    'REVOKED',
    'UNAUTHORIZED',
    'CONTROL_UNAUTHORIZED',
    'OAUTH_ACCESS_REVOKED',
    'FORBIDDEN',
    'SCOPE_FORBIDDEN',
    'REPLACED',
    'INVALID_ARGUMENT',
    'UNSUPPORTED_SCHEMA',
    'CONTROL_IDENTITY_MISMATCH',
    'CERTIFICATE_ERROR',
  ];
  for (const code of permanentCodes) {
    assert.equal(isPermanentPrimaryLiveErrorCode(code), true, `${code} should be permanent`);
    assert.equal(isPermanentPrimaryLiveErrorCode(`  ${code}\t`), true, `trimmed ${code} should be permanent`);
  }

  const retryableOrEmpty = [
    null,
    undefined,
    '',
    '   ',
    'OBSERVER_OVERFLOW',
    'OBSERVE_ACK_FAILED',
    'TIMEOUT',
    'NETWORK',
    'RPC_BUSY',
    'BACKPRESSURE',
    'EVENT_STREAM_CLOSED',
    'BAD_RESPONSE',
    'OFFLINE',
    'CONTROL_UNAVAILABLE',
    'DISCONNECTED',
    'NOT_CONNECTED',
    'TRANSPORT_RESET',
    'forbidden',
  ];
  for (const code of retryableOrEmpty) {
    assert.equal(isPermanentPrimaryLiveErrorCode(code), false, `${String(code)} should be retryable`);
  }
});

test('primary live recovery performs bounded exponential backoff (1s, 2s, 4s) and exhausts after 3 retries', () => {
  const initial = createPrimaryLiveRecoveryState();
  assert.deepEqual(initial, {
    attempts: 0,
    healthySinceMs: null,
    lastFailureAtMs: null,
    exhausted: false,
  });

  const d1 = onPrimaryLiveDisconnected(initial, { code: 'OBSERVER_OVERFLOW', nowMs: 1_000 });
  assert.equal(d1.retryDelayMs, 1_000);
  assert.deepEqual(d1.state, {
    attempts: 1,
    healthySinceMs: null,
    lastFailureAtMs: 1_000,
    exhausted: false,
  });

  const d2 = onPrimaryLiveDisconnected(d1.state, { code: 'OBSERVE_ACK_FAILED', nowMs: 2_000 });
  assert.equal(d2.retryDelayMs, 2_000);
  assert.deepEqual(d2.state, {
    attempts: 2,
    healthySinceMs: null,
    lastFailureAtMs: 2_000,
    exhausted: false,
  });

  const d3 = onPrimaryLiveDisconnected(d2.state, { code: 'TIMEOUT', nowMs: 4_000 });
  assert.equal(d3.retryDelayMs, 4_000);
  assert.deepEqual(d3.state, {
    attempts: 3,
    healthySinceMs: null,
    lastFailureAtMs: 4_000,
    exhausted: false,
  });

  const d4 = onPrimaryLiveDisconnected(d3.state, { code: 'NETWORK', nowMs: 8_000 });
  assert.equal(d4.retryDelayMs, null);
  assert.deepEqual(d4.state, {
    attempts: 3,
    healthySinceMs: null,
    lastFailureAtMs: 8_000,
    exhausted: true,
  });

  // Additional disconnects remain exhausted without scheduling further retries.
  const d5 = onPrimaryLiveDisconnected(d4.state, { code: 'EVENT_STREAM_CLOSED', nowMs: 9_000 });
  assert.equal(d5.retryDelayMs, null);
  assert.deepEqual(d5.state, {
    attempts: 3,
    healthySinceMs: null,
    lastFailureAtMs: 9_000,
    exhausted: true,
  });
});

test('primary live recovery stops strictly after 3 retries in a tight snapshot -> 50ms -> end loop', () => {
  let state = createPrimaryLiveRecoveryState();
  let now = 1_000;
  const scheduledDelays = [];

  // Initial snapshot arrives on healthy stream.
  state = onPrimaryLiveSnapshot(state, now);
  assert.deepEqual(state, {
    attempts: 0,
    healthySinceMs: 1_000,
    lastFailureAtMs: null,
    exhausted: false,
  });

  // Tight loop: stream ends 50ms after each snapshot, reconnect gets a new snapshot after backoff.
  for (let i = 0; i < 4; i += 1) {
    now += 50;
    const ended = onPrimaryLiveDisconnected(state, { code: null, nowMs: now });
    state = ended.state;
    if (ended.retryDelayMs === null) {
      break;
    }
    scheduledDelays.push(ended.retryDelayMs);
    const failureAt = now;
    now += ended.retryDelayMs;
    state = onPrimaryLiveSnapshot(state, now);
    // Snapshot arrived < 10s after lastFailureAtMs, so attempt budget must NOT reset.
    assert.equal(state.attempts, i + 1);
    assert.equal(state.lastFailureAtMs, failureAt);
    assert.equal(state.healthySinceMs, now);
    assert.equal(state.exhausted, false);
  }

  assert.deepEqual(scheduledDelays, [1_000, 2_000, 4_000]);
  assert.deepEqual(state, {
    attempts: 3,
    healthySinceMs: null,
    lastFailureAtMs: 8_200,
    exhausted: true,
  });
});

test('primary live recovery resets retry budget after staying stable for >= 10s', () => {
  // Reach 3 prior attempts, then receive a snapshot at t = 8_150.
  const recoveredAt3 = {
    attempts: 3,
    healthySinceMs: 8_150,
    lastFailureAtMs: 4_150,
    exhausted: false,
  };

  // Disconnecting 1ms before the 10s stability window still exhausts.
  const tooEarly = onPrimaryLiveDisconnected(recoveredAt3, {
    code: null,
    nowMs: 8_150 + PRIMARY_LIVE_STABLE_RESET_MS - 1,
  });
  assert.equal(tooEarly.retryDelayMs, null);
  assert.equal(tooEarly.state.exhausted, true);
  assert.equal(tooEarly.state.attempts, 3);

  // Disconnecting at exactly 10s healthy resets budget and starts fresh at attempt 1 (1_000ms).
  const afterStable = onPrimaryLiveDisconnected(recoveredAt3, {
    code: null,
    nowMs: 8_150 + PRIMARY_LIVE_STABLE_RESET_MS,
  });
  assert.equal(afterStable.retryDelayMs, 1_000);
  assert.deepEqual(afterStable.state, {
    attempts: 1,
    healthySinceMs: null,
    lastFailureAtMs: 18_150,
    exhausted: false,
  });

  // Snapshot arriving >= 10s after lastFailureAtMs also clears attempts & lastFailureAtMs while preserving healthySinceMs.
  const midRetry = {
    attempts: 2,
    healthySinceMs: null,
    lastFailureAtMs: 1_000,
    exhausted: false,
  };
  const snap1 = onPrimaryLiveSnapshot(midRetry, 2_000);
  assert.deepEqual(snap1, {
    attempts: 2,
    healthySinceMs: 2_000,
    lastFailureAtMs: 1_000,
    exhausted: false,
  });
  const snapBeforeWindow = onPrimaryLiveSnapshot(snap1, 10_999);
  assert.deepEqual(snapBeforeWindow, {
    attempts: 2,
    healthySinceMs: 2_000,
    lastFailureAtMs: 1_000,
    exhausted: false,
  });
  const snapAtWindow = onPrimaryLiveSnapshot(snapBeforeWindow, 11_000);
  assert.deepEqual(snapAtWindow, {
    attempts: 0,
    healthySinceMs: 2_000,
    lastFailureAtMs: null,
    exhausted: false,
  });
  const nextDrop = onPrimaryLiveDisconnected(snapAtWindow, { code: 'TIMEOUT', nowMs: 11_050 });
  assert.equal(nextDrop.retryDelayMs, 1_000);
  assert.equal(nextDrop.state.attempts, 1);
  assert.equal(nextDrop.state.exhausted, false);
});

test('primary live recovery immediately stops on permanent error codes without retrying', () => {
  // Fresh state stops immediately.
  const fresh = createPrimaryLiveRecoveryState();
  const permFresh = onPrimaryLiveDisconnected(fresh, { code: 'UNAUTHORIZED', nowMs: 500 });
  assert.equal(permFresh.retryDelayMs, null);
  assert.deepEqual(permFresh.state, {
    attempts: 0,
    healthySinceMs: null,
    lastFailureAtMs: 500,
    exhausted: true,
  });

  // Long-stable stream still stops immediately on permanent error.
  const stable = onPrimaryLiveSnapshot(fresh, 1_000);
  const permStable = onPrimaryLiveDisconnected(stable, { code: 'BOT_NOT_FOUND', nowMs: 60_000 });
  assert.equal(permStable.retryDelayMs, null);
  assert.deepEqual(permStable.state, {
    attempts: 0,
    healthySinceMs: null,
    lastFailureAtMs: 60_000,
    exhausted: true,
  });

  // Mid-backoff preserves attempt count and trims whitespace on permanent code.
  const mid = {
    attempts: 2,
    healthySinceMs: 4_000,
    lastFailureAtMs: 3_000,
    exhausted: false,
  };
  const permMid = onPrimaryLiveDisconnected(mid, { code: '  CERTIFICATE_ERROR  ', nowMs: 4_500 });
  assert.equal(permMid.retryDelayMs, null);
  assert.deepEqual(permMid.state, {
    attempts: 2,
    healthySinceMs: null,
    lastFailureAtMs: 4_500,
    exhausted: true,
  });
});
