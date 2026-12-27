import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openHost } from '../../host-core/host.js';
import { createNativeCua, nativeCuaEnvironment } from '../../host-core/cua-native.js';
import { createCuaTools } from '../../host-core/cua-tools.js';
import { createShowerTools } from '../../host-core/shower-tools.js';
import { CuaMcpClient } from '../../host-core/cua-mcp.js';
import { PrimaryIndex } from '../../host-core/runtime-docs.js';
import { selectBotExtensions } from '../../host-core/runtime.js';
import { normalizeControlCall } from '../../host-core/remote-control-protocol.js';

test('new and existing v5 Bots default to Shower; only the separate user setting changes the target', t => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-computer-use-'));
  let host = openHost({ dataRoot });
  t.after(() => {
    host.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const a = host.createBot({ role: 'A', requestId: 'old', computerUseMode: 'native' });
  assert.equal(a.computerUseMode, 'shower');
  host.close();
  const db = new DatabaseSync(join(dataRoot, 'host.sqlite'));
  db.exec('ALTER TABLE bots DROP COLUMN computer_use_mode');
  db.close();
  host = openHost({ dataRoot });
  assert.equal(host.getBot(a.botId).computerUseMode, 'shower');
  const b = host.createBot({ role: 'B', requestId: 'new' });
  const input = { botId: a.botId, mode: 'native' };
  const method = 'setBotComputerUseMode';
  for (const invalid of [{ ...input, mode: 'auto' }, { ...input, source: 'human' }, { botId: a.botId }]) {
    assert.throws(() => normalizeControlCall(method, invalid), { code: 'INVALID_ARGUMENT' });
  }
  assert.throws(() => normalizeControlCall('updateBotProfile', { botId: a.botId, computerUseMode: 'native' }),
    { code: 'INVALID_ARGUMENT' });
  host.setBotComputerUseMode(normalizeControlCall(method, input).params);
  host.close();
  host = openHost({ dataRoot });
  assert.equal(host.getBot(a.botId).computerUseMode, 'native');
  assert.equal(host.getBot(b.botId).computerUseMode, 'shower');
  assert.equal(host.setBotComputerUseMode({ ...input, mode: 'shower' }).computerUseMode, 'shower');
});

test('each Bot sees only its selected desktop, and restricted assistants see neither', () => {
  const coreExtensions = ['host.tools', 'host.shower', 'host.cua'].map(name => ({ name }));
  const nativeCuaExtension = { name: 'host.native-cua' };
  const names = options => selectBotExtensions({ coreExtensions, ...options }).selectedExtensions.map(e => e.name);
  assert.deepEqual(names({}), ['host.tools', 'host.shower', 'host.cua']);
  assert.deepEqual(names({ nativeCuaExtension }), ['host.tools', 'host.native-cua']);
  assert.deepEqual(names({ nativeCuaExtension, proactiveAssistant: { role: 'dedicated' } }), []);
});

test('CUA checks the conversation owner even for stale tools and propagates Native failure without Shower', async () => {
  const bots = ['shower', 'native'].map((computerUseMode, id) => ({
    deviceId: 'this', botId: 'bot-' + id, primaryConversationId: 'primary-' + id, computerUseMode,
  }));
  const host = { deviceId: 'this', listBots: () => bots, getBot: id => bots.find(b => b.botId === id) };
  const getHarness = () => ({
    snapshot: async doc => doc === PrimaryIndex ? { byPrimary: { 'primary-0': 10, 'primary-1': 11 } } : null,
  });
  const inventory = [{ name: 'list_apps', description: 'List apps', inputSchema: { type: 'object', properties: {} } }];
  const calls = [];
  const manager = {
    status: async identity => { calls.push(['status', identity.botId]); return { sessionId: 'private' }; },
    cua: async (identity, id) => { calls.push(['shower', identity.botId, id]); return { content: [] }; },
  };
  const nativeCua = {
    async call(botId, request) {
      calls.push(['native', botId, request.params.name]);
      return { isError: true, content: [{ type: 'text', text: 'permission denied' }] };
    },
  };
  const [screen] = createShowerTools({ host, getHarness, manager });
  const [shower] = await createCuaTools({ host, getHarness, manager, inventory });
  const [native] = await createCuaTools({ host, getHarness, nativeCua, inventory });
  assert.match(native.description, /\[Native\]/);
  assert.equal(native.replay, 'unsafe');
  assert.equal((await native.execute({}, { conversationId: 10 }, {})).isError, true);
  assert.equal((await shower.execute({}, { conversationId: 11 }, {})).isError, true);
  assert.equal((await screen.execute({ action: 'status' }, { conversationId: 11 }, {})).isError, true);
  await assert.rejects(native.execute({}, { conversationId: 999 }, {}), { code: 'BOT_CONTEXT_REQUIRED' });
  assert.deepEqual(calls, []);
  const failure = await native.execute({}, { conversationId: 11 }, {});
  assert.equal(failure.structuredOutput.isError, true);
  assert.equal(failure.output[0].text, 'permission denied');
  assert.deepEqual(calls, [['native', 'bot-1', 'list_apps']]);
  await shower.execute({}, { conversationId: 10 }, {});
  assert.deepEqual(calls.slice(1), [['status', 'bot-0'], ['shower', 'bot-0', 'private']]);
  bots[1].computerUseMode = 'shower';
  assert.equal((await native.execute({}, { conversationId: 11 }, {})).isError, true);
  assert.equal(calls.length, 3);
});

test('Native passes the desktop session, not credentials or approval bypasses', async () => {
  const session = { DISPLAY: ':1', WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', CUA_DRIVER_POLICY_FILE: '/policy' };
  const source = { ...session, E_LAUNCHER_CONTROL_TOKEN: 'excluded', XDG_ACTIVATION_TOKEN: 'excluded',
    E_LAUNCHER_RELAY_TOKEN: 'excluded', CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS: '1' };
  const env = await nativeCuaEnvironment({ source, platform: 'linux' });
  assert.deepEqual(env, { ...session, CUA_DRIVER_RS_ENABLE_WAYLAND: '1', DO_NOT_TRACK: '1' });
  const x11 = await nativeCuaEnvironment({ source: { DISPLAY: ':1' }, platform: 'linux' });
  assert.equal(x11.CUA_DRIVER_RS_ENABLE_WAYLAND, undefined);
});

test('a lingering Linux Host uses only session variables after login and never guesses a display', async () => {
  const options = { platform: 'linux', source: { INVOCATION_ID: 'test', PATH: '/usr/bin' } };
  const readSession = async () => [
    'WAYLAND_DISPLAY=wayland-1', 'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus',
    'XAUTHORITY=/home/test user/Xauthority', 'PATH=/ignore', 'CUA_DRIVER_PERMISSION_MODE=unrestricted',
    'E_LAUNCHER_CONTROL_TOKEN=excluded',
  ];
  assert.deepEqual(await nativeCuaEnvironment({ ...options, readSession }), {
    DO_NOT_TRACK: '1', PATH: '/usr/bin', WAYLAND_DISPLAY: 'wayland-1', CUA_DRIVER_RS_ENABLE_WAYLAND: '1',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', XAUTHORITY: '/home/test user/Xauthority',
  });
  await assert.rejects(nativeCuaEnvironment({ ...options, readSession: async () => [] }), { code: 'CONTROL_UNAVAILABLE' });
  await assert.rejects(nativeCuaEnvironment({ ...options, readSession: async () => { throw Error('private data'); } }),
    error => error.code === 'CONTROL_UNAVAILABLE' && !error.message.includes('private data'));
});

test('releasing Native during session lookup prevents the pending driver from starting', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const native = createNativeCua(() => promise);
  const pending = native.call('a', { method: 'tools/list' });
  await native.release('a');
  resolve({ connect: () => assert.fail('driver started after release') });
  await assert.rejects(pending, { code: 'CANCELLED' });
  await native.close();
});

test('Native drivers run concurrently per Bot, keep handles, and cancel without replay', { timeout: 10000 }, async t => {
  // A local JSONL echo process, never an actual desktop driver.
  const fake = `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, params } = JSON.parse(line);
      if (id === undefined || params.name === 'wait') return;
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { pid: process.pid, id } }));
    });`;
  const clients = [];
  const native = createNativeCua(() => {
    const client = new CuaMcpClient({ command: process.execPath, args: ['-e', fake], ownProcessGroup: false });
    clients.push(client);
    return client;
  });
  t.after(() => native.close());
  const call = (bot, name = 'probe', signal) => native.call(bot, { method: 'tools/call', params: { name } }, { signal });
  await assert.rejects(call('a', 'probe', AbortSignal.abort()), { code: 'CANCELLED' });
  assert.equal(clients.length, 0);
  const a = await call('a');
  const controller = new AbortController();
  const waiting = call('a', 'wait', controller.signal);
  const b = await call('b');
  assert.notEqual(a.pid, b.pid);
  controller.abort();
  await assert.rejects(waiting, { code: 'CANCELLED', outcome: 'unconfirmed' });
  assert.equal(clients[0].closed, true);
  assert.equal((await call('b')).pid, b.pid);
  assert.equal(clients.length, 2);
  await native.release('b');
  assert.equal(clients[1].closed, true);
  await native.close();
  await assert.rejects(call('a'), { code: 'CONTROL_UNAVAILABLE' });
});
