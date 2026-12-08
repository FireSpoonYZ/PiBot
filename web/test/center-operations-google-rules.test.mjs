import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GOOGLE_APPROVAL_ACTION } from '../../center-contract/google-workspace.js';
import { operationScopes } from '../../center-contract/operations/index.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { registerGoogleWorkspaceRoutes } from '../../center-server/google-workspace/routes.js';
import { openGoogleRules } from '../../center-server/google-workspace/rules.js';
import { registerMcp } from '../../center-server/mcp/server.js';
import { openOperations } from '../../center-server/operations/index.js';
import { invokeOwnerAction, retainOwnerAction } from '../../center-server/operations/owner-actions.js';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const PUBLIC_URL = 'https://center.example.test';
const TARGET = { deviceId: 'dev-1', botId: 'bot-main' };
const OTHER = { deviceId: 'dev-1', botId: 'bot-other' };
const BOT = { kind: 'bot', ...TARGET };
const ACCOUNT = 'ada@example.test';
const RULE = { source: 'gmail', account: ACCOUNT, instruction: 'Summarize matching mail' };
const READ = 'pibot:automation:read';
const WRITE = 'pibot:automation:write';
const oauth = (scopes, botTargets = [TARGET]) => ({ kind: 'oauth', clientId: 'automation-client', scopes, botTargets });

