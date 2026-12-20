// Pure incremental state machine for Center `getBotSync({ epoch, sinceSeq })`.
// Shared by desktop-client (Center-authoritative directory cache) and
// host-tasks (Host-side directoryBotsCache) so bot directory syncing stays
// independent of task data and never treats a `diff` as a full replacement.

import { normalizeBotLastReply } from '../center-contract/host-events.js';

export function copyDirectoryBot({ lastReply: rawReply, ...bot }) {
  const lastReply = normalizeBotLastReply(rawReply);
  if (lastReply) bot.lastReply = lastReply;
  return bot;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : '';
}

export function botDirectoryKey(deviceId, botId) {
  return JSON.stringify([deviceId, botId]);
}

export function compareBotDirectoryEntries(a, b) {
  const aArchived = a.archivedAt !== null && a.archivedAt !== undefined;
  const bArchived = b.archivedAt !== null && b.archivedAt !== undefined;
  if (aArchived !== bArchived) return aArchived ? 1 : -1;
  const aPrimary = a.isPrimary === true;
  const bPrimary = b.isPrimary === true;
  if (aPrimary !== bPrimary) return aPrimary ? -1 : 1;
  const aTime = Date.parse(a.lastActivityAt || a.createdAt || '') || 0;
  const bTime = Date.parse(b.lastActivityAt || b.createdAt || '') || 0;
  if (bTime !== aTime) return bTime - aTime;
  if (a.botId !== b.botId) return a.botId < b.botId ? -1 : 1;
  return a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0;
}

export function toBotDirectoryEntry(bot, device, online = bot.online) {
  const resolvedModel = bot.resolvedModel ?? undefined;
  const effectiveRef = resolvedModel ? resolvedModel.effectiveModelRef : (bot.modelRef ?? null);
  const deviceName = device?.displayName || nonEmptyText(bot.deviceName) || bot.deviceId;
  const platform = nonEmptyText(device?.platform) || nonEmptyText(bot.platform);
  return {
    ...bot,
    role: typeof bot.role === 'string' && bot.role ? bot.role : (typeof bot.name === 'string' ? bot.name : bot.botId),
    description: bot.description ?? '',
    cwd: bot.cwd ?? '',
    modelRef: effectiveRef,
    ...(resolvedModel ? { resolvedModel } : {}),
    primaryConversationId: bot.primaryConversationId ?? '',
    createdAt: bot.createdAt ?? '',
    isPrimary: Boolean(bot.isPrimary),
    lastActivityAt: bot.lastActivityAt ?? null,
    lastPreview: bot.lastPreview ?? null,
    archivedAt: bot.archivedAt ?? null,
    deviceName,
    ...(platform ? { platform } : {}),
    online: Boolean(online),
    avatar: bot.avatar ?? null,
    avatarRevision: bot.avatarRevision ?? 0,
    cwdRevision: bot.cwdRevision ?? 0,
  };
}

export function normalizeCenterDevice(raw) {
  if (!isPlainObject(raw)) return null;
  const deviceId = nonEmptyText(raw.deviceId);
  if (!deviceId) return null;
  const rawName = nonEmptyText(raw.displayName) || nonEmptyText(raw.name);
  const name = rawName || deviceId;
  const platform = nonEmptyText(raw.platform) || null;
  const online = Boolean(raw.online);
  const validControl = raw.controlProtocol === 0 || raw.controlProtocol === 1 || raw.controlProtocol === 2;
  const validScope = raw.scopeProtocol === 0 || raw.scopeProtocol === 1;
  const hasProtocols = validControl && validScope;
  const controlProtocol = online && validControl ? raw.controlProtocol : 0;
  const scopeProtocol = online && validScope ? raw.scopeProtocol : 0;
  const hostSessionSeq = Number.isSafeInteger(raw.hostSessionSeq) && raw.hostSessionSeq >= 0
    ? (online ? raw.hostSessionSeq : 0)
    : null;
  return {
    deviceId,
    name,
    rawName,
    platform,
    online,
    hasProtocols,
    controlProtocol,
    scopeProtocol,
    hostSessionSeq,
  };
}

export function normalizeCenterDevices(rawDevices) {
  if (!Array.isArray(rawDevices)) return null;
  const seen = new Set();
  const list = [];
  for (const raw of rawDevices) {
    const normalized = normalizeCenterDevice(raw);
    if (!normalized || seen.has(normalized.deviceId)) continue;
    seen.add(normalized.deviceId);
    list.push(normalized);
  }
  return list;
}

