import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PET_AMBIENT_DND_SLEEP_MS,
  PET_AMBIENT_DROWSY_MS,
  PET_AMBIENT_MINI_ACT_DURATION_MS,
  PET_AMBIENT_MINI_ACT_GAP_MAX_MS,
  PET_AMBIENT_MINI_ACT_GAP_MIN_MS,
  PET_AMBIENT_MINI_ACT_START_MS,
  PET_AMBIENT_MINI_ACT_STATES,
  PET_AMBIENT_SLEEP_MS,
  PET_BURST_DURATIONS_MS,
  PET_DRAG_SHAKE_MIN_DISTANCE_PX,
  PET_DRAG_SHAKE_SPEED_PX_PER_MS,
  PET_LONG_HOVER_SHY_COOLDOWN_MS,
  PET_LONG_HOVER_SHY_MS,
  PET_RAPID_POKE_ANGRY_COUNT,
  PET_RAPID_POKE_WINDOW_MS,
  PET_REPLY_EXCITED_ELAPSED_MS,
  PET_REPLY_EXCITED_TOOL_COUNT,
  createPetAmbientState,
  isRapidDragMotion,
  onPetInteraction,
  resolvePetMaxFrameRate,
  stepPetAmbient,
} from '../../desktop/web/src/pet/ambientLifecycle.ts';

function stepIdle(prev, nowMs, overrides = {}) {
  return stepPetAmbient(prev, {
    nowMs,
    isIdle: true,
    dndMode: false,
    isHovering: false,
    isDragging: false,
    reducedMotion: false,
    ...overrides,
  });
}

test('createPetAmbientState begins with a 2s logo entrance burst and settles into reference-stable idle', () => {
  const t0 = 1_000_000;
  const initial = createPetAmbientState(t0, 'pet-seed-1');
  assert.equal(initial.state, 'logo');
  assert.equal(initial.burst?.state, 'logo');
  assert.equal(initial.burst?.expiresAtMs, t0 + PET_BURST_DURATIONS_MS.logo);

  const midBurst = stepIdle(initial, t0 + PET_BURST_DURATIONS_MS.logo - 1);
  assert.equal(midBurst.state, 'logo');
  assert.equal(midBurst, initial);

  const settled = stepIdle(midBurst, t0 + PET_BURST_DURATIONS_MS.logo);
  assert.equal(settled.state, 'idle');
  assert.equal(settled.burst, null);

  const unchanged = stepIdle(settled, t0 + PET_BURST_DURATIONS_MS.logo + 1_000);
  assert.equal(unchanged, settled);
});

