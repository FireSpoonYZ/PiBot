// Browser-safe contract for named events on the Center `/api/host/events` stream.
// Keep in sync with center-contract/host-events.d.ts.
//
// Handshake: a Center that supports named change events writes one
// `capabilities` frame right after the stream opens, on every (re)connect:
//   event: capabilities
//   data: {"protocol":1,"events":["tasks-changed", ...]}
// A client may stop a legacy poll only after it has seen its event listed in
// that frame on the current connection AND it actually delivers the event to a
// consumer. Absence of the frame (older Center) is never inferred from a
// timeout: such clients keep their legacy polling.
//
// Event frames carry no business payload. `tasks-changed` carries only the
// opaque change cursor `{ epoch, seq }` so a consumer can skip a delta fetch
// it has already performed. `bot-directory-changed` carries no cursor (`{}`)
// because device online/capability/membership changes do not advance bot seq.
//
// Extension point: later lines add their own event name constant here and
// append it to CENTER_HOST_ADVERTISED_EVENTS; the Center routes, center-client
// and desktop bridge forward only listed names.

export const CENTER_HOST_EVENTS_PROTOCOL = 1;
export const CENTER_HOST_CAPABILITIES_EVENT = 'capabilities';
export const CENTER_TASKS_CHANGED_EVENT = 'tasks-changed';
export const CENTER_BOT_DIRECTORY_CHANGED_EVENT = 'bot-directory-changed';
/** Device-authenticated delta endpoint for the task change cursor. */
export const CENTER_TASK_CHANGES_PATH = '/api/host/tasks/changes';

/** Named change events this contract version knows; the Center advertises the ones it emits. */
export const CENTER_HOST_ADVERTISED_EVENTS = Object.freeze([
  CENTER_TASKS_CHANGED_EVENT,
  CENTER_BOT_DIRECTORY_CHANGED_EVENT,
]);

const KNOWN_CHANGE_EVENTS = new Set(CENTER_HOST_ADVERTISED_EVENTS);

/** True only for change event names explicitly listed in this contract. */
export function isKnownCenterChangeEvent(name) {
  return typeof name === 'string' && KNOWN_CHANGE_EVENTS.has(name);
}

const MAX_EPOCH_LENGTH = 128;
const MAX_EVENT_NAME_LENGTH = 64;
const MAX_ADVERTISED_EVENTS = 32;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Optional Bot directory metadata. Never forward extra fields from a reporting Host. */
export function normalizeBotLastReply(raw) {
  if (!isPlainObject(raw)) return null;
  const { entryId, lineage, clearedThroughEntryId } = raw;
  if (!Number.isSafeInteger(clearedThroughEntryId) || clearedThroughEntryId < 0 ||
      !Number.isSafeInteger(entryId) || entryId <= clearedThroughEntryId ||
      typeof lineage !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(lineage)) return null;
  return { entryId, lineage, clearedThroughEntryId };
}

/** Parses a capabilities frame payload; returns null for anything malformed. */
export function parseCenterHostCapabilities(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!isPlainObject(value)) return null;
  if (!Number.isSafeInteger(value.protocol) || value.protocol < 1) return null;
  if (!Array.isArray(value.events) || value.events.length > MAX_ADVERTISED_EVENTS) return null;
  const events = [];
  for (const name of value.events) {
    if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name) || name.length > MAX_EVENT_NAME_LENGTH) return null;
    if (!events.includes(name)) events.push(name);
  }
  return { protocol: value.protocol, events };
}

/** Validates an opaque task change cursor `{ epoch, seq }`; returns null when invalid. */
export function parseTaskChangeCursor(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!isPlainObject(value)) return null;
  const { epoch, seq } = value;
  if (typeof epoch !== 'string' || epoch.length === 0 || epoch.length > MAX_EPOCH_LENGTH) return null;
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  return { epoch, seq };
}

/** True when `cursor` already covers `hint` (same epoch, not behind). */
export function taskChangeCursorCovers(cursor, hint) {
  return Boolean(cursor && hint && cursor.epoch === hint.epoch && cursor.seq >= hint.seq);
}

/**
 * Validates a `POST /api/host/tasks/changes` response. Returns
 * `{ epoch, seq, reset, tasks, removedIds }` or null when malformed.
 */
export function normalizeTaskChangesResult(raw) {
  if (!isPlainObject(raw)) return null;
  const cursor = parseTaskChangeCursor({ epoch: raw.epoch, seq: raw.seq });
  if (!cursor || typeof raw.reset !== 'boolean') return null;
  const rawTasks = raw.tasks === undefined ? [] : raw.tasks;
  const rawRemoved = raw.removedIds === undefined ? [] : raw.removedIds;
  if (!Array.isArray(rawTasks) || !Array.isArray(rawRemoved)) return null;
  const tasks = [];
  for (const task of rawTasks) {
    if (!isPlainObject(task) || typeof task.id !== 'string' || task.id.length === 0) return null;
    tasks.push(task);
  }
  const removedIds = [];
  for (const id of rawRemoved) {
    if (typeof id !== 'string' || id.length === 0) return null;
    removedIds.push(id);
  }
  return { ...cursor, reset: raw.reset, tasks, removedIds };
}
