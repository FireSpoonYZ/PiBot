import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MASCOT_SHOWCASE_CATALOG,
  MASCOT_SHOWCASE_GROUPS,
  STRONG_SEMANTIC_EYE_STATES,
  isStrongSemanticEyeState,
  resolveBotToolMascotState,
  resolveUnifiedMascotState,
} from '../src/mascotStateMachine.ts';
import {
  STRONG_SEMANTIC_EYE_STATES as ENGINE_STRONG_SEMANTIC_EYE_STATES,
  createGrokMascotController,
  isStrongSemanticEyeState as engineIsStrongSemanticEyeState,
  renderGrokMascotFrameSvg,
  renderStaticGrokAvatarMarkup,
} from '../src/grokMascotEngine.ts';

test('resolveBotToolMascotState maps every tool category across all work morphs and guards word boundaries', () => {
  const cases = [
    // uploading (dock morph)
    ['upload_file', 'uploading'],
    ['center_file_upload_workspace', 'uploading'],
    ['attachFile', 'uploading'],

    // searching (radar morph)
    ['grep', 'searching'],
    ['glob', 'searching'],
    ['find_files', 'searching'],
    ['web_search', 'searching'],
    ['query_db', 'searching'],
    ['recall_memory', 'searching'],
    ['lookupUser', 'searching'],

    // writing (pencil morph)
    ['write_file', 'writing'],
    ['edit_file', 'writing'],
    ['apply_patch', 'writing'],
    ['create_doc', 'writing'],
    ['save_note', 'writing'],
    ['update_config', 'writing'],
    ['append_log', 'writing'],
    ['formatCode', 'writing'],

    // sending (send morph)
    ['send_message', 'sending'],
    ['notify_user', 'sending'],
    ['post_comment', 'sending'],
    ['reply_thread', 'sending'],
    ['mail_send', 'sending'],
    ['dispatch_job', 'sending'],

    // receiving (receive morph)
    ['receive_data', 'receiving'],
    ['fetch_url', 'receiving'],
    ['download_report', 'receiving'],
    ['git_pull', 'receiving'],
    ['sync_calendar', 'receiving'],
    ['get_mail', 'receiving'],
    ['list_mail', 'receiving'],
    ['calendar_list', 'receiving'],
    ['gmail_get', 'receiving'],
    ['gmail_list', 'receiving'],
    ['read_mail', 'receiving'],
    ['check_inbox', 'receiving'],

    // spawning (gather morph)
    ['invoke_subagent', 'spawning'],
    ['spawn_worker', 'spawning'],
    ['delegate_task', 'spawning'],
    ['swarm_run', 'spawning'],
    ['compact_context', 'spawning'],

    // progress (progress morph)
    ['bash', 'progress'],
    ['exec_cmd', 'progress'],
    ['shell_eval', 'progress'],
    ['cmd_line', 'progress'],
    ['run_command', 'progress'],
    ['runCommand', 'progress'],
    ['terminal_exec', 'progress'],
    ['script_runner', 'progress'],
    ['build_apk', 'progress'],
    ['npm_install', 'progress'],
    ['test_suite', 'progress'],
    ['compile_ts', 'progress'],

    // waiting (orbit morph)
    ['wait_for_job', 'waiting'],
    ['sleep', 'waiting'],
    ['poll_status', 'waiting'],
    ['watch_file', 'waiting'],

    // reading
    ['read_file', 'reading'],
    ['view_file', 'reading'],
    ['cat', 'reading'],
    ['ls', 'reading'],
    ['browse_page', 'reading'],
    ['open_url', 'reading'],
    ['inspect_dom', 'reading'],

    // fallback & word-boundary guards (must NOT false-match run/cat/ls)
    ['', 'working'],
    ['   ', 'working'],
    [null, 'working'],
    [undefined, 'working'],
    ['ask_user_question', 'working'],
    ['truncate_buffer', 'working'],
    ['get_location', 'working'],
    ['list_tools', 'working'],
  ];

  for (const [toolName, expected] of cases) {
    assert.equal(
      resolveBotToolMascotState(toolName),
      expected,
      `tool ${String(toolName)} should map to ${expected}`,
    );
  }
});