test('4-stage idle schedule transitions 0-3m idle -> 3-8m mini-acts -> 8-15m drowsy -> >15m sleeping', () => {
  const t0 = 10_000;
  let state = stepIdle(createPetAmbientState(t0, 'schedule-seed'), t0 + PET_BURST_DURATIONS_MS.logo);
  assert.equal(state.state, 'idle');

  // Still idle right before 3 minutes
  state = stepIdle(state, t0 + PET_AMBIENT_MINI_ACT_START_MS - 1_000);
  assert.equal(state.state, 'idle');
  assert.equal(state.activeMiniAct, null);

  // Enters mini-act window at 3 minutes
  const miniActStart = t0 + PET_AMBIENT_MINI_ACT_START_MS;
  state = stepIdle(state, miniActStart);
  assert.ok(PET_AMBIENT_MINI_ACT_STATES.includes(state.state));
  assert.equal(state.activeMiniAct?.state, state.state);
  assert.equal(state.activeMiniAct?.expiresAtMs, miniActStart + PET_AMBIENT_MINI_ACT_DURATION_MS);

  // Holds mini-act for its duration, then returns to idle and schedules next gap in [45s, 80s]
  const duringAct = stepIdle(state, miniActStart + PET_AMBIENT_MINI_ACT_DURATION_MS - 1);
  assert.equal(duringAct.state, state.state);

  const afterActNow = miniActStart + PET_AMBIENT_MINI_ACT_DURATION_MS;
  const afterAct = stepIdle(duringAct, afterActNow);
  assert.equal(afterAct.state, 'idle');
  assert.equal(afterAct.activeMiniAct, null);
  assert.ok(afterAct.nextMiniActAtMs !== null);
  const gapMs = afterAct.nextMiniActAtMs - afterActNow;
  assert.ok(
    gapMs >= PET_AMBIENT_MINI_ACT_GAP_MIN_MS && gapMs <= PET_AMBIENT_MINI_ACT_GAP_MAX_MS,
    `Expected mini-act gap in [${PET_AMBIENT_MINI_ACT_GAP_MIN_MS}, ${PET_AMBIENT_MINI_ACT_GAP_MAX_MS}], got ${gapMs}`,
  );

  // Walk through the rest of the 3m-8m window at 1s resolution and confirm multiple non-repeating mini-acts
  const seenInWindow = [state.state];
  let cursor = afterAct;
  let prevState = cursor.state;
  for (let now = afterActNow + 1_000; now < t0 + PET_AMBIENT_DROWSY_MS; now += 1_000) {
    cursor = stepIdle(cursor, now);
    if (cursor.state !== 'idle' && prevState === 'idle') {
      assert.ok(PET_AMBIENT_MINI_ACT_STATES.includes(cursor.state));
      assert.notEqual(cursor.state, seenInWindow[seenInWindow.length - 1]);
      seenInWindow.push(cursor.state);
    }
    prevState = cursor.state;
  }
  assert.ok(seenInWindow.length >= 3, `Expected >= 3 mini-acts in 3m-8m window, got ${seenInWindow.length}`);

  // Stage 3: 8m-15m drowsy
  const drowsyAt8m = stepIdle(cursor, t0 + PET_AMBIENT_DROWSY_MS);
  assert.equal(drowsyAt8m.state, 'drowsy');
  assert.equal(drowsyAt8m.activeMiniAct, null);
  assert.equal(drowsyAt8m.nextMiniActAtMs, null);

  const stillDrowsy = stepIdle(drowsyAt8m, t0 + PET_AMBIENT_SLEEP_MS - 1_000);
  assert.equal(stillDrowsy.state, 'drowsy');

  // Stage 4: >15m sleeping
  const sleepingAt15m = stepIdle(stillDrowsy, t0 + PET_AMBIENT_SLEEP_MS);
  assert.equal(sleepingAt15m.state, 'sleeping');
});

test('mini-act shuffled bag visits all 5 acts per cycle with zero consecutive repeats across bag refills', () => {
  function runBagSequence(seed) {
    let now = PET_AMBIENT_MINI_ACT_START_MS;
    let state = stepIdle(createPetAmbientState(0, seed), now);
    const observed = [state.state];

    for (let i = 1; i < 15; i += 1) {
      assert.ok(state.activeMiniAct !== null);
      now = state.activeMiniAct.expiresAtMs;
      state = stepIdle({ ...state, lastInteractionMs: now - PET_AMBIENT_MINI_ACT_START_MS }, now);
      assert.equal(state.state, 'idle');
      assert.ok(state.nextMiniActAtMs !== null);

      now = state.nextMiniActAtMs;
      state = stepIdle({ ...state, lastInteractionMs: now - PET_AMBIENT_MINI_ACT_START_MS }, now);
      assert.ok(PET_AMBIENT_MINI_ACT_STATES.includes(state.state));
      observed.push(state.state);
    }
    return observed;
  }

  const seqA = runBagSequence('bag-refill-seed');
  const seqB = runBagSequence('bag-refill-seed');
  assert.deepEqual(seqA, seqB, 'Seeded PRNG should produce deterministic mini-act order');

  for (let i = 1; i < seqA.length; i += 1) {
    assert.notEqual(seqA[i], seqA[i - 1], `Immediate repeat detected at index ${i}: ${seqA.join(', ')}`);
  }

  // Each 5-act bag covers all 5 mini-act states
  for (let bag = 0; bag < 3; bag += 1) {
    const slice = seqA.slice(bag * 5, (bag + 1) * 5);
    assert.equal(new Set(slice).size, PET_AMBIENT_MINI_ACT_STATES.length);
  }
});

test('DND mode enters fast sleep after 30s and wakes cleanly when DND is turned off early', () => {
  const t0 = 50_000;
  const awake = stepIdle(createPetAmbientState(t0, 'dnd-seed'), t0 + PET_BURST_DURATIONS_MS.logo);
  assert.equal(awake.state, 'idle');

  const before30s = stepIdle(awake, t0 + PET_AMBIENT_DND_SLEEP_MS - 1_000, { dndMode: true });
  assert.equal(before30s.state, 'idle');

  const at30s = stepIdle(before30s, t0 + PET_AMBIENT_DND_SLEEP_MS, { dndMode: true });
  assert.equal(at30s.state, 'sleeping');

  const dndOffEarly = stepIdle(at30s, t0 + PET_AMBIENT_DND_SLEEP_MS + 1_000, { dndMode: false });
  assert.equal(dndOffEarly.state, 'idle');
});

