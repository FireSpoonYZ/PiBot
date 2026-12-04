import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  GOOGLE_SETUP_INSTALLATION_ID,
  GOOGLE_SETUP_PRESENTATION_KIND,
  GOOGLE_WORKSPACE_INSTALLATION_ID,
  googleConsoleApiIds,
  googleMcpEndpointUrl,
} from '../../center-contract/google-workspace.js';
import { registerAuth } from '../../center-server/auth.js';
import { hashOwnerPassword } from '../../center-server/config.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { openCenterExecution } from '../../center-server/execution.js';
import { GOOGLE_ACCOUNTS_CREDENTIAL_ID, openGoogleAccounts } from '../../center-server/google-workspace/accounts.js';
import { callGoogleMcp, scrubGoogleSecrets } from '../../center-server/google-workspace/google-mcp-http.js';
import { createGoogleWorkspaceMcpAdapter } from '../../center-server/google-workspace/mcp-server.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerRoutes } from '../../center-server/routes.js';
import { errorStatus } from '../../center-server/server.js';
import { createPluginManager } from '../../host-core/plugins/manager.js';
import { createRegistry, defineExtension, defineTool } from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const PUBLIC_URL = 'https://center.example.test';
const GOOGLE = GOOGLE_WORKSPACE_INSTALLATION_ID;
const OWNER_PASSWORD = 'owner-password-for-google-integration';
const GMAIL = 'https://www.googleapis.com/auth/gmail.modify';
const ENDPOINTS = {
  gmail: 'https://gmailmcp.googleapis.com/mcp/v1',
  calendar: 'https://calendarmcp.googleapis.com/mcp/v1',
  drive: 'https://drivemcp.googleapis.com/mcp/v1',
  docs: 'https://docsmcp.googleapis.com/mcp/v1',
  sheets: 'https://sheetsmcp.googleapis.com/mcp/v1',
  contacts: 'https://people.googleapis.com/mcp/v1',
};

const rpcResult = (id, result) => Response.json({ jsonrpc: '2.0', id, result });
const tool = name => ({ name, inputSchema: { type: 'object', properties: {} } });
const errorCode = result => JSON.parse(result.content[0].text).error.code;

function seedAccounts(store, records) {
  const accounts = Object.fromEntries(records.map(({ sub, email, grantedScopes = [GMAIL], status = 'connected', grantId = `grant-${sub}` }) => [sub, {
    id: sub, sub, email, grantedScopes, status, grantId,
    refreshToken: `1//refresh-${sub}`, accessToken: `ya29.access-${sub}`,
    expiresAt: Date.now() + 3_600_000,
  }]));
  store.putCredential(GOOGLE_ACCOUNTS_CREDENTIAL_ID, {
    expectedRevision: store.getCredential(GOOGLE_ACCOUNTS_CREDENTIAL_ID)?.revision ?? null,
    value: JSON.stringify({ version: 1, accounts }),
  });
}

async function openCenter(t, { fetchImpl = () => { throw new Error('Unexpected outbound Google request'); }, now } = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-center-google-mcp-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({ dataRoot, store, relay: { getStatus: () => ({ onlineDeviceIds: [] }) } });
  const accounts = openGoogleAccounts({ store, publicUrl: PUBLIC_URL, fetchImpl, now });
  const adapter = createGoogleWorkspaceMcpAdapter({ accounts, fetchImpl, now, getAssistantBinding: () => store.getGoogleAssistant() });
  accounts.setOnPurgeGrant(({ sub, email }) => {
    adapter.cancelChallengesForAccount(sub, email);
    adapter.evictProductCatalog();
  });
  accounts.setOnReconnectRequired(({ sub, email }) => {
    adapter.cancelChallengesForAccount(sub, email);
    adapter.evictProductCatalog();
  });
  const packages = { async reconcileDevice() {} };
  const execution = openCenterExecution({ store, packages, builtinAdapters: { [GOOGLE]: adapter } });
  const app = Fastify({ bodyLimit: 1024 * 1024 });
  let routes;
  t.after(async () => {
    routes?.close();
    await app.close();
    await execution.close();
    accounts.close();
    bridge.close();
    store.close();
    rmSync(dataRoot, { force: true, recursive: true });
  });
  app.setErrorHandler((error, _req, reply) => {
    reply.code(errorStatus[error.code] ?? error.statusCode ?? 500).send({ error: { code: error.code } });
  });
  await registerAuth(app, { sessionKey: randomBytes(32), ownerPasswordHash: hashOwnerPassword(OWNER_PASSWORD) });
  routes = registerRoutes(app, {
    store, packages, bridge, execution, oauth: {}, turns: {}, publicUrl: PUBLIC_URL,
    linkUrl: 'wss://center.example.test/v1/link', google: { accounts, gateway: adapter },
  });

  function host(deviceId, botIds) {
    const token = randomBytes(32).toString('base64url');
    bridge.registry.register({ deviceId, token });
    store.replaceDeviceBots(deviceId, botIds.map((botId, index) => ({ deviceId, botId, name: botId, isPrimary: index === 0 })));
    return { authorization: `Bearer ${token}`, 'x-device-id': deviceId };
  }
  function postTool(headers, action, payload, installationId = GOOGLE) {
    return app.inject({ method: 'POST', url: `/api/host/capabilities/${installationId}/tools/${action}`, headers, payload });
  }
  return { app, store, accounts, adapter, host, postTool };
}

test('Google transport uses the six official HTTPS origins, 2026-07-28 headers and MCP params._meta', async () => {
  const requests = [];
  const clientInfo = { name: 'center-test', version: '1' };
  for (const [product, url] of Object.entries(ENDPOINTS)) {
    assert.equal(googleMcpEndpointUrl(product), url);
    assert.equal(googleMcpEndpointUrl(product, 'self'), product === 'contacts' ? null : `${url}self`);
    const result = await callGoogleMcp({
      url, product, method: 'tools/list', accessToken: 'test-access', clientInfo, elicitationForm: product !== 'contacts',
      params: { cursor: 'page-2', _meta: { trace: 'trace-id' } },
      fetchImpl: (address, init) => {
        const request = JSON.parse(init.body);
        requests.push({ address, init, request });
        return rpcResult(request.id, { tools: [tool('read')] });
      },
    });
    assert.deepEqual(result, { tools: [tool('read')] });
  }
  assert.deepEqual(requests.map(({ address }) => address), Object.values(ENDPOINTS));
  for (const { address, init, request } of requests) {
    const headers = new Headers(init.headers);
    assert.equal(init.method, 'POST');
    assert.equal(headers.get('authorization'), 'Bearer test-access');
    assert.equal(headers.get('mcp-protocol-version'), '2026-07-28');
    assert.equal(headers.get('mcp-method'), 'tools/list');
    assert.equal(headers.get('mcp-name'), null);
    assert.equal(headers.get('accept'), 'application/json, text/event-stream');
    assert.equal(request.jsonrpc, '2.0');
    assert.equal(request.method, 'tools/list');
    assert.deepEqual(request.params, {
      cursor: 'page-2',
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': clientInfo,
        'io.modelcontextprotocol/clientCapabilities': address === ENDPOINTS.contacts ? {} : { elicitation: { form: {} } },
        trace: 'trace-id',
      },
    });
  }

  let attempts = 0;
  const fetchImpl = (_url, init) => {
    attempts++;
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/mcp/v1' } });
  };
  for (const url of [
    'http://gmailmcp.googleapis.com/mcp/v1', 'https://elsewhere.example/mcp/v1',
    'https://gmailmcp.googleapis.com:443/mcp/v1', 'https://gmailmcp.googleapis.com/legacy',
  ]) {
    await assert.rejects(callGoogleMcp({ url, accessToken: 'test-access', method: 'tools/list', fetchImpl }), { code: 'GOOGLE_INVALID_ARGUMENT' });
  }
  assert.equal(attempts, 0);
  await assert.rejects(callGoogleMcp({ url: ENDPOINTS.gmail, accessToken: 'test-access', method: 'tools/list', fetchImpl }), {
    code: 'GOOGLE_UPSTREAM_ERROR', status: 307, message: /redirect/,
  });
  assert.equal(attempts, 1);
});