test('resolveUnifiedMascotState enforces strict 15-level priority arbitration', () => {
  // 1. Stopping beats every other signal
  assert.equal(
    resolveUnifiedMascotState({
      isStopping: true,
      awaitingSecurityApproval: true,
      alertPulseActive: true,
      dangerAlertActive: true,
      isUploading: true,
      isTranscribing: true,
      isVoiceListening: true,
      voiceLevel: 0.5,
      isSpeakingTts: true,
      awaitingResponse: true,
      isStreaming: true,
      isBusy: true,
      activeToolName: 'web_search',
      transientEvent: 'celebrate',
      ambientState: 'sleeping',
    }),
    'powering-down',
  );
  assert.equal(
    resolveUnifiedMascotState({
      activityPhase: 'stopping',
      awaitingSecurityApproval: true,
      awaitingResponse: true,
    }),
    'powering-down',
  );

  // 2. Security approval: alerting during initial pulse, suspicious afterward; preempts danger/upload/voice/blocked/busy
  assert.equal(
    resolveUnifiedMascotState({
      awaitingSecurityApproval: true,
      alertPulseActive: true,
      dangerAlertActive: false,
      isUploading: true,
      isVoiceListening: true,
      awaitingResponse: true,
      isStreaming: true,
      isBusy: true,
    }),
    'alerting',
  );
  assert.equal(
    resolveUnifiedMascotState({
      awaitingSecurityApproval: true,
      alertPulseActive: false,
      dangerAlertActive: true,
      isUploading: true,
      awaitingResponse: true,
      isStreaming: true,
      isBusy: true,
    }),
    'suspicious',
  );

  // 3. Danger alert burst beats upload/voice/blocked/busy
  assert.equal(
    resolveUnifiedMascotState({
      dangerAlertActive: true,
      isUploading: true,
      isTranscribing: true,
      awaitingResponse: true,
      isStreaming: true,
    }),
    'alerting',
  );

  // 4. File upload beats voice/blocked/streaming/busy
  assert.equal(
    resolveUnifiedMascotState({
      isUploading: true,
      isTranscribing: true,
      isVoiceListening: true,
      awaitingResponse: true,
      isStreaming: true,
      isBusy: true,
    }),
    'uploading',
  );

  // 5. Voice: transcribing > listening/dictating (voiceLevel > 0.12) > TTS (hasCustomMouth)
  assert.equal(
    resolveUnifiedMascotState({
      isTranscribing: true,
      isVoiceListening: true,
      voiceLevel: 0.9,
      isSpeakingTts: true,
      awaitingResponse: true,
      isStreaming: true,
    }),
    'thinking',
  );
  assert.equal(
    resolveUnifiedMascotState({ isVoiceListening: true, voiceLevel: 0.05, awaitingResponse: true }),
    'listening',
  );
  assert.equal(
    resolveUnifiedMascotState({ isVoiceListening: true, voiceLevel: 0.12 }),
    'listening',
  );
  assert.equal(
    resolveUnifiedMascotState({ isVoiceListening: true, voiceLevel: 0.13 }),
    'dictating',
  );
  assert.equal(
    resolveUnifiedMascotState({ isVoiceListening: true, voiceLevel: Number.NaN }),
    'listening',
  );
  assert.equal(
    resolveUnifiedMascotState({ isSpeakingTts: true, hasCustomMouth: false, isBusy: true }),
    'dictating',
  );
  assert.equal(
    resolveUnifiedMascotState({ isSpeakingTts: true, hasCustomMouth: true, isBusy: true }),
    'streaming',
  );

  // 6. Pending questionnaire (awaitingResponse) preempts live streaming/busy/active tool
  assert.equal(
    resolveUnifiedMascotState({
      awaitingResponse: true,
      isStreaming: true,
      isBusy: true,
      activityPhase: 'running',
      activeToolName: 'ask_user_question',
    }),
    'blocked',
  );
  assert.equal(
    resolveUnifiedMascotState({ awaitingResponse: true, isBusy: false }),
    'blocked',
  );

  // 7. Streaming beats busy execution and loading
  assert.equal(
    resolveUnifiedMascotState({
      isStreaming: true,
      isBusy: true,
      activeToolName: 'bash',
      isLoadingHistory: true,
      transientEvent: 'approving',
    }),
    'streaming',
  );

  // 8. Busy execution sub-priorities
  assert.equal(
    resolveUnifiedMascotState({
      activityPhase: 'compacting',
      isPreLlmWaiting: true,
      activeToolName: 'web_search',
    }),
    'spawning',
  );
  for (const phase of ['queued', 'preparing', 'interrupting']) {
    assert.equal(
      resolveUnifiedMascotState({ activityPhase: phase, activeToolName: 'web_search' }),
      'waiting',
      `activityPhase=${phase} should resolve to waiting`,
    );
  }
  assert.equal(
    resolveUnifiedMascotState({ isBusy: true, isPreLlmWaiting: true, activeToolName: 'web_search' }),
    'waiting',
  );
  assert.equal(
    resolveUnifiedMascotState({
      isBusy: true,
      activeToolName: 'web_search',
      isSpawning: true,
      pulseThinkingMorph: true,
    }),
    'searching',
  );
  assert.equal(
    resolveUnifiedMascotState({ isBusy: true, isSpawning: true, pulseThinkingMorph: true }),
    'spawning',
  );
  assert.equal(
    resolveUnifiedMascotState({ isBusy: true, pulseThinkingMorph: true }),
    'thinking',
  );
  assert.equal(resolveUnifiedMascotState({ isBusy: true }), 'working');
  assert.equal(resolveUnifiedMascotState({ activityPhase: 'running' }), 'working');
  assert.equal(resolveUnifiedMascotState({ isBusy: false, activityPhase: 'running' }), 'idle');

  // 9. History loading / recovery beats transient/settlement/learning/ambient
  assert.equal(
    resolveUnifiedMascotState({ isLoadingHistory: true, transientEvent: 'approving', ambientState: 'sleeping' }),
    'loading',
  );
  assert.equal(
    resolveUnifiedMascotState({ isRecovering: true, settlementOutcome: 'success', ambientState: 'sleeping' }),
    'loading',
  );

  // 10. One-shot transient events beat settlement/learning/ambient; 'none' falls through
  for (const evt of ['approving', 'confused', 'celebrate', 'notifying', 'logo', 'angry', 'shy', 'scared', 'waking']) {
    assert.equal(
      resolveUnifiedMascotState({
        transientEvent: evt,
        settlementOutcome: 'success',
        learningActive: true,
        ambientState: 'sleeping',
      }),
      evt,
    );
  }
  assert.equal(
    resolveUnifiedMascotState({ transientEvent: 'none', settlementOutcome: 'failed' }),
    'failed',
  );

  // 11. Settlement outcomes: complex-task excited (>=20s or >=3 tools) vs finished, failed/error, stopped
  assert.equal(resolveUnifiedMascotState({ settlementOutcome: 'failed', ambientState: 'sleeping' }), 'failed');
  assert.equal(resolveUnifiedMascotState({ settlementOutcome: 'error', ambientState: 'sleeping' }), 'failed');
  assert.equal(
    resolveUnifiedMascotState({ settlementOutcome: 'stopped', learningActive: true, ambientState: 'sleeping' }),
    'idle',
  );
  assert.equal(
    resolveUnifiedMascotState({ settlementOutcome: 'success', elapsedSeconds: 5, toolCount: 1 }),
    'finished',
  );
  assert.equal(
    resolveUnifiedMascotState({ settlementOutcome: 'success', elapsedSeconds: 19.9, toolCount: 2 }),
    'finished',
  );
  assert.equal(
    resolveUnifiedMascotState({ settlementOutcome: 'success', elapsedSeconds: 20, toolCount: 0 }),
    'excited',
  );
  assert.equal(
    resolveUnifiedMascotState({ settlementOutcome: 'success', elapsedSeconds: 3, toolCount: 3 }),
    'excited',
  );
  assert.equal(
    resolveUnifiedMascotState({ settlementOutcome: 'success', elapsedSeconds: Number.NaN, toolCount: Number.NaN }),
    'finished',
  );

  // 12. Silent self-learning active beats saved outcome and ambient
  assert.equal(
    resolveUnifiedMascotState({ learningActive: true, learningPhase: 'writing', ambientState: 'sleeping' }),
    'writing',
  );
  assert.equal(
    resolveUnifiedMascotState({ learningActive: true, reflectionReadingPhase: false }),
    'curious',
  );
  assert.equal(
    resolveUnifiedMascotState({ learningActive: true, reflectionReadingPhase: true }),
    'reading',
  );
  assert.equal(
    resolveUnifiedMascotState({ learningActive: true, learningMode: 'curate', reflectionReadingPhase: false }),
    'reading',
  );
  assert.equal(
    resolveUnifiedMascotState({ learningActive: true, learningMode: 'curate', reflectionReadingPhase: true }),
    'curious',
  );

  // 13. Self-learning saved outcome beats ambient
  assert.equal(
    resolveUnifiedMascotState({ learningSavedOutcome: true, learningSavedNewSkill: true, ambientState: 'drowsy' }),
    'celebrate',
  );
  assert.equal(
    resolveUnifiedMascotState({ learningSavedOutcome: true, learningSavedNewSkill: false, ambientState: 'drowsy' }),
    'proud',
  );

  // 14 & 15. Ambient lifecycle override and default idle
  for (const ambient of ['waking', 'sleeping', 'drowsy', 'playful', 'bouncing', 'humming', 'bored', 'dragging', 'shy']) {
    assert.equal(resolveUnifiedMascotState({ ambientState: ambient }), ambient);
  }
  assert.equal(resolveUnifiedMascotState({}), 'idle');
});