test('interacting with a sleeping or drowsy pet triggers 1.6s waking burst and resets idle timer', () => {
  const t0 = 100_000;
  const sleeping = stepIdle(createPetAmbientState(t0, 'wake-seed'), t0 + PET_AMBIENT_SLEEP_MS);
  assert.equal(sleeping.state, 'sleeping');

  const wakeTime = t0 + PET_AMBIENT_SLEEP_MS + 5_000;
  const hoverWake = onPetInteraction(sleeping, 'hover', wakeTime);
  assert.equal(hoverWake.state.state, 'waking');
  assert.equal(hoverWake.state.burst?.state, 'waking');
  assert.equal(hoverWake.state.burst?.expiresAtMs, wakeTime + PET_BURST_DURATIONS_MS.waking);
  assert.equal(hoverWake.state.lastInteractionMs, wakeTime);
  assert.equal(hoverWake.action, null);

  // Stays waking during 1.6s burst, then returns to idle (not back to sleeping)
  const midWake = stepIdle(hoverWake.state, wakeTime + PET_BURST_DURATIONS_MS.waking - 1);
  assert.equal(midWake.state, 'waking');
  const afterWake = stepIdle(midWake, wakeTime + PET_BURST_DURATIONS_MS.waking);
  assert.equal(afterWake.state, 'idle');

  // Hovering while already awake is a no-op
  const noopHover = onPetInteraction(afterWake, 'hover', wakeTime + 2_000);
  assert.equal(noopHover.state, afterWake);
  assert.equal(noopHover.action, null);

  // Drowsy wakes on activity; sleeping wakes with action on open-composer and poke
  const drowsy = stepIdle(createPetAmbientState(t0, 'drowsy-wake'), t0 + PET_AMBIENT_DROWSY_MS);
  assert.equal(drowsy.state, 'drowsy');
  const activityWake = onPetInteraction(drowsy, 'activity', t0 + PET_AMBIENT_DROWSY_MS + 1_000);
  assert.equal(activityWake.state.state, 'waking');
  assert.equal(activityWake.action, null);

  const composerWake = onPetInteraction(sleeping, 'open-composer', wakeTime);
  assert.equal(composerWake.state.state, 'waking');
  assert.equal(composerWake.action, 'nod');

  const pokeWake = onPetInteraction(sleeping, 'poke', wakeTime);
  assert.equal(pokeWake.state.state, 'waking');
  assert.equal(pokeWake.action, 'bounce');
});

test('poke cycles happy/laughing/playful with bounce/spin/nod, escalates to angry on 5 pokes within 3s, and resets after window expires', () => {
  const t0 = 200_000;
  let state = stepIdle(createPetAmbientState(t0, 'poke-seed'), t0 + PET_BURST_DURATIONS_MS.logo);
  const start = t0 + 10_000;

  const p1 = onPetInteraction(state, 'poke', start);
  assert.equal(p1.state.state, 'happy');
  assert.equal(p1.action, 'bounce');

  const p2 = onPetInteraction(p1.state, 'poke', start + 400);
  assert.equal(p2.state.state, 'laughing');
  assert.equal(p2.action, 'spin');

  const p3 = onPetInteraction(p2.state, 'poke', start + 800);
  assert.equal(p3.state.state, 'playful');
  assert.equal(p3.action, 'nod');

  const p4 = onPetInteraction(p3.state, 'poke', start + 1_200);
  assert.equal(p4.state.state, 'happy');
  assert.equal(p4.action, 'bounce');

  // 5th poke within 3000ms triggers angry
  assert.equal(PET_RAPID_POKE_ANGRY_COUNT, 5);
  const p5 = onPetInteraction(p4.state, 'poke', start + 1_600);
  assert.equal(p5.state.state, 'angry');
  assert.equal(p5.action, 'bounce');
  assert.equal(p5.state.burst?.expiresAtMs, start + 1_600 + PET_BURST_DURATIONS_MS.angry);

  // Angry holds for 2.5s then returns to idle
  const stillAngry = stepIdle(p5.state, start + 1_600 + PET_BURST_DURATIONS_MS.angry - 1);
  assert.equal(stillAngry.state, 'angry');
  const calmedDown = stepIdle(stillAngry, start + 1_600 + PET_BURST_DURATIONS_MS.angry);
  assert.equal(calmedDown.state, 'idle');

  // When rapid-poke window (>3000ms) expires after 4 pokes, the 5th poke stays playful rather than angry
  const afterWindow = start + 1_200 + PET_RAPID_POKE_WINDOW_MS + 1;
  const calmFifth = onPetInteraction(p4.state, 'poke', afterWindow);
  assert.equal(calmFifth.state.state, 'laughing');
  assert.equal(calmFifth.action, 'spin');
  assert.equal(calmFifth.state.recentPokeTimestamps.length, 1);
});

