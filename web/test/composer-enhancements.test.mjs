import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  TEXT_PILL_MAX_CHARS,
  TEXT_PILL_MAX_LINES,
  countTextLines,
  createPastedTextAttachment,
  safeBacktickFence,
  serializeMessageWithTextAttachments,
  shouldConvertPasteToTextPill,
} from '../src/composer-enhancements/textAttachmentHelpers.ts';
import {
  CONTEXT_USAGE_ATTENTION_RATIO,
  CONTEXT_USAGE_DANGER_RATIO,
  deriveContextMetrics,
  fallbackBreakdownLabel,
  formatCompactTokens,
  resolveContextUsageTone,
} from '../src/composer-enhancements/contextUsageHelpers.ts';
import {
  SLASH_COMMANDS,
  UI_SLASH_COMMANDS,
  buildUnifiedSlashCatalog,
  matchUnifiedSlashItems,
  parseSlashCommand,
  parseUiSlashCommand,
  slashMatches,
} from '../src/composer-enhancements/unifiedSlash.ts';
import {
  CHAT_DENSITY_STORAGE_KEY,
  readStoredChatDensity,
} from '../src/composer-enhancements/useChatDensity.ts';
import {
  getSteerModifierLabel,
  isAppleModifierPlatform,
} from '../src/composer-enhancements/useModifierSteerPreview.ts';
import {
  shouldIgnoreTypingRedirectTarget,
} from '../src/composer-enhancements/useTypingRedirect.ts';
import {
  publishBotModelConfigChange,
  subscribeBotModelConfigChange,
} from '../src/bot-settings/modelConfigSync.ts';
import { registerTopLayer } from '../src/components/ui/overlayStack.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const readRepoFile = (relPath) => readFileSync(path.join(ROOT, relPath), 'utf8');

