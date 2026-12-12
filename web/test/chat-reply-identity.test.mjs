import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHistoryEntries } from '../src/chatTurnModel.ts';

const user = { kind: 'user', channel: 'primary', messageId: 'request-1', deviceId: 'local' };
const bot = { kind: 'bot', channel: 'primary', botId: 'self', replyTo: user.messageId };
const request = {
  id: 10, kind: 'host.user-message', data: { attribution: user },
  model: [{ role: 'user', content: 'Repeat', timestamp: 100 }],
};
const assistant = (id, attribution, content = 'Answer') => ({
  id, kind: 'pi.assistant', data: { attribution }, model: [{ role: 'assistant', content }],
});
const live = (items, liveAttribution, options) => parseHistoryEntries(items, 0, {
  selfBotId: 'self', isBusy: true, liveGeneratingText: 'Draft', liveAttribution, ...options,
}).at(-1);

test('primary reply keeps its display identity from generation through projected and raw tool history', () => {
  const projected = {
    id: 10, kind: request.kind, attribution: user,
    messages: [{ role: 'user', text: 'Repeat' }],
  };
  const blocks = [{ type: 'text', text: 'Draft' }, { type: 'toolCall', callId: 'call', name: 'read' }];
  const draft = live([projected], bot, { liveGeneratingBlocks: blocks });
  const persisted = parseHistoryEntries([projected, {
    id: 11, kind: 'pi.assistant', attribution: bot, messages: [{ role: 'assistant', blocks }],
  }])[1];
  const raw = assistant(11, bot, [
    { type: 'thinking', thinking: 'Check' }, { type: 'text', text: 'Checking' },
    { type: 'toolCall', id: 'call', name: 'read' },
  ]);
  const result = {
    id: 12, kind: 'pi.tool_result',
    model: [{ role: 'toolResult', toolCallId: 'call', toolName: 'read', content: 'OK' }],
  };
  const [input, done] = parseHistoryEntries([request, raw, result], 0, { trackAssistantTextEntries: true });
  assert.equal(input.renderKey, undefined);
  assert.ok(draft.renderKey);
  assert.equal(persisted.renderKey, draft.renderKey);
  assert.equal(done.renderKey, draft.renderKey);
  assert.deepEqual([draft.id, persisted.id, done.id], ['live-assistant', '11-0', '11-0']);
  assert.equal(done.entryId, 12);
  assert.deepEqual(done.assistantTextEntryIds, ['11']);
  assert.equal(done.blocks[1].entryId, '11');
  assert.equal(done.tools[0].id, 'call');
  assert.equal(done.tools[0].output, 'OK');
  const ids = turn => turn.blocks.map(block => block.id);
  assert.deepEqual(ids(persisted), ids(draft));
  assert.deepEqual(ids(done).slice(1), ids(draft));
  assert.deepEqual(ids(done), ids(parseHistoryEntries([request, { ...raw, id: 13 }])[1]));
});

test('identical text does not link different requests, durable entries or user message positions', () => {
  const key = live([request]).renderKey;
  assert.ok(key);
  assert.equal(live([{ ...request, model: [{ role: 'user', content: 'Updated' }] }]).renderKey, key);
  assert.notEqual(live([{ ...request, id: 11 }]).renderKey, key);
  assert.notEqual(live([{ ...request, data: { attribution: { ...user, messageId: 'request-2' } } }]).renderKey, key);
  assert.notEqual(live([{ ...request, model: [...request.model, ...request.model] }]).renderKey, key);
  assert.equal(live([{ ...request, data: { requestId: user.messageId } }], bot).renderKey, key);
  const legacy = { ...request, data: {} };
  const legacyKey = live([legacy]).renderKey;
  assert.ok(legacyKey);
  assert.equal(parseHistoryEntries([legacy, assistant(11)])[1].renderKey, legacyKey);
  assert.notEqual(live([{ ...legacy, model: [{ ...legacy.model[0], timestamp: 200 }] }]).renderKey, legacyKey);
  assert.equal(live([legacy], bot).renderKey, undefined);
});

test('unreliable or non-user boundaries keep the original assistant and block IDs', () => {
  for (const input of [
    ...[undefined, 0, -1, 0.5, true, Number.MAX_SAFE_INTEGER + 1].map(id => ({ ...request, id })),
    { ...request, kind: 'pi.user' },
    { ...request, data: { turn: { sender: { kind: 'host' } } } },
    { ...request, data: { attribution: { kind: 'host' } } },
    ...[
      { kind: 'host', channel: 'primary', sourceType: 'schedule' },
      { ...user, channel: 'dm' }, { ...user, channel: 'room' }, bot,
    ].map(attribution => ({ ...request, data: { attribution } })),
  ]) {
    const reply = live([input], { kind: 'bot', channel: 'primary' });
    assert.equal(reply.renderKey, undefined);
    assert.equal(reply.blocks[0].id, 'live-assistant-b1');
  }
});

test('internal boundaries and empty or hidden first replies cannot pass the user key to another assistant', () => {
  for (const boundary of [
    { id: 11, kind: 'host.work-trigger', data: { turn: { replyTarget: { kind: 'primary' } } } },
    { id: 11, kind: 'host.scope-message', data: { selfEcho: true } },
    assistant(11, bot, []), assistant(11, bot, '  '),
    assistant(11, { ...bot, channel: 'room' }), assistant(11, { ...bot, channel: 'dm' }),
  ]) {
    const reply = live([request, boundary], bot);
    assert.equal(reply.role, 'assistant');
    assert.equal(reply.renderKey, undefined);
  }
});

test('only the first matching origin may use the key; conflicting attribution does not change grouping', () => {
  const other = { ...bot, replyTo: 'request-2' };
  const [, first, second] = parseHistoryEntries([request, assistant(11, bot), assistant(12, other)]);
  assert.ok(first.renderKey);
  assert.equal(second.renderKey, undefined);
  assert.equal(second.blocks[0].id, '12-0-b1');
  assert.equal(live([request, assistant(11, other)], bot).renderKey, undefined);
  for (const attribution of [
    other, { ...bot, botId: 'peer' }, { ...bot, deviceId: 'remote' },
    { ...bot, kind: 'host' }, { ...bot, direction: 'incoming' }, { ...bot, channel: 'dm' },
  ]) {
    assert.equal(live([request], attribution).renderKey, undefined);
  }
  const mixed = live([request, assistant(11)], other);
  assert.equal(mixed.id, '11-0');
  assert.equal(mixed.text, 'Answer\n\nDraft');
  assert.equal(mixed.renderKey, undefined);
  assert.equal(live([request, assistant(11)], bot).renderKey, first.renderKey);
});
