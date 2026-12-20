import test from 'node:test';
import assert from 'node:assert/strict';
import { openMijia } from '../../center-server/mijia/index.js';
import { openOperations } from '../../center-server/operations/index.js';

const bot = { kind: 'bot' };
const reader = { kind: 'oauth', scopes: ['pibot:mijia:read'] };
const writer = { kind: 'oauth', scopes: ['pibot:mijia:write'] };
const change = { deviceId: '10', property: 'brightness', value: 60 };
const auth = { userId: 1, serviceToken: 'synthetic-only', ssecurity: 'synthetic-only' };
const pending = { service: { connected: false, qr: { login_state: 'pending', login_url: 'private' } } };
const ready = { service: { connected: true, has_saved_login: true } };

function fixture(t) {
  const stored = { revision: null, value: null };
  const record = {
    read: () => structuredClone(stored),
    write(revision, value) {
      assert.equal(revision, stored.revision);
      stored.value = structuredClone(value);
      return stored.revision = (revision ?? -1) + 1;
    },
  };
  const lamp = { device_id: '10', home_id: '1', name: 'Lamp', model: 'test.light', room_name: 'Room', online: true, control_topology: 'standalone' };
  const cloud = {
    available: true, scan: pending, reconnect: ready, closed: 0, calls: [], flags: [], observed: 60,
    devices: [lamp, { ...lamp, device_id: '11', name: 'Other' }, { ...lamp, device_id: '12', home_id: '2' },
      { ...lamp, device_id: '13' }, { ...lamp, device_id: '13.s2', parent_device_id: '13', control_topology: 'subdevice_channel' },
      { ...lamp, device_id: 'group.14' }, { ...lamp, device_id: '15', home_id: 'shared' }],
  };
  const session = {
    auth: async () => auth,
    qr: async () => 'data:image/png;base64,cW0=',
    close: async () => { cloud.closed++; },
    async call(name, args) {
      cloud.calls.push({ name, args });
      switch (name) {
        case 'prepare_login': return pending;
        case 'get_service_status': return cloud.scan;
        case 'reconnect_service': return cloud.reconnect;
        case 'list_homes': return { homes: [{ home_id: '1', name: 'House', owner_uid: 'private' }, { home_id: '2', name: 'Second' }] };
        case 'list_devices': return { devices: cloud.devices };
        case 'get_device_capabilities': {
          await cloud.beforeCapabilities?.();
          return { device: lamp, state: { power: true, brightness: 20, secret: 'private' }, capability_schema: { capabilities: [
            { name: 'power', kind: 'property', readable: true, writable: true, value_schema: { type: 'bool' } },
            { name: 'brightness', kind: 'property', readable: true, writable: true, value_schema: { type: 'uint', range: [10, 100, 10] } },
            { name: 'toggle', kind: 'action', writable: true },
          ] } };
        }
        case 'control_device': return { device: lamp, execution: { operation: 'set_brightness', value: 60, capability: 'brightness' }, current_state: { brightness: 60 } };
        case 'get_device_status': return { device: lamp, state: { brightness: cloud.observed } };
        default: throw new Error('Unexpected upstream tool');
      }
    },
  };
  const mijia = openMijia({
    record, available: () => cloud.available, start: async () => session,
    notifyAll: () => cloud.flags.push(mijia.enabled()),
  });
  t.after(() => mijia.close());
  const ops = openOperations({
    owner: assert.fail, bridge: { call: assert.fail },
    store: { acceptDispatchMessage: assert.fail, getDispatchMessage: assert.fail },
    mijia, connectorTools: () => ({ mijia: mijia.enabled() }),
  });
  async function link() {
    await mijia.login({ revision: stored.revision });
    cloud.scan = ready;
    const { state, revision } = await mijia.status();
    assert.equal(state, 'connected');
    assert.equal(mijia.enabled(), false);
    return mijia.select({ revision, homeId: '1', deviceIds: ['10'] });
  }
  return { mijia, ops, cloud, stored, link };
}

