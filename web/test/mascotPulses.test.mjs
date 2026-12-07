import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REFLECTION_PHASE_PERIOD_MS,
  SECURITY_ALERT_PULSE_MS,
  THINKING_PULSE_PERIOD_MS,
  alternatingPhaseAt,
  oneShotPulseAt,
  syncOneShotPulseTrack,
} from '../src/useMascotPulses.ts';

test('alternatingPhaseAt flips cleanly at exact period boundaries and computes nextFlipAt', () => {
  assert.equal(THINKING_PULSE_PERIOD_MS, 4200);
  assert.equal(REFLECTION_PHASE_PERIOD_MS, 4500);
  assert.equal(SECURITY_ALERT_PULSE_MS, 2500);

  assert.deepEqual(alternatingPhaseAt(null, 1000, 4200), { on: false, nextFlipAt: null });
  assert.deepEqual(alternatingPhaseAt(0, 1000, 0), { on: false, nextFlipAt: null });

  assert.deepEqual(alternatingPhaseAt(0, 0, 4200), { on: false, nextFlipAt: 4200 });
  assert.deepEqual(alternatingPhaseAt(0, 4199, 4200), { on: false, nextFlipAt: 4200 });
  assert.deepEqual(alternatingPhaseAt(0, 4200, 4200), { on: true, nextFlipAt: 8400 });
  assert.deepEqual(alternatingPhaseAt(0, 8399, 4200), { on: true, nextFlipAt: 8400 });
  assert.deepEqual(alternatingPhaseAt(0, 8400, 4200), { on: false, nextFlipAt: 12600 });
});

test('syncOneShotPulseTrack and oneShotPulseAt trigger once per distinct non-empty key for exact duration', () => {
  let track = syncOneShotPulseTrack(null, null, 1000);
  assert.deepEqual(oneShotPulseAt(track, 1000, 2500), { on: false, expiresAt: null });

  // New key triggers for [1000, 3500)
  track = syncOneShotPulseTrack(track, 'bot-1:sec', 1000);
  assert.deepEqual(oneShotPulseAt(track, 1000, 2500), { on: true, expiresAt: 3500 });
  assert.deepEqual(oneShotPulseAt(track, 3499, 2500), { on: true, expiresAt: 3500 });
  assert.deepEqual(oneShotPulseAt(track, 3500, 2500), { on: false, expiresAt: null });

  // Re-syncing the SAME key does NOT re-trigger
  track = syncOneShotPulseTrack(track, 'bot-1:sec', 4000);
  assert.deepEqual(oneShotPulseAt(track, 4000, 2500), { on: false, expiresAt: null });

  // Switching to a NEW key triggers a fresh pulse
  track = syncOneShotPulseTrack(track, 'bot-2:sec', 4000);
  assert.deepEqual(oneShotPulseAt(track, 4000, 2500), { on: true, expiresAt: 6500 });

  // Clearing to null immediately turns off
  track = syncOneShotPulseTrack(track, null, 4500);
  assert.deepEqual(oneShotPulseAt(track, 4500, 2500), { on: false, expiresAt: null });
});
