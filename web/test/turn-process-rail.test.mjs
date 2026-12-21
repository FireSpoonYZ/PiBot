import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import * as chatTurnModel from '../src/chatTurnModel.ts';
import * as findHighlight from '../src/chat-enhancements/findHighlight.ts';
import * as semanticTools from '../src/chat-enhancements/semanticTools.ts';
import { countCssLiterals } from '../../scripts/check-ui-literals.mjs';

const {
  chatTurnsWithoutBotDm,
  chatTurnsWithoutToolOutput,
  groupProcessTimelineSteps,
  isBotDmSendToTool,
  parseHistoryEntries,
  partitionAssistantTurnBlocks,
  resolveAssistantCopyText,
} = chatTurnModel;

const cjsRequire = createRequire(import.meta.url);
const ts = cjsRequire('typescript');
const React = cjsRequire('react');
const jsxRuntime = cjsRequire('react/jsx-runtime');
const { renderToStaticMarkup } = cjsRequire('react-dom/server');

const readRepoText = (relPath) => readFileSync(new URL(relPath, import.meta.url), 'utf8');
const zh = (z) => z;
const en = (_z, e) => e;

let cachedTurnProcessRailModule = null;

function loadTurnProcessRailModule() {
  if (cachedTurnProcessRailModule) return cachedTurnProcessRailModule;

  const railSrc = readRepoText('../src/TurnProcessRail.tsx');
  const { outputText } = ts.transpileModule(railSrc, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
    fileName: 'TurnProcessRail.tsx',
  });

  const makeIcon = (iconName) =>
    function MockIcon({ className, size, ...rest }) {
      return React.createElement('svg', {
        'data-icon': iconName,
        width: size,
        height: size,
        className,
        ...rest,
      });
    };

  const stubs = {
    react: React,
    'react/jsx-runtime': jsxRuntime,
    'lucide-react': {
      ChevronDown: makeIcon('ChevronDown'),
      ChevronRight: makeIcon('ChevronRight'),
      ChevronUp: makeIcon('ChevronUp'),
      TriangleAlert: makeIcon('TriangleAlert'),
    },
    './chatTurnModel': chatTurnModel,
    './chat-enhancements/findHighlight': findHighlight,
    './chat-enhancements/semanticTools': semanticTools,
    './ToolPresentation': {
      readToolPresentation(value) {
        return value && typeof value === 'object' ? value : null;
      },
    },
    './Markdown': {
      Markdown({ text }) {
        return React.createElement('div', { 'data-mock-markdown': 'true' }, text);
      },
    },
    './ToolCallCard': {
      ToolCallCard({ tool, collapseOutput, presentationOnly }) {
        return React.createElement('div', {
          'data-mock-tool-card': tool.id,
          'data-tool-name': tool.name,
          'data-collapse-output': String(Boolean(collapseOutput)),
          'data-presentation-only': String(Boolean(presentationOnly)),
        });
      },
    },
    './hub/shared': {
      TurnToolCallsSection({ tools, presentationOnly }) {
        return React.createElement('div', {
          'data-mock-tool-calls-section': String(tools.length),
          'data-presentation-only': String(Boolean(presentationOnly)),
        });
      },
    },
    './turn-process-rail.css': {},
  };

  const moduleObj = { exports: {} };
  const localRequire = (specifier) => {
    if (Object.prototype.hasOwnProperty.call(stubs, specifier)) {
      return stubs[specifier];
    }
    throw new Error(`Unexpected import in TurnProcessRail.tsx test loader: ${specifier}`);
  };

  const evaluate = new Function('exports', 'require', 'module', outputText);
  evaluate(moduleObj.exports, localRequire, moduleObj);
  cachedTurnProcessRailModule = moduleObj.exports;
  return cachedTurnProcessRailModule;
}

function findTagsByClass(html, tagName, classToken) {
  const escaped = classToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `<${tagName}\\b[^>]*\\bclass="(?:[^"]*\\s)?${escaped}(?:\\s[^"]*)?"[^>]*>`,
    'g',
  );
  return html.match(re) ?? [];
}

function getAttr(tagHtml, attrName) {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`\\b${escaped}="([^"]*)"`).exec(tagHtml);
  return match ? match[1] : null;
}

function hasClassToken(tagHtml, classToken) {
  const cls = getAttr(tagHtml, 'class') ?? '';
  return cls.split(/\s+/).includes(classToken);
}

function extractAtRuleBlock(css, header) {
  const start = css.indexOf(header);
  if (start === -1) return '';
  const openBrace = css.indexOf('{', start);
  if (openBrace === -1) return '';
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(start, i + 1);
    }
  }
  return '';
}

function extractBlockByPrefix(src, prefix) {
  const start = src.indexOf(prefix);
  if (start === -1) return '';
  const bodyOpen = src.indexOf(') {', start);
  if (bodyOpen === -1) return '';
  const openBrace = bodyOpen + 2;
  let depth = 0;
  for (let i = openBrace; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return '';
}

function userEntry(id, text) {
  return {
    id,
    kind: 'pi.user',
    model: [{ role: 'user', content: [{ type: 'text', text }] }],
  };
}

function assistantEntry(id, content) {
  return {
    id,
    kind: 'pi.assistant',
    model: [{ role: 'assistant', content }],
  };
}

function toolResultEntry(id, toolCallId, toolName, text = 'ok') {
  return {
    id,
    kind: 'pi.tool_result',
    model: [
      {
        role: 'toolResult',
        toolCallId,
        toolName,
        content: [{ type: 'text', text }],
        isError: false,
      },
    ],
  };
}

test('single-step Q&A without tools keeps text non-interim and emits no process segment', () => {
  const turns = parseHistoryEntries([
    userEntry(1, 'What is 2 + 2?'),
    assistantEntry(2, [{ type: 'text', text: '4' }]),
  ]);

  assert.equal(turns.length, 2);
  const [userTurn, assistantTurn] = turns;
  assert.equal(assistantTurn.blocks?.length, 1);
  assert.equal(assistantTurn.blocks[0].kind, 'text');
  assert.equal(assistantTurn.blocks[0].text, '4');
  assert.equal(assistantTurn.blocks[0].interim, undefined);

  const segments = partitionAssistantTurnBlocks(assistantTurn.blocks);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].kind, 'block');
  assert.equal(segments[0].id, assistantTurn.blocks[0].id);
  assert.equal(segments[0].block, assistantTurn.blocks[0]);
  assert.equal(segments.some((seg) => seg.kind === 'process'), false);

  assert.equal(resolveAssistantCopyText(assistantTurn), '4');
  assert.equal(resolveAssistantCopyText(userTurn), 'What is 2 + 2?');
  assert.equal(resolveAssistantCopyText({ role: 'assistant', text: 'Legacy turn' }), 'Legacy turn');
  assert.deepEqual(partitionAssistantTurnBlocks(undefined), []);
  assert.deepEqual(partitionAssistantTurnBlocks([]), []);
});