test('Mijia QR can be cancelled; a fresh sign-in does not grant any device', async t => {
  const { mijia, cloud, stored, ops } = fixture(t);
  assert.equal((await mijia.status()).state, 'disconnected');
  await assert.rejects(mijia.login({ revision: null, auth }), { code: 'INVALID_ARGUMENT' });
  const wait = await mijia.login({ revision: null });
  assert.equal(wait.state, 'pending');
  assert.match(wait.qr, /^data:image\/png/);
  assert.deepEqual(await mijia.status(), wait);
  assert.equal(stored.value, null);
  await assert.rejects(mijia.disconnect({ revision: null }), { code: 'REVISION_CONFLICT' });
  const clear = await mijia.disconnect({ revision: wait.revision });
  assert.equal(cloud.closed, 1);
  await mijia.login({ revision: clear.revision });
  cloud.scan = ready;
  const status = await mijia.status();
  assert.equal(status.state, 'connected');
  assert.doesNotMatch(JSON.stringify(status), /synthetic-only|private|base64/);
  assert.deepEqual(status.devices.map(d => d.id), ['10', '11', '12']);
  assert.deepEqual(status.deviceIds, []);
  assert.equal(ops.list(bot).some(o => o.domain === 'mijia'), false);
  await assert.rejects(ops.call(bot, 'mijia_devices_list', {}), { code: 'FORBIDDEN' });
  for (const deviceIds of [['12'], ['10', '10'], ['13.s2'], ['13'], ['group.14']]) {
    await assert.rejects(mijia.select({ revision: status.revision, homeId: '1', deviceIds }), { code: 'INVALID_ARGUMENT' });
  }
});

test('Mijia Bot and scoped OAuth use the same filtered inventory and verified write path', async t => {
  const { ops, cloud, link, mijia } = fixture(t);
  const { revision } = await link();
  assert.deepEqual(await ops.call(reader, 'mijia_homes_list', {}), { homes: [{ id: '1', name: 'House' }] });
  const listed = await ops.call(bot, 'mijia_devices_list', {});
  assert.deepEqual(listed.devices.map(d => d.id), ['10']);
  assert.deepEqual(await ops.call(reader, 'mijia_devices_list', {}), listed);
  assert.deepEqual((await ops.call(bot, 'mijia_device_status', { deviceId: '10' })).state, { power: true, brightness: 20 });
  await assert.rejects(ops.call(writer, 'mijia_homes_list', {}), { code: 'FORBIDDEN' });
  await assert.rejects(ops.call(reader, 'mijia_device_control', change), { code: 'FORBIDDEN' });
  await assert.rejects(ops.call(writer, 'mijia_device_control', { ...change, deviceId: '11' }), { code: 'FORBIDDEN' });
  for (const bad of [{ property: 'set_property' }, { operation: 'execute_scene' }, { value: 61 }, { value: 110 }, { value: true }]) {
    await assert.rejects(ops.call(bot, 'mijia_device_control', { ...change, ...bad }), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(cloud.calls.some(c => c.name === 'control_device'), false);
  for (const actor of [bot, writer]) assert.deepEqual(await ops.call(actor, 'mijia_device_control', change), { ...change, verified: true });
  cloud.observed = 20;
  await assert.rejects(ops.call(bot, 'mijia_device_control', change), { code: 'MIJIA_CONTROL_UNCONFIRMED' });
  const writes = cloud.calls.filter(c => c.name === 'control_device');
  assert.equal(writes.length, 3);
  assert.deepEqual(writes[0].args, { device_id: '10', refresh: false, operation: 'set_brightness', value: 60 });
  cloud.devices[0].home_id = '2';
  await assert.rejects(ops.call(bot, 'mijia_device_control', change), { code: 'FORBIDDEN' });
  await mijia.select({ revision, homeId: '1', deviceIds: [] });
  assert.equal(cloud.flags.at(-1), false);
  await assert.rejects(ops.call(writer, 'mijia_device_control', change), { code: 'FORBIDDEN' });
});

test('Mijia expiration/relink drops previous access, and removal works without Python', async t => {
  const { mijia, link, cloud, stored } = fixture(t);
  await link();
  cloud.reconnect = pending;
  assert.equal((await mijia.status()).state, 'expired');
  assert.equal(mijia.enabled(), false);
  assert.deepEqual(stored.value, { expired: true });
  cloud.reconnect = ready;
  await link();
  cloud.available = false;
  const status = await mijia.status();
  assert.equal(status.state, 'unavailable');
  assert.equal(status.linked, true);
  assert.equal(mijia.enabled(), false);
  await mijia.disconnect({ revision: status.revision });
  assert.equal(stored.value, null);
});

test('Mijia revocation during a device lookup prevents the write', async t => {
  const { mijia, ops, cloud, link } = fixture(t);
  const { revision } = await link();
  cloud.beforeCapabilities = () => mijia.disconnect({ revision });
  await assert.rejects(ops.call(bot, 'mijia_device_control', change));
  assert.equal(cloud.calls.some(c => c.name === 'control_device'), false);
  assert.equal(mijia.enabled(), false);
});
