import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GOOGLE_ASSISTANT_POLL_VALUE, GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE } from '../../center-contract/google-workspace.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { GOOGLE_ACCOUNTS_CREDENTIAL_ID, openGoogleAccounts } from '../../center-server/google-workspace/accounts.js';
import { createGoogleWorkspaceMcpAdapter } from '../../center-server/google-workspace/mcp-server.js';
import { openGoogleRules } from '../../center-server/google-workspace/rules.js';

const TARGET = { deviceId: 'dev-1', botId: 'assistant-bot' };
const ADA = 'ada@example.test';
const BOB = 'bob@example.test';
const OTHER = 'unwatched@example.test';
const HALF_HOUR = 30 * 60_000;
const iso = ms => new Date(ms).toISOString();

function fakeIdToken(clientId, nowMs, { sub, email }) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const nowSec = Math.floor(nowMs / 1000);
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iss: 'https://accounts.google.com',
    aud: clientId,
    azp: clientId,
    exp: nowSec + 3600,
    iat: nowSec,
    sub,
    email,
    email_verified: true,
  })}.test-signature`;
}

function fixture(t, { seed = true, fetchHandler } = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-google-assistant-'));
  const filename = join(dataRoot, 'center.sqlite');
  const encryptionKey = Buffer.alloc(32, 3);
  const env = { now: Date.now(), threads: [], reads: [], notifications: [], revoked: [] };
  function fetchImpl(url, init) {
    const { body, headers } = init;
    if (url === 'https://oauth2.googleapis.com/revoke') {
      env.revoked.push(new URLSearchParams(body).get('token'));
      return Response.json({});
    }
    if (fetchHandler) {
      const handled = fetchHandler(url, init, env);
      if (handled !== undefined) return handled;
    }
    const request = JSON.parse(body);
    env.reads.push({ url, request, token: headers.Authorization });
    return Response.json({ jsonrpc: '2.0', id: request.id, result: { structuredContent: { threads: env.threads } } });
  }
  function open() {
    const store = openCenterStore({ dataRoot, encryptionKey });
    const now = () => env.now;
    const accounts = openGoogleAccounts({ store, publicUrl: 'https://center.example.test', now, fetchImpl });
    const gateway = createGoogleWorkspaceMcpAdapter({ accounts, fetchImpl, now });
    const rules = openGoogleRules({ store, accounts, gateway, now, notify: deviceId => env.notifications.push(deviceId) });
    accounts.setOnPurgeGrant(grant => {
      gateway.cancelChallengesForAccount(grant.sub, grant.email);
      gateway.evictProductCatalog();
      rules.purgeAccountData(grant);
    });
    accounts.setOnReconnectRequired(grant => {
      gateway.cancelChallengesForAccount(grant.sub, grant.email);
      gateway.evictProductCatalog();
      rules.clearAccountRuntime(grant);
    });
    accounts.setOnAccountConnected(info => {
      rules.onAccountChanged(info.email);
    });
    Object.assign(env, { store, accounts, gateway, rules });
  }
  async function close() {
    await env.rules.close();
    await env.gateway.close();
    env.accounts.close();
    env.store.close();
  }
  open();
  env.store.replaceDeviceBots(TARGET.deviceId, [{ ...TARGET, name: 'Assistant', isPrimary: true }]);
  if (seed) {
    const accounts = Object.fromEntries([['sub-ada', ADA], ['sub-other', OTHER]].map(([sub, email]) => [sub, {
      id: sub, sub, email, grantId: `grant-${sub}`, status: 'connected',
      grantedScopes: ['https://www.googleapis.com/auth/gmail.modify'],
      accessToken: `access-${sub}`, refreshToken: `refresh-${sub}`, expiresAt: env.now + 24 * 60 * 60_000,
    }]));
    env.store.putCredential(GOOGLE_ACCOUNTS_CREDENTIAL_ID, {
      expectedRevision: null, value: JSON.stringify({ version: 1, accounts }),
    });
  }
  env.db = new DatabaseSync(filename);
  env.reopen = async () => { await close(); open(); };
  env.enable = () => env.rules.assistantManage('save', { ...TARGET, mode: 'dedicated', accounts: [ADA], calendarEnabled: false });
  t.after(async () => {
    await close();
    env.db.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  return env;
}

test('the assistant shares the natural 30-minute Gmail poll, immediately dispatches folded IDs and gives nothing to legacy Hosts', async (t) => {
  const env = fixture(t);
  const { rules, store, db, reads, notifications } = env;
  const listeningSince = env.now;
  await env.enable();
  const { rule } = await rules.manage('save', {
    ...TARGET, source: 'gmail', account: ADA, instruction: 'Check support', subjectContains: 'support',
  });
  await rules.tick();
  assert.equal(reads.length, 1);
  assert.deepEqual((await rules.assistantManage('events')).items, []);
  assert.deepEqual(notifications, []);

  const mail = (id, dateMs, fields = {}) => ({ id, dateMs, body: 'private body', snippet: 'private snippet', ...fields });
  env.threads = [
    { id: 'thread-a', messages: [
      mail('m-1', listeningSince + 1000, { subject: 'support private subject' }),
      mail('m-2', listeningSince + 2000),
      mail('m-old', listeningSince - 1),
    ] },
    { id: 'thread-b', messages: [mail('m-3', listeningSince + 1500, { labelIds: ['CATEGORY_PROMOTIONS', 'STARRED'] })] },
    { id: 'thread-noise', messages: [mail('m-noise', listeningSince + 2500, { labelIds: ['CATEGORY_PROMOTIONS'] })] },
  ];
  env.now += HALF_HOUR - 1;
  await rules.tick();
  assert.equal(reads.length, 1);
  assert.deepEqual((await rules.assistantManage('events')).items, []);
  env.now += 1;
  await rules.tick();
  assert.equal(reads.length, 2, 'assistant and static rule share the same search');
  assert.ok(reads.every(({ url, request, token }) => url === 'https://gmailmcp.googleapis.com/mcp/v1self'
    && request.method === 'tools/call' && request.params.name === 'search_threads' && token === 'Bearer access-sub-ada'));
  assert.deepEqual(notifications, [TARGET.deviceId, TARGET.deviceId]);

  const [batch] = db.prepare('SELECT payload_json, received_at FROM google_assistant_events').all();
  const payload = JSON.parse(batch.payload_json);
  assert.deepEqual(payload, {
    kind: 'google_assistant_batch', source: 'gmail', event: 'new_email_batch', account: ADA,
    ruleName: `邮件与日程管家 · ${ADA}`, occurredAt: iso(listeningSince + 2000),
    threads: [
      { threadId: 'thread-a', latestMessageId: 'm-2', latestAt: listeningSince + 2000, messageCount: 2 },
      { threadId: 'thread-b', latestMessageId: 'm-3', latestAt: listeningSince + 1500, messageCount: 1 },
    ],
    threadCount: 2, overflowCount: 0,
  });
  assert.equal(batch.received_at, iso(env.now));
  assert.doesNotMatch(JSON.stringify(store.getGoogleAccountPollState('sub-ada')), /assistantBucket|digestTimes|batchWindowMinutes|hindsightPrivateMemory/);

  const webhookData = { trustedSource: GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE, dataBoundary: 'google-workspace' };
  const route = store.createWebhookRoute({ ...TARGET, name: 'Unrelated', instruction: 'Handle ordinary webhook', enabled: true }, 'test-token');
  const webhook = store.acceptWebhookEvent(route.id, 'test-token', 'external-event', JSON.stringify(webhookData)).event;
  const legacy = store.pollWebhookEvents(TARGET.deviceId, null, env.now).items;
  assert.deepEqual(legacy.map(item => item.routeId).sort(), [route.id, rule.id].sort());
  assert.deepEqual(legacy.find(item => item.id === webhook.id).payload, webhookData);
  assert.equal(Object.hasOwn(legacy.find(item => item.id === webhook.id), 'trustedSource'), false);
  const updated = store.pollWebhookEvents(TARGET.deviceId, null, env.now, { googleAssistant: GOOGLE_ASSISTANT_POLL_VALUE }).items;
  const [delivery] = updated.filter(item => item.trustedSource === GOOGLE_WORKSPACE_ASSISTANT_SOURCE_TYPE);
  assert.equal(delivery.dataBoundary, 'google-workspace');
  assert.deepEqual(delivery.payload, payload);
  const { items: [receipt] } = await rules.assistantManage('events');
  assert.equal(receipt.id, delivery.id);
  assert.equal(Object.hasOwn(receipt, 'payload'), false);

  env.now += HALF_HOUR;
  await rules.tick();
  assert.equal(reads.length, 3);
  assert.equal((await rules.assistantManage('events')).items.length, 1, 'already seen messages do not produce another batch');
});

test('startup discards old bucket state and assistant settings without disabling the binding', async (t) => {
  const env = fixture(t);
  const { assistant: before } = await env.enable();
  const { db } = env;
  db.prepare('UPDATE google_proactive_assistant SET config_json = ? WHERE id = 1').run(JSON.stringify({
    calendarEnabled: false, calendarLeadMinutes: 0, batchWindowMinutes: 45,
    digestTimes: ['09:00'], hindsightPrivateMemory: true,
  }));
  db.exec(`CREATE TABLE IF NOT EXISTS google_trigger_state (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    state_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  db.prepare('INSERT INTO google_trigger_state (id, state_json, updated_at) VALUES (1, ?, ?)')
    .run(JSON.stringify({ assistantBucket: { [ADA]: { threads: {} } } }), iso(env.now));
  await env.reopen();
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'google_trigger_state'").get(), undefined);
  assert.deepEqual(JSON.parse(db.prepare('SELECT config_json FROM google_proactive_assistant WHERE id = 1').get().config_json), {
    calendarEnabled: false, calendarLeadMinutes: 0,
  });
  const { assistant } = await env.rules.assistantManage('get');
  assert.equal(assistant.enabled, true);
  assert.equal(assistant.revision, before.revision + 1);
  assert.deepEqual(assistant.accounts, [ADA]);
  assert.doesNotMatch(JSON.stringify(assistant), /assistantBucket|batchWindowMinutes|digestTimes|hindsightPrivateMemory/);
});