test('strong semantic eye override yields custom eyeStyle on semantic states and restores on exit or auto-transition', () => {
  const expectedStrong = [
    'sleeping',
    'drowsy',
    'waking',
    'failed',
    'blocked',
    'angry',
    'alerting',
    'scared',
    'suspicious',
    'confused',
    'sad',
    'bored',
    'notifying',
  ];
  assert.equal(STRONG_SEMANTIC_EYE_STATES, ENGINE_STRONG_SEMANTIC_EYE_STATES);
  assert.equal(STRONG_SEMANTIC_EYE_STATES.size, expectedStrong.length);
  for (const state of expectedStrong) {
    assert.equal(isStrongSemanticEyeState(state), true);
    assert.equal(engineIsStrongSemanticEyeState(state), true);
  }
  for (const normal of ['idle', 'working', 'streaming', 'happy', 'finished', 'excited', 'celebrate', 'playful', 'proud', 'humming', 'logo', 'showcase', 'turntable']) {
    assert.equal(isStrongSemanticEyeState(normal), false);
  }

  // Live controller defaults allowSemanticEyeOverride to true
  const ctrl = createGrokMascotController({
    id: 'semantic_eye_ctrl',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'happy',
    mouthStyle: 'smirk',
    state: 'idle',
    isPlaying: true,
    isStatic: false,
  });
  assert.equal(ctrl.getState(), 'idle');
  assert.equal(ctrl.getFace(), 'happy');

  // Entering sleeping yields happy eyes to sleepy
  ctrl.setState('sleeping');
  ctrl.advance(0.4);
  assert.equal(ctrl.getState(), 'sleeping');
  assert.equal(ctrl.getFace(), 'sleepy');

  // Entering suspicious yields to squinted
  ctrl.setState('suspicious');
  ctrl.advance(0.4);
  assert.equal(ctrl.getState(), 'suspicious');
  assert.equal(ctrl.getFace(), 'squinted');

  // Returning to idle restores user's custom happy eyes
  ctrl.setState('idle');
  ctrl.advance(0.4);
  assert.equal(ctrl.getState(), 'idle');
  assert.equal(ctrl.getFace(), 'happy');

  // Auto-transition waking (surprised, 1.6s) -> idle automatically restores custom happy eyes
  ctrl.setState('waking');
  ctrl.advance(0.4);
  assert.equal(ctrl.getState(), 'waking');
  assert.equal(ctrl.getFace(), 'surprised');
  ctrl.advance(1.5);
  assert.equal(ctrl.getState(), 'idle');
  assert.equal(ctrl.getFace(), 'happy');

  // Auto-transition failed (Blocked_B sad, 3.0s) -> idle automatically restores custom happy eyes
  ctrl.setState('failed');
  ctrl.advance(0.6);
  assert.equal(ctrl.getState(), 'failed');
  assert.equal(ctrl.getFace(), 'sad');
  ctrl.advance(3.6);
  assert.equal(ctrl.getState(), 'idle');
  assert.equal(ctrl.getFace(), 'happy');

  // Disabling allowSemanticEyeOverride keeps custom eyeStyle locked even in sleeping
  ctrl.update({ allowSemanticEyeOverride: false, state: 'sleeping' });
  ctrl.advance(0.4);
  assert.equal(ctrl.getState(), 'sleeping');
  assert.equal(ctrl.getFace(), 'happy');

  // renderGrokMascotFrameSvg with allowSemanticEyeOverride: true yields on sleeping, keeps happy on idle, and restores after waking->idle
  const autoSleeping = renderGrokMascotFrameSvg({
    id: 'sem_svg',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'auto',
    mouthStyle: 'none',
    state: 'sleeping',
    advanceSeconds: 0.4,
    size: 88,
    seed: 11,
  });
  const overrideSleeping = renderGrokMascotFrameSvg({
    id: 'sem_svg',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'happy',
    mouthStyle: 'none',
    allowSemanticEyeOverride: true,
    state: 'sleeping',
    advanceSeconds: 0.4,
    size: 88,
    seed: 11,
  });
  assert.equal(overrideSleeping, autoSleeping, 'allowSemanticEyeOverride should match stock sleeping expression');

  const autoIdle = renderGrokMascotFrameSvg({
    id: 'sem_svg_idle',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'auto',
    mouthStyle: 'none',
    state: 'idle',
    advanceSeconds: 0.4,
    size: 88,
    seed: 11,
  });
  const overrideIdle = renderGrokMascotFrameSvg({
    id: 'sem_svg_idle',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'happy',
    mouthStyle: 'none',
    allowSemanticEyeOverride: true,
    state: 'idle',
    advanceSeconds: 0.4,
    size: 88,
    seed: 11,
  });
  assert.notEqual(overrideIdle, autoIdle, 'custom eyeStyle must stay active in normal idle state');

  const autoWakingSettled = renderGrokMascotFrameSvg({
    id: 'sem_svg_wake',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'auto',
    mouthStyle: 'none',
    state: 'waking',
    advanceSeconds: 2.2,
    size: 88,
    seed: 11,
  });
  const overrideWakingSettled = renderGrokMascotFrameSvg({
    id: 'sem_svg_wake',
    body: 'blob',
    inkColor: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'happy',
    mouthStyle: 'none',
    allowSemanticEyeOverride: true,
    state: 'waking',
    advanceSeconds: 2.2,
    size: 88,
    seed: 11,
  });
  assert.notEqual(overrideWakingSettled, autoWakingSettled, 'waking -> idle auto-transition must re-lock custom eyeStyle');

  // Static avatar markup is never overridden and always preserves user's custom eyeStyle
  const staticAuto = renderStaticGrokAvatarMarkup({
    shape: 'blob',
    color: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'auto',
    mouthStyle: 'none',
    idPrefix: 'static_keep',
    size: 48,
  });
  const staticHappy = renderStaticGrokAvatarMarkup({
    shape: 'blob',
    color: '#2B70F6',
    eyeColor: '#FAF8F5',
    eyeStyle: 'happy',
    mouthStyle: 'none',
    idPrefix: 'static_keep',
    size: 48,
  });
  assert.notEqual(staticHappy, staticAuto);
});