test('single-step tool turn marks pre-tool text interim and folds uniformly with and without tool output', () => {
  const turns = parseHistoryEntries([
    userEntry(1, 'Check the package name'),
    assistantEntry(2, [
      { type: 'text', text: 'Let me inspect package.json.' },
      { type: 'toolCall', id: 'tc_1', name: 'read', arguments: { path: 'package.json' } },
    ]),
    toolResultEntry(3, 'tc_1', 'read', '{"name":"pibot"}'),
    assistantEntry(4, [{ type: 'text', text: 'The package name is pibot.' }]),
  ]);

  assert.equal(turns.length, 2);
  const assistantTurn = turns[1];
  assert.equal(assistantTurn.blocks?.length, 3);
  assert.equal(assistantTurn.blocks[0].kind, 'text');
  assert.equal(assistantTurn.blocks[0].text, 'Let me inspect package.json.');
  assert.equal(assistantTurn.blocks[0].interim, true);
  assert.equal(assistantTurn.blocks[1].kind, 'tools');
  assert.equal(assistantTurn.blocks[1].tools[0].id, 'tc_1');
  assert.equal(assistantTurn.blocks[2].kind, 'text');
  assert.equal(assistantTurn.blocks[2].text, 'The package name is pibot.');
  assert.equal(assistantTurn.blocks[2].interim, undefined);

  const fullSegments = partitionAssistantTurnBlocks(assistantTurn.blocks);
  assert.equal(fullSegments.length, 2);
  assert.equal(fullSegments[0].kind, 'process');
  assert.equal(fullSegments[0].id, `${assistantTurn.blocks[0].id}-process`);
  assert.deepEqual(fullSegments[0].blocks, [assistantTurn.blocks[0], assistantTurn.blocks[1]]);
  assert.equal(fullSegments[1].kind, 'block');
  assert.equal(fullSegments[1].id, assistantTurn.blocks[2].id);
  assert.equal(fullSegments[1].block, assistantTurn.blocks[2]);
  assert.equal(resolveAssistantCopyText(assistantTurn), 'The package name is pibot.');

  const strippedTurns = chatTurnsWithoutToolOutput(turns);
  assert.equal(strippedTurns.length, 2);
  const strippedTurn = strippedTurns[1];
  assert.equal(strippedTurn.tools, undefined);
  assert.equal(strippedTurn.blocks?.length, 2);
  assert.equal(strippedTurn.blocks[0].kind, 'text');
  assert.equal(strippedTurn.blocks[0].interim, true);
  assert.equal(strippedTurn.blocks[1].kind, 'text');
  assert.equal(strippedTurn.blocks[1].interim, undefined);

  const strippedSegments = partitionAssistantTurnBlocks(strippedTurn.blocks);
  assert.equal(strippedSegments.length, 2);
  assert.equal(strippedSegments[0].kind, 'process');
  assert.equal(strippedSegments[0].id, `${strippedTurn.blocks[0].id}-process`);
  assert.deepEqual(strippedSegments[0].blocks, [strippedTurn.blocks[0]]);
  assert.equal(strippedSegments[1].kind, 'block');
  assert.equal(strippedSegments[1].id, strippedTurn.blocks[1].id);
  assert.equal(strippedSegments[1].block, strippedTurn.blocks[1]);
  assert.equal(resolveAssistantCopyText(strippedTurn), 'The package name is pibot.');
});

test('multi-step turn marks all pre-tool texts interim, groups them into one process segment after stripping tools, and copies only final answer', () => {
  const narrations = [
    'Step 1: reading config.',
    'Step 2: searching call sites.',
    'Step 3: updating handler.',
    'Step 4: verifying output.',
  ];
  const finalAnswer = 'All four steps completed and the bug is fixed.';

  const turns = parseHistoryEntries([
    userEntry(1, 'Fix the sync issue'),
    assistantEntry(2, [
      { type: 'text', text: narrations[0] },
      { type: 'toolCall', id: 'tc_1', name: 'read', arguments: { path: 'config.ts' } },
    ]),
    toolResultEntry(3, 'tc_1', 'read', 'config ok'),
    assistantEntry(4, [
      { type: 'text', text: narrations[1] },
      { type: 'toolCall', id: 'tc_2', name: 'grep', arguments: { pattern: 'syncState' } },
    ]),
    toolResultEntry(5, 'tc_2', 'grep', 'sync.ts:42'),
    assistantEntry(6, [
      { type: 'text', text: narrations[2] },
      { type: 'toolCall', id: 'tc_3', name: 'edit', arguments: { path: 'sync.ts' } },
    ]),
    toolResultEntry(7, 'tc_3', 'edit', 'edited'),
    assistantEntry(8, [
      { type: 'text', text: narrations[3] },
      { type: 'toolCall', id: 'tc_4', name: 'bash', arguments: { command: 'npm test' } },
    ]),
    toolResultEntry(9, 'tc_4', 'bash', 'pass'),
    assistantEntry(10, [{ type: 'text', text: finalAnswer }]),
  ]);

  const assistantTurn = turns[1];
  assert.equal(assistantTurn.blocks?.length, 9);
  for (let i = 0; i < 4; i += 1) {
    const textBlock = assistantTurn.blocks[i * 2];
    assert.equal(textBlock.kind, 'text');
    assert.equal(textBlock.text, narrations[i]);
    assert.equal(textBlock.interim, true);
    assert.equal(assistantTurn.blocks[i * 2 + 1].kind, 'tools');
  }
  const finalBlock = assistantTurn.blocks[8];
  assert.equal(finalBlock.kind, 'text');
  assert.equal(finalBlock.text, finalAnswer);
  assert.equal(finalBlock.interim, undefined);

  const fullSegments = partitionAssistantTurnBlocks(assistantTurn.blocks);
  assert.equal(fullSegments.length, 2);
  assert.equal(fullSegments[0].kind, 'process');
  assert.equal(fullSegments[0].blocks.length, 8);
  assert.equal(fullSegments[1].kind, 'block');
  assert.equal(fullSegments[1].block, finalBlock);

  const strippedTurn = chatTurnsWithoutToolOutput(turns)[1];
  assert.equal(strippedTurn.blocks?.length, 5);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(strippedTurn.blocks[i].kind, 'text');
    assert.equal(strippedTurn.blocks[i].text, narrations[i]);
    assert.equal(strippedTurn.blocks[i].interim, true);
  }
  assert.equal(strippedTurn.blocks[4].kind, 'text');
  assert.equal(strippedTurn.blocks[4].text, finalAnswer);
  assert.equal(strippedTurn.blocks[4].interim, undefined);

  const strippedSegments = partitionAssistantTurnBlocks(strippedTurn.blocks);
  assert.equal(strippedSegments.length, 2);
  assert.equal(strippedSegments[0].kind, 'process');
  assert.equal(strippedSegments[0].id, `${strippedTurn.blocks[0].id}-process`);
  assert.deepEqual(
    strippedSegments[0].blocks.map((block) => block.text),
    narrations,
  );
  assert.equal(strippedSegments[1].kind, 'block');
  assert.equal(strippedSegments[1].block, strippedTurn.blocks[4]);

  assert.ok(assistantTurn.text.includes(narrations[0]));
  assert.equal(resolveAssistantCopyText(assistantTurn), finalAnswer);
  assert.equal(resolveAssistantCopyText(strippedTurn), finalAnswer);

  assert.equal(
    resolveAssistantCopyText({
      role: 'assistant',
      text: 'fallback',
      blocks: [
        { id: 'b1', kind: 'text', text: 'Interim note', interim: true },
        { id: 'b2', kind: 'text', text: '   ' },
        { id: 'b3', kind: 'text', text: '  First final paragraph.  ' },
        { id: 'b4', kind: 'text', text: '  Second final paragraph.  ' },
      ],
    }),
    'First final paragraph.\n\nSecond final paragraph.',
  );
});