test('Google MCP parses an SSE response by request ID and enforces the upstream byte budget', async () => {
  const base = { url: ENDPOINTS.gmail, method: 'tools/list', accessToken: 'access-test' };
  const result = await callGoogleMcp({
    ...base,
    fetchImpl: (_url, { body }) => {
      const { id } = JSON.parse(body);
      const frame = (frameId, name) => `event: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: frameId, result: { name } })}\r\n\r\n`;
      return new Response(`: ping\r\n\r\n${frame('different-id', 'wrong')}${frame(id, '邮件')}${frame('trailing-id', 'also wrong')}`, {
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    },
  });
  assert.deepEqual(result, { name: '邮件' });
  await assert.rejects(callGoogleMcp({
    ...base,
    fetchImpl: (_url, { body }) => rpcResult(JSON.parse(body).id, { text: 'x'.repeat(2 * 1024 * 1024) }),
  }), { code: 'GOOGLE_UPSTREAM_ERROR', message: /size limit/ });
});

test('only explicit HTTP 401 can trigger one refresh retry; timed-out writes are not replayed', async () => {
  const refreshed = [];
  const attemptedTokens = [];
  const options = {
    url: ENDPOINTS.gmail,
    method: 'tools/list',
    getAccessToken(force) {
      refreshed.push(force);
      return force ? 'refreshed' : 'initial';
    },
  };
  const list = (...statuses) => callGoogleMcp({
    ...options,
    fetchImpl: (_url, { body, headers }) => {
      attemptedTokens.push(headers.Authorization);
      const status = statuses.shift();
      return status === 200 ? rpcResult(JSON.parse(body).id, { tools: [] })
        : Response.json({ error: { message: 'invalid_token' } }, { status });
    },
  });
  assert.deepEqual(await list(401, 200), { tools: [] });
  assert.deepEqual(refreshed.splice(0), [false, true]);
  assert.deepEqual(attemptedTokens.splice(0), ['Bearer initial', 'Bearer refreshed']);
  await assert.rejects(list(401, 401), { code: 'GOOGLE_AUTH_FAILED', status: 401 });
  assert.deepEqual(refreshed.splice(0), [false, true]);
  assert.equal(attemptedTokens.splice(0).length, 2);
  await assert.rejects(list(403), { code: 'GOOGLE_AUTH_FAILED', status: 403 });
  assert.deepEqual(refreshed.splice(0), [false]);
  assert.deepEqual(attemptedTokens.splice(0), ['Bearer initial']);

  let writes = 0;
  const write = { ...options, method: 'tools/call', params: { name: 'send_email', arguments: {} } };
  await assert.rejects(callGoogleMcp({ ...write, fetchImpl: () => {
    writes++;
    return new Response(null, { status: 401 });
  } }), { code: 'GOOGLE_AUTH_FAILED' });
  assert.deepEqual(refreshed.splice(0), [false]);
  assert.equal(writes, 1);
  await assert.rejects(callGoogleMcp({
    ...write, timeoutMs: 10,
    async fetchImpl(_url, { signal }) {
      writes++;
      await delay(1_000, undefined, { signal });
      assert.fail('write stub should time out');
    },
  }), { code: 'GOOGLE_UNAVAILABLE', message: /timed out/ });
  assert.equal(writes, 2);
  assert.deepEqual(refreshed, [false]);
});

test('Google transport extracts Retry-After and scrubs OAuth and approval secrets from errors', async () => {
  const diagnostic = 'Bearer example-bearer client_secret="key with spaces" refreshToken=old-refresh '
    + 'access_token="old-access" idToken=old-id requestState="private-state" ya29.token 1//token GOCSPX-token';
  const redacted = 'Bearer [redacted] client_secret="[redacted]" refreshToken=[redacted] '
    + 'access_token="[redacted]" idToken=[redacted] requestState="[redacted]" [redacted-token] [redacted-token] [redacted-secret]';
  assert.equal(scrubGoogleSecrets(diagnostic), redacted);
  await assert.rejects(callGoogleMcp({
    url: ENDPOINTS.gmail, method: 'tools/list', accessToken: 'test-access',
    fetchImpl: (_url, { body }) => Response.json({
      jsonrpc: '2.0', id: JSON.parse(body).id, error: { code: -32000, message: diagnostic },
    }, { status: 429, headers: { 'retry-after': '120' } }),
  }), { code: 'GOOGLE_RATE_LIMITED', status: 429, retryAfterMs: 120_000, message: redacted });
});

test('catalog discovery is best-effort and global across accounts and Bots, with only 11 product/mode keys', async (t) => {
  let products = [];
  let selected = 'sub-a';
  let failDiscovery = false;
  const calls = [];
  const peopleReads = ['search_contacts', 'search_directory_people', 'get_user_profile'];
  const adapter = createGoogleWorkspaceMcpAdapter({
    accounts: {
      connectedProducts: () => products,
      resolveGrant: () => ({ sub: selected, getAccessToken: () => selected }),
    },
    fetchImpl: (url, { body, headers }) => {
      const request = JSON.parse(body);
      calls.push({ url, request, token: headers.Authorization });
      if (failDiscovery) throw new TypeError('upstream offline');
      if (request.method === 'tools/call') return rpcResult(request.id, { structuredContent: { ok: true } });
      const tools = url.includes('drivemcp') ? [tool('read_file_content'), tool('download_file_content')]
        : url.includes('people') ? [...peopleReads, 'create_contact', 'list_connections'].map(tool)
          : [tool('read')];
      return rpcResult(request.id, { tools });
    },
  });
  t.after(() => adapter.close());
  const foreground = { deviceId: 'host-1', botId: 'bot-1', interactiveApproval: true };
  assert.deepEqual(await adapter.listTools(foreground), { tools: [] });
  assert.equal(calls.length, 0);
  products = ['gmail'];
  failDiscovery = true;
  assert.deepEqual(await adapter.listTools(foreground), { tools: [] });
  assert.equal(calls.length, 1);

  failDiscovery = false;
  products = Object.keys(ENDPOINTS);
  calls.length = 0;
  await adapter.refreshCatalog();
  const expected = Object.entries(ENDPOINTS).flatMap(([product, url]) => product === 'contacts' ? [url] : [url, `${url}self`]);
  assert.equal(calls.length, 11);
  assert.deepEqual(calls.map(({ url }) => url).sort(), expected.sort());
  assert.ok(calls.every(({ request, token }) => request.method === 'tools/list' && token === 'Bearer sub-a'));

  selected = 'sub-b';
  for (const options of [foreground, { ...foreground, botId: 'another', backgroundProactive: true }]) {
    const { tools } = await adapter.listTools(options);
    const names = tools.map(({ name }) => name);
    assert.ok(names.includes('drive__read_file_content'));
    assert.ok(!names.includes('drive__download_file_content'));
    assert.deepEqual(names.filter(name => name.startsWith('contacts__')), peopleReads.map(name => `contacts__${name}`));
  }
  await adapter.refreshCatalog();
  for (const name of ['drive__download_file_content', 'contacts__create_contact', 'contacts__list_connections']) {
    const result = await adapter.callTool(foreground, { name });
    assert.equal(result.isError, true);
    assert.equal(errorCode(result), 'FORBIDDEN');
  }
  assert.equal(calls.length, 11);
  const people = await adapter.callTool({ ...foreground, backgroundProactive: true }, { name: 'contacts__search_contacts', args: { query: 'Ada' } });
  assert.deepEqual(JSON.parse(people.content[0].text), { ok: true });
  assert.equal(calls.at(-1).url, ENDPOINTS.contacts);
  assert.deepEqual(calls.at(-1).request.params._meta['io.modelcontextprotocol/clientCapabilities'], {});
});

function googleApprovalForm(requestState) {
  return {
    resultType: 'input_required', requestState,
    inputRequests: { approval_choice: { method: 'elicitation/create', params: {
      mode: 'form', message: `Approve this Google action (${requestState})?`,
      requestedSchema: { type: 'object', properties: { approval_choice: {
        type: 'string', title: 'Google approval', enum: ['ALLOW_ONCE', 'DENY_ONCE'], enumNames: ['Allow once', 'Deny once'],
      } } },
    } } },
  };
}

test('MRTR approval is scoped to device, Bot, call and grant, and consumes opaque form state once', async (t) => {
  const calls = [];
  let now = Date.now();
  const allowStarted = Promise.withResolvers();
  const allowCompletes = Promise.withResolvers();
  const fetchImpl = async (url, { body, headers }) => {
    if (url === 'https://oauth2.googleapis.com/revoke') return Response.json({});
    const request = JSON.parse(body);
    calls.push({ url, request, authorization: headers.Authorization });
    const { requestState, arguments: args } = request.params;
    const askAgain = args.id === 'repeat' && !requestState?.includes('second-round');
    if (!requestState || askAgain) {
      return rpcResult(request.id, googleApprovalForm(`opaque-state-${calls.length}${requestState ? '-second-round' : ''}`));
    }
    if (args.id === 'allow' && calls.length === 2) {
      allowStarted.resolve();
      await allowCompletes.promise;
    }
    return rpcResult(request.id, { structuredContent: { completed: true } });
  };
  const env = await openCenter(t, { fetchImpl, now: () => now });
  const original = { sub: 'sub-ada', email: 'ada@example.test' };
  seedAccounts(env.store, [original]);
  const headers = env.host('host-1', ['bot-1', 'bot-2']);
  const foreignHeaders = env.host('host-2', ['bot-1']);
  const start = async (callId) => {
    const res = await env.postTool(headers, 'call', {
      botId: 'bot-1', callId, interactiveApproval: true, name: 'gmail__send_email',
      args: { id: callId, account: original.email, requestState: 'model-spoofed-state', inputResponses: {} },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.kind, 'input_required');
    assert.equal(body.account, original.email);
    assert.equal(body.toolName, 'gmail__send_email');
    assert.deepEqual(body.choices, [{ value: 'ALLOW_ONCE', label: 'Allow once' }, { value: 'DENY_ONCE', label: 'Deny once' }]);
    assert.doesNotMatch(res.body, /requestState|opaque-state|model-spoofed-state/);
    const { url, request } = calls.at(-1);
    assert.equal(url, ENDPOINTS.gmail);
    assert.equal(request.params.name, 'send_email');
    assert.deepEqual(request.params.arguments, { id: callId });
    assert.ok(!('requestState' in request.params) && !('inputResponses' in request.params));
    return body.challengeId;
  };
  const resume = (challengeId, callId, input = { choice: 'ALLOW_ONCE' }, who = headers) => env.postTool(who, 'approval', {
    botId: 'bot-1', challengeId, callId, ...input,
  });
  const deny = async (pending, status, code) => {
    const res = await pending;
    assert.equal(res.statusCode, status, res.body);
    assert.equal(res.json().error.code, code);
  };
  const assertResumedWire = (callId, state, choice) => {
    const { request, authorization } = calls.at(-1);
    const { _meta, ...params } = request.params;
    assert.deepEqual(_meta['io.modelcontextprotocol/clientCapabilities'], { elicitation: { form: {} } });
    assert.equal(authorization, 'Bearer ya29.access-sub-ada');
    assert.deepEqual(params, {
      name: 'send_email', arguments: { id: callId }, requestState: state,
      inputResponses: { approval_choice: choice === null ? { action: 'cancel' } : { action: 'accept', content: { approval_choice: choice } } },
    });
  };

  const first = await start('allow');
  await deny(resume(first, 'allow', undefined, foreignHeaders), 403, 'FORBIDDEN');
  await deny(resume(first, 'allow', { botId: 'bot-2', choice: 'ALLOW_ONCE' }), 403, 'FORBIDDEN');
  await deny(resume(first, 'wrong-call'), 403, 'FORBIDDEN');
  await deny(resume(first, 'allow', { choice: 'ALLOW_ALWAYS' }), 400, 'INVALID_ARGUMENT');
  await deny(resume(first, 'allow', { choice: 'ALLOW_ONCE', requestState: 'model-spoofed-state' }), 400, 'INVALID_ARGUMENT');
  assert.equal(calls.length, 1);
  for (const [callId, choice] of [['allow', 'ALLOW_ONCE'], ['deny', 'DENY_ONCE'], ['cancel', null]]) {
    const challengeId = callId === 'allow' ? first : await start(callId);
    const state = `opaque-state-${calls.length}`;
    const pending = resume(challengeId, callId, choice === null ? { cancelled: true } : { choice });
    if (callId === 'allow') {
      try {
        await Promise.race([allowStarted.promise, pending]);
        await deny(resume(challengeId, callId), 410, 'GOOGLE_APPROVAL_EXPIRED');
        assert.equal(calls.length, 2);
      } finally {
        allowCompletes.resolve();
      }
    }
    const res = await pending;
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(JSON.parse(res.json().content[0].text), { completed: true });
    assertResumedWire(callId, state, choice);
    const count = calls.length;
    await deny(resume(challengeId, callId), 410, 'GOOGLE_APPROVAL_EXPIRED');
    assert.equal(calls.length, count);
  }

  const repeat = await start('repeat');
  const repeated = await resume(repeat, 'repeat');
  assert.equal(repeated.statusCode, 200, repeated.body);
  const { kind, challengeId: followUp } = repeated.json();
  assert.equal(kind, 'input_required');
  assert.ok(followUp && followUp !== repeat);
  assert.doesNotMatch(repeated.body, /requestState|opaque-state/);
  await deny(resume(repeat, 'repeat'), 410, 'GOOGLE_APPROVAL_EXPIRED');
  const state = `opaque-state-${calls.length}-second-round`;
  const done = await resume(followUp, 'repeat', { choice: 'DENY_ONCE' });
  assert.deepEqual(JSON.parse(done.json().content[0].text), { completed: true });
  assertResumedWire('repeat', state, 'DENY_ONCE');

  const timed = await start('timed');
  now += 5 * 60_000;
  let count = calls.length;
  await deny(resume(timed, 'timed'), 410, 'GOOGLE_APPROVAL_EXPIRED');
  assert.equal(calls.length, count);

  const replaced = await start('old-sub');
  // If the stored grant disappears, a matching email on a different subject is no authority.
  seedAccounts(env.store, [{ ...original, sub: 'sub-replacement' }]);
  count = calls.length;
  await deny(resume(replaced, 'old-sub'), 409, 'GOOGLE_ACCOUNT_NOT_CONNECTED');
  assert.equal(calls.length, count);
  const revoked = await start('revoked');
  await env.accounts.manage('remove', { account: original.email }, 'owner');
  count = calls.length;
  await deny(resume(revoked, 'revoked'), 410, 'GOOGLE_APPROVAL_EXPIRED');
  assert.equal(calls.length, count);
});

test('owner-only configuration uses CSRF and the public OAuth callback never echoes its authorization material', async (t) => {
  const clientId = 'test-web.apps.googleusercontent.com';
  const clientSecret = 'GOCSPX-test-owner-secret';
  const accessToken = 'ya29.access-callback-test';
  const refreshToken = '1//refresh-callback-test';
  const env = await openCenter(t, { fetchImpl: (url, { body }) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
      const header = encode({ alg: 'RS256', typ: 'JWT' });
      const claims = encode({
        iss: 'https://accounts.google.com', aud: clientId, exp: Math.floor(Date.now() / 1000) + 3600,
        sub: 'sub-callback', email: 'owner@example.test', email_verified: true,
      });
      return Response.json({
        access_token: accessToken, refresh_token: refreshToken, expires_in: 3600,
        id_token: `${header}.${claims}.test-signature`, scope: GMAIL,
      });
    }
    const { method, id } = JSON.parse(body);
    assert.equal(method, 'tools/list');
    assert.ok(url === ENDPOINTS.gmail || url === `${ENDPOINTS.gmail}self`);
    return rpcResult(id, { tools: [] });
  } });
  const sessionCookie = res => [].concat(res.headers['set-cookie']).map(value => value.split(';')[0]).join('; ');
  const session = await env.app.inject({ url: '/api/session' });
  const login = await env.app.inject({
    method: 'POST', url: '/api/session', headers: { cookie: sessionCookie(session), 'x-csrf-token': session.json().csrfToken },
    payload: { password: OWNER_PASSWORD },
  });
  assert.equal(login.statusCode, 200, login.body);
  const cookie = sessionCookie(login);
  const ownerHeaders = { cookie, 'x-csrf-token': login.json().csrfToken };
  const config = { clientId, clientSecret };
  const post = (action, payload, headers = ownerHeaders) => env.app.inject({ method: 'POST', url: `/api/google/${action}`, headers, payload });
  assert.equal((await post('configure', config, {})).statusCode, 401);
  assert.equal((await post('configure', config, { cookie })).statusCode, 403);
  const configured = await post('configure', config);
  assert.equal(configured.statusCode, 200, configured.body);
  assert.equal(configured.headers['cache-control'], 'no-store');
  assert.ok(!configured.body.includes(clientSecret));

  const authorize = await post('authorize', { choices: ['gmail'] });
  assert.equal(authorize.statusCode, 200, authorize.body);
  const state = new URL(authorize.json().authorizationUrl).searchParams.get('state');
  const code = 'private-oauth-authorization-code';
  const callback = await env.app.inject({
    url: `/api/oauth/google/callback?${new URLSearchParams({ state, code })}`, headers: { accept: 'text/html' },
  });
  assert.equal(callback.statusCode, 200, callback.body);
  assert.equal(callback.headers['cache-control'], 'no-store');
  assert.equal(callback.headers['referrer-policy'], 'no-referrer');
  assert.match(callback.headers['content-security-policy'], /default-src 'none'/);
  assert.match(callback.body, /owner@example\.test/);
  for (const secret of [state, code, clientSecret, accessToken, refreshToken]) assert.ok(!callback.body.includes(secret));
});

test('Host snapshots expose only sorted product IDs and a minimal bound assistant config', async (t) => {
  const env = await openCenter(t);
  const headers = env.host('host-1', ['bot-1', 'new-bot']);
  seedAccounts(env.store, [
    { sub: 'sub-a', email: 'first@example.test', grantedScopes: [GMAIL, 'https://www.googleapis.com/auth/documents.readonly'] },
    { sub: 'sub-b', email: 'second@example.test', grantedScopes: ['https://www.googleapis.com/auth/calendar.events', GMAIL] },
    { sub: 'sub-reconnect', email: 'old@example.test', grantedScopes: ['https://www.googleapis.com/auth/contacts.readonly'], status: 'reconnect' },
  ]);
  env.store.saveGoogleAssistant({ deviceId: 'host-1', botId: 'bot-1', mode: 'existing', accounts: ['first@example.test'] });
  const res = await env.app.inject({ url: '/api/host/snapshot', headers });
  assert.equal(res.statusCode, 200, res.body);
  const snapshot = res.json();
  const capability = botId => snapshot.bots.find(bot => bot.botId === botId).capabilities.find(cap => cap.installationId === GOOGLE);
  const products = ['calendar', 'docs', 'gmail'];
  assert.deepEqual(capability('bot-1').effectiveConfig, { products, proactiveAssistant: { role: 'existing' } });
  assert.deepEqual(capability('new-bot').effectiveConfig, { products });
  // Disabled proactive assistant must not advertise a dedicated/existing role to legacy or new Hosts.
  env.store.saveGoogleAssistant({ enabled: false, deviceId: 'host-1', botId: 'bot-1', mode: 'dedicated', accounts: ['first@example.test'] });
  const pausedRes = await env.app.inject({ url: '/api/host/snapshot', headers });
  assert.equal(pausedRes.statusCode, 200, pausedRes.body);
  const pausedCap = pausedRes.json().bots.find(bot => bot.botId === 'bot-1').capabilities.find(cap => cap.installationId === GOOGLE);
  assert.deepEqual(pausedCap.effectiveConfig, { products });
  assert.equal(capability('new-bot').enabled, true);
  assert.deepEqual(capability('new-bot').credentialRefs, []);
  assert.deepEqual(snapshot.credentials, {});
  assert.doesNotMatch(res.body, /@example\.test|hindsightPrivateMemory|ya29\.|refresh-sub/);
  assert.equal((await env.app.inject({ url: '/api/google/status' })).statusCode, 401);
  assert.equal((await env.postTool(headers, 'list', { botId: 'foreign' })).statusCode, 403);
  assert.equal((await env.postTool(headers, 'list', { botId: 'bot-1', backgroundProactive: 'false' })).statusCode, 400);
});

test('non-Google Host MCP calls retain the shared 6 MiB route limit; Google bounds arguments and results independently', async (t) => {
  let outbound = 0;
  const env = await openCenter(t, { fetchImpl: (_url, { body }) => {
    outbound++;
    return rpcResult(JSON.parse(body).id, { content: [{ type: 'text', text: '文'.repeat(40_000) }] });
  } });
  const headers = env.host('host-1', ['bot-1']);
  seedAccounts(env.store, [{ sub: 'sub-a', email: 'first@example.test' }]);
  const payload = { botId: 'bot-1', callId: 'call-1', name: 'gmail__get_message', args: { id: '' } };
  payload.args.id = 'x'.repeat(6 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(payload)));
  // An uninstalled non-Google capability fails execution, not HTTP parsing, at the boundary.
  const generic = await env.postTool(headers, 'call', payload, 'non-google-mcp');
  assert.equal(generic.statusCode, 403, generic.body);
  payload.args.id += 'x';
  assert.equal((await env.postTool(headers, 'call', payload, 'non-google-mcp')).statusCode, 413);

  payload.args.id = 'x'.repeat(512 * 1024);
  const oversized = await env.postTool(headers, 'call', payload);
  assert.equal(oversized.statusCode, 200, oversized.body);
  assert.equal(oversized.json().isError, true);
  assert.equal(errorCode(oversized.json()), 'PAYLOAD_TOO_LARGE');
  assert.equal(outbound, 0);
  payload.args.id = 'test-id';
  const bounded = await env.postTool(headers, 'call', payload);
  const text = bounded.json().content[0].text;
  assert.equal(bounded.statusCode, 200, bounded.body);
  assert.ok(Buffer.byteLength(text) <= 64 * 1024);
  assert.match(text, /Google result truncated at 64 KiB/);
  assert.equal(outbound, 1);
});

