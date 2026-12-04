import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openCenterStore } from '../../center-server/data/index.js';
import { assertPublicCredentialId } from '../../center-server/auth.js';
import {
  GOOGLE_SERVICE_CHOICES,
  GOOGLE_SETUP_INSTALLATION_ID,
  GOOGLE_SETUP_PRESENTATION_KIND,
  googleConsoleApiIds,
  googleEnableApisUrl,
} from '../../center-contract/google-workspace.js';
import {
  GOOGLE_ACCOUNTS_CREDENTIAL_ID,
  GOOGLE_CLIENT_CREDENTIAL_ID,
  openGoogleAccounts,
} from '../../center-server/google-workspace/accounts.js';
import { checkGoogleServices } from '../../center-server/google-workspace/scopes-readiness.js';
import { parseGoogleTokenEndpointIdToken } from '../../center-server/google-workspace/token-client.js';

const PUBLIC_URL = 'https://center.example.com';
const REDIRECT_URI = `${PUBLIC_URL}/api/oauth/google/callback`;
const CLIENT_ID = '123456-web.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-center-web-secret';
const OWNER = 'owner-1';
const SCOPE = 'https://www.googleapis.com/auth/';
const GMAIL = `${SCOPE}gmail.readonly`;
const CALENDAR = `${SCOPE}calendar.events`;
const CLIENT_FILE = JSON.stringify({ web: {
  client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uris: [REDIRECT_URI],
  auth_uri: 'https://ignored.example/authorize', token_uri: 'https://ignored.example/token',
} });