test('promoted interactive and Bot DM tool blocks split process rails cleanly', () => {
  const interactiveTurns = parseHistoryEntries([
    userEntry(1, 'Deploy after confirming target'),
    assistantEntry(2, [
      { type: 'text', text: 'Checking deployment environments.' },
      { type: 'toolCall', id: 'tc_read', name: 'read', arguments: { path: 'deploy.json' } },
    ]),
    toolResultEntry(3, 'tc_read', 'read', '{"targets":["staging","prod"]}'),
    assistantEntry(4, [
      { type: 'text', text: 'Asking you to confirm the target.' },
      { type: 'toolCall', id: 'tc_ask', name: 'ask_user_question', arguments: { title: 'Target?' } },
    ]),
    toolResultEntry(5, 'tc_ask', 'ask_user_question', 'staging'),
    assistantEntry(6, [
      { type: 'text', text: 'Running staging deploy.' },
      { type: 'toolCall', id: 'tc_bash', name: 'bash', arguments: { command: 'deploy staging' } },
    ]),
    toolResultEntry(7, 'tc_bash', 'bash', 'deployed'),
    assistantEntry(8, [{ type: 'text', text: 'Staging deployment succeeded.' }]),
  ]);

  const interactiveTurn = interactiveTurns[1];
  assert.equal(interactiveTurn.blocks?.length, 7);
  const interactiveSegments = partitionAssistantTurnBlocks(interactiveTurn.blocks, {
    isPromotedToolBlock: (tools) => tools.some((tool) => tool.name === 'ask_user_question'),
  });

  assert.deepEqual(
    interactiveSegments.map((seg) => seg.kind),
    ['process', 'block', 'process', 'block'],
  );
  assert.equal(interactiveSegments[0].id, `${interactiveTurn.blocks[0].id}-process`);
  assert.deepEqual(interactiveSegments[0].blocks, [
    interactiveTurn.blocks[0],
    interactiveTurn.blocks[1],
    interactiveTurn.blocks[2],
  ]);
  assert.equal(interactiveSegments[1].id, interactiveTurn.blocks[3].id);
  assert.equal(interactiveSegments[1].block, interactiveTurn.blocks[3]);
  assert.equal(interactiveSegments[2].id, `${interactiveTurn.blocks[4].id}-process`);
  assert.deepEqual(interactiveSegments[2].blocks, [
    interactiveTurn.blocks[4],
    interactiveTurn.blocks[5],
  ]);
  assert.equal(interactiveSegments[3].id, interactiveTurn.blocks[6].id);
  assert.equal(interactiveSegments[3].block, interactiveTurn.blocks[6]);

  const dmTurns = parseHistoryEntries([
    userEntry(10, 'Ask reviewer bot to verify'),
    assistantEntry(11, [
      { type: 'text', text: 'Reading local diff.' },
      { type: 'toolCall', id: 'tc_diff', name: 'bash', arguments: { command: 'git diff' } },
    ]),
    toolResultEntry(12, 'tc_diff', 'bash', '+line'),
    assistantEntry(13, [
      { type: 'text', text: 'Sending request to reviewer bot.' },
      {
        type: 'toolCall',
        id: 'tc_dm',
        name: 'send_to',
        arguments: { scopeId: 'scope_dm_1', text: 'Please review this patch' },
      },
    ]),
    toolResultEntry(
      14,
      'tc_dm',
      'send_to',
      JSON.stringify({
        messageId: 'm_dm_1',
        scopeId: 'scope_dm_1',
        scopeKind: 'dm',
        category: 'request',
        status: 'stored',
      }),
    ),
    assistantEntry(15, [
      { type: 'text', text: 'Recording verification note.' },
      { type: 'toolCall', id: 'tc_log', name: 'write', arguments: { path: 'notes.txt' } },
    ]),
    toolResultEntry(16, 'tc_log', 'write', 'ok'),
    assistantEntry(17, [{ type: 'text', text: 'Sent to reviewer and logged.' }]),
  ]);

  const dmTurn = dmTurns[1];
  const dmSegments = partitionAssistantTurnBlocks(dmTurn.blocks, {
    isPromotedToolBlock: (tools) => tools.some((tool) => isBotDmSendToTool(tool, dmTurn)),
  });
  assert.deepEqual(
    dmSegments.map((seg) => seg.kind),
    ['process', 'block', 'process', 'block'],
  );
  assert.equal(dmSegments[1].block.kind, 'tools');
  assert.equal(dmSegments[1].block.tools[0].id, 'tc_dm');

  const withoutDmTurn = chatTurnsWithoutBotDm(dmTurns)[1];
  const withoutDmTextBlocks = (withoutDmTurn.blocks ?? []).filter((block) => block.kind === 'text');
  assert.equal(withoutDmTextBlocks.length, 4);
  assert.equal(withoutDmTextBlocks[0].interim, true);
  assert.equal(withoutDmTextBlocks[1].interim, true);
  assert.equal(withoutDmTextBlocks[2].interim, true);
  assert.equal(withoutDmTextBlocks[3].interim, undefined);
});

test('settled turn empty-shell fallback promotes last interim text block and copy falls back to turn.text', () => {
  const turns = parseHistoryEntries([
    userEntry(1, 'Restart the background worker'),
    assistantEntry(2, [
      { type: 'text', text: 'Inspecting worker status.' },
      { type: 'toolCall', id: 'tc_1', name: 'bash', arguments: { command: 'worker status' } },
    ]),
    toolResultEntry(3, 'tc_1', 'bash', 'stopped'),
    assistantEntry(4, [
      { type: 'text', text: 'Restarting the worker now.' },
      { type: 'toolCall', id: 'tc_2', name: 'bash', arguments: { command: 'worker start' } },
    ]),
    toolResultEntry(5, 'tc_2', 'bash', 'running'),
  ]);

  const assistantTurn = turns[1];
  assert.equal(assistantTurn.blocks?.length, 4);
  assert.equal(assistantTurn.blocks[0].kind, 'text');
  assert.equal(assistantTurn.blocks[0].interim, true);
  assert.equal(assistantTurn.blocks[2].kind, 'text');
  assert.equal(assistantTurn.blocks[2].interim, true);

  const settledSegments = partitionAssistantTurnBlocks(assistantTurn.blocks, { isLive: false });
  assert.deepEqual(
    settledSegments.map((seg) => seg.kind),
    ['process', 'block', 'process'],
  );
  assert.deepEqual(settledSegments[0].blocks, [assistantTurn.blocks[0], assistantTurn.blocks[1]]);
  assert.equal(settledSegments[1].id, assistantTurn.blocks[2].id);
  assert.equal(settledSegments[1].block, assistantTurn.blocks[2]);
  assert.deepEqual(settledSegments[2].blocks, [assistantTurn.blocks[3]]);

  // Omitting options defaults to settled fallback behavior.
  assert.deepEqual(partitionAssistantTurnBlocks(assistantTurn.blocks), settledSegments);

  const strippedTurn = chatTurnsWithoutToolOutput(turns)[1];
  assert.equal(strippedTurn.blocks?.length, 2);
  const strippedSegments = partitionAssistantTurnBlocks(strippedTurn.blocks, { isLive: false });
  assert.deepEqual(
    strippedSegments.map((seg) => seg.kind),
    ['process', 'block'],
  );
  assert.deepEqual(strippedSegments[0].blocks, [strippedTurn.blocks[0]]);
  assert.equal(strippedSegments[1].block, strippedTurn.blocks[1]);

  // Single interim text block with no other blocks promotes to top-level with zero process rail.
  const singleTextSegments = partitionAssistantTurnBlocks([strippedTurn.blocks[0]], { isLive: false });
  assert.equal(singleTextSegments.length, 1);
  assert.equal(singleTextSegments[0].kind, 'block');
  assert.equal(singleTextSegments[0].block, strippedTurn.blocks[0]);

  assert.equal(resolveAssistantCopyText(assistantTurn), assistantTurn.text);
  assert.equal(assistantTurn.text, 'Inspecting worker status.\n\nRestarting the worker now.');

  // Tool/thinking-only settled turn with zero text blocks remains a single process segment.
  const noTextBlocks = [
    { id: 'th-1', kind: 'thinking', text: 'Internal check' },
    { id: 'tl-1', kind: 'tools', tools: [{ id: 'tc_only', name: 'ls', status: 'done', outcome: 'ok' }] },
  ];
  const noTextSegments = partitionAssistantTurnBlocks(noTextBlocks, { isLive: false });
  assert.equal(noTextSegments.length, 1);
  assert.equal(noTextSegments[0].kind, 'process');
  assert.deepEqual(noTextSegments[0].blocks, noTextBlocks);
});

test('live turn keeps interim text and running tool inside process without premature promotion', () => {
  const turns = parseHistoryEntries(
    [
      userEntry(1, 'Search for process rail references'),
      assistantEntry(2, [
        { type: 'text', text: 'Scanning repository files...' },
        { type: 'toolCall', id: 'tc_live', name: 'grep', arguments: { pattern: 'TurnProcessRail' } },
      ]),
    ],
    0,
    {
      isBusy: true,
      liveTools: [{ callId: 'tc_live', name: 'grep', status: 'running', output: '' }],
    },
  );

  const liveTurn = turns[1];
  assert.equal(liveTurn.blocks?.length, 2);
  assert.equal(liveTurn.blocks[0].kind, 'text');
  assert.equal(liveTurn.blocks[0].interim, true);
  assert.equal(liveTurn.blocks[1].kind, 'tools');
  assert.equal(liveTurn.blocks[1].tools[0].status, 'running');

  const liveSegments = partitionAssistantTurnBlocks(liveTurn.blocks, { isLive: true });
  assert.equal(liveSegments.length, 1);
  assert.equal(liveSegments[0].kind, 'process');
  assert.equal(liveSegments[0].id, `${liveTurn.blocks[0].id}-process`);
  assert.deepEqual(liveSegments[0].blocks, liveTurn.blocks);

  // Contrast: once settled, the same blocks promote the last text block out of the empty shell.
  const settledSegments = partitionAssistantTurnBlocks(liveTurn.blocks, { isLive: false });
  assert.deepEqual(
    settledSegments.map((seg) => seg.kind),
    ['block', 'process'],
  );
  assert.equal(settledSegments[0].block, liveTurn.blocks[0]);

  // Also verify liveGeneratingBlocks projection behaves identically while live.
  const genTurns = parseHistoryEntries([userEntry(10, 'List workspace')], 0, {
    isBusy: true,
    liveGeneratingBlocks: [
      { type: 'text', text: 'Listing workspace...' },
      { type: 'toolCall', callId: 'tc_gen', name: 'ls' },
    ],
    liveTools: [{ callId: 'tc_gen', name: 'ls', status: 'running', output: '' }],
  });
  const genTurn = genTurns[1];
  assert.equal(genTurn.blocks?.length, 2);
  assert.equal(genTurn.blocks[0].kind, 'text');
  assert.equal(genTurn.blocks[0].interim, true);
  const genSegments = partitionAssistantTurnBlocks(genTurn.blocks, { isLive: true });
  assert.equal(genSegments.length, 1);
  assert.equal(genSegments[0].kind, 'process');
  assert.deepEqual(genSegments[0].blocks, genTurn.blocks);
});