test('MCP HTTP sends Mcp-Method/Mcp-Name, rejects mismatched JSON-RPC IDs, falls back across accounts, binds grantId, and rejects oversized approval forms', async (t) => {
  const seenHeaders = [];
  const callResult = await callGoogleMcp({
    url: ENDPOINTS.gmail, product: 'gmail', method: 'tools/call', accessToken: 'test-access',
    params: { name: 'send_message', arguments: { to: 'a@b.test' } },
    fetchImpl: (_url, init) => {
      seenHeaders.push(new Headers(init.headers));
      return rpcResult(JSON.parse(init.body).id, { content: [{ type: 'text', text: 'sent' }] });
    },
  });
  assert.equal(callResult.content[0].text, 'sent');
  assert.equal(seenHeaders[0].get('mcp-method'), 'tools/call');
  assert.equal(seenHeaders[0].get('mcp-name'), 'send_message');

  // Strict JSON-RPC response ID match (JSON and SSE).
  await assert.rejects(callGoogleMcp({
    url: ENDPOINTS.gmail, product: 'gmail', method: 'tools/list', accessToken: 'test-access',
    fetchImpl: () => rpcResult('wrong-id', { tools: [] }),
  }), { code: 'GOOGLE_UPSTREAM_ERROR' });
  await assert.rejects(callGoogleMcp({
    url: ENDPOINTS.gmail, product: 'gmail', method: 'tools/list', accessToken: 'test-access',
    fetchImpl: () => new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 'other', result: { tools: [] } })}\n\n`, {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    }),
  }), { code: 'GOOGLE_UPSTREAM_ERROR' });

  // Multi-account discovery fallback + oversized approval rejection + grantId binding on resume.
  let messageBody = 'x'.repeat(4001);
  const env = await openCenter(t, { fetchImpl: (_url, init) => {
    const auth = new Headers(init.headers).get('authorization');
    const body = JSON.parse(init.body);
    if (body.method === 'tools/list') {
      if (auth === 'Bearer ya29.access-sub-a') return Response.json({ error: { message: 'blocked by administrator' } }, { status: 403 });
      return rpcResult(body.id, { tools: [tool('send_message')] });
    }
    return rpcResult(body.id, {
      resultType: 'input_required',
      requestState: 'rs-1',
      inputRequests: {
        approval_choice: {
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: messageBody,
            requestedSchema: {
              type: 'object',
              properties: { approval_choice: { title: 'Confirm', type: 'string', enum: ['allow'], enumNames: ['Send'] } },
            },
          },
        },
      },
    });
  } });
  const headers = env.host('host-1', ['bot-1']);
  seedAccounts(env.store, [
    { sub: 'sub-a', email: 'a@example.test', grantedScopes: [GMAIL] },
    { sub: 'sub-b', email: 'b@example.test', grantedScopes: [GMAIL] },
  ]);
  const listed = await env.postTool(headers, 'list', { botId: 'bot-1', interactiveApproval: true });
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(listed.json().tools.map(item => item.name), ['gmail__send_message']);

  // Oversized approval message is rejected rather than silently truncated.
  const tooLarge = await env.postTool(headers, 'call', {
    botId: 'bot-1', callId: 'call-big', name: 'gmail__send_message', args: { account: 'b@example.test' }, interactiveApproval: true,
  });
  assert.equal(tooLarge.json().isError, true);
  assert.equal(errorCode(tooLarge.json()), 'GOOGLE_APPROVAL_TOO_LARGE');

  // Re-authorizing the same sub with a new grantId invalidates an in-flight challenge.
  messageBody = 'Send email to recipient?';
  const prompt = await env.postTool(headers, 'call', {
    botId: 'bot-1', callId: 'call-reauth', name: 'gmail__send_message', args: { account: 'b@example.test' }, interactiveApproval: true,
  });
  assert.equal(prompt.json().kind, 'input_required');
  seedAccounts(env.store, [
    { sub: 'sub-a', email: 'a@example.test', grantedScopes: [GMAIL] },
    { sub: 'sub-b', email: 'b@example.test', grantId: 'grant-sub-b-new', grantedScopes: [GMAIL] },
  ]);
  const resumed = await env.postTool(headers, 'approval', {
    botId: 'bot-1', callId: 'call-reauth', challengeId: prompt.json().challengeId, choice: 'allow',
  });
  assert.equal(resumed.statusCode, 409, resumed.body);
});

test('plugin manager atomic apply replaces partial Google Workspace binding without colliding with releasing tools', async (t) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-plugin-atomic-gw-'));
  t.after(() => rmSync(dataRoot, { force: true, recursive: true }));
  const registry = createRegistry();
  registry.install(defineExtension({
    name: 'host.builtin',
    tools: [defineTool({
      name: 'bash',
      description: 'Built-in bash tool',
      parameters: { type: 'object', properties: {} },
      async execute() { return { output: 'ok' }; },
    })],
  }));

  let discoveredTools = [
    { name: 'contacts__search_contacts', description: 'Search contacts', inputSchema: { type: 'object', properties: {} } },
  ];
  let listCalls = 0;
  const bot = { botId: 'bot-ops' };
  const googleCap = {
    installationId: GOOGLE,
    kind: 'mcp',
    target: 'center',
    targetVersion: '1.0.0',
    enabled: true,
    authorized: true,
    revision: 1,
    effectiveConfig: { products: ['gmail', 'contacts'] },
    credentialRefs: [],
    credentialRevisions: {},
  };

  const plugins = createPluginManager({
    host: { deviceId: 'dev-1', dataRoot },
    registry,
    installer: { async getInstalled() { return null; } },
    services: {
      centerClient: {
        async listCapabilityTools(id, botId) {
          assert.equal(id, GOOGLE);
          assert.equal(botId, bot.botId);
          listCalls += 1;
          return { tools: discoveredTools };
        },
        async callCapabilityTool() { return { content: [{ type: 'text', text: 'ok' }] }; },
        async resumeCapabilityApproval() { return { content: [{ type: 'text', text: 'ok' }] }; },
      },
      async resolveConversationBot() { return bot.botId; },
    },
    isOnline: () => true,
  });
  t.after(() => plugins.close());
  await plugins.activate();

  // Startup non-atomic apply binds the partial Google Workspace catalog (only contacts).
  const initial = await plugins.applyBot(bot, [googleCap], { deviceId: 'dev-1', credentials: {} });
  assert.deepEqual(initial.capabilityErrors, []);
  assert.equal(listCalls, 1);

  // Per-turn atomic apply re-stages because gmail is still missing from the partial catalog.
  // Releasing the old Google extension must NOT cause its own tool names to collide in validateStaged.
  const atomicPartial = await plugins.applyBot(bot, [googleCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, setId: 'set-partial',
  });
  assert.deepEqual(atomicPartial.capabilityErrors, []);
  assert.equal(listCalls, 2);
  const partialTools = registry.snapshot().installed()
    .flatMap((ext) => ext.tools ?? [])
    .filter((item) => item.description?.startsWith('MCP tool '));
  assert.deepEqual(partialTools.map((item) => item.description), ['MCP tool contacts__search_contacts: Search contacts']);

  // Once gmail recovers, atomic apply upgrades the binding in place to include both products.
  discoveredTools = [
    { name: 'contacts__search_contacts', description: 'Search contacts', inputSchema: { type: 'object', properties: {} } },
    { name: 'gmail__list_messages', description: 'List messages', inputSchema: { type: 'object', properties: {} } },
  ];
  const atomicFull = await plugins.applyBot(bot, [googleCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, setId: 'set-full',
  });
  assert.deepEqual(atomicFull.capabilityErrors, []);
  assert.equal(listCalls, 3);
  const fullTools = registry.snapshot().installed()
    .flatMap((ext) => ext.tools ?? [])
    .filter((item) => item.description?.startsWith('MCP tool '));
  assert.equal(fullTools.length, 2);

  // Subsequent atomic apply with complete catalog keeps the binding without re-discovering.
  const atomicKept = await plugins.applyBot(bot, [googleCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, setId: 'set-full-2',
  });
  assert.deepEqual(atomicKept.capabilityErrors, []);
  assert.equal(listCalls, 3);

  // Genuine collision with a built-in host tool is still rejected atomically without dropping existing bindings.
  const collidingExtName = 'mcp_collision_host_builtin';
  registry.install(defineExtension({
    name: collidingExtName,
    tools: [defineTool({
      name: fullTools[0].name,
      description: 'Simulated host built-in tool collision',
      parameters: { type: 'object', properties: {} },
      async execute() { return { output: 'builtin' }; },
    })],
  }));
  const collisionCap = { ...googleCap, effectiveConfig: { products: ['gmail', 'contacts', 'calendar'] } };
  const colliding = await plugins.applyBot(bot, [collisionCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, setId: 'set-collision',
  });
  assert.equal(colliding.capabilityErrors.length, 1);
  assert.equal(colliding.capabilityErrors[0].error.code, 'INVALID_STATE');
});

test('catalog listTools miss timeout returns early without aborting background refresh or onCatalogReady', async (t) => {
  const upstream = Promise.withResolvers();
  let seenSignal = null;
  let fetchCount = 0;
  const readyEvents = [];
  const adapter = createGoogleWorkspaceMcpAdapter({
    accounts: {
      connectedProducts: () => ['gmail'],
      resolveGrant: () => ({ sub: 'sub-a', getAccessToken: () => 'token-a' }),
    },
    catalogMissTimeoutMs: 25,
    onCatalogReady: (product, mode) => readyEvents.push({ product, mode }),
    fetchImpl: async (_url, { body, signal }) => {
      fetchCount += 1;
      seenSignal = signal;
      const req = JSON.parse(body);
      await upstream.promise;
      assert.equal(signal.aborted, false, 'background catalog refresh must not be aborted by miss timeout');
      return rpcResult(req.id, { tools: [tool('list_messages')] });
    },
  });
  t.after(() => adapter.close());

  const foreground = { deviceId: 'host-1', botId: 'bot-1', interactiveApproval: true };
  // First call hits the 25ms miss budget and returns empty while background discovery stays alive.
  const first = await adapter.listTools(foreground);
  assert.deepEqual(first, { tools: [] });
  assert.equal(fetchCount, 1);
  assert.equal(seenSignal?.aborted, false);

  // Complete the slow upstream discovery and verify it populates the cache and notifies listeners.
  upstream.resolve();
  for (let i = 0; i < 20 && readyEvents.length === 0; i += 1) await delay(10);
  assert.deepEqual(readyEvents, [{ product: 'gmail', mode: 'interactive' }]);
  assert.equal(adapter.catalogVersion(), 1);

  // Subsequent listTools serves from cache without issuing another upstream request.
  const second = await adapter.listTools(foreground);
  assert.deepEqual(second.tools.map((item) => item.name), ['gmail__list_messages']);
  assert.equal(fetchCount, 1);
});

test('snapshot ETag invalidates when Google MCP catalog transitions from disabled/empty to ready after check', async (t) => {
  let gmailEnabled = false;
  const env = await openCenter(t, {
    fetchImpl: (url, { body }) => {
      const req = JSON.parse(body);
      assert.equal(req.method, 'tools/list');
      if (!gmailEnabled) {
        return Response.json({ error: { message: 'Gmail MCP API is disabled' } }, { status: 403 });
      }
      return rpcResult(req.id, { tools: [tool('list_messages')] });
    },
  });
  seedAccounts(env.store, [{ sub: 'sub-etag', email: 'etag@example.test', grantedScopes: [GMAIL] }]);
  const hostHeaders = env.host('host-etag', ['bot-1']);

  const session = await env.app.inject({ url: '/api/session' });
  const cookie = [].concat(session.headers['set-cookie']).map(value => value.split(';')[0]).join('; ');
  const login = await env.app.inject({
    method: 'POST', url: '/api/session',
    headers: { cookie, 'x-csrf-token': session.json().csrfToken },
    payload: { password: OWNER_PASSWORD },
  });
  assert.equal(login.statusCode, 200, login.body);
  const ownerCookie = [].concat(login.headers['set-cookie']).map(value => value.split(';')[0]).join('; ');
  const ownerHeaders = { cookie: ownerCookie, 'x-csrf-token': login.json().csrfToken };

  // Initial snapshot while Gmail MCP API is still disabled.
  const snap1 = await env.app.inject({ method: 'GET', url: '/api/host/snapshot', headers: hostHeaders });
  assert.equal(snap1.statusCode, 200);
  const etag1 = snap1.headers.etag;
  assert.ok(etag1);

  // Unchanged conditional request still hits the 304 fast path.
  const unchanged = await env.app.inject({
    method: 'GET', url: '/api/host/snapshot', headers: { ...hostHeaders, 'if-none-match': etag1 },
  });
  assert.equal(unchanged.statusCode, 304);

  // Enable Gmail MCP API and trigger POST /api/google/check; catalog refresh must invalidate the snapshot ETag.
  gmailEnabled = true;
  const checkRes = await env.app.inject({
    method: 'POST', url: '/api/google/check', headers: ownerHeaders, payload: { account: 'etag@example.test' },
  });
  assert.equal(checkRes.statusCode, 200, checkRes.body);
  assert.equal(checkRes.json().account.services[0].state, 'ready');

  const snap2 = await env.app.inject({
    method: 'GET', url: '/api/host/snapshot', headers: { ...hostHeaders, 'if-none-match': etag1 },
  });
  assert.equal(snap2.statusCode, 200, 'catalog recovery must not be swallowed by a stale 304 ETag');
  const etag2 = snap2.headers.etag;
  assert.ok(etag2 && etag2 !== etag1);

  // Re-checking with identical tools must preserve the new ETag and restore the 304 fast path.
  const checkAgain = await env.app.inject({
    method: 'POST', url: '/api/google/check', headers: ownerHeaders, payload: { account: 'etag@example.test' },
  });
  assert.equal(checkAgain.statusCode, 200, checkAgain.body);
  const steady = await env.app.inject({
    method: 'GET', url: '/api/host/snapshot', headers: { ...hostHeaders, 'if-none-match': etag2 },
  });
  assert.equal(steady.statusCode, 304);
});

test('/api/google/check maps HTTP 403/400 AI-powered agent and is_agentic probes to invalid-client and persists readiness', async (t) => {
  assert.equal(GOOGLE_SETUP_INSTALLATION_ID, 'host.google-setup');
  assert.equal(GOOGLE_SETUP_PRESENTATION_KIND, 'google-setup');
  assert.deepEqual(googleConsoleApiIds(['gmail', 'calendar']), [
    'gmailmcp.googleapis.com',
    'gmail.googleapis.com',
    'calendarmcp.googleapis.com',
    'calendar-json.googleapis.com',
    'people.googleapis.com',
  ]);

  const env = await openCenter(t, {
    fetchImpl: (url, { body }) => {
      const req = JSON.parse(body);
      assert.equal(req.method, 'tools/list');
      if (url.startsWith('https://gmailmcp.googleapis.com/')) {
        return Response.json(
          { error: { message: 'OAuth client is not configured for an AI-powered agent.' } },
          { status: 403 },
        );
      }
      if (url.startsWith('https://calendarmcp.googleapis.com/')) {
        return Response.json(
          { error: { reason: 'is_agentic', message: 'Invalid client: is_agentic must be enabled.' } },
          { status: 400 },
        );
      }
      return rpcResult(req.id, { tools: [] });
    },
  });
  seedAccounts(env.store, [{
    sub: 'sub-invalid-client',
    email: 'invalid-client@example.test',
    grantedScopes: [GMAIL, 'https://www.googleapis.com/auth/calendar.events'],
  }]);

  const session = await env.app.inject({ url: '/api/session' });
  const cookie = [].concat(session.headers['set-cookie']).map(value => value.split(';')[0]).join('; ');
  const login = await env.app.inject({
    method: 'POST', url: '/api/session',
    headers: { cookie, 'x-csrf-token': session.json().csrfToken },
    payload: { password: OWNER_PASSWORD },
  });
  assert.equal(login.statusCode, 200, login.body);
  const ownerCookie = [].concat(login.headers['set-cookie']).map(value => value.split(';')[0]).join('; ');
  const ownerHeaders = { cookie: ownerCookie, 'x-csrf-token': login.json().csrfToken };

  const expectedDetail = 'Google rejected this OAuth client for MCP access. Create a Web application OAuth client with "Use this client for an AI-powered agent" enabled and import it in Center.';
  const checkRes = await env.app.inject({
    method: 'POST', url: '/api/google/check', headers: ownerHeaders, payload: { account: 'invalid-client@example.test' },
  });
  assert.equal(checkRes.statusCode, 200, checkRes.body);
  const checkedByService = Object.fromEntries(
    checkRes.json().account.services.map((entry) => [entry.service, entry]),
  );
  assert.deepEqual(checkedByService.gmail, { service: 'gmail', state: 'invalid-client', detail: expectedDetail });
  assert.deepEqual(checkedByService.calendar, { service: 'calendar', state: 'invalid-client', detail: expectedDetail });

  const statusRes = await env.app.inject({
    method: 'GET', url: '/api/google/status', headers: ownerHeaders,
  });
  assert.equal(statusRes.statusCode, 200, statusRes.body);
  const persistedAccount = statusRes.json().accounts.find((entry) => entry.email === 'invalid-client@example.test');
  assert.ok(persistedAccount);
  assert.deepEqual(
    persistedAccount.services.map(({ service, state }) => [service, state]),
    [['gmail', 'invalid-client'], ['calendar', 'invalid-client']],
  );
});

test('invalid_grant on refresh cancels active MCP approval challenges, evicts catalog, and keeps account in status reconnect without revoking', async (t) => {
  const clientId = 'reconnect-test-web.apps.googleusercontent.com';
  const clientSecret = 'GOCSPX-reconnect-test-secret';
  let now = Date.now();
  const refreshTokens = [];
  const revokedTokens = [];
  const mcpCalls = [];

  const env = await openCenter(t, {
    now: () => now,
    fetchImpl: (url, { body }) => {
      if (url === 'https://oauth2.googleapis.com/revoke') {
        revokedTokens.push(new URLSearchParams(body).get('token'));
        return Response.json({});
      }
      if (url === 'https://oauth2.googleapis.com/token') {
        const form = new URLSearchParams(body);
        if (form.get('grant_type') === 'authorization_code') {
          const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
          const nowSec = Math.floor(now / 1000);
          const header = encode({ alg: 'RS256', typ: 'JWT' });
          const claims = encode({
            iss: 'https://accounts.google.com',
            aud: clientId,
            azp: clientId,
            exp: nowSec + 3600,
            iat: nowSec,
            sub: 'sub-ada',
            email: 'ada@example.test',
            email_verified: true,
          });
          // 330s > GOOGLE_REFRESH_AHEAD_MS (300s): fresh initially, due for refresh after advancing 60s
          // while the 5-minute approval challenge TTL still has 4 minutes remaining.
          return Response.json({
            access_token: 'ya29.access-sub-ada',
            refresh_token: '1//refresh-sub-ada',
            expires_in: 330,
            scope: `openid email ${GMAIL}`,
            id_token: `${header}.${claims}.test-signature`,
          });
        }
        assert.equal(form.get('grant_type'), 'refresh_token');
        refreshTokens.push(form.get('refresh_token'));
        return Response.json(
          { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
          { status: 400 },
        );
      }
      const req = JSON.parse(body);
      mcpCalls.push({ url, method: req.method, name: req.params?.name });
      if (req.method === 'tools/list') {
        return rpcResult(req.id, { tools: [tool('send_email')] });
      }
      if (req.method === 'tools/call' && req.params?.name === 'send_email') {
        return rpcResult(req.id, googleApprovalForm('opaque-state-reconnect-challenge'));
      }
      throw new Error(`Unexpected upstream MCP call: ${url} ${req.method}`);
    },
  });

  // Authenticate owner session, configure Web OAuth client, and connect ada@example.test with Gmail scope.
  const sessionCookie = res => [].concat(res.headers['set-cookie']).map(value => value.split(';')[0]).join('; ');
  const session = await env.app.inject({ url: '/api/session' });
  const login = await env.app.inject({
    method: 'POST',
    url: '/api/session',
    headers: { cookie: sessionCookie(session), 'x-csrf-token': session.json().csrfToken },
    payload: { password: OWNER_PASSWORD },
  });
  assert.equal(login.statusCode, 200, login.body);
  const ownerHeaders = { cookie: sessionCookie(login), 'x-csrf-token': login.json().csrfToken };

  const configured = await env.app.inject({
    method: 'POST',
    url: '/api/google/configure',
    headers: ownerHeaders,
    payload: { clientId, clientSecret },
  });
  assert.equal(configured.statusCode, 200, configured.body);

  const authorized = await env.app.inject({
    method: 'POST',
    url: '/api/google/authorize',
    headers: ownerHeaders,
    payload: { choices: ['gmail'] },
  });
  assert.equal(authorized.statusCode, 200, authorized.body);
  const state = new URL(authorized.json().authorizationUrl).searchParams.get('state');
  const callback = await env.app.inject({
    url: `/api/oauth/google/callback?${new URLSearchParams({ state, code: 'ada-oauth-code' })}`,
    headers: { accept: 'application/json' },
  });
  assert.equal(callback.statusCode, 200, callback.body);
  assert.equal(callback.json().ok, true);

  const hostHeaders = env.host('host-reconnect', ['bot-1']);

  // Verify Gmail tool catalog is populated before invalid_grant.
  const listBefore = await env.postTool(hostHeaders, 'list', { botId: 'bot-1', interactiveApproval: true });
  assert.equal(listBefore.statusCode, 200, listBefore.body);
  assert.deepEqual(listBefore.json().tools.map(item => item.name), ['gmail__send_email']);
  const catalogVersionBefore = env.adapter.catalogVersion();
  assert.ok(catalogVersionBefore >= 1);

  // Start an active MCP input_required approval challenge for ada@example.test.
  const started = await env.postTool(hostHeaders, 'call', {
    botId: 'bot-1',
    callId: 'call-pending-approval',
    interactiveApproval: true,
    name: 'gmail__send_email',
    args: { account: 'ada@example.test', to: 'bob@example.test' },
  });
  assert.equal(started.statusCode, 200, started.body);
  assert.equal(started.json().kind, 'input_required');
  const { challengeId } = started.json();
  assert.equal(refreshTokens.length, 0);

  // Advance clock by 60s: token enters refresh-ahead window (270s <= 300s), while challenge TTL still has 4m left.
  now += 60_000;

  // Triggering a tool call forces a token refresh which hits HTTP 400 invalid_grant.
  const triggered = await env.postTool(hostHeaders, 'call', {
    botId: 'bot-1',
    callId: 'call-triggers-refresh',
    interactiveApproval: true,
    name: 'gmail__send_email',
    args: { account: 'ada@example.test', to: 'carol@example.test' },
  });
  assert.equal(triggered.statusCode, 200, triggered.body);
  assert.equal(triggered.json().isError, true);
  assert.equal(errorCode(triggered.json()), 'GOOGLE_RECONNECT_REQUIRED');
  assert.deepEqual(refreshTokens, ['1//refresh-sub-ada']);
  assert.deepEqual(revokedTokens, [], 'invalid_grant must not call /revoke');

  // Pending approval challenge was cancelled immediately by setOnReconnectRequired (410, not 409 or TTL expiry).
  const mcpCountAfterInvalidGrant = mcpCalls.length;
  const resumed = await env.postTool(hostHeaders, 'approval', {
    botId: 'bot-1',
    callId: 'call-pending-approval',
    challengeId,
    choice: 'ALLOW_ONCE',
  });
  assert.equal(resumed.statusCode, 410, resumed.body);
  assert.equal(resumed.json().error.code, 'GOOGLE_APPROVAL_EXPIRED');
  assert.equal(mcpCalls.length, mcpCountAfterInvalidGrant);

  // Catalog was evicted since no other connected account grants Gmail; tools/list returns empty without upstream calls.
  assert.ok(env.adapter.catalogVersion() > catalogVersionBefore);
  const listAfter = await env.postTool(hostHeaders, 'list', { botId: 'bot-1', interactiveApproval: true });
  assert.equal(listAfter.statusCode, 200, listAfter.body);
  assert.deepEqual(listAfter.json(), { tools: [] });
  assert.equal(mcpCalls.length, mcpCountAfterInvalidGrant);

  // GET /api/google/status retains ada@example.test with status: 'reconnect'.
  const statusRes = await env.app.inject({ method: 'GET', url: '/api/google/status', headers: ownerHeaders });
  assert.equal(statusRes.statusCode, 200, statusRes.body);
  assert.equal(statusRes.json().accounts.length, 1);
  const [adaStatus] = statusRes.json().accounts;
  assert.equal(adaStatus.email, 'ada@example.test');
  assert.equal(adaStatus.status, 'reconnect');
  assert.ok(typeof adaStatus.reason === 'string' && adaStatus.reason.length > 0);

  // Host snapshot no longer advertises gmail while the sole account is in reconnect.
  const snapAfter = await env.app.inject({ method: 'GET', url: '/api/host/snapshot', headers: hostHeaders });
  assert.equal(snapAfter.statusCode, 200, snapAfter.body);
  const googleCap = snapAfter.json().bots[0].capabilities.find(cap => cap.installationId === GOOGLE);
  assert.deepEqual(googleCap.effectiveConfig.products, []);
});
