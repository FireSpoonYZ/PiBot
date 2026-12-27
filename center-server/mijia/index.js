import { isDeepStrictEqual } from 'node:util';
import { directory, fail, inspectDevice, validId } from './devices.js';
import { runtimeState, startSession } from './stdio.js';

const MAX_SELECTED = 256;
const MAX_WAITING = 16;
const QR_TTL_MS = 125_000;
const DEFAULT_IDLE_MS = 120_000;
const empty = { selections: [], homeId: '', deviceIds: [], homes: [], devices: [] };
const safeErrors = new Set([
  'INVALID_ARGUMENT', 'FORBIDDEN', 'REVISION_CONFLICT', 'MIJIA_LOGIN_REQUIRED',
  'MIJIA_UNSUPPORTED', 'MIJIA_CONTROL_UNCONFIRMED', 'RUNTIME_BUSY',
]);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validRevision(revision) {
  return revision === null || (Number.isSafeInteger(revision) && revision >= 0);
}

function validateRevisionBody(body) {
  if (!isObject(body) || Object.keys(body).some(k => k !== 'revision') || !validRevision(body.revision)) {
    fail('INVALID_ARGUMENT');
  }
}

function validateSelectionBody(body) {
  if (!isObject(body) || !validRevision(body.revision)) fail('INVALID_ARGUMENT');
  if (Object.hasOwn(body, 'selections')) {
    if (Object.keys(body).some(k => k !== 'revision' && k !== 'selections') ||
        !Array.isArray(body.selections) || body.selections.length > MAX_SELECTED) fail('INVALID_ARGUMENT');
    const seenHomes = new Set();
    const requested = [];
    const canonical = [];
    let total = 0;
    for (const entry of body.selections) {
      if (!isObject(entry) || Object.keys(entry).some(k => k !== 'homeId' && k !== 'deviceIds') ||
          !validId(entry.homeId) || seenHomes.has(entry.homeId) || !Array.isArray(entry.deviceIds)) {
        fail('INVALID_ARGUMENT');
      }
      const seenDevices = new Set();
      for (const id of entry.deviceIds) {
        if (!validId(id) || seenDevices.has(id)) fail('INVALID_ARGUMENT');
        seenDevices.add(id);
      }
      total += entry.deviceIds.length;
      if (total > MAX_SELECTED) fail('INVALID_ARGUMENT');
      seenHomes.add(entry.homeId);
      const item = { homeId: entry.homeId, deviceIds: [...entry.deviceIds] };
      requested.push(item);
      if (item.deviceIds.length) canonical.push(item);
    }
    return { legacy: false, requested, canonical };
  }
  const fields = ['revision', 'homeId', 'deviceIds'];
  if (Object.keys(body).some(k => !fields.includes(k))) fail('INVALID_ARGUMENT');
  const { homeId, deviceIds } = body;
  if (!Array.isArray(deviceIds) || deviceIds.length > MAX_SELECTED || !deviceIds.every(validId) ||
      new Set(deviceIds).size !== deviceIds.length || (!validId(homeId) && !(homeId === '' && !deviceIds.length))) {
    fail('INVALID_ARGUMENT');
  }
  const requested = homeId ? [{ homeId, deviceIds: [...deviceIds] }] : [];
  const canonical = deviceIds.length ? [{ homeId, deviceIds: [...deviceIds] }] : [];
  return { legacy: true, requested, canonical };
}

function parseTargetOptions(opts) {
  if (opts === undefined || opts === null) return { homeId: undefined };
  if (!isObject(opts) || Object.keys(opts).some(k => k !== 'homeId')) fail('INVALID_ARGUMENT');
  if (opts.homeId !== undefined && !validId(opts.homeId)) fail('INVALID_ARGUMENT');
  return { homeId: opts.homeId };
}

function validAuth(auth, prior) {
  return auth?.userId && auth.serviceToken && auth.ssecurity && (!prior || prior.userId === auth.userId);
}