test('groupProcessTimelineSteps pairs narration with following blocks and handles leading tools or thinking', () => {
  const thinking0 = { id: 'th-0', kind: 'thinking', text: 'Initial reasoning' };
  const tools0 = {
    id: 'tl-0',
    kind: 'tools',
    tools: [{ id: 'tc_0', name: 'ls', status: 'done', outcome: 'ok' }],
  };
  const text1 = { id: 't-1', kind: 'text', text: 'Reading config.', entryId: '101', interim: true };
  const thinking1 = { id: 'th-1', kind: 'thinking', text: 'Checking keys' };
  const tools1 = {
    id: 'tl-1',
    kind: 'tools',
    tools: [{ id: 'tc_1', name: 'read', status: 'done', outcome: 'ok' }],
  };
  const text2 = { id: 't-2', kind: 'text', text: 'Running tests.', entryId: '102', interim: true };
  const tools2 = {
    id: 'tl-2',
    kind: 'tools',
    tools: [{ id: 'tc_2', name: 'bash', status: 'done', outcome: 'ok' }],
  };

  // Paired narrations with subsequent thinking/tools.
  const pairedSteps = groupProcessTimelineSteps([text1, thinking1, tools1, text2, tools2]);
  assert.equal(pairedSteps.length, 2);
  assert.equal(pairedSteps[0].id, 't-1');
  assert.equal(pairedSteps[0].text, 'Reading config.');
  assert.equal(pairedSteps[0].entryId, '101');
  assert.deepEqual(pairedSteps[0].blocks, [thinking1, tools1]);
  assert.equal(pairedSteps[1].id, 't-2');
  assert.equal(pairedSteps[1].text, 'Running tests.');
  assert.equal(pairedSteps[1].entryId, '102');
  assert.deepEqual(pairedSteps[1].blocks, [tools2]);

  // Leading thinking/tools with no preceding narration create a standalone step before narrated steps.
  const leadingSteps = groupProcessTimelineSteps([thinking0, tools0, text1, tools1]);
  assert.equal(leadingSteps.length, 2);
  assert.equal(leadingSteps[0].id, tools0.id);
  // A raw-only leading thought must not close the live tool or its containing process.
  const projected = [tools0, text1, tools1];
  assert.equal(leadingSteps[0].id, groupProcessTimelineSteps(projected)[0].id);
  assert.equal(
    partitionAssistantTurnBlocks([thinking0, ...projected])[0].id,
    partitionAssistantTurnBlocks(projected, { isLive: true })[0].id,
  );
  assert.equal(leadingSteps[0].text, undefined);
  assert.equal(leadingSteps[0].entryId, undefined);
  assert.deepEqual(leadingSteps[0].blocks, [thinking0, tools0]);
  assert.equal(leadingSteps[1].id, 't-1');
  assert.equal(leadingSteps[1].text, 'Reading config.');
  assert.equal(leadingSteps[1].entryId, '101');
  assert.deepEqual(leadingSteps[1].blocks, [tools1]);

  // Standalone leading tool with no thinking or narration.
  const toolOnlySteps = groupProcessTimelineSteps([tools0]);
  assert.equal(toolOnlySteps.length, 1);
  assert.equal(toolOnlySteps[0].id, 'tl-0');
  assert.equal(toolOnlySteps[0].text, undefined);
  assert.deepEqual(toolOnlySteps[0].blocks, [tools0]);

  // Consecutive interim text blocks (e.g. after chatTurnsWithoutToolOutput) become separate steps.
  const textOnlySteps = groupProcessTimelineSteps([text1, text2]);
  assert.equal(textOnlySteps.length, 2);
  assert.equal(textOnlySteps[0].id, 't-1');
  assert.equal(textOnlySteps[0].text, 'Reading config.');
  assert.deepEqual(textOnlySteps[0].blocks, []);
  assert.equal(textOnlySteps[1].id, 't-2');
  assert.equal(textOnlySteps[1].text, 'Running tests.');
  assert.deepEqual(textOnlySteps[1].blocks, []);

  assert.deepEqual(groupProcessTimelineSteps([]), []);
});

test('groupProcessTimelineSteps merges leading thinking into upcoming narration and handles screenshot, trailing, and standalone thinking cases', () => {
  const th0 = { id: 'th-0', kind: 'thinking', text: 'Pre-step thinking' };
  const th1 = { id: 'th-1', kind: 'thinking', text: 'Plan step 1' };
  const text1 = { id: 't-1', kind: 'text', text: 'Checking config.', entryId: '201', interim: true };
  const tools1 = {
    id: 'tl-1',
    kind: 'tools',
    tools: [{ id: 'tc_1', name: 'read', status: 'done', outcome: 'ok' }],
  };
  const th2 = { id: 'th-2', kind: 'thinking', text: 'Plan step 2' };
  const text2 = { id: 't-2', kind: 'text', text: 'Updating handler.', entryId: '202', interim: true };
  const tools2 = {
    id: 'tl-2',
    kind: 'tools',
    tools: [{ id: 'tc_2', name: 'edit', status: 'done', outcome: 'ok' }],
  };
  const th3 = { id: 'th-3', kind: 'thinking', text: 'Verify build' };
  const tools3 = {
    id: 'tl-3',
    kind: 'tools',
    tools: [{ id: 'tc_3', name: 'bash', status: 'done', outcome: 'ok' }],
  };
  const thEnd = { id: 'th-end', kind: 'thinking', text: 'Final reflection' };

  // Leading thinking before first narration merges into Step 1; th2 attaches to Step 2, not Step 1.
  const mergedSteps = groupProcessTimelineSteps([th1, text1, tools1, th2, text2, tools2]);
  assert.equal(mergedSteps.length, 2);
  assert.equal(mergedSteps[0].id, 't-1');
  assert.equal(mergedSteps[0].text, 'Checking config.');
  assert.equal(mergedSteps[0].entryId, '201');
  assert.deepEqual(mergedSteps[0].blocks, [th1, tools1]);
  assert.equal(mergedSteps[1].id, 't-2');
  assert.equal(mergedSteps[1].text, 'Updating handler.');
  assert.equal(mergedSteps[1].entryId, '202');
  assert.deepEqual(mergedSteps[1].blocks, [th2, tools2]);

  // Screenshot scenario: [th1, text1, tools1, th2, text2, tools2, th3, tools3] -> 2 steps.
  const screenshotSteps = groupProcessTimelineSteps([th1, text1, tools1, th2, text2, tools2, th3, tools3]);
  assert.equal(screenshotSteps.length, 2);
  assert.equal(screenshotSteps[0].id, 't-1');
  assert.equal(screenshotSteps[0].text, 'Checking config.');
  assert.deepEqual(screenshotSteps[0].blocks, [th1, tools1]);
  assert.equal(screenshotSteps[1].id, 't-2');
  assert.equal(screenshotSteps[1].text, 'Updating handler.');
  assert.deepEqual(screenshotSteps[1].blocks, [th2, tools2, th3, tools3]);

  // Multiple leading thinking blocks before first narration merge in order into Step 1.
  const multiLeadingSteps = groupProcessTimelineSteps([th0, th1, text1, tools1]);
  assert.equal(multiLeadingSteps.length, 1);
  assert.equal(multiLeadingSteps[0].id, 't-1');
  assert.deepEqual(multiLeadingSteps[0].blocks, [th0, th1, tools1]);

  // Trailing thinking with no subsequent narration attaches to the last step.
  const trailingSteps = groupProcessTimelineSteps([text1, tools1, thEnd]);
  assert.equal(trailingSteps.length, 1);
  assert.equal(trailingSteps[0].id, 't-1');
  assert.equal(trailingSteps[0].text, 'Checking config.');
  assert.deepEqual(trailingSteps[0].blocks, [tools1, thEnd]);

  // Standalone thinking-only creates 1 step with no text.
  const standaloneThinking = groupProcessTimelineSteps([th0]);
  assert.equal(standaloneThinking.length, 1);
  assert.equal(standaloneThinking[0].id, 'th-0');
  assert.equal(standaloneThinking[0].text, undefined);
  assert.equal(standaloneThinking[0].entryId, undefined);
  assert.deepEqual(standaloneThinking[0].blocks, [th0]);

  const multiStandaloneThinking = groupProcessTimelineSteps([th0, th1]);
  assert.equal(multiStandaloneThinking.length, 1);
  assert.equal(multiStandaloneThinking[0].id, 'th-0');
  assert.equal(multiStandaloneThinking[0].text, undefined);
  assert.deepEqual(multiStandaloneThinking[0].blocks, [th0, th1]);
});

