import assert from 'node:assert/strict';
import test from 'node:test';
import { readLiveServerFrame } from '../../host-core/remote-live-protocol.js';

test('devices-result validates every item before UTF-8 order, then nextCursor', () => {
  const frame = { type: 'devices-result', callId: 'page', ok: true };
  const read = (items, nextCursor) => readLiveServerFrame({ ...frame, items, nextCursor });
  // U+E000 precedes U+10000 in UTF-8 byte order, but not in UTF-16 code-unit order.
  const first = { deviceId: '\uE000', online: false, controlProtocol: 0, scopeProtocol: 0 };
  const last = { ...first, deviceId: '\u{10000}', displayName: 'Host', platform: 'linux' };
  const nextCursor = { afterDeviceId: last.deviceId };
  assert.deepEqual(read([first, last], nextCursor), {
    ...frame, items: [{ ...first, displayName: first.deviceId }, last], nextCursor,
  });

  const reversedWithHole = [last, first];
  reversedWithHole.length = 3;
  assert.throws(() => read(reversedWithHole), { code: 'INVALID_ARGUMENT', message: 'device item must be an object' });
  assert.throws(() => read([last, first]), {
    code: 'INVALID_ARGUMENT', message: 'devices-result items must ascend by deviceId in UTF-8 byte order',
  });
  assert.throws(() => read([first, last]), { code: 'INVALID_ARGUMENT', message: 'devices-result must carry nextCursor' });
  assert.throws(() => read([first], nextCursor), { code: 'INVALID_ARGUMENT', message: 'nextCursor must reflect the last returned item' });
});