test('purging the last watched grant removes the assistant queue and disables it without widening to other grants', async (t) => {
  const env = fixture(t);
  const { rules, store, accounts, reads, revoked } = env;
  const { assistant: before } = await env.enable();
  env.threads = [{ id: 'thread-test', messages: [{ id: 'm-1', dateMs: env.now }] }];
  await rules.tick();
  assert.equal((await rules.assistantManage('events')).items.length, 1);
  assert.equal(reads.length, 1);

  assert.equal((await accounts.manage('remove', { account: ADA }, 'owner')).revoked, true);
  assert.deepEqual(revoked, ['refresh-sub-ada']);
  assert.ok(accounts.getGrantBySub('sub-other'));
  const binding = store.getGoogleAssistant();
  assert.equal(binding.enabled, false);
  assert.deepEqual(binding.accounts, []);
  assert.equal(binding.listeningSince, null);
  assert.equal(binding.revision, before.revision + 1);
  assert.deepEqual((await rules.assistantManage('events')).items, []);
  await assert.rejects(rules.assistantManage('save', { enabled: true }), { code: 'INVALID_ARGUMENT' });
  env.now += HALF_HOUR;
  await rules.tick();
  assert.equal(reads.length, 1, 'no polling is sent to the unrelated connected account');
});

test('invalid_grant pauses only the affected account, cancels pending events without revoking, and reconnect restores per-account listeningSince without swallowing sibling mail', async (t) => {
  const CLIENT_ID = 'assistant-test-web.apps.googleusercontent.com';
  const CLIENT_SECRET = 'GOCSPX-assistant-test-secret';
  const OWNER = 'owner-1';
  const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';

  const threadsByToken = new Map();
  const refreshTokens = [];
  let nextAuthExchange = null;
  let tokenSeq = 0;

  const env = fixture(t, {
    seed: false,
    fetchHandler(url, init, state) {
      if (url === 'https://oauth2.googleapis.com/token') {
        const form = new URLSearchParams(init.body);
        const grantType = form.get('grant_type');
        if (grantType === 'authorization_code') {
          assert.ok(nextAuthExchange, 'unexpected authorization_code exchange');
          const { sub, email, expiresIn = 3600 } = nextAuthExchange;
          tokenSeq += 1;
          return Response.json({
            access_token: `access-${sub}-${tokenSeq}`,
            refresh_token: `refresh-${sub}-${tokenSeq}`,
            expires_in: expiresIn,
            scope: `openid email ${GMAIL_SCOPE}`,
            id_token: fakeIdToken(CLIENT_ID, state.now, { sub, email }),
          });
        }
        assert.equal(grantType, 'refresh_token');
        refreshTokens.push(form.get('refresh_token'));
        return Response.json(
          { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
          { status: 400 },
        );
      }
      const request = JSON.parse(init.body);
      if (request.method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id: request.id, result: { tools: [] } });
      }
      state.reads.push({ url, request, token: init.headers.Authorization });
      const threads = threadsByToken.get(init.headers.Authorization) ?? [];
      return Response.json({ jsonrpc: '2.0', id: request.id, result: { structuredContent: { threads } } });
    },
  });

  const { accounts, rules, store, db } = env;
  const connectAccount = async ({ sub, email, accountArg, expiresIn = 3600 }) => {
    nextAuthExchange = { sub, email, expiresIn };
    const started = await accounts.manage('authorize', {
      choices: ['gmail'],
      ...(accountArg ? { account: accountArg } : {}),
    }, OWNER);
    const state = new URL(started.authorizationUrl).searchParams.get('state');
    const result = await accounts.callback({ state, code: `code-${sub}-${tokenSeq + 1}` });
    assert.equal(result.ok, true, result.error);
    return result;
  };

  // Configure OAuth client and connect ADA (sub-ada) + BOB (sub-other), both with Gmail scope.
  await accounts.manage('configure', { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }, OWNER);
  await connectAccount({ sub: 'sub-ada', email: ADA, expiresIn: 3600 });
  await connectAccount({ sub: 'sub-other', email: BOB, expiresIn: 24 * 60 * 60 });

  const t0 = env.now;
  await rules.assistantManage('save', { ...TARGET, mode: 'dedicated', accounts: [ADA, BOB], calendarEnabled: false });
  const initialAssistant = store.getGoogleAssistant();
  assert.equal(initialAssistant.enabled, true);
  assert.deepEqual(initialAssistant.accounts, [ADA, BOB]);
  assert.equal(initialAssistant.listeningSinceMs, t0);

  const { rule } = await rules.manage('save', {
    ...TARGET, source: 'gmail', account: ADA, instruction: 'Check alert mail', subjectContains: 'alert',
  });
  assert.equal(rule.enabled, true);
  assert.equal(rule.listeningSince, iso(t0));

  // Seed both a running event and a pending event for ADA in google_rule_events and google_assistant_events.
  const seededRunningRule = store.enqueueGoogleRuleEvent({
    ruleId: rule.id,
    ruleName: rule.name,
    deviceId: TARGET.deviceId,
    botId: TARGET.botId,
    account: ADA,
    source: 'gmail',
    eventKey: `gmail:${ADA}:seed-running`,
    instruction: rule.instruction,
    payloadJson: JSON.stringify({ kind: 'google_rule_event', messageId: 'seed-running', threadId: 't-seed-r' }),
    occurredAt: t0,
    expiresAt: iso(t0 + 24 * 60 * 60_000),
    nowMs: t0,
  }).event;
  const seededRunningAssistant = store.enqueueGoogleAssistantEvent({
    deviceId: TARGET.deviceId,
    botId: TARGET.botId,
    account: ADA,
    source: 'gmail',
    routeName: `邮件与日程管家 · ${ADA}`,
    eventKey: `gassist:gmail:${ADA}:seed-running`,
    instruction: 'Seeded running assistant event',
    payloadJson: JSON.stringify({ kind: 'google_assistant_batch', source: 'gmail', account: ADA, threads: [] }),
    occurredAt: t0,
    expiresAt: iso(t0 + 24 * 60 * 60_000),
    nowMs: t0,
  }).event;
  const polled = store.pollWebhookEvents(TARGET.deviceId, null, t0, { googleAssistant: GOOGLE_ASSISTANT_POLL_VALUE }).items;
  assert.deepEqual(polled.map(item => item.id).sort(), [seededRunningRule.id, seededRunningAssistant.id].sort());
  store.reportWebhookEvent(TARGET.deviceId, seededRunningRule.id, { status: 'running' }, t0);
  store.reportWebhookEvent(TARGET.deviceId, seededRunningAssistant.id, { status: 'running' }, t0);

  const seededPendingRule = store.enqueueGoogleRuleEvent({
    ruleId: rule.id,
    ruleName: rule.name,
    deviceId: TARGET.deviceId,
    botId: TARGET.botId,
    account: ADA,
    source: 'gmail',
    eventKey: `gmail:${ADA}:seed-pending`,
    instruction: rule.instruction,
    payloadJson: JSON.stringify({ kind: 'google_rule_event', messageId: 'seed-pending', threadId: 't-seed-p' }),
    occurredAt: t0,
    expiresAt: iso(t0 + 24 * 60 * 60_000),
    nowMs: t0,
  }).event;
  const seededPendingAssistant = store.enqueueGoogleAssistantEvent({
    deviceId: TARGET.deviceId,
    botId: TARGET.botId,
    account: ADA,
    source: 'gmail',
    routeName: `邮件与日程管家 · ${ADA}`,
    eventKey: `gassist:gmail:${ADA}:seed-pending`,
    instruction: 'Seeded pending assistant event',
    payloadJson: JSON.stringify({ kind: 'google_assistant_batch', source: 'gmail', account: ADA, threads: [] }),
    occurredAt: t0,
    expiresAt: iso(t0 + 24 * 60 * 60_000),
    nowMs: t0,
  }).event;

  // Expire ADA's access token (while BOB's 24h token remains fresh) so polling triggers refresh_token -> 400 invalid_grant.
  const tInvalid = t0 + 60 * 60_000;
  env.now = tInvalid;
  await rules.tick();

  assert.deepEqual(refreshTokens, ['refresh-sub-ada-1']);
  assert.deepEqual(env.revoked, [], 'invalid_grant must not call remote /revoke');

  const statusAfterInvalidGrant = accounts.status().accounts;
  assert.equal(statusAfterInvalidGrant.find(a => a.email === ADA)?.status, 'reconnect');
  assert.equal(statusAfterInvalidGrant.find(a => a.email === BOB)?.status, 'connected');

  const rulesAfterInvalidGrant = (await rules.manage('list')).items;
  assert.equal(rulesAfterInvalidGrant.length, 1);
  assert.equal(rulesAfterInvalidGrant[0].id, rule.id);
  assert.equal(rulesAfterInvalidGrant[0].enabled, true);
  assert.equal(rulesAfterInvalidGrant[0].runtime.status, 'paused_account_reconnect');

  const assistantAfterInvalidGrant = store.getGoogleAssistant();
  assert.equal(assistantAfterInvalidGrant.enabled, true);
  assert.deepEqual(assistantAfterInvalidGrant.accounts, [ADA, BOB]);
  assert.equal(assistantAfterInvalidGrant.listeningSinceMs, t0);

  // Pending rule & assistant events for ADA became cancelled; already-running events were NOT cancelled.
  const ruleEventsMap = new Map(
    db.prepare('SELECT id, status, error_json FROM google_rule_events').all().map(row => [row.id, row]),
  );
  assert.equal(ruleEventsMap.get(seededPendingRule.id)?.status, 'cancelled');
  assert.equal(JSON.parse(ruleEventsMap.get(seededPendingRule.id).error_json).code, 'GOOGLE_RECONNECT_REQUIRED');
  assert.equal(ruleEventsMap.get(seededRunningRule.id)?.status, 'running');

  const assistantEventsMap = new Map(
    db.prepare('SELECT id, status, error_json FROM google_assistant_events').all().map(row => [row.id, row]),
  );
  assert.equal(assistantEventsMap.get(seededPendingAssistant.id)?.status, 'cancelled');
  assert.equal(JSON.parse(assistantEventsMap.get(seededPendingAssistant.id).error_json).code, 'GOOGLE_RECONNECT_REQUIRED');
  assert.equal(assistantEventsMap.get(seededRunningAssistant.id)?.status, 'running');

  // While ADA is in reconnect, BOB receives a mail at tBob and ADA receives an offline mail at tAdaMissed.
  // Run a poll tick while ADA is in reconnect so ADA also gets a scheduled nextCheckMs that reconnect must clear.
  const tBob = tInvalid + 5_000;
  const tAdaMissed = tInvalid + 6_000;
  env.now = tBob;
  await rules.tick();
  assert.equal((await rules.manage('list')).items[0].runtime.status, 'paused_account_reconnect');

  // Advance clock to tReconnect (> tBob, > tAdaMissed) and reconnect ADA via OAuth callback.
  const tReconnect = tInvalid + 10_000;
  env.now = tReconnect;
  const reconnected = await connectAccount({ sub: 'sub-ada', email: ADA, accountArg: ADA, expiresIn: 3600 });
  assert.equal(reconnected.phase, 'connected');

  assert.equal(accounts.status().accounts.find(a => a.email === ADA)?.status, 'connected');
  assert.equal(accounts.getGrantBySub('sub-ada')?.listeningSinceMs, tReconnect);
  assert.equal(store.getGoogleAssistant().listeningSinceMs, t0, 'proactive assistant listeningSinceMs must not bump on single-account reconnect');
  const [ruleAfterReconnect] = (await rules.manage('list')).items;
  assert.equal(ruleAfterReconnect.listeningSince, iso(tReconnect));

  // Populate mailbox threads:
  // - ADA has tAdaMissed (< tReconnect) and tAdaNew (>= tReconnect), both matching ADA's rule & assistant.
  // - BOB has tBob (< tReconnect, >= assistant.listeningSinceMs).
  const tAdaNew = tReconnect + 1_000;
  threadsByToken.set('Bearer access-sub-ada-3', [
    {
      id: 'thread-ada-missed',
      messages: [{ id: 'm-ada-missed', dateMs: tAdaMissed, subject: 'alert while reconnecting' }],
    },
    {
      id: 'thread-ada-new',
      messages: [{ id: 'm-ada-new', dateMs: tAdaNew, subject: 'alert after reconnect' }],
    },
  ]);
  threadsByToken.set('Bearer access-sub-other-2', [
    {
      id: 'thread-bob-1',
      messages: [{ id: 'm-bob-1', dateMs: tBob, subject: 'Bob update during Ada reconnect' }],
    },
  ]);

  // First tick at tAdaNew: setOnAccountConnected -> rules.onAccountChanged(ADA) lets ADA poll immediately without waiting 30 min.
  env.now = tAdaNew;
  await rules.tick();
  assert.equal((await rules.manage('list')).items[0].runtime.status, 'running');

  // Second tick at tInvalid + HALF_HOUR: BOB's 30-minute poll window opens and delivers tBob.
  env.now = tInvalid + HALF_HOUR;
  await rules.tick();

  // ADA's rule receives ONLY m-ada-new (m-ada-missed is ignored).
  const newRuleEvents = db.prepare('SELECT id, event_key, status, payload_json FROM google_rule_events WHERE id NOT IN (?, ?)')
    .all(seededRunningRule.id, seededPendingRule.id);
  assert.equal(newRuleEvents.length, 1);
  assert.equal(newRuleEvents[0].event_key, `gmail:${ADA}:m-ada-new`);
  assert.equal(newRuleEvents[0].status, 'pending');
  assert.equal(JSON.parse(newRuleEvents[0].payload_json).messageId, 'm-ada-new');

  // Proactive assistant delivers BOB's mail at tBob (not swallowed by ADA's reconnect)
  // AND ADA's mail at tAdaNew (ignoring m-ada-missed).
  const newAssistantEvents = db.prepare('SELECT account, status, payload_json FROM google_assistant_events WHERE id NOT IN (?, ?)')
    .all(seededRunningAssistant.id, seededPendingAssistant.id);
  const byAccount = new Map(newAssistantEvents.map(row => [row.account, { status: row.status, payload: JSON.parse(row.payload_json) }]));
  assert.deepEqual([...byAccount.keys()].sort(), [ADA, BOB]);

  const bobDelivery = byAccount.get(BOB);
  assert.equal(bobDelivery.status, 'pending');
  assert.deepEqual(bobDelivery.payload.threads, [
    { threadId: 'thread-bob-1', latestMessageId: 'm-bob-1', latestAt: tBob, messageCount: 1 },
  ]);

  const adaDelivery = byAccount.get(ADA);
  assert.equal(adaDelivery.status, 'pending');
  assert.deepEqual(adaDelivery.payload.threads, [
    { threadId: 'thread-ada-new', latestMessageId: 'm-ada-new', latestAt: tAdaNew, messageCount: 1 },
  ]);

  assert.deepEqual(refreshTokens, ['refresh-sub-ada-1']);
  assert.deepEqual(env.revoked, []);
});