test('summarizeProcessStep formats thinking count, semantic tool phrase, duration, live phrasing, and error count', () => {
  const { summarizeProcessStep } = loadTurnProcessRailModule();
  assert.equal(typeof summarizeProcessStep, 'function');

  // 1) Single thinking + 1 specialized tool with sub-second duration.
  const singleStepBlocks = [
    { id: 'th-1', kind: 'thinking', text: 'Plan' },
    {
      id: 'tl-1',
      kind: 'tools',
      tools: [{ id: 'tc-1', name: 'bash', status: 'done', outcome: 'ok', durationMs: 420 }],
    },
  ];
  assert.deepEqual(summarizeProcessStep(singleStepBlocks, false, zh), {
    summaryText: '思考过程 · 运行了 1 条命令',
    durationLabel: '420ms',
    thinkingCount: 1,
    toolCount: 1,
    errorCount: 0,
    hasStepRunning: false,
  });
  assert.deepEqual(summarizeProcessStep(singleStepBlocks, false, en), {
    summaryText: 'Thinking · Ran 1 command',
    durationLabel: '420ms',
    thinkingCount: 1,
    toolCount: 1,
    errorCount: 0,
    hasStepRunning: false,
  });

  // 2) Multiple thinking blocks + multiple tools + summed duration ignoring non-positive/NaN values.
  const multiStepBlocks = [
    { id: 'th-1', kind: 'thinking', text: 'First' },
    {
      id: 'tl-1',
      kind: 'tools',
      tools: [
        { id: 'tc-1', name: 'bash', status: 'done', outcome: 'ok', durationMs: 1200 },
        { id: 'tc-2', name: 'bash', status: 'done', outcome: 'ok', durationMs: 0 },
      ],
    },
    { id: 'th-2', kind: 'thinking', text: 'Second' },
    {
      id: 'tl-2',
      kind: 'tools',
      tools: [
        { id: 'tc-3', name: 'read', status: 'done', outcome: 'ok', durationMs: 800 },
        { id: 'tc-4', name: 'read', status: 'done', outcome: 'ok', durationMs: Number.NaN },
      ],
    },
  ];
  assert.deepEqual(summarizeProcessStep(multiStepBlocks, false, zh), {
    summaryText: '2 次思考 · 运行了 2 条命令，读取了 2 个文件',
    durationLabel: '2s',
    thinkingCount: 2,
    toolCount: 4,
    errorCount: 0,
    hasStepRunning: false,
  });
  assert.deepEqual(summarizeProcessStep(multiStepBlocks, false, en), {
    summaryText: '2 thoughts · Ran 2 commands and read 2 files',
    durationLabel: '2s',
    thinkingCount: 2,
    toolCount: 4,
    errorCount: 0,
    hasStepRunning: false,
  });

  // 3) Multiple thinking blocks only (no tools).
  const multiThinkingOnly = [
    { id: 'th-a', kind: 'thinking', text: 'A' },
    { id: 'th-b', kind: 'thinking', text: 'B' },
  ];
  assert.deepEqual(summarizeProcessStep(multiThinkingOnly, false, zh), {
    summaryText: '2 次思考',
    durationLabel: null,
    thinkingCount: 2,
    toolCount: 0,
    errorCount: 0,
    hasStepRunning: false,
  });
  assert.deepEqual(summarizeProcessStep(multiThinkingOnly, false, en), {
    summaryText: '2 thoughts',
    durationLabel: null,
    thinkingCount: 2,
    toolCount: 0,
    errorCount: 0,
    hasStepRunning: false,
  });

  // 4) Live running step shows progressive running phrase, hides duration, and preserves error count.
  const liveStepBlocks = [
    { id: 'th-live', kind: 'thinking', text: 'Debugging' },
    {
      id: 'tl-live',
      kind: 'tools',
      tools: [
        { id: 'tc-done', name: 'read', status: 'done', outcome: 'ok', durationMs: 500 },
        { id: 'tc-run', name: 'bash', status: 'running' },
        { id: 'tc-err', name: 'grep', status: 'error', outcome: 'error', durationMs: 250 },
      ],
    },
  ];
  assert.deepEqual(summarizeProcessStep(liveStepBlocks, true, zh), {
    summaryText: '正在运行 1 条命令',
    durationLabel: null,
    thinkingCount: 1,
    toolCount: 3,
    errorCount: 1,
    hasStepRunning: true,
  });
  assert.deepEqual(summarizeProcessStep(liveStepBlocks, true, en), {
    summaryText: 'Running 1 command',
    durationLabel: null,
    thinkingCount: 1,
    toolCount: 3,
    errorCount: 1,
    hasStepRunning: true,
  });

  // 5) Completed earlier step during a live turn uses settled phrasing, duration, and error count.
  const settledDuringLive = [
    {
      id: 'tl-settled',
      kind: 'tools',
      tools: [
        { id: 'tc-r', name: 'read', status: 'done', outcome: 'ok', durationMs: 1450 },
        { id: 'tc-e', name: 'edit', status: 'error', outcome: 'error', durationMs: 300 },
      ],
    },
  ];
  assert.deepEqual(summarizeProcessStep(settledDuringLive, true, zh), {
    summaryText: '读取了 1 个文件，修改了 1 个文件',
    durationLabel: '1.8s',
    thinkingCount: 0,
    toolCount: 2,
    errorCount: 1,
    hasStepRunning: false,
  });
  assert.deepEqual(summarizeProcessStep(settledDuringLive, true, en), {
    summaryText: 'Read 1 file and edited 1 file',
    durationLabel: '1.8s',
    thinkingCount: 0,
    toolCount: 2,
    errorCount: 1,
    hasStepRunning: false,
  });

  // 6) Generic tools & codemode child expansion + minute duration formatting.
  const genericBlocks = [
    {
      id: 'tl-gen',
      kind: 'tools',
      tools: [
        { id: 'tc-g1', name: 'custom_alpha', status: 'done', outcome: 'ok', durationMs: 65_000 },
        { id: 'tc-g2', name: 'custom_beta', status: 'done', outcome: 'ok' },
      ],
    },
  ];
  assert.deepEqual(summarizeProcessStep(genericBlocks, false, zh), {
    summaryText: '调用了 2 个工具',
    durationLabel: '1m 05s',
    thinkingCount: 0,
    toolCount: 2,
    errorCount: 0,
    hasStepRunning: false,
  });

  const codemodeLiveBlocks = [
    {
      id: 'tl-cm',
      kind: 'tools',
      tools: [
        {
          id: 'tc-cm',
          name: 'codemode',
          status: 'running',
          children: [
            { id: 'tc-cm-1', name: 'read', status: 'done', outcome: 'ok' },
            { id: 'tc-cm-2', name: 'bash', status: 'running' },
          ],
        },
      ],
    },
  ];
  assert.deepEqual(summarizeProcessStep(codemodeLiveBlocks, true, zh), {
    summaryText: '正在运行 1 条命令',
    durationLabel: null,
    thinkingCount: 0,
    toolCount: 2,
    errorCount: 0,
    hasStepRunning: true,
  });

  // 7) Empty blocks fallback.
  assert.equal(summarizeProcessStep([], true, zh).summaryText, '执行中');
  assert.equal(summarizeProcessStep([], true, en).summaryText, 'Working');
  assert.equal(summarizeProcessStep([], false, zh).summaryText, '过程记录');
  assert.equal(summarizeProcessStep([], false, en).summaryText, 'Process');
});

