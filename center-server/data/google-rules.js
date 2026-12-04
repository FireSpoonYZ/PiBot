// Dedicated Center SQLite store for Google Gmail/Calendar trigger rules,
// proactive Google assistant binding & batched events, per-account observation state,
// and idempotent Center->Host event deliveries.
// Shares the Host poll/receipt/stop delivery seam with webhooks without creating
// public bearer webhook routes or forging human messages.

import { createHash, randomUUID } from 'node:crypto';
import {
  GOOGLE_ASSISTANT_POLL_VALUE,
  GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
  GOOGLE_WORKSPACE_DATA_BOUNDARY,
  GOOGLE_WORKSPACE_RULE_SOURCE_TYPE,
} from '../../center-contract/google-workspace.js';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const terminal = new Set(['succeeded', 'failed', 'cancelled', 'expired', 'missed']);
const progress = { dispatching: 0, queued: 1, running: 2 };
const sha256Hex = value => createHash('sha256').update(value).digest('hex');
const EVENT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const GMAIL_SEEN_RETENTION_MS = 48 * 60 * 60_000;
const MAX_SEEN_GMAIL = 500;

function safeParseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function isoOf(ms) {
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString();
}

function legacyFromFilter(config) {
  const from = config?.from;
  if (Array.isArray(from) && from.length) return from;
  if (typeof from === 'string' && from.trim()) return [from];
  return null;
}

function ruleValue(row) {
  const config = safeParseJson(row.config_json, {});
  const legacyFrom = legacyFromFilter(config);
  return {
    id: row.id,
    name: row.name,
    deviceId: row.device_id,
    botId: row.bot_id,
    account: row.account,
    source: row.source,
    event: row.event,
    enabled: Boolean(row.enabled) && !legacyFrom,
    ...(legacyFrom ? { legacyFrom, legacyFromPaused: true } : {}),
    ...(row.source === 'gmail' ? {
      ...(Array.isArray(config.to) && config.to.length ? { to: config.to } : {}),
      ...(typeof config.subjectContains === 'string' && config.subjectContains ? { subjectContains: config.subjectContains } : {}),
      ...(typeof config.label === 'string' && config.label ? { label: config.label } : {}),
      ...(typeof config.labelId === 'string' && config.labelId ? { labelId: config.labelId } : {}),
    } : {
      calendar: typeof config.calendar === 'string' && config.calendar ? config.calendar : 'primary',
      minutesBefore: Number.isInteger(config.minutesBefore) ? config.minutesBefore : 10,
    }),
    instruction: row.instruction,
    listeningSinceMs: Number.isFinite(row.listening_since_ms) ? row.listening_since_ms : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
  };
}

function eventValue(row, includePayload = false) {
  return {
    id: row.id,
    ruleId: row.rule_id,
    ruleName: row.rule_name,
    deviceId: row.device_id,
    botId: row.bot_id,
    account: row.account,
    source: row.source,
    requestId: row.request_id,
    eventKey: row.event_key,
    status: row.status,
    cancelRequested: Boolean(row.cancel_requested),
    admission: row.admission_json === null ? null : safeParseJson(row.admission_json, null),
    occurredAt: row.occurred_at,
    receivedAt: row.received_at,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
    error: row.error_json === null ? null : safeParseJson(row.error_json, null),
    ...(includePayload ? {
      instruction: row.instruction,
      payload: safeParseJson(row.payload_json, {}),
    } : {}),
  };
}

function toHostDeliveryEvent(row) {
  return {
    id: row.id,
    routeId: row.rule_id,
    routeName: row.rule_name,
    deviceId: row.device_id,
    botId: row.bot_id,
    requestId: row.request_id,
    idempotencyKey: row.event_key,
    status: row.status,
    cancelRequested: Boolean(row.cancel_requested),
    admission: row.admission_json === null ? null : safeParseJson(row.admission_json, null),
    receivedAt: row.received_at,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
    ...(row.error_json === null ? {} : { error: safeParseJson(row.error_json, null) }),
    // Trusted Center envelope markers emitted exclusively from google_rule_events;
    // public webhook_events rows never emit these top-level fields regardless of payload.
    trustedSource: GOOGLE_WORKSPACE_RULE_SOURCE_TYPE,
    dataBoundary: GOOGLE_WORKSPACE_DATA_BOUNDARY,
    instruction: row.instruction,
    payload: safeParseJson(row.payload_json, {}),
  };
}

function normalizeAccountsList(raw) {
  if (!Array.isArray(raw)) return [];
  const cleaned = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().toLowerCase();
    if (trimmed) cleaned.push(trimmed);
  }
  return [...new Set(cleaned)].sort();
}

function assistantValue(row) {
  if (!row) return null;
  const accounts = normalizeAccountsList(safeParseJson(row.accounts_json, []));
  const config = safeParseJson(row.config_json, {});
  const mode = row.mode === 'existing' ? 'existing' : 'dedicated';
  const calendarEnabled = typeof config.calendarEnabled === 'boolean' ? config.calendarEnabled : true;
  const calendarLeadMinutes = Number.isInteger(config.calendarLeadMinutes)
    && config.calendarLeadMinutes >= 0
    && config.calendarLeadMinutes <= 1440
    ? config.calendarLeadMinutes
    : 15;
  const listeningSinceMs = Number.isFinite(row.listening_since_ms) ? row.listening_since_ms : null;
  return {
    enabled: Boolean(row.enabled),
    deviceId: row.device_id,
    botId: row.bot_id,
    mode,
    accounts,
    calendarEnabled,
    calendarLeadMinutes,
    revision: Number.isInteger(row.revision) && row.revision >= 1 ? row.revision : 1,
    listeningSince: listeningSinceMs !== null ? isoOf(listeningSinceMs) : null,
    listeningSinceMs,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function assistantEventValue(row, includePayload = false) {
  return {
    id: row.id,
    deviceId: row.device_id,
    botId: row.bot_id,
    account: row.account,
    source: row.source,
    routeName: row.route_name,
    requestId: row.request_id,
    eventKey: row.event_key,
    status: row.status,
    cancelRequested: Boolean(row.cancel_requested),
    admission: row.admission_json === null ? null : safeParseJson(row.admission_json, null),
    occurredAt: row.occurred_at,
    receivedAt: row.received_at,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
    error: row.error_json === null ? null : safeParseJson(row.error_json, null),
    ...(includePayload ? {
      instruction: row.instruction,
      payload: safeParseJson(row.payload_json, {}),
    } : {}),
  };
}

function toAssistantHostDeliveryEvent(row) {
  return {
    id: row.id,
    routeId: 'google-proactive-assistant',
    routeName: row.route_name,
    deviceId: row.device_id,
    botId: row.bot_id,
    requestId: row.request_id,
    idempotencyKey: row.event_key,
    status: row.status,
    cancelRequested: Boolean(row.cancel_requested),
    admission: row.admission_json === null ? null : safeParseJson(row.admission_json, null),
    receivedAt: row.received_at,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
    ...(row.error_json === null ? {} : { error: safeParseJson(row.error_json, null) }),
    // Trusted Center envelope markers emitted exclusively from google_assistant_events;
    // public webhook_events and google_rule_events never emit this trustedSource.
    trustedSource: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE,
    dataBoundary: GOOGLE_WORKSPACE_DATA_BOUNDARY,
    instruction: row.instruction,
    payload: safeParseJson(row.payload_json, {}),
  };
}

function extractConfig(input) {
  if (input.source === 'gmail') {
    const config = {};
    if (Array.isArray(input.to) && input.to.length) config.to = input.to;
    if (typeof input.subjectContains === 'string' && input.subjectContains) {
      config.subjectContains = input.subjectContains;
    }
    if (typeof input.label === 'string' && input.label) {
      config.label = input.label;
      if (typeof input.labelId === 'string' && input.labelId) config.labelId = input.labelId;
    }
    return config;
  }
  return {
    calendar: typeof input.calendar === 'string' && input.calendar ? input.calendar : 'primary',
    minutesBefore: Number.isInteger(input.minutesBefore) ? input.minutesBefore : 10,
  };
}

function retainedSeenGmail(seenGmail, nowMs) {
  const cutoff = nowMs - GMAIL_SEEN_RETENTION_MS;
  const entries = Object.entries(seenGmail ?? {}).filter(([, seenAt]) => Number.isFinite(seenAt) && seenAt > cutoff);
  if (entries.length > MAX_SEEN_GMAIL) entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, MAX_SEEN_GMAIL));
}