function withGlobalProps(overrides, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
  try {
    return fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete globalThis[key];
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 1. textAttachmentHelpers.ts
// ---------------------------------------------------------------------------

test('countTextLines handles empty strings, LF, CRLF, CR, and non-string guards', () => {
  assert.equal(countTextLines(''), 0);
  assert.equal(countTextLines(null), 0);
  assert.equal(countTextLines(undefined), 0);
  assert.equal(countTextLines('single line'), 1);
  assert.equal(countTextLines('a\nb\nc'), 3);
  assert.equal(countTextLines('a\r\nb\r\nc'), 3);
  assert.equal(countTextLines('a\rb\rc'), 3);
  assert.equal(countTextLines('a\r\nb\nc\r'), 4);
  assert.equal(countTextLines('trailing\n'), 2);
});

test('shouldConvertPasteToTextPill enforces exact 420-char and 8-line boundaries', () => {
  assert.equal(TEXT_PILL_MAX_CHARS, 420);
  assert.equal(TEXT_PILL_MAX_LINES, 8);

  assert.equal(shouldConvertPasteToTextPill(''), false);
  assert.equal(shouldConvertPasteToTextPill('short snippet'), false);

  // Character threshold: 420 stays inline, 421 converts to a text pill.
  assert.equal(shouldConvertPasteToTextPill('a'.repeat(420)), false);
  assert.equal(shouldConvertPasteToTextPill('a'.repeat(421)), true);

  // Line threshold (LF & CRLF): 8 short lines stay inline, 9 lines convert.
  const eightLf = Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join('\n');
  const nineLf = Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join('\n');
  assert.ok(nineLf.length <= TEXT_PILL_MAX_CHARS);
  assert.equal(shouldConvertPasteToTextPill(eightLf), false);
  assert.equal(shouldConvertPasteToTextPill(nineLf), true);

  const eightCrlf = Array.from({ length: 8 }, () => 'row').join('\r\n');
  const nineCrlf = Array.from({ length: 9 }, () => 'row').join('\r\n');
  assert.equal(shouldConvertPasteToTextPill(eightCrlf), false);
  assert.equal(shouldConvertPasteToTextPill(nineCrlf), true);
});

test('createPastedTextAttachment computes line/char counts and normalizes index naming', () => {
  const first = createPastedTextAttachment('alpha\nbeta\ngamma', 1);
  assert.equal(first.name, 'pasted-text-1');
  assert.equal(first.lines, 3);
  assert.equal(first.chars, 16);
  assert.equal(first.content, 'alpha\nbeta\ngamma');
  assert.equal(typeof first.id, 'string');
  assert.ok(first.id.length > 0);

  const second = createPastedTextAttachment('one\r\ntwo', 2);
  assert.equal(second.name, 'pasted-text-2');
  assert.equal(second.lines, 2);
  assert.equal(second.chars, 8);
  assert.notEqual(second.id, first.id);

  assert.equal(createPastedTextAttachment('body', 3, 'clip').name, 'clip-3');
  assert.equal(createPastedTextAttachment('body', 0).name, 'pasted-text-1');
  assert.equal(createPastedTextAttachment('body', -4).name, 'pasted-text-1');
  assert.equal(createPastedTextAttachment('body', Number.NaN).name, 'pasted-text-1');
  assert.equal(createPastedTextAttachment('body', 2.9).name, 'pasted-text-2');
});

test('serializeMessageWithTextAttachments formats plain/empty/multiple pills and dynamically sizes backtick fences', () => {
  // No attachments -> original text untouched.
  assert.equal(serializeMessageWithTextAttachments('  keep untouched  ', []), '  keep untouched  ');

  const pill1 = {
    id: 'att-1',
    name: 'pasted-text-1',
    lines: 2,
    chars: 11,
    content: 'hello\nworld',
  };
  const pill2 = {
    id: 'att-2',
    name: '   ',
    lines: 0,
    chars: -1,
    content: 'foo\nbar\nbaz',
  };

  // Plain text + 1 pill trims trailing whitespace on prompt body.
  assert.equal(
    serializeMessageWithTextAttachments('Please inspect this   ', [pill1]),
    'Please inspect this\n\n[pasted-text-1 · 2 lines, 11 chars]\n```\nhello\nworld\n```',
  );

  // Empty and whitespace-only prompt + pills emit no leading blank lines.
  assert.equal(
    serializeMessageWithTextAttachments('', [pill1]),
    '[pasted-text-1 · 2 lines, 11 chars]\n```\nhello\nworld\n```',
  );
  assert.equal(
    serializeMessageWithTextAttachments('   \n\t  ', [pill1]),
    '[pasted-text-1 · 2 lines, 11 chars]\n```\nhello\nworld\n```',
  );

  // Multiple pills + fallback naming and fallback line/char calculation.
  assert.equal(
    serializeMessageWithTextAttachments('Compare both', [pill1, pill2]),
    [
      'Compare both',
      '[pasted-text-1 · 2 lines, 11 chars]\n```\nhello\nworld\n```',
      '[pasted-text-2 · 3 lines, 11 chars]\n```\nfoo\nbar\nbaz\n```',
    ].join('\n\n'),
  );

  // Dynamic backtick fence sizing prevents inner fences from closing the attachment block.
  assert.equal(safeBacktickFence('plain text'), '```');
  assert.equal(safeBacktickFence('inline `code` and ``double``'), '```');
  assert.equal(safeBacktickFence('```ts\nconst x = 1;\n```'), '````');
  assert.equal(safeBacktickFence('````md\n```js\n```\n````'), '`````');
  assert.equal(safeBacktickFence('mix ``` and ````` runs'), '``````');

  const tripleContent = 'Before\n```ts\nconsole.log(1);\n```\nAfter';
  const tripleAtt = createPastedTextAttachment(tripleContent, 1);
  assert.equal(
    serializeMessageWithTextAttachments('Fix snippet', [tripleAtt]),
    `Fix snippet\n\n[pasted-text-1 · 5 lines, ${tripleContent.length} chars]\n\`\`\`\`\n${tripleContent}\n\`\`\`\``,
  );

  const quadContent = 'Outer\n````md\n```js\n```\n````\nEnd';
  const quadAtt = createPastedTextAttachment(quadContent, 2);
  assert.equal(
    serializeMessageWithTextAttachments('', [quadAtt]),
    `[pasted-text-2 · 6 lines, ${quadContent.length} chars]\n\`\`\`\`\`\n${quadContent}\n\`\`\`\`\``,
  );
});

// ---------------------------------------------------------------------------
// 2. contextUsageHelpers.ts
// ---------------------------------------------------------------------------

test('formatCompactTokens formats small, k, M, and invalid/negative values consistently', () => {
  assert.equal(formatCompactTokens(0), '0');
  assert.equal(formatCompactTokens(-1), '0');
  assert.equal(formatCompactTokens(-50_000), '0');
  assert.equal(formatCompactTokens(Number.NaN), '0');
  assert.equal(formatCompactTokens(Number.POSITIVE_INFINITY), '0');
  assert.equal(formatCompactTokens(Number.NEGATIVE_INFINITY), '0');

  assert.equal(formatCompactTokens(1), '1');
  assert.equal(formatCompactTokens(512), '512');
  assert.equal(formatCompactTokens(999), '999');
  assert.equal(formatCompactTokens(999.6), '1k');
  assert.equal(formatCompactTokens(1000), '1k');
  assert.equal(formatCompactTokens(1500), '1.5k');
  assert.equal(formatCompactTokens(84_200), '84.2k');
  assert.equal(formatCompactTokens(100_000), '100k');
  assert.equal(formatCompactTokens(200_000), '200k');

  assert.equal(formatCompactTokens(1_000_000), '1M');
  assert.equal(formatCompactTokens(1_200_000), '1.2M');
  assert.equal(formatCompactTokens(1_250_000), '1.25M');
  assert.equal(formatCompactTokens(10_000_000), '10M');
  assert.equal(formatCompactTokens(125_400_000), '125M');
});

test('resolveContextUsageTone and deriveContextMetrics enforce <70% normal, >=70% attention, >=85% danger, and zero-window safety', () => {
  assert.equal(CONTEXT_USAGE_ATTENTION_RATIO, 0.7);
  assert.equal(CONTEXT_USAGE_DANGER_RATIO, 0.85);

  assert.equal(resolveContextUsageTone(null), 'unavailable');
  assert.equal(resolveContextUsageTone(Number.NaN), 'unavailable');
  assert.equal(resolveContextUsageTone(-0.05), 'unavailable');
  assert.equal(resolveContextUsageTone(Number.POSITIVE_INFINITY), 'unavailable');
  assert.equal(resolveContextUsageTone(0), 'normal');
  assert.equal(resolveContextUsageTone(0.699), 'normal');
  assert.equal(resolveContextUsageTone(0.7), 'attention');
  assert.equal(resolveContextUsageTone(0.849), 'attention');
  assert.equal(resolveContextUsageTone(0.85), 'danger');
  assert.equal(resolveContextUsageTone(1.2), 'danger');

  // Missing or empty status DTOs stay unavailable without throwing.
  for (const empty of [null, undefined, { status: null, prepared: null, blocks: [] }]) {
    const metrics = deriveContextMetrics(empty);
    assert.equal(metrics.available, false);
    assert.equal(metrics.used, null);
    assert.equal(metrics.limit, null);
    assert.equal(metrics.ratio, null);
    assert.equal(metrics.percent, null);
    assert.equal(metrics.tone, 'unavailable');
    assert.deepEqual(metrics.breakdown, []);
    assert.equal(metrics.hasCompression, false);
  }

  const makeStatus = (tokenCount, modelContextLimit, extraReport = {}, extraTop = {}) => ({
    botId: 'bot-1',
    conversationId: 'conv-1',
    kernelVersion: '1',
    status: {
      contextUsage: Number.NaN,
      tokenCount,
      modelContextLimit,
      activeBlocks: 0,
      totalBlocks: 0,
      tokensCompressed: 0,
      breakdown: {},
      ...extraReport,
    },
    blocks: [],
    messageRefs: { byRaw: {}, byRef: {} },
    prepared: null,
    ...extraTop,
  });

  // Thresholds at 69%, 70%, 84%, 85%, and >100%.
  const normal = deriveContextMetrics(makeStatus(69_000, 100_000));
  assert.equal(normal.available, true);
  assert.equal(normal.percent, 69);
  assert.equal(normal.tone, 'normal');

  const warnEdge = deriveContextMetrics(makeStatus(70_000, 100_000));
  assert.equal(warnEdge.percent, 70);
  assert.equal(warnEdge.tone, 'attention');

  const warnHigh = deriveContextMetrics(makeStatus(84_000, 100_000));
  assert.equal(warnHigh.percent, 84);
  assert.equal(warnHigh.tone, 'attention');

  const dangerEdge = deriveContextMetrics(makeStatus(85_000, 100_000));
  assert.equal(dangerEdge.percent, 85);
  assert.equal(dangerEdge.tone, 'danger');

  const overWindow = deriveContextMetrics(makeStatus(110_000, 100_000));
  assert.equal(overWindow.percent, 110);
  assert.equal(overWindow.tone, 'danger');

  // Zero/missing window never divides by zero.
  const zeroWindow = deriveContextMetrics(makeStatus(5_000, 0));
  assert.equal(zeroWindow.available, false);
  assert.equal(zeroWindow.used, 5_000);
  assert.equal(zeroWindow.limit, null);
  assert.equal(zeroWindow.ratio, null);
  assert.equal(zeroWindow.percent, null);
  assert.equal(zeroWindow.tone, 'unavailable');

  // Zero window still honors valid contextUsage fraction (<=1) or percentage (>1).
  const fractionFallback = deriveContextMetrics(makeStatus(5_000, 0, { contextUsage: 0.72 }));
  assert.equal(fractionFallback.available, true);
  assert.equal(fractionFallback.percent, 72);
  assert.equal(fractionFallback.tone, 'attention');

  const percentFallback = deriveContextMetrics(makeStatus(5_000, 0, { contextUsage: 88 }));
  assert.equal(percentFallback.available, true);
  assert.equal(percentFallback.percent, 88);
  assert.equal(percentFallback.tone, 'danger');

  // Prepared fallback & compression block fallback when status report is absent.
  const preparedOnly = deriveContextMetrics({
    botId: 'bot-1',
    conversationId: 'conv-1',
    kernelVersion: '1',
    status: null,
    blocks: [
      { active: true },
      { active: false },
      { active: true },
    ],
    messageRefs: { byRaw: {}, byRef: {} },
    prepared: {
      key: 'prep-1',
      taskId: 'task-1',
      cutoff: 10,
      contextWindow: 200_000,
      tokenCount: 42_000,
    },
  });
  assert.equal(preparedOnly.available, true);
  assert.equal(preparedOnly.used, 42_000);
  assert.equal(preparedOnly.limit, 200_000);
  assert.equal(preparedOnly.percent, 21);
  assert.equal(preparedOnly.tone, 'normal');
  assert.equal(preparedOnly.activeBlocks, 2);
  assert.equal(preparedOnly.totalBlocks, 3);
  assert.equal(preparedOnly.hasCompression, true);

  // Breakdown filtering, descending sort, and sharePercent clamping.
  const withBreakdown = deriveContextMetrics(
    makeStatus(100_000, 200_000, {
      activeBlocks: 1,
      totalBlocks: 4,
      tokensCompressed: 18_500,
      breakdown: {
        system: 2_000,
        messages: 60_000,
        tools: 100,
        zero: 0,
        negative: -50,
        nanValue: Number.NaN,
      },
    }),
  );
  assert.deepEqual(withBreakdown.breakdown, [
    { key: 'messages', tokens: 60_000, sharePercent: 60 },
    { key: 'system', tokens: 2_000, sharePercent: 2 },
    { key: 'tools', tokens: 100, sharePercent: 1 },
  ]);
  assert.equal(withBreakdown.activeBlocks, 1);
  assert.equal(withBreakdown.totalBlocks, 4);
  assert.equal(withBreakdown.tokensCompressed, 18_500);
  assert.equal(withBreakdown.hasCompression, true);

  // Negative token counts clamp to 0.
  const negativeUsed = deriveContextMetrics(makeStatus(-50, 100_000));
  assert.equal(negativeUsed.used, 0);
  assert.equal(negativeUsed.percent, 0);
  assert.equal(negativeUsed.tone, 'normal');

  assert.equal(fallbackBreakdownLabel('customPrompt'), 'Custom Prompt');
  assert.equal(fallbackBreakdownLabel('tool_call_meta'), 'Tool call meta');
  assert.equal(fallbackBreakdownLabel('foo-bar'), 'Foo bar');
  assert.equal(fallbackBreakdownLabel('   '), '   ');
});

// ---------------------------------------------------------------------------
// 3. unifiedSlash.ts
// ---------------------------------------------------------------------------

test('buildUnifiedSlashCatalog includes commands, optional UI shortcuts, and normalized deduplicated skills', () => {
  const base = buildUnifiedSlashCatalog();
  assert.deepEqual(
    base.map((item) => [item.kind, item.name]),
    SLASH_COMMANDS.map((cmd) => ['command', cmd.name]),
  );

  const full = buildUnifiedSlashCatalog({
    includeModel: true,
    includeContext: true,
    skills: [
      { name: '  code review  ', description: 'Review pull requests' },
      { name: '/already-slashed' },
      { name: 'CLEAR', description: 'should not shadow host command' },
      { name: '/MODEL', description: 'should not shadow ui shortcut' },
      { name: 'Code Review', description: 'case-insensitive duplicate' },
      { name: '   ' },
      { name: '/' },
    ],
  });

  assert.deepEqual(
    full.map((item) => [item.kind, item.name]),
    [
      ['command', '/clear'],
      ['command', '/compact'],
      ['ui', '/model'],
      ['ui', '/context'],
      ['skill', '/code-review'],
      ['skill', '/already-slashed'],
    ],
  );
  assert.equal(UI_SLASH_COMMANDS.length, 2);
  assert.equal(full[4].id, 'skill:/code-review');
  assert.equal(full[4].zh, 'Review pull requests');
  assert.equal(full[4].en, 'Review pull requests');
  assert.equal(full[5].zh, '使用技能 /already-slashed');
  assert.equal(full[5].en, 'Use skill /already-slashed');
});

test('matchUnifiedSlashItems ranks prefix ahead of substring/description matches and stops on whitespace', () => {
  const catalog = buildUnifiedSlashCatalog({
    includeModel: true,
    includeContext: true,
    skills: [
      { name: 'deploy-compact', description: 'Deploy release artifacts' },
      { name: 'audit', description: 'Inspect context window health' },
      { name: 'code-review', description: '审查代码改动' },
    ],
  });

  // Non-slash and whitespace inputs never match.
  assert.deepEqual(matchUnifiedSlashItems('', catalog), []);
  assert.deepEqual(matchUnifiedSlashItems('clear', catalog), []);
  assert.deepEqual(matchUnifiedSlashItems('/clear ', catalog), []);
  assert.deepEqual(matchUnifiedSlashItems('/model gpt', catalog), []);
  assert.deepEqual(matchUnifiedSlashItems('/\t', catalog), []);
  assert.deepEqual(matchUnifiedSlashItems('/compact\n', catalog), []);

  // Empty query after `/` returns the full catalog in original order (shallow copy).
  const all = matchUnifiedSlashItems('/', catalog);
  assert.deepEqual(all.map((i) => i.name), catalog.map((i) => i.name));
  assert.notEqual(all, catalog);

  // Prefix matches rank strictly ahead of substring & description matches (original order breaks ties).
  const coMatches = matchUnifiedSlashItems('/co', catalog);
  assert.deepEqual(
    coMatches.map((i) => i.name),
    ['/compact', '/context', '/code-review', '/clear', '/deploy-compact', '/audit'],
  );

  // Case-insensitive prefix (ranking ahead of description matches) and localized Chinese description matching.
  assert.deepEqual(matchUnifiedSlashItems('/MOD', catalog).map((i) => i.name), ['/model', '/clear']);
  assert.deepEqual(matchUnifiedSlashItems('/AUD', catalog).map((i) => i.name), ['/audit']);
  assert.deepEqual(matchUnifiedSlashItems('/审查', catalog).map((i) => i.name), ['/code-review']);

  // Backwards-compatible core slashMatches helper.
  assert.deepEqual(slashMatches('/').map((c) => c.name), ['/clear', '/compact']);
  assert.deepEqual(slashMatches('/cl').map((c) => c.name), ['/clear']);
  assert.deepEqual(slashMatches('/clear '), []);
  assert.deepEqual(slashMatches('clear'), []);
});

test('parseSlashCommand and parseUiSlashCommand accept exact commands only', () => {
  assert.equal(parseSlashCommand('/clear'), '/clear');
  assert.equal(parseSlashCommand('  /compact  '), '/compact');
  assert.equal(parseSlashCommand('/cl'), undefined);
  assert.equal(parseSlashCommand('/clear now'), undefined);
  assert.equal(parseSlashCommand('/CLEAR'), undefined);
  assert.equal(parseSlashCommand('/model'), undefined);
  assert.equal(parseSlashCommand('clear'), undefined);
  assert.equal(parseSlashCommand(''), undefined);

  assert.equal(parseUiSlashCommand('/model'), '/model');
  assert.equal(parseUiSlashCommand('  /context  '), '/context');
  assert.equal(parseUiSlashCommand('/MODEL'), '/model');
  assert.equal(parseUiSlashCommand('/Context'), '/context');
  assert.equal(parseUiSlashCommand('/mod'), undefined);
  assert.equal(parseUiSlashCommand('/model gpt-5'), undefined);
  assert.equal(parseUiSlashCommand('/clear'), undefined);
  assert.equal(parseUiSlashCommand('model'), undefined);
  assert.equal(parseUiSlashCommand(''), undefined);
});

// ---------------------------------------------------------------------------
// 4. Pure hook helpers (useChatDensity, useModifierSteerPreview, useTypingRedirect)
// ---------------------------------------------------------------------------

test('readStoredChatDensity handles missing storage, storage errors, invalid values, and persisted density', () => {
  assert.equal(CHAT_DENSITY_STORAGE_KEY, 'pibot-chat-density:v1');

  withGlobalProps({ localStorage: undefined }, () => {
    assert.equal(readStoredChatDensity(), 'comfortable');
  });

  withGlobalProps(
    {
      localStorage: {
        getItem() {
          throw new Error('storage blocked');
        },
      },
    },
    () => {
      assert.equal(readStoredChatDensity(), 'comfortable');
    },
  );

  let requestedKey = null;
  let storedValue = null;
  const mockStorage = {
    getItem(key) {
      requestedKey = key;
      return storedValue;
    },
  };

  withGlobalProps({ localStorage: mockStorage }, () => {
    storedValue = null;
    assert.equal(readStoredChatDensity(), 'comfortable');
    assert.equal(requestedKey, CHAT_DENSITY_STORAGE_KEY);

    storedValue = 'compact';
    assert.equal(readStoredChatDensity(), 'compact');

    storedValue = 'comfortable';
    assert.equal(readStoredChatDensity(), 'comfortable');

    for (const invalid of ['', 'COMPACT', 'dense', 'ultra']) {
      storedValue = invalid;
      assert.equal(readStoredChatDensity(), 'comfortable');
    }
  });
});

test('isAppleModifierPlatform and getSteerModifierLabel handle undefined navigator and platform fallback chain', () => {
  withGlobalProps({ navigator: undefined }, () => {
    assert.equal(isAppleModifierPlatform(), false);
    assert.equal(getSteerModifierLabel(), 'Ctrl');
  });

  // userAgentData.platform takes precedence over legacy platform/userAgent.
  withGlobalProps(
    { navigator: { userAgentData: { platform: 'macOS' }, platform: 'Win32', userAgent: 'Windows' } },
    () => {
      assert.equal(isAppleModifierPlatform(), true);
      assert.equal(getSteerModifierLabel(), '⌘');
    },
  );
  withGlobalProps(
    { navigator: { userAgentData: { platform: 'Windows' }, platform: 'MacIntel', userAgent: 'Macintosh' } },
    () => {
      assert.equal(isAppleModifierPlatform(), false);
      assert.equal(getSteerModifierLabel(), 'Ctrl');
    },
  );
  withGlobalProps(
    { navigator: { userAgentData: { platform: 'iOS' }, platform: '', userAgent: '' } },
    () => {
      assert.equal(isAppleModifierPlatform(), true);
      assert.equal(getSteerModifierLabel(), '⌘');
    },
  );

  // Empty userAgentData.platform falls through to navigator.platform.
  withGlobalProps(
    { navigator: { userAgentData: { platform: '' }, platform: 'MacIntel', userAgent: '' } },
    () => {
      assert.equal(isAppleModifierPlatform(), true);
      assert.equal(getSteerModifierLabel(), '⌘');
    },
  );
  withGlobalProps(
    { navigator: { platform: 'Linux x86_64', userAgent: 'Macintosh' } },
    () => {
      assert.equal(isAppleModifierPlatform(), false);
      assert.equal(getSteerModifierLabel(), 'Ctrl');
    },
  );

  // Missing/empty platform falls back to navigator.userAgent.
  withGlobalProps(
    { navigator: { platform: '', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 13_5)' } },
    () => {
      assert.equal(isAppleModifierPlatform(), true);
      assert.equal(getSteerModifierLabel(), '⌘');
    },
  );
  withGlobalProps(
    { navigator: { platform: '', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' } },
    () => {
      assert.equal(isAppleModifierPlatform(), false);
      assert.equal(getSteerModifierLabel(), 'Ctrl');
    },
  );
});

test('shouldIgnoreTypingRedirectTarget safely guards undefined DOM globals and filters interactive/overlay targets', () => {
  // Safe when browser DOM globals are absent (Node / SSR).
  withGlobalProps({ Element: undefined, HTMLElement: undefined, Node: undefined }, () => {
    assert.equal(shouldIgnoreTypingRedirectTarget(null), false);
    assert.equal(shouldIgnoreTypingRedirectTarget(undefined), false);
    assert.equal(shouldIgnoreTypingRedirectTarget({}), false);
  });

  class FakeNode {
    constructor(parentElement = null) {
      this.parentElement = parentElement;
    }
  }
  class FakeElement extends FakeNode {
    constructor(matchTokens = []) {
      super(null);
      this.matchTokens = matchTokens;
      this.lastSelector = null;
    }
    closest(selector) {
      this.lastSelector = selector;
      return this.matchTokens.some((token) => selector.includes(token)) ? this : null;
    }
  }
  class FakeHTMLElement extends FakeElement {
    constructor(matchTokens = [], isContentEditable = false) {
      super(matchTokens);
      this.isContentEditable = isContentEditable;
    }
  }

  // Safe even when Element exists without HTMLElement.
  withGlobalProps({ Element: FakeElement, HTMLElement: undefined, Node: FakeNode }, () => {
    assert.equal(shouldIgnoreTypingRedirectTarget(new FakeElement([])), false);
    assert.equal(shouldIgnoreTypingRedirectTarget(new FakeElement(['input'])), true);
  });

  withGlobalProps({ Element: FakeElement, HTMLElement: FakeHTMLElement, Node: FakeNode }, () => {
    assert.equal(shouldIgnoreTypingRedirectTarget(null), false);
    assert.equal(shouldIgnoreTypingRedirectTarget(undefined), false);
    assert.equal(shouldIgnoreTypingRedirectTarget({}), false);

    // Non-interactive container allows typing redirect.
    const plain = new FakeHTMLElement([], false);
    assert.equal(shouldIgnoreTypingRedirectTarget(plain), false);

    // Contenteditable surface blocks typing redirect.
    const editable = new FakeHTMLElement([], true);
    assert.equal(shouldIgnoreTypingRedirectTarget(editable), true);

    // Interactive inputs, dialogs, popovers, and menus block typing redirect.
    for (const token of [
      'input',
      'textarea',
      'select',
      '[role="textbox"]',
      '[role="dialog"]',
      '[data-ui-dialog="open"]',
      '[data-floating-ui="true"]',
      '.composer-popover',
    ]) {
      const el = new FakeHTMLElement([token], false);
      assert.equal(shouldIgnoreTypingRedirectTarget(el), true, `expected ${token} to be ignored`);
      assert.ok(el.lastSelector?.includes(token), `selector should include ${token}`);
    }

    // Text/child Nodes inspect parentElement.
    assert.equal(shouldIgnoreTypingRedirectTarget(new FakeNode(null)), false);
    assert.equal(shouldIgnoreTypingRedirectTarget(new FakeNode(plain)), false);
    assert.equal(shouldIgnoreTypingRedirectTarget(new FakeNode(editable)), true);
    assert.equal(
      shouldIgnoreTypingRedirectTarget(new FakeNode(new FakeHTMLElement(['textarea'], false))),
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// 5. Cross-surface wiring & helper re-export contracts
// ---------------------------------------------------------------------------

test('desktop BotChats.tsx and ChatTranscript.tsx wire composer & transcript enhancements', () => {
  const botChats = readRepoFile('desktop/web/src/BotChats.tsx');
  assert.match(botChats, /from\s+['"]\.\.\/\.\.\/\.\.\/web\/src\/composer-enhancements['"]/);
  assert.match(botChats, /<ContextUsageMeter\b/);
  assert.match(botChats, /<QuickModelEffortPopover\b/);
  assert.match(botChats, /<TextAttachmentPills\b/);
  assert.match(botChats, /<QuoteReplyBanner\b/);
  assert.match(botChats, /\buseChatDensity\s*\(/);
  assert.match(botChats, /\buseTypingRedirect\s*\(/);
  assert.match(botChats, /\buseUnifiedSlashAutocomplete\s*\(/);
  assert.match(botChats, /\buseModifierSteerPreview\s*\(/);
  assert.match(botChats, /\buseInChatFindShortcut\s*\(/);
  assert.match(botChats, /\bshouldConvertPasteToTextPill\s*\(/);
  assert.match(botChats, /\baddPastedText\s*\(/);
  assert.match(readRepoFile('web/src/chatComposer.ts'), /\bcreatePastedTextAttachment\s*\(/);
  assert.match(botChats, /\bpreparePrimaryChatSend\s*\(/);
  assert.match(botChats, /\bcanDispatchPrimaryChatSlash\s*\(/);
  assert.match(botChats, /density=\{density\}/);

  const transcript = readRepoFile('desktop/web/src/ChatTranscript.tsx');
  assert.match(transcript, /<InChatFindBar\b/);
  assert.match(transcript, /from\s+['"]\.\.\/\.\.\/\.\.\/web\/src\/layout\/useStickToBottom['"]/);
  assert.match(transcript, /\buseStickToBottom\s*\(/);
  assert.match(transcript, /data-chat-density=\{density\}/);
});

test('mobile ChatScreen.tsx, RemotePendingComposer.tsx, and Host.tsx wire composer enhancements', () => {
  const chatScreen = readRepoFile('web/src/screens/ChatScreen.tsx');
  assert.match(chatScreen, /<ContextUsageMeter\b/);
  assert.match(chatScreen, /<QuickModelEffortPopover\b/);
  assert.match(chatScreen, /<TextAttachmentPills\b/);
  assert.match(chatScreen, /<InChatFindBar\b/);
  assert.match(chatScreen, /<QuoteReplyBanner\b/);
  assert.match(chatScreen, /\buseChatDensity\s*\(/);
  assert.match(chatScreen, /<ComposerActions\b/);
  assert.match(chatScreen, /\buseInChatFindShortcut\s*\(/);
  assert.match(chatScreen, /\bshouldConvertPasteToTextPill\s*\(/);
  assert.match(chatScreen, /data-chat-density=\{density\}/);

  const remoteComposer = readRepoFile('web/src/screens/RemotePendingComposer.tsx');
  assert.match(remoteComposer, /<TextAttachmentPills\b/);
  assert.match(remoteComposer, /\bshouldConvertPasteToTextPill\s*\(/);
  assert.match(remoteComposer, /\bcomposer\.addPastedText\s*\(/);
  assert.match(remoteComposer, /\bpreparePrimaryChatSend\s*\(/);
  assert.match(remoteComposer, /<ComposerActions\b/);
  const actions = readRepoFile('web/src/components/ComposerActions.tsx');
  assert.match(actions, /\buseModifierSteerPreview\s*\(/);
  assert.match(remoteComposer, /\buseSlashAutocomplete\s*\(/);
  assert.match(remoteComposer, /\bcanDispatchPrimaryChatSlash\s*\(/);

  const host = readRepoFile('web/src/Host.tsx');
  assert.match(host, /\buseStickToBottom\s*\(/);
  assert.match(host, /\bcreatePastedTextAttachment\s*\(/);
  assert.match(host, /\bpreparePrimaryChatSend\s*\(/);
  assert.match(host, /\buseSlashAutocomplete\s*\(/);
  assert.match(host, /\bcanDispatchPrimaryChatSlash\s*\(/);
  assert.match(host, /contextStatus=\{contextStatus\}/);
  assert.match(host, /popover=\{chatPopover\}/);
  for (const name of ['context', 'model', 'attach', 'more']) {
    assert.ok(chatScreen.includes(`popover === '${name}'`));
    assert.ok(chatScreen.includes(`onPopoverChange('${name}', open)`));
  }
  assert.match(host, /activeQuote=\{activeQuote\}/);
  assert.match(host, /localPastedTexts=\{localPastedTexts\}/);
});

test('useTypingRedirect.ts uses shared isCoarsePointer helper without raw (pointer: coarse) query', () => {
  const src = readRepoFile('web/src/composer-enhancements/useTypingRedirect.ts');
  assert.match(src, /import\s*\{\s*isCoarsePointer\s*\}\s*from\s*['"]\.\.\/useCoarsePointer\.ts['"]/);
  assert.match(src, /\bisCoarsePointer\s*\(/);
  assert.doesNotMatch(src, /\(pointer:\s*coarse\)/);
});

test('extracted helper re-exports remain intact on TextAttachmentPills, ContextUsageMeter, and barrel index', () => {
  const pillsSrc = readRepoFile('web/src/composer-enhancements/TextAttachmentPills.tsx');
  assert.match(pillsSrc, /from\s*['"]\.\/textAttachmentHelpers\.ts['"]/);
  assert.match(pillsSrc, /export\s*\{[\s\S]*serializeMessageWithTextAttachments[\s\S]*\}\s*from\s*['"]\.\/textAttachmentHelpers\.ts['"]/);

  const meterSrc = readRepoFile('web/src/composer-enhancements/ContextUsageMeter.tsx');
  assert.match(meterSrc, /from\s*['"]\.\/contextUsageHelpers\.ts['"]/);
  assert.match(meterSrc, /export\s*\{\s*formatCompactTokens\s*,\s*type\s+ContextUsageTone\s*\}/);

  const barrelSrc = readRepoFile('web/src/composer-enhancements/index.ts');
  for (const symbol of [
    'ContextUsageMeter',
    'formatCompactTokens',
    'QuickModelEffortPopover',
    'TextAttachmentPills',
    'serializeMessageWithTextAttachments',
    'useUnifiedSlashAutocomplete',
    'useTypingRedirect',
    'useModifierSteerPreview',
    'useChatDensity',
  ]) {
    assert.match(barrelSrc, new RegExp(`\\b${symbol}\\b`), `index.ts must export ${symbol}`);
  }
});

test('modelConfigSync broadcasts bot, star, and global changes cleanly and isolates errors', () => {
  const receivedA = [];
  const receivedB = [];
  const source = Symbol('settings');

  const unsubThrowing = subscribeBotModelConfigChange(() => {
    throw new Error('listener boom');
  });
  const unsubA = subscribeBotModelConfigChange((event) => receivedA.push(event));
  const unsubB = subscribeBotModelConfigChange((event) => receivedB.push(event));

  try {
    const cfg = {
      revision: 7,
      global: { modelRef: 'antigravity/gemini-4-neon', thinkingLevel: 'max' },
      overrides: { modelRef: 'local/qwen4-35b-a3b' },
      effective: { modelRef: 'local/qwen4-35b-a3b', thinkingLevel: 'max' },
    };
    publishBotModelConfigChange({ kind: 'bot', deviceId: 'dev-linux', botId: 'bot-media', config: cfg, source });
    publishBotModelConfigChange({ kind: 'stars', starredModels: ['local/qwen4-35b-a3b'] });

    unsubA();
    publishBotModelConfigChange({ kind: 'all' });

    assert.equal(receivedA.length, 2);
    assert.deepEqual(receivedA[0], {
      kind: 'bot',
      deviceId: 'dev-linux',
      botId: 'bot-media',
      config: cfg,
      source,
    });
    assert.deepEqual(receivedA[1], { kind: 'stars', starredModels: ['local/qwen4-35b-a3b'] });

    assert.equal(receivedB.length, 3);
    assert.deepEqual(receivedB[2], { kind: 'all' });
  } finally {
    unsubThrowing();
    unsubA();
    unsubB();
  }
});

test('model config sync wiring and simplified chat headers stay intact across desktop and mobile', () => {
  const useBotModel = readRepoFile('web/src/bot-settings/useBotModelConfig.ts');
  assert.match(useBotModel, /\bpublishBotModelConfigChange\s*\(\{ kind: 'bot', deviceId, botId, config,/);
  assert.match(useBotModel, /\bpublishBotModelConfigChange\s*\(\{ kind: 'stars', starredModels,/);
  assert.match(useBotModel, /\bsubscribeBotModelConfigChange\s*\(/);

  const botSettings = readRepoFile('desktop/web/src/BotSettings.tsx');
  assert.match(botSettings, /useBotModelConfig\(api, identity, identity\.targetDeviceId, botId\)/);
  assert.doesNotMatch(botSettings, /(?:publish|subscribe)BotModelConfigChange|center_bot_model_(?:get|set)|center_model_picker_get/);
  assert.match(botSettings, /onStarsChange=\{state\.setStarredModels\}/);
  assert.match(botSettings, /onModelSaved\?\.\(saved\)/);

  const mobileSettings = readRepoFile('web/src/screens/MobileModelSettingsHost.tsx');
  assert.match(mobileSettings, /useBotModelConfig\(api, identity, targetDeviceId, botId\)/);

  const devicesTab = readRepoFile('web/src/center-admin/DevicesTab.tsx');
  assert.match(devicesTab, /\bpublishBotModelConfigChange\s*\(/);

  const providersTab = readRepoFile('web/src/center-admin/ProvidersTab.tsx');
  assert.match(providersTab, /\bpublishBotModelConfigChange\s*\(/);

  const popover = readRepoFile('web/src/composer-enhancements/QuickModelEffortPopover.tsx');
  assert.match(popover, /useBotModelConfig\(api, identity, deviceId, botId\)/);
  assert.match(popover, /await state\.selectModelRef\(row\.modelRef\)/);
  assert.match(popover, /saved\.effective\.modelRef/);
  assert.doesNotMatch(popover, /pendingSwitchRef|baseRevision/);
  assert.match(popover, /fallbackBot\?\.resolvedModel/);
  assert.match(popover, /state\.reload\s*\(/);

  const botChats = readRepoFile('desktop/web/src/BotChats.tsx');
  assert.doesNotMatch(botChats, /chat-header-pill-sub/);
  assert.match(botChats, /className="chat-header-pill"[\s\S]*?platformBadge=\{devicePlatform\}/);
  assert.match(botChats, /onModelSaved=\{\(cfg\)\s*=>\s*\{[\s\S]*?refreshContextStatus\(\)/);

  const chatScreen = readRepoFile('web/src/screens/ChatScreen.tsx');
  assert.doesNotMatch(chatScreen, /activeBotModelSummary\?\.headerText/);
  assert.match(chatScreen, /grok-chat-identity-btn[\s\S]*?platformBadge=\{<PlatformLogoIcon\s+platform=\{activeBot\.platform\}/);
});

test('single-line ellipsis labels in composer enhancements keep descender-safe line-height', () => {
  const css = readRepoFile('web/src/composer-enhancements/composer-enhancements.css');
  for (const selector of [
    '.ce-model-trigger',
    '.ce-model-row-title',
    '.ce-model-row-sub',
    '.ce-model-action-label',
    '.ce-model-action-value',
    '.ce-model-subhead-title',
    '.ce-model-effort-option-title',
    '.ce-text-pill-open',
  ]) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rule = css.match(new RegExp(`(?:^|\\r?\\n)${escaped}\\s*\\{([^}]*)\\}`));
    assert.ok(rule, `expected CSS rule for ${selector}`);
    const lineHeightMatch = rule[1].match(/line-height\s*:\s*([0-9.]+)\s*;/);
    assert.ok(lineHeightMatch, `expected unitless line-height on ${selector}`);
    assert.ok(
      Number(lineHeightMatch[1]) >= 1.45,
      `${selector} line-height (${lineHeightMatch[1]}) must be >= 1.45 so overflow:hidden does not clip descenders`,
    );
  }
});

// ---------------------------------------------------------------------------
// 6. QuickModelEffortPopover two-level thinking flow & regression guards
// ---------------------------------------------------------------------------

test('QuickModelEffortPopover omits minimal/pills, keeps coarse tap-target order, and handles subview Esc/app-back LIFO', () => {
  const popover = readRepoFile('web/src/composer-enhancements/QuickModelEffortPopover.tsx');
  const css = readRepoFile('web/src/composer-enhancements/composer-enhancements.css');

  assert.doesNotMatch(popover, /minimal|极低|极简/i);
  assert.doesNotMatch(popover, /ce-model-effort-(?:section|head|chips|chip|hint)/);
  assert.doesNotMatch(css, /\.ce-model-effort-(?:section|head|chips|chip|hint)\b/);

  // Subview top-layer handler must register after useAnchoredPopover so Esc and app-back step back first.
  const anchoredIdx = popover.indexOf('useAnchoredPopover({');
  const subviewTopLayerIdx = popover.indexOf("useTopLayerClose(open && view === 'thinking',");
  assert.ok(anchoredIdx > 0 && subviewTopLayerIdx > anchoredIdx);

  // Coarse-pointer tap-target overrides must follow base min-height rules (prevents 36px cascade override).
  const actionRowBaseIdx = css.indexOf('.ce-model-action-row {');
  const effortOptionBaseIdx = css.indexOf('.ce-model-effort-option {');
  const coarseRowsIdx = css.search(/\.ce-model-action-row,\s*\.ce-model-effort-option\s*\{/);
  assert.ok(actionRowBaseIdx > 0 && effortOptionBaseIdx > 0);
  assert.ok(coarseRowsIdx > Math.max(actionRowBaseIdx, effortOptionBaseIdx));

  // Verify nested floating top-layer LIFO for Esc and Android app-back.
  const listeners = new Map();
  const fakeWindow = {
    addEventListener(type, fn) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    removeEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== fn));
    },
  };
  const fire = (type, extra = {}) => {
    const ev = { defaultPrevented: false, preventDefault() { ev.defaultPrevented = true; }, stopImmediatePropagation() {}, ...extra };
    for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
    return ev.defaultPrevented;
  };

  withGlobalProps({ window: fakeWindow }, () => {
    const events = [];
    let unregMain = () => {};
    let unregSub = () => {};
    const pushSub = () => {
      unregSub = registerTopLayer({
        current: {
          kind: 'floating',
          getElement: () => null,
          onClose: (reason) => {
            events.push(`sub:${reason}`);
            unregSub();
          },
        },
      });
    };
    try {
      unregMain = registerTopLayer({
        current: { kind: 'floating', getElement: () => null, onClose: (reason) => events.push(`main:${reason}`) },
      });
      pushSub();
      assert.equal(fire('keydown', { key: 'Escape', isComposing: false }), true);
      pushSub();
      assert.equal(fire('app-back'), true);
      assert.equal(fire('app-back'), true);
      assert.deepEqual(events, ['sub:escape', 'sub:back', 'main:back']);
    } finally {
      unregSub();
      unregMain();
    }
  });
});
