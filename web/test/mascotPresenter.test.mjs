import assert from 'node:assert/strict';
import test from 'node:test';
import { planMascotTransition } from '../../desktop/web/src/pet/petPresentation.ts';
import {
  MASCOT_DWELL,
  initMascotPresenter,
  stepMascotPresenter,
} from '../src/mascotPresenter.ts';
import { resolveUnifiedMascotDecision } from '../src/mascotStateMachine.ts';

function nestedToolDecision(name, callId) {
  return resolveUnifiedMascotDecision({
    isBusy: true,
    activeTool: {
      name,
      callId,
      parentCallId: 'cm-1',
      parentName: 'codemode',
      source: 'nested',
    },
  });
}

function codemodeDecision() {
  return resolveUnifiedMascotDecision({
    isBusy: true,
    activeTool: {
      name: 'codemode',
      callId: 'cm-1',
      parentCallId: null,
      parentName: null,
      source: 'codemode',
    },
  });
}

test('mascotPresenter holds fast nested face & morph tools, coalesces same-category bursts, caps cross-tool swap at 450ms, and leaves zero tail on long tools', () => {
  assert.deepEqual(MASCOT_DWELL, {
    faceToolMs: 650,
    morphToolMs: 800,
    swapMs: 450,
    streamingExitMs: 450,
  });

  // (1) 3ms nested `read` -> `reading` stays visible for 650ms, then returns to `computing`
  let p = initMascotPresenter(codemodeDecision(), 0);
  assert.equal(p.displayed.state, 'computing');

  let step = stepMascotPresenter(p, nestedToolDecision('read', 'r1'), 10);
  p = step.state;
  assert.equal(p.displayed.state, 'reading');
  assert.equal(p.displayed.tool?.name, 'read');
  assert.equal(step.wakeAt, null);

  step = stepMascotPresenter(p, codemodeDecision(), 13);
  p = step.state;
  assert.equal(p.displayed.state, 'reading');
  assert.equal(step.wakeAt, 660);

  step = stepMascotPresenter(p, codemodeDecision(), 660);
  p = step.state;
  assert.equal(p.displayed.state, 'computing');
  assert.equal(step.wakeAt, null);

  // (2) 3 consecutive `read` calls within 600ms coalesce into a single continuous `reading` span
  p = initMascotPresenter(nestedToolDecision('read', 'r1'), 0);
  assert.equal(p.holdUntil, 650);

  step = stepMascotPresenter(p, codemodeDecision(), 5);
  p = step.state;
  assert.equal(p.displayed.state, 'reading');

  step = stepMascotPresenter(p, nestedToolDecision('read', 'r2'), 250);
  p = step.state;
  assert.equal(p.displayed.state, 'reading');
  assert.equal(p.displayed.toolKey, 'r2');
  assert.equal(p.holdUntil, 900);
  assert.equal(step.wakeAt, null);

  step = stepMascotPresenter(p, nestedToolDecision('ls', 'r3'), 550);
  p = step.state;
  assert.equal(p.displayed.state, 'reading');
  assert.equal(p.displayed.tool?.name, 'ls');
  assert.equal(p.holdUntil, 1200);

  // (3) + (11) `read` followed by `grep` (+100ms) swaps at 450ms and holds morph state for 800ms (until 1250ms)
  p = initMascotPresenter(nestedToolDecision('read', 'r1'), 0);
  step = stepMascotPresenter(p, nestedToolDecision('grep', 'g1'), 100);
  p = step.state;
  assert.equal(p.displayed.state, 'reading');
  assert.equal(step.wakeAt, 450);

  step = stepMascotPresenter(p, nestedToolDecision('grep', 'g1'), 450);
  p = step.state;
  assert.equal(p.displayed.state, 'searching');
  assert.equal(p.holdUntil, 1250);
  assert.equal(step.wakeAt, null);

  step = stepMascotPresenter(p, codemodeDecision(), 460);
  p = step.state;
  assert.equal(p.displayed.state, 'searching');
  assert.equal(step.wakeAt, 1250);

  step = stepMascotPresenter(p, codemodeDecision(), 1250);
  p = step.state;
  assert.equal(p.displayed.state, 'computing');

  // (9) 30s `bash` has zero extra tail when it finishes
  p = initMascotPresenter(nestedToolDecision('bash', 'b1'), 0);
  step = stepMascotPresenter(p, codemodeDecision(), 30_000);
  assert.equal(step.state.displayed.state, 'computing');
  assert.equal(step.wakeAt, null);

  // (10) Target briefly leaves displayed state during wait, then returns -> never switches
  p = initMascotPresenter(nestedToolDecision('read', 'r1'), 0);
  step = stepMascotPresenter(p, nestedToolDecision('grep', 'g1'), 100);
  p = step.state;
  assert.equal(step.wakeAt, 450);

  step = stepMascotPresenter(p, nestedToolDecision('read', 'r1'), 200);
  p = step.state;
  assert.equal(p.displayed.state, 'reading');
  assert.equal(step.wakeAt, null);
});

