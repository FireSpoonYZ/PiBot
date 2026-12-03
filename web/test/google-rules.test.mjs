import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCenterStore } from '../../center-server/data/index.js';
import { GoogleMcpError } from '../../center-server/google-workspace/google-mcp-http.js';
import { openGoogleRules } from '../../center-server/google-workspace/rules.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const TARGET = { deviceId: 'dev-1', botId: 'bot-1' };
const ADA = { id: 'sub-ada', email: 'ada@example.test', status: 'connected' };
const BOB = { id: 'sub-bob', email: 'bob@example.test', status: 'connected' };
const iso = ms => new Date(ms).toISOString();
const reply = (field, items, nextPageToken) => ({ structuredContent: { [field]: items, nextPageToken } });
const thread = (id, messages) => ({ id, messages });
const message = (id, dateMs, fields = {}) => ({ id, dateMs, ...fields });
const meeting = (id, startMs, fields = {}) => ({ id, start: { dateTime: iso(startMs) }, ...fields });

function fixture(t, { gateway, entries = [ADA] } = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-google-rules-'));
  const filename = join(dataRoot, 'center.sqlite');
  const encryptionKey = Buffer.alloc(32, 4);
  const clock = { now: Date.now() };
  const notifications = [];
  const timers = new Map();
  const calls = [];
  let nextTimer = 0;
  const env = { clock, notifications, timers, calls };
  const accounts = {
    status: () => ({ accounts: entries }),
    resolveGrant: email => entries.find(entry => entry.email === email),
    getGrantBySub: sub => entries.find(entry => entry.id === sub),
  };
  function open() {
    env.store = openCenterStore({ dataRoot, encryptionKey });
    env.rules = openGoogleRules({
      store: env.store, accounts,
      gateway: { callInternalRead(input) { calls.push(input); return gateway?.(input); } },
      now: () => clock.now,
      notify: deviceId => notifications.push(deviceId),
      setTimer(fn, delay) { const id = ++nextTimer; timers.set(id, { fn, delay }); return id; },
      clearTimer: id => timers.delete(id),
    });
  }
  open();
  env.store.replaceDeviceBots(TARGET.deviceId, [{ ...TARGET, name: 'Assistant', isPrimary: true }]);
  env.db = new DatabaseSync(filename);
  env.reopen = async () => {
    await env.rules.close();
    env.store.close();
    open();
  };
  env.save = async (input = {}) => (await env.rules.manage('save', {
    ...TARGET, account: ADA.email, source: 'gmail', instruction: 'Summarize matching mail', ...input,
  })).rule;
  t.after(async () => {
    await env.rules.close();
    env.db.close();
    env.store.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  return env;
}

function enqueueFixtureEvent(store, { rule, account = ADA.email, eventKey, nowMs }) {
  const fields = {
    ...TARGET, account, source: 'gmail', eventKey, instruction: 'Read matching IDs',
    payloadJson: JSON.stringify({ source: 'gmail', messageId: 'test-message' }), nowMs,
  };
  return rule ? store.enqueueGoogleRuleEvent({ ruleId: rule.id, ...fields }).event
    : store.enqueueGoogleAssistantEvent(fields).event;
}

test('Gmail resolves labels on save, searches at 30-minute cadence with at most two 50-thread pages, and persists no mail content', async (t) => {
  let initialNow = 0;
  const env = fixture(t, { gateway({ toolName, args }) {
    if (toolName === 'list_labels') return reply('labels', [{ id: 'Label_7', name: 'Support' }]);
    const now = initialNow || env.clock.now;
    const details = {
      subject: 'Invoice confidential subject', body: 'confidential body', snippet: 'confidential snippet',
      toRecipients: ['Team <team@example.test>'], labelIds: ['Label_7'],
    };
    return args.pageToken
      ? reply('threads', [thread('thread-2', [message('message-2', now, details)])], 'never-read-page-3')
      : reply('threads', [thread('thread-1', [
        message('message-1', now, details),
        message('wrong-label', now, { ...details, labelIds: ['INBOX'] }),
        message('wrong-recipient', now, { ...details, toRecipients: ['"team@example.test" <other@example.test>'] }),
        message('before-listening', now - 1, details),
      ])], 'second-page');
  } });
  initialNow = env.clock.now;
  const { rules, store, clock, calls, db, notifications } = env;
  const rule = await env.save({ name: 'Invoice rule', label: 'support', to: ['team@example.test'], subjectContains: 'Invoice' });
  assert.deepEqual(calls.map(({ toolName, args }) => ({ toolName, args })), [{ toolName: 'list_labels', args: {} }]);
  assert.equal(store.getGoogleRule(rule.id).labelId, 'Label_7');
  await rules.tick();
  const search = { query: 'newer_than:1d', view: 'THREAD_VIEW_MINIMAL', pageSize: 50 };
  assert.deepEqual(calls.slice(1).map(({ toolName, args }) => ({ toolName, args })), [
    { toolName: 'search_threads', args: search },
    { toolName: 'search_threads', args: { ...search, pageToken: 'second-page' } },
  ]);
  assert.ok(calls.every(call => call.account === ADA.email && call.sub === ADA.id && call.product === 'gmail'));
  const stored = db.prepare('SELECT payload_json FROM google_rule_events ORDER BY event_key').all();
  assert.deepEqual(stored.map(row => JSON.parse(row.payload_json)), [1, 2].map(index => ({
    kind: 'google_rule_event', source: 'gmail', event: 'new_email', account: ADA.email,
    ruleName: 'Invoice rule', occurredAt: iso(clock.now), messageId: `message-${index}`, threadId: `thread-${index}`,
  })));
  const events = await rules.manage('events', { ruleId: rule.id });
  assert.equal(events.items.length, 2);
  assert.ok(events.items.every(item => !Object.hasOwn(item, 'payload')));
  assert.deepEqual(notifications, [TARGET.deviceId, TARGET.deviceId]);

  clock.now += 30 * MINUTE - 1;
  await rules.tick();
  assert.equal(calls.length, 3);
  clock.now += 1;
  await rules.tick();
  assert.equal(calls.length, 5);
  assert.equal(db.prepare('SELECT count(*) AS count FROM google_rule_events').get().count, 2);
});

test('Calendar lists 100 ordered events every 15 minutes and zero-lead admits only the 90-second lookback', async (t) => {
  const env = fixture(t, { gateway() {
    return reply('events', [
      meeting('just-started', env.clock.now - MINUTE, { summary: 'private summary', description: 'private description' }),
      meeting('too-late', env.clock.now - 90_000),
      meeting('soon', env.clock.now + MINUTE),
      meeting('declined', env.clock.now - 1000, { attendees: [{ self: true, responseStatus: 'declined' }] }),
      { id: 'all-day', start: { date: '2027-01-01' } },
    ]);
  } });
  const { rules, clock, calls, timers, db, store } = env;
  const rule = await env.save({ source: 'calendar', minutesBefore: 0, name: 'Zero lead' });
  assert.equal(rule.minutesBefore, 0);
  clock.now += 15 * MINUTE;
  await rules.tick();
  assert.equal(calls[0].toolName, 'list_events');
  assert.deepEqual(calls[0].args, {
    calendarId: 'primary', startTime: iso(clock.now - 90_000), endTime: iso(clock.now + 30 * MINUTE),
    orderBy: 'startTime', pageSize: 100,
  });
  const [{ payload_json }] = db.prepare('SELECT payload_json FROM google_rule_events').all();
  assert.deepEqual(JSON.parse(payload_json), {
    kind: 'google_rule_event', source: 'calendar', event: 'starting_soon', account: ADA.email,
    ruleName: 'Zero lead', occurredAt: iso(clock.now - MINUTE), calendarId: 'primary', eventId: 'just-started',
    startMs: clock.now - MINUTE, minutesBefore: 0,
  });
  assert.deepEqual([...timers.values()].map(timer => timer.delay), [MINUTE]);
  const delivery = store.pollWebhookEvents(TARGET.deviceId, null, clock.now).items;
  assert.equal(delivery.length, 1);
  assert.equal(delivery[0].trustedSource, 'google-workspace-rule');
  assert.equal(delivery[0].dataBoundary, 'google-workspace');
  assert.deepEqual(delivery[0].payload, JSON.parse(payload_json));

  clock.now += 15 * MINUTE - 1;
  await rules.tick();
  assert.equal(calls.length, 1);
  clock.now += 1;
  await rules.tick();
  assert.equal(calls.length, 2);
  await rules.close();
  assert.equal(timers.size, 0);
});

test('a partial Calendar read with HTTP 429 keeps the existing reminder and honors Retry-After', async (t) => {
  let limited = false;
  let recovered = false;
  let startMs;
  const env = fixture(t, { gateway({ args }) {
    if (recovered) return reply('events', []);
    if (!limited) return reply('events', [meeting('scheduled', startMs)]);
    if (!args.pageToken) return reply('events', [], 'next');
    throw new GoogleMcpError('GOOGLE_RATE_LIMITED', 'rate limited', { status: 429, retryAfterMs: 10 * MINUTE });
  } });
  const { rules, clock, db, calls, timers } = env;
  await env.save({ source: 'calendar', minutesBefore: 0 });
  startMs = clock.now + 20 * MINUTE;
  await rules.tick();
  const [[timerId, reminder]] = timers;
  assert.equal(reminder.delay, 20 * MINUTE);

  clock.now += 15 * MINUTE;
  limited = true;
  await rules.tick();
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1).args.pageToken, 'next');
  const { runtime } = (await rules.manage('list')).items[0];
  assert.equal(runtime.status, 'backing_off');
  assert.equal(runtime.rateLimited, true);
  assert.equal(runtime.backoffUntil, iso(clock.now + 10 * MINUTE));
  assert.equal(timers.get(timerId), reminder);
  rules.onAccountChanged(ADA.email, 'calendar');

  clock.now = startMs;
  await rules.tick();
  assert.equal(calls.length, 3);
  timers.delete(timerId);
  reminder.fn();
  assert.equal(JSON.parse(db.prepare('SELECT payload_json FROM google_rule_events').get().payload_json).eventId, 'scheduled');

  clock.now += 5 * MINUTE;
  recovered = true;
  await rules.tick();
  assert.equal(calls.length, 4);
  assert.equal((await rules.manage('list')).items[0].runtime.rateLimited, false);
});

