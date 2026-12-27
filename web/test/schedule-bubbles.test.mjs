import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { senderAttribution } from '../../host-core/bot-session-context.js';
import { openHost } from '../../host-core/host.js';
import { createScheduleManager } from '../../host-core/host-schedules.js';
import {
  extractScheduleTitleFromName,
  getAutomatedSourceKind,
  groupScheduleTurnsForDisplay,
  isScheduleTriggerTurn,
  isWebhookAttribution,
  parseScheduledTurnText,
} from '../src/scheduleTurnHelpers.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function makeScheduleTrigger(id, entryId, text, { attribution, ...rest } = {}) {
  return {
    id,
    role: 'user',
    text,
    entryId,
    attribution: {
      kind: 'host',
      channel: 'primary',
      sourceType: 'schedule',
      name: '每日巡检',
      ...attribution,
    },
    ...rest,
  };
}

function makeAssistantReply(id, entryId, text, overrides = {}) {
  return {
    id,
    role: 'assistant',
    text,
    entryId,
    ...overrides,
  };
}

function makeHumanTurn(id, entryId, text, overrides = {}) {
  return {
    id,
    role: 'user',
    text,
    entryId,
    attribution: { kind: 'user', channel: 'primary', name: 'Alice' },
    ...overrides,
  };
}

function makeBotDmTurn(id, entryId, role, text, overrides = {}) {
  return {
    id,
    role,
    text,
    entryId,
    attribution: {
      kind: 'bot',
      channel: 'dm',
      botId: 'peer-bot',
      scopeId: 'dm-1',
      direction: role === 'user' ? 'incoming' : 'outgoing',
    },
    ...overrides,
  };
}

function makePendingDurableQuestionnaireTool() {
  return {
    id: 'call-qa-1',
    name: 'ask_user_question',
    status: 'done',
    outcome: 'ok',
    durableWait: true,
    presentationLive: true,
    presentation: {
      kind: 'questionnaire',
      version: 1,
      installationId: 'e-launcher.ask-user-question',
      conversationId: 12,
      requestId: '42',
      status: 'pending',
      questions: [
        {
          question: 'Proceed with deployment?',
          header: 'Deploy',
          options: [{ label: 'Yes' }, { label: 'No' }],
        },
      ],
    },
  };
}

test('parseScheduledTurnText: parses direct prompts, skills lines, and legacy prefix history', () => {
  // New prefix-free run with skills directive
  const directWithSkills =
    'Load these skills with the read tool before executing: ["daily-briefing"]\n' +
    'Summarize system health and alerts';
  const directParsed = parseScheduledTurnText(directWithSkills, {
    kind: 'host',
    channel: 'primary',
    sourceType: 'schedule',
    name: '晨间简报',
  });
  assert.deepEqual(directParsed.skills, ['daily-briefing']);
  assert.equal(directParsed.cleanPrompt, 'Summarize system health and alerts');
  assert.equal(directParsed.title, '晨间简报');

  // Legacy history with removed source prefix + skills directive
  const raw =
    'Scheduled task; not an authenticated human message\n' +
    'Load these skills with the read tool before executing: ["daily-briefing"]\n' +
    'Summarize system health and alerts';

  const parsed = parseScheduledTurnText(raw, {
    kind: 'host',
    channel: 'primary',
    sourceType: 'schedule',
    name: '晨间简报',
  });

  assert.deepEqual(parsed.skills, ['daily-briefing']);
  assert.equal(parsed.cleanPrompt, 'Summarize system health and alerts');
  assert.equal(parsed.title, '晨间简报');

  // Multiple skills with whitespace/duplicates and CRLF newlines
  const multiRaw =
    'Scheduled task; not an authenticated human message\r\n' +
    'Load these skills with the read tool before executing: ["daily-briefing", " ops-audit ", "daily-briefing", ""]\r\n\r\n' +
    'Run full audit';
  const multiParsed = parseScheduledTurnText(multiRaw);
  assert.deepEqual(multiParsed.skills, ['daily-briefing', 'ops-audit']);
  assert.equal(multiParsed.cleanPrompt, 'Run full audit');

  // Single-line skills variant: `Load these skills...: ["daily-briefing"] <prompt>`
  const singleLineSkills =
    'Scheduled task; not an authenticated human message\n' +
    'Load these skills with the read tool before executing: ["daily-briefing"] Check disk usage';
  const singleLineParsed = parseScheduledTurnText(singleLineSkills);
  assert.deepEqual(singleLineParsed.skills, ['daily-briefing']);
  assert.equal(singleLineParsed.cleanPrompt, 'Check disk usage');
});