test('TurnProcessRail renders per-step process collapsed by default (even when live or errored), avoids double-wrapping single thinking, and honors forceExpand', () => {
  const { TurnProcessRail } = loadTurnProcessRailModule();
  const renderToolBlock = (block) =>
    React.createElement('div', { 'data-rendered-tool-block': block.id }, block.tools.map((tool) => tool.id).join(','));

  // 1) Screenshot scenario (settled): 2 steps, no orphan leading dot, both steps collapsed by default.
  const settledBlocks = [
    { id: 'th-1', kind: 'thinking', text: 'Plan 1' },
    { id: 't-1', kind: 'text', text: 'Inspecting files.', interim: true },
    {
      id: 'tl-1',
      kind: 'tools',
      tools: [{ id: 'tc-1', name: 'read', status: 'done', outcome: 'ok', durationMs: 420 }],
    },
    { id: 'th-2', kind: 'thinking', text: 'Plan 2' },
    { id: 't-2', kind: 'text', text: 'Running checks.', interim: true },
    {
      id: 'tl-2',
      kind: 'tools',
      tools: [{ id: 'tc-2', name: 'bash', status: 'done', outcome: 'ok', durationMs: 1200 }],
    },
    { id: 'th-3', kind: 'thinking', text: 'Follow-up' },
    {
      id: 'tl-3',
      kind: 'tools',
      tools: [{ id: 'tc-3', name: 'grep', status: 'done', outcome: 'ok', durationMs: 300 }],
    },
  ];
  const settledHtml = renderToStaticMarkup(
    React.createElement(TurnProcessRail, {
      blocks: settledBlocks,
      isLive: false,
      renderToolBlock,
      t: zh,
    }),
  );

  const settledTrigger = findTagsByClass(settledHtml, 'button', 'turn-process-trigger')[0];
  assert.equal(getAttr(settledTrigger, 'aria-expanded'), 'false');
  assert.equal(getAttr(settledTrigger, 'title'), '读取了 1 个文件，运行了 1 条命令，搜索了 1 次 · 2 步');
  assert.equal(findTagsByClass(settledHtml, 'div', 'turn-process-step').length, 2);
  const settledStepToggles = findTagsByClass(settledHtml, 'button', 'turn-process-step-toggle');
  const settledStepCollapses = findTagsByClass(settledHtml, 'div', 'turn-process-step-collapse');
  const settledStepChevrons = findTagsByClass(settledHtml, 'svg', 'turn-process-step-chevron');
  assert.equal(settledStepToggles.length, 2);
  assert.equal(settledStepCollapses.length, 2);
  assert.equal(settledStepChevrons.length, 2);
  for (let i = 0; i < 2; i += 1) {
    assert.equal(getAttr(settledStepToggles[i], 'aria-expanded'), 'false');
    assert.equal(getAttr(settledStepToggles[i], 'aria-controls'), getAttr(settledStepCollapses[i], 'id'));
    assert.equal(hasClassToken(settledStepCollapses[i], 'is-open'), false);
    assert.equal(getAttr(settledStepCollapses[i], 'aria-hidden'), 'true');
    assert.equal(getAttr(settledStepCollapses[i], 'inert'), '');
    assert.equal(hasClassToken(settledStepChevrons[i], 'is-open'), false);
  }
  assert.ok(settledHtml.includes('思考过程 · 读取了 1 个文件'));
  assert.ok(settledHtml.includes('420ms'));
  assert.ok(settledHtml.includes('2 次思考 · 运行了 1 条命令，搜索了 1 次'));
  assert.ok(settledHtml.includes('1.5s'));

  // 2) Live + error: keep both levels folded and include past failures without repeating the running tool.
  const liveAndErrorBlocks = [
    { id: 't-err', kind: 'text', text: 'Trying patch.', interim: true },
    {
      id: 'tl-err',
      kind: 'tools',
      tools: [{ id: 'tc-err', name: 'edit', status: 'error', outcome: 'error', durationMs: 350 }],
    },
    { id: 't-run', kind: 'text', text: 'Re-running command.', interim: true },
    {
      id: 'tl-run',
      kind: 'tools',
      tools: [{ id: 'tc-run', name: 'bash', status: 'running' }],
    },
  ];
  const liveHtml = renderToStaticMarkup(
    React.createElement(TurnProcessRail, {
      blocks: liveAndErrorBlocks,
      isLive: true,
      renderToolBlock,
      t: zh,
    }),
  );
  const outerTrigger = findTagsByClass(liveHtml, 'button', 'turn-process-trigger')[0];
  const outerCollapse = findTagsByClass(liveHtml, 'div', 'turn-process-collapse')[0];
  assert.equal(getAttr(outerTrigger, 'aria-expanded'), 'false');
  assert.equal(getAttr(outerTrigger, 'aria-controls'), getAttr(outerCollapse, 'id'));
  assert.equal(getAttr(outerTrigger, 'title'), '过程记录 · 2 步 · 2 次工具 · 1 失败');
  assert.equal(hasClassToken(outerCollapse, 'is-open'), false);
  assert.equal(getAttr(outerCollapse, 'aria-hidden'), 'true');
  assert.equal(getAttr(outerCollapse, 'inert'), '');
  assert.doesNotMatch(outerCollapse, /\shidden(?:=|\s|>)/);
  assert.match(liveHtml, /class="turn-process-title">过程记录</);
  assert.match(liveHtml, /class="turn-process-error tabular-nums">1 失败</);

  const stepProcesses = findTagsByClass(liveHtml, 'div', 'turn-process-step-process');
  assert.equal(stepProcesses.length, 2);
  assert.equal(hasClassToken(stepProcesses[0], 'is-error'), true);
  assert.equal(hasClassToken(stepProcesses[0], 'is-running'), false);
  assert.equal(hasClassToken(stepProcesses[1], 'is-running'), true);
  assert.equal(hasClassToken(stepProcesses[1], 'is-error'), false);

  const liveStepToggles = findTagsByClass(liveHtml, 'button', 'turn-process-step-toggle');
  const liveStepCollapses = findTagsByClass(liveHtml, 'div', 'turn-process-step-collapse');
  for (let i = 0; i < 2; i += 1) {
    assert.equal(getAttr(liveStepToggles[i], 'aria-expanded'), 'false');
    assert.equal(hasClassToken(liveStepCollapses[i], 'is-open'), false);
    assert.equal(getAttr(liveStepCollapses[i], 'aria-hidden'), 'true');
  }
  assert.doesNotMatch(liveHtml, /turn-process-(?:step-)?live-dot/);
  assert.ok(liveHtml.includes('1 失败'));
  assert.ok(liveHtml.includes('正在运行 1 条命令'));

  // 3) Multiple thinking blocks (no tools) DO collapse under a step toggle; single thinking-only does NOT double-wrap.
  const multiThinkingHtml = renderToStaticMarkup(
    React.createElement(TurnProcessRail, {
      blocks: [
        { id: 't-m', kind: 'text', text: 'Analyzing options.', interim: true },
        { id: 'th-m1', kind: 'thinking', text: 'Option A' },
        { id: 'th-m2', kind: 'thinking', text: 'Option B' },
      ],
      isLive: false,
      renderToolBlock,
      t: zh,
    }),
  );
  assert.equal(findTagsByClass(multiThinkingHtml, 'button', 'turn-process-step-toggle').length, 1);
  assert.equal(getAttr(findTagsByClass(multiThinkingHtml, 'button', 'turn-process-step-toggle')[0], 'aria-expanded'), 'false');
  assert.ok(multiThinkingHtml.includes('2 次思考'));
  assert.equal(findTagsByClass(multiThinkingHtml, 'details', 'turn-thinking-disclosure').length, 2);

  for (const singleThinkingBlocks of [
    [
      { id: 't-s', kind: 'text', text: 'Thinking it through.', interim: true },
      { id: 'th-s', kind: 'thinking', text: 'Single thought' },
    ],
    [{ id: 'th-only', kind: 'thinking', text: 'Standalone single thought' }],
  ]) {
    const singleHtml = renderToStaticMarkup(
      React.createElement(TurnProcessRail, {
        blocks: singleThinkingBlocks,
        isLive: false,
        renderToolBlock,
        t: zh,
      }),
    );
    assert.equal(findTagsByClass(singleHtml, 'details', 'turn-thinking-disclosure').length, 1);
    assert.equal(findTagsByClass(singleHtml, 'div', 'turn-process-step-process').length, 0);
    assert.equal(findTagsByClass(singleHtml, 'button', 'turn-process-step-toggle').length, 0);
    assert.equal(findTagsByClass(singleHtml, 'div', 'turn-process-step-collapse').length, 0);
  }

  // 4) Standalone tool-only step without step.text renders dot + step toggle cleanly without empty text container.
  const toolOnlyHtml = renderToStaticMarkup(
    React.createElement(TurnProcessRail, {
      blocks: [
        {
          id: 'tl-only',
          kind: 'tools',
          tools: [{ id: 'tc-only', name: 'ls', status: 'done', outcome: 'ok', durationMs: 80 }],
        },
      ],
      isLive: false,
      renderToolBlock,
      t: zh,
    }),
  );
  assert.equal(findTagsByClass(toolOnlyHtml, 'span', 'turn-process-step-dot').length, 1);
  assert.equal(findTagsByClass(toolOnlyHtml, 'div', 'turn-process-step-text').length, 0);
  assert.equal(findTagsByClass(toolOnlyHtml, 'button', 'turn-process-step-toggle').length, 1);
  assert.ok(toolOnlyHtml.includes('查看了 1 个目录'));

  // 5) forceExpand opens both outer rail and per-step process blocks.
  const forcedHtml = renderToStaticMarkup(
    React.createElement(TurnProcessRail, {
      blocks: settledBlocks,
      isLive: false,
      forceExpand: true,
      renderToolBlock,
      t: zh,
    }),
  );
  assert.equal(getAttr(findTagsByClass(forcedHtml, 'button', 'turn-process-trigger')[0], 'aria-expanded'), 'true');
  assert.equal(hasClassToken(findTagsByClass(forcedHtml, 'div', 'turn-process-collapse')[0], 'is-open'), true);
  assert.equal(getAttr(findTagsByClass(forcedHtml, 'div', 'turn-process-collapse')[0], 'inert'), null);
  for (const toggle of findTagsByClass(forcedHtml, 'button', 'turn-process-step-toggle')) {
    assert.equal(getAttr(toggle, 'aria-expanded'), 'true');
  }
  for (const collapse of findTagsByClass(forcedHtml, 'div', 'turn-process-step-collapse')) {
    assert.equal(hasClassToken(collapse, 'is-open'), true);
    assert.equal(getAttr(collapse, 'aria-hidden'), null);
    assert.equal(getAttr(collapse, 'inert'), null);
  }
  for (const chevron of findTagsByClass(forcedHtml, 'svg', 'turn-process-step-chevron')) {
    assert.equal(hasClassToken(chevron, 'is-open'), true);
  }
});

