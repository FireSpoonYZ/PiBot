import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activeLiveToolName,
  collectTurnTools,
  countAssistantToolCalls,
  selectActiveLiveTool,
} from '../src/liveToolActivity.ts';

test('countAssistantToolCalls prefers turn tools and falls back to ordered tool blocks without flattening approval parents', () => {
  const wrapper = { name: 'codemode', children: [{ name: 'read' }, { name: 'edit' }] };
  const turn = {
    role: 'assistant',
    tools: [],
    blocks: [
      { kind: 'tools', tools: [wrapper] },
      { kind: 'text', text: 'next' },
      { kind: 'tools', tools: [{ name: 'codemode' }] },
    ],
  };
  assert.equal(collectTurnTools(turn)[0], wrapper);
  assert.equal(countAssistantToolCalls(turn), 3);
  turn.tools = [wrapper];
  assert.equal(collectTurnTools(turn), turn.tools);
  assert.equal(countAssistantToolCalls(turn), 2);
  assert.equal(countAssistantToolCalls({ ...turn, role: 'user' }), 0);
});

test('countAssistantToolCalls takes the larger projection, excluding only codemode wrappers with children', () => {
  const live = [
    { name: 'read', callId: 'a', parentCallId: 'cm', status: 'done' },
    { name: 'codemode', callId: 'cm' },
    { name: 'edit', callId: 'b', parentCallId: 'cm', status: 'running' },
    { name: 'codemode', callId: 'solo' },
  ];
  const turn = { role: 'assistant', tools: [{ name: 'read' }, { name: 'edit' }] };
  assert.equal(countAssistantToolCalls(undefined, live), 3);
  assert.equal(countAssistantToolCalls(turn, live), 3);
  assert.equal(countAssistantToolCalls(turn, live.slice(0, 3)), 2);
  assert.equal(countAssistantToolCalls(turn, live.slice(0, 1)), 2);
  assert.equal(countAssistantToolCalls(undefined, [null, { name: ' ' }]), 0);
});

function legacyHostActiveToolName(tools, busy, liveGeneratingText) {
  const arr = Array.isArray(tools) ? tools : [];
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const slot = arr[i];
    const name = typeof slot?.name === 'string' ? slot.name.trim() : '';
    const status = typeof slot?.status === 'string' ? slot.status : '';
    if (name && (status === 'running' || status === 'pending' || status === 'started' || !status)) {
      return name;
    }
  }
  const last = arr[arr.length - 1];
  const lastName = typeof last?.name === 'string' ? last.name.trim() : '';
  return lastName && busy && !liveGeneratingText ? lastName : null;
}

function legacyChatTranscriptActiveToolName(tools, isBusy, liveGeneratingText) {
  const arr = Array.isArray(tools) ? tools : [];
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const name = typeof arr[i]?.name === 'string' ? arr[i].name.trim() : '';
    if (name && arr[i]?.status !== 'done') return name;
  }
  const last = arr[arr.length - 1];
  const lastName = typeof last?.name === 'string' ? last.name.trim() : '';
  return lastName && isBusy && !liveGeneratingText ? lastName : null;
}

function legacyDmScopeActiveToolName(tools, parseBusy, liveGeneratingText) {
  if (!parseBusy) return null;
  const arr = Array.isArray(tools) ? tools : [];
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const name = typeof arr[i]?.name === 'string' ? arr[i].name.trim() : '';
    if (name && arr[i]?.status !== 'done') return name;
  }
  const last = arr[arr.length - 1];
  const lastName = typeof last?.name === 'string' ? last.name.trim() : '';
  return lastName && !liveGeneratingText.trim() ? lastName : null;
}

function legacyPetExtractActiveToolName(tools) {
  if (!Array.isArray(tools)) return null;
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const tool = tools[i];
    if (!tool || tool.status !== 'running') continue;
    const name = typeof tool.name === 'string' ? tool.name.trim() : '';
    if (name) return name;
  }
  return null;
}

test('selectActiveLiveTool handles empty/malformed inputs, pending toggle, missing status, and linger rules', () => {
  assert.equal(selectActiveLiveTool(null), null);
  assert.equal(selectActiveLiveTool(undefined), null);
  assert.equal(selectActiveLiveTool([]), null);
  assert.equal(selectActiveLiveTool('not-an-array'), null);

  // Missing status record treated as active when includePending=true, ignored when includePending=false
  assert.equal(activeLiveToolName([{ name: 'read' }]), 'read');
  assert.equal(activeLiveToolName([{ name: 'read' }], { includePending: false }), null);

  // Pending included by default, skipped when includePending=false
  const mixed = [
    { name: 'bash', status: 'done', callId: 'c1' },
    { name: 'grep', status: 'running', callId: 'c2' },
    { name: 'edit', status: 'pending', callId: 'c3' },
  ];
  assert.equal(activeLiveToolName(mixed), 'edit');
  assert.equal(activeLiveToolName(mixed, { includePending: false }), 'grep');

  // Settled linger toggle × busy × whitespace generatingText
  const allDone = [
    { name: 'read', status: 'done', callId: 'c1' },
    { name: 'edit', status: 'done', callId: 'c2' },
  ];
  assert.equal(selectActiveLiveTool(allDone), null);
  assert.deepEqual(
    selectActiveLiveTool(allDone, { lingerLastSettled: true, busy: true, generatingText: '   ' }),
    {
      name: 'edit',
      callId: 'c2',
      parentCallId: null,
      parentName: null,
      source: 'linger',
    },
  );
  assert.equal(
    selectActiveLiveTool(allDone, { lingerLastSettled: true, busy: false, generatingText: '' }),
    null,
  );
  assert.equal(
    selectActiveLiveTool(allDone, { lingerLastSettled: true, busy: true, generatingText: 'Hello' }),
    null,
  );
});

