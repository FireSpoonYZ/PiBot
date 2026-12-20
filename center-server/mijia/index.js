import { isDeepStrictEqual } from 'node:util';
import { directory, fail, inspectDevice, validId } from './devices.js';
import { installed, startSession } from './stdio.js';

const empty = { homeId: '', deviceIds: [], homes: [], devices: [] };
const safeErrors = new Set(['INVALID_ARGUMENT', 'FORBIDDEN', 'REVISION_CONFLICT', 'MIJIA_LOGIN_REQUIRED',
  'MIJIA_UNSUPPORTED', 'MIJIA_CONTROL_UNCONFIRMED', 'RUNTIME_BUSY']);

function validate(body, selection = false) {
  const fields = selection ? ['revision', 'homeId', 'deviceIds'] : ['revision'];
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !fields.includes(k)) ||
      (body.revision !== null && (!Number.isSafeInteger(body.revision) || body.revision < 0))) fail('INVALID_ARGUMENT');
  if (!selection) return;
  const { homeId, deviceIds } = body;
  if (!Array.isArray(deviceIds) || deviceIds.length > 256 || !deviceIds.every(validId) ||
      new Set(deviceIds).size !== deviceIds.length || (!validId(homeId) && !(homeId === '' && !deviceIds.length))) fail('INVALID_ARGUMENT');
}

function validAuth(auth, prior) {
  return auth?.userId && auth.serviceToken && auth.ssecurity && (!prior || prior.userId === auth.userId);
}

export function openMijia({ record, notifyAll, available = installed, start = startSession }) {
  let pending, timer, busy, closed = false;

  function enabled() {
    if (closed || !available()) return false;
    const value = record.read().value;
    return Boolean(value?.auth && value.homeId && value.deviceIds?.length);
  }
  function current(revision) {
    if (closed || record.read().revision !== revision) fail('REVISION_CONFLICT');
  }
  function save(revision, value) {
    current(revision);
    const next = record.write(revision, value);
    notifyAll();
    return next;
  }
  function view(state, extra) {
    const { revision, value } = record.read();
    return { ...empty, revision, state, linked: Boolean(value?.auth), ...extra };
  }
  async function stopPending() {
    clearTimeout(timer);
    const login = pending;
    pending = undefined;
    if (login) await login.session.close();
  }
  // No queued controls: a busy Center must not run a stale write after the user unlinks.
  async function exclusive(task) {
    if (closed) fail('MIJIA_UNAVAILABLE');
    if (busy) fail('RUNTIME_BUSY');
    busy = task();
    try { return await busy; }
    catch (error) { fail(safeErrors.has(error?.code) ? error.code : 'MIJIA_UNAVAILABLE'); }
    finally { busy = undefined; }
  }
  function expire(revision) {
    save(revision, { expired: true });
    return view('expired');
  }
  async function login(body) {
    validate(body);
    current(body.revision);
    if (!available()) fail('MIJIA_UNAVAILABLE');
    await stopPending();
    const session = await start();
    try {
      const { service } = await session.call('prepare_login', { force_reauth: true, reopen_qr: false });
      if (service?.qr?.login_state !== 'pending') fail('MIJIA_UNAVAILABLE');
      const qr = await session.qr();
      const revision = save(body.revision, null);
      pending = { session, revision, qr };
      timer = setTimeout(() => {
        if (pending?.session !== session) return;
        void stopPending().catch(() => {});
      }, 125000).unref();
      return view('pending', { qr });
    } finally { if (pending?.session !== session) await session.close(); }
  }
  async function poll() {
    const { session, revision, qr } = pending;
    let waiting = false;
    try {
      const { service } = await session.call('get_service_status');
      current(revision);
      if (pending?.session !== session) return view('disconnected');
      if (service?.connected !== true) {
        waiting = service?.qr?.login_state === 'pending';
        return waiting ? view('pending', { qr }) : expire(revision);
      }
      clearTimeout(timer);
      const auth = await session.auth();
      if (!validAuth(auth)) return expire(revision);
      const next = save(revision, { auth, homeId: '', deviceIds: [] });
      const inventory = await directory(session);
      current(next);
      return view('connected', inventory);
    } finally {
      if (!waiting && pending?.session === session) await stopPending();
    }
  }
  async function connected(task, selection) {
    let { revision, value } = record.read();
    if (!value?.auth) fail('MIJIA_LOGIN_REQUIRED');
    if (!available()) fail('MIJIA_UNAVAILABLE');
    const session = await start(value.auth);
    try {
      const { service } = await session.call('reconnect_service');
      if (service?.qr?.login_state === 'pending') {
        expire(revision);
        fail('MIJIA_LOGIN_REQUIRED');
      }
      if (service?.connected !== true) fail('MIJIA_UNAVAILABLE');
      const auth = await session.auth();
      if (!validAuth(auth, value.auth)) {
        expire(revision);
        fail('MIJIA_LOGIN_REQUIRED');
      }
      const inventory = await directory(session);
      current(revision);
      if (selection) {
        const { homeId, deviceIds } = selection;
        if ((homeId && !inventory.homes.some(h => h.id === homeId)) ||
            !deviceIds.every(id => inventory.devices.some(d => d.id === id && d.homeId === homeId))) fail('INVALID_ARGUMENT');
        value = { auth, homeId, deviceIds };
        revision = save(revision, value);
      } else if (!isDeepStrictEqual(auth, value.auth)) {
        revision = record.write(revision, { ...value, auth });
      }
      const result = await task(session, inventory, value, () => current(revision));
      current(revision);
      return result;
    } finally { await session.close(); }
  }
  function render(_session, inventory, { homeId, deviceIds }) {
    return view('connected', { ...inventory, homeId, deviceIds });
  }
  async function status() {
    const { value } = record.read();
    if (!available()) return view('unavailable');
    try {
      if (pending) return await poll();
      if (!value?.auth) return view(value?.expired ? 'expired' : 'disconnected');
      return await connected(render);
    } catch (error) {
      if (error?.code === 'MIJIA_LOGIN_REQUIRED') return view('expired');
      return view('unavailable');
    }
  }
  async function select(body) {
    validate(body, true);
    current(body.revision);
    return connected(render, body);
  }
  async function disconnect(body) {
    validate(body);
    save(body.revision, null);
    await stopPending();
    return view(available() ? 'disconnected' : 'unavailable');
  }
  function shared(kind, id, change) {
    return exclusive(async () => {
      if (!enabled()) fail('FORBIDDEN');
      if (kind === 'device' && !record.read().value.deviceIds.includes(id)) fail('FORBIDDEN');
      return connected(async (session, inventory, { homeId, deviceIds }, check) => {
        const homes = inventory.homes.filter(h => h.id === homeId);
        const devices = inventory.devices.filter(d => d.homeId === homeId && deviceIds.includes(d.id));
        if (kind === 'homes') return { homes };
        if (kind === 'devices') return { devices };
        const device = devices.find(d => d.id === id);
        if (!device) fail('FORBIDDEN');
        return inspectDevice(session, device, change && { ...change, beforeWrite: check });
      });
    });
  }
  return {
    enabled, status: () => exclusive(status), login: body => exclusive(() => login(body)),
    select: body => exclusive(() => select(body)), disconnect,
    homes: () => shared('homes'), devices: () => shared('devices'),
    deviceStatus: id => shared('device', id), control: (id, property, value) => shared('device', id, { property, value }),
    async close() {
      closed = true;
      await stopPending();
      await busy?.catch(() => {});
    },
  };
}