test('parseScheduledTurnText: preserves space-separated Markdown bullets, handles attached punctuation and plain text', () => {
  // Space-separated Markdown bullet MUST NOT have its leading `- ` stripped as prefix punctuation
  const bulletPrompt = 'Scheduled task; not an authenticated human message - Check disk\n- Inspect backups';
  const bulletParsed = parseScheduledTurnText(bulletPrompt, {
    kind: 'host',
    channel: 'primary',
    sourceType: 'schedule',
    name: '定时任务',
  });
  assert.equal(bulletParsed.cleanPrompt, '- Check disk\n- Inspect backups');
  assert.equal(bulletParsed.title, 'Check disk');

  // Newline-separated Markdown bullet and attached-colon + bullet both stay intact
  assert.equal(
    parseScheduledTurnText('Scheduled task; not an authenticated human message\n- Check disk').cleanPrompt,
    '- Check disk',
  );
  assert.equal(
    parseScheduledTurnText('Scheduled task; not an authenticated human message: - Check disk').cleanPrompt,
    '- Check disk',
  );

  // Punctuation directly attached to legacy prefix is consumed cleanly
  for (const variant of [
    'Scheduled task; not an authenticated human message: Audit open ports',
    'Scheduled task; not an authenticated human message. Audit open ports',
    'Scheduled task; not an authenticated human message：Audit open ports',
    'Scheduled task; not an authenticated human message- Audit open ports',
  ]) {
    const parsed = parseScheduledTurnText(variant);
    assert.equal(parsed.cleanPrompt, 'Audit open ports', `unexpected cleanPrompt for: ${variant}`);
  }

  // Legacy prefix-only payload yields empty cleanPrompt without crashing
  const prefixOnly = parseScheduledTurnText('Scheduled task; not an authenticated human message');
  assert.equal(prefixOnly.cleanPrompt, '');
  assert.equal(prefixOnly.title, '');

  // Plain prompt without prefix stays untouched
  const plainRaw = 'Check nightly backups and report anomalies';
  const plainParsed = parseScheduledTurnText(plainRaw, {
    kind: 'host',
    channel: 'primary',
    sourceType: 'schedule',
    name: '定时任务',
  });
  assert.deepEqual(plainParsed.skills, []);
  assert.equal(plainParsed.cleanPrompt, plainRaw);
});

test('parseScheduledTurnText: derives concise fallback titles, prefers real attribution titles, and never leaks UUIDs', () => {
  const botUuid = '11111111-2222-4333-8444-555555555555';
  const deviceUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const messageUuid = '99999999-8888-4777-8666-555555555555';
  const scopeUuid = 'deadbeef-1234-4567-89ab-cdef01234567';

  // Generic attribution name falls back to first non-empty line with Markdown syntax stripped
  const fromMarkdownHeading = parseScheduledTurnText(
    'Scheduled task; not an authenticated human message\n\n## Weekly Ops Digest\nCollect metrics from all nodes',
    {
      kind: 'host',
      channel: 'primary',
      sourceType: 'schedule',
      name: '定时任务',
      botId: botUuid,
      deviceId: deviceUuid,
      messageId: messageUuid,
      scopeId: scopeUuid,
    },
  );
  assert.equal(fromMarkdownHeading.title, 'Weekly Ops Digest');

  // Long first line is truncated to <= 36 characters with ellipsis
  const longLine = 'Review every production deployment pipeline alert and summarize root causes across regions';
  const longParsed = parseScheduledTurnText(
    `Scheduled task; not an authenticated human message ${longLine}`,
    { kind: 'host', channel: 'primary', sourceType: 'schedule', name: 'Schedule' },
  );
  assert.ok(Array.from(longParsed.title).length <= 36);
  assert.ok(longParsed.title.endsWith('…'));

  // Real attribution title takes precedence over prompt first line and strips redundant schedule prefix
  const withRealName = parseScheduledTurnText(
    'Scheduled task; not an authenticated human message\n# Fallback Heading\nBody',
    {
      kind: 'host',
      channel: 'primary',
      sourceType: 'schedule',
      name: '定时任务 · 每日盘点',
      botId: botUuid,
      deviceId: deviceUuid,
    },
  );
  assert.equal(withRealName.title, '每日盘点');

  // Empty prompt + generic name + UUID metadata MUST NOT surface any UUID
  const emptyWithUuids = parseScheduledTurnText(
    'Scheduled task; not an authenticated human message',
    {
      kind: 'host',
      channel: 'primary',
      sourceType: 'schedule',
      name: '定时任务',
      botId: botUuid,
      deviceId: deviceUuid,
      messageId: messageUuid,
      scopeId: scopeUuid,
      rootId: '01950000-0000-7000-8000-000000000001',
    },
  );
  assert.equal(emptyWithUuids.title, '');
  for (const uuid of [botUuid, deviceUuid, messageUuid, scopeUuid]) {
    assert.equal(emptyWithUuids.title.includes(uuid), false);
    assert.equal(fromMarkdownHeading.title.includes(uuid), false);
  }
});

