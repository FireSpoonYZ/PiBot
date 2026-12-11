import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCenterStore } from '../../center-server/data/index.js';
import { GoogleMcpError } from '../../center-server/google-workspace/google-mcp-http.js';
import { openGoogleRules } from '../../center-server/google-workspace/rules.js';
import { createCenterApi } from '../src/center-admin/transport.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const TARGET = { deviceId: 'dev-1', botId: 'bot-1' };
const ADA = { id: 'sub-ada', email: 'ada@example.test', status: 'connected' };
const BOB = { id: 'sub-bob', email: 'bob@example.test', status: 'connected' };
const iso = ms => new Date(ms).toISOString();
const reply = (field, items, nextPageToken) => ({ structuredContent: { [field]: items, nextPageToken } });
const thread = (id, messages, fields = {}) => ({ id, messages, ...fields });
const message = (id, dateMs, fields = {}) => ({ id, dateMs, ...fields });
const meeting = (id, startMs, fields = {}) => ({ id, start: { dateTime: iso(startMs) }, ...fields });

function fixture(t, { gateway, entries = [ADA], dispatch, assistantDispatch } = {}) {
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
      ...(dispatch ? { dispatch } : {}),
      ...(assistantDispatch ? { assistantDispatch } : {}),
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
  const env = fixture(t, { gateway({ toolName, args }) {
    if (toolName === 'get_event') {
      if (limited) throw new GoogleMcpError('GOOGLE_RATE_LIMITED', 'rate limited', { status: 429, retryAfterMs: 10 * MINUTE });
      return { structuredContent: meeting('scheduled', startMs) };
    }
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
  await reminder.fn();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].toolName, 'get_event');
  assert.deepEqual(calls[3].args, { calendarId: 'primary', eventId: 'scheduled' });
  const row = db.prepare('SELECT payload_json, instruction FROM google_rule_events').get();
  const payload = JSON.parse(row.payload_json);
  assert.equal(payload.eventId, 'scheduled');
  assert.equal(payload.unverified, true);
  assert.match(row.instruction, /calendar__get_event/);

  clock.now += 5 * MINUTE;
  recovered = true;
  await rules.tick();
  assert.equal(calls.length, 5);
  assert.equal((await rules.manage('list')).items[0].runtime.rateLimited, false);
});

