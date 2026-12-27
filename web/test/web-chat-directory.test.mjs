import assert from 'node:assert/strict';
import test from 'node:test';
import { chatKey, createChatDirectory, newReplies, selectChat } from '../../center-web/chat/directory.ts';

const first = { deviceId: 'desk', botId: 'shared', name: 'Research', primaryConversationId: 'original' };
const second = { ...first, deviceId: 'phone', name: 'Notes', isPrimary: true };
const devices = [
  { deviceId: 'desk', name: 'Workstation', online: true },
  { deviceId: 'phone', name: 'Mobile', online: false },
];
const snapshot = {
  mode: 'snapshot', epoch: 'one', seq: 4, devices,
  bots: [first, second, { ...first, botId: 'old', archivedAt: '2026-03-10' }],
};

test('web directory keeps same-named bot IDs distinct, supports device-only changes and repairs a cursor gap', async () => {
  const diff = { mode: 'diff', epoch: 'one', seq: 4, devices, events: [] };
  const responses = [
    snapshot, diff, { ...diff, devices: devices.map(d => ({ ...d, online: !d.online })) },
    { ...diff, seq: 6 }, { ...snapshot, epoch: 'two', devices: devices.slice(1) },
  ];
  const cursors = [];
  const sync = createChatDirectory(async cursor => {
    cursors.push(cursor);
    return responses.shift();
  });
  const bots = await sync();
  assert.deepEqual(bots.map(b => [b.role, b.deviceName]), [['Notes', 'Mobile'], ['Research', 'Workstation']]);
  assert.equal(selectChat(bots, null, true), null);
  const selected = selectChat(bots, null, false);
  assert.equal(selected, chatKey(first));
  assert.equal(await sync(), bots);
  const changed = await sync();
  assert.equal(selectChat(changed, selected, false), selected);
  assert.equal(changed.find(b => b.deviceId === 'desk').online, false);
  const repaired = await sync();
  assert.equal(repaired.length, 1);
  assert.equal(selectChat(repaired, selected, false), chatKey(second));
  assert.equal(selectChat(repaired, selected, true), null);
  assert.deepEqual(cursors, [{}, ...Array(3).fill({ epoch: 'one', sinceSeq: 4 }), undefined]);
});

test('notifications baseline prior replies and ignore previews, resets, edits, other hosts and replaced streams', () => {
  const reply = (entryId, extra = {}) => ({ ...first, lastReply: { entryId, clearedThroughEntryId: 0, lineage: 'branch', ...extra } });
  const old = reply(3);
  assert.deepEqual(newReplies([], [old]), []);
  assert.deepEqual(newReplies([second], [old]), []);
  assert.deepEqual(newReplies([first], [old]), [old]);
  for (const next of [
    { ...old, lastPreview: 'outgoing' }, reply(2), reply(5, { lineage: 'edited' }),
    reply(6, { clearedThroughEntryId: 4 }), { ...reply(7), primaryConversationId: 'new' },
  ]) assert.deepEqual(newReplies([old], [next]), []);
  assert.deepEqual(newReplies([old], [reply(8)]), [reply(8)]);
});