test('AssistantTurnBody keeps the live title stable between calls and opens only on opt-out or search', () => {
  const { AssistantTurnBody } = loadTurnProcessRailModule();
  const render = (overrides) => renderToStaticMarkup(React.createElement(AssistantTurnBody, {
    turn: {
      id: 'turn-live', role: 'assistant', text: '',
      blocks: [{ id: 'tl', kind: 'tools', tools: [{ id: 'tc', name: 'read', status: 'done' }] }],
    },
    insideDm: false, hideToolOutput: false, collapseBotDm: true, scopeKey: 'scope', active: true,
    isLive: true, collapseToolOutput: true, t: en,
    ...overrides,
  }));
  for (const [props, outerOpen, stepOpen] of [
    [{}, false, false],
    [{ collapseToolOutput: false }, true, false],
    [{ collapseToolOutput: false, isLive: false }, false, false],
    [{ forceExpand: true }, true, true],
  ]) {
    const html = render(props);
    const trigger = findTagsByClass(html, 'button', 'turn-process-trigger')[0];
    const step = findTagsByClass(html, 'button', 'turn-process-step-toggle')[0];
    assert.equal(getAttr(trigger, 'title'), props.isLive === false ? 'Read 1 file' : 'Process · 1 tool');
    assert.equal(getAttr(trigger, 'aria-expanded'), String(outerOpen));
    assert.equal(getAttr(step, 'aria-expanded'), String(stepOpen));
    assert.equal(getAttr(findTagsByClass(html, 'div', 'turn-process-collapse')[0], 'inert'), outerOpen ? null : '');
  }
});