test('long hover triggers shy after 3.5s while idle and awake, resets on leave, and enforces 30s cooldown', () => {
  const t0 = 300_000;
  let state = stepIdle(createPetAmbientState(t0, 'hover-seed'), t0 + PET_BURST_DURATIONS_MS.logo);
  const hoverStart = t0 + 10_000;

  // Begin hovering
  state = stepIdle(state, hoverStart, { isHovering: true });
  assert.equal(state.state, 'idle');
  assert.equal(state.hoverStartedAtMs, hoverStart);

  // Leave before 3.5s resets hover timer
  state = stepIdle(state, hoverStart + 2_000, { isHovering: true });
  assert.equal(state.state, 'idle');
  state = stepIdle(state, hoverStart + 2_500, { isHovering: false });
  assert.equal(state.hoverStartedAtMs, null);

  // Hover again until reaching 3.5s threshold
  const hover2Start = hoverStart + 3_000;
  state = stepIdle(state, hover2Start, { isHovering: true });
  state = stepIdle(state, hover2Start + PET_LONG_HOVER_SHY_MS - 1, { isHovering: true });
  assert.equal(state.state, 'idle');

  const shyAt = hover2Start + PET_LONG_HOVER_SHY_MS;
  state = stepIdle(state, shyAt, { isHovering: true });
  assert.equal(state.state, 'shy');
  assert.equal(state.burst?.state, 'shy');
  assert.equal(state.burst?.expiresAtMs, shyAt + PET_BURST_DURATIONS_MS.shy);
  assert.equal(state.shyCooldownUntilMs, shyAt + PET_LONG_HOVER_SHY_COOLDOWN_MS);

  // After shy burst expires, continued hover does not re-trigger during 30s cooldown
  state = stepIdle(state, shyAt + PET_BURST_DURATIONS_MS.shy, { isHovering: true });
  assert.equal(state.state, 'idle');
  state = stepIdle(state, shyAt + 10_000, { isHovering: true });
  assert.equal(state.state, 'idle');

  // Once 30s cooldown elapses while still hovering & idle, shy can fire again
  state = stepIdle(state, shyAt + PET_LONG_HOVER_SHY_COOLDOWN_MS, { isHovering: true });
  assert.equal(state.state, 'shy');

  // Hovering while busy/not idle clears hover tracking and never triggers shy
  const notIdle = stepIdle(state, shyAt + PET_LONG_HOVER_SHY_COOLDOWN_MS + 5_000, {
    isIdle: false,
    isHovering: true,
  });
  assert.equal(notIdle.hoverStartedAtMs, null);
});