function fixture(t) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-google-ops-'));
  const store = openCenterStore({ dataRoot, encryptionKey: Buffer.alloc(32, 7) });
  store.replaceDeviceBots(TARGET.deviceId, [
    { ...TARGET, name: 'Main', isPrimary: true }, { ...OTHER, name: 'Other', isPrimary: false },
  ]);
  const accounts = { status: () => ({ accounts: [{ id: 'sub-ada', email: ACCOUNT, status: 'connected' }] }) };
  const rules = openGoogleRules({ store, accounts });
  const actions = new Map();
  registerGoogleWorkspaceRoutes({ get() {} }, {
    route: (method, path, handler) => retainOwnerAction(actions, method, path, handler),
    store, publicUrl: PUBLIC_URL, google: { accounts, rules },
  });
  const operations = openOperations({
    store,
    bridge: { call: async () => { throw new Error('bridge unused in google-rules test'); }, listDevices: () => [{ deviceId: TARGET.deviceId, online: true }] },
    owner: (...args) => invokeOwnerAction(actions, ...args),
  });
  t.after(async () => {
    await rules.close();
    store.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  return { store, operations, filename: join(dataRoot, 'center.sqlite') };
}

test('automation create rejects legacy from and update permits only null or [] to clear a paused rule', async (t) => {
  const { store, operations, filename } = fixture(t);
  const call = (operation, args) => operations.call(BOT, `automation_google_rule_${operation}`, args);
  for (const from of [['sender@example.test'], null, []]) {
    await assert.rejects(call('create', { ...RULE, from }), { code: 'INVALID_ARGUMENT' });
  }
  assert.deepEqual(store.listGoogleRules(), []);
  for (const from of [null, []]) {
    const { rule: { id } } = await call('create', { ...RULE, subjectContains: 'support' });
    const db = new DatabaseSync(filename);
    try {
      db.prepare('UPDATE google_rules SET enabled = 0, listening_since_ms = NULL, config_json = ? WHERE id = ?')
        .run(JSON.stringify({ from: ['sender@example.test'], legacyFromPaused: true, subjectContains: 'support' }), id);
    } finally {
      db.close();
    }
    await assert.rejects(call('set_enabled', { id, enabled: true }), { code: 'INVALID_STATE' });
    await assert.rejects(call('update', { id, enabled: true }), { code: 'INVALID_STATE' });
    await assert.rejects(call('update', { id, from: ['new-sender@example.test'] }), { code: 'INVALID_ARGUMENT' });
    const { rule: cleared } = await call('update', { id, from });
    assert.equal(cleared.enabled, false);
    assert.equal(Object.hasOwn(cleared, 'legacyFromPaused'), false);
    assert.equal(Object.hasOwn(store.getGoogleRule(id), 'legacyFrom'), false);
    const { rule: resumed } = await call('set_enabled', { id, enabled: true });
    assert.equal(resumed.enabled, true);
    assert.equal(resumed.subjectContains, 'support');
  }
});

test('assistant configure shares the owner handler and rejects removed settings before any write', async (t) => {
  const { store, operations } = fixture(t);
  const configure = (actor, input) => operations.call(actor, 'automation_google_assistant_configure', input);
  for (const candidate of [{ batchWindowMinutes: 10 }, { digestTimes: ['09:00'] }, { hindsightPrivateMemory: true }]) {
    await assert.rejects(configure(BOT, { ...candidate, mode: 'existing' }), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(store.getGoogleAssistant(), null);
  const { assistant } = await configure(BOT, { mode: 'existing', accounts: [ACCOUNT], calendarLeadMinutes: 0 });
  assert.equal(assistant.botId, TARGET.botId);
  assert.equal(assistant.calendarLeadMinutes, 0);
  assert.deepEqual(assistant.accounts, [ACCOUNT]);

  assert.deepEqual(await operations.call(oauth([READ], [OTHER]), 'automation_google_assistant_get', {}), { assistant: null, runtime: null });
  await assert.rejects(configure(oauth([WRITE], [OTHER]), { enabled: false }), { code: 'FORBIDDEN' });
  await assert.rejects(configure(oauth([WRITE]), { botId: OTHER.botId }), { code: 'FORBIDDEN' });
  const { assistant: paused } = await configure(oauth([WRITE]), { enabled: false });
  assert.equal(paused.enabled, false);
  assert.doesNotMatch(JSON.stringify(paused), /batchWindowMinutes|digestTimes|hindsightPrivateMemory/);
});

test('automation scopes and botTargets gate listing, receipts, creation, and changes to either end of a rebind', async (t) => {
  const { store, operations } = fixture(t);
  const listRules = 'automation_google_rule_list';
  const createRule = 'automation_google_rule_create';
  const eventsList = 'automation_google_rule_events_list';
  const changeRule = 'automation_google_rule_update';
  const read = oauth([READ]);
  const write = oauth([WRITE]);
  const readNames = operations.list(read).map(op => op.name);
  const writeNames = operations.list(write).map(op => op.name);
  assert.ok(readNames.includes(listRules) && readNames.includes(eventsList));
  assert.ok(!readNames.includes(createRule) && writeNames.includes(createRule) && !writeNames.includes(listRules));
  await assert.rejects(operations.call(oauth([]), listRules, {}), { code: 'FORBIDDEN' });
  await assert.rejects(operations.call(write, listRules, {}), { code: 'FORBIDDEN' });
  await assert.rejects(operations.call(read, createRule, { ...TARGET, ...RULE }), { code: 'FORBIDDEN' });

  const { rule: main } = await operations.call(write, createRule, { ...TARGET, ...RULE });
  assert.equal(Object.hasOwn(main, 'instruction'), false);
  const { rule: other } = await operations.call({ kind: 'bot', ...OTHER }, createRule, RULE);
  const { items } = await operations.call(read, listRules, {});
  assert.deepEqual(items.map(item => item.id), [main.id]);
  assert.equal(Object.hasOwn(items[0], 'instruction'), false);
  const { rule: mainDetail } = await operations.call(read, 'automation_google_rule_get', { id: main.id });
  assert.equal(mainDetail.instruction, RULE.instruction);
  await assert.rejects(operations.call(read, 'automation_google_rule_get', { id: other.id }), { code: 'FORBIDDEN' });
  await assert.rejects(operations.call(write, 'automation_google_rule_get', { id: main.id }), { code: 'FORBIDDEN' });
  await assert.rejects(operations.call(read, eventsList, { id: other.id }), { code: 'FORBIDDEN' });
  await assert.rejects(operations.call(write, createRule, { ...OTHER, ...RULE }), { code: 'FORBIDDEN' });
  for (const args of [{ id: main.id, botId: OTHER.botId }, { id: other.id, botId: TARGET.botId }]) {
    await assert.rejects(operations.call(write, changeRule, args), { code: 'FORBIDDEN' });
  }
  await assert.rejects(operations.call(write, 'automation_google_rule_set_enabled', { id: other.id, enabled: false }), { code: 'FORBIDDEN' });
  await assert.rejects(operations.call(write, createRule, { ...TARGET, ...RULE, refreshToken: 'untrusted' }), { code: 'INVALID_ARGUMENT' });
  assert.equal(store.getGoogleRule(other.id).botId, OTHER.botId);

  const { event } = store.enqueueGoogleRuleEvent({
    ...TARGET, ruleId: main.id, account: ACCOUNT, source: 'gmail', eventKey: 'stub-delivery',
    instruction: 'private event instruction', payloadJson: JSON.stringify({ body: 'private event body' }),
  });
  store.pollWebhookEvents(TARGET.deviceId);
  store.reportWebhookEvent(TARGET.deviceId, event.id, {
    status: 'queued', admission: { mode: 'queue', body: 'private body', accessToken: 'private token' },
  });
  const { items: [receipt] } = await operations.call(read, eventsList, { id: main.id });
  assert.equal(receipt.id, event.id);
  assert.equal(receipt.status, 'queued');
  assert.deepEqual(receipt.admission, { mode: 'queue' });
  assert.equal(Object.hasOwn(receipt, 'payload'), false);
  assert.equal(Object.hasOwn(receipt, 'instruction'), false);
});

test('public /mcp exposes authorized automation only, never Google data tools or approval actions', async (t) => {
  const { operations } = fixture(t);
  const app = Fastify();
  t.after(() => app.close());
  const token = 'Bearer test-oauth-access';
  registerMcp(app, {
    publicUrl: PUBLIC_URL, operations,
    authenticate: req => req.headers.authorization === token ? oauth(operationScopes) : null,
  });
  const rpc = (method, params = {}, headers = { authorization: token }) => app.inject({
    method: 'POST', url: '/mcp', headers, payload: { jsonrpc: '2.0', id: 1, method, params },
  });
  assert.equal((await rpc('tools/list', {}, {})).statusCode, 401);
  const listed = await rpc('tools/list');
  assert.equal(listed.statusCode, 200, listed.body);
  const names = listed.json().result.tools.map(tool => tool.name);
  assert.ok(names.includes('automation_google_rule_create') && names.includes('automation_google_assistant_get'));
  assert.ok(names.every(name => !/^(?:gmail|calendar|drive|docs|sheets|contacts)__|google.*approval|approval.*google/i.test(name)));

  const created = await rpc('tools/call', { name: 'automation_google_rule_create', arguments: { ...TARGET, ...RULE } });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(JSON.parse(created.json().result.content[0].text).rule.botId, TARGET.botId);
  for (const name of ['gmail__search_threads', GOOGLE_APPROVAL_ACTION]) {
    const response = await rpc('tools/call', { name, arguments: {} });
    assert.equal(response.statusCode, 200, response.body);
    const { result } = response.json();
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).error.code, 'TOOL_NOT_FOUND');
  }
  assert.equal((await app.inject({ method: 'POST', url: '/mcp/approval', headers: { authorization: token }, payload: {} })).statusCode, 404);
});
