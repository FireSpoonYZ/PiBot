import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

test('mobile bot history keeps the same wire options and drops stale partial reads on either source', async t => {
  const vite = await createServer({
    root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false,
    server: { middlewareMode: true, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: 'automatic' },
  });
  t.after(() => vite.close());
  const { readBotHistory, sharedHistoryRead } = await vite.ssrLoadModule('/web/src/hub/shared.tsx');
  const base = { botId: 'bot-1', limit: 200, googleApproval: true };
  const cursor = { after: 1 };
  const identity = { profileId: 'profile-1', targetDeviceId: 'device-2', generation: 3, kind: 'relay' };
  const expected = [{ ...base, chunked: true }, base, { ...base, limit: 100 }, { ...base, chunked: true, cursor }, { ...base, cursor }];
  for (const kind of ['local', 'remote']) {
    const sent = [];
    function page(method, params) {
      assert.equal(method, 'history');
      sent.push(params);
      if (params.chunked) throw Object.assign(new Error('legacy host'), { code: 'INVALID_ARGUMENT' });
      if (!params.cursor && params.limit > 100) throw Object.assign(new Error('too large'), { code: 'RESPONSE_TOO_LARGE' });
      return { botId: base.botId, conversationId: 'conv-1', items: [{ id: params.cursor ? 2 : 1 }], nextCursor: params.cursor ? null : cursor };
    }
    const api = {
      async call(target, method, params) {
        assert.equal(target, identity);
        return page(method, params);
      },
    };
    const source = kind === 'remote' ? { api, identity } : {
      call: async ({ method, params }) => ({ result: page(method, params) }),
    };
    assert.deepEqual(await readBotHistory(base.botId, source), { items: [{ id: 1 }, { id: 2 }] });
    assert.deepEqual(sent, expected);

    sent.length = 0;
    const flights = new Map();
    const epoch = { current: 1 };
    const read = () => sharedHistoryRead(flights, 'scope', epoch, () => sent.length < 3,
      fresh => readBotHistory(base.botId, source, fresh));
    const first = read();
    assert.equal(read(), first);
    assert.equal(await first, null);
    assert.deepEqual(sent, expected.slice(0, 3));
  }
});