function idToken(claims, header) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'RS256', typ: 'JWT', ...header })}.${encode(claims)}.test-signature`;
}

function fixture(t) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-google-accounts-'));
  const encryptionKey = Buffer.alloc(32, 9);
  let now = 1_800_000_000_000;
  let tokenSeq = 0;
  const requests = { code: [], refresh: [], revoke: [], discovery: [] };
  const purged = [];
  const reconnectRequired = [];
  const connected = [];
  const fake = {
    account: { sub: 'sub-ada', email: 'Ada@Acme.dev' },
    scope: `openid email ${GMAIL}`,
    refresh: () => Response.json({ access_token: 'at-refreshed', expires_in: 3600 }),
    discover: (_url, id) => Response.json({ jsonrpc: '2.0', id, result: { tools: [] } }),
  };
  async function fetchImpl(url, init) {
    if (url === 'https://oauth2.googleapis.com/token') {
      const form = new URLSearchParams(init.body);
      if (form.get('grant_type') === 'authorization_code') {
        requests.code.push({ form, redirect: init.redirect });
        const nowSec = Math.floor(now / 1000);
        return Response.json({
          access_token: `at-${++tokenSeq}`, expires_in: 3600, scope: fake.scope,
          ...(!fake.omitRefreshToken && { refresh_token: `rt-${fake.account.sub}` }),
          id_token: idToken({
            iss: 'https://accounts.google.com', aud: CLIENT_ID, azp: CLIENT_ID,
            exp: nowSec + 3600, iat: nowSec, email_verified: true, ...fake.account, ...fake.claims,
          }, fake.header),
        });
      }
      assert.equal(form.get('grant_type'), 'refresh_token');
      requests.refresh.push(form);
      return fake.refresh();
    }
    if (url === 'https://oauth2.googleapis.com/revoke') {
      requests.revoke.push(new URLSearchParams(init.body).get('token'));
      if (fake.revokeOffline) throw new TypeError('offline');
      return Response.json({});
    }
    const rpc = JSON.parse(init.body);
    requests.discovery.push({ url, method: rpc.method, token: init.headers.Authorization });
    return fake.discover(url, rpc.id, init);
  }

  const env = {
    dataRoot,
    fake,
    requests,
    purged,
    reconnectRequired,
    connected,
    now: () => now,
    advance: ms => { now += ms; },
  };
  function open() {
    env.store = openCenterStore({ dataRoot, encryptionKey });
    env.accounts = openGoogleAccounts({
      store: env.store, publicUrl: PUBLIC_URL, fetchImpl, now: () => now,
      onPurgeGrant: grant => purged.push(grant),
      onReconnectRequired: grant => reconnectRequired.push(grant),
      onAccountConnected: info => connected.push(info),
    });
  }
  open();
  t.after(() => {
    env.accounts.close();
    env.store.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  env.reopen = () => {
    env.accounts.close();
    env.store.close();
    open();
  };
  env.configure = (options = { clientFile: CLIENT_FILE }) => env.accounts.manage('configure', options, OWNER);
  env.authorizeWith = async (input = { choices: ['gmail'] }) => {
    const started = await env.accounts.manage('authorize', input, OWNER);
    const url = new URL(started.authorizationUrl);
    return { ...started, url, callback: { state: url.searchParams.get('state'), code: 'test-code' } };
  };
  env.authorize = async (choices = ['gmail']) => env.authorizeWith({ choices });
  env.connect = async (choices) => {
    const { callback } = await env.authorize(choices);
    const result = await env.accounts.callback(callback);
    assert.equal(result.ok, true, result.error);
    return result.account;
  };
  return env;
}

test('owner-private OAuth uses fixed URLs, PKCE S256, one-use state and a five-minute lifetime', async (t) => {
  const env = fixture(t);
  const { accounts, requests } = env;
  assert.throws(() => openGoogleAccounts({ store: env.store, publicUrl: 'http://center.example.com' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(env.configure({ clientFile: JSON.stringify({ installed: {} }) }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(env.configure({ clientFile: JSON.stringify({ web: { refresh_token: 'user-token' } }) }), { code: 'INVALID_ARGUMENT' });
  const configured = await env.configure();
  assert.equal(configured.client.redirectUri, REDIRECT_URI);
  assert.ok(!JSON.stringify(configured).includes(CLIENT_SECRET));

  const flow = await env.authorize();
  assert.equal(flow.url.origin + flow.url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(flow.url.searchParams.get('redirect_uri'), REDIRECT_URI);
  assert.equal(flow.url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(flow.url.searchParams.get('access_type'), 'offline');
  assert.equal(flow.url.searchParams.has('code_verifier'), false);
  for (const action of ['flow', 'cancel']) {
    await assert.rejects(accounts.manage(action, { flowId: flow.flowId }, 'another-owner'), { code: 'NOT_FOUND' });
  }
  await assert.rejects(accounts.callback({ ...flow.callback, state: [flow.callback.state, flow.callback.state] }), { code: 'INVALID_ARGUMENT' });
  const result = await accounts.callback(flow.callback);
  assert.equal(result.phase, 'connected');
  assert.equal(result.account.email, 'ada@acme.dev');
  const [{ form, redirect }] = requests.code;
  assert.equal(redirect, 'error');
  assert.equal(form.get('code'), flow.callback.code);
  assert.equal(form.get('redirect_uri'), REDIRECT_URI);
  assert.equal(form.get('client_id'), CLIENT_ID);
  assert.equal(form.get('client_secret'), CLIENT_SECRET);
  const verifier = form.get('code_verifier');
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.equal(createHash('sha256').update(verifier, 'ascii').digest('base64url'), flow.url.searchParams.get('code_challenge'));
  await assert.rejects(accounts.callback(flow.callback), { code: 'INVALID_ARGUMENT' });

  const cancelled = await env.authorize();
  await accounts.manage('cancel', { flowId: cancelled.flowId }, OWNER);
  await assert.rejects(accounts.callback(cancelled.callback), { code: 'INVALID_ARGUMENT' });
  const expiring = await env.authorize();
  env.advance(5 * 60_000);
  await assert.rejects(accounts.callback(expiring.callback), { code: 'INVALID_STATE' });
  assert.equal(requests.code.length, 1);
});

test('OIDC validates endpoint provenance, JWS header and identity claims before storing a grant', async (t) => {
  const env = fixture(t);
  await env.configure();
  const nowMs = 1_800_000_000_000;
  assert.throws(() => parseGoogleTokenEndpointIdToken({ idToken: 'test.token.value' }, {
    expectedClientId: CLIENT_ID, nowMs,
  }), /untrusted ID token source/i);

  for (const [claims, header, message] of [
    [{}, { alg: 'none' }, /JWS algorithm/],
    [{}, { crit: ['exp'] }, /critical JWS/],
    [{}, { jwk: { kty: 'RSA' } }, /disallowed key material/],
    [{ iss: 'https://other.example' }, {}, /issuer/],
    [{ aud: 'other-client' }, {}, /audience/],
    [{ aud: [CLIENT_ID, 'other-client'], azp: undefined }, {}, /audience/],
    [{ azp: 'other-client' }, {}, /authorized party/],
    [{ exp: nowMs / 1000 }, {}, /expired/],
    [{ iat: nowMs / 1000 + 301 }, {}, /future/],
    [{ nbf: nowMs / 1000 + 301 }, {}, /not valid yet/],
    [{ sub: 'bad@subject' }, {}, /subject/],
    [{ email_verified: 'true' }, {}, /not verified/],
    [{ email: 'not-an-email' }, {}, /email address/],
  ]) {
    Object.assign(env.fake, { claims, header });
    const { callback } = await env.authorize();
    const result = await env.accounts.callback(callback);
    assert.equal(result.phase, 'failed');
    assert.match(result.error, message);
  }
  assert.deepEqual(env.accounts.status().accounts, []);
  assert.deepEqual(env.requests.discovery, []);
});

test('credentials are encrypted at rest, hidden from public IDs, and usable after restart', async (t) => {
  const env = fixture(t);
  await env.configure();
  await env.connect();
  const db = new DatabaseSync(join(env.dataRoot, 'center.sqlite'), { readOnly: true });
  try {
    const read = db.prepare('SELECT nonce, tag, ciphertext FROM credentials WHERE id = ?');
    for (const id of [GOOGLE_CLIENT_CREDENTIAL_ID, GOOGLE_ACCOUNTS_CREDENTIAL_ID]) {
      assert.throws(() => assertPublicCredentialId(id), { code: 'FORBIDDEN' });
      const row = read.get(id);
      const plaintext = env.store.resolveCredential(id);
      assert.ok(plaintext.includes(CLIENT_SECRET));
      assert.equal(row.nonce.length, 12);
      assert.equal(row.tag.length, 16);
      for (const secret of [CLIENT_SECRET, 'rt-sub-ada', 'at-1']) {
        assert.equal(Buffer.from(row.ciphertext).includes(secret), false);
      }
    }
  } finally {
    db.close();
  }
  assert.doesNotMatch(JSON.stringify(env.accounts.status()), /GOCSPX-|rt-sub-ada|at-1/);
  env.reopen();
  assert.equal(env.accounts.status().client.clientId, CLIENT_ID);
  assert.equal(await env.accounts.resolveGrant().getAccessToken(), 'at-1');
});

test('product union and grant resolution use granted scopes and only reveal eligible account choices', async (t) => {
  const env = fixture(t);
  const { accounts, fake } = env;
  await env.configure();
  assert.throws(() => accounts.resolveGrant(), { code: 'GOOGLE_ACCOUNT_NOT_CONNECTED' });
  await env.connect(['gmail', 'calendar', 'contacts']);
  assert.deepEqual(accounts.connectedProducts(), ['gmail']);
  assert.equal(accounts.resolveGrant(undefined, { product: 'gmail' }).sub, 'sub-ada');

  for (const [sub, email, scope] of [
    ['sub-bob', 'bob@acme.dev', `${GMAIL} ${SCOPE}spreadsheets.readonly`],
    ['sub-carol', 'carol@acme.dev', GMAIL],
    ['sub-dan', 'dan@acme.dev', CALENDAR],
  ]) {
    Object.assign(fake, { account: { sub, email }, scope });
    await env.connect(['gmail', 'calendar', 'files']);
  }
  assert.deepEqual(accounts.connectedProducts(), ['calendar', 'gmail', 'sheets']);
  assert.equal(accounts.resolveGrant(undefined, { product: 'calendar' }).sub, 'sub-dan');
  const allowedAccounts = new Set(['ADA@ACME.DEV', 'sub-bob', 'sub-dan']);
  assert.throws(() => accounts.resolveGrant(undefined, { product: 'gmail', allowedAccounts }), {
    code: 'GOOGLE_ACCOUNT_AMBIGUOUS', accounts: [
      { id: 'sub-ada', email: 'ada@acme.dev', status: 'connected' },
      { id: 'sub-bob', email: 'bob@acme.dev', status: 'connected' },
    ],
  });
  assert.throws(() => accounts.resolveGrant('sub-carol', { product: 'gmail', allowedAccounts }), { code: 'FORBIDDEN' });
  assert.throws(() => accounts.resolveGrant('sub-dan', { product: 'gmail' }), { code: 'GOOGLE_SCOPE_DENIED' });
  assert.equal(accounts.resolveGrant('BOB@ACME.DEV').sub, 'sub-bob');
  assert.equal(accounts.getGrantBySub('sub-bob').email, 'bob@acme.dev');
  assert.equal(accounts.getGrantBySub('SUB-BOB'), null);
  assert.equal(accounts.getGrantBySub('bob@acme.dev'), null);
});

test('concurrent refreshes are single-flight; only a permanent invalid_grant marks the account for reconnect', async (t) => {
  const env = fixture(t);
  const { accounts, fake, requests, purged, reconnectRequired } = env;
  await env.configure();
  await env.connect();
  const grant = accounts.resolveGrant();
  const refreshing = Promise.withResolvers();
  fake.refresh = () => refreshing.promise;
  env.advance(58 * 60_000);
  const tokens = Promise.all([grant.getAccessToken(), grant.getAccessToken()]);
  assert.equal(requests.refresh.length, 1);
  assert.equal(requests.refresh[0].get('refresh_token'), 'rt-sub-ada');
  refreshing.resolve(Response.json({ access_token: 'at-new', expires_in: 3600 }));
  assert.deepEqual(await tokens, ['at-new', 'at-new']);

  for (const failure of [
    () => { throw new TypeError('offline'); },
    () => Response.json({ error: 'invalid_grant' }, { status: 429 }),
    () => Response.json({ error: 'access_denied' }, { status: 403 }),
  ]) {
    fake.refresh = failure;
    await assert.rejects(grant.getAccessToken(true), { code: 'GOOGLE_UNAVAILABLE' });
    assert.ok(accounts.getGrantBySub('sub-ada'));
    assert.equal(await grant.getAccessToken(), 'at-new');
    assert.deepEqual(purged, []);
    assert.deepEqual(reconnectRequired, []);
    assert.deepEqual(requests.revoke, []);
  }

  // Client credential errors (e.g. rotated/wrong secret) must NOT pause/purge the grant or revoke tokens.
  fake.refresh = () => Response.json({ error: 'invalid_client' }, { status: 401 });
  await assert.rejects(grant.getAccessToken(true), { code: 'GOOGLE_AUTH_FAILED' });
  assert.ok(accounts.getGrantBySub('sub-ada'));
  assert.deepEqual(purged, []);
  assert.deepEqual(reconnectRequired, []);
  assert.deepEqual(requests.revoke, []);

  fake.refresh = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  await assert.rejects(grant.getAccessToken(true), { code: 'GOOGLE_RECONNECT_REQUIRED' });
  assert.equal(accounts.getGrantBySub('sub-ada'), null);
  assert.deepEqual(accounts.connectedProducts(), []);
  assert.deepEqual(purged, []);
  assert.deepEqual(requests.revoke, []);
  assert.deepEqual(reconnectRequired, [{ sub: 'sub-ada', email: 'ada@acme.dev', reason: 'invalid_grant' }]);
  const [pausedAccount] = accounts.status().accounts;
  assert.equal(pausedAccount.id, 'sub-ada');
  assert.equal(pausedAccount.email, 'ada@acme.dev');
  assert.equal(pausedAccount.status, 'reconnect');
  assert.match(pausedAccount.reason, /Google access ended/i);
  const stored = JSON.parse(env.store.resolveCredential(GOOGLE_ACCOUNTS_CREDENTIAL_ID)).accounts['sub-ada'];
  assert.equal(stored.status, 'reconnect');
  assert.notEqual(stored.grantId, grant.grantId);
  assert.equal(Object.hasOwn(stored, 'accessToken'), false);
  assert.equal(Object.hasOwn(stored, 'refreshToken'), false);
  assert.equal(Object.hasOwn(stored, 'expiresAt'), false);
  await assert.rejects(grant.getAccessToken(), { code: 'GOOGLE_ACCOUNT_NOT_FOUND' });
});

test('stale refresh results cannot overwrite or mark reconnect on a reauthorized grant with the same refresh token', async (t) => {
  for (const [name, response] of [
    ['successful refresh', () => Response.json({ access_token: 'at-stale', expires_in: 3600 })],
    ['permanent refresh error', () => Response.json({ error: 'invalid_grant' }, { status: 400 })],
  ]) {
    await t.test(name, async (subtest) => {
      const env = fixture(subtest);
      const { accounts, fake, purged, reconnectRequired } = env;
      await env.configure();
      await env.connect();
      const staleGrant = accounts.resolveGrant();
      const refreshing = Promise.withResolvers();
      fake.refresh = () => refreshing.promise;
      const stale = assert.rejects(staleGrant.getAccessToken(true), { code: 'GOOGLE_ACCOUNT_NOT_FOUND' });
      fake.omitRefreshToken = true;
      await env.connect();
      refreshing.resolve(response());
      await stale;
      assert.equal(await accounts.resolveGrant().getAccessToken(), 'at-2');
      assert.equal(accounts.status().accounts[0].status, 'connected');
      assert.deepEqual(purged, []);
      assert.deepEqual(reconnectRequired, []);
    });
  }
});

test('invalid_grant pauses account without remote revoke, advances listeningSinceMs only on reconnect, and explicit remove purges', async (t) => {
  const env = fixture(t);
  const { accounts, fake, requests, purged, reconnectRequired, connected } = env;
  const cancelledEventsCalls = [];
  const advancedListeningCalls = [];
  const origCancelEvents = env.store.cancelPendingGoogleAccountEvents;
  const origAdvanceListening = env.store.advanceGoogleAccountListeningSince;
  env.store.cancelPendingGoogleAccountEvents = (args) => {
    cancelledEventsCalls.push(args);
    return origCancelEvents?.(args);
  };
  env.store.advanceGoogleAccountListeningSince = (args) => {
    advancedListeningCalls.push(args);
    return origAdvanceListening?.(args);
  };

  await env.configure();
  await env.connect(['gmail']);
  assert.deepEqual(connected, [{ sub: 'sub-ada', email: 'ada@acme.dev', reconnected: false }]);
  assert.equal(accounts.getGrantBySub('sub-ada').listeningSinceMs, undefined);
  assert.deepEqual(advancedListeningCalls, []);

  env.advance(30_000);
  const markedAt = env.now();
  const initialGrant = accounts.resolveGrant('sub-ada', { product: 'gmail' });
  fake.refresh = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  await assert.rejects(initialGrant.getAccessToken(true), { code: 'GOOGLE_RECONNECT_REQUIRED' });
  assert.deepEqual(requests.revoke, []);
  assert.deepEqual(purged, []);
  assert.deepEqual(reconnectRequired, [{ sub: 'sub-ada', email: 'ada@acme.dev', reason: 'invalid_grant' }]);
  assert.equal(cancelledEventsCalls.length, 1);
  assert.equal(cancelledEventsCalls[0].sub, 'sub-ada');
  assert.equal(cancelledEventsCalls[0].email, 'ada@acme.dev');
  assert.equal(cancelledEventsCalls[0].reason, 'GOOGLE_RECONNECT_REQUIRED');
  assert.equal(cancelledEventsCalls[0].nowMs, markedAt);
  assert.equal(accounts.status().accounts[0].status, 'reconnect');
  assert.equal(accounts.getGrantBySub('sub-ada'), null);

  env.advance(60_000);
  const reconnectAt = env.now();
  const reconnectFlow = await env.authorizeWith({ account: 'sub-ada', choices: ['gmail'] });
  const reconnectResult = await accounts.callback(reconnectFlow.callback);
  assert.equal(reconnectResult.ok, true);
  assert.equal(reconnectResult.account.status, 'connected');
  assert.equal(reconnectResult.account.reason, undefined);
  assert.equal(accounts.getGrantBySub('sub-ada').listeningSinceMs, reconnectAt);
  assert.equal(accounts.resolveGrant('sub-ada', { product: 'gmail' }).listeningSinceMs, reconnectAt);
  assert.equal(accounts.listGrantsForProduct('gmail')[0].listeningSinceMs, reconnectAt);
  assert.deepEqual(advancedListeningCalls, [{
    sub: 'sub-ada',
    email: 'ada@acme.dev',
    listeningSinceMs: reconnectAt,
    nowMs: reconnectAt,
  }]);
  assert.deepEqual(connected.at(-1), { sub: 'sub-ada', email: 'ada@acme.dev', reconnected: true });

  // Expanding scopes on an already connected account must NOT reset listeningSinceMs.
  env.advance(120_000);
  fake.scope = `openid email ${GMAIL} ${CALENDAR}`;
  const expandFlow = await env.authorizeWith({ account: 'sub-ada', choices: ['gmail', 'calendar'] });
  const expandResult = await accounts.callback(expandFlow.callback);
  assert.equal(expandResult.ok, true);
  assert.equal(accounts.getGrantBySub('sub-ada').listeningSinceMs, reconnectAt);
  assert.equal(advancedListeningCalls.length, 1);
  assert.deepEqual(connected.at(-1), { sub: 'sub-ada', email: 'ada@acme.dev', reconnected: false });
  assert.deepEqual(accounts.connectedProducts(), ['calendar', 'gmail']);

  // Explicit remove on a reconnect account purges without remote revoke (no tokens left).
  const liveGrant = accounts.resolveGrant('sub-ada');
  fake.refresh = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  await assert.rejects(liveGrant.getAccessToken(true), { code: 'GOOGLE_RECONNECT_REQUIRED' });
  assert.equal(accounts.status().accounts[0].status, 'reconnect');
  const removedReconnect = await accounts.manage('remove', { account: 'sub-ada' }, OWNER);
  assert.equal(removedReconnect.removed, true);
  assert.equal(removedReconnect.revoked, null);
  assert.equal(removedReconnect.revokeStatus, 'no-token');
  assert.deepEqual(requests.revoke, []);
  assert.deepEqual(purged, [{ sub: 'sub-ada', email: 'ada@acme.dev', reason: 'removed' }]);
  assert.deepEqual(accounts.status().accounts, []);

  // Explicit remove on a connected account purges and calls remote revoke.
  fake.scope = `openid email ${GMAIL}`;
  await env.connect(['gmail']);
  const removedConnected = await accounts.manage('remove', { account: 'sub-ada' }, OWNER);
  assert.equal(removedConnected.removed, true);
  assert.equal(removedConnected.revoked, true);
  assert.equal(removedConnected.revokeStatus, 'revoked');
  assert.deepEqual(requests.revoke, ['rt-sub-ada']);
  assert.deepEqual(purged.at(-1), { sub: 'sub-ada', email: 'ada@acme.dev', reason: 'removed' });
  assert.deepEqual(accounts.status().accounts, []);
});

test('authorize bound to an existing account rejects a different Google subject without DB write or remote revoke', async (t) => {
  const env = fixture(t);
  const { accounts, fake, requests } = env;
  await env.configure();
  await env.connect(['gmail']);
  const adaGrantBefore = accounts.getGrantBySub('sub-ada');
  fake.account = { sub: 'sub-bob', email: 'bob@acme.dev' };
  await env.connect(['gmail']);
  const bobGrantBefore = accounts.getGrantBySub('sub-bob');

  // Target account A is connected; callback returns B's sub.
  const discoveryBefore = requests.discovery.length;
  const connectedFlow = await env.authorizeWith({ account: 'sub-ada', choices: ['gmail', 'calendar'] });
  fake.account = { sub: 'sub-bob', email: 'bob@acme.dev' };
  fake.scope = `openid email ${GMAIL} ${CALENDAR}`;
  const connectedMismatch = await accounts.callback(connectedFlow.callback);
  assert.equal(connectedMismatch.ok, false);
  assert.equal(connectedMismatch.phase, 'failed');
  assert.match(connectedMismatch.error, /bob@acme\.dev.*ada@acme\.dev/i);
  assert.deepEqual(requests.revoke, []);
  assert.equal(requests.discovery.length, discoveryBefore);
  assert.equal(accounts.getGrantBySub('sub-ada').grantId, adaGrantBefore.grantId);
  assert.equal(accounts.getGrantBySub('sub-bob').grantId, bobGrantBefore.grantId);
  assert.deepEqual(accounts.connectedProducts(), ['gmail']);
  const inspected = await accounts.manage('flow', { flowId: connectedFlow.flowId }, OWNER);
  assert.equal(inspected.phase, 'failed');
  assert.equal(inspected.error, connectedMismatch.error);

  // Target account A is in reconnect state; callback returns B's sub.
  fake.refresh = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  await assert.rejects(adaGrantBefore.getAccessToken(true), { code: 'GOOGLE_RECONNECT_REQUIRED' });
  assert.equal(accounts.status().accounts.find(a => a.id === 'sub-ada').status, 'reconnect');
  const reconnectFlow = await env.authorizeWith({ account: 'ada@acme.dev', choices: ['gmail'] });
  fake.account = { sub: 'sub-bob', email: 'bob@acme.dev' };
  fake.scope = `openid email ${GMAIL}`;
  const reconnectMismatch = await accounts.callback(reconnectFlow.callback);
  assert.equal(reconnectMismatch.ok, false);
  assert.equal(reconnectMismatch.phase, 'failed');
  assert.match(reconnectMismatch.error, /bob@acme\.dev.*ada@acme\.dev/i);
  assert.deepEqual(requests.revoke, []);
  assert.equal(accounts.status().accounts.find(a => a.id === 'sub-ada').status, 'reconnect');
  assert.equal(accounts.getGrantBySub('sub-bob').grantId, bobGrantBefore.grantId);
  assert.equal(await accounts.getGrantBySub('sub-bob').getAccessToken(), 'at-2');

  // Two concurrent reconnect flows for A: the second is superseded cleanly without revoking the winner.
  const firstFlow = await env.authorizeWith({ account: 'sub-ada', choices: ['gmail'] });
  const secondFlow = await env.authorizeWith({ account: 'sub-ada', choices: ['gmail'] });
  fake.account = { sub: 'sub-ada', email: 'ada@acme.dev' };
  const firstResult = await accounts.callback(firstFlow.callback);
  assert.equal(firstResult.ok, true);
  const wonGrantId = accounts.getGrantBySub('sub-ada').grantId;
  const secondResult = await accounts.callback(secondFlow.callback);
  assert.equal(secondResult.ok, false);
  assert.equal(secondResult.phase, 'failed');
  assert.match(secondResult.error, /state changed/i);
  assert.deepEqual(requests.revoke, []);
  assert.equal(accounts.getGrantBySub('sub-ada').grantId, wonGrantId);
});

test('single-process remove races cancel targeted, anonymous, and in-flight flows while allowing post-remove sign-in', async (t) => {
  await t.test('authorize({ account: A }) then remove(A) cancels flow immediately and rejects callback', async (subtest) => {
    const env = fixture(subtest);
    await env.configure();
    await env.connect(['gmail']);
    const targeted = await env.authorizeWith({ account: 'sub-ada', choices: ['gmail'] });
    await env.accounts.manage('remove', { account: 'sub-ada' }, OWNER);
    const flowState = await env.accounts.manage('flow', { flowId: targeted.flowId }, OWNER);
    assert.equal(flowState.phase, 'cancelled');
    assert.match(flowState.error, /removed/i);
    await assert.rejects(env.accounts.callback(targeted.callback), { code: 'INVALID_ARGUMENT' });
    assert.deepEqual(env.accounts.status().accounts, []);
  });

  await t.test('plain authorize() then remove(A) rejects late callback for removed sub via removedAtBySub', async (subtest) => {
    const env = fixture(subtest);
    await env.configure();
    await env.connect(['gmail']);
    const anonymous = await env.authorize(['gmail']);
    await env.accounts.manage('remove', { account: 'sub-ada' }, OWNER);
    const discoveryBefore = env.requests.discovery.length;
    const late = await env.accounts.callback(anonymous.callback);
    assert.equal(late.ok, false);
    assert.equal(late.phase, 'cancelled');
    assert.match(late.error, /removed/i);
    assert.equal(env.requests.discovery.length, discoveryBefore);
    assert.deepEqual(env.accounts.status().accounts, []);
  });

  await t.test('callback in-flight inside checkGoogleServices when remove(A) runs is aborted and blocked from writing A back', async (subtest) => {
    const env = fixture(subtest);
    await env.configure();
    await env.connect(['gmail']);
    const entered = Promise.withResolvers();
    let probeSignal = null;
    env.fake.discover = (_url, _id, init) => {
      probeSignal = init.signal;
      entered.resolve();
      return new Promise((_resolve, reject) => {
        if (init.signal.aborted) {
          reject(init.signal.reason ?? new Error('Aborted'));
          return;
        }
        init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('Aborted')), { once: true });
      });
    };
    const flow = await env.authorize(['gmail']);
    const pendingCallback = env.accounts.callback(flow.callback);
    await entered.promise;
    assert.equal(probeSignal.aborted, false);
    await env.accounts.manage('remove', { account: 'sub-ada' }, OWNER);
    assert.equal(probeSignal.aborted, true);
    const result = await pendingCallback;
    assert.equal(result.ok, false);
    assert.equal(result.phase, 'cancelled');
    assert.deepEqual(env.accounts.status().accounts, []);
  });

  await t.test('fresh authorize() started after remove(A) at the same clock timestamp succeeds and stale flow does not revoke it', async (subtest) => {
    const env = fixture(subtest);
    await env.configure();
    await env.connect(['gmail']);
    const preRemove = await env.authorize(['gmail']);
    await env.accounts.manage('remove', { account: 'sub-ada' }, OWNER);
    const postRemove = await env.authorize(['gmail']);
    const reconnected = await env.accounts.callback(postRemove.callback);
    assert.equal(reconnected.ok, true);
    assert.equal(reconnected.phase, 'connected');
    const liveGrantId = env.accounts.getGrantBySub('sub-ada').grantId;
    env.requests.revoke.length = 0;
    const staleResult = await env.accounts.callback(preRemove.callback);
    assert.equal(staleResult.ok, false);
    assert.equal(staleResult.phase, 'cancelled');
    assert.deepEqual(env.requests.revoke, []);
    assert.equal(env.accounts.getGrantBySub('sub-ada').grantId, liveGrantId);
  });
});

test('same-email subject replacement and explicit remove purge the correct grants even if remote revoke fails', async (t) => {
  const env = fixture(t);
  const { accounts, fake, purged, requests } = env;
  await env.configure();
  await env.connect();
  const previous = accounts.getGrantBySub('sub-ada');
  fake.account = { sub: 'sub-new', email: 'ADA@ACME.DEV' };
  await env.connect();
  assert.equal(accounts.getGrantBySub('sub-ada'), null);
  await assert.rejects(previous.getAccessToken(), { code: 'GOOGLE_ACCOUNT_NOT_FOUND' });
  assert.equal(accounts.resolveGrant('ada@acme.dev').sub, 'sub-new');
  assert.deepEqual(purged, [{ sub: 'sub-ada', email: 'ada@acme.dev', reason: 'replaced' }]);

  await assert.rejects(accounts.manage('remove', { account: 'sub-new', revoke: false }, OWNER), { code: 'INVALID_ARGUMENT' });
  fake.revokeOffline = true;
  const removed = await accounts.manage('remove', { account: 'sub-new' }, OWNER);
  assert.equal(removed.removed, true);
  assert.equal(removed.revoked, false);
  assert.equal(removed.revokeStatus, 'failed');
  assert.deepEqual(purged.at(-1), { sub: 'sub-new', email: 'ada@acme.dev', reason: 'removed' });
  assert.deepEqual(requests.revoke, ['rt-sub-ada', 'rt-sub-new']);
  assert.deepEqual(accounts.status().accounts, []);
});

test('readiness probes authorized products with MCP tools/list only and classifies permission and disabled API', async (t) => {
  const env = fixture(t);
  const { accounts, fake, requests } = env;
  await env.configure({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  fake.scope = `openid email ${GMAIL} ${CALENDAR}`;
  fake.discover = (url, id) => url.includes('calendarmcp')
    ? Response.json({ error: { message: 'Calendar MCP API is disabled' } }, { status: 403 })
    : Response.json({ jsonrpc: '2.0', id, result: { tools: [] } });
  const account = await env.connect(['gmail', 'calendar', 'contacts']);
  assert.deepEqual(account.services.map(({ service, state }) => [service, state]), [
    ['gmail', 'ready'], ['calendar', 'api-disabled'], ['contacts', 'needs-permission'],
  ]);
  const calendarEnable = new URL(account.services.find(({ service }) => service === 'calendar').enableUrl);
  assert.equal(calendarEnable.pathname, '/flows/enableapi');
  assert.equal(calendarEnable.searchParams.get('apiid'), 'calendarmcp.googleapis.com,calendar-json.googleapis.com');
  const expected = ['gmail', 'calendar'].map(product => ({
    url: `https://${product}mcp.googleapis.com/mcp/v1`, method: 'tools/list', token: 'Bearer at-1',
  }));
  assert.deepEqual(requests.discovery, expected);
  const checked = await accounts.manage('check', { account: account.id }, OWNER);
  assert.equal(checked.account.id, account.id);
  assert.deepEqual(requests.discovery.slice(expected.length), expected);
  assert.equal(requests.code.length, 1);
  assert.deepEqual(requests.refresh, []);
});