test('legacy Gmail from is migrated to a paused rule; only an explicit clear can resume it', async (t) => {
  const env = fixture(t);
  const { db, clock } = env;
  await assert.rejects(env.save({ from: ['sender@example.test'] }), { code: 'INVALID_ARGUMENT' });
  const rule = await env.save({ subjectContains: 'keep this filter' });
  enqueueFixtureEvent(env.store, { rule, eventKey: 'pending', nowMs: clock.now });
  db.prepare('UPDATE google_rules SET config_json = ? WHERE id = ?').run(JSON.stringify({
    from: ['sender@example.test'], subjectContains: 'keep this filter',
  }), rule.id);
  await env.reopen();

  const [paused] = (await env.rules.manage('list', { enabled: false })).items;
  assert.equal(paused.id, rule.id);
  assert.equal(paused.enabled, false);
  assert.deepEqual(paused.legacyFrom, ['sender@example.test']);
  assert.equal(paused.runtime.status, 'paused_legacy_from');
  assert.equal(db.prepare('SELECT enabled FROM google_rules WHERE id = ?').get(rule.id).enabled, 0);
  assert.equal(db.prepare('SELECT status FROM google_rule_events WHERE rule_id = ?').get(rule.id).status, 'cancelled');
  await assert.rejects(env.rules.manage('save', { id: rule.id, enabled: true }), { code: 'INVALID_STATE' });
  const { rule: resumed } = await env.rules.manage('save', { id: rule.id, enabled: true, from: null });
  assert.equal(resumed.enabled, true);
  assert.equal(resumed.subjectContains, 'keep this filter');
  assert.equal(Object.hasOwn(resumed, 'legacyFromPaused'), false);
  assert.deepEqual(JSON.parse(db.prepare('SELECT config_json FROM google_rules WHERE id = ?').get(rule.id).config_json), {
    subjectContains: 'keep this filter',
  });
});