test('property test: 500 random tool arrays match all 4 legacy scanner presets when nestedPriority=false', () => {
  let seed = 0x5eed1234;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];

  const names = ['read', 'edit', 'bash', 'codemode', 'web_search', '  grep  ', ''];
  const statuses = ['pending', 'running', 'done', undefined];
  const texts = ['', 'Reply chunk'];

  for (let iter = 0; iter < 500; iter += 1) {
    const len = Math.floor(rand() * 8);
    const tools = Array.from({ length: len }, (_, idx) => ({
      callId: `call_${idx}`,
      name: pick(names),
      status: pick(statuses),
    }));
    const busy = rand() < 0.6;
    const generatingText = pick(texts);

    const actualChat = activeLiveToolName(tools, {
      busy,
      generatingText,
      includePending: true,
      lingerLastSettled: true,
      nestedPriority: false,
    });
    assert.equal(actualChat, legacyHostActiveToolName(tools, busy, generatingText), `Host mismatch iter=${iter}`);
    assert.equal(actualChat, legacyChatTranscriptActiveToolName(tools, busy, generatingText), `ChatTranscript mismatch iter=${iter}`);
    if (busy) {
      assert.equal(actualChat, legacyDmScopeActiveToolName(tools, true, generatingText), `dmScope mismatch iter=${iter}`);
    }

    const actualPet = activeLiveToolName(tools, {
      includePending: false,
      lingerLastSettled: false,
      nestedPriority: false,
    });
    assert.equal(actualPet, legacyPetExtractActiveToolName(tools), `Pet mismatch iter=${iter}`);
  }
});

test('nestedPriority prioritizes active nested codemode calls and falls back to codemode when children settle', () => {
  // 1. Nested child projected after parent codemode -> picks nested child with parentName
  const afterParent = [
    { callId: 'cm-1', name: 'codemode', status: 'running' },
    { callId: 'n-1', parentCallId: 'cm-1', name: 'read', status: 'running' },
  ];
  assert.deepEqual(selectActiveLiveTool(afterParent), {
    name: 'read',
    callId: 'n-1',
    parentCallId: 'cm-1',
    parentName: 'codemode',
    source: 'nested',
  });

  // 2. Nested child projected BEFORE parent codemode -> still prioritizes nested child
  const beforeParent = [
    { callId: 'n-1', parentCallId: 'cm-1', name: 'grep', status: 'running' },
    { callId: 'cm-1', name: 'codemode', status: 'running' },
  ];
  assert.deepEqual(selectActiveLiveTool(beforeParent), {
    name: 'grep',
    callId: 'n-1',
    parentCallId: 'cm-1',
    parentName: 'codemode',
    source: 'nested',
  });

  // 3. Multiple active nested children -> picks latest active nested child
  const multiNested = [
    { callId: 'cm-1', name: 'codemode', status: 'running' },
    { callId: 'n-1', parentCallId: 'cm-1', name: 'read', status: 'running' },
    { callId: 'n-2', parentCallId: 'cm-1', name: 'edit', status: 'pending' },
    { callId: 'n-3', parentCallId: 'cm-1', name: 'bash', status: 'done' },
  ];
  assert.equal(selectActiveLiveTool(multiNested)?.name, 'edit');
  assert.equal(selectActiveLiveTool(multiNested, { includePending: false })?.name, 'read');

  // 4. Parent codemode running + all nested children done -> returns codemode ('codemode' source -> computing)
  const settledChildren = [
    { callId: 'cm-1', name: 'codemode', status: 'running' },
    { callId: 'n-1', parentCallId: 'cm-1', name: 'read', status: 'done' },
    { callId: 'n-2', parentCallId: 'cm-1', name: 'edit', status: 'done' },
  ];
  assert.deepEqual(selectActiveLiveTool(settledChildren), {
    name: 'codemode',
    callId: 'cm-1',
    parentCallId: null,
    parentName: null,
    source: 'codemode',
  });

  // 5. Orphan nested child (parent already done or missing) still returns the active nested child
  const orphanNested = [
    { callId: 'cm-1', name: 'codemode', status: 'done' },
    { callId: 'n-orphan', parentCallId: 'cm-missing', name: 'bash', status: 'running' },
  ];
  assert.deepEqual(selectActiveLiveTool(orphanNested), {
    name: 'bash',
    callId: 'n-orphan',
    parentCallId: 'cm-missing',
    parentName: null,
    source: 'nested',
  });
});