function sameCenterDevice(a, b) {
  if (!a || !b) return false;
  return (
    a.deviceId === b.deviceId &&
    a.name === b.name &&
    a.rawName === b.rawName &&
    a.platform === b.platform &&
    a.online === b.online &&
    a.hasProtocols === b.hasProtocols &&
    a.controlProtocol === b.controlProtocol &&
    a.scopeProtocol === b.scopeProtocol &&
    a.hostSessionSeq === b.hostSessionSeq
  );
}

function projectBotWithDevice(rawBot, deviceMap, hasAuthoritativeDevices) {
  const bot = copyDirectoryBot(rawBot);
  if (!hasAuthoritativeDevices) return bot;
  const device = deviceMap.get(bot.deviceId);
  if (!device) return { ...bot, online: false };
  const platform = device.platform || nonEmptyText(bot.platform) || null;
  return {
    ...bot,
    deviceName: device.name,
    ...(platform ? { platform } : {}),
    online: device.online,
  };
}

function isValidBotRecord(bot) {
  return isPlainObject(bot) && nonEmptyText(bot.deviceId) !== '' && nonEmptyText(bot.botId) !== '';
}

export function createBotSyncState() {
  let epoch = null;
  let seq = null;
  let hasSnapshot = false;
  let hasAuthoritativeDevices = false;
  let devices = [];
  let deviceMap = new Map();
  let botsByKey = new Map();

  function reset() {
    epoch = null;
    seq = null;
    hasSnapshot = false;
    hasAuthoritativeDevices = false;
    devices = [];
    deviceMap = new Map();
    botsByKey = new Map();
  }

  function apply(raw) {
    if (!isPlainObject(raw)) {
      return { ok: false, needsSnapshot: true };
    }
    const mode = raw.mode === 'diff'
      ? 'diff'
      : (raw.mode === 'snapshot' || raw.mode === undefined ? 'snapshot' : null);
    if (mode === null) {
      return { ok: false, needsSnapshot: true };
    }
    const rawEpoch = typeof raw.epoch === 'string' && raw.epoch.length > 0 ? raw.epoch : null;
    const rawSeq = Number.isSafeInteger(raw.seq) && raw.seq >= 0 ? raw.seq : null;
    const incomingDevices = normalizeCenterDevices(raw.devices);
    const incomingHasDevices = incomingDevices !== null;

    if (mode === 'snapshot') {
      const rawBots = Array.isArray(raw.bots)
        ? raw.bots
        : (Array.isArray(raw.items) ? raw.items : null);
      if (!rawBots) {
        return { ok: false, needsSnapshot: true };
      }
      const nextDeviceMap = new Map(
        incomingHasDevices ? incomingDevices.map((d) => [d.deviceId, d]) : [],
      );
      const nextBotsByKey = new Map();
      for (const bot of rawBots) {
        if (!isValidBotRecord(bot)) continue;
        if (incomingHasDevices && !nextDeviceMap.has(bot.deviceId)) continue;
        nextBotsByKey.set(botDirectoryKey(bot.deviceId, bot.botId), { ...bot });
      }
      const prevDeviceMap = deviceMap;
      const changedDeviceIds = new Set([...prevDeviceMap.keys(), ...nextDeviceMap.keys()]);
      const removedDeviceIds = new Set();
      for (const prevId of prevDeviceMap.keys()) {
        if (incomingHasDevices && !nextDeviceMap.has(prevId)) removedDeviceIds.add(prevId);
      }

      devices = incomingHasDevices ? incomingDevices : [];
      deviceMap = nextDeviceMap;
      hasAuthoritativeDevices = incomingHasDevices;
      botsByKey = nextBotsByKey;
      epoch = rawEpoch;
      seq = rawSeq;
      hasSnapshot = Boolean(rawEpoch !== null && rawSeq !== null);

      return {
        ok: true,
        mode: 'snapshot',
        epoch,
        seq,
        hasAuthoritativeDevices,
        changedDeviceIds,
        removedDeviceIds,
        eventCount: rawBots.length,
      };
    }

    // mode === 'diff': NEVER accept a diff without an anchored snapshot on the same epoch,
    // and never accept a regressed sequence number as a diff.
    if (
      !hasSnapshot ||
      rawEpoch === null ||
      rawEpoch !== epoch ||
      rawSeq === null ||
      rawSeq < seq ||
      !Array.isArray(raw.events)
    ) {
      return { ok: false, needsSnapshot: true };
    }

    // Center getBotSync returns every bot_event strictly sequentially from (seq + 1)
    // through rawSeq with no filtering or pagination. Enforce exact contiguity,
    // terminal seq match, and upsert bot-key identity before mutating any state;
    // an empty diff at rawSeq === seq remains valid for device-only/online updates.
    const expectedCount = rawSeq - seq;
    if (raw.events.length !== expectedCount) {
      return { ok: false, needsSnapshot: true };
    }

    // Validate every event before mutating cached state so a malformed diff is atomic.
    const validatedEvents = [];
    let expectedSeq = seq;
    for (const ev of raw.events) {
      if (!isPlainObject(ev)) return { ok: false, needsSnapshot: true };
      expectedSeq += 1;
      if (!Number.isSafeInteger(ev.seq) || ev.seq !== expectedSeq) {
        return { ok: false, needsSnapshot: true };
      }
      const evDeviceId = nonEmptyText(ev.deviceId);
      const evBotId = nonEmptyText(ev.botId);
      if (!evDeviceId || !evBotId) return { ok: false, needsSnapshot: true };
      if (ev.op !== 'upsert' && ev.op !== 'delete') return { ok: false, needsSnapshot: true };
      if (ev.op === 'upsert') {
        if (!isValidBotRecord(ev.bot)) return { ok: false, needsSnapshot: true };
        if (ev.bot.deviceId !== evDeviceId || ev.bot.botId !== evBotId) {
          return { ok: false, needsSnapshot: true };
        }
      }
      validatedEvents.push({
        seq: ev.seq,
        deviceId: evDeviceId,
        botId: evBotId,
        op: ev.op,
        bot: ev.op === 'upsert' ? { ...ev.bot } : null,
      });
    }
    if (expectedSeq !== rawSeq) {
      return { ok: false, needsSnapshot: true };
    }

    const changedDeviceIds = new Set();
    const removedDeviceIds = new Set();

    for (const ev of validatedEvents) {
      const key = botDirectoryKey(ev.deviceId, ev.botId);
      if (ev.op === 'upsert') {
        botsByKey.set(key, ev.bot);
      } else {
        botsByKey.delete(key);
      }
      changedDeviceIds.add(ev.deviceId);
    }
    if (rawSeq > seq) seq = rawSeq;

    if (incomingHasDevices) {
      const nextDeviceMap = new Map(incomingDevices.map((d) => [d.deviceId, d]));
      for (const nextDev of incomingDevices) {
        const prevDev = deviceMap.get(nextDev.deviceId);
        if (!sameCenterDevice(prevDev, nextDev)) {
          changedDeviceIds.add(nextDev.deviceId);
        }
      }
      for (const prevId of deviceMap.keys()) {
        if (!nextDeviceMap.has(prevId)) {
          removedDeviceIds.add(prevId);
          changedDeviceIds.add(prevId);
        }
      }
      if (removedDeviceIds.size > 0) {
        for (const [key, bot] of botsByKey) {
          if (removedDeviceIds.has(bot.deviceId)) {
            botsByKey.delete(key);
          }
        }
      }
      devices = incomingDevices;
      deviceMap = nextDeviceMap;
      hasAuthoritativeDevices = true;
    }

    return {
      ok: true,
      mode: 'diff',
      epoch,
      seq,
      hasAuthoritativeDevices,
      changedDeviceIds,
      removedDeviceIds,
      eventCount: validatedEvents.length,
    };
  }

  function getCursor() {
    if (!hasSnapshot || epoch === null || !Number.isSafeInteger(seq)) return {};
    return { epoch, sinceSeq: seq };
  }

  function getDevices() {
    return devices.map((d) => ({ ...d }));
  }

  function getBots() {
    const projected = [];
    for (const bot of botsByKey.values()) {
      if (hasAuthoritativeDevices && !deviceMap.has(bot.deviceId)) continue;
      projected.push(projectBotWithDevice(bot, deviceMap, hasAuthoritativeDevices));
    }
    projected.sort(compareBotDirectoryEntries);
    return projected;
  }

  return {
    get epoch() { return epoch; },
    get seq() { return seq; },
    get hasSnapshot() { return hasSnapshot; },
    get hasAuthoritativeDevices() { return hasAuthoritativeDevices; },
    reset,
    apply,
    getCursor,
    getDevices,
    getBots,
  };
}