// Read persisted grants from either multi-home { selections } or legacy { homeId, deviceIds }.
// Never expands scope; drops malformed entries and deduplicates strictly.
function readSelections(value) {
  if (!value?.auth) return [];
  if (Array.isArray(value.selections)) {
    const out = [];
    const seenHomes = new Set();
    for (const item of value.selections) {
      if (!isObject(item) || !validId(item.homeId) || seenHomes.has(item.homeId) || !Array.isArray(item.deviceIds)) continue;
      const ids = [];
      const seenIds = new Set();
      for (const id of item.deviceIds) {
        if (!validId(id) || seenIds.has(id)) continue;
        seenIds.add(id);
        ids.push(id);
      }
      if (!ids.length) continue;
      seenHomes.add(item.homeId);
      out.push({ homeId: item.homeId, deviceIds: ids });
    }
    return out;
  }
  if (validId(value.homeId) && Array.isArray(value.deviceIds)) {
    const ids = [];
    const seenIds = new Set();
    for (const id of value.deviceIds) {
      if (!validId(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      ids.push(id);
    }
    return ids.length ? [{ homeId: value.homeId, deviceIds: ids }] : [];
  }
  return [];
}

function projectSelections(selections) {
  // Multi-home leaves legacy homeId/deviceIds empty so old single-home clients do not show a spurious diff.
  if (selections.length === 1) {
    return { selections, homeId: selections[0].homeId, deviceIds: [...selections[0].deviceIds] };
  }
  return { selections, homeId: '', deviceIds: [] };
}

function hasGrant(selections, homeId, deviceId) {
  return selections.some(s => s.homeId === homeId && s.deviceIds.includes(deviceId));
}

function grantedHomesForDevice(selections, deviceId) {
  const homes = [];
  for (const s of selections) {
    if (s.deviceIds.includes(deviceId)) homes.push(s.homeId);
  }
  return homes;
}

function isSubsetSelections(next, prev) {
  return next.every(item => item.deviceIds.every(id => hasGrant(prev, item.homeId, id)));
}

function validateAgainstInventory(requested, inventory) {
  const selectableHomes = new Set(inventory.homes.filter(h => h?.selectable !== false).map(h => h.id));
  for (const entry of requested) {
    if (!selectableHomes.has(entry.homeId)) fail('INVALID_ARGUMENT');
    for (const id of entry.deviceIds) {
      const matches = inventory.devices.filter(d => d.homeId === entry.homeId && d.id === id && d.selectable !== false);
      if (matches.length !== 1) fail('INVALID_ARGUMENT');
    }
  }
}

function unavailableReason(state) {
  return state === 'installing' ? 'installing' : 'not_installed';
}

function sanitize(error) {
  fail(safeErrors.has(error?.code) ? error.code : 'MIJIA_UNAVAILABLE');
}

export function openMijia({
  record,
  notifyAll,
  available,
  runtime,
  start = startSession,
  idleMs = DEFAULT_IDLE_MS,
  qrTtlMs = QR_TTL_MS,
  now = Date.now,
}) {
  let pending, timer, pollPromise, warm, inLane = false, waiting = 0, loginBusy = false, closed = false;
  let pendingClose = Promise.resolve();
  let policyEpoch = 0, authEpoch = 0;
  let lane = Promise.resolve();
  const activeControls = new Set();

  const probeRuntime = runtime
    ? () => {
      const result = runtime();
      return typeof result === 'string' ? result : (result?.state || 'not_installed');
    }
    : available
      ? () => (available() ? 'ready' : 'not_installed')
      : () => runtimeState().state;
  const isAvailable = () => probeRuntime() === 'ready';

  function enabled() {
    if (closed || !isAvailable()) return false;
    return readSelections(record.read().value).length > 0;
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
  function view(state, extra = {}) {
    const { revision, value } = record.read();
    const isInstalled = extra.installed ?? (state !== 'unavailable');
    return { ...empty, revision, state, linked: Boolean(value?.auth), installed: isInstalled, ...extra };
  }
  function armIdle(entry) {
    clearTimeout(entry.idleTimer);
    if (closed || warm !== entry || !Number.isFinite(idleMs) || idleMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      if (warm === entry && !inLane) void dropWarm(entry);
    }, idleMs).unref();
  }
  async function dropWarm(target) {
    const entry = warm;
    if (!entry || (target && entry !== target)) return;
    warm = undefined;
    clearTimeout(entry.idleTimer);
    await entry.session.close().catch(() => {});
  }
  async function stopPending(target) {
    const login = pending;
    if (!login || (target && login !== target)) {
      if (!target) await pendingClose;
      return;
    }
    clearTimeout(timer);
    pending = undefined;
    const closing = login.session.close().catch(() => {});
    pendingClose = closing;
    await closing;
  }
  function currentFallbackView() {
    const rt = probeRuntime();
    if (rt !== 'ready') return view('unavailable', { installed: false, reason: unavailableReason(rt) });
    const { value } = record.read();
    return view(value?.auth ? 'connected' : (value?.expired ? 'expired' : 'disconnected'));
  }
  function isPendingValid(entry) {
    return !closed && pending === entry && record.read().revision === entry.revision && now() < entry.qrExpiresAt;
  }
  function enqueue(fn) {
    if (closed) fail('MIJIA_UNAVAILABLE');
    if (waiting >= MAX_WAITING) fail('RUNTIME_BUSY');
    waiting++;
    const run = lane.then(async () => {
      waiting--;
      if (closed) fail('MIJIA_UNAVAILABLE');
      inLane = true;
      if (warm) clearTimeout(warm.idleTimer);
      try {
        return await fn();
      } finally {
        inLane = false;
        if (warm) {
          if (closed || warm.session.alive === false || !Number.isFinite(idleMs) || idleMs <= 0) {
            await dropWarm(warm);
          } else {
            armIdle(warm);
          }
        }
      }
    });
    lane = run.then(() => {}, () => {});
    return run;
  }
  async function startFresh(auth) {
    try {
      return await start(auth);
    } catch (error) {
      if (error?.code === 'MIJIA_NOT_INSTALLED') fail('MIJIA_NOT_INSTALLED');
      fail('MIJIA_START_FAILED');
    }
  }
  async function expire(revision) {
    current(revision);
    policyEpoch++;
    authEpoch++;
    save(revision, { expired: true });
    await dropWarm();
    return view('expired');
  }
  async function syncAuth(session, revision, value, skipAuthWrite) {
    const auth = await session.auth();
    if (!validAuth(auth, value.auth)) {
      await expire(revision);
      fail('MIJIA_LOGIN_REQUIRED');
    }
    const selections = readSelections(value);
    if (!skipAuthWrite && !isDeepStrictEqual(auth, value.auth)) {
      current(revision);
      const nextRevision = record.write(revision, { auth, selections });
      return { revision: nextRevision, value: { auth, selections }, auth };
    }
    return { revision, value: { auth, selections }, auth };
  }
  function canReuseWarm(value, expectedAuthEpoch) {
    return Boolean(
      warm && warm.authEpoch === expectedAuthEpoch && warm.userId === value.auth.userId && warm.session.alive !== false,
    );
  }
  async function ensureWarm({ verifyReconnect, skipAuthWrite }) {
    const { revision, value } = record.read();
    if (!value?.auth) fail('MIJIA_LOGIN_REQUIRED');
    const rt = probeRuntime();
    if (rt !== 'ready') {
      await dropWarm();
      fail(rt === 'installing' ? 'MIJIA_INSTALLING' : 'MIJIA_NOT_INSTALLED');
    }
    const startAuthEpoch = authEpoch;
    if (canReuseWarm(value, startAuthEpoch)) {
      clearTimeout(warm.idleTimer);
      const entry = warm;
      if (verifyReconnect) {
        const { service } = await entry.session.call('reconnect_service');
        if (service?.qr?.login_state === 'pending') {
          await expire(revision);
          fail('MIJIA_LOGIN_REQUIRED');
        }
        if (service?.connected !== true) {
          await dropWarm(entry);
          fail('MIJIA_UNAVAILABLE');
        }
      }
      const synced = await syncAuth(entry.session, revision, value, skipAuthWrite);
      if (closed || authEpoch !== startAuthEpoch || warm !== entry) fail('REVISION_CONFLICT');
      return { entry, ...synced };
    }
    await dropWarm();
    const session = await startFresh(value.auth);
    let entry;
    try {
      const { service } = await session.call('reconnect_service');
      if (service?.qr?.login_state === 'pending') {
        await expire(revision);
        fail('MIJIA_LOGIN_REQUIRED');
      }
      if (service?.connected !== true) fail('MIJIA_UNAVAILABLE');
      const synced = await syncAuth(session, revision, value, skipAuthWrite);
      if (closed || authEpoch !== startAuthEpoch) fail('REVISION_CONFLICT');
      entry = { session, userId: synced.auth.userId, authEpoch: startAuthEpoch, lastInventory: null, idleTimer: null };
      warm = entry;
      return { entry, ...synced };
    } catch (error) {
      if (warm === entry) warm = undefined;
      await session.close().catch(() => {});
      throw error;
    }
  }
  // Warm session runs strictly serial (upstream adapter is not concurrent-safe).
  // Reads retry once on a broken reused session to recover or surface expiration; writes never retry.
  async function connected(task, { verifyReconnect = false, allowRetry = false, skipAuthWrite = false } = {}) {
    const startAuthEpoch = authEpoch;
    for (let attempt = 0; attempt < 2; attempt++) {
      const snap = record.read().value;
      const reusing = Boolean(snap?.auth && canReuseWarm(snap, startAuthEpoch));
      let ctx;
      try {
        ctx = await ensureWarm({ verifyReconnect, skipAuthWrite });
        const inventory = await directory(ctx.entry.session);
        current(ctx.revision);
        ctx.entry.lastInventory = inventory;
        const result = await task(ctx.entry.session, inventory, ctx.value, ctx.revision);
        if (!skipAuthWrite) current(ctx.revision);
        return result;
      } catch (error) {
        const code = error?.code;
        const domainError = code === 'FORBIDDEN' || code === 'INVALID_ARGUMENT'
          || code === 'REVISION_CONFLICT' || code === 'MIJIA_UNSUPPORTED';
        if (!domainError || ctx?.entry?.session?.alive === false) {
          await dropWarm(ctx?.entry);
        }
        const canRetry = allowRetry && attempt === 0 && reusing && !domainError
          && code !== 'MIJIA_LOGIN_REQUIRED' && code !== 'MIJIA_NOT_INSTALLED'
          && code !== 'MIJIA_INSTALLING' && code !== 'MIJIA_START_FAILED'
          && !closed && authEpoch === startAuthEpoch;
        if (canRetry) continue;
        throw error;
      }
    }
  }
  async function login(body) {
    validateRevisionBody(body);
    if (closed) fail('MIJIA_UNAVAILABLE');
    current(body.revision);
    if (!isAvailable()) fail('MIJIA_UNAVAILABLE');
    if (loginBusy) fail('RUNTIME_BUSY');
    loginBusy = true;
    try {
      await stopPending();
      const session = await startFresh();
      try {
        const { service } = await session.call('prepare_login', { force_reauth: true, reopen_qr: false });
        if (service?.qr?.login_state !== 'pending') fail('MIJIA_UNAVAILABLE');
        const qr = await session.qr();
        current(body.revision);
        policyEpoch++;
        authEpoch++;
        const revision = save(body.revision, null);
        await dropWarm();
        if (closed) fail('MIJIA_UNAVAILABLE');
        const qrExpiresAt = now() + qrTtlMs;
        const entry = { session, revision, qr, qrExpiresAt };
        pending = entry;
        timer = setTimeout(() => {
          if (pending === entry) void stopPending(entry);
        }, qrTtlMs).unref();
        return view('pending', { qr, qrExpiresAt });
      } finally {
        if (pending?.session !== session) await session.close().catch(() => {});
      }
    } catch (error) {
      sanitize(error);
    } finally {
      loginBusy = false;
    }
  }
  async function poll(loginEntry) {
    const { session, revision, qr, qrExpiresAt } = loginEntry;
    let waitingScan = false;
    let promoted = false;
    try {
      // Enforce server-side QR TTL before and after scanning; never commit expired or disconnected logins.
      if (!isPendingValid(loginEntry)) {
        await stopPending(loginEntry);
        return currentFallbackView();
      }
      const { service } = await session.call('get_service_status');
      if (!isPendingValid(loginEntry)) {
        await stopPending(loginEntry);
        return currentFallbackView();
      }
      if (service?.connected !== true) {
        waitingScan = service?.qr?.login_state === 'pending';
        return waitingScan ? view('pending', { qr, qrExpiresAt }) : await expire(revision);
      }
      const auth = await session.auth();
      if (!isPendingValid(loginEntry)) {
        await stopPending(loginEntry);
        return currentFallbackView();
      }
      if (!validAuth(auth)) return await expire(revision);
      clearTimeout(timer);
      current(revision);
      policyEpoch++;
      authEpoch++;
      const pollAuthEpoch = authEpoch;
      const next = save(revision, { auth, selections: [] });
      pending = undefined;
      await session.clearQr?.().catch(() => {});
      const inventory = await directory(session);
      current(next);
      if (!closed && authEpoch === pollAuthEpoch && record.read().revision === next && !warm &&
          Number.isFinite(idleMs) && idleMs > 0) {
        const entry = { session, userId: auth.userId, authEpoch: pollAuthEpoch, lastInventory: inventory, idleTimer: null };
        warm = entry;
        if (!inLane) armIdle(entry);
        promoted = true;
      }
      return view('connected', { ...inventory, ...projectSelections([]) });
    } finally {
      if (!waitingScan && !promoted) {
        if (pending === loginEntry) {
          clearTimeout(timer);
          pending = undefined;
        }
        await session.close().catch(() => {});
      }
    }
  }
  function render(_session, inventory, value) {
    return view('connected', { ...inventory, ...projectSelections(readSelections(value)) });
  }
  async function status() {
    if (closed) fail('MIJIA_UNAVAILABLE');
    const rt = probeRuntime();
    if (rt !== 'ready') {
      await Promise.all([stopPending(), dropWarm()]);
      return view('unavailable', { installed: false, reason: unavailableReason(rt) });
    }
    if (pending) {
      const active = pending;
      if (!pollPromise) {
        pollPromise = poll(active).finally(() => { pollPromise = undefined; });
      }
      try {
        return await pollPromise;
      } catch (error) {
        if (error?.code === 'MIJIA_LOGIN_REQUIRED') return view('expired');
        if (pending !== active) {
          const nowRt = probeRuntime();
          if (nowRt !== 'ready') return view('unavailable', { installed: false, reason: unavailableReason(nowRt) });
          const { value } = record.read();
          if (!value?.auth) return view(value?.expired ? 'expired' : 'disconnected');
        }
        return view('unavailable', { installed: true, reason: 'service_unavailable' });
      }
    }
    const { value } = record.read();
    if (!value?.auth) {
      await dropWarm();
      return view(value?.expired ? 'expired' : 'disconnected');
    }
    return enqueue(async () => {
      try {
        const currentRt = probeRuntime();
        if (currentRt !== 'ready') {
          await dropWarm();
          return view('unavailable', { installed: false, reason: unavailableReason(currentRt) });
        }
        if (pending) return await status();
        const live = record.read().value;
        if (!live?.auth) {
          await dropWarm();
          return view(live?.expired ? 'expired' : 'disconnected');
        }
        return await connected(render, { verifyReconnect: true, allowRetry: true });
      } catch (error) {
        if (error?.code === 'MIJIA_LOGIN_REQUIRED') return view('expired');
        if (error?.code === 'REVISION_CONFLICT') {
          const nowRt = probeRuntime();
          if (nowRt !== 'ready') return view('unavailable', { installed: false, reason: unavailableReason(nowRt) });
          const now = record.read().value;
          if (!now?.auth) return view(now?.expired ? 'expired' : 'disconnected');
          if (warm?.lastInventory) return view('connected', { ...warm.lastInventory, ...projectSelections(readSelections(now)) });
        }
        if (error?.code === 'MIJIA_INSTALLING') return view('unavailable', { installed: false, reason: 'installing' });
        if (error?.code === 'MIJIA_NOT_INSTALLED') return view('unavailable', { installed: false, reason: 'not_installed' });
        if (error?.code === 'MIJIA_START_FAILED') return view('unavailable', { installed: true, reason: 'start_failed' });
        return view('unavailable', { installed: true, reason: 'service_unavailable' });
      }
    });
  }
  async function selectIsolated(expectedRevision, parsed) {
    const snap = record.read();
    if (snap.revision !== expectedRevision) fail('REVISION_CONFLICT');
    if (!snap.value?.auth) fail('MIJIA_LOGIN_REQUIRED');
    const session = await startFresh(snap.value.auth);
    try {
      const { service } = await session.call('reconnect_service');
      if (service?.qr?.login_state === 'pending') {
        await expire(expectedRevision);
        fail('MIJIA_LOGIN_REQUIRED');
      }
      if (service?.connected !== true) fail('MIJIA_UNAVAILABLE');
      const auth = await session.auth();
      if (!validAuth(auth, snap.value.auth)) {
        await expire(expectedRevision);
        fail('MIJIA_LOGIN_REQUIRED');
      }
      const inventory = await directory(session);
      current(expectedRevision);
      const liveSelections = readSelections(record.read().value);
      if (parsed.legacy && liveSelections.length > 1) fail('REVISION_CONFLICT');
      validateAgainstInventory(parsed.requested, inventory);
      policyEpoch++;
      save(expectedRevision, { auth, selections: parsed.canonical });
      if (warm && warm.userId === auth.userId) warm.lastInventory = inventory;
      return view('connected', { ...inventory, ...projectSelections(parsed.canonical) });
    } finally {
      if (session !== warm?.session) await session.close().catch(() => {});
    }
  }
  async function select(body) {
    try {
      const parsed = validateSelectionBody(body);
      if (closed) fail('MIJIA_UNAVAILABLE');
      const snap = record.read();
      if (snap.revision !== body.revision) fail('REVISION_CONFLICT');
      if (!snap.value?.auth) fail('MIJIA_LOGIN_REQUIRED');
      const currentSelections = readSelections(snap.value);
      if (parsed.legacy && currentSelections.length > 1) fail('REVISION_CONFLICT');
      if (!isAvailable()) fail('MIJIA_UNAVAILABLE');

      if (inLane) {
        const knownHomes = new Set([
          ...currentSelections.map(s => s.homeId),
          ...(warm?.lastInventory?.homes?.filter(h => h?.selectable !== false).map(h => h.id) ?? []),
        ]);
        const pureShrink = isSubsetSelections(parsed.canonical, currentSelections)
          && parsed.requested.every(s => knownHomes.has(s.homeId));
        if (pureShrink) {
          current(body.revision);
          policyEpoch++;
          save(body.revision, { auth: snap.value.auth, selections: parsed.canonical });
          const inv = warm?.lastInventory ?? { homes: [], devices: [] };
          return view('connected', { ...inv, ...projectSelections(parsed.canonical) });
        }
        return await selectIsolated(body.revision, parsed);
      }

      return await enqueue(() => connected(async (_session, inventory, value, revision) => {
        current(body.revision);
        const liveSelections = readSelections(value);
        if (parsed.legacy && liveSelections.length > 1) fail('REVISION_CONFLICT');
        validateAgainstInventory(parsed.requested, inventory);
        policyEpoch++;
        save(revision, { auth: value.auth, selections: parsed.canonical });
        return view('connected', { ...inventory, ...projectSelections(parsed.canonical) });
      }, { verifyReconnect: false, allowRetry: true, skipAuthWrite: true }));
    } catch (error) {
      sanitize(error);
    }
  }
  async function disconnect(body) {
    validateRevisionBody(body);
    current(body.revision);
    policyEpoch++;
    authEpoch++;
    save(body.revision, null);
    await Promise.all([stopPending(), dropWarm()]);
    const rt = probeRuntime();
    return rt === 'ready'
      ? view('disconnected')
      : view('unavailable', { installed: false, reason: unavailableReason(rt) });
  }
  async function shared(kind, id, change, opts) {
    try {
      if (closed) fail('MIJIA_UNAVAILABLE');
      const { homeId: targetHomeId } = parseTargetOptions(opts);
      if (kind === 'device' && !validId(id)) fail('INVALID_ARGUMENT');
      if (!enabled()) fail('FORBIDDEN');

      const entrySnap = record.read();
      const entrySelections = readSelections(entrySnap.value);
      const startPolicyEpoch = policyEpoch;
      const startAuthEpoch = authEpoch;
      const startUserId = entrySnap.value?.auth?.userId;

      let exactHomeId = targetHomeId;
      if (kind === 'device') {
        if (targetHomeId) {
          if (!hasGrant(entrySelections, targetHomeId, id)) fail('FORBIDDEN');
        } else {
          const homesForId = grantedHomesForDevice(entrySelections, id);
          if (homesForId.length !== 1) fail('FORBIDDEN');
          exactHomeId = homesForId[0];
        }
      }

      const lockKey = change ? `${exactHomeId}\0${id}` : null;
      if (lockKey) {
        if (activeControls.has(lockKey)) fail('RUNTIME_BUSY');
        activeControls.add(lockKey);
      }

      try {
        return await enqueue(async () => {
          if (change && (policyEpoch !== startPolicyEpoch || authEpoch !== startAuthEpoch)) {
            fail('REVISION_CONFLICT');
          }
          if (!enabled()) fail('FORBIDDEN');
          const liveSnap = record.read().value;
          const liveSelections = readSelections(liveSnap);
          if (kind === 'device' && (
            !liveSnap?.auth || (change && liveSnap.auth.userId !== startUserId) || !hasGrant(liveSelections, exactHomeId, id)
          )) {
            fail('FORBIDDEN');
          }
          return connected(async (session, inventory, value, revision) => {
            const selections = readSelections(value);
            const selectableHomes = new Set(inventory.homes.filter(h => h?.selectable !== false).map(h => h.id));
            const devices = inventory.devices.filter(d =>
              d?.selectable !== false && selectableHomes.has(d.homeId) && hasGrant(selections, d.homeId, d.id),
            );
            const authorizedHomeIds = new Set(devices.map(d => d.homeId));
            const homes = inventory.homes.filter(h => h?.selectable !== false && authorizedHomeIds.has(h.id));
            if (kind === 'homes') return { homes };
            if (kind === 'devices') {
              return { devices: targetHomeId ? devices.filter(d => d.homeId === targetHomeId) : devices };
            }
            const matches = devices.filter(d => d.id === id && d.homeId === exactHomeId);
            if (matches.length !== 1) fail('FORBIDDEN');
            const device = matches[0];
            if (!change) return inspectDevice(session, device);
            if (device.readOnly === true || device.controllable === false) fail('MIJIA_UNSUPPORTED');
            // Upstream control_device takes only device_id; refuse writes when cloud lists the same id in multiple homes.
            if (inventory.devices.filter(d => d.id === id).length !== 1) fail('FORBIDDEN');

            let abortError;
            const beforeWrite = () => {
              if (closed || policyEpoch !== startPolicyEpoch || authEpoch !== startAuthEpoch) {
                abortError = Object.assign(new Error('REVISION_CONFLICT'), { code: 'REVISION_CONFLICT' });
                throw abortError;
              }
              try {
                current(revision);
              } catch (error) {
                abortError = error;
                throw error;
              }
              const latest = record.read().value;
              if (!latest?.auth || latest.auth.userId !== startUserId || !hasGrant(readSelections(latest), exactHomeId, id)) {
                abortError = Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
                throw abortError;
              }
            };
            try {
              return await inspectDevice(session, device, { ...change, beforeWrite });
            } catch (error) {
              if (abortError) throw abortError;
              throw error;
            }
          }, { verifyReconnect: false, allowRetry: !change });
        });
      } finally {
        if (lockKey) activeControls.delete(lockKey);
      }
    } catch (error) {
      sanitize(error);
    }
  }
  return {
    enabled,
    status,
    login,
    select,
    disconnect,
    homes: () => shared('homes'),
    devices: opts => shared('devices', undefined, undefined, opts),
    deviceStatus: (id, opts) => shared('device', id, undefined, opts),
    control: (id, property, value, opts) => shared('device', id, { property, value }, opts),
    async close() {
      closed = true;
      policyEpoch++;
      authEpoch++;
      await Promise.all([stopPending(), dropWarm()]);
      await lane;
      await Promise.all([stopPending(), dropWarm()]);
    },
  };
}