test('the Center admin client removes a rule by id without discarding unsupported target constraints', async (t) => {
  const env = fixture(t);
  const { id } = await env.save();
  const api = createCenterApi({
    request(method, path, body) {
      assert.equal(method, 'POST');
      assert.equal(path, '/api/google/rules/remove');
      return env.rules.manage('remove', body);
    },
  });
  await assert.rejects(api.removeGoogleRule({ id, deviceId: 'another-device' }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(env.store.listGoogleRules().map(rule => rule.id), [id]);
  await api.removeGoogleRule({ id });
  assert.deepEqual(env.store.listGoogleRules(), []);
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

test('Gmail expands busy threads via threadId, caches unchanged fingerprints across cycles, and re-expands when messageCount grows', async (t) => {
  let messageCount = 6;
  let baseNow = 0;
  const env = fixture(t, { gateway({ toolName, args }) {
    const t0 = baseNow || env.clock.now;
    const summary = Array.from({ length: 5 }, (_, idx) => message(`m-${idx + 1}`, t0 + idx, { subject: 'Routine update' }));
    if (toolName === 'search_threads') {
      return reply('threads', [thread('thread-busy', summary, { messageCount })]);
    }
    if (toolName === 'get_thread') {
      assert.equal(args.threadId, 'thread-busy');
      assert.equal(args.messageFormat, 'MINIMAL');
      assert.equal(Object.hasOwn(args, 'id'), false);
      const extra = [message('m-6', t0 + 10, { subject: 'Urgent escalation' })];
      if (messageCount >= 7) extra.push(message('m-7', t0 + 20, { subject: 'Urgent follow-up' }));
      return { structuredContent: { id: 'thread-busy', messages: [...summary, ...extra] } };
    }
    throw new Error(`Unexpected tool: ${toolName}`);
  } });
  const { rules, clock, calls, db } = env;
  baseNow = clock.now;
  await env.save({ subjectContains: 'Urgent' });

  await rules.tick();
  const expandCalls = () => calls.filter(call => call.toolName === 'get_thread');
  assert.equal(expandCalls().length, 1);
  assert.deepEqual(expandCalls()[0].args, { threadId: 'thread-busy', messageFormat: 'MINIMAL' });
  assert.deepEqual(
    db.prepare('SELECT payload_json FROM google_rule_events ORDER BY occurred_at').all().map(row => JSON.parse(row.payload_json).messageId),
    ['m-6'],
  );
  assert.equal((await rules.manage('list')).items[0].runtime.reason, null);

  clock.now += 30 * MINUTE;
  await rules.tick();
  assert.equal(expandCalls().length, 1);
  assert.equal(db.prepare('SELECT count(*) AS count FROM google_rule_events').get().count, 1);

  await env.reopen();
  await env.rules.tick();
  assert.equal(expandCalls().length, 1);

  messageCount = 7;
  clock.now += 30 * MINUTE;
  await env.rules.tick();
  assert.equal(expandCalls().length, 2);
  assert.deepEqual(
    db.prepare('SELECT payload_json FROM google_rule_events ORDER BY occurred_at').all().map(row => JSON.parse(row.payload_json).messageId),
    ['m-6', 'm-7'],
  );
});

test('Gmail does not persist expanded thread fingerprint when rule or assistant dispatch fails, and retries on next poll', async (t) => {
  let failRuleOnce = true;
  let failAssistantOnce = true;
  const dispatchedRules = [];
  const dispatchedBatches = [];
  let baseNow = 0;
  const env = fixture(t, {
    gateway({ toolName, args }) {
      const t0 = baseNow || env.clock.now;
      const summaryOf = (prefix, labelIds = []) => Array.from(
        { length: 5 },
        (_, idx) => message(`${prefix}-m${idx + 1}`, t0 + idx, { subject: 'Plain', labelIds }),
      );
      if (toolName === 'search_threads') {
        return reply('threads', [
          thread('thread-ok', summaryOf('ok', ['CATEGORY_PROMOTIONS']), { messageCount: 6 }),
          thread('thread-fail', summaryOf('fail', ['CATEGORY_PROMOTIONS']), { messageCount: 6 }),
          thread('thread-assist', summaryOf('assist'), { messageCount: 6 }),
        ]);
      }
      if (toolName === 'get_thread') {
        if (args.threadId === 'thread-ok') {
          return {
            structuredContent: {
              id: 'thread-ok',
              messages: [
                ...summaryOf('ok', ['CATEGORY_PROMOTIONS']),
                message('ok-m6', t0 + 10, { subject: 'Match', labelIds: ['CATEGORY_PROMOTIONS'] }),
              ],
            },
          };
        }
        if (args.threadId === 'thread-fail') {
          return {
            structuredContent: {
              id: 'thread-fail',
              messages: [
                ...summaryOf('fail', ['CATEGORY_PROMOTIONS']),
                message('fail-m6', t0 + 11, { subject: 'Match', labelIds: ['CATEGORY_PROMOTIONS'] }),
              ],
            },
          };
        }
        if (args.threadId === 'thread-assist') {
          return {
            structuredContent: {
              id: 'thread-assist',
              messages: [
                ...summaryOf('assist'),
                message('assist-m6', t0 + 12, { subject: 'Notice' }),
              ],
            },
          };
        }
      }
      throw new Error(`Unexpected tool: ${toolName}`);
    },
    async dispatch(input) {
      if (input.payload.threadId === 'thread-fail' && failRuleOnce) {
        failRuleOnce = false;
        throw new Error('simulated rule dispatch failure');
      }
      dispatchedRules.push(input.payload);
    },
    async assistantDispatch(input) {
      if (failAssistantOnce) {
        failAssistantOnce = false;
        throw new Error('simulated assistant dispatch failure');
      }
      dispatchedBatches.push(input.payload);
    },
  });
  const { rules, store, clock, calls } = env;
  baseNow = clock.now;
  await env.save({ subjectContains: 'Match' });
  await rules.assistantManage('save', { ...TARGET, accounts: [ADA.email], calendarEnabled: false });

  await rules.tick();
  const expandedThreadIds = () => calls.filter(call => call.toolName === 'get_thread').map(call => call.args.threadId);
  assert.deepEqual(expandedThreadIds(), ['thread-ok', 'thread-fail', 'thread-assist']);
  assert.deepEqual(dispatchedRules, [{ messageId: 'ok-m6', threadId: 'thread-ok' }]);
  assert.deepEqual(dispatchedBatches, []);
  const cachedAfterFail = store.getGoogleAccountPollState(ADA.id).checkStatus.expandedGmailThreads;
  assert.deepEqual(Object.keys(cachedAfterFail), ['thread-ok']);
  assert.equal(Object.hasOwn(store.getGoogleAccountPollState(ADA.id).seenGmail, 'assist-m6'), false);

  clock.now += 30 * MINUTE;
  await rules.tick();
  assert.deepEqual(expandedThreadIds(), ['thread-ok', 'thread-fail', 'thread-assist', 'thread-fail', 'thread-assist']);
  assert.deepEqual(dispatchedRules, [
    { messageId: 'ok-m6', threadId: 'thread-ok' },
    { messageId: 'fail-m6', threadId: 'thread-fail' },
  ]);
  assert.equal(dispatchedBatches.length, 1);
  assert.equal(dispatchedBatches[0].threads[0].threadId, 'thread-assist');
  assert.equal(dispatchedBatches[0].threads[0].latestMessageId, 'assist-m6');
  assert.deepEqual(
    Object.keys(store.getGoogleAccountPollState(ADA.id).checkStatus.expandedGmailThreads).sort(),
    ['thread-assist', 'thread-fail', 'thread-ok'],
  );
  assert.equal((await rules.manage('list')).items[0].runtime.reason, null);
});

test('12 new busy Gmail threads expand 10 with PARTIAL_COVERAGE on cycle 1 and finish the remaining 2 on cycle 2', async (t) => {
  let baseNow = 0;
  const ids = Array.from({ length: 12 }, (_, idx) => `thread-${String(idx + 1).padStart(2, '0')}`);
  const env = fixture(t, { gateway({ toolName, args }) {
    const t0 = baseNow || env.clock.now;
    const summaryOf = id => Array.from({ length: 5 }, (_, idx) => message(`${id}-m${idx + 1}`, t0 + idx, { subject: 'Normal' }));
    if (toolName === 'search_threads') {
      return reply('threads', ids.map((id, idx) => (
        idx % 2 === 0 ? thread(id, summaryOf(id), { messageCount: 6 }) : thread(id, summaryOf(id))
      )));
    }
    if (toolName === 'get_thread') {
      return {
        structuredContent: {
          id: args.threadId,
          messages: [...summaryOf(args.threadId), message(`${args.threadId}-m6`, t0 + 100, { subject: 'Hit' })],
        },
      };
    }
    throw new Error(`Unexpected tool: ${toolName}`);
  } });
  const { rules, store, clock, calls, db } = env;
  baseNow = clock.now;
  await env.save({ subjectContains: 'Hit' });

  await rules.tick();
  const expandIds = () => calls.filter(call => call.toolName === 'get_thread').map(call => call.args.threadId);
  assert.deepEqual(expandIds(), ids.slice(0, 10));
  assert.equal(db.prepare('SELECT count(*) AS count FROM google_rule_events').get().count, 10);
  const runtime1 = (await rules.manage('list')).items[0].runtime;
  assert.equal(runtime1.status, 'running');
  assert.equal(runtime1.reason, 'PARTIAL_COVERAGE');
  assert.deepEqual(Object.keys(store.getGoogleAccountPollState(ADA.id).checkStatus.expandedGmailThreads).sort(), ids.slice(0, 10));

  clock.now += 30 * MINUTE;
  await rules.tick();
  assert.deepEqual(expandIds(), ids);
  assert.equal(db.prepare('SELECT count(*) AS count FROM google_rule_events').get().count, 12);
  const runtime2 = (await rules.manage('list')).items[0].runtime;
  assert.equal(runtime2.status, 'running');
  assert.equal(runtime2.reason, null);
  assert.deepEqual(Object.keys(store.getGoogleAccountPollState(ADA.id).checkStatus.expandedGmailThreads).sort(), ids);
});

test('Gmail get_thread failures and >2-page truncation surface PARTIAL_COVERAGE and never carry pageToken across cycles', async (t) => {
  let mode = 'expand-error';
  let baseNow = 0;
  const env = fixture(t, { gateway({ toolName, args }) {
    const t0 = baseNow || env.clock.now;
    const summary = Array.from({ length: 5 }, (_, idx) => message(`e-m${idx + 1}`, t0 + idx, { subject: 'Plain' }));
    if (toolName === 'search_threads') {
      if (mode === 'truncated') {
        return args.pageToken === 'page-2'
          ? reply('threads', [thread('p2-thread', [message('p2-m1', t0 + 1)])], 'page-3-unvisited')
          : reply('threads', [thread('p1-thread', [message('p1-m1', t0)])], 'page-2');
      }
      if (mode === 'clean') return reply('threads', []);
      return reply('threads', [thread('thread-err', summary, { messageCount: 6 })]);
    }
    if (toolName === 'get_thread') {
      if (mode === 'expand-error') throw new Error('upstream 500');
      if (mode === 'expand-invalid') return { structuredContent: { unexpected: true } };
      return { structuredContent: { id: 'thread-err', messages: [...summary, message('e-m6', t0 + 10, { subject: 'Plain' })] } };
    }
    throw new Error(`Unexpected tool: ${toolName}`);
  } });
  const { rules, store, clock, calls } = env;
  baseNow = clock.now;
  await env.save({ subjectContains: 'Alert' });

  await rules.tick();
  assert.equal((await rules.manage('list')).items[0].runtime.reason, 'PARTIAL_COVERAGE');
  assert.equal(Object.hasOwn(store.getGoogleAccountPollState(ADA.id).checkStatus.expandedGmailThreads, 'thread-err'), false);

  mode = 'expand-invalid';
  clock.now += 30 * MINUTE;
  await rules.tick();
  assert.equal((await rules.manage('list')).items[0].runtime.reason, 'PARTIAL_COVERAGE');
  assert.equal(Object.hasOwn(store.getGoogleAccountPollState(ADA.id).checkStatus.expandedGmailThreads, 'thread-err'), false);

  mode = 'truncated';
  calls.length = 0;
  clock.now += 30 * MINUTE;
  await rules.tick();
  assert.deepEqual(
    calls.map(call => call.args.pageToken ?? null),
    [null, 'page-2'],
  );
  assert.equal((await rules.manage('list')).items[0].runtime.reason, 'PARTIAL_COVERAGE');

  mode = 'clean';
  calls.length = 0;
  clock.now += 30 * MINUTE;
  await rules.tick();
  assert.deepEqual(calls.map(call => ({ toolName: call.toolName, pageToken: call.args.pageToken ?? null })), [
    { toolName: 'search_threads', pageToken: null },
  ]);
  assert.equal((await rules.manage('list')).items[0].runtime.reason, null);
});

test('expandedGmailThreads never leaks into rule or assistant runtime, and overflowCount > 0 adds search_threads hint', async (t) => {
  let round = 1;
  let baseNow = 0;
  const env = fixture(t, { gateway({ toolName, args }) {
    const t0 = baseNow || env.clock.now;
    if (toolName === 'search_threads') {
      if (round === 1) {
        const busySummary = Array.from({ length: 5 }, (_, idx) => message(`busy-m${idx + 1}`, t0 + idx, { subject: 'Busy' }));
        const singleThreads = Array.from({ length: 21 }, (_, idx) => thread(`single-${idx + 1}`, [
          message(`single-m${idx + 1}`, t0 + 100 + idx, { subject: `Topic ${idx + 1}` }),
        ]));
        return reply('threads', [thread('thread-busy', busySummary, { messageCount: 6 }), ...singleThreads]);
      }
      return reply('threads', [thread('round-2-thread', [message('round-2-m1', t0 + 500, { subject: 'Follow up' })])]);
    }
    if (toolName === 'get_thread' && args.threadId === 'thread-busy') {
      const busyFull = Array.from({ length: 6 }, (_, idx) => message(`busy-m${idx + 1}`, t0 + idx, { subject: 'Busy' }));
      return { structuredContent: { id: 'thread-busy', messages: busyFull } };
    }
    throw new Error(`Unexpected tool: ${toolName}`);
  } });
  const { rules, store, clock, db } = env;
  baseNow = clock.now;
  await env.save({ subjectContains: 'NoMatch' });
  await rules.assistantManage('save', { ...TARGET, accounts: [ADA.email], calendarEnabled: false });

  await rules.tick();
  assert.ok(store.getGoogleAccountPollState(ADA.id).checkStatus.expandedGmailThreads['thread-busy']);
  const ruleRuntime1 = (await rules.manage('list')).items[0].runtime;
  const assistantRuntime1 = (await rules.assistantManage('get')).runtime;
  assert.equal(Object.hasOwn(ruleRuntime1, 'expandedGmailThreads'), false);
  assert.equal(Object.hasOwn(assistantRuntime1, 'expandedGmailThreads'), false);

  await env.reopen();
  const ruleRuntime2 = (await env.rules.manage('list')).items[0].runtime;
  const assistantRuntime2 = (await env.rules.assistantManage('get')).runtime;
  assert.equal(Object.hasOwn(ruleRuntime2, 'expandedGmailThreads'), false);
  assert.equal(Object.hasOwn(assistantRuntime2, 'expandedGmailThreads'), false);

  const [batch1] = db.prepare('SELECT payload_json, instruction FROM google_assistant_events ORDER BY received_at, rowid').all();
  const payload1 = JSON.parse(batch1.payload_json);
  assert.equal(payload1.threadCount, 20);
  assert.equal(payload1.overflowCount, 2);
  assert.ok(batch1.instruction.includes('本批仅摘要最新 20 个会话，另有 2 个未读会话超出单批上限，可按需调用 gmail__search_threads 查看。'));

  round = 2;
  clock.now += 30 * MINUTE;
  await env.rules.tick();
  const batches = db.prepare('SELECT payload_json, instruction FROM google_assistant_events ORDER BY received_at, rowid').all();
  assert.equal(batches.length, 2);
  const payload2 = JSON.parse(batches[1].payload_json);
  assert.equal(payload2.threadCount, 1);
  assert.equal(payload2.overflowCount, 0);
  assert.equal(batches[1].instruction.includes('超出单批上限'), false);
  assert.equal(batches[1].instruction.includes('gmail__search_threads'), false);
});

test('Calendar delayed timer performs a single get_event recheck, suppresses invalid changes, and marks unverified on 429 or errors', async (t) => {
  let startMs = 0;
  const env = fixture(t, { gateway({ toolName, args }) {
    if (toolName === 'search_threads') return reply('threads', []);
    if (toolName === 'list_events') {
      return reply('events', [
        meeting('ev-ok', startMs),
        meeting('ev-cancelled', startMs),
        meeting('ev-declined', startMs),
        meeting('ev-rescheduled', startMs),
        meeting('ev-allday', startMs),
        meeting('ev-429', startMs),
        meeting('ev-500', startMs),
        meeting('ev-reconnect', startMs),
      ]);
    }
    if (toolName === 'get_event') {
      assert.equal(args.calendarId, 'primary');
      switch (args.eventId) {
        case 'ev-ok': return { structuredContent: { event: meeting('ev-ok', startMs, { status: 'confirmed' }) } };
        case 'ev-cancelled': return { structuredContent: meeting('ev-cancelled', startMs, { status: 'cancelled' }) };
        case 'ev-declined': return { structuredContent: meeting('ev-declined', startMs, { attendees: [{ self: true, responseStatus: 'declined' }] }) };
        case 'ev-rescheduled': return { structuredContent: meeting('ev-rescheduled', startMs + 5 * MINUTE) };
        case 'ev-allday': return { structuredContent: { id: 'ev-allday', start: { date: '2027-01-01' } } };
        case 'ev-429': throw new GoogleMcpError('GOOGLE_RATE_LIMITED', 'rate limited', { status: 429 });
        case 'ev-500': throw new Error('upstream timeout');
        case 'ev-reconnect': throw Object.assign(new Error('reconnect required'), { code: 'GOOGLE_RECONNECT_REQUIRED' });
        default: throw new Error(`Unexpected eventId: ${args.eventId}`);
      }
    }
    throw new Error(`Unexpected tool: ${toolName}`);
  } });
  const { rules, clock, calls, timers, db } = env;
  await env.save({ source: 'calendar', minutesBefore: 10, instruction: 'Remind me about this meeting' });
  await rules.assistantManage('save', {
    ...TARGET, accounts: [ADA.email], calendarEnabled: true, calendarLeadMinutes: 10,
  });

  startMs = clock.now + 20 * MINUTE;
  await rules.tick();
  assert.equal(timers.size, 16);
  assert.equal(calls.filter(call => call.toolName === 'get_event').length, 0);

  clock.now += 10 * MINUTE;
  const scheduled = [...timers.values()];
  timers.clear();
  for (const timer of scheduled) {
    await timer.fn();
  }

  const rechecks = calls.filter(call => call.toolName === 'get_event');
  assert.equal(rechecks.length, 16);
  assert.equal(rechecks.filter(call => call.args.eventId === 'ev-429').length, 2);
  assert.equal(rechecks.filter(call => call.args.eventId === 'ev-500').length, 2);

  const ruleRows = db.prepare('SELECT payload_json, instruction FROM google_rule_events ORDER BY event_key').all();
  const ruleEvents = Object.fromEntries(ruleRows.map(row => {
    const payload = JSON.parse(row.payload_json);
    return [payload.eventId, { payload, instruction: row.instruction }];
  }));
  assert.deepEqual(Object.keys(ruleEvents).sort(), ['ev-429', 'ev-500', 'ev-ok']);
  assert.equal(Object.hasOwn(ruleEvents['ev-ok'].payload, 'unverified'), false);
  assert.equal(ruleEvents['ev-ok'].instruction, 'Remind me about this meeting');
  assert.equal(ruleEvents['ev-429'].payload.unverified, true);
  assert.ok(ruleEvents['ev-429'].instruction.includes('[注意：会前状态复核未完成（unverified: true），请先调用 calendar__get_event 核实该日程未取消、未拒绝且开始时间未变后再提醒。]'));
  assert.equal(ruleEvents['ev-500'].payload.unverified, true);
  assert.ok(ruleEvents['ev-500'].instruction.includes('calendar__get_event'));

  const assistantRows = db.prepare("SELECT payload_json, instruction FROM google_assistant_events WHERE source = 'calendar' ORDER BY event_key").all();
  const assistantEvents = Object.fromEntries(assistantRows.map(row => {
    const payload = JSON.parse(row.payload_json);
    return [payload.eventId, { payload, instruction: row.instruction }];
  }));
  assert.deepEqual(Object.keys(assistantEvents).sort(), ['ev-429', 'ev-500', 'ev-ok']);
  assert.equal(Object.hasOwn(assistantEvents['ev-ok'].payload, 'unverified'), false);
  assert.equal(assistantEvents['ev-ok'].instruction.includes('unverified: true'), false);
  assert.equal(assistantEvents['ev-429'].payload.unverified, true);
  assert.ok(assistantEvents['ev-429'].instruction.includes('会前状态复核未完成（unverified: true），提醒前必须先调用 calendar__get_event 核实日程未取消、未拒绝且开始时间未变。'));
  assert.equal(assistantEvents['ev-500'].payload.unverified, true);
});

test('per-account grant.listeningSinceMs filters Gmail rules, assistant, and zero-lead Calendar admission and fire checks', async (t) => {
  const adaEntry = { ...ADA };
  const bobEntry = { ...BOB };
  let t0 = 0;
  let tReconnect = 0;
  let futureStartMs = 0;
  const env = fixture(t, {
    entries: [adaEntry, bobEntry],
    gateway({ account, toolName, args }) {
      if (toolName === 'search_threads') {
        if (account === ADA.email) {
          return reply('threads', [
            thread('ada-t-old', [message('ada-old', tReconnect - 1, { subject: 'Alert' })]),
            thread('ada-t-new', [message('ada-new', tReconnect, { subject: 'Alert' })]),
          ]);
        }
        return reply('threads', [
          thread('bob-t-mid', [message('bob-mid', t0 + 2 * MINUTE, { subject: 'Alert' })]),
        ]);
      }
      if (toolName === 'list_events') {
        if (account === ADA.email) {
          return reply('events', [
            meeting('cal-before-reconnect', tReconnect - 1_000),
            meeting('cal-at-reconnect', tReconnect),
            meeting('cal-future', futureStartMs),
          ]);
        }
        return reply('events', []);
      }
      if (toolName === 'get_event') {
        return { structuredContent: meeting(args.eventId, futureStartMs) };
      }
      throw new Error(`Unexpected tool: ${toolName}`);
    },
  });
  const { rules, clock, calls, timers, db } = env;
  t0 = clock.now;
  await env.save({ account: ADA.email, source: 'gmail', subjectContains: 'Alert' });
  await env.save({ account: BOB.email, source: 'gmail', subjectContains: 'Alert' });
  await env.save({ account: ADA.email, source: 'calendar', minutesBefore: 0 });
  await rules.assistantManage('save', {
    ...TARGET, accounts: [ADA.email, BOB.email], calendarEnabled: true, calendarLeadMinutes: 0,
  });

  tReconnect = t0 + 5 * MINUTE;
  adaEntry.listeningSinceMs = tReconnect;
  futureStartMs = tReconnect + 2 * MINUTE;
  clock.now = tReconnect + 30_000;

  await rules.tick();

  const gmailRuleMsgIds = db.prepare("SELECT payload_json FROM google_rule_events WHERE source = 'gmail'")
    .all().map(row => JSON.parse(row.payload_json).messageId).sort();
  assert.deepEqual(gmailRuleMsgIds, ['ada-new', 'bob-mid']);

  const assistantGmail = Object.fromEntries(
    db.prepare("SELECT account, payload_json FROM google_assistant_events WHERE source = 'gmail'")
      .all().map(row => [row.account, JSON.parse(row.payload_json).threads.map(item => item.latestMessageId)]),
  );
  assert.deepEqual(assistantGmail, {
    [ADA.email]: ['ada-new'],
    [BOB.email]: ['bob-mid'],
  });

  const calRuleIds = () => db.prepare("SELECT payload_json FROM google_rule_events WHERE source = 'calendar'")
    .all().map(row => JSON.parse(row.payload_json).eventId);
  const calAssistantIds = () => db.prepare("SELECT payload_json FROM google_assistant_events WHERE source = 'calendar'")
    .all().map(row => JSON.parse(row.payload_json).eventId);
  assert.deepEqual(calRuleIds(), ['cal-at-reconnect']);
  assert.deepEqual(calAssistantIds(), ['cal-at-reconnect']);
  assert.equal(timers.size, 2);

  adaEntry.listeningSinceMs = futureStartMs + 1_000;
  clock.now = futureStartMs;
  const scheduled = [...timers.values()];
  timers.clear();
  for (const timer of scheduled) {
    await timer.fn();
  }
  assert.equal(calls.filter(call => call.toolName === 'get_event').length, 0);
  assert.deepEqual(calRuleIds(), ['cal-at-reconnect']);
  assert.deepEqual(calAssistantIds(), ['cal-at-reconnect']);
});