test('AssistantTurnBody renders 3+ process tools directly and keeps promoted tools separate', () => {
  const { AssistantTurnBody } = loadTurnProcessRailModule();

  const threeProcessTools = [
    { id: 'tc-1', name: 'read', status: 'done', outcome: 'ok', durationMs: 100 },
    { id: 'tc-2', name: 'grep', status: 'done', outcome: 'ok', durationMs: 120 },
    { id: 'tc-3', name: 'bash', status: 'done', outcome: 'ok', durationMs: 200 },
  ];
  const turnWithManyTools = {
    id: 'turn-1',
    role: 'assistant',
    entryId: 10,
    text: 'Done.',
    blocks: [
      { id: 't-1', kind: 'text', text: 'Inspecting project.', interim: true },
      { id: 'tl-1', kind: 'tools', tools: threeProcessTools },
      { id: 't-final', kind: 'text', text: 'Done.' },
    ],
  };

  // When !hideToolOutput, 3+ tools inside TurnProcessRail render directly as ToolCallCard items (no TurnToolCallsSection wrapper).
  const normalHtml = renderToStaticMarkup(
    React.createElement(AssistantTurnBody, {
      turn: turnWithManyTools,
      isLive: false,
      insideDm: false,
      collapseToolOutput: true,
      hideToolOutput: false,
      collapseBotDm: true,
      scopeKey: 'scope-1',
      active: true,
      t: zh,
    }),
  );
  assert.equal((normalHtml.match(/data-mock-tool-card="/g) ?? []).length, 3);
  assert.equal((normalHtml.match(/data-mock-tool-calls-section="/g) ?? []).length, 0);
  assert.equal((normalHtml.match(/data-collapse-output="true"/g) ?? []).length, 3);
  assert.equal(
    getAttr(findTagsByClass(normalHtml, 'button', 'turn-process-step-toggle')[0], 'aria-expanded'),
    'false',
  );

  // When hideToolOutput is true, renderProcessToolBlock still delegates to TurnToolCallsSection (presentationOnly).
  const hiddenHtml = renderToStaticMarkup(
    React.createElement(AssistantTurnBody, {
      turn: turnWithManyTools,
      isLive: false,
      insideDm: false,
      collapseToolOutput: true,
      hideToolOutput: true,
      collapseBotDm: true,
      scopeKey: 'scope-1',
      active: true,
      t: zh,
    }),
  );
  assert.equal((hiddenHtml.match(/data-mock-tool-calls-section="3"/g) ?? []).length, 1);
  assert.equal((hiddenHtml.match(/data-presentation-only="true"/g) ?? []).length, 1);

  // Promoted interactive tools remain outside TurnProcessRail via TurnToolCallsSection while process tools stay direct.
  const turnWithPromoted = {
    id: 'turn-2',
    role: 'assistant',
    entryId: 11,
    text: 'Confirmed.',
    blocks: [
      { id: 't-1', kind: 'text', text: 'Gathering inputs.', interim: true },
      { id: 'tl-1', kind: 'tools', tools: threeProcessTools },
      {
        id: 'tl-qa',
        kind: 'tools',
        tools: [
          {
            id: 'tc-qa',
            name: 'ask_user_question',
            status: 'done',
            outcome: 'ok',
            presentation: { kind: 'questionnaire', requestId: 'q1' },
          },
        ],
      },
      { id: 't-final', kind: 'text', text: 'Confirmed.' },
    ],
  };
  const promotedHtml = renderToStaticMarkup(
    React.createElement(AssistantTurnBody, {
      turn: turnWithPromoted,
      isLive: false,
      insideDm: false,
      collapseToolOutput: false,
      hideToolOutput: false,
      collapseBotDm: true,
      scopeKey: 'scope-1',
      active: true,
      t: zh,
    }),
  );
  assert.equal((promotedHtml.match(/data-mock-tool-card="/g) ?? []).length, 3);
  assert.equal((promotedHtml.match(/data-mock-tool-calls-section="1"/g) ?? []).length, 1);

  const livePromotedHtml = renderToStaticMarkup(
    React.createElement(AssistantTurnBody, {
      turn: {
        ...turnWithPromoted,
        blocks: [
          ...turnWithPromoted.blocks.slice(0, 2),
          {
            id: 'tl-unlock', kind: 'tools',
            tools: [{
              id: 'tc-unlock', name: 'vault', status: 'running', presentationLive: true,
              presentation: { kind: 'vault-unlock', status: 'pending' },
            }],
          },
        ],
      },
      isLive: true,
      insideDm: false,
      collapseToolOutput: true,
      hideToolOutput: true,
      collapseBotDm: true,
      scopeKey: 'scope-1',
      active: true,
      t: en,
    }),
  );
  const trigger = findTagsByClass(livePromotedHtml, 'button', 'turn-process-trigger')[0];
  assert.equal(getAttr(trigger, 'aria-expanded'), 'false');
  assert.equal(getAttr(trigger, 'title'), 'Process · 1 step · 3 tools');
  assert.match(livePromotedHtml, /data-mock-tool-calls-section="1" data-presentation-only="true"/);
  assert.doesNotMatch(livePromotedHtml, /data-mock-tool-card=/);
});

test('AssistantTurnBody renders non-blocking turn notices on succeeded replies in both blocks and fallback modes without polluting copied text', () => {
  const { AssistantTurnBody } = loadTurnProcessRailModule();
  const baseProps = {
    insideDm: false,
    collapseToolOutput: false,
    hideToolOutput: false,
    collapseBotDm: true,
    scopeKey: 'scope-1',
  };

  const blocksTurn = {
    id: 'a-blocks',
    role: 'assistant',
    entryId: 12,
    text: 'Here is your normal answer.',
    blocks: [{ id: 'b1', kind: 'text', text: 'Here is your normal answer.' }],
    notices: [{ capability: 'hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'recall_and_retain' }],
  };
  assert.equal(resolveAssistantCopyText(blocksTurn), 'Here is your normal answer.');

  const zhHtml = renderToStaticMarkup(
    React.createElement(AssistantTurnBody, { ...baseProps, turn: blocksTurn, isLive: false, active: false, t: zh }),
  );
  assert.match(zhHtml, /Here is your normal answer\./);
  assert.match(zhHtml, /class="turn-notices"/);
  assert.match(zhHtml, /data-turn-notice-code="MEMORY_UNAVAILABLE"/);
  assert.match(zhHtml, /role="note"/);
  assert.doesNotMatch(zhHtml, /aria-live=/);
  assert.match(zhHtml, /本轮记忆不可用，未能读取也未能保存本轮记忆，聊天正常继续。/);

  const fallbackLiveTurn = {
    id: 'a-fallback',
    role: 'assistant',
    entryId: 13,
    text: 'Streaming answer.',
    notices: [{ capability: 'hindsight', code: 'MEMORY_RECALL_UNAVAILABLE', impact: 'recall_only' }],
  };
  const enLiveHtml = renderToStaticMarkup(
    React.createElement(AssistantTurnBody, { ...baseProps, turn: fallbackLiveTurn, isLive: true, active: true, t: en }),
  );
  assert.match(enLiveHtml, /Streaming answer\./);
  assert.match(enLiveHtml, /role="status"/);
  assert.match(enLiveHtml, /aria-live="polite"/);
  assert.match(enLiveHtml, /saving could not be confirmed/);
});

test('both disclosure levels honor manual choices and listen for bubbling find matches only while closed', () => {
  const railSrc = readRepoText('../src/TurnProcessRail.tsx');
  assert.equal(findHighlight.REVEAL_MATCH_EVENT, 'pibot:reveal-match');
  const disclosure = extractBlockByPrefix(railSrc, 'function useProcessDisclosure(');
  assert.equal((railSrc.match(/= useProcessDisclosure\(/g) ?? []).length, 2);
  assert.match(disclosure, /const expanded = userOpen \?\? defaultOpen;/);
  assert.match(disclosure, /onClick: \(\) => setUserOpen\(!expanded\)/);
  assert.match(disclosure, /if \(!el \|\| expanded\) return;/);
  assert.match(disclosure, /const onRevealMatch = \(\) => setUserOpen\(true\);/);
  assert.match(disclosure, /el\.addEventListener\(REVEAL_MATCH_EVENT, onRevealMatch\)/);
  assert.match(disclosure, /return \(\) => el\.removeEventListener\(REVEAL_MATCH_EVENT, onRevealMatch\)/);
});

test('turn-process-rail.css defines per-step collapse, pointer, and reduced-motion rules with zero raw color literals', () => {
  const css = readRepoText('../src/turn-process-rail.css');

  assert.equal(
    countCssLiterals(css, 'web/src/turn-process-rail.css'),
    0,
    'web/src/turn-process-rail.css must use design-system tokens with zero raw color literals',
  );

  for (const selector of [
    /\.turn-process-step-process\b/,
    /\.turn-process-step-process\.is-running\b/,
    /\.turn-process-step-process\.is-error\b/,
    /\.turn-process-step-toggle\b/,
    /\.turn-process-step-toggle\[aria-expanded="true"\]/,
    /\.turn-process-step-toggle:focus-visible\b/,
    /\.turn-process-step-chevron\b/,
    /\.turn-process-step-chevron\.is-open\b/,
    /\.turn-process-trigger:focus-visible\b/,
    /\.turn-process-error\b/,
    /\.turn-process-step-summary\b/,
    /\.turn-process-step-sep\b/,
    /\.turn-process-step-duration\b/,
    /\.turn-process-step-error\b/,
    /\.turn-process-step-collapse\b/,
    /\.turn-process-step-body\b/,
    /\.turn-notices\b/,
    /\.turn-notice-item\b/,
    /\.turn-notice-icon\b/,
    /\.turn-notice-text\b/,
  ]) {
    assert.match(css, selector, `Expected ${selector} in web/src/turn-process-rail.css`);
  }

  assert.match(
    css,
    /\.turn-process-collapse:not\(\.is-open\),\s*\.turn-process-step-collapse:not\(\.is-open\)\s*\{\s*display:\s*none;/,
  );
  assert.doesNotMatch(css, /grid-template-rows|turn-process-dot-pulse|turn-process-(?:step-)?live-dot/);
  for (const selector of ['.turn-process-title', '.turn-process-meta']) {
    const rule = extractAtRuleBlock(css, `${selector} {`);
    assert.match(rule, /white-space:\s*nowrap;/);
    assert.match(rule, /text-overflow:\s*ellipsis;/);
  }

  // Per-step collapse rules must not rely on :has() for WebView baseline compatibility.
  assert.doesNotMatch(css, /\.turn-process-step-(?:process|toggle|collapse|body)[^\n{]*:has\(/);
  assert.doesNotMatch(css, /:has\([^)]*\.turn-process-step-(?:process|toggle|collapse|body)/);

  const fineHoverBlock = extractAtRuleBlock(css, '@media (hover: hover) and (pointer: fine)');
  assert.match(fineHoverBlock, /\.turn-process-step-toggle:hover\b/);

  const coarseBlock = extractAtRuleBlock(css, '@media (pointer: coarse)');
  assert.match(coarseBlock, /\.turn-process-step-toggle\s*\{[\s\S]*?min-height:\s*32px;/);

  const reducedMotionBlock = extractAtRuleBlock(css, '@media (prefers-reduced-motion: reduce)');
  for (const selector of [
    /\.turn-process-step-toggle\b/,
    /\.turn-process-step-chevron\b/,
    /\.turn-process-trigger\b/,
    /\.turn-process-chevron\b/,
    /\.turn-process-step-toggle:active\b/,
    /\.turn-process-trigger:active\b/,
  ]) {
    assert.match(
      reducedMotionBlock,
      selector,
      `Expected ${selector} inside @media (prefers-reduced-motion: reduce)`,
    );
  }
});