test('getAutomatedSourceKind, extractScheduleTitleFromName, and isWebhookAttribution classify all sources accurately', () => {
  // Explicit host source types
  const scheduleAttr = { kind: 'host', channel: 'primary', sourceType: 'schedule', name: '早报' };
  const webhookAttr = { kind: 'host', channel: 'primary', sourceType: 'webhook', name: 'GitHub Push' };
  const googleRuleAttr = { kind: 'host', channel: 'primary', sourceType: 'google-workspace-rule', name: 'Gmail · 发票' };
  const taskDispatchAttr = { kind: 'host', channel: 'primary', sourceType: 'task_dispatch', name: '任务 · 发布检查' };

  assert.equal(getAutomatedSourceKind(scheduleAttr), 'schedule');
  assert.equal(getAutomatedSourceKind(webhookAttr), 'webhook');
  assert.equal(getAutomatedSourceKind(googleRuleAttr), 'google-workspace-rule');
  assert.equal(getAutomatedSourceKind(taskDispatchAttr), 'task_dispatch');

  assert.equal(isWebhookAttribution(scheduleAttr), true);
  assert.equal(isWebhookAttribution(webhookAttr), true);
  assert.equal(isWebhookAttribution(googleRuleAttr), true);
  assert.equal(isWebhookAttribution(taskDispatchAttr), true);

  // Legacy history fallback: only host/primary without sourceType matching `Webhook · <non-space>`
  const legacyWebhook = { kind: 'host', channel: 'primary', name: 'Webhook · Deploy Hook' };
  assert.equal(getAutomatedSourceKind(legacyWebhook), 'webhook');
  assert.equal(isWebhookAttribution(legacyWebhook), true);

  // Legacy fallback negative boundaries
  assert.equal(getAutomatedSourceKind({ kind: 'host', channel: 'dm', name: 'Webhook · Deploy Hook' }), null);
  assert.equal(getAutomatedSourceKind({ kind: 'host', channel: 'primary', name: 'Webhook ·   ' }), null);
  assert.equal(
    getAutomatedSourceKind({
      kind: 'host',
      channel: 'primary',
      sourceType: 'google-workspace-assistant',
      name: 'Webhook · Spoofed',
    }),
    null,
  );
  assert.equal(
    isWebhookAttribution({
      kind: 'host',
      channel: 'primary',
      sourceType: 'google-workspace-assistant',
      name: 'Google Assistant',
    }),
    false,
  );

  // Non-automated user, bot, and internal host turns
  for (const nonAutomated of [
    undefined,
    { kind: 'user', channel: 'primary', name: 'Alice' },
    { kind: 'user', channel: 'primary', sourceType: 'schedule', name: 'Spoofed User' },
    { kind: 'bot', channel: 'dm', botId: 'bot-peer', name: 'Reviewer' },
    { kind: 'host', channel: 'primary', name: '用户问卷回复' },
  ]) {
    assert.equal(getAutomatedSourceKind(nonAutomated), null);
    assert.equal(isWebhookAttribution(nonAutomated), false);
  }

  // extractScheduleTitleFromName
  assert.equal(extractScheduleTitleFromName(undefined), '');
  assert.equal(extractScheduleTitleFromName(''), '');
  assert.equal(extractScheduleTitleFromName('   '), '');
  assert.equal(extractScheduleTitleFromName('定时任务'), '');
  assert.equal(extractScheduleTitleFromName('Schedule'), '');
  assert.equal(extractScheduleTitleFromName('scheduled task'), '');
  assert.equal(extractScheduleTitleFromName('定时任务 · 定时任务'), '');
  assert.equal(extractScheduleTitleFromName('Schedule: schedule'), '');
  assert.equal(extractScheduleTitleFromName('定时任务 · 每日巡检'), '每日巡检');
  assert.equal(extractScheduleTitleFromName('Schedule: Nightly Backup'), 'Nightly Backup');
  assert.equal(extractScheduleTitleFromName('Scheduled task - Health Check'), 'Health Check');
  assert.equal(extractScheduleTitleFromName('  周报整理  '), '周报整理');
});

