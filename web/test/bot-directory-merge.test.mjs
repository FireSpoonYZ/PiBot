import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeBotDirectoryEntries } from '../../desktop/web/src/botDirectorySync.ts';

test('mergeBotDirectoryEntries distinguishes colliding pairs, keeps duplicates in order and honors revocations', () => {
  const current = { deviceId: 'a:b', botId: 'c', online: true };
  const old = { deviceId: 'a', botId: 'b:c', online: false };
  const secondOld = { ...old, name: 'second', online: true };
  const revoked = { ...old, deviceId: 'revoked' };
  const mixed = { ...current, deviceId: 'mixed' };
  const previous = [revoked, old, mixed, { ...current }, secondOld, revoked];
  const directory = {
    devices: [
      { deviceId: 'a:b', online: true }, { deviceId: 'a', online: true },
      { deviceId: 'mixed', online: false }, { deviceId: 'mixed', online: true },
    ],
    bots: [current, { ...current, online: false }],
    errors: [],
  };

  const pushed = mergeBotDirectoryEntries(previous, {
    ...directory,
    changeFeed: 'push',
    errors: [{ deviceId: 'a' }, { deviceId: 'a:b' }, { deviceId: 'revoked' }],
  });
  assert.deepEqual(pushed, [...directory.bots, old, { ...secondOld, online: false }]);
  directory.bots.forEach((bot, i) => assert.equal(pushed[i], bot));
  assert.notEqual(pushed[2], old);
  assert.equal(secondOld.online, true);

  assert.deepEqual(mergeBotDirectoryEntries(previous, directory), [
    ...directory.bots, revoked, { ...mixed, online: false }, revoked,
  ]);
});
