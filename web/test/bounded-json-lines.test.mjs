import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIDGE_MAX_CONTROL_BYTES } from '../../host-core/android-bridge-protocol.js';
import { androidFramePolicy } from '../../host-core/android-runtime.js';
import { readBoundedJsonLines } from '../../host-core/bounded-json-lines.js';
import { desktopWireLinePolicy } from '../../host-core/desktop-client-cli.js';

for (const [policy, label, partial, oversize] of [
  [androidFramePolicy, 'frame', 'stream ended with an incomplete frame',
    { code: 'BAD_FRAME', message: 'frame exceeds 40MiB limit' }],
  [desktopWireLinePolicy, 'input line', 'stream ended with an incomplete line',
    { code: 'REQUEST_TOO_LARGE', message: 'input line exceeds 40 MiB limit' }],
]) {
  test(`readBoundedJsonLines: fragmented UTF-8, byte limits and errors for ${label}`, async () => {
    const read = (chunks, limit = 2) => Array.fromAsync(readBoundedJsonLines(chunks, limit, policy));
    const data = Buffer.from('0\n"雪"\r\n{}\nnull\n');
    assert.deepEqual(await read([data.subarray(0, 4), Uint8Array.of(data[4]), '', data.subarray(5)], 6),
      [0, '雪', {}, null]);
    assert.deepEqual(await read(['{}\r\n0\r', '\n']), [{}, 0]);
    assert.deepEqual(await read(['', '']), []);
    await assert.rejects(read(['{', '}\r\n']), oversize);
    await assert.rejects(read(['', '{}\r\n']), oversize);
    await assert.rejects(read([Uint8Array.of(0xff), '{}\n']), oversize);
    function* overlongPrefix() {
      yield '{';
      yield '  ';
      assert.fail('read beyond the first oversized prefix');
    }
    await assert.rejects(read(overlongPrefix()), oversize);
    await assert.rejects(read([Uint8Array.of(0xff, 0x0a)]), { code: 'INVALID_UTF8', message: `${label} is not valid UTF-8` });
    await assert.rejects(read(['\n']), { code: 'INVALID_JSON', message: `${label} is not valid JSON` });
    await assert.rejects(read([Uint8Array.of(0xff)]), { code: 'BAD_FRAME', message: partial });
  });
}

test('Android applies its separate command budget only to non-native_result objects', async () => {
  const policy = {
    ...androidFramePolicy,
    checkParsedSize(parsed, bytes) {
      // Model leading whitespace so the real control budget has just two bytes left.
      androidFramePolicy.checkParsedSize(parsed, BRIDGE_MAX_CONTROL_BYTES - 2 + bytes);
    },
  };
  const lines = readBoundedJsonLines(['{}\r\n{"type":"native_result"}\n{', '}\r\n'], 32, policy);
  assert.deepEqual((await lines.next()).value, {});
  assert.deepEqual((await lines.next()).value, { type: 'native_result' });
  await assert.rejects(lines.next(), { code: 'REQUEST_TOO_LARGE', message: 'command frame exceeds 40MiB' });
});

test('readBoundedJsonLines yields before the next line and closes its input on early return', async () => {
  let closed = false;
  async function* chunks() {
    try {
      yield '0\n?\n';
      assert.fail('requested another chunk');
    } finally {
      closed = true;
    }
  }
  const lines = readBoundedJsonLines(chunks(), 1, desktopWireLinePolicy);
  assert.deepEqual(await lines.next(), { value: 0, done: false });
  await lines.return();
  assert.equal(closed, true);
});