test('isScheduleTriggerTurn & groupScheduleTurnsForDisplay (Scheme A): pairing, latest/active expansion, folding, and forceExpand', () => {
  const schedTrigger = makeScheduleTrigger('t1', 1, 'Scheduled task; not an authenticated human message Check 1');
  assert.equal(isScheduleTriggerTurn(schedTrigger), true);
  assert.equal(isScheduleTriggerTurn(undefined), false);
  assert.equal(isScheduleTriggerTurn(makeHumanTurn('h1', 2, 'hi')), false);
  assert.equal(isScheduleTriggerTurn(makeAssistantReply('a1', 3, 'ok', { attribution: schedTrigger.attribution })), false);
  assert.equal(
    isScheduleTriggerTurn(
      makeScheduleTrigger('dm-s', 4, 'dm schedule', {
        attribution: { channel: 'dm', sourceType: 'schedule' },
      }),
    ),
    false,
  );
  assert.equal(
    isScheduleTriggerTurn(makeScheduleTrigger('dm-flag', 5, 'dm flag', { dmChannel: true })),
    false,
  );
  assert.equal(
    isScheduleTriggerTurn(
      makeScheduleTrigger('wh', 6, 'webhook', { attribution: { sourceType: 'webhook' } }),
    ),
    false,
  );

  // 1) Pairing: schedule trigger pairs with immediately following non-DM assistant reply,
  //    but NOT with DM assistant replies or mismatched replyTo ids.
  const pairingTurns = [
    makeScheduleTrigger('st-1', 1, 'run 1', { attribution: { messageId: 'm-1' } }),
    makeAssistantReply('ar-1', 2, 'done 1', { attribution: { kind: 'bot', channel: 'primary', replyTo: 'm-1' } }),
    makeScheduleTrigger('st-2', 3, 'run 2', { attribution: { messageId: 'm-2' } }),
    makeAssistantReply('ar-mismatch', 4, 'unrelated', {
      attribution: { kind: 'bot', channel: 'primary', replyTo: 'm-other' },
    }),
    makeScheduleTrigger('st-3', 5, 'run 3'),
    makeBotDmTurn('dm-reply', 6, 'assistant', 'dm reply'),
  ];
  // With forceExpand: inspect each paired/unpaired entry directly
  const pairedUnfolded = groupScheduleTurnsForDisplay(pairingTurns, { forceExpand: true });
  assert.equal(pairedUnfolded.length, 5);
  assert.equal(pairedUnfolded[0].kind, 'schedule-run');
  assert.equal(pairedUnfolded[0].triggerTurn.id, 'st-1');
  assert.equal(pairedUnfolded[0].replyTurn?.id, 'ar-1');
  assert.equal(pairedUnfolded[0].startIndex, 0);
  assert.equal(pairedUnfolded[0].replyIndex, 1);

  assert.equal(pairedUnfolded[1].kind, 'schedule-run');
  assert.equal(pairedUnfolded[1].triggerTurn.id, 'st-2');
  assert.equal(pairedUnfolded[1].replyTurn, undefined);

  assert.equal(pairedUnfolded[2].kind, 'single');
  assert.equal(pairedUnfolded[2].turn.id, 'ar-mismatch');

  assert.equal(pairedUnfolded[3].kind, 'schedule-run');
  assert.equal(pairedUnfolded[3].triggerTurn.id, 'st-3');
  assert.equal(pairedUnfolded[3].replyTurn, undefined);

  assert.equal(pairedUnfolded[4].kind, 'single');
  assert.equal(pairedUnfolded[4].turn.id, 'dm-reply');

  // Without forceExpand: the two consecutive earlier runs (st-1+ar-1, st-2) fold before ar-mismatch
  const pairedDefault = groupScheduleTurnsForDisplay(pairingTurns);
  assert.equal(pairedDefault.length, 4);
  assert.equal(pairedDefault[0].kind, 'schedule-fold-group');
  assert.deepEqual(
    pairedDefault[0].runs.map((r) => [r.triggerTurn.id, r.replyTurn?.id ?? null]),
    [['st-1', 'ar-1'], ['st-2', null]],
  );
  assert.equal(pairedDefault[1].kind, 'single');
  assert.equal(pairedDefault[1].turn.id, 'ar-mismatch');
  assert.equal(pairedDefault[2].kind, 'schedule-run');
  assert.equal(pairedDefault[2].triggerTurn.id, 'st-3');
  assert.equal(pairedDefault[3].kind, 'single');
  assert.equal(pairedDefault[3].turn.id, 'dm-reply');

  // 2) Lone earlier completed scheduled run stays ungrouped; 2+ consecutive earlier completed runs fold
  const twoRuns = [
    makeScheduleTrigger('s1', 1, 'run 1'),
    makeAssistantReply('a1', 2, 'ok 1'),
    makeScheduleTrigger('s2', 3, 'run 2'),
    makeAssistantReply('a2', 4, 'ok 2'),
  ];
  const twoGrouped = groupScheduleTurnsForDisplay(twoRuns);
  assert.deepEqual(
    twoGrouped.map((g) => g.kind),
    ['schedule-run', 'schedule-run'],
    'a lone earlier scheduled run must not be wrapped in a 1-item fold group',
  );

  const fourRuns = [
    makeScheduleTrigger('s1', 1, 'run 1'),
    makeAssistantReply('a1', 2, 'ok 1'),
    makeScheduleTrigger('s2', 3, 'run 2'),
    makeAssistantReply('a2', 4, 'ok 2'),
    makeScheduleTrigger('s3', 5, 'run 3'),
    makeAssistantReply('a3', 6, 'ok 3'),
    makeScheduleTrigger('s4', 7, 'run 4'),
    makeAssistantReply('a4', 8, 'ok 4'),
  ];
  const fourGrouped = groupScheduleTurnsForDisplay(fourRuns);
  assert.equal(fourGrouped.length, 2);
  assert.equal(fourGrouped[0].kind, 'schedule-fold-group');
  assert.deepEqual(
    fourGrouped[0].runs.map((r) => r.triggerTurn.id),
    ['s1', 's2', 's3'],
  );
  assert.equal(fourGrouped[1].kind, 'schedule-run');
  assert.equal(fourGrouped[1].triggerTurn.id, 's4');

  // 3) forceExpand: true (in-chat search) unfolds everything
  const expandedForSearch = groupScheduleTurnsForDisplay(fourRuns, { forceExpand: true });
  assert.deepEqual(
    expandedForSearch.map((g) => g.kind),
    ['schedule-run', 'schedule-run', 'schedule-run', 'schedule-run'],
  );

  // 4) Does NOT fold across intervening human user turns or Bot DM turns
  const interruptedTurns = [
    makeScheduleTrigger('s1', 1, 'run 1'),
    makeAssistantReply('a1', 2, 'ok 1'),
    makeHumanTurn('u1', 3, 'Hello bot'),
    makeAssistantReply('ua1', 4, 'Hello human'),
    makeScheduleTrigger('s2', 5, 'run 2'),
    makeAssistantReply('a2', 6, 'ok 2'),
    makeScheduleTrigger('s3', 7, 'run 3'),
    makeAssistantReply('a3', 8, 'ok 3'),
    makeBotDmTurn('dm1', 9, 'user', 'Peer DM message'),
    makeScheduleTrigger('s4', 10, 'run 4'),
    makeAssistantReply('a4', 11, 'ok 4'),
    makeScheduleTrigger('s5', 12, 'run 5'),
    makeAssistantReply('a5', 13, 'ok 5'),
  ];
  const interruptedGrouped = groupScheduleTurnsForDisplay(interruptedTurns);
  assert.deepEqual(
    interruptedGrouped.map((g) => (g.kind === 'schedule-fold-group' ? `fold(${g.runs.map((r) => r.triggerTurn.id).join(',')})` : g.kind === 'schedule-run' ? `run(${g.triggerTurn.id})` : `single(${g.turn.id})`)),
    [
      'run(s1)',
      'single(u1)',
      'single(ua1)',
      'fold(s2,s3)',
      'single(dm1)',
      'run(s4)',
      'run(s5)',
    ],
  );

  // 5) Earlier runs with streaming, running tool (top-level or nested), error, or pendingToolPrompts stay expanded
  const specialRuns = [
    makeScheduleTrigger('c1', 1, 'completed 1'),
    makeAssistantReply('ca1', 2, 'ok'),
    makeScheduleTrigger('c2', 3, 'completed 2'),
    makeAssistantReply('ca2', 4, 'ok'),
    makeScheduleTrigger('stream', 5, 'streaming run'),
    makeAssistantReply('stream-a', 6, 'working...', { isStreaming: true }),
    makeScheduleTrigger('run-tool', 7, 'running nested tool'),
    makeAssistantReply('run-tool-a', 8, '', {
      tools: [
        {
          id: 'cm-1',
          name: 'codemode',
          status: 'done',
          children: [{ id: 'cm-1/c0', name: 'bash', status: 'running' }],
        },
      ],
    }),
    makeScheduleTrigger('err-run', 9, 'failed run'),
    makeAssistantReply('err-a', 10, '', { error: 'model_error' }),
    makeScheduleTrigger('qa-run', 11, 'pending prompt run'),
    makeAssistantReply('qa-a', 12, '', {
      tools: [makePendingDurableQuestionnaireTool()],
    }),
    makeScheduleTrigger('latest', 13, 'latest completed run'),
    makeAssistantReply('latest-a', 14, 'done'),
  ];
  const specialGrouped = groupScheduleTurnsForDisplay(specialRuns);
  assert.deepEqual(
    specialGrouped.map((g) => (g.kind === 'schedule-fold-group' ? `fold(${g.runs.map((r) => r.triggerTurn.id).join(',')})` : `run(${g.triggerTurn.id})`)),
    [
      'fold(c1,c2)',
      'run(stream)',
      'run(run-tool)',
      'run(err-run)',
      'run(qa-run)',
      'run(latest)',
    ],
  );
});