test('mascotPresenter enforces 0ms preemption for high-priority/non-busy rungs and matches streaming->tool 450ms exit dwell', () => {
  // (4) + (5) While holding a tool at t=100ms, streaming / stopping / security / blocked / settlement preempt immediately
  const preemptCases = [
    [resolveUnifiedMascotDecision({ isStreaming: true, isBusy: true }), 'streaming'],
    [resolveUnifiedMascotDecision({ isStopping: true, isBusy: true }), 'powering-down'],
    [
      resolveUnifiedMascotDecision({ awaitingSecurityApproval: true, alertPulseActive: true }),
      'alerting',
    ],
    [resolveUnifiedMascotDecision({ awaitingResponse: true, isBusy: true }), 'blocked'],
    [resolveUnifiedMascotDecision({ settlementOutcome: 'success' }), 'finished'],
    [resolveUnifiedMascotDecision({ settlementOutcome: 'stopped' }), 'idle'],
    [resolveUnifiedMascotDecision({}), 'idle'],
  ];

  for (const [target, expectedState] of preemptCases) {
    const held = initMascotPresenter(nestedToolDecision('read', 'r1'), 0);
    const step = stepMascotPresenter(held, target, 100);
    assert.equal(step.state.displayed.state, expectedState, `expected immediate preempt to ${expectedState}`);
    assert.equal(step.state.holdUntil, 0);
    assert.equal(step.wakeAt, null);
  }

  // (6) + (8) `streaming` -> tool delays 450ms (matching planMascotTransition), while `streaming` -> `thinking` is immediate
  const streamingDecision = resolveUnifiedMascotDecision({ isStreaming: true, isBusy: true });
  const bashDecision = nestedToolDecision('bash', 'b1');
  const plan = planMascotTransition({
    displayed: 'streaming',
    target: bashDecision.state,
    hasLocalOverride: false,
  });
  assert.deepEqual(plan, { kind: 'delay', state: 'running', delayMs: 450 });

  let p = initMascotPresenter(streamingDecision, 1000);
  let step = stepMascotPresenter(p, bashDecision, 1200);
  p = step.state;
  assert.equal(p.displayed.state, 'streaming');
  assert.equal(step.wakeAt, 1650);

  step = stepMascotPresenter(p, bashDecision, 1650);
  p = step.state;
  assert.equal(p.displayed.state, 'running');
  assert.equal(step.wakeAt, null);

  // `streaming` -> `thinking` (not in STREAMING_DWELL_TARGET_STATES) commits immediately
  const thinkingDecision = resolveUnifiedMascotDecision({ isBusy: true, pulseThinkingMorph: true });
  p = initMascotPresenter(streamingDecision, 0);
  step = stepMascotPresenter(p, thinkingDecision, 50);
  assert.equal(step.state.displayed.state, 'thinking');
  assert.equal(step.wakeAt, null);

  // (7) `interaction` rung (`dragging` / `scared`) bypasses streaming exit delay immediately
  const draggingDecision = resolveUnifiedMascotDecision({
    interactionOverride: 'dragging',
    isStreaming: true,
    isBusy: true,
  });
  p = initMascotPresenter(streamingDecision, 0);
  step = stepMascotPresenter(p, draggingDecision, 50);
  assert.equal(step.state.displayed.state, 'dragging');
  assert.equal(step.wakeAt, null);
});