function retainedExpandedGmailThreads(expanded, nowMs) {
  if (!expanded || typeof expanded !== 'object' || Array.isArray(expanded)) return {};
  const cutoff = nowMs - GMAIL_SEEN_RETENTION_MS;
  const entries = [];
  for (const [threadId, entry] of Object.entries(expanded)) {
    if (
      typeof threadId === 'string'
      && threadId
      && entry
      && typeof entry === 'object'
      && !Array.isArray(entry)
      && typeof entry.fingerprint === 'string'
      && entry.fingerprint
      && Number.isFinite(entry.updatedAtMs)
      && entry.updatedAtMs > cutoff
    ) {
      entries.push([threadId, { fingerprint: entry.fingerprint, updatedAtMs: entry.updatedAtMs }]);
    }
  }
  if (entries.length > MAX_SEEN_GMAIL) {
    entries.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
  }
  return Object.fromEntries(entries.slice(0, MAX_SEEN_GMAIL));
}

export function googleRulesStore(db, transaction, options = {}) {
  const onAssistantChanged = typeof options?.onAssistantChanged === 'function'
    ? options.onAssistantChanged
    : null;

  // Created idempotently inside a transaction so no schema user_version conflict occurs with sibling modules.
  transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS google_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        device_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        account TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('gmail', 'calendar')),
        event TEXT NOT NULL CHECK(event IN ('new_email', 'starting_soon')),
        enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
        config_json TEXT NOT NULL,
        instruction TEXT NOT NULL,
        listening_since_ms INTEGER,
        runtime_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_google_rules_device_bot
        ON google_rules(device_id, bot_id) WHERE deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_google_rules_account
        ON google_rules(account) WHERE deleted_at IS NULL;
      DROP TABLE IF EXISTS google_trigger_state;
      CREATE TABLE IF NOT EXISTS google_account_poll_state (
        account_key TEXT PRIMARY KEY,
        sub TEXT,
        email TEXT NOT NULL,
        seen_gmail_json TEXT NOT NULL DEFAULT '{}',
        check_status_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS google_rule_events (
        id TEXT PRIMARY KEY,
        rule_id TEXT NOT NULL REFERENCES google_rules(id),
        rule_name TEXT NOT NULL,
        device_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        account TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('gmail', 'calendar')),
        request_id TEXT NOT NULL UNIQUE,
        event_key TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'dispatching', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'missed')),
        cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0, 1)),
        admission_json TEXT,
        occurred_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        error_json TEXT,
        instruction TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        UNIQUE(rule_id, event_key)
      );
      CREATE INDEX IF NOT EXISTS idx_google_rule_events_rule_time
        ON google_rule_events(rule_id, received_at);
      CREATE INDEX IF NOT EXISTS idx_google_rule_events_time
        ON google_rule_events(received_at);
      CREATE INDEX IF NOT EXISTS idx_google_rule_events_device_active
        ON google_rule_events(device_id, received_at)
        WHERE status IN ('pending', 'dispatching', 'queued', 'running');
      CREATE TABLE IF NOT EXISTS google_proactive_assistant (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
        device_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('dedicated', 'existing')),
        accounts_json TEXT NOT NULL,
        config_json TEXT NOT NULL,
        listening_since_ms INTEGER,
        runtime_json TEXT NOT NULL DEFAULT '{}',
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS google_assistant_events (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        account TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('gmail', 'calendar')),
        route_name TEXT NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        event_key TEXT NOT NULL UNIQUE,
        payload_digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'dispatching', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'missed')),
        cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0, 1)),
        admission_json TEXT,
        occurred_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        error_json TEXT,
        instruction TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_google_assistant_events_time
        ON google_assistant_events(received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_google_assistant_events_device_active
        ON google_assistant_events(device_id, received_at)
        WHERE status IN ('pending', 'dispatching', 'queued', 'running');
    `);
    const nowIso = isoOf();
    for (const row of db.prepare('SELECT id, enabled, config_json FROM google_rules').all()) {
      const config = safeParseJson(row.config_json, {});
      const legacyFrom = legacyFromFilter(config);
      if (!legacyFrom) continue;
      if (row.enabled || config.legacyFromPaused !== true) {
        db.prepare(`UPDATE google_rules SET enabled = 0, listening_since_ms = NULL, config_json = ?, updated_at = ? WHERE id = ?`)
          .run(JSON.stringify({ ...config, from: legacyFrom, legacyFromPaused: true }), nowIso, row.id);
      }
      cancelPending('rule_id = ?', [row.id], nowIso, 'GOOGLE_LEGACY_FROM_PAUSED', 'Clear the legacy Gmail from filter before enabling this rule');
    }
    const migrated = db.prepare(`UPDATE google_proactive_assistant
      SET config_json = json_remove(config_json, '$.batchWindowMinutes', '$.digestTimes', '$.hindsightPrivateMemory'),
          revision = revision + 1, updated_at = ?
      WHERE json_type(config_json, '$.batchWindowMinutes') IS NOT NULL
        OR json_type(config_json, '$.digestTimes') IS NOT NULL
        OR json_type(config_json, '$.hindsightPrivateMemory') IS NOT NULL`).run(nowIso);
    if (migrated.changes) onAssistantChanged?.();
  });
  purgeExpiredGoogleEvents();

  function purgeExpiredGoogleEvents(nowMs = Date.now(), retentionMs = EVENT_RETENTION_MS) {
    return transaction(() => {
      const cutoff = isoOf(nowMs - retentionMs);
      db.prepare('DELETE FROM google_rule_events WHERE received_at <= ?').run(cutoff);
      db.prepare('DELETE FROM google_assistant_events WHERE received_at <= ?').run(cutoff);
      const update = db.prepare('UPDATE google_account_poll_state SET seen_gmail_json = ?, check_status_json = ?, updated_at = ? WHERE account_key = ?');
      const nowIso = isoOf(nowMs);
      for (const row of db.prepare("SELECT account_key, seen_gmail_json, check_status_json FROM google_account_poll_state WHERE seen_gmail_json <> '{}' OR check_status_json <> '{}'").all()) {
        const seenGmailJson = row.seen_gmail_json === '{}'
          ? row.seen_gmail_json
          : JSON.stringify(retainedSeenGmail(safeParseJson(row.seen_gmail_json, {}), nowMs));
        let checkStatusJson = row.check_status_json;
        if (row.check_status_json !== '{}') {
          const parsedCheckStatus = safeParseJson(row.check_status_json, null);
          if (
            parsedCheckStatus
            && typeof parsedCheckStatus === 'object'
            && !Array.isArray(parsedCheckStatus)
            && parsedCheckStatus.expandedGmailThreads !== undefined
          ) {
            checkStatusJson = JSON.stringify({
              ...parsedCheckStatus,
              expandedGmailThreads: retainedExpandedGmailThreads(parsedCheckStatus.expandedGmailThreads, nowMs),
            });
          }
        }
        if (seenGmailJson !== row.seen_gmail_json || checkStatusJson !== row.check_status_json) {
          update.run(seenGmailJson, checkStatusJson, nowIso, row.account_key);
        }
      }
    });
  }

  function requireRule(id) {
    const row = db.prepare('SELECT * FROM google_rules WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!row) fail('NOT_FOUND', 'Google rule not found');
    return row;
  }

  function requireActiveBot(deviceId, botId) {
    const row = db.prepare('SELECT json FROM device_bots WHERE device_id = ? AND bot_id = ?').get(deviceId, botId);
    if (!row) fail('BOT_NOT_FOUND', 'Target Bot not found');
    const parsed = safeParseJson(row.json, null);
    if (!parsed) fail('BOT_NOT_FOUND', 'Target Bot not found');
    if (parsed.archivedAt) fail('BOT_ARCHIVED', 'Target Bot is archived');
    return parsed;
  }

  function cancelPending(where, params, nowIso, code, message) {
    db.prepare(`UPDATE google_rule_events SET status = 'cancelled', updated_at = ?, error_json = ?
      WHERE status = 'pending' AND ${where}`)
      .run(nowIso, JSON.stringify({ code, message }), ...params);
  }

  function cancelPendingAssistant(where, params, nowIso, code, message) {
    db.prepare(`UPDATE google_assistant_events SET status = 'cancelled', updated_at = ?, error_json = ?
      WHERE status = 'pending' AND ${where}`)
      .run(nowIso, JSON.stringify({ code, message }), ...params);
  }

  function settlePending(where, params, nowIso) {
    // Calendar reminders whose meeting start time already passed while target Bot was offline are marked missed, never delivered late.
    db.prepare(`UPDATE google_rule_events SET status = 'missed', updated_at = ?, error_json = ?
      WHERE status = 'pending' AND source = 'calendar' AND expires_at <= ? AND ${where}`)
      .run(
        nowIso,
        JSON.stringify({ code: 'MEETING_STARTED_WHILE_OFFLINE', message: 'Meeting started before target Bot was available' }),
        nowIso,
        ...params,
      );
    // Gmail events not dispatched within their TTL expire cleanly.
    db.prepare(`UPDATE google_rule_events SET status = 'expired', updated_at = ?, error_json = ?
      WHERE status = 'pending' AND source = 'gmail' AND expires_at <= ? AND ${where}`)
      .run(
        nowIso,
        JSON.stringify({ code: 'GOOGLE_EVENT_EXPIRED', message: 'Event was not dispatched before it expired' }),
        nowIso,
        ...params,
      );
    cancelPending(`(${where}) AND (
      NOT EXISTS (SELECT 1 FROM google_rules r WHERE r.id = google_rule_events.rule_id AND r.enabled = 1 AND r.deleted_at IS NULL)
      OR NOT EXISTS (
        SELECT 1 FROM device_bots b
        WHERE b.device_id = google_rule_events.device_id
          AND b.bot_id = google_rule_events.bot_id
          AND COALESCE(json_extract(b.json, '$.archivedAt'), '') = ''
      )
    )`, params, nowIso, 'GOOGLE_RULE_UNAVAILABLE', 'Google rule or target Bot is no longer available');
  }

  function settlePendingAssistant(where, params, nowIso) {
    db.prepare(`UPDATE google_assistant_events SET status = 'missed', updated_at = ?, error_json = ?
      WHERE status = 'pending' AND source = 'calendar' AND expires_at <= ? AND ${where}`)
      .run(
        nowIso,
        JSON.stringify({ code: 'MEETING_STARTED_WHILE_OFFLINE', message: 'Meeting started before target Bot was available' }),
        nowIso,
        ...params,
      );
    db.prepare(`UPDATE google_assistant_events SET status = 'expired', updated_at = ?, error_json = ?
      WHERE status = 'pending' AND source = 'gmail' AND expires_at <= ? AND ${where}`)
      .run(
        nowIso,
        JSON.stringify({ code: 'GOOGLE_EVENT_EXPIRED', message: 'Event was not dispatched before it expired' }),
        nowIso,
        ...params,
      );
    cancelPendingAssistant(`(${where}) AND (
      NOT EXISTS (
        SELECT 1 FROM google_proactive_assistant a
        WHERE a.id = 1
          AND a.enabled = 1
          AND a.device_id = google_assistant_events.device_id
          AND a.bot_id = google_assistant_events.bot_id
          AND EXISTS (SELECT 1 FROM json_each(a.accounts_json) WHERE value = google_assistant_events.account)
      )
      OR NOT EXISTS (
        SELECT 1 FROM device_bots b
        WHERE b.device_id = google_assistant_events.device_id
          AND b.bot_id = google_assistant_events.bot_id
          AND COALESCE(json_extract(b.json, '$.archivedAt'), '') = ''
      )
    )`, params, nowIso, 'GOOGLE_ASSISTANT_UNAVAILABLE', 'Proactive Google assistant or target Bot is no longer available');
  }

  const delivery = {
    settlePendingForDevice(deviceId, nowIso) {
      settlePending('device_id = ?', [deviceId], nowIso);
    },
    queryActiveForDevice(deviceId, afterTuple, limit, streamIndex = 1) {
      if (!Number.isSafeInteger(streamIndex) || streamIndex < 1) {
        fail('INVALID_ARGUMENT', 'Invalid delivery stream index');
      }
      return db.prepare(`SELECT *, ? AS stream, rowid AS cursor_rowid FROM google_rule_events
        WHERE device_id = ?
          AND status IN ('pending', 'dispatching', 'queued', 'running')
          ${afterTuple ? 'AND (received_at, ?, rowid) > (?, ?, ?)' : ''}
        ORDER BY received_at, rowid LIMIT ?`)
        .all(
          streamIndex,
          deviceId,
          ...(afterTuple ? [streamIndex, ...afterTuple] : []),
          limit,
        );
    },
    markDispatching(id, nowIso) {
      db.prepare("UPDATE google_rule_events SET status = 'dispatching', updated_at = ? WHERE id = ? AND status = 'pending'")
        .run(nowIso, id);
    },
    toHostDeliveryEvent,
    reportEvent(deviceId, id, input, nowMs = Date.now()) {
      const row = db.prepare('SELECT * FROM google_rule_events WHERE id = ? AND device_id = ?').get(id, deviceId);
      if (!row) return null;
      if (terminal.has(row.status)) return eventValue(row);
      if (row.status === 'pending') fail('INVALID_STATE', 'Google rule event has not been dispatched');
      if (!terminal.has(input.status) && progress[input.status] < progress[row.status]) return eventValue(row);
      const errorJson = input.error == null ? null : JSON.stringify(input.error);
      const admissionJson = input.status !== 'queued' ? null
        : input.admission === undefined ? row.admission_json
        : input.admission === null ? null : JSON.stringify(input.admission);
      if (row.status === input.status && row.error_json === errorJson && row.admission_json === admissionJson) {
        return eventValue(row);
      }
      row.status = input.status;
      row.updated_at = isoOf(nowMs);
      row.error_json = errorJson;
      row.admission_json = admissionJson;
      db.prepare('UPDATE google_rule_events SET status = ?, updated_at = ?, error_json = ?, admission_json = ? WHERE id = ?')
        .run(row.status, row.updated_at, row.error_json, row.admission_json, id);
      return eventValue(row);
    },
    stopForBot(deviceId, botId, nowIso) {
      cancelPending('device_id = ? AND bot_id = ?', [deviceId, botId], nowIso, 'USER_STOP', 'Google rule event cancelled by user stop');
      db.prepare(`UPDATE google_rule_events SET cancel_requested = 1, updated_at = ?
        WHERE device_id = ? AND bot_id = ? AND status IN ('dispatching', 'queued', 'running') AND cancel_requested = 0`)
        .run(nowIso, deviceId, botId);
    },
    cancelForBot(deviceId, botId, nowIso) {
      cancelPending('device_id = ? AND bot_id = ?', [deviceId, botId], nowIso, 'BOT_NOT_FOUND', 'Target Bot was deleted before dispatch');
    },
  };

  const assistantDelivery = {
    supportsPoll(pollOptions) {
      return pollOptions?.googleAssistantBatch === true
        || pollOptions?.googleAssistant === GOOGLE_ASSISTANT_POLL_VALUE;
    },
    settlePendingForDevice(deviceId, nowIso) {
      settlePendingAssistant('device_id = ?', [deviceId], nowIso);
    },
    queryActiveForDevice(deviceId, afterTuple, limit, streamIndex = 2) {
      if (!Number.isSafeInteger(streamIndex) || streamIndex < 1) {
        fail('INVALID_ARGUMENT', 'Invalid delivery stream index');
      }
      return db.prepare(`SELECT *, ? AS stream, rowid AS cursor_rowid FROM google_assistant_events
        WHERE device_id = ?
          AND status IN ('pending', 'dispatching', 'queued', 'running')
          ${afterTuple ? 'AND (received_at, ?, rowid) > (?, ?, ?)' : ''}
        ORDER BY received_at, rowid LIMIT ?`)
        .all(
          streamIndex,
          deviceId,
          ...(afterTuple ? [streamIndex, ...afterTuple] : []),
          limit,
        );
    },
    markDispatching(id, nowIso) {
      db.prepare("UPDATE google_assistant_events SET status = 'dispatching', updated_at = ? WHERE id = ? AND status = 'pending'")
        .run(nowIso, id);
    },
    toHostDeliveryEvent: toAssistantHostDeliveryEvent,
    reportEvent(deviceId, id, input, nowMs = Date.now()) {
      const row = db.prepare('SELECT * FROM google_assistant_events WHERE id = ? AND device_id = ?').get(id, deviceId);
      if (!row) return null;
      if (terminal.has(row.status)) return assistantEventValue(row);
      if (row.status === 'pending') fail('INVALID_STATE', 'Google assistant event has not been dispatched');
      if (!terminal.has(input.status) && progress[input.status] < progress[row.status]) return assistantEventValue(row);
      const errorJson = input.error == null ? null : JSON.stringify(input.error);
      const admissionJson = input.status !== 'queued' ? null
        : input.admission === undefined ? row.admission_json
        : input.admission === null ? null : JSON.stringify(input.admission);
      if (row.status === input.status && row.error_json === errorJson && row.admission_json === admissionJson) {
        return assistantEventValue(row);
      }
      row.status = input.status;
      row.updated_at = isoOf(nowMs);
      row.error_json = errorJson;
      row.admission_json = admissionJson;
      db.prepare('UPDATE google_assistant_events SET status = ?, updated_at = ?, error_json = ?, admission_json = ? WHERE id = ?')
        .run(row.status, row.updated_at, row.error_json, row.admission_json, id);
      return assistantEventValue(row);
    },
    stopForBot(deviceId, botId, nowIso) {
      cancelPendingAssistant('device_id = ? AND bot_id = ?', [deviceId, botId], nowIso, 'USER_STOP', 'Google assistant event cancelled by user stop');
      db.prepare(`UPDATE google_assistant_events SET cancel_requested = 1, updated_at = ?
        WHERE device_id = ? AND bot_id = ? AND status IN ('dispatching', 'queued', 'running') AND cancel_requested = 0`)
        .run(nowIso, deviceId, botId);
    },
    cancelForBot(deviceId, botId, nowIso) {
      cancelPendingAssistant('device_id = ? AND bot_id = ?', [deviceId, botId], nowIso, 'BOT_NOT_FOUND', 'Target Bot was deleted before dispatch');
    },
  };

  return {
    _delivery: delivery,
    _assistantDelivery: assistantDelivery,

    listGoogleRules(filter = {}) {
      const clauses = ['deleted_at IS NULL'];
      const params = [];
      if (typeof filter.deviceId === 'string' && filter.deviceId) {
        clauses.push('device_id = ?');
        params.push(filter.deviceId);
      }
      if (typeof filter.botId === 'string' && filter.botId) {
        clauses.push('bot_id = ?');
        params.push(filter.botId);
      }
      if (typeof filter.account === 'string' && filter.account) {
        clauses.push('account = ?');
        params.push(filter.account.toLowerCase());
      }
      if (typeof filter.enabled === 'boolean') {
        clauses.push('enabled = ?');
        params.push(filter.enabled ? 1 : 0);
      }
      return db.prepare(`SELECT * FROM google_rules WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, rowid DESC`)
        .all(...params)
        .map(ruleValue);
    },

    getGoogleRule(id) {
      return ruleValue(requireRule(id));
    },

    saveGoogleRule(input, nowMs = Date.now()) {
      return transaction(() => {
        const nowIso = isoOf(nowMs);
        const current = input.id ? requireRule(input.id) : null;
        const clearFrom = input.from === null || (Array.isArray(input.from) && input.from.length === 0);
        if (input.from !== undefined && !clearFrom) {
          fail('INVALID_ARGUMENT', 'The Gmail from filter is no longer supported');
        }
        const config = extractConfig(input);
        const legacyFrom = current && legacyFromFilter(safeParseJson(current.config_json, {}));
        if (legacyFrom && !clearFrom) {
          if (input.enabled) fail('INVALID_STATE', 'Clear the legacy Gmail from filter with from: null or [] before enabling this rule');
          config.from = legacyFrom;
          config.legacyFromPaused = true;
        }
        const configJson = JSON.stringify(config);
        const event = input.source === 'gmail' ? 'new_email' : 'starting_soon';
        if (current) {
          if (input.expectedUpdatedAt !== undefined && current.updated_at !== input.expectedUpdatedAt) {
            fail('REVISION_CONFLICT', 'Google rule changed concurrently; retry');
          }
          const sameTarget = current.device_id === input.deviceId
            && current.bot_id === input.botId
            && current.account === input.account
            && current.source === input.source;
          let listeningSinceMs;
          if (!input.enabled) {
            listeningSinceMs = null;
          } else if (current.enabled && sameTarget && Number.isFinite(current.listening_since_ms)) {
            listeningSinceMs = current.listening_since_ms;
          } else {
            listeningSinceMs = nowMs;
          }
          db.prepare(`UPDATE google_rules
            SET name = ?, device_id = ?, bot_id = ?, account = ?, source = ?, event = ?,
                enabled = ?, config_json = ?, instruction = ?, listening_since_ms = ?, updated_at = ?
            WHERE id = ?`)
            .run(
              input.name,
              input.deviceId,
              input.botId,
              input.account,
              input.source,
              event,
              input.enabled ? 1 : 0,
              configJson,
              input.instruction,
              listeningSinceMs,
              nowIso,
              input.id,
            );
          if (!input.enabled) {
            cancelPending('rule_id = ?', [input.id], nowIso, 'GOOGLE_RULE_DISABLED', 'Google rule was disabled before dispatch');
          }
          return ruleValue(requireRule(input.id));
        }
        const id = randomUUID();
        const listeningSinceMs = input.enabled ? nowMs : null;
        db.prepare(`INSERT INTO google_rules
          (id, name, device_id, bot_id, account, source, event, enabled, config_json, instruction,
           listening_since_ms, runtime_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`)
          .run(
            id,
            input.name,
            input.deviceId,
            input.botId,
            input.account,
            input.source,
            event,
            input.enabled ? 1 : 0,
            configJson,
            input.instruction,
            listeningSinceMs,
            nowIso,
            nowIso,
          );
        return ruleValue(requireRule(id));
      });
    },

    removeGoogleRule(id, nowMs = Date.now()) {
      return transaction(() => {
        const row = requireRule(id);
        const nowIso = isoOf(nowMs);
        db.prepare('UPDATE google_rules SET enabled = 0, listening_since_ms = NULL, deleted_at = ?, updated_at = ? WHERE id = ?')
          .run(nowIso, nowIso, id);
        cancelPending('rule_id = ?', [id], nowIso, 'GOOGLE_RULE_DELETED', 'Google rule was deleted before dispatch');
        return ruleValue({ ...row, enabled: 0, listening_since_ms: null, deleted_at: nowIso, updated_at: nowIso });
      });
    },

    getGoogleAccountPollState(accountKey) {
      const row = db.prepare('SELECT * FROM google_account_poll_state WHERE account_key = ?').get(accountKey);
      return row ? {
        accountKey: row.account_key,
        sub: row.sub,
        email: row.email,
        seenGmail: safeParseJson(row.seen_gmail_json, {}),
        checkStatus: safeParseJson(row.check_status_json, {}),
        updatedAt: row.updated_at,
      } : null;
    },

    saveGoogleAccountPollState(accountKey, state, nowMs = Date.now()) {
      const sub = state.sub ?? null;
      const email = state.email.trim().toLowerCase();
      const seenGmail = retainedSeenGmail(state.seenGmail ?? {}, nowMs);
      const rawCheckStatus = state.checkStatus ?? {};
      const checkStatus = rawCheckStatus
        && typeof rawCheckStatus === 'object'
        && !Array.isArray(rawCheckStatus)
        && rawCheckStatus.expandedGmailThreads !== undefined
        ? {
            ...rawCheckStatus,
            expandedGmailThreads: retainedExpandedGmailThreads(rawCheckStatus.expandedGmailThreads, nowMs),
          }
        : rawCheckStatus;
      const updatedAt = isoOf(nowMs);
      db.prepare(`INSERT INTO google_account_poll_state (account_key, sub, email, seen_gmail_json, check_status_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_key) DO UPDATE SET sub = excluded.sub, email = excluded.email,
          seen_gmail_json = excluded.seen_gmail_json, check_status_json = excluded.check_status_json, updated_at = excluded.updated_at`)
        .run(accountKey, sub, email, JSON.stringify(seenGmail), JSON.stringify(checkStatus), updatedAt);
      return { accountKey, sub, email, seenGmail, checkStatus, updatedAt };
    },

    deleteGoogleAccountPollState(accountKey) {
      db.prepare('DELETE FROM google_account_poll_state WHERE account_key = ?').run(accountKey);
    },

    purgeExpiredGoogleEvents,

    purgeGoogleAccountData({ sub, email, nowMs = Date.now() }) {
      const account = email?.trim().toLowerCase() || null;
      const accountKey = sub ?? account;
      if (!accountKey) return;
      return transaction(() => {
        db.prepare(`DELETE FROM google_rule_events WHERE lower(account) = ?
          OR rule_id IN (SELECT id FROM google_rules WHERE lower(account) = ?)`).run(account, account);
        db.prepare('DELETE FROM google_assistant_events WHERE lower(account) = ?').run(account);
        db.prepare('DELETE FROM google_rules WHERE lower(account) = ?').run(account);
        db.prepare(`DELETE FROM google_account_poll_state WHERE account_key = ? OR email = ? OR (sub IS NOT NULL AND sub = ?)`)
          .run(accountKey, account, sub ?? null);
        const assistant = db.prepare('SELECT accounts_json FROM google_proactive_assistant WHERE id = 1').get();
        if (!assistant) return;
        const previous = normalizeAccountsList(safeParseJson(assistant.accounts_json, []));
        const accounts = previous.filter(item => item !== account);
        if (accounts.length === previous.length) return;
        const nowIso = isoOf(nowMs);
        if (accounts.length === 0) {
          db.prepare(`UPDATE google_proactive_assistant SET enabled = 0, accounts_json = '[]', listening_since_ms = NULL,
            revision = revision + 1, updated_at = ? WHERE id = 1`).run(nowIso);
        } else {
          db.prepare('UPDATE google_proactive_assistant SET accounts_json = ?, revision = revision + 1, updated_at = ? WHERE id = 1')
            .run(JSON.stringify(accounts), nowIso);
        }
        onAssistantChanged?.();
      });
    },

    renameGoogleAccountData({ sub, previousEmail, email, nowMs = Date.now() }) {
      const prev = previousEmail?.trim().toLowerCase();
      const next = email?.trim().toLowerCase();
      if (!prev || !next || prev === next) return;
      return transaction(() => {
        const nowIso = isoOf(nowMs);
        db.prepare('UPDATE google_rules SET account = ?, updated_at = ? WHERE lower(account) = ? AND deleted_at IS NULL')
          .run(next, nowIso, prev);
        cancelPending('lower(account) = ?', [prev], nowIso, 'GOOGLE_ACCOUNT_RENAMED', 'Google account email changed');
        cancelPendingAssistant('lower(account) = ?', [prev], nowIso, 'GOOGLE_ACCOUNT_RENAMED', 'Google account email changed');
        db.prepare(`UPDATE google_account_poll_state SET email = ?, updated_at = ?
          WHERE (sub IS NOT NULL AND sub = ?) OR account_key = ? OR lower(email) = ?`)
          .run(next, nowIso, sub ?? null, sub ?? prev, prev);
        const assistant = db.prepare('SELECT accounts_json FROM google_proactive_assistant WHERE id = 1').get();
        if (!assistant) return;
        const previous = normalizeAccountsList(safeParseJson(assistant.accounts_json, []));
        if (!previous.includes(prev)) return;
        const updated = normalizeAccountsList(previous.map(item => (item === prev ? next : item)));
        db.prepare('UPDATE google_proactive_assistant SET accounts_json = ?, revision = revision + 1, updated_at = ? WHERE id = 1')
          .run(JSON.stringify(updated), nowIso);
        onAssistantChanged?.();
      });
    },

    cancelPendingGoogleAccountEvents({
      sub: _sub,
      email,
      reason = 'GOOGLE_RECONNECT_REQUIRED',
      detail = 'Google account needs reconnection.',
      nowMs = Date.now(),
    } = {}) {
      const account = typeof email === 'string' ? (email.trim().toLowerCase() || null) : null;
      if (!account) return;
      return transaction(() => {
        const nowIso = isoOf(nowMs);
        cancelPending('lower(account) = ?', [account], nowIso, reason, detail);
        cancelPendingAssistant('lower(account) = ?', [account], nowIso, reason, detail);
      });
    },

    advanceGoogleAccountListeningSince({
      sub: _sub,
      email,
      listeningSinceMs,
      nowMs = listeningSinceMs,
    } = {}) {
      const account = typeof email === 'string' ? (email.trim().toLowerCase() || null) : null;
      if (!account || !Number.isFinite(listeningSinceMs)) return;
      return transaction(() => {
        const nowIso = isoOf(nowMs);
        // Only advance enabled rules for this account; never mutate google_proactive_assistant.listening_since_ms
        // because the singleton assistant can watch other connected accounts simultaneously.
        db.prepare(`UPDATE google_rules
          SET listening_since_ms = CASE
                WHEN listening_since_ms IS NULL OR listening_since_ms < ? THEN ?
                ELSE listening_since_ms
              END,
              updated_at = ?
          WHERE lower(account) = ? AND enabled = 1 AND deleted_at IS NULL`)
          .run(listeningSinceMs, listeningSinceMs, nowIso, account);
      });
    },

    enqueueGoogleRuleEvent({
      ruleId,
      ruleName,
      deviceId,
      botId,
      account,
      source,
      eventKey,
      instruction,
      payloadJson,
      occurredAt,
      expiresAt,
      nowMs = Date.now(),
    }) {
      return transaction(() => {
        const rule = requireRule(ruleId);
        if (!rule.enabled || legacyFromFilter(safeParseJson(rule.config_json, {}))) {
          fail('INVALID_STATE', 'Google rule is disabled');
        }
        const resolvedSource = source ?? rule.source;
        const resolvedAccount = (account ?? rule.account).toLowerCase();
        if (resolvedAccount !== rule.account.toLowerCase() || resolvedSource !== rule.source) {
          fail('INVALID_STATE', 'Google rule no longer watches this account and service');
        }
        if (rule.device_id !== deviceId || rule.bot_id !== botId) {
          fail('INVALID_ARGUMENT', 'Rule target does not match event target');
        }
        requireActiveBot(deviceId, botId);
        const nowIso = isoOf(nowMs);
        settlePending('rule_id = ?', [ruleId], nowIso);

        // Durable idempotency: once recorded for (rule_id, event_key), never re-enqueue or re-run side effects.
        const existing = db.prepare('SELECT * FROM google_rule_events WHERE rule_id = ? AND event_key = ?').get(ruleId, eventKey);
        if (existing) {
          return { event: eventValue(existing), created: false };
        }

        const eventId = `grule-evt-${randomUUID()}`;
        const requestId = randomUUID();
        const digest = sha256Hex(payloadJson);
        const resolvedName = (ruleName || rule.name).slice(0, 80);
        const occurredIso = typeof occurredAt === 'string' ? occurredAt : isoOf(occurredAt ?? nowMs);
        const expiresIso = typeof expiresAt === 'string'
          ? expiresAt
          : isoOf(nowMs + 24 * 60 * 60 * 1000);
        const alreadyExpired = expiresIso <= nowIso;
        const initialStatus = alreadyExpired
          ? (resolvedSource === 'calendar' ? 'missed' : 'expired')
          : 'pending';
        const initialError = alreadyExpired
          ? JSON.stringify(
            resolvedSource === 'calendar'
              ? { code: 'MEETING_STARTED_WHILE_OFFLINE', message: 'Meeting started before reminder could be dispatched' }
              : { code: 'GOOGLE_EVENT_EXPIRED', message: 'Event expired before dispatch' },
          )
          : null;

        db.prepare(`INSERT INTO google_rule_events
          (id, rule_id, rule_name, device_id, bot_id, account, source, request_id, event_key, payload_digest,
           status, cancel_requested, admission_json, occurred_at, received_at, expires_at, updated_at, error_json, instruction, payload_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            eventId,
            ruleId,
            resolvedName,
            deviceId,
            botId,
            resolvedAccount,
            resolvedSource,
            requestId,
            eventKey,
            digest,
            initialStatus,
            occurredIso,
            nowIso,
            expiresIso,
            nowIso,
            initialError,
            instruction,
            payloadJson,
          );
        const row = db.prepare('SELECT * FROM google_rule_events WHERE id = ?').get(eventId);
        return { event: eventValue(row), created: initialStatus === 'pending' };
      });
    },

    listGoogleRuleEvents(ruleId, { limit = 50, nowMs = Date.now() } = {}) {
      return transaction(() => {
        requireRule(ruleId);
        settlePending('rule_id = ?', [ruleId], isoOf(nowMs));
        const capped = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 50));
        return db.prepare('SELECT * FROM google_rule_events WHERE rule_id = ? AND received_at > ? ORDER BY received_at DESC, rowid DESC LIMIT ?')
          .all(ruleId, isoOf(nowMs - EVENT_RETENTION_MS), capped)
          .map(row => eventValue(row));
      });
    },

    getGoogleRuleEventStats(ruleIds, nowMs = Date.now()) {
      return transaction(() => {
        const stats = new Map();
        if (!Array.isArray(ruleIds) || ruleIds.length === 0) return stats;
        const nowIso = isoOf(nowMs);
        const cutoff = isoOf(nowMs - EVENT_RETENTION_MS);
        for (const ruleId of ruleIds) {
          settlePending('rule_id = ?', [ruleId], nowIso);
          const counts = db.prepare(`SELECT
            SUM(CASE WHEN status IN ('pending', 'dispatching', 'queued', 'running') THEN 1 ELSE 0 END) AS pending_count,
            SUM(CASE WHEN status IN ('missed', 'expired') THEN 1 ELSE 0 END) AS missed_count
            FROM google_rule_events WHERE rule_id = ? AND received_at > ?`).get(ruleId, cutoff);
          const latest = db.prepare('SELECT * FROM google_rule_events WHERE rule_id = ? AND received_at > ? ORDER BY received_at DESC, rowid DESC LIMIT 1')
            .get(ruleId, cutoff);
          stats.set(ruleId, {
            pendingCount: Number(counts?.pending_count ?? 0),
            missedCount: Number(counts?.missed_count ?? 0),
            lastDelivery: latest ? {
              eventId: latest.id,
              eventKey: latest.event_key,
              status: latest.status,
              occurredAt: latest.occurred_at,
              receivedAt: latest.received_at,
              updatedAt: latest.updated_at,
              error: latest.error_json === null ? null : safeParseJson(latest.error_json, null),
            } : null,
          });
        }
        return stats;
      });
    },

    cancelGoogleRuleEventsForBot(deviceId, botId, nowMs = Date.now()) {
      delivery.cancelForBot(deviceId, botId, isoOf(nowMs));
    },

    // ---- Proactive Google Assistant Singleton Binding & Events ----

    getGoogleAssistant() {
      const row = db.prepare('SELECT * FROM google_proactive_assistant WHERE id = 1').get();
      return assistantValue(row);
    },

    saveGoogleAssistant(input, nowMs = Date.now()) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        fail('INVALID_ARGUMENT', 'Expected assistant configuration object');
      }
      return transaction(() => {
        const current = db.prepare('SELECT * FROM google_proactive_assistant WHERE id = 1').get();
        if (input.expectedRevision !== undefined) {
          const currentRev = current ? current.revision : 0;
          if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== currentRev) {
            fail('REVISION_CONFLICT', 'Proactive Google assistant revision does not match');
          }
        }
        const deviceId = typeof input.deviceId === 'string' && input.deviceId.trim()
          ? input.deviceId.trim()
          : fail('INVALID_ARGUMENT', 'deviceId is required');
        const botId = typeof input.botId === 'string' && input.botId.trim()
          ? input.botId.trim()
          : fail('INVALID_ARGUMENT', 'botId is required');
        const mode = input.mode === 'dedicated' || input.mode === 'existing'
          ? input.mode
          : fail('INVALID_ARGUMENT', 'mode must be dedicated or existing');
        const enabled = typeof input.enabled === 'boolean' ? input.enabled : true;
        if (!Array.isArray(input.accounts)) fail('INVALID_ARGUMENT', 'accounts must be an array');
        const accounts = normalizeAccountsList(input.accounts);
        if (enabled && accounts.length === 0) {
          fail('INVALID_ARGUMENT', 'At least one Google account is required to enable the assistant');
        }
        const calendarEnabled = input.calendarEnabled === undefined
          ? true
          : (typeof input.calendarEnabled === 'boolean' ? input.calendarEnabled : fail('INVALID_ARGUMENT', 'calendarEnabled must be boolean'));
        const calendarLeadMinutes = input.calendarLeadMinutes === undefined ? 15 : input.calendarLeadMinutes;
        if (!Number.isInteger(calendarLeadMinutes) || calendarLeadMinutes < 0 || calendarLeadMinutes > 1440) {
          fail('INVALID_ARGUMENT', 'calendarLeadMinutes must be an integer between 0 and 1440');
        }
        const nowIso = isoOf(nowMs);
        const accountsJson = JSON.stringify(accounts);
        const configJson = JSON.stringify({ calendarEnabled, calendarLeadMinutes });

        if (current) {
          const sameTarget = current.device_id === deviceId && current.bot_id === botId;
          const prevAccounts = normalizeAccountsList(safeParseJson(current.accounts_json, []));
          let listeningSinceMs;
          if (!enabled) {
            listeningSinceMs = null;
          } else if (current.enabled && sameTarget && accounts.every(item => prevAccounts.includes(item))
            && Number.isFinite(current.listening_since_ms)) {
            listeningSinceMs = current.listening_since_ms;
          } else {
            listeningSinceMs = nowMs;
          }
          const nextRevision = (Number.isInteger(current.revision) ? current.revision : 1) + 1;
          db.prepare(`UPDATE google_proactive_assistant
            SET enabled = ?, device_id = ?, bot_id = ?, mode = ?, accounts_json = ?, config_json = ?,
                listening_since_ms = ?, revision = ?, updated_at = ?
            WHERE id = 1`)
            .run(
              enabled ? 1 : 0,
              deviceId,
              botId,
              mode,
              accountsJson,
              configJson,
              listeningSinceMs,
              nextRevision,
              nowIso,
            );
          if (!enabled) {
            cancelPendingAssistant('1 = 1', [], nowIso, 'GOOGLE_ASSISTANT_DISABLED', 'Proactive Google assistant was disabled before dispatch');
          } else if (!sameTarget) {
            cancelPendingAssistant(
              'device_id = ? AND bot_id = ?',
              [current.device_id, current.bot_id],
              nowIso,
              'GOOGLE_ASSISTANT_REBOUND',
              'Proactive Google assistant target Bot was changed before dispatch',
            );
          }
          const nextSet = new Set(accounts);
          for (const oldAcct of prevAccounts) {
            if (!nextSet.has(oldAcct)) {
              cancelPendingAssistant(
                'account = ?',
                [oldAcct],
                nowIso,
                'GOOGLE_ASSISTANT_ACCOUNT_UNWATCHED',
                'Google account was removed from proactive assistant watch list',
              );
            }
          }
        } else {
          const listeningSinceMs = enabled ? nowMs : null;
          db.prepare(`INSERT INTO google_proactive_assistant
            (id, enabled, device_id, bot_id, mode, accounts_json, config_json, listening_since_ms, runtime_json, revision, created_at, updated_at)
            VALUES (1, ?, ?, ?, ?, ?, ?, ?, '{}', 1, ?, ?)`)
            .run(
              enabled ? 1 : 0,
              deviceId,
              botId,
              mode,
              accountsJson,
              configJson,
              listeningSinceMs,
              nowIso,
              nowIso,
            );
        }
        onAssistantChanged?.();
        const saved = db.prepare('SELECT * FROM google_proactive_assistant WHERE id = 1').get();
        return assistantValue(saved);
      });
    },

    removeGoogleAssistant(nowMs = Date.now()) {
      return transaction(() => {
        const current = db.prepare('SELECT * FROM google_proactive_assistant WHERE id = 1').get();
        if (!current) return { removed: false, previous: null };
        const previous = assistantValue(current);
        const nowIso = isoOf(nowMs);
        db.prepare('DELETE FROM google_proactive_assistant WHERE id = 1').run();
        cancelPendingAssistant('1 = 1', [], nowIso, 'GOOGLE_ASSISTANT_REMOVED', 'Proactive Google assistant was removed before dispatch');
        onAssistantChanged?.();
        return { removed: true, previous };
      });
    },

    pauseGoogleAssistantForBot(deviceId, botId, reason = 'BOT_UNAVAILABLE', detail = 'Target Bot is unavailable or archived.', nowMs = Date.now()) {
      return transaction(() => {
        const nowIso = isoOf(nowMs);
        cancelPendingAssistant(
          'device_id = ? AND bot_id = ?',
          [deviceId, botId],
          nowIso,
          reason === 'BOT_ARCHIVED' ? 'BOT_ARCHIVED' : 'BOT_NOT_FOUND',
          detail,
        );
        const row = db.prepare('SELECT * FROM google_proactive_assistant WHERE id = 1').get();
        if (!row || row.device_id !== deviceId || row.bot_id !== botId || !row.enabled) {
          return false;
        }
        db.prepare(`UPDATE google_proactive_assistant
          SET enabled = 0, listening_since_ms = NULL, revision = revision + 1, updated_at = ?
          WHERE id = 1`).run(nowIso);
        onAssistantChanged?.();
        return true;
      });
    },

    enqueueGoogleAssistantEvent({
      deviceId,
      botId,
      account,
      source,
      routeName,
      eventKey,
      instruction,
      payloadJson,
      occurredAt,
      expiresAt,
      nowMs = Date.now(),
    }) {
      return transaction(() => {
        const assistant = db.prepare('SELECT * FROM google_proactive_assistant WHERE id = 1').get();
        if (!assistant || !assistant.enabled) {
          fail('INVALID_STATE', 'Proactive Google assistant is not enabled');
        }
        if (assistant.device_id !== deviceId || assistant.bot_id !== botId) {
          fail('INVALID_ARGUMENT', 'Assistant target does not match event target');
        }
        if (source !== 'gmail' && source !== 'calendar') {
          fail('INVALID_ARGUMENT', 'source must be gmail or calendar');
        }
        const resolvedAccount = typeof account === 'string' && account.trim()
          ? account.trim().toLowerCase()
          : fail('INVALID_ARGUMENT', 'account is required');
        if (!normalizeAccountsList(safeParseJson(assistant.accounts_json, [])).includes(resolvedAccount)) {
          fail('INVALID_STATE', 'Proactive Google assistant no longer watches this account');
        }
        requireActiveBot(deviceId, botId);
        const nowIso = isoOf(nowMs);
        settlePendingAssistant('1 = 1', [], nowIso);

        // Durable idempotency on event_key: retries never duplicate turns or side effects.
        const existing = db.prepare('SELECT * FROM google_assistant_events WHERE event_key = ?').get(eventKey);
        if (existing) {
          return { event: assistantEventValue(existing), created: false };
        }

        const eventId = `gassist-evt-${randomUUID()}`;
        const requestId = randomUUID();
        const digest = sha256Hex(payloadJson);
        const resolvedName = (typeof routeName === 'string' && routeName.trim() ? routeName.trim() : '邮件与日程管家').slice(0, 80);
        const occurredIso = typeof occurredAt === 'string' ? occurredAt : isoOf(occurredAt ?? nowMs);
        const expiresIso = typeof expiresAt === 'string'
          ? expiresAt
          : isoOf(nowMs + 24 * 60 * 60 * 1000);
        const alreadyExpired = expiresIso <= nowIso;
        const initialStatus = alreadyExpired
          ? (source === 'calendar' ? 'missed' : 'expired')
          : 'pending';
        const initialError = alreadyExpired
          ? JSON.stringify(
            source === 'calendar'
              ? { code: 'MEETING_STARTED_WHILE_OFFLINE', message: 'Meeting started before reminder could be dispatched' }
              : { code: 'GOOGLE_EVENT_EXPIRED', message: 'Event expired before dispatch' },
          )
          : null;

        db.prepare(`INSERT INTO google_assistant_events
          (id, device_id, bot_id, account, source, route_name, request_id, event_key, payload_digest,
           status, cancel_requested, admission_json, occurred_at, received_at, expires_at, updated_at, error_json, instruction, payload_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            eventId,
            deviceId,
            botId,
            resolvedAccount,
            source,
            resolvedName,
            requestId,
            eventKey,
            digest,
            initialStatus,
            occurredIso,
            nowIso,
            expiresIso,
            nowIso,
            initialError,
            instruction,
            payloadJson,
          );
        const row = db.prepare('SELECT * FROM google_assistant_events WHERE id = ?').get(eventId);
        return { event: assistantEventValue(row), created: initialStatus === 'pending' };
      });
    },

    listGoogleAssistantEvents({ limit = 50, nowMs = Date.now() } = {}) {
      return transaction(() => {
        settlePendingAssistant('1 = 1', [], isoOf(nowMs));
        const capped = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 50));
        return db.prepare('SELECT * FROM google_assistant_events WHERE received_at > ? ORDER BY received_at DESC, rowid DESC LIMIT ?')
          .all(isoOf(nowMs - EVENT_RETENTION_MS), capped)
          .map(row => assistantEventValue(row));
      });
    },

    cancelGoogleAssistantEventsForBot(deviceId, botId, nowMs = Date.now()) {
      assistantDelivery.cancelForBot(deviceId, botId, isoOf(nowMs));
    },

    getGoogleAssistantEventStats(nowMs = Date.now()) {
      return transaction(() => {
        const nowIso = isoOf(nowMs);
        settlePendingAssistant('1 = 1', [], nowIso);
        const cutoff = isoOf(nowMs - EVENT_RETENTION_MS);
        const counts = db.prepare(`SELECT
          SUM(CASE WHEN status IN ('pending', 'dispatching', 'queued', 'running') THEN 1 ELSE 0 END) AS pending_count,
          SUM(CASE WHEN status IN ('missed', 'expired') THEN 1 ELSE 0 END) AS missed_count
          FROM google_assistant_events WHERE received_at > ?`).get(cutoff);
        const latest = db.prepare('SELECT * FROM google_assistant_events WHERE received_at > ? ORDER BY received_at DESC, rowid DESC LIMIT 1')
          .get(cutoff);
        return {
          pendingDeliveryCount: Number(counts?.pending_count ?? 0),
          missedCount: Number(counts?.missed_count ?? 0),
          lastDelivery: latest ? {
            eventId: latest.id,
            eventKey: latest.event_key,
            source: latest.source,
            account: latest.account,
            status: latest.status,
            occurredAt: latest.occurred_at,
            receivedAt: latest.received_at,
            updatedAt: latest.updated_at,
            error: latest.error_json === null ? null : safeParseJson(latest.error_json, null),
          } : null,
        };
      });
    },
  };
}
