import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMijia } from '../../center-server/mijia/index.js';
import { runtimeState } from '../../center-server/mijia/stdio.js';
import { openOperations } from '../../center-server/operations/index.js';

const bot = { kind: 'bot' };
const reader = { kind: 'oauth', scopes: ['pibot:mijia:read'] };
const writer = { kind: 'oauth', scopes: ['pibot:mijia:write'] };
const change = { deviceId: '10', property: 'brightness', value: 60 };
const auth = { userId: 1, serviceToken: 'synthetic-only', ssecurity: 'synthetic-only' };
const pending = { service: { connected: false, qr: { login_state: 'pending', login_url: 'private' } } };
const ready = { service: { connected: true, has_saved_login: true } };
const capabilityByOp = {
  turn_on: 'power',
  turn_off: 'power',
  set_brightness: 'brightness',
  set_color_temperature: 'color_temperature',
  set_target_temperature: 'target_temperature',
  set_fan_speed: 'fan_speed',
  set_hvac_mode: 'mode',
  set_cover_position: 'cover_position',
};

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fixture(t, opts = {}) {
  const stored = {
    revision: opts.initialRevision ?? null,
    value: opts.initialValue === undefined ? null : structuredClone(opts.initialValue),
  };
  const record = {
    read: () => structuredClone(stored),
    write(revision, value) {
      assert.equal(revision, stored.revision);
      stored.value = structuredClone(value);
      return stored.revision = (revision ?? -1) + 1;
    },
  };
  const lamp = {
    device_id: '10', home_id: '1', name: 'Lamp', model: 'test.light',
    room_name: 'Room', online: true, control_topology: 'standalone',
  };
  const cloud = {
    runtime: 'ready',
    auth: structuredClone(auth),
    qr: 'data:image/png;base64,cW0=',
    scan: pending,
    reconnect: ready,
    starts: 0,
    closed: 0,
    qrCleared: 0,
    inFlightCalls: 0,
    maxConcurrentCalls: 0,
    calls: [],
    flags: [],
    observed: 60,
    observedState: null,
    homes: [
      { home_id: '1', name: 'House', owner_uid: 'private' },
      { home_id: '2', name: 'Second' },
    ],
    devices: [
      lamp,
      { ...lamp, device_id: '11', name: 'Other' },
      { ...lamp, device_id: '12', home_id: '2', name: 'Second Lamp' },
      { ...lamp, device_id: '13', name: 'Wall Switch' },
      { ...lamp, device_id: '13.s2', parent_device_id: '13', control_topology: 'subdevice_channel', name: 'Wall Switch 2' },
      { ...lamp, device_id: 'group.14', name: 'Light Group' },
      { ...lamp, device_id: '15', home_id: 'shared', name: 'Shared Lamp' },
    ],
    capabilitiesById: {},
  };

  function resolveDevice(deviceId, toolName) {
    if (cloud.resolveDevice) return cloud.resolveDevice(deviceId, toolName);
    return cloud.devices.find(d => d.device_id === deviceId) ?? lamp;
  }

  async function start(sessionAuth) {
    if (cloud.onStart) await cloud.onStart(sessionAuth);
    const sessionId = ++cloud.starts;
    let alive = true;
    return {
      get alive() { return alive; },
      auth: async () => (cloud.onAuth ? await cloud.onAuth() : structuredClone(cloud.auth)),
      qr: async () => cloud.qr,
      clearQr: async () => { cloud.qrCleared++; },
      close: async () => {
        if (!alive) return;
        alive = false;
        cloud.closed++;
      },
      async call(name, args) {
        if (!alive) throw Object.assign(new Error('Session closed'), { code: 'MIJIA_UNAVAILABLE' });
        cloud.inFlightCalls++;
        cloud.maxConcurrentCalls = Math.max(cloud.maxConcurrentCalls, cloud.inFlightCalls);
        cloud.calls.push({ sessionId, name, args });
        try {
          if (cloud.onCall) {
            const override = await cloud.onCall(name, args, sessionId);
            if (override !== undefined) return override;
          }
          switch (name) {
            case 'prepare_login': return pending;
            case 'get_service_status': return cloud.scan;
            case 'reconnect_service': return cloud.reconnect;
            case 'list_homes': return { homes: structuredClone(cloud.homes) };
            case 'list_devices': return { devices: structuredClone(cloud.devices) };
            case 'get_device_capabilities': {
              await cloud.beforeCapabilities?.(args, sessionId);
              const dev = resolveDevice(args.device_id, name);
              const custom = cloud.capabilitiesById[args.device_id];
              if (custom) return typeof custom === 'function' ? custom(dev, args) : { device: dev, ...structuredClone(custom) };
              return {
                device: dev,
                state: { power: true, brightness: 20, secret: 'private' },
                capability_schema: {
                  capabilities: [
                    { name: 'power', kind: 'property', readable: true, writable: true, value_schema: { type: 'bool' } },
                    { name: 'brightness', kind: 'property', readable: true, writable: true, value_schema: { type: 'uint', range: [10, 100, 10] } },
                    { name: 'toggle', kind: 'action', writable: true },
                  ],
                },
              };
            }
            case 'control_device': {
              const dev = resolveDevice(args.device_id, name);
              if (cloud.onControl) return cloud.onControl(dev, args, sessionId);
              const capability = capabilityByOp[args.operation];
              return {
                device: dev,
                execution: { operation: args.operation, value: args.value, capability },
                current_state: { [capability]: args.value },
              };
            }
            case 'get_device_status': {
              const dev = resolveDevice(args.device_id, name);
              if (cloud.onStatus) return cloud.onStatus(dev, args, sessionId);
              return {
                device: dev,
                state: cloud.observedState ? structuredClone(cloud.observedState) : { brightness: cloud.observed },
              };
            }
            default: throw new Error(`Unexpected upstream tool: ${name}`);
          }
        } finally {
          cloud.inFlightCalls--;
        }
      },
    };
  }

  const mijia = openMijia({
    record,
    ...(opts.useLegacyAvailable ? { available: () => cloud.runtime === 'ready' } : { runtime: () => cloud.runtime }),
    start,
    notifyAll: () => cloud.flags.push(mijia.enabled()),
    ...(opts.idleMs !== undefined ? { idleMs: opts.idleMs } : {}),
    ...(opts.qrTtlMs !== undefined ? { qrTtlMs: opts.qrTtlMs } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
  t.after(() => mijia.close());

  const ops = openOperations({
    owner: assert.fail,
    bridge: { call: assert.fail },
    store: { acceptDispatchMessage: assert.fail, getDispatchMessage: assert.fail },
    mijia,
    connectorTools: () => ({ mijia: mijia.enabled() }),
  });

  async function link(selections = [{ homeId: '1', deviceIds: ['10'] }]) {
    await mijia.login({ revision: stored.revision });
    cloud.scan = ready;
    const { state, revision } = await mijia.status();
    assert.equal(state, 'connected');
    assert.equal(mijia.enabled(), false);
    if (!selections) return { revision };
    return mijia.select({ revision, selections });
  }

  return { mijia, ops, cloud, stored, lamp, link };
}

test('Mijia QR can be cancelled or switched without retaining stale QR; fresh sign-in grants nothing', async t => {
  const { mijia, cloud, stored, ops } = fixture(t);
  const initial = await mijia.status();
  assert.equal(initial.state, 'disconnected');
  assert.equal(initial.installed, true);
  assert.equal(initial.linked, false);
  assert.deepEqual(initial.selections, []);

  await assert.rejects(mijia.login({ revision: null, auth }), { code: 'INVALID_ARGUMENT' });
  const wait1 = await mijia.login({ revision: null });
  assert.equal(wait1.state, 'pending');
  assert.equal(wait1.installed, true);
  assert.match(wait1.qr, /^data:image\/png/);
  assert.equal(typeof wait1.qrExpiresAt, 'number');
  assert.ok(wait1.qrExpiresAt > Date.now());
  assert.deepEqual(await mijia.status(), wait1);
  assert.equal(stored.value, null);

  // Starting a fresh login replaces the pending QR and closes the previous login session.
  cloud.qr = 'data:image/png;base64,bmV3';
  const wait2 = await mijia.login({ revision: wait1.revision });
  assert.equal(cloud.closed, 1);
  assert.equal(wait2.state, 'pending');
  assert.equal(wait2.qr, 'data:image/png;base64,bmV3');
  assert.notEqual(wait2.qr, wait1.qr);
  const pollsBefore = cloud.calls.filter(c => c.name === 'get_service_status').length;
  const [pollA, pollB] = await Promise.all([mijia.status(), mijia.status()]);
  assert.deepEqual(pollA, wait2);
  assert.deepEqual(pollB, wait2);
  assert.equal(cloud.calls.filter(c => c.name === 'get_service_status').length, pollsBefore + 1);

  await assert.rejects(mijia.disconnect({ revision: wait1.revision }), { code: 'REVISION_CONFLICT' });
  const clear = await mijia.disconnect({ revision: wait2.revision });
  assert.equal(cloud.closed, 2);
  assert.equal(clear.state, 'disconnected');
  assert.equal(clear.qr, undefined);
  assert.equal(clear.qrExpiresAt, undefined);
  assert.equal((await mijia.status()).qr, undefined);

  const enteredLogin = deferred();
  const releaseLogin = deferred();
  cloud.onStart = async () => {
    cloud.onStart = undefined;
    enteredLogin.resolve();
    await releaseLogin.promise;
  };
  const loginInFlight = mijia.login({ revision: clear.revision });
  await enteredLogin.promise;
  await assert.rejects(mijia.login({ revision: clear.revision }), { code: 'RUNTIME_BUSY' });
  releaseLogin.resolve();
  assert.equal((await loginInFlight).state, 'pending');
  cloud.scan = ready;
  const status = await mijia.status();
  assert.equal(status.state, 'connected');
  assert.equal(status.installed, true);
  assert.equal(status.linked, true);
  assert.equal(status.qr, undefined);
  assert.equal(status.qrExpiresAt, undefined);
  assert.equal(cloud.qrCleared, 1);
  assert.doesNotMatch(JSON.stringify(status), /synthetic-only|private|base64/);
  assert.deepEqual(status.devices.filter(d => d.selectable !== false && d.homeId !== 'shared').map(d => d.id), ['10', '11', '12', '13.s2']);
  assert.equal(status.devices.find(d => d.id === '13')?.reason, 'multi_channel_parent');
  assert.equal(status.devices.find(d => d.id === 'group.14')?.reason, 'unsupported_virtual');
  assert.deepEqual(status.selections, []);
  assert.equal(status.homeId, '');
  assert.deepEqual(status.deviceIds, []);
  assert.deepEqual(stored.value, { auth, selections: [] });
  assert.equal(ops.list(bot).some(o => o.domain === 'mijia'), false);
  await assert.rejects(ops.call(bot, 'mijia_devices_list', {}), { code: 'FORBIDDEN' });

  for (const deviceIds of [['12'], ['10', '10'], ['13'], ['group.14']]) {
    await assert.rejects(mijia.select({ revision: status.revision, homeId: '1', deviceIds }), { code: 'INVALID_ARGUMENT' });
  }
});

test('Mijia enforces server QR TTL before/after scan and never commits expired or disconnected auth', async t => {
  let clock = 1_000_000;
  const { mijia, cloud, stored } = fixture(t, { qrTtlMs: 60_000, now: () => clock });

  // Pre-scan TTL expiry before setTimeout fires: skips get_service_status, closes session, drops QR.
  const w1 = await mijia.login({ revision: null });
  assert.equal(w1.qrExpiresAt, 1_060_000);
  clock = 1_060_000;
  const expiredPre = await mijia.status();
  assert.equal(expiredPre.state, 'disconnected');
  assert.equal(expiredPre.qr, undefined);
  assert.equal(expiredPre.qrExpiresAt, undefined);
  assert.equal(cloud.calls.filter(c => c.name === 'get_service_status').length, 0);
  assert.equal(cloud.closed, 1);
  assert.equal(stored.value, null);

  // Post-scan TTL expiry during get_service_status: never reads auth or commits login.
  const w2 = await mijia.login({ revision: expiredPre.revision });
  let authReads = 0;
  cloud.onAuth = async () => { authReads++; return structuredClone(cloud.auth); };
  cloud.onCall = name => {
    if (name === 'get_service_status') {
      clock = w2.qrExpiresAt;
      return ready;
    }
  };
  const expiredDuringStatus = await mijia.status();
  assert.equal(expiredDuringStatus.state, 'disconnected');
  assert.equal(expiredDuringStatus.qr, undefined);
  assert.equal(expiredDuringStatus.qrExpiresAt, undefined);
  assert.equal(authReads, 0);
  assert.equal(cloud.closed, 2);
  assert.equal(stored.value, null);

  // Post-scan TTL expiry during session.auth(): never writes expired auth and closes temp session.
  cloud.onCall = undefined;
  cloud.scan = ready;
  const w3 = await mijia.login({ revision: expiredDuringStatus.revision });
  cloud.onAuth = async () => {
    clock = w3.qrExpiresAt;
    return structuredClone(cloud.auth);
  };
  const expiredDuringAuth = await mijia.status();
  assert.equal(expiredDuringAuth.state, 'disconnected');
  assert.equal(expiredDuringAuth.qr, undefined);
  assert.equal(cloud.closed, 3);
  assert.equal(stored.value, null);

  // Disconnect racing during session.auth(): never writes back disconnected login and closes temp session.
  const w4 = await mijia.login({ revision: expiredDuringAuth.revision });
  const enteredAuth = deferred();
  const releaseAuth = deferred();
  cloud.onAuth = async () => {
    enteredAuth.resolve();
    await releaseAuth.promise;
    return structuredClone(cloud.auth);
  };
  const pollInFlight = mijia.status();
  await enteredAuth.promise;
  const disc = await mijia.disconnect({ revision: w4.revision });
  assert.equal(disc.state, 'disconnected');
  assert.equal(cloud.closed, 4);
  releaseAuth.resolve();
  const afterDisc = await pollInFlight;
  assert.equal(afterDisc.state, 'disconnected');
  assert.equal(afterDisc.qr, undefined);
  assert.equal(stored.value, null);
  assert.equal(mijia.enabled(), false);
});

test('Mijia multi-home selections, 256 cap, legacy overwrite protection and legacy record migration', async t => {
  const { mijia, stored, lamp, cloud, link } = fixture(t);
  const { revision: r0 } = await link(null);

  // Reject mixed, duplicate, cross-home, unknown-home and >256 total selections.
  await assert.rejects(
    mijia.select({ revision: r0, selections: [{ homeId: '1', deviceIds: ['10'] }], homeId: '1', deviceIds: ['10'] }),
    { code: 'INVALID_ARGUMENT' },
  );
  await assert.rejects(
    mijia.select({ revision: r0, selections: [{ homeId: '1', deviceIds: ['10'] }, { homeId: '1', deviceIds: ['11'] }] }),
    { code: 'INVALID_ARGUMENT' },
  );
  await assert.rejects(
    mijia.select({ revision: r0, selections: [{ homeId: '1', deviceIds: ['10', '10'] }] }),
    { code: 'INVALID_ARGUMENT' },
  );
  await assert.rejects(
    mijia.select({ revision: r0, selections: [{ homeId: '1', deviceIds: ['12'] }] }),
    { code: 'INVALID_ARGUMENT' },
  );
  await assert.rejects(
    mijia.select({ revision: r0, selections: [{ homeId: '999', deviceIds: [] }] }),
    { code: 'INVALID_ARGUMENT' },
  );
  await assert.rejects(
    mijia.select({
      revision: r0,
      selections: [
        { homeId: '1', deviceIds: Array.from({ length: 130 }, (_, i) => `a${i}`) },
        { homeId: '2', deviceIds: Array.from({ length: 127 }, (_, i) => `b${i}`) },
      ],
    }),
    { code: 'INVALID_ARGUMENT' },
  );

  // Grant exact devices across two homes; legacy projection stays empty to avoid spurious diffs.
  const multi = await mijia.select({
    revision: r0,
    selections: [
      { homeId: '1', deviceIds: ['10'] },
      { homeId: '2', deviceIds: ['12'] },
    ],
  });
  assert.deepEqual(multi.selections, [
    { homeId: '1', deviceIds: ['10'] },
    { homeId: '2', deviceIds: ['12'] },
  ]);
  assert.equal(multi.homeId, '');
  assert.deepEqual(multi.deviceIds, []);
  assert.equal(mijia.enabled(), true);
  assert.deepEqual(stored.value, {
    auth,
    selections: [
      { homeId: '1', deviceIds: ['10'] },
      { homeId: '2', deviceIds: ['12'] },
    ],
  });

  // Old single-home clients cannot silently overwrite a multi-home grant.
  await assert.rejects(
    mijia.select({ revision: multi.revision, homeId: '1', deviceIds: ['10'] }),
    { code: 'REVISION_CONFLICT' },
  );
  await assert.rejects(
    mijia.select({ revision: multi.revision, homeId: '', deviceIds: [] }),
    { code: 'REVISION_CONFLICT' },
  );
  assert.equal(stored.value.selections.length, 2);

  // Narrowing back to one home drops empty home entries and restores single-home projection.
  const single = await mijia.select({
    revision: multi.revision,
    selections: [
      { homeId: '1', deviceIds: ['10'] },
      { homeId: '2', deviceIds: [] },
    ],
  });
  assert.deepEqual(single.selections, [{ homeId: '1', deviceIds: ['10'] }]);
  assert.equal(single.homeId, '1');
  assert.deepEqual(single.deviceIds, ['10']);

  // Single-home legacy select remains compatible once only one home is active.
  const cleared = await mijia.select({ revision: single.revision, homeId: '1', deviceIds: [] });
  assert.deepEqual(cleared.selections, []);
  assert.equal(cleared.homeId, '');
  assert.deepEqual(cleared.deviceIds, []);
  assert.equal(mijia.enabled(), false);

  // Exact 256 cross-home cap is accepted while 257 is rejected.
  const home1Ids = Array.from({ length: 130 }, (_, i) => `h1-${i}`);
  const home2Ids = Array.from({ length: 126 }, (_, i) => `h2-${i}`);
  cloud.devices = [
    ...home1Ids.map(id => ({ ...lamp, device_id: id, home_id: '1' })),
    ...home2Ids.map(id => ({ ...lamp, device_id: id, home_id: '2' })),
  ];
  const maxed = await mijia.select({
    revision: cleared.revision,
    selections: [
      { homeId: '1', deviceIds: home1Ids },
      { homeId: '2', deviceIds: home2Ids },
    ],
  });
  assert.equal(maxed.selections.reduce((n, item) => n + item.deviceIds.length, 0), 256);

  // Legacy persisted { auth, homeId, deviceIds } record migrates cleanly without widening scope.
  const migrated = fixture(t, {
    initialRevision: 4,
    initialValue: { auth, homeId: '1', deviceIds: ['10', '10'] },
  });
  assert.equal(migrated.mijia.enabled(), true);
  const st = await migrated.mijia.status();
  assert.deepEqual(st.selections, [{ homeId: '1', deviceIds: ['10'] }]);
  assert.equal(st.homeId, '1');
  assert.deepEqual(st.deviceIds, ['10']);
  assert.deepEqual((await migrated.ops.call(reader, 'mijia_devices_list', {})).devices.map(d => d.id), ['10']);

  // Auth refresh persists the migrated selections structure without keeping legacy fields.
  migrated.cloud.auth = { ...auth, serviceToken: 'refreshed-token' };
  await migrated.mijia.status();
  assert.deepEqual(migrated.stored.value, {
    auth: { ...auth, serviceToken: 'refreshed-token' },
    selections: [{ homeId: '1', deviceIds: ['10'] }],
  });

  // Malformed legacy grant (missing homeId) is dropped to empty rather than widening access.
  const malformed = fixture(t, {
    initialRevision: 1,
    initialValue: { auth, homeId: '', deviceIds: ['10'] },
  });
  assert.equal(malformed.mijia.enabled(), false);
  await assert.rejects(malformed.ops.call(bot, 'mijia_devices_list', {}), { code: 'FORBIDDEN' });
});

test('Mijia Bot and scoped OAuth use the same multi-home inventory and verified write path', async t => {
  const { ops, cloud, link, mijia } = fixture(t);
  const { revision } = await link([
    { homeId: '1', deviceIds: ['10'] },
    { homeId: '2', deviceIds: ['12'] },
  ]);

  const adminOauth = { kind: 'oauth', scopes: ['center:admin'] };
  const amapOauth = { kind: 'oauth', scopes: ['pibot:amap:read'] };
  assert.deepEqual(
    ops.list(bot).filter(o => o.domain === 'mijia').map(o => o.name),
    ['mijia_homes_list', 'mijia_devices_list', 'mijia_device_status', 'mijia_device_control'],
  );
  assert.deepEqual(
    ops.list(reader).filter(o => o.domain === 'mijia').map(o => o.name),
    ['mijia_homes_list', 'mijia_devices_list', 'mijia_device_status'],
  );
  assert.deepEqual(
    ops.list(writer).filter(o => o.domain === 'mijia').map(o => o.name),
    ['mijia_device_control'],
  );
  for (const unauthorized of [adminOauth, amapOauth, { kind: 'oauth', scopes: [] }]) {
    assert.equal(ops.list(unauthorized).some(o => o.domain === 'mijia'), false);
    await assert.rejects(ops.call(unauthorized, 'mijia_homes_list', {}), { code: 'FORBIDDEN' });
    await assert.rejects(ops.call(unauthorized, 'mijia_devices_list', {}), { code: 'FORBIDDEN' });
    await assert.rejects(ops.call(unauthorized, 'mijia_device_status', { deviceId: '10' }), { code: 'FORBIDDEN' });
    await assert.rejects(ops.call(unauthorized, 'mijia_device_control', change), { code: 'FORBIDDEN' });
  }

  const homes = await ops.call(reader, 'mijia_homes_list', {});
  assert.deepEqual(homes, { homes: [{ id: '1', name: 'House' }, { id: '2', name: 'Second' }] });
  assert.deepEqual(await ops.call(bot, 'mijia_homes_list', {}), homes);

  const listed = await ops.call(bot, 'mijia_devices_list', {});
  assert.deepEqual(listed.devices.map(d => d.id), ['10', '12']);
  assert.deepEqual(await ops.call(reader, 'mijia_devices_list', {}), listed);
  assert.deepEqual((await mijia.devices({ homeId: '2' })).devices.map(d => d.id), ['12']);
  assert.deepEqual((await ops.call(bot, 'mijia_device_status', { deviceId: '10' })).state, { power: true, brightness: 20 });
  assert.deepEqual((await mijia.deviceStatus('12', { homeId: '2' })).device.id, '12');
  await assert.rejects(mijia.deviceStatus('12', { homeId: '1' }), { code: 'FORBIDDEN' });

  await assert.rejects(ops.call(writer, 'mijia_homes_list', {}), { code: 'FORBIDDEN' });
  await assert.rejects(ops.call(writer, 'mijia_devices_list', {}), { code: 'FORBIDDEN' });
  await assert.rejects(ops.call(writer, 'mijia_device_status', { deviceId: '10' }), { code: 'FORBIDDEN' });
  await assert.rejects(ops.call(reader, 'mijia_device_control', change), { code: 'FORBIDDEN' });
  await assert.rejects(ops.call(writer, 'mijia_device_control', { ...change, deviceId: '11' }), { code: 'FORBIDDEN' });
  for (const bad of [{ property: 'set_property' }, { operation: 'execute_scene' }, { value: 61 }, { value: 110 }, { value: true }]) {
    await assert.rejects(ops.call(bot, 'mijia_device_control', { ...change, ...bad }), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(cloud.calls.some(c => c.name === 'control_device'), false);

  for (const actor of [bot, writer]) {
    assert.deepEqual(await ops.call(actor, 'mijia_device_control', change), { ...change, verified: true });
  }
  assert.deepEqual(
    await ops.call(writer, 'mijia_device_control', { deviceId: '12', property: 'brightness', value: 60 }),
    { deviceId: '12', property: 'brightness', value: 60, verified: true },
  );

  cloud.observed = 20;
  await assert.rejects(ops.call(bot, 'mijia_device_control', change), { code: 'MIJIA_CONTROL_UNCONFIRMED' });
  const writes = cloud.calls.filter(c => c.name === 'control_device');
  assert.equal(writes.length, 4);
  assert.deepEqual(writes[0].args, { device_id: '10', refresh: false, operation: 'set_brightness', value: 60 });

  // Moving a granted device to a different home on cloud denies access before writing.
  cloud.devices[0].home_id = '2';
  await assert.rejects(ops.call(bot, 'mijia_device_control', change), { code: 'FORBIDDEN' });
  assert.equal(cloud.calls.filter(c => c.name === 'control_device').length, 4);

  await mijia.select({ revision, selections: [] });
  assert.equal(cloud.flags.at(-1), false);
  await assert.rejects(ops.call(writer, 'mijia_device_control', change), { code: 'FORBIDDEN' });
});

test('Mijia resolves same-name ambiguity by exact id+homeId and blocks mismatched or unsupported targets before control_device', async t => {
  // Two homes with identically named devices: operations require exact granted id+homeId.
  const sameName = fixture(t);
  sameName.cloud.devices = [
    { ...sameName.lamp, device_id: '10', home_id: '1', name: '吸顶灯', room_name: '客厅' },
    { ...sameName.lamp, device_id: '12', home_id: '2', name: '吸顶灯', room_name: '客厅' },
    { ...sameName.lamp, device_id: '20', home_id: '1', name: 'Lamp', room_name: 'Room' },
    { ...sameName.lamp, device_id: '21', home_id: '2', name: 'Lamp', room_name: 'Room' },
  ];
  await sameName.link([
    { homeId: '1', deviceIds: ['10', '20'] },
    { homeId: '2', deviceIds: ['12', '21'] },
  ]);

  const listed = await sameName.ops.call(reader, 'mijia_devices_list', {});
  assert.deepEqual(
    listed.devices.map(d => ({ id: d.id, homeId: d.homeId, name: d.name })),
    [
      { id: '10', homeId: '1', name: '吸顶灯' },
      { id: '12', homeId: '2', name: '吸顶灯' },
      { id: '20', homeId: '1', name: 'Lamp' },
      { id: '21', homeId: '2', name: 'Lamp' },
    ],
  );
  await assert.rejects(sameName.ops.call(reader, 'mijia_device_status', { deviceId: '吸顶灯' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(
    sameName.ops.call(bot, 'mijia_device_control', { deviceId: '吸顶灯', property: 'brightness', value: 60 }),
    { code: 'INVALID_ARGUMENT' },
  );
  await assert.rejects(sameName.ops.call(reader, 'mijia_device_status', { deviceId: 'Lamp' }), { code: 'FORBIDDEN' });
  await assert.rejects(
    sameName.ops.call(bot, 'mijia_device_control', { deviceId: 'Lamp', property: 'brightness', value: 60 }),
    { code: 'FORBIDDEN' },
  );
  await assert.rejects(sameName.mijia.control('10', 'brightness', 60, { homeId: '2' }), { code: 'FORBIDDEN' });
  assert.equal(sameName.cloud.calls.filter(c => c.name === 'control_device').length, 0);

  assert.deepEqual(
    await sameName.ops.call(bot, 'mijia_device_control', { deviceId: '10', property: 'brightness', value: 60 }),
    { deviceId: '10', property: 'brightness', value: 60, verified: true },
  );
  assert.deepEqual(
    sameName.cloud.calls.filter(c => c.name === 'control_device').map(c => c.args.device_id),
    ['10'],
  );

  // Ambiguous stored multi-home grant for the same deviceId is rejected without explicit homeId before any cloud call.
  const dupGrant = fixture(t, {
    initialRevision: 1,
    initialValue: {
      auth,
      selections: [
        { homeId: '1', deviceIds: ['10'] },
        { homeId: '2', deviceIds: ['10'] },
      ],
    },
  });
  await assert.rejects(dupGrant.ops.call(reader, 'mijia_device_status', { deviceId: '10' }), { code: 'FORBIDDEN' });
  await assert.rejects(dupGrant.ops.call(bot, 'mijia_device_control', change), { code: 'FORBIDDEN' });
  assert.equal(dupGrant.cloud.starts, 0);
  assert.equal(dupGrant.cloud.calls.length, 0);
  await assert.rejects(dupGrant.mijia.control('10', 'brightness', 60, { homeId: '2' }), { code: 'FORBIDDEN' });
  assert.equal(dupGrant.cloud.calls.some(c => c.name === 'control_device'), false);

  // Mismatched device identity or topology during capability lookup aborts before control_device.
  const guard = fixture(t);
  await guard.link([{ homeId: '1', deviceIds: ['10'] }]);
  for (const mutated of [
    { ...guard.lamp, device_id: '11' },
    { ...guard.lamp, home_id: '2' },
    { ...guard.lamp, model: 'other.light' },
    { ...guard.lamp, control_topology: 'subdevice_channel', parent_device_id: '13', channel_siid: 2 },
  ]) {
    guard.cloud.resolveDevice = () => mutated;
    await assert.rejects(guard.ops.call(bot, 'mijia_device_control', change), { code: 'FORBIDDEN' });
  }
  assert.equal(guard.cloud.calls.some(c => c.name === 'control_device'), false);

  // Offline devices and unsupported/read-only properties never invoke control_device.
  guard.cloud.resolveDevice = undefined;
  guard.cloud.devices[0].online = false;
  await assert.rejects(guard.ops.call(bot, 'mijia_device_control', change), { code: 'MIJIA_UNSUPPORTED' });
  guard.cloud.devices[0].online = true;
  await assert.rejects(
    guard.ops.call(bot, 'mijia_device_control', { deviceId: '10', property: 'color_temperature', value: 4000 }),
    { code: 'MIJIA_UNSUPPORTED' },
  );
  guard.cloud.capabilitiesById['10'] = {
    state: { power: true },
    capability_schema: {
      capabilities: [
        { name: 'power', kind: 'property', readable: true, writable: false, value_schema: { type: 'bool' } },
        { name: 'toggle', kind: 'action', writable: true },
      ],
    },
  };
  const roStatus = await guard.ops.call(reader, 'mijia_device_status', { deviceId: '10' });
  assert.deepEqual(roStatus.controls, []);
  await assert.rejects(
    guard.ops.call(bot, 'mijia_device_control', { deviceId: '10', property: 'power', value: false }),
    { code: 'MIJIA_UNSUPPORTED' },
  );
  assert.equal(guard.cloud.calls.some(c => c.name === 'control_device'), false);

  // Receipt mismatch or status read-back drift surfaces MIJIA_CONTROL_UNCONFIRMED.
  delete guard.cloud.capabilitiesById['10'];
  guard.cloud.onControl = dev => ({
    device: dev,
    execution: { operation: 'set_brightness', value: 50, capability: 'brightness' },
    current_state: { brightness: 60 },
  });
  await assert.rejects(guard.ops.call(bot, 'mijia_device_control', change), { code: 'MIJIA_CONTROL_UNCONFIRMED' });
  guard.cloud.onControl = undefined;
  guard.cloud.onStatus = dev => ({
    device: { ...dev, device_id: '11' },
    state: { brightness: 60 },
  });
  await assert.rejects(guard.ops.call(bot, 'mijia_device_control', change), { code: 'MIJIA_CONTROL_UNCONFIRMED' });
});

test('Mijia warm session reuses process, serializes calls, rejects concurrent same-device writes and recovers reads only', async t => {
  const { ops, cloud, stored, link } = fixture(t);
  await link([
    { homeId: '1', deviceIds: ['10'] },
    { homeId: '2', deviceIds: ['12'] },
  ]);
  assert.equal(cloud.starts, 1);
  assert.equal(cloud.closed, 0);

  // Consecutive operations reuse the promoted warm session.
  await ops.call(bot, 'mijia_homes_list', {});
  await ops.call(reader, 'mijia_devices_list', {});
  await ops.call(bot, 'mijia_device_status', { deviceId: '10' });
  assert.equal(cloud.starts, 1);
  assert.equal(cloud.closed, 0);

  // Hold a write in flight: duplicate write on same target fails RUNTIME_BUSY; read serializes cleanly.
  const entered = deferred();
  const release = deferred();
  cloud.beforeCapabilities = async () => {
    cloud.beforeCapabilities = undefined;
    entered.resolve();
    await release.promise;
  };
  const write1 = ops.call(bot, 'mijia_device_control', change);
  await entered.promise;
  await assert.rejects(
    ops.call(writer, 'mijia_device_control', { ...change, value: 80 }),
    { code: 'RUNTIME_BUSY' },
  );
  const readQueued = ops.call(reader, 'mijia_device_status', { deviceId: '10' });
  release.resolve();
  assert.deepEqual(await write1, { ...change, verified: true });
  assert.equal((await readQueued).device.id, '10');
  assert.equal(cloud.maxConcurrentCalls, 1);
  assert.equal(cloud.starts, 1);
  assert.deepEqual(cloud.calls.filter(c => c.name === 'control_device').map(c => c.args.value), [60]);

  // Transient warm-session failure retries once on read with a fresh session.
  let failOnce = true;
  cloud.onCall = name => {
    if (name === 'list_homes' && failOnce) {
      failOnce = false;
      throw new Error('broken warm session');
    }
  };
  const recovered = await ops.call(reader, 'mijia_devices_list', {});
  assert.deepEqual(recovered.devices.map(d => d.id), ['10', '12']);
  assert.equal(cloud.starts, 2);
  assert.equal(cloud.closed, 1);

  // Auth/token failure on warm session destroys it, runs fresh reconnect_service, and expires stored auth.
  failOnce = true;
  cloud.reconnect = pending;
  await assert.rejects(ops.call(bot, 'mijia_devices_list', {}), { code: 'MIJIA_LOGIN_REQUIRED' });
  assert.deepEqual(stored.value, { expired: true });
  assert.equal(cloud.starts, 3);
  assert.equal(cloud.closed, 3);

  // Writes never retry automatically when a warm session fails.
  cloud.reconnect = ready;
  cloud.onCall = undefined;
  await link([{ homeId: '1', deviceIds: ['10'] }]);
  const startsBefore = cloud.starts;
  const writesBefore = cloud.calls.filter(c => c.name === 'control_device').length;
  failOnce = true;
  cloud.onCall = name => {
    if (name === 'list_homes' && failOnce) {
      failOnce = false;
      throw new Error('broken warm session');
    }
  };
  await assert.rejects(ops.call(bot, 'mijia_device_control', change), { code: 'MIJIA_UNAVAILABLE' });
  assert.equal(cloud.starts, startsBefore);
  assert.equal(cloud.calls.filter(c => c.name === 'control_device').length, writesBefore);

  // Idle warm session closes cleanly after idleMs and restarts on demand.
  const idle = fixture(t, { idleMs: 25 });
  await idle.link([{ homeId: '1', deviceIds: ['10'] }]);
  assert.equal(idle.cloud.starts, 1);
  assert.equal(idle.cloud.closed, 0);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(idle.cloud.closed, 1);
  assert.deepEqual((await idle.ops.call(reader, 'mijia_devices_list', {})).devices.map(d => d.id), ['10']);
  assert.equal(idle.cloud.starts, 2);
});

test('Mijia revocation (disconnect, in-lane shrink and queued write) prevents any write', async t => {
  // Full disconnect during capability lookup blocks the write.
  const full = fixture(t);
  const { revision: r1 } = await full.link([{ homeId: '1', deviceIds: ['10'] }]);
  full.cloud.beforeCapabilities = () => full.mijia.disconnect({ revision: r1 });
  await assert.rejects(full.ops.call(bot, 'mijia_device_control', change), { code: 'REVISION_CONFLICT' });
  assert.equal(full.cloud.calls.some(c => c.name === 'control_device'), false);
  assert.equal(full.mijia.enabled(), false);

  // In-lane partial shrink revoking device 10 blocks its write without disabling device 12.
  const partial = fixture(t);
  const { revision: r2 } = await partial.link([
    { homeId: '1', deviceIds: ['10'] },
    { homeId: '2', deviceIds: ['12'] },
  ]);
  partial.cloud.beforeCapabilities = () => partial.mijia.select({
    revision: r2,
    selections: [{ homeId: '2', deviceIds: ['12'] }],
  });
  await assert.rejects(partial.ops.call(bot, 'mijia_device_control', change), { code: 'REVISION_CONFLICT' });
  assert.equal(partial.cloud.calls.some(c => c.name === 'control_device'), false);
  assert.equal(partial.mijia.enabled(), true);
  assert.deepEqual((await partial.ops.call(reader, 'mijia_devices_list', {})).devices.map(d => d.id), ['12']);

  // A write queued behind an in-flight read is aborted when its grant is shrunk before execution.
  const queued = fixture(t);
  const { revision: r3 } = await queued.link([
    { homeId: '1', deviceIds: ['10'] },
    { homeId: '2', deviceIds: ['12'] },
  ]);
  const entered = deferred();
  const release = deferred();
  queued.cloud.beforeCapabilities = async () => {
    queued.cloud.beforeCapabilities = undefined;
    entered.resolve();
    await release.promise;
  };
  const readRejected = assert.rejects(
    queued.ops.call(reader, 'mijia_device_status', { deviceId: '10' }),
    { code: 'REVISION_CONFLICT' },
  );
  await entered.promise;
  const writeRejected = assert.rejects(
    queued.ops.call(bot, 'mijia_device_control', { deviceId: '12', property: 'brightness', value: 60 }),
    { code: 'REVISION_CONFLICT' },
  );
  await queued.mijia.select({ revision: r3, selections: [{ homeId: '1', deviceIds: ['10'] }] });
  release.resolve();
  await Promise.all([readRejected, writeRejected]);
  assert.equal(queued.cloud.calls.some(c => c.name === 'control_device'), false);

  // Expanding selection while the warm lane is busy uses an isolated session without deadlocking.
  const exp = fixture(t);
  const { revision: r4 } = await exp.link([{ homeId: '1', deviceIds: ['10'] }]);
  const expEntered = deferred();
  const expRelease = deferred();
  exp.cloud.beforeCapabilities = async () => {
    exp.cloud.beforeCapabilities = undefined;
    expEntered.resolve();
    await expRelease.promise;
  };
  const expRead = assert.rejects(
    exp.ops.call(reader, 'mijia_device_status', { deviceId: '10' }),
    { code: 'REVISION_CONFLICT' },
  );
  await expEntered.promise;
  const expanded = await exp.mijia.select({
    revision: r4,
    selections: [{ homeId: '1', deviceIds: ['10', '11'] }],
  });
  assert.deepEqual(expanded.selections, [{ homeId: '1', deviceIds: ['10', '11'] }]);
  assert.equal(exp.cloud.starts, 2);
  assert.equal(exp.cloud.closed, 1);
  expRelease.resolve();
  await expRead;
  assert.deepEqual((await exp.ops.call(reader, 'mijia_devices_list', {})).devices.map(d => d.id), ['10', '11']);
  assert.equal(exp.cloud.starts, 2);
  assert.equal(exp.cloud.closed, 1);

  // Upstream account swap (userId mismatch) expires stored auth, drops warm session and blocks writes.
  const swap = fixture(t);
  await swap.link([{ homeId: '1', deviceIds: ['10'] }]);
  swap.cloud.auth = { ...auth, userId: 2 };
  await assert.rejects(swap.ops.call(bot, 'mijia_device_control', change), { code: 'MIJIA_LOGIN_REQUIRED' });
  assert.deepEqual(swap.stored.value, { expired: true });
  assert.equal(swap.mijia.enabled(), false);
  assert.equal(swap.cloud.closed, 1);
  assert.equal(swap.cloud.calls.some(c => c.name === 'control_device'), false);

  // Closing the manager tears down the warm session and rejects subsequent access.
  const closing = fixture(t);
  await closing.link([{ homeId: '1', deviceIds: ['10'] }]);
  assert.equal(closing.cloud.closed, 0);
  await closing.mijia.close();
  assert.equal(closing.cloud.closed, 1);
  assert.equal(closing.mijia.enabled(), false);
  await assert.rejects(closing.mijia.status(), { code: 'MIJIA_UNAVAILABLE' });
  await assert.rejects(closing.mijia.homes(), { code: 'MIJIA_UNAVAILABLE' });
  await assert.rejects(closing.ops.call(bot, 'mijia_homes_list', {}), { code: 'FORBIDDEN' });
});

test('Mijia expiration/relink drops previous access, unavailable reasons are distinguished, and removal works without Python', async t => {
  const { mijia, link, cloud, stored } = fixture(t);
  await link();
  cloud.reconnect = pending;
  assert.equal((await mijia.status()).state, 'expired');
  assert.equal(mijia.enabled(), false);
  assert.deepEqual(stored.value, { expired: true });

  cloud.reconnect = ready;
  await link();

  // Distinguish installing vs not_installed vs start_failed vs service_unavailable.
  cloud.runtime = 'installing';
  const installing = await mijia.status();
  assert.equal(installing.state, 'unavailable');
  assert.equal(installing.installed, false);
  assert.equal(installing.reason, 'installing');
  assert.equal(installing.linked, true);
  assert.equal(mijia.enabled(), false);

  cloud.runtime = 'not_installed';
  const notInstalled = await mijia.status();
  assert.equal(notInstalled.state, 'unavailable');
  assert.equal(notInstalled.installed, false);
  assert.equal(notInstalled.reason, 'not_installed');

  cloud.runtime = 'ready';
  cloud.onStart = () => { throw Object.assign(new Error('missing pkg'), { code: 'MIJIA_NOT_INSTALLED' }); };
  const missingPkg = await mijia.status();
  assert.equal(missingPkg.state, 'unavailable');
  assert.equal(missingPkg.installed, false);
  assert.equal(missingPkg.reason, 'not_installed');

  cloud.onStart = () => { throw new Error('spawn failed'); };
  const startFailed = await mijia.status();
  assert.equal(startFailed.state, 'unavailable');
  assert.equal(startFailed.installed, true);
  assert.equal(startFailed.reason, 'start_failed');

  cloud.onStart = undefined;
  cloud.onCall = name => { if (name === 'reconnect_service') throw new Error('cloud 503'); };
  const svcDown = await mijia.status();
  assert.equal(svcDown.state, 'unavailable');
  assert.equal(svcDown.installed, true);
  assert.equal(svcDown.reason, 'service_unavailable');

  // Unlinking works even when Python runtime is unavailable.
  cloud.onCall = undefined;
  cloud.runtime = 'not_installed';
  const removed = await mijia.disconnect({ revision: svcDown.revision });
  assert.equal(removed.state, 'unavailable');
  assert.equal(removed.installed, false);
  assert.equal(removed.reason, 'not_installed');
  assert.equal(removed.linked, false);
  assert.equal(stored.value, null);
});

test('Mijia runtimeState handles explicit Python, installing marker and disable flags without reading cwd', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pibot-mijia-rt-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const venvDir = join(root, 'venv');
  const binDir = join(venvDir, 'bin');
  const pythonPath = join(binDir, 'python');
  const markerPath = join(venvDir, '.installing');
  await mkdir(binDir, { recursive: true });

  for (const flag of ['false', '0', 'no', 'off', 'FALSE']) {
    assert.deepEqual(runtimeState({ PIBOT_MIJIA_INSTALL: flag }), { state: 'not_installed', python: null });
  }
  assert.deepEqual(runtimeState({ PIBOT_MIJIA_PYTHON: 'build/mijia-venv/bin/python' }), { state: 'not_installed', python: null });
  assert.deepEqual(runtimeState({ PIBOT_MIJIA_PYTHON: pythonPath }), { state: 'not_installed', python: null });

  // Live installing marker reports installing only when install is not disabled.
  await writeFile(markerPath, `${process.pid}\n`, 'utf8');
  assert.deepEqual(runtimeState({ PIBOT_MIJIA_PYTHON: pythonPath }), { state: 'installing', python: null });
  assert.deepEqual(
    runtimeState({ PIBOT_MIJIA_PYTHON: pythonPath, PIBOT_MIJIA_INSTALL: 'false' }),
    { state: 'not_installed', python: null },
  );

  // Stale or malformed markers never falsely report installing.
  const stale = new Date(Date.now() - 20 * 60 * 1000);
  await utimes(markerPath, stale, stale);
  assert.deepEqual(runtimeState({ PIBOT_MIJIA_PYTHON: pythonPath }), { state: 'not_installed', python: null });

  await writeFile(markerPath, 'not-a-pid', 'utf8');
  assert.deepEqual(runtimeState({ PIBOT_MIJIA_PYTHON: pythonPath }), { state: 'not_installed', python: null });

  // Symlink marker is ignored (lstat requires a regular file).
  const targetMarker = join(root, 'real-marker');
  await writeFile(targetMarker, `${process.pid}`, 'utf8');
  await rm(markerPath, { force: true });
  try {
    await symlink(targetMarker, markerPath);
    assert.deepEqual(runtimeState({ PIBOT_MIJIA_PYTHON: pythonPath }), { state: 'not_installed', python: null });
  } catch (error) {
    // Windows without Developer Mode may forbid creating file symlinks.
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error;
  }

  // Remove the symlink before creating a regular marker; writeFile would follow it.
  await rm(markerPath, { force: true });
  // Executable explicit PIBOT_MIJIA_PYTHON is masked while a live install marker is active unless opt-out is set.
  await writeFile(pythonPath, '#!/bin/sh\n', 'utf8');
  await chmod(pythonPath, 0o755);
  await writeFile(markerPath, `${process.pid}\n`, 'utf8');
  assert.deepEqual(runtimeState({ PIBOT_MIJIA_PYTHON: pythonPath }), { state: 'installing', python: null });
  assert.deepEqual(
    runtimeState({ PIBOT_MIJIA_PYTHON: pythonPath, PIBOT_MIJIA_INSTALL: 'false' }),
    { state: 'ready', python: pythonPath },
  );
  await rm(markerPath, { force: true });
  assert.deepEqual(runtimeState({ PIBOT_MIJIA_PYTHON: pythonPath }), { state: 'ready', python: pythonPath });
});

test('Mijia shared devices, split/multi-channel pre-flight guards, duplicate DIDs, virtual matching and real ranges', async t => {
  // 1. Shared cloud devices + virtual false-positive elimination + .s1 sibling taint.
  const f = fixture(t);
  f.cloud.devices.push(
    { ...f.lamp, device_id: '16', home_id: 'shared', name: 'Broken Shared', model: '' },
    { ...f.lamp, device_id: 'blt.3.group99', name: '客厅场景灯', model: 'yeelink.light.scene1' },
    { ...f.lamp, device_id: '17', name: 'Strip', model: 'mgroup.light.strip1' },
    { ...f.lamp, device_id: '18', name: 'Scene Device', device_type: 'scene' },
    { ...f.lamp, device_id: '19', name: 'Virtual Device', model: 'xiaomi.virtual.v1' },
    { ...f.lamp, device_id: '30', name: 'Bad Switch' },
    { ...f.lamp, device_id: '30.s1', parent_device_id: '30', control_topology: 'subdevice_channel', channel_siid: 1, name: 'Bad 1' },
    { ...f.lamp, device_id: '30.s2', parent_device_id: '30', control_topology: 'subdevice_channel', channel_siid: 2, name: 'Bad 2' },
    { ...f.lamp, device_id: '40', name: 'Unsplit 2-Gang', device_type: 'switch', model: 'lumi.switch.b2' },
    { ...f.lamp, device_id: '41', name: 'Single + LED', device_type: 'switch', model: 'lumi.switch.b1' },
  );
  const { revision: r0 } = await f.link(null);
  const st = await f.mijia.status();
  assert.deepEqual(st.homes.find(h => h.id === 'shared'), { id: 'shared', name: 'Shared devices', shared: true });
  assert.equal(st.devices.find(d => d.id === '15')?.shared, true);
  assert.equal(st.devices.find(d => d.id === '15')?.selectable, true);
  assert.equal(st.devices.find(d => d.id === '16')?.reason, 'unsupported_virtual');
  assert.equal(st.devices.find(d => d.id === 'blt.3.group99')?.selectable, true);
  assert.equal(st.devices.find(d => d.id === '17')?.selectable, true);
  assert.equal(st.devices.find(d => d.id === '18')?.reason, 'unsupported_virtual');
  assert.equal(st.devices.find(d => d.id === '19')?.reason, 'unsupported_virtual');
  // Sibling .s1 taints the whole parent group so .s2 cannot mis-control siid=2.
  assert.equal(st.devices.find(d => d.id === '30')?.reason, 'multi_channel_parent');
  assert.equal(st.devices.find(d => d.id === '30.s1')?.reason, 'unmapped_channel');
  assert.equal(st.devices.find(d => d.id === '30.s2')?.reason, 'unmapped_channel');
  for (const blockedId of ['13', '18', '19', '30', '30.s1', '30.s2']) {
    await assert.rejects(f.mijia.select({ revision: r0, selections: [{ homeId: '1', deviceIds: [blockedId] }] }), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(f.mijia.select({ revision: r0, selections: [{ homeId: 'shared', deviceIds: ['16'] }] }), { code: 'INVALID_ARGUMENT' });

  // Authorize shared device, mapped channel 13.s2, switches 40 & 41, and standalone 10.
  await f.mijia.select({
    revision: r0,
    selections: [
      { homeId: 'shared', deviceIds: ['15'] },
      { homeId: '1', deviceIds: ['10', '13.s2', '40', '41', 'blt.3.group99'] },
    ],
  });
  assert.deepEqual(
    (await f.ops.call(reader, 'mijia_homes_list', {})).homes,
    [{ id: '1', name: 'House' }, { id: 'shared', name: 'Shared devices', shared: true }],
  );
  assert.deepEqual(
    await f.ops.call(writer, 'mijia_device_control', { deviceId: '15', property: 'brightness', value: 60 }),
    { deviceId: '15', property: 'brightness', value: 60, verified: true },
  );

  // 2. Split channel pre-flight siid verification: mismatched/missing siid blocks BEFORE control_device.
  const writesBefore = f.cloud.calls.filter(c => c.name === 'control_device').length;
  f.cloud.capabilitiesById['13.s2'] = {
    state: { power: true },
    capability_schema: {
      capabilities: [{ name: 'power', kind: 'property', readable: true, writable: true, backing_name: 'on-2', value_schema: { type: 'bool' } }],
    },
    profile_driven_schema: {
      writable_properties: [{ name: 'on-2', siid: 3, piid: 1, type: 'bool', writable: true }],
    },
  };
  const unmappedSt = await f.ops.call(reader, 'mijia_device_status', { deviceId: '13.s2' });
  assert.equal(unmappedSt.readOnly, true);
  assert.equal(unmappedSt.readOnlyReason, 'unmapped_channel');
  assert.deepEqual(unmappedSt.controls, []);
  assert.deepEqual(unmappedSt.state, {});
  await assert.rejects(
    f.ops.call(bot, 'mijia_device_control', { deviceId: '13.s2', property: 'power', value: false }),
    { code: 'MIJIA_UNSUPPORTED' },
  );
  assert.equal(f.cloud.calls.filter(c => c.name === 'control_device').length, writesBefore);

  // Verified siid=2 allows control and rejects mismatched execution.target.siid.
  f.cloud.capabilitiesById['13.s2'] = {
    state: { power: true },
    capability_schema: {
      capabilities: [{ name: 'power', kind: 'property', readable: true, writable: true, backing_name: 'on', value_schema: { type: 'bool' } }],
    },
    profile_driven_schema: {
      writable_properties: [{ name: 'on', siid: 2, piid: 1, type: 'bool', writable: true }],
    },
  };
  f.cloud.observedState = { power: false };
  f.cloud.onControl = dev => ({
    device: dev,
    execution: { operation: 'turn_off', capability: 'power', value: false, target: { siid: 3, name: 'on' } },
  });
  await assert.rejects(
    f.ops.call(bot, 'mijia_device_control', { deviceId: '13.s2', property: 'power', value: false }),
    { code: 'MIJIA_CONTROL_UNCONFIRMED' },
  );
  f.cloud.onControl = dev => ({
    device: dev,
    execution: { operation: 'turn_off', capability: 'power', value: false, target: { siid: 2, name: 'on' } },
  });
  assert.deepEqual(
    await f.ops.call(bot, 'mijia_device_control', { deviceId: '13.s2', property: 'power', value: false }),
    { deviceId: '13.s2', property: 'power', value: false, verified: true },
  );
  f.cloud.onControl = undefined;

  // 3. Unsplit multi-channel switch stays read-only with 0 control_device calls; indicator light is not ambiguous.
  const writesBeforeSwitch = f.cloud.calls.filter(c => c.name === 'control_device').length;
  f.cloud.capabilitiesById['40'] = {
    state: { power: true, temperature: 25 },
    capability_schema: {
      capabilities: [{ name: 'power', kind: 'property', readable: true, writable: true, backing_name: 'on', value_schema: { type: 'bool' } }],
    },
    profile_driven_schema: {
      writable_properties: [
        { name: 'on', siid: 2, piid: 1, type: 'bool', writable: true },
        { name: 'on-2', siid: 3, piid: 1, type: 'bool', writable: true },
      ],
    },
  };
  const ambSt = await f.ops.call(reader, 'mijia_device_status', { deviceId: '40' });
  assert.equal(ambSt.readOnly, true);
  assert.equal(ambSt.readOnlyReason, 'multi_channel_ambiguous');
  assert.deepEqual(ambSt.state, { temperature: 25 });
  await assert.rejects(
    f.ops.call(bot, 'mijia_device_control', { deviceId: '40', property: 'power', value: false }),
    { code: 'MIJIA_UNSUPPORTED' },
  );
  assert.equal(f.cloud.calls.filter(c => c.name === 'control_device').length, writesBeforeSwitch);

  f.cloud.capabilitiesById['41'] = {
    state: { power: true },
    capability_schema: {
      capabilities: [{ name: 'power', kind: 'property', readable: true, writable: true, backing_name: 'on', value_schema: { type: 'bool' } }],
    },
    profile_driven_schema: {
      writable_properties: [
        { name: 'on', siid: 2, piid: 1, type: 'bool', writable: true },
        { name: 'on-2', siid: 4, piid: 1, type: 'bool', writable: true, description: '状态指示灯' },
      ],
    },
  };
  assert.deepEqual(
    await f.ops.call(bot, 'mijia_device_control', { deviceId: '41', property: 'power', value: false }),
    { deviceId: '41', property: 'power', value: false, verified: true },
  );

  // 4. Real capability ranges: negative temperature, float + fractional step tolerance, >10000 CT, enum choices.
  f.cloud.capabilitiesById['10'] = {
    state: { target_temperature: 22, color_temperature: 4000, mode: 1 },
    capability_schema: {
      capabilities: [
        { name: 'target_temperature', kind: 'property', readable: true, writable: true, value_schema: { type: 'float', range: [-20, 30, 0.5], unit: 'celsius' } },
        { name: 'color_temperature', kind: 'property', readable: true, writable: true, value_schema: { type: 'uint', range: [2700, 12000, 100], unit: 'kelvin' } },
        { name: 'mode', kind: 'property', readable: true, writable: true, value_schema: { type: 'uint', enum: [{ value: 1, description: 'Cool' }, { value: 2, desc_zh_cn: '制热' }] } },
      ],
    },
  };
  const rangeWritesBefore = f.cloud.calls.filter(c => c.name === 'control_device').length;
  for (const bad of [
    { deviceId: '10', property: 'target_temperature', value: -21 },
    { deviceId: '10', property: 'target_temperature', value: 24.3 },
    { deviceId: '10', property: 'mode', value: 3 },
  ]) {
    await assert.rejects(f.ops.call(bot, 'mijia_device_control', bad), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(f.cloud.calls.filter(c => c.name === 'control_device').length, rangeWritesBefore);

  f.cloud.observedState = { target_temperature: -18 };
  assert.deepEqual(
    await f.ops.call(bot, 'mijia_device_control', { deviceId: '10', property: 'target_temperature', value: -18 }),
    { deviceId: '10', property: 'target_temperature', value: -18, verified: true },
  );
  f.cloud.observedState = { target_temperature: 24.50001 };
  assert.deepEqual(
    await f.ops.call(bot, 'mijia_device_control', { deviceId: '10', property: 'target_temperature', value: 24.5 }),
    { deviceId: '10', property: 'target_temperature', value: 24.5, verified: true },
  );
  f.cloud.observedState = { color_temperature: 11500 };
  assert.deepEqual(
    await f.ops.call(bot, 'mijia_device_control', { deviceId: '10', property: 'color_temperature', value: 11500 }),
    { deviceId: '10', property: 'color_temperature', value: 11500, verified: true },
  );
  f.cloud.observedState = { mode: 2 };
  assert.deepEqual(
    await f.ops.call(bot, 'mijia_device_control', { deviceId: '10', property: 'mode', value: 2 }),
    { deviceId: '10', property: 'mode', value: 2, verified: true },
  );

  // 5. Duplicate device_id across homes does not fail directory and never calls control_device.
  const dup = fixture(t, {
    initialRevision: 1,
    initialValue: { auth, selections: [{ homeId: '1', deviceIds: ['10', '11'] }] },
  });
  dup.cloud.devices = [
    { ...dup.lamp, device_id: '10', home_id: '1', name: 'Lamp A' },
    { ...dup.lamp, device_id: '10', home_id: '2', name: 'Lamp B' },
    { ...dup.lamp, device_id: '11', home_id: '1', name: 'Unique Lamp' },
  ];
  const dupSt = await dup.mijia.status();
  assert.equal(dupSt.state, 'connected');
  assert.deepEqual(dupSt.devices.filter(d => d.id === '10').map(d => d.reason), ['duplicate_device_id', 'duplicate_device_id']);
  assert.equal(dupSt.devices.find(d => d.id === '11')?.selectable, true);
  await assert.rejects(
    dup.mijia.select({ revision: dupSt.revision, selections: [{ homeId: '1', deviceIds: ['10'] }] }),
    { code: 'INVALID_ARGUMENT' },
  );
  assert.deepEqual((await dup.ops.call(reader, 'mijia_devices_list', {})).devices.map(d => d.id), ['11']);
  await assert.rejects(dup.ops.call(bot, 'mijia_device_control', change), { code: 'FORBIDDEN' });
  assert.equal(dup.cloud.calls.some(c => c.name === 'control_device'), false);
});