test('dragging, rapid drag shake scared, drag-end bounce, and isRapidDragMotion velocity thresholds', () => {
  // Velocity & minimum distance threshold checks
  assert.equal(isRapidDragMotion(PET_DRAG_SHAKE_MIN_DISTANCE_PX - 1, 0, 1), false);
  assert.equal(isRapidDragMotion(32, 0, 100), false);
  assert.equal(isRapidDragMotion(PET_DRAG_SHAKE_MIN_DISTANCE_PX, 0, 15), true);
  assert.equal(
    isRapidDragMotion(
      Math.ceil(PET_DRAG_SHAKE_SPEED_PX_PER_MS * 20),
      0,
      20,
    ),
    true,
  );
  assert.equal(isRapidDragMotion(20, 20, 10), true);
  assert.equal(isRapidDragMotion(50, 0, 0), false);
  assert.equal(isRapidDragMotion(Number.NaN, 0, 10), false);

  const t0 = 400_000;
  const awake = stepIdle(createPetAmbientState(t0, 'drag-seed'), t0 + PET_BURST_DURATIONS_MS.logo);

  const started = onPetInteraction(awake, 'drag-start', t0 + 5_000);
  assert.equal(started.state.state, 'dragging');
  assert.equal(started.state.isDragging, true);
  assert.equal(started.action, null);

  const held = stepIdle(started.state, t0 + 5_500, { isDragging: true });
  assert.equal(held.state, 'dragging');

  // Smooth drop without shake returns to idle with bounce
  const calmDrop = onPetInteraction(held, 'drag-end', t0 + 5_800);
  assert.equal(calmDrop.state.state, 'idle');
  assert.equal(calmDrop.state.isDragging, false);
  assert.equal(calmDrop.action, 'bounce');

  // Fast shake enters scared burst, which persists briefly across drag-end bounce then clears
  const shaken = onPetInteraction(held, 'drag-shake', t0 + 6_000);
  assert.equal(shaken.state.state, 'scared');
  assert.equal(shaken.state.isDragging, true);
  assert.equal(shaken.state.burst?.expiresAtMs, t0 + 6_000 + PET_BURST_DURATIONS_MS.scared);

  const stillDraggingScared = stepIdle(shaken.state, t0 + 6_400, { isDragging: true });
  assert.equal(stillDraggingScared.state, 'scared');

  const dropWhileScared = onPetInteraction(stillDraggingScared, 'drag-end', t0 + 6_500);
  assert.equal(dropWhileScared.state.isDragging, false);
  assert.equal(dropWhileScared.state.state, 'scared');
  assert.equal(dropWhileScared.action, 'bounce');

  const recovered = stepIdle(dropWhileScared.state, t0 + 6_000 + PET_BURST_DURATIONS_MS.scared);
  assert.equal(recovered.state, 'idle');
});

test('lifecycle event interactions map to exact burst states and payloads', () => {
  const t0 = 500_000;
  let awake = stepIdle(createPetAmbientState(t0, 'events-seed'), t0 + PET_BURST_DURATIONS_MS.logo);
  awake = onPetInteraction(awake, 'poke', t0 + 3_000).state;

  // bot-switch resets poke history and triggers logo; reveal preserves poke history and triggers logo
  const revealed = onPetInteraction(awake, 'reveal', t0 + 4_000);
  assert.equal(revealed.state.state, 'logo');
  assert.equal(revealed.state.recentPokeTimestamps.length, 1);

  const switched = onPetInteraction(awake, 'bot-switch', t0 + 4_500);
  assert.equal(switched.state.state, 'logo');
  assert.equal(switched.state.recentPokeTimestamps.length, 0);

  // open-composer while idle nods
  const settled = stepIdle(switched.state, t0 + 4_500 + PET_BURST_DURATIONS_MS.logo);
  const opened = onPetInteraction(settled, 'open-composer', t0 + 10_000);
  assert.equal(opened.state.state, 'idle');
  assert.equal(opened.action, 'nod');

  // reply-finished: excited for >=20s or >=3 tools, finished otherwise
  const simpleReply = onPetInteraction(settled, 'reply-finished', t0 + 11_000, {
    elapsedMs: 4_000,
    toolCount: 1,
  });
  assert.equal(simpleReply.state.state, 'finished');
  assert.equal(simpleReply.state.burst?.expiresAtMs, t0 + 11_000 + PET_BURST_DURATIONS_MS.finished);

  const longReply = onPetInteraction(settled, 'reply-finished', t0 + 12_000, {
    elapsedMs: PET_REPLY_EXCITED_ELAPSED_MS,
    toolCount: 0,
  });
  assert.equal(longReply.state.state, 'excited');

  const multiToolReply = onPetInteraction(settled, 'reply-finished', t0 + 13_000, {
    elapsedMs: 2_000,
    toolCount: PET_REPLY_EXCITED_TOOL_COUNT,
  });
  assert.equal(multiToolReply.state.state, 'excited');

  // proactive-alert, security-alert, questionnaire/approval submit
  assert.equal(onPetInteraction(settled, 'proactive-alert', t0 + 14_000).state.state, 'notifying');
  assert.equal(onPetInteraction(settled, 'security-alert', t0 + 15_000).state.state, 'alerting');
  assert.equal(onPetInteraction(settled, 'questionnaire-submit', t0 + 16_000).state.state, 'approving');
  assert.equal(onPetInteraction(settled, 'approval-submit', t0 + 17_000).state.state, 'approving');

  // drop-complete: 1-2 files approving, >=3 files excited
  assert.equal(onPetInteraction(settled, 'drop-complete', t0 + 18_000, { fileCount: 1 }).state.state, 'approving');
  assert.equal(onPetInteraction(settled, 'drop-complete', t0 + 19_000, { fileCount: 3 }).state.state, 'excited');

  // learning-saved: new skill -> celebrate, memory/archive -> proud
  assert.equal(onPetInteraction(settled, 'learning-saved', t0 + 20_000, { hasNewSkill: true }).state.state, 'celebrate');
  assert.equal(onPetInteraction(settled, 'learning-saved', t0 + 21_000, { hasNewSkill: false }).state.state, 'proud');
});