test('scheduled retention physically deletes all statuses at seven days for both rule and assistant events', async (t) => {
  const env = fixture(t, { gateway: () => reply('threads', []) });
  const { store, rules, db, clock } = env;
  const rule = await env.save();
  await rules.assistantManage('save', { ...TARGET, accounts: [ADA.email], calendarEnabled: false });
  const cutoff = clock.now - 7 * DAY;
  const statuses = ['pending', 'dispatching', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired', 'missed'];
  for (const [table, maybeRule] of [['google_rule_events', rule], ['google_assistant_events', undefined]]) {
    for (const eventKey of [...statuses, 'recent']) {
      const nowMs = cutoff + (eventKey === 'recent' ? 1 : 0);
      enqueueFixtureEvent(store, { rule: maybeRule, eventKey, nowMs });
    }
    const setStatus = db.prepare(`UPDATE ${table} SET status = ? WHERE event_key = ?`);
    for (const status of statuses) setStatus.run(status, status);
    assert.equal(db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count, 10);
  }
  await rules.tick();
  for (const table of ['google_rule_events', 'google_assistant_events']) {
    assert.deepEqual(db.prepare(`SELECT event_key FROM ${table}`).all().map(row => row.event_key), ['recent']);
  }
});

test('purgeAccountData rolls back on failure, then removes only the target rows and aborts a late Gmail poll', async (t) => {
  const pollStarted = Promise.withResolvers();
  const polling = Promise.withResolvers();
  const env = fixture(t, { entries: [ADA, BOB], gateway(input) {
    if (input.account !== ADA.email) return reply('threads', []);
    pollStarted.resolve(input.signal);
    return polling.promise;
  } });
  const { rules, store, clock, db, notifications } = env;
  const adaRule = await env.save();
  const tombstone = await env.save();
  const bobRule = await env.save({ account: BOB.email });
  await rules.assistantManage('save', { ...TARGET, accounts: [ADA.email, BOB.email], calendarEnabled: false });
  for (const [entry, rule] of [[ADA, adaRule], [BOB, bobRule]]) {
    const nowMs = clock.now;
    enqueueFixtureEvent(store, { rule, account: entry.email, eventKey: `rule-${entry.id}`, nowMs });
    enqueueFixtureEvent(store, { account: entry.email, eventKey: `batch-${entry.id}`, nowMs });
    store.saveGoogleAccountPollState(entry.id, { sub: entry.id, email: entry.email, seenGmail: { seen: nowMs } }, nowMs);
  }
  store.removeGoogleRule(tombstone.id, clock.now);
  const rows = email => [
    db.prepare('SELECT id FROM google_rules WHERE account = ? ORDER BY rowid').all(email),
    db.prepare('SELECT id FROM google_rule_events WHERE account = ?').all(email),
    db.prepare('SELECT id FROM google_assistant_events WHERE account = ?').all(email),
    db.prepare('SELECT account_key FROM google_account_poll_state WHERE email = ?').all(email),
  ];
  const targetBefore = rows(ADA.email);
  const adjacent = rows(BOB.email);
  assert.deepEqual(targetBefore.map(items => items.length), [2, 1, 1, 1]);
  assert.deepEqual(adjacent.map(items => items.length), [1, 1, 1, 1]);
  const grant = { sub: ADA.id, email: ADA.email };
  db.exec(`CREATE TRIGGER fail_purge BEFORE DELETE ON google_account_poll_state
    WHEN OLD.account_key = 'sub-ada' BEGIN SELECT RAISE(ABORT, 'test purge rollback'); END`);
  assert.throws(() => rules.purgeAccountData(grant), /test purge rollback/);
  assert.deepEqual(rows(ADA.email), targetBefore);
  assert.deepEqual(store.getGoogleAssistant().accounts, [ADA.email, BOB.email]);
  db.exec('DROP TRIGGER fail_purge');

  const tick = rules.tick();
  const signal = await pollStarted.promise;
  try {
    rules.purgeAccountData(grant);
    assert.equal(signal.aborted, true);
  } finally {
    polling.resolve(reply('threads', [thread('late-thread', [message('late-message', clock.now)])]));
    await tick;
  }
  assert.deepEqual(rows(ADA.email), [[], [], [], []]);
  assert.deepEqual(rows(BOB.email), adjacent);
  assert.deepEqual(store.getGoogleAccountPollState(BOB.id).seenGmail, { seen: clock.now });
  assert.deepEqual(store.getGoogleAssistant().accounts, [BOB.email]);
  assert.equal(store.getGoogleAssistant().enabled, true);
  assert.deepEqual(notifications, []);
});
