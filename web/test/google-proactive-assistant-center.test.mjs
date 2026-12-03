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
const OTHER = 'unwatched@example.test';
const HALF_HOUR = 30 * 60_000;
const iso = ms => new Date(ms).toISOString();

function fixture(t) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-google-assistant-'));
  const filename = join(dataRoot, 'center.sqlite');
  const encryptionKey = Buffer.alloc(32, 3);
  const env = { now: Date.now(), threads: [], reads: [], notifications: [], revoked: [] };
  function fetchImpl(url, { body, headers }) {
    if (url === 'https://oauth2.googleapis.com/revoke') {
      env.revoked.push(new URLSearchParams(body).get('token'));
      return Response.json({});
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
  const accounts = Object.fromEntries([['sub-ada', ADA], ['sub-other', OTHER]].map(([sub, email]) => [sub, {
    id: sub, sub, email, grantId: `grant-${sub}`, status: 'connected',
    grantedScopes: ['https://www.googleapis.com/auth/gmail.modify'],
    accessToken: `access-${sub}`, refreshToken: `refresh-${sub}`, expiresAt: env.now + 24 * 60 * 60_000,
  }]));
  env.store.putCredential(GOOGLE_ACCOUNTS_CREDENTIAL_ID, {
    expectedRevision: null, value: JSON.stringify({ version: 1, accounts }),
  });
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