test('resolvePetMaxFrameRate throttles resting states (12/15/18) and boosts active/voice/busy states to 30', () => {
  assert.equal(resolvePetMaxFrameRate({ mascotState: 'sleeping' }), 12);
  assert.equal(resolvePetMaxFrameRate({ mascotState: 'drowsy' }), 15);
  assert.equal(resolvePetMaxFrameRate({ mascotState: 'idle' }), 18);

  for (const activeState of [
    'working',
    'streaming',
    'searching',
    'uploading',
    'alerting',
    'logo',
    'waking',
    'humming',
    'angry',
    'shy',
    'dragging',
    'scared',
  ]) {
    assert.equal(resolvePetMaxFrameRate({ mascotState: activeState }), 30, `Expected 30fps for ${activeState}`);
  }

  // Live flags override resting states
  assert.equal(resolvePetMaxFrameRate({ mascotState: 'sleeping', busy: true }), 30);
  assert.equal(resolvePetMaxFrameRate({ mascotState: 'drowsy', recording: true }), 30);
  assert.equal(resolvePetMaxFrameRate({ mascotState: 'idle', transcribing: true }), 30);
  assert.equal(resolvePetMaxFrameRate({ mascotState: 'idle', speaking: true }), 30);
});

test('reducedMotion suppresses logo entrance, idle mini-acts, drowsy/sleep, long-hover shy, and bursts', () => {
  const t0 = 600_000;
  const initial = createPetAmbientState(t0, 'reduced-seed');
  assert.equal(initial.state, 'logo');

  // Immediately collapses logo burst to calm idle
  const suppressedInitial = stepIdle(initial, t0 + 100, { reducedMotion: true });
  assert.equal(suppressedInitial.state, 'idle');
  assert.equal(suppressedInitial.burst, null);

  // Never enters mini-acts, drowsy, sleeping, DND sleep, or shy under reducedMotion
  const at3m = stepIdle(suppressedInitial, t0 + PET_AMBIENT_MINI_ACT_START_MS, { reducedMotion: true });
  assert.equal(at3m.state, 'idle');
  assert.equal(at3m.activeMiniAct, null);

  const at8m = stepIdle(at3m, t0 + PET_AMBIENT_DROWSY_MS, { reducedMotion: true });
  assert.equal(at8m.state, 'idle');

  const at15m = stepIdle(at8m, t0 + PET_AMBIENT_SLEEP_MS, { reducedMotion: true, dndMode: true });
  assert.equal(at15m.state, 'idle');

  const longHover = stepIdle(suppressedInitial, t0 + 10_000, { isHovering: true, reducedMotion: true });
  assert.equal(longHover.state, 'idle');
  assert.equal(longHover.burst, null);

  // Dragging flag is still tracked for cursor state, while mascot motion stays calm idle
  const draggingReduced = stepIdle(suppressedInitial, t0 + 12_000, { isDragging: true, reducedMotion: true });
  assert.equal(draggingReduced.state, 'idle');
  assert.equal(draggingReduced.isDragging, true);

  // Active bursts (e.g., angry) are cleared immediately when reducedMotion is enabled
  const angry = onPetInteraction(suppressedInitial, 'security-alert', t0 + 15_000).state;
  assert.equal(angry.state, 'alerting');
  const cleared = stepIdle(angry, t0 + 15_100, { reducedMotion: true });
  assert.equal(cleared.state, 'idle');
  assert.equal(cleared.burst, null);
});