test('contacts sign-in requests userinfo.profile for get_user_profile without granting contacts on profile alone', async (t) => {
  const env = fixture(t);
  await env.configure({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const gmailFlow = await env.authorize(['gmail']);
  const gmailScopes = gmailFlow.url.searchParams.get('scope').split(' ');
  assert.equal(gmailScopes.includes(`${SCOPE}userinfo.profile`), false);

  const contactsFlow = await env.authorize(['contacts']);
  const contactsScopes = contactsFlow.url.searchParams.get('scope').split(' ');
  assert.equal(contactsScopes.includes(`${SCOPE}userinfo.profile`), true);
  assert.equal(contactsScopes.includes(`${SCOPE}contacts.readonly`), true);
  assert.equal(contactsScopes.includes(`${SCOPE}directory.readonly`), true);

  // Granting only userinfo.profile must not mark Contacts as granted.
  env.fake.scope = `openid email ${SCOPE}userinfo.profile`;
  const account = await env.connect(['contacts']);
  assert.deepEqual(account.services.map(({ service, state }) => [service, state]), [
    ['contacts', 'needs-permission'],
  ]);
  assert.deepEqual(env.accounts.connectedProducts(), []);
});

test('readiness surfaces actionable invalid-client state when Google MCP rejects a non-agentic OAuth client with HTTP 403', async (t) => {
  const env = fixture(t);
  await env.configure({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  env.fake.scope = `openid email ${GMAIL} ${CALENDAR}`;
  env.fake.discover = (url) => url.includes('gmailmcp')
    ? Response.json({ error: { message: 'OAuth client is not configured for an AI-powered agent (is_agentic=false).' } }, { status: 403 })
    : Response.json({ error: { status: 'PERMISSION_DENIED', message: 'The caller does not have permission' } }, { status: 403 });

  const account = await env.connect(['gmail', 'calendar']);
  const gmail = account.services.find(({ service }) => service === 'gmail');
  const calendar = account.services.find(({ service }) => service === 'calendar');
  assert.equal(gmail.state, 'invalid-client');
  assert.equal(
    gmail.detail,
    'Google rejected this OAuth client for MCP access. Create a Web application OAuth client with "Use this client for an AI-powered agent" enabled and import it in Center.',
  );
  assert.equal(calendar.state, 'error');
  assert.match(calendar.detail, /HTTP 403/);
  assert.match(calendar.detail, /Use this client for an AI-powered agent/);
  assert.match(calendar.detail, /MCP API and base API/i);

  const rechecked = await env.accounts.manage('check', { account: account.id }, OWNER);
  assert.equal(rechecked.account.services.find(({ service }) => service === 'gmail').state, 'invalid-client');
});

test('checkGoogleServices maps HTTP 403 and HTTP 400 AI-powered agent / is_agentic probes to invalid-client', async () => {
  const expectedDetail = 'Google rejected this OAuth client for MCP access. Create a Web application OAuth client with "Use this client for an AI-powered agent" enabled and import it in Center.';
  const services = await checkGoogleServices({
    http: async (url) => {
      if (url.includes('gmailmcp')) {
        return Response.json(
          { error: { message: 'OAuth client is not configured for an AI-powered agent.' } },
          { status: 403 },
        );
      }
      if (url.includes('calendarmcp')) {
        return Response.json(
          { error: { reason: 'is_agentic', message: 'Client is not configured as agentic.' } },
          { status: 400 },
        );
      }
      return Response.json(
        { error: { status: 'INVALID_ARGUMENT', message: 'Malformed request payload.' } },
        { status: 400 },
      );
    },
    accessToken: 'at-invalid-client-test',
    grantedScopes: [GMAIL, CALENDAR, `${SCOPE}drive.file`],
    choices: ['gmail', 'calendar'],
  });

  const byService = Object.fromEntries(services.map((entry) => [entry.service, entry]));
  assert.equal(services.length, 3);
  assert.deepEqual(byService.gmail, { service: 'gmail', state: 'invalid-client', detail: expectedDetail });
  assert.deepEqual(byService.calendar, { service: 'calendar', state: 'invalid-client', detail: expectedDetail });
  assert.equal(byService.drive.state, 'error');
  assert.match(byService.drive.detail, /HTTP 400/);

  const [rpcRejected] = await checkGoogleServices({
    http: async (_url, init) => {
      const { id } = JSON.parse(init.body);
      return Response.json(
        { jsonrpc: '2.0', id, error: { code: -32600, message: 'Bad client', data: { reason: 'is_agentic' } } },
        { status: 400 },
      );
    },
    accessToken: 'at-invalid-client-rpc',
    grantedScopes: [GMAIL],
    choices: ['gmail'],
  });
  assert.deepEqual(rpcRejected, { service: 'gmail', state: 'invalid-client', detail: expectedDetail });
});

test('googleConsoleApiIds always includes people.googleapis.com alongside selected MCP and base APIs in deterministic order', () => {
  assert.equal(GOOGLE_SETUP_INSTALLATION_ID, 'host.google-setup');
  assert.equal(GOOGLE_SETUP_PRESENTATION_KIND, 'google-setup');

  const expectedGmailCalendar = [
    'gmailmcp.googleapis.com',
    'gmail.googleapis.com',
    'calendarmcp.googleapis.com',
    'calendar-json.googleapis.com',
    'people.googleapis.com',
  ];
  assert.deepEqual(googleConsoleApiIds(['gmail', 'calendar']), expectedGmailCalendar);
  assert.deepEqual(googleConsoleApiIds(['calendar', 'gmail', 'gmail']), expectedGmailCalendar);
  assert.deepEqual(googleConsoleApiIds([]), ['people.googleapis.com']);
  assert.deepEqual(googleConsoleApiIds(GOOGLE_SERVICE_CHOICES), [
    'gmailmcp.googleapis.com',
    'gmail.googleapis.com',
    'calendarmcp.googleapis.com',
    'calendar-json.googleapis.com',
    'drivemcp.googleapis.com',
    'drive.googleapis.com',
    'docsmcp.googleapis.com',
    'docs.googleapis.com',
    'sheetsmcp.googleapis.com',
    'sheets.googleapis.com',
    'people.googleapis.com',
  ]);

  const enableUrl = new URL(googleEnableApisUrl(['gmail', 'calendar'], 'pibot-demo-1'));
  assert.equal(enableUrl.origin, 'https://console.cloud.google.com');
  assert.equal(enableUrl.pathname, '/flows/enableapi');
  assert.equal(enableUrl.searchParams.get('apiid'), expectedGmailCalendar.join(','));
  assert.equal(enableUrl.searchParams.get('project'), 'pibot-demo-1');
});
