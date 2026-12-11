import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { registerAuth } from '../../center-server/auth.js';
import { errorStatus } from '../../center-server/server.js';
import {
  CenterApiError,
  createCenterApi,
  createFetchCenterTransport,
} from '../src/center-admin/transport.ts';
import { api as centerWebApi, webTransport } from '../../center-web/api.ts';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const PASSWORD = 'owner-password-for-csrf-tests';

function ownerPasswordHash(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
}

function cookieOf(res, previous = '') {
  const raw = res.headers['set-cookie'];
  const cookies = (Array.isArray(raw) ? raw : [raw]).filter(Boolean).map(v => v.split(';')[0]);
  return cookies.length ? cookies.join('; ') : previous;
}

test('createFetchCenterTransport enforces x-csrf-token on POST/DELETE /api/session while keeping public QR endpoints exempt', async () => {
  const seen = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers);
    seen.push({
      method: init.method,
      url: String(url),
      csrf: headers.get('x-csrf-token'),
    });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const transport = createFetchCenterTransport();
    const api = createCenterApi(transport);

    // Without CSRF token: GET /api/session and public QR endpoints work; POST/DELETE /api/session fail closed.
    await api.getSession();
    await api.createQrLogin();
    await api.claimQrLogin('challenge-1', 'secret-1');
    await assert.rejects(
      () => api.login({ password: PASSWORD }),
      err => err instanceof CenterApiError && err.code === 'CSRF_INVALID' && err.status === 403,
    );
    await assert.rejects(
      () => api.logout(),
      err => err instanceof CenterApiError && err.code === 'CSRF_INVALID' && err.status === 403,
    );

    // With CSRF token: POST /api/session and DELETE /api/session send x-csrf-token.
    transport.setCsrfToken('tok-123');
    await api.login({ password: PASSWORD });
    await api.logout();

    assert.deepEqual(seen, [
      { method: 'GET', url: '/api/session', csrf: null },
      { method: 'POST', url: '/api/session/qr', csrf: null },
      { method: 'POST', url: '/api/session/qr/challenge-1/claim', csrf: null },
      { method: 'POST', url: '/api/session', csrf: 'tok-123' },
      { method: 'DELETE', url: '/api/session', csrf: 'tok-123' },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('center-web api password login and logout succeed end-to-end against center-server CSRF protection', async () => {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    let code = error.code;
    if (code === 'FST_CSRF_INVALID_TOKEN' || code === 'FST_CSRF_MISSING_SECRET') code = 'CSRF_INVALID';
    else if (error.statusCode === 429) code = 'RATE_LIMITED';
    else if (error.statusCode === 400 && !errorStatus[code]) code = 'INVALID_ARGUMENT';
    if (!errorStatus[code]) code = 'INTERNAL_ERROR';
    reply.code(errorStatus[code] || 500).send({ error: { code, message: error.message } });
  });
  await registerAuth(app, {
    sessionKey: randomBytes(32),
    ownerPasswordHash: ownerPasswordHash(PASSWORD),
  });
  await app.ready();

  let cookieJar = '';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    if (cookieJar) headers.cookie = cookieJar;
    const res = await app.inject({
      method: init.method || 'GET',
      url: String(url),
      headers,
      payload: typeof init.body === 'string' ? init.body : undefined,
    });
    cookieJar = cookieOf(res, cookieJar);
    return new Response(res.statusCode === 204 ? null : res.body, {
      status: res.statusCode,
      headers: {
        'content-type': res.headers['content-type'] || 'application/json',
      },
    });
  };

  try {
    webTransport.setCsrfToken(null);

    // Cold password login auto-bootstraps CSRF via GET /api/session and succeeds.
    const loggedIn = await centerWebApi.login({ password: PASSWORD });
    assert.equal(loggedIn.authenticated, true);
    assert.ok(loggedIn.csrfToken);
    assert.equal(webTransport.getCsrfToken(), loggedIn.csrfToken);

    // Authenticated session check passes.
    const active = await centerWebApi.session();
    assert.equal(active.authenticated, true);

    // Logout sends x-csrf-token on DELETE /api/session and clears state.
    await centerWebApi.logout();
    assert.equal(webTransport.getCsrfToken(), null);

    const afterLogout = await centerWebApi.session();
    assert.equal(afterLogout.authenticated, false);
    assert.ok(webTransport.getCsrfToken());

    // Wrong password returns 401 UNAUTHENTICATED (not 403 CSRF_INVALID).
    await assert.rejects(
      () => centerWebApi.login({ password: 'wrong-password' }),
      err => err instanceof CenterApiError && err.status === 401 && err.code === 'UNAUTHENTICATED',
    );
  } finally {
    webTransport.setCsrfToken(null);
    globalThis.fetch = originalFetch;
    await app.close();
  }
});
