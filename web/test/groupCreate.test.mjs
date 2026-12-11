import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeScopeCreate } from '../../host-core/scope-protocol.js';
import {
  freezeGroupCreateAttempt, groupCreateInput, pickGroupAuthorityDeviceId, prepareGroupCreateDraft, toggleGroupMember,
} from '../src/gbot-ui/groupCreate.ts';

const roster = Array.from({ length: 64 }, (_, i) => ({ deviceId: `host-${i}`, botId: `bot-${i}` }));
const extra = { deviceId: 'other', botId: 'new' };
const duplicate = { ...roster[0], deviceId: 'other' };

test('toggle removes by botId even at capacity, and appends new selections in order', () => {
  assert.equal(toggleGroupMember(roster, extra), roster);
  const removed = toggleGroupMember(roster, duplicate);
  assert.deepEqual(removed, roster.slice(1));
  assert.deepEqual(toggleGroupMember(removed, extra), [...removed, extra]);
});

test('validate roster size and trimmed Unicode code points before choosing a host', () => {
  const title = '🤖'.repeat(120);
  assert.deepEqual(prepareGroupCreateDraft(roster, ` \n${title}\t `), { members: roster, title });
  assert.equal(prepareGroupCreateDraft(roster.slice(0, 1), '').error.en, 'Select at least 2 bots for a group chat.');
  const malformed = prepareGroupCreateDraft([roster[0], duplicate, roster[1]], '');
  const input = groupCreateInput(freezeGroupCreateAttempt(malformed, roster[0].deviceId, 'req'));
  assert.throws(() => normalizeScopeCreate(input), /duplicate botId/);
  assert.equal(prepareGroupCreateDraft([...roster, extra], '').error.en, 'A group chat supports up to 64 bots.');
  assert.equal(prepareGroupCreateDraft(roster, title + 'A').error.en, 'Group name must be 120 characters or fewer.');
});

test('prefer the current selected writable host, otherwise the first writable member in selection order', () => {
  const members = roster.slice(0, 3);
  const [first, second, current] = members.map(m => m.deviceId);
  assert.equal(pickGroupAuthorityDeviceId(members, current, () => true), current);
  assert.equal(pickGroupAuthorityDeviceId(members, current, id => id !== current), first);
  for (const absent of ['not-selected', null, undefined]) {
    assert.equal(pickGroupAuthorityDeviceId(members, absent, id => id !== first), second);
  }
  assert.equal(pickGroupAuthorityDeviceId(members, current, () => false), '');
});

test('a frozen attempt keeps its request, target and copied member fields; only room input goes on the wire', () => {
  const members = roster.slice(0, 2).map(m => ({ ...m, label: m.botId }));
  const draft = prepareGroupCreateDraft(members, '  Team  ');
  const attempt = freezeGroupCreateAttempt(draft, members[1].deviceId, 'req');
  members[0].deviceId = 'edited';
  members.pop();
  const expected = { requestId: 'req', members: roster.slice(0, 2), title: 'Team' };
  assert.deepEqual(attempt, { ...expected, targetDeviceId: roster[1].deviceId });
  assert.deepEqual(groupCreateInput(attempt), { ...expected, kind: 'room' });
  assert.deepEqual(groupCreateInput({ ...attempt, profileId: 'profile' }), { ...expected, kind: 'room' });

  const untitled = freezeGroupCreateAttempt(prepareGroupCreateDraft(roster, ' \t '), roster[0].deviceId, 'req2');
  assert.ok(!('title' in untitled));
  assert.ok(!('title' in groupCreateInput(untitled)));
});