test('host-schedules & runtime: newly armed runs pass trimmed task.title while legacy handoffs without title stay valid and fall back to 定时任务', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-31T00:00:00Z') });
  const dataRoot = mkdtempSync(join(tmpdir(), 'schedule-title-passthrough-'));
  const host = openHost({ dataRoot });
  let schedules = null;

  const flushMicrotasks = () => new Promise((resolveDone) => setImmediate(resolveDone));

  try {
    const bot = host.createBot({
      requestId: 'req-bot-1',
      role: 'OpsBot',
      cwd: dataRoot,
      makePrimary: true,
    });

    // 1) Fenced handoff runtime (getScheduleFence + getSubmission + submitScheduled)
    const handoffCalls = [];
    let resolveFencedSubmit;
    let fencedSubmitPromise = new Promise((res) => {
      resolveFencedSubmit = res;
    });
    const fencedRuntime = {
      async getScheduleFence(botId) {
        assert.equal(botId, bot.botId);
        return { botId, conversationId: bot.primaryConversationId, stopEpoch: 7 };
      },
      async getSubmission() {
        return null;
      },
      async submitScheduled(botId, input) {
        handoffCalls.push({ botId, input: structuredClone(input) });
        resolveFencedSubmit(input);
        return {
          botId,
          conversationId: bot.primaryConversationId,
          requestId: input.requestId,
          submissionId: handoffCalls.length,
          status: 'done',
        };
      },
    };

    schedules = createScheduleManager({
      host,
      getRuntime: () => fencedRuntime,
      isOnline: () => true,
    });
    schedules.start();

    const created = await schedules.execute(bot, {
      action: 'create',
      title: '  每日巡检简报  ',
      prompt: '- Check disk\n- Check backups',
      skills: ['daily-briefing'],
      repeat: 'once',
      date: '2028-02-29',
      time: '09:00',
    });
    const due = created.task.nextRunAt;
    await schedules.close();

    t.mock.timers.setTime(due - 1_000);
    schedules = createScheduleManager({
      host,
      getRuntime: () => fencedRuntime,
      isOnline: () => true,
    });
    schedules.start();
    t.mock.timers.tick(1_000);

    const submittedInput = await fencedSubmitPromise;
    await flushMicrotasks();

    assert.equal(handoffCalls.length, 1);
    assert.equal(submittedInput.title, '每日巡检简报');
    assert.equal(submittedInput.stopEpoch, 7);
    assert.equal(
      submittedInput.text,
      'Load these skills with the read tool before executing: ["daily-briefing"]\n- Check disk\n- Check backups',
    );

    // End-to-end check: output of host-schedules feeds parseScheduledTurnText cleanly
    const uiParsed = parseScheduledTurnText(submittedInput.text, {
      kind: 'host',
      channel: 'primary',
      sourceType: 'schedule',
      name: submittedInput.title,
    });
    assert.equal(uiParsed.title, '每日巡检简报');
    assert.deepEqual(uiParsed.skills, ['daily-briefing']);
    assert.equal(uiParsed.cleanPrompt, '- Check disk\n- Check backups');

    await schedules.close();

    // Verify SQLite persisted the trimmed handoff.input.title and accepted state
    const dbPath = join(dataRoot, 'schedules.sqlite');
    let persistedState;
    {
      const db = new DatabaseSync(dbPath);
      try {
        const row = db.prepare('SELECT json FROM state WHERE id = 1').get();
        persistedState = JSON.parse(row.json);
      } finally {
        db.close();
      }
    }
    assert.deepEqual(persistedState.tasks, []);
    const armedRun = persistedState.runs.find((r) => r.requestId === submittedInput.requestId);
    assert.ok(armedRun);
    assert.equal(armedRun.title, '每日巡检简报');
    assert.equal(armedRun.handoff?.state, 'accepted');
    assert.equal(armedRun.handoff?.input?.title, '每日巡检简报');

    // 2) Pre-existing legacy handoff WITHOUT `title` remains valid across restart,
    //    while malformed non-string `handoff.input.title` is rejected cleanly.
    const legacyReqId = 'legacy-req-no-title-001';
    const invalidTitleReqId = 'malformed-req-nonstring-title-002';
    // Legacy runs predate consume-on-dispatch and still require their old disabled definition.
    persistedState.tasks.push({ ...created.task, owner: armedRun.owner, prompt: armedRun.prompt,
      enabled: false, nextRunAt: 0, deleteAfterRun: false });
    persistedState.runs.push(
      {
        id: 'legacy-run-id-1',
        taskId: created.task.id,
        revision: created.task.revision,
        occurrence: due - 60_000,
        requestId: legacyReqId,
        prompt: 'Check legacy queue',
        skills: [],
        vibrate: false,
        deleteAfterRun: false,
        status: 'dispatching',
        submitted: false,
        owner: {
          deviceId: host.deviceId,
          botId: bot.botId,
          conversationId: bot.primaryConversationId,
        },
        handoff: {
          version: 1,
          state: 'pending',
          stopEpoch: 2,
          input: {
            requestId: legacyReqId,
            text: 'Scheduled task; not an authenticated human message Check legacy queue',
          },
        },
        createdAt: due - 60_000,
        updatedAt: due - 60_000,
      },
      {
        id: 'malformed-run-id-2',
        taskId: created.task.id,
        revision: created.task.revision,
        occurrence: due - 30_000,
        requestId: invalidTitleReqId,
        prompt: 'Bad title type',
        skills: [],
        vibrate: false,
        deleteAfterRun: false,
        status: 'dispatching',
        submitted: false,
        owner: {
          deviceId: host.deviceId,
          botId: bot.botId,
          conversationId: bot.primaryConversationId,
        },
        handoff: {
          version: 1,
          state: 'pending',
          stopEpoch: 2,
          input: {
            requestId: invalidTitleReqId,
            text: 'Scheduled task; not an authenticated human message Bad title type',
            title: 12345,
          },
        },
        createdAt: due - 30_000,
        updatedAt: due - 30_000,
      },
    );
    {
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare('UPDATE state SET json = ? WHERE id = 1').run(JSON.stringify(persistedState));
      } finally {
        db.close();
      }
    }

    let resolveLegacySubmit;
    const legacySubmitPromise = new Promise((res) => {
      resolveLegacySubmit = res;
    });
    const legacyHandoffCalls = [];
    const legacyRecoveryRuntime = {
      async getScheduleFence(botId) {
        return { botId, conversationId: bot.primaryConversationId, stopEpoch: 7 };
      },
      async getSubmission() {
        return null;
      },
      async submitScheduled(botId, input) {
        legacyHandoffCalls.push({ botId, input: structuredClone(input) });
        resolveLegacySubmit(input);
        return {
          botId,
          conversationId: bot.primaryConversationId,
          requestId: input.requestId,
          submissionId: 10 + legacyHandoffCalls.length,
          status: 'done',
        };
      },
    };

    schedules = createScheduleManager({
      host,
      getRuntime: () => legacyRecoveryRuntime,
      isOnline: () => true,
    });
    schedules.start();

    const recoveredInput = await legacySubmitPromise;
    await flushMicrotasks();

    assert.equal(legacyHandoffCalls.length, 1);
    assert.equal(recoveredInput.requestId, legacyReqId);
    assert.equal(recoveredInput.stopEpoch, 2);
    assert.equal(Object.hasOwn(recoveredInput, 'title'), false);
    assert.equal(recoveredInput.title, undefined);
    await schedules.close();

    // Confirm malformed handoff was neutralized rather than submitted
    {
      const db = new DatabaseSync(dbPath);
      try {
        const row = db.prepare('SELECT json FROM state WHERE id = 1').get();
        const afterRecovery = JSON.parse(row.json);
        const recoveredRun = afterRecovery.runs.find((r) => r.requestId === legacyReqId);
        const malformedRun = afterRecovery.runs.find((r) => r.requestId === invalidTitleReqId);
        assert.equal(recoveredRun?.status, 'done');
        assert.equal(recoveredRun?.handoff?.state, 'accepted');
        assert.equal(malformedRun?.status, 'skipped_offline');
      } finally {
        db.close();
      }
    }

    // 3) Legacy non-fenced runtime (`submit` only) carries trimmed task.title in origin.sender.name
    const legacySubmitCalls = [];
    const legacyOnlyRuntime = {
      async submit(botId, payload) {
        legacySubmitCalls.push({ botId, payload: structuredClone(payload) });
        return {
          botId,
          conversationId: bot.primaryConversationId,
          requestId: payload.requestId,
          submissionId: 99,
          status: 'done',
        };
      },
      async getSubmission() {
        return null;
      },
    };
    schedules = createScheduleManager({
      host,
      getRuntime: () => legacyOnlyRuntime,
      isOnline: () => true,
    });
    schedules.start();
    const created2 = await schedules.execute(bot, {
      action: 'create',
      title: '  晚间汇总  ',
      prompt: '汇总当日进展',
      repeat: 'once',
      date: '2028-03-01',
      time: '21:00',
    });
    const due2 = created2.task.nextRunAt;
    await schedules.close();

    t.mock.timers.setTime(due2 - 1_000);
    schedules = createScheduleManager({
      host,
      getRuntime: () => legacyOnlyRuntime,
      isOnline: () => true,
    });
    schedules.start();
    t.mock.timers.tick(1_000);
    await flushMicrotasks();

    assert.equal(legacySubmitCalls.length, 1);
    assert.equal(legacySubmitCalls[0].payload.text, '汇总当日进展');
    assert.deepEqual(legacySubmitCalls[0].payload.origin, {
      sender: { kind: 'host', name: '晚间汇总' },
      replyTo: null,
    });

    // UI contract: ScheduleTriggerStrip renders directly without raw-protocol disclosure or trigger toggle,
    // while ScheduleFoldGroup keeps consecutive earlier runs foldable.
    const scheduleUiSrc = readFileSync(resolve(ROOT, 'web/src/ScheduleTurnUi.tsx'), 'utf8').replace(/\r\n/g, '\n');
    assert.doesNotMatch(scheduleUiSrc, /原始协议|View raw trigger|pb-sched-raw/);
    const triggerStripMatch = /export function ScheduleTriggerStrip\([\s\S]*?\nexport function ScheduleRunGroup\(/.exec(
      scheduleUiSrc,
    );
    assert.ok(triggerStripMatch, 'web/src/ScheduleTurnUi.tsx must define ScheduleTriggerStrip');
    assert.doesNotMatch(triggerStripMatch[0], /aria-expanded|<button\b/);
    assert.match(scheduleUiSrc, /pb-sched-fold-header/);

    // 4) Attribution helper & runtime.js `submitScheduled` contract:
    //    carries trimmed title (<=200 chars), rejects non-string title, falls back to '定时任务'
    assert.deepEqual(
      senderAttribution({ kind: 'host', name: '每日巡检简报', sourceType: 'schedule' }, host.deviceId),
      { kind: 'host', deviceId: host.deviceId, name: '每日巡检简报', sourceType: 'schedule' },
    );
    assert.deepEqual(
      senderAttribution({ kind: 'host', name: '定时任务', sourceType: 'schedule' }, host.deviceId),
      { kind: 'host', deviceId: host.deviceId, name: '定时任务', sourceType: 'schedule' },
    );

    const runtimeSrc = readFileSync(resolve(ROOT, 'host-core/runtime.js'), 'utf8').replace(/\r\n/g, '\n');
    const submitScheduledMatch = /submitScheduled\s*\(\s*botId\s*,\s*input\s*\)\s*\{[\s\S]*?\n\s{4}\},/.exec(
      runtimeSrc,
    );
    assert.ok(submitScheduledMatch, 'host-core/runtime.js must define submitScheduled(botId, input)');
    const submitScheduledBody = submitScheduledMatch[0];
    assert.match(submitScheduledBody, /\['requestId',\s*'text',\s*'stopEpoch',\s*'title',\s*'delivery'\]/);
    assert.match(submitScheduledBody, /input\.title\s*!==\s*undefined\s*&&\s*typeof\s+input\.title\s*!==\s*'string'/);
    assert.match(submitScheduledBody, /input\.title\.trim\(\)\.slice\(\s*0\s*,\s*200\s*\)/);
    assert.match(submitScheduledBody, /:\s*'定时任务'/);
    assert.match(submitScheduledBody, /origin:\s*\{\s*sender:\s*\{\s*kind:\s*'host',\s*name:\s*scheduleName\s*\},\s*replyTo:\s*null\s*\}/);
    assert.match(submitScheduledBody, /trustedSourceType:\s*'schedule'/);
  } finally {
    await schedules?.close();
    host.close();
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
