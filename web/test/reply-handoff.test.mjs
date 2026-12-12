import assert from 'node:assert/strict';
import test from 'node:test';
import { nextReplyHandoff } from '../src/useReplyHandoff.ts';

test('nextReplyHandoff bridges only a committed primary live tail until its first idle watermark changes', () => {
  const user = { id: '7-0', entryId: 7, role: 'user', text: 'repeat',
    attribution: { kind: 'user', channel: 'primary', messageId: 'request' } };
  const tool = { id: 'call', name: 'read', status: 'running' };
  const reply = { id: 'live-assistant', renderKey: 'answer:7', role: 'assistant', entryId: 7.5,
    text: 'answer', isStreaming: true, tools: [tool], blocks: [{ kind: 'tools', id: 'group', tools: [tool] }] };
  const running = { busy: true, lastEntryId: 7, activity: { phase: 'running', source: 'primary', requestId: 'request' } };
  const idle = { busy: false, lastEntryId: 8, activity: { phase: 'idle', source: null, requestId: null } };
  const start = (tail = reply, live = running) => nextReplyHandoff(null, [user, tail], 'A', live, true);
  const busy = start();
  const held = nextReplyHandoff(busy, [user], 'A', idle, true);
  assert.equal(held.reply.renderKey, reply.renderKey);
  assert.equal(held.reply.isStreaming, false);
  assert.equal(held.reply.tools[0].status, 'settling');
  assert.equal(held.reply.tools[0].outcome, undefined);
  assert.equal(held.reply.blocks[0].tools[0], held.reply.tools[0]);
  assert.equal(tool.status, 'running');
  assert.equal(nextReplyHandoff(held, [{ ...user }], 'A', { ...idle }, true), held);
  assert.equal(nextReplyHandoff(busy, [user], 'A', { ...idle, lastEntryId: 7 }, true), null);
  assert.equal(nextReplyHandoff(held, [user], 'A', { ...idle, lastEntryId: 9 }, true), null);
  assert.equal(nextReplyHandoff(held, [user], 'B', idle, true), null);
  assert.equal(nextReplyHandoff(held, [user], 'A', { ...idle, durableWaits: [{ requestId: 'wait' }] }, true), null);
  assert.equal(nextReplyHandoff(held, [user], 'A', { ...idle, tools: [{ presentation: {} }] }, true), null);
  assert.equal(nextReplyHandoff(held, [user], 'A', idle, false), null);
  assert.equal(nextReplyHandoff(held, [{ ...user, id: '9-0' }], 'A', idle, true), null);
  assert.equal(nextReplyHandoff(held, [{ ...user, attribution: { ...user.attribution, messageId: 'other' } }], 'A', idle, true), null);
  assert.equal(nextReplyHandoff(held, [user, { ...reply, id: '8-0' }], 'A', idle, true), null);
  assert.equal(start(reply, { ...running, activity: { ...running.activity, source: 'background' } }), null);
  for (const patch of [{ name: 'send_to' }, { presentation: {} }, { children: [tool] }, { status: 'error' }]) {
    assert.equal(start({ ...reply, blocks: [{ kind: 'tools', tools: [{ ...tool, ...patch }] }] }), null);
  }
});
