// Durable Center->Host Google deliveries use the existing webhook-ready SSE + poll/receipt channel.

export const DEFAULT_GMAIL_EVENT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ZERO_LEAD_FIRE_WINDOW_MS = 90_000;
export const DEFAULT_ZERO_LEAD_ADMISSION_GRACE_MS = 60_000;
export const MAX_ASSISTANT_BATCH_THREADS = 20;

export function calendarReminderExpiresAtMs(startMs, minutesBefore, nowMs) {
  if (minutesBefore !== 0) return startMs;
  const latestFire = startMs + DEFAULT_ZERO_LEAD_FIRE_WINDOW_MS;
  return nowMs >= latestFire ? latestFire : Math.max(startMs, nowMs) + DEFAULT_ZERO_LEAD_ADMISSION_GRACE_MS;
}

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

function optionalText(value, max) {
  return typeof value === 'string' && value.trim() && value.length <= max && value.isWellFormed() ? value : undefined;
}

function requireText(value, name, max) {
  return optionalText(value, max) ?? fail('INVALID_ARGUMENT', `Invalid ${name}`);
}

function isoOf(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : value;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function deliveryFields(input, nowMs, gmailEventTtlMs, assistant) {
  const payload = input?.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    fail('INVALID_ARGUMENT', 'Expected payload object');
  }
  const source = input.source ?? payload.source;
  if ((assistant || source !== undefined) && source !== 'gmail' && source !== 'calendar') {
    fail('INVALID_ARGUMENT', 'source must be gmail or calendar');
  }
  const deviceId = requireText(input.deviceId, 'deviceId', 128);
  const botId = requireText(input.botId, 'botId', 128);
  const eventKey = requireText(input.eventKey, 'eventKey', 512);
  const instruction = requireText(input.instruction, 'instruction', 8000);
  const account = (assistant
    ? requireText(input.account, 'account', 320)
    : optionalText(input.account, 320))?.trim().toLowerCase();
  const rawName = assistant ? input.routeName : input.ruleName;
  const name = optionalText(typeof rawName === 'string' ? rawName.trim().slice(0, 80) : undefined, 80);
  const occurredAt = isoOf(input.occurredAt) ?? isoOf(payload.occurredAt) ?? isoOf(nowMs);
  const startMs = Number.isFinite(payload.startMs) ? payload.startMs : undefined;
  const lead = input.minutesBefore ?? payload.minutesBefore;
  const minutesBefore = Number.isInteger(lead) && lead >= 0 && lead <= 1440 ? lead : undefined;
  const expiresAt = isoOf(input.expiresAt) ?? isoOf(source === 'calendar' && startMs !== undefined
    ? calendarReminderExpiresAtMs(startMs, minutesBefore, nowMs)
    : nowMs + gmailEventTtlMs);

  // IDs and timestamps are enough for the Bot to read the event via its own Google tools.
  const metadata = {
    kind: assistant ? (source === 'calendar' ? 'google_assistant_calendar' : 'google_assistant_batch') : 'google_rule_event',
    source,
    event: source === 'calendar' ? 'starting_soon' : (assistant ? 'new_email_batch' : 'new_email'),
    account,
    ruleName: name,
    occurredAt,
  };
  if (source === 'calendar') {
    metadata.calendarId = optionalText(payload.calendarId, 200);
    metadata.eventId = optionalText(payload.eventId, 512);
    metadata.startMs = startMs;
    metadata.minutesBefore = minutesBefore;
    if (payload.unverified === true) metadata.unverified = true;
  } else if (assistant) {
    const threads = Array.isArray(payload.threads) ? payload.threads : [];
    metadata.threads = threads.slice(0, MAX_ASSISTANT_BATCH_THREADS).flatMap(thread => {
      const threadId = optionalText(thread?.threadId, 512);
      if (!threadId) return [];
      return [{
        threadId,
        latestMessageId: optionalText(thread.latestMessageId, 512),
        latestAt: Number.isFinite(thread.latestAt) ? thread.latestAt : undefined,
        messageCount: Number.isSafeInteger(thread.messageCount) && thread.messageCount > 0 ? thread.messageCount : undefined,
      }];
    });
    metadata.threadCount = metadata.threads.length;
    metadata.overflowCount = Number.isSafeInteger(payload.overflowCount) && payload.overflowCount > 0 ? payload.overflowCount : 0;
  } else {
    metadata.messageId = optionalText(payload.messageId, 512);
    metadata.threadId = optionalText(payload.threadId, 512);
  }
  return { deviceId, botId, account, source, name, eventKey, instruction, payloadJson: JSON.stringify(metadata), occurredAt, expiresAt, nowMs };
}

function isDeviceOnline(bridge, deviceId) {
  if (typeof bridge?.listDevices !== 'function') return null;
  try {
    const devices = bridge.listDevices();
    if (!Array.isArray(devices)) return null;
    return Boolean(devices.find(entry => entry?.deviceId === deviceId)?.online);
  } catch {
    return null;
  }
}

function receipt({ event, created }, deviceId, notify, bridge) {
  if (created && event.status === 'pending') notify?.(deviceId);
  return {
    eventId: event.id,
    requestId: event.requestId,
    status: event.status,
    created,
    targetOnline: isDeviceOnline(bridge, deviceId),
  };
}

export function createGoogleRuleDispatcher({ store, notify, bridge, now = Date.now, gmailEventTtlMs = DEFAULT_GMAIL_EVENT_TTL_MS } = {}) {
  if (typeof store?.enqueueGoogleRuleEvent !== 'function') fail('INVALID_ARGUMENT', 'store.enqueueGoogleRuleEvent is required');
  return async function dispatch(input) {
    const ruleId = requireText(input?.ruleId, 'ruleId', 128);
    const { name, ...fields } = deliveryFields(input, now(), gmailEventTtlMs, false);
    const queued = store.enqueueGoogleRuleEvent({ ...fields, ruleId, ruleName: name });
    return receipt(queued, fields.deviceId, notify, bridge);
  };
}

export function createGoogleAssistantDispatcher({ store, notify, bridge, now = Date.now, gmailEventTtlMs = DEFAULT_GMAIL_EVENT_TTL_MS } = {}) {
  if (typeof store?.enqueueGoogleAssistantEvent !== 'function') fail('INVALID_ARGUMENT', 'store.enqueueGoogleAssistantEvent is required');
  return async function dispatchAssistant(input) {
    const { name, ...fields } = deliveryFields(input, now(), gmailEventTtlMs, true);
    const queued = store.enqueueGoogleAssistantEvent({ ...fields, routeName: name });
    return receipt(queued, fields.deviceId, notify, bridge);
  };
}