test('MASCOT_SHOWCASE_CATALOG covers all 13 morphs and showcase clips, and all states render valid SVG', () => {
  assert.deepEqual(
    MASCOT_SHOWCASE_GROUPS.map((g) => g.id),
    ['showcase', 'emotion', 'work'],
  );

  const ids = MASCOT_SHOWCASE_CATALOG.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, 'catalog IDs must be unique');

  const validGroups = new Set(MASCOT_SHOWCASE_GROUPS.map((g) => g.id));
  for (const item of MASCOT_SHOWCASE_CATALOG) {
    assert.ok(validGroups.has(item.group), `invalid group for ${item.id}: ${item.group}`);
    assert.ok(item.labelZh.trim().length > 0, `missing labelZh for ${item.id}`);
    assert.ok(item.labelEn.trim().length > 0, `missing labelEn for ${item.id}`);
  }

  // Required showcase clips (Marketing_A~D, Rotation_B, Logo_A~B)
  for (const showcaseState of ['showcase', 'turntable', 'logo']) {
    const item = MASCOT_SHOWCASE_CATALOG.find((e) => e.id === showcaseState);
    assert.ok(item && item.group === 'showcase', `expected showcase entry for ${showcaseState}`);
  }

  // All 13 procedural morphs must be present in the 'work' group
  const all13MorphStates = [
    'thinking', // dots
    'waiting', // orbit
    'searching', // radar
    'progress', // progress
    'spawning', // gather
    'dictating', // wave
    'sending', // send
    'receiving', // receive
    'uploading', // dock
    'bouncing', // ball
    'writing', // pencil
    'alerting', // bang
    'powering-down', // standby
  ];
  for (const morphState of all13MorphStates) {
    const item = MASCOT_SHOWCASE_CATALOG.find((e) => e.id === morphState);
    assert.ok(item && item.group === 'work', `expected work entry covering morph state ${morphState}`);

    // Confirm each of the 13 morphs renders a valid SVG and hides eyes once morphed (amount >= 0.5)
    const svg = renderGrokMascotFrameSvg({
      id: `morph13_${morphState}`,
      body: 'cloud',
      inkColor: '#2B70F6',
      eyeColor: '#FAF8F5',
      state: morphState,
      advanceSeconds: 0.6,
      size: 64,
      seed: 7,
    });
    assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'), `invalid SVG wrapper for morph=${morphState}`);
    assert.ok(!/NaN|Infinity|undefined/.test(svg), `invalid coordinate token for morph=${morphState}`);
    assert.ok(!svg.includes('fill="#FAF8F5"'), `eyes should hide once morphed for state=${morphState}`);
  }

  // Every catalog entry + key lifecycle/ambient states renders cleanly with zero NaN/Infinity
  const extraStates = [
    'idle',
    'listening',
    'streaming',
    'reading',
    'working',
    'blocked',
    'finished',
    'proud',
    'curious',
    'sad',
    'bored',
    'humming',
    'notifying',
    'dragging',
    'loading',
    'orbit',
    'radar',
  ];
  const allStatesToRender = [...new Set([...ids, ...extraStates])];
  for (const state of allStatesToRender) {
    const svg = renderGrokMascotFrameSvg({
      id: `render_${state}`,
      body: 'cloud',
      inkColor: '#2B70F6',
      eyeColor: '#FAF8F5',
      state,
      advanceSeconds: 0.35,
      size: 64,
      seed: 7,
    });
    assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'), `invalid SVG for state=${state}`);
    assert.ok(svg.includes('fill="#2B70F6"'), `missing ink fill for state=${state}`);
    assert.ok(!/NaN|Infinity|undefined/.test(svg), `invalid SVG token for state=${state}`);
  }
});
