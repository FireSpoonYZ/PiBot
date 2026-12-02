import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CENTER_FILE_MCP_MAX_BYTES,
  CENTER_FILE_MCP_PART_MAX_BYTES,
} from '../../center-contract/files.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerAuth } from '../../center-server/auth.js';
import { hashOwnerPassword } from '../../center-server/config.js';
import { openCenterFiles } from '../../center-server/files.js';
import { registerRoutes } from '../../center-server/routes.js';
import { openOperations } from '../../center-server/operations/index.js';
import { OPERATION_ERROR_MESSAGES } from '../../center-server/operations/errors.js';
import { errorStatus, registerRemoteMcpIfEnabled } from '../../center-server/server.js';
import { MCP_OAUTH_PATHS } from '../../center-server/mcp/oauth.js';

// Fastify and @fastify/multipart are installed in center-server/package.json.
const centerRequire = createRequire(new URL('../../center-server/package.json', import.meta.url));
const Fastify = centerRequire('fastify');
const multipart = centerRequire('@fastify/multipart');

const OWNER_PASSWORD = 'owner-password-for-center-files-tests';
const PUBLIC_URL = 'https://center.example.test';
const MCP_RESOURCE = `${PUBLIC_URL}/mcp`;
const PNG_1X1_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1cAAAAASUVORK5CYII=',
  'base64',
);

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function cookieOf(res, previous = '') {
  const raw = typeof res.headers?.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : res.headers?.['set-cookie'];
  const list = (Array.isArray(raw) ? raw : [raw])
    .filter(Boolean)
    .map((value) => String(value).split(';')[0]);
  return list.length ? list.join('; ') : previous;
}

function removeDirSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  const finalValue = await predicate();
  if (finalValue) return finalValue;
  throw new Error(`Timed out waiting for ${label}`);
}

function buildMultipartBody(bytes, { filename = 'upload.bin', fieldName = 'file' } = {}) {
  const boundary = `----pibotCenterFiles${randomBytes(8).toString('hex')}`;
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n',
    'utf8',
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    boundary,
    header,
    footer,
    body: Buffer.concat([header, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes), footer]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function openSseStream(url, headers = {}) {
  const events = [];
  let buffer = '';
  let ended = false;
  let statusCode = 0;

  const req = http.request(url, {
    method: 'GET',
    agent: false,
    headers,
  });
  req.on('error', () => {
    ended = true;
  });

  const connected = new Promise((resolve, reject) => {
    req.once('error', reject);
    req.once('response', (res) => {
      statusCode = res.statusCode ?? 0;
      res.setEncoding('utf8');
      res.on('error', () => {
        ended = true;
      });
      res.on('data', (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const raw = buffer.slice(0, idx);
          const sep = /^\r?\n\r?\n/.exec(buffer.slice(idx))[0];
          buffer = buffer.slice(idx + sep.length);
          let eventName = 'message';
          const dataLines = [];
          for (const line of raw.split(/\r?\n/)) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          events.push({ event: eventName, data: dataLines.join('\n'), raw });
        }
      });
      res.once('end', () => {
        ended = true;
      });
      res.once('close', () => {
        ended = true;
      });
      resolve({ statusCode, res });
    });
  });
  req.end();

  return {
    connected,
    events,
    get statusCode() {
      return statusCode;
    },
    get ended() {
      return ended;
    },
    count(eventName) {
      return events.filter((e) => e.event === eventName).length;
    },
    close() {
      ended = true;
      req.destroy();
    },
  };
}

/**
 * Starts a real listening Fastify Center server wired identically to `openCenterServer`
 * (using the real store, host bridge, auth, multipart, Center Files service, routes,
 * operations, errorStatus handler, and optional remote MCP OAuth + MCP server), while
 * omitting `initializeBuiltinPlugins` so tests run in clean checkouts without `build/`.
 */
async function openTestCenter({ mcpClients = [] } = {}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-center-files-test-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({
    dataRoot,
    store,
    relay: { getStatus: () => ({ onlineDeviceIds: [] }) },
  });
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  app.addHook('onRequest', (req, reply, done) => {
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    done();
  });
  app.setErrorHandler((error, _req, reply) => {
    let code = error.code;
    if (code === 'FST_CSRF_INVALID_TOKEN' || code === 'FST_CSRF_MISSING_SECRET') code = 'CSRF_INVALID';
    else if (error.statusCode === 429) code = 'RATE_LIMITED';
    else if (error.statusCode === 413 && !Object.hasOwn(errorStatus, code)) code = 'PAYLOAD_TOO_LARGE';
    else if (error.statusCode === 400 && !Object.hasOwn(errorStatus, code)) code = 'INVALID_ARGUMENT';
    else if (['OFFLINE', 'NOT_CONNECTED', 'DISCONNECTED', 'CONNECT_FAILED'].includes(code)) code = 'DEVICE_OFFLINE';
    if (!Object.hasOwn(errorStatus, code)) code = 'INTERNAL_ERROR';
    const message = code === 'AGY_HISTORY_CHANGED'
      ? OPERATION_ERROR_MESSAGES[code]
      : code === 'INTERNAL_ERROR'
        ? 'Internal error'
        : code.replaceAll('_', ' ').toLowerCase();
    reply.code(errorStatus[code] || 500).send({ error: { code, message } });
  });

  let files;
  let routes;
  let mcpOAuth = null;
  try {
    await registerAuth(app, {
      sessionKey: randomBytes(32),
      ownerPasswordHash: hashOwnerPassword(OWNER_PASSWORD),
      onOwnerLogout: (ownerSessionId) => files?.closeOwnerSession?.(ownerSessionId),
    });
    await app.register(multipart, { limits: { files: 1, fileSize: 100 * 1024 * 1024, fields: 0 } });
    files = openCenterFiles({
      dataRoot,
      store,
      notifyAll: (event) => routes?.notifyAll?.(event),
    });
    routes = registerRoutes(app, {
      store,
      packages: {},
      bridge,
      execution: {},
      oauth: {},
      linkUrl: 'wss://center.example.test/v1/link',
      turns: {},
      catalog: { status: () => ({ source: 'test' }) },
      publicUrl: PUBLIC_URL,
      files,
      createOperations: openOperations,
    });
    if (mcpClients.length > 0) {
      mcpOAuth = await registerRemoteMcpIfEnabled(app, {
        mcpEnabled: true,
        mcpClients,
        publicOrigin: PUBLIC_URL,
        operations: routes.operations,
      });
    }
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    async function request(urlPath, { method = 'GET', headers = {}, body } = {}) {
      const reqHeaders = { ...headers };
      let payload = body;
      if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string') {
        payload = JSON.stringify(body);
        if (!reqHeaders['content-type']) reqHeaders['content-type'] = 'application/json';
      }
      return fetch(new URL(urlPath, baseUrl), {
        method,
        headers: reqHeaders,
        redirect: 'manual',
        ...(payload !== undefined ? { body: payload } : {}),
      });
    }

    async function loginOwner() {
      const first = await request('/api/session');
      assert.equal(first.status, 200);
      let cookie = cookieOf(first);
      const firstBody = await first.json();
      const login = await request('/api/session', {
        method: 'POST',
        headers: { cookie, 'x-csrf-token': firstBody.csrfToken },
        body: { password: OWNER_PASSWORD },
      });
      assert.equal(login.status, 200);
      cookie = cookieOf(login, cookie);
      const check = await request('/api/session', { headers: { cookie } });
      assert.equal(check.status, 200);
      const checkBody = await check.json();
      assert.equal(checkBody.authenticated, true);
      return { cookie: cookieOf(check, cookie), csrfToken: checkBody.csrfToken };
    }

    async function registerDevice(session, { displayName = 'Test Host', platform = 'linux', deviceId } = {}) {
      const res = await request('/api/devices', {
        method: 'POST',
        headers: { cookie: session.cookie, 'x-csrf-token': session.csrfToken },
        body: { displayName, platform, ...(deviceId ? { deviceId } : {}) },
      });
      assert.equal(res.status, 201);
      return res.json();
    }

    async function uploadFile(urlPath, bytes, { headers = {}, filename = 'upload.bin' } = {}) {
      const mp = buildMultipartBody(bytes, { filename });
      return request(urlPath, {
        method: 'POST',
        headers: { ...headers, 'content-type': mp.contentType },
        body: mp.body,
      });
    }

    async function issueMcpOAuthToken(session, client, scopeList = client.scopes) {
      const verifier = randomBytes(32).toString('base64url');
      const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
      const query = new URLSearchParams({
        response_type: 'code',
        client_id: client.clientId,
        redirect_uri: client.redirectUris[0],
        scope: scopeList.join(' '),
        state: `st-${randomBytes(6).toString('hex')}`,
        resource: MCP_RESOURCE,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });
      const consentRes = await request(`${MCP_OAUTH_PATHS.authorize}?${query.toString()}`, {
        headers: { cookie: session.cookie },
      });
      assert.equal(consentRes.status, 200);
      const html = await consentRes.text();
      const consentId = /name="consent_id"\s+value="([^"]+)"/.exec(html)?.[1];
      const csrfToken = /name="csrf_token"\s+value="([^"]+)"/.exec(html)?.[1];
      assert.ok(consentId && csrfToken, 'consent form tokens must exist');

      const approveRes = await request(MCP_OAUTH_PATHS.authorize, {
        method: 'POST',
        headers: {
          cookie: session.cookie,
          origin: PUBLIC_URL,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          consent_id: consentId,
          csrf_token: csrfToken,
          decision: 'approve',
        }).toString(),
      });
      assert.equal(approveRes.status, 302);
      const location = approveRes.headers.get('location');
      assert.ok(location, 'approve response must include Location redirect');
      const code = new URL(location).searchParams.get('code');
      assert.ok(code, 'redirect must contain authorization code');

      const tokenRes = await request(MCP_OAUTH_PATHS.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          redirect_uri: client.redirectUris[0],
          client_id: client.clientId,
          client_secret: client.clientSecret,
          resource: MCP_RESOURCE,
        }).toString(),
      });
      assert.equal(tokenRes.status, 200);
      const tokenBody = await tokenRes.json();
      assert.equal(typeof tokenBody.access_token, 'string');
      return tokenBody.access_token;
    }

    let rpcId = 1;
    async function callMcp(token, method, params = {}) {
      const res = await request('/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
      });
      return { status: res.status, headers: res.headers, body: await res.json() };
    }

    return {
      dataRoot,
      baseUrl,
      app,
      store,
      bridge,
      files,
      routes,
      request,
      loginOwner,
      registerDevice,
      uploadFile,
      issueMcpOAuthToken,
      callMcp,
      async close() {
        await files?.close();
        routes?.close();
        app.server.closeAllConnections?.();
        await app.close();
        mcpOAuth?.close?.();
        bridge.close();
        store.close();
        removeDirSafe(dataRoot);
      },
    };
  } catch (err) {
    await files?.close().catch(() => {});
    routes?.close?.();
    app.server.closeAllConnections?.();
    await app.close().catch(() => {});
    mcpOAuth?.close?.();
    bridge.close();
    store.close();
    removeDirSafe(dataRoot);
    throw err;
  }
}

test('Owner /api/files/* enforces cookie-only auth & CSRF and supports upload, list/search/filter/pagination, resolve, download, preview, rename, delete, and policy CAS', async () => {
  const center = await openTestCenter();
  try {
    const session = await center.loginOwner();
    const ownerRead = { cookie: session.cookie };
    const ownerWrite = { cookie: session.cookie, 'x-csrf-token': session.csrfToken };

    // Mint a valid center:admin pboauth_ Bearer token for a paired device to prove
    // /api/files/* rejects Bearer auth (cookie-only Owner session).
    const dev = await center.registerDevice(session, { displayName: 'Admin Phone', platform: 'android' });
    const adminTokenRes = await center.request('/api/oauth/token', {
      method: 'POST',
      headers: { authorization: `Bearer ${dev.deviceToken}`, 'x-device-id': dev.deviceId },
    });
    assert.equal(adminTokenRes.status, 200);
    const { accessToken: adminBearer } = await adminTokenRes.json();
    assert.ok(adminBearer.startsWith('pboauth_'));
    // Confirm the Bearer token works on normal Owner routes, then verify /api/files/* rejects it.
    assert.equal((await center.request('/api/devices', { headers: { authorization: `Bearer ${adminBearer}` } })).status, 200);

    // 1) Cookie-only auth & CSRF checks
    assert.equal((await center.request('/api/files')).status, 401);
    assert.equal((await center.request('/api/files/policy')).status, 401);
    assert.equal((await center.request('/api/files/events')).status, 401);

    for (const badHeaders of [
      { authorization: `Bearer ${adminBearer}` },
      { cookie: session.cookie, authorization: `Bearer ${adminBearer}` },
      { authorization: `Bearer ${dev.deviceToken}`, 'x-device-id': dev.deviceId },
    ]) {
      const res = await center.request('/api/files', { headers: badHeaders });
      assert.equal(res.status, 401);
      assert.equal((await res.json()).error.code, 'UNAUTHENTICATED');

      const policyPatch = await center.request('/api/files/policy', {
        method: 'PATCH',
        headers: badHeaders,
        body: { maxFileBytes: 1024, quotaBytes: 2048, expectedRevision: 0 },
      });
      assert.equal(policyPatch.status, 401);
      assert.equal((await policyPatch.json()).error.code, 'UNAUTHENTICATED');

      const eventsRes = await center.request('/api/files/events', { headers: badHeaders });
      assert.equal(eventsRes.status, 401);
      assert.equal((await eventsRes.json()).error.code, 'UNAUTHENTICATED');
    }

    // Missing CSRF on POST / PATCH / DELETE with valid Owner cookie -> 403 CSRF_INVALID
    const noCsrfUpload = await center.uploadFile('/api/files?name=no-csrf.txt', Buffer.from('nope'), {
      headers: ownerRead,
    });
    assert.equal(noCsrfUpload.status, 403);
    assert.equal((await noCsrfUpload.json()).error.code, 'CSRF_INVALID');

    const noCsrfPolicy = await center.request('/api/files/policy', {
      method: 'PATCH',
      headers: ownerRead,
      body: { maxFileBytes: 1024, quotaBytes: 2048, expectedRevision: 0 },
    });
    assert.equal(noCsrfPolicy.status, 403);
    assert.equal((await noCsrfPolicy.json()).error.code, 'CSRF_INVALID');

    // 2) Uploads: 0-byte, UTF-8 Chinese filename via ?name=, PNG image, long UTF-8 text (>64 KiB), HTML/SVG
    const emptyRes = await center.uploadFile('/api/files?name=empty.bin', Buffer.alloc(0), {
      headers: ownerWrite,
      filename: 'empty.bin',
    });
    assert.equal(emptyRes.status, 201);
    const { libraryId, file: emptyFile } = await emptyRes.json();
    assert.equal(emptyFile.name, 'empty.bin');
    assert.equal(emptyFile.sizeBytes, 0);
    assert.equal(emptyFile.kind, 'other');
    assert.equal(emptyFile.mime, 'application/octet-stream');
    assert.equal(emptyFile.previewKind, 'none');
    assert.equal(emptyFile.sha256, sha256Hex(Buffer.alloc(0)));

    await delay(5);
    const zhName = '季度报告-2026年.txt';
    const zhBytes = Buffer.from('第一季度总结：全部指标达标。\n', 'utf8');
    const zhRes = await center.uploadFile(`/api/files?name=${encodeURIComponent(zhName)}`, zhBytes, {
      headers: ownerWrite,
      filename: 'ascii-fallback.bin',
    });
    assert.equal(zhRes.status, 201);
    const { file: zhFile } = await zhRes.json();
    assert.equal(zhFile.libraryId, libraryId);
    assert.equal(zhFile.name, zhName);
    assert.equal(zhFile.kind, 'text');
    assert.equal(zhFile.mime, 'text/plain');
    assert.equal(zhFile.previewKind, 'text');
    assert.equal(zhFile.sizeBytes, zhBytes.length);
    assert.equal(zhFile.sha256, sha256Hex(zhBytes));

    // Missing CSRF on PATCH / DELETE against an existing file -> 403 CSRF_INVALID
    const noCsrfRename = await center.request(`/api/files/${zhFile.fileId}`, {
      method: 'PATCH',
      headers: ownerRead,
      body: { name: 'should-fail.txt' },
    });
    assert.equal(noCsrfRename.status, 403);
    assert.equal((await noCsrfRename.json()).error.code, 'CSRF_INVALID');

    const noCsrfDelete = await center.request(`/api/files/${zhFile.fileId}`, {
      method: 'DELETE',
      headers: ownerRead,
    });
    assert.equal(noCsrfDelete.status, 403);
    assert.equal((await noCsrfDelete.json()).error.code, 'CSRF_INVALID');

    await delay(5);
    const pngRes = await center.uploadFile('/api/files?name=Diagram_100%25.png', PNG_1X1_BYTES, {
      headers: ownerWrite,
    });
    assert.equal(pngRes.status, 201);
    const { file: pngFile } = await pngRes.json();
    assert.equal(pngFile.name, 'Diagram_100%.png');
    assert.equal(pngFile.kind, 'image');
    assert.equal(pngFile.mime, 'image/png');
    assert.equal(pngFile.previewKind, 'image');

    await delay(5);
    // Prefix 11 ASCII bytes so the 64 KiB boundary lands mid-character inside '好' (3-byte UTF-8).
    const longUtf8Text = 'A'.repeat(11) + '你好世界-0123456789\n'.repeat(4000);
    const longUtf8Bytes = Buffer.from(longUtf8Text, 'utf8');
    assert.ok(longUtf8Bytes.length > 64 * 1024);
    const longTextRes = await center.uploadFile('/api/files?name=long-utf8-log.txt', longUtf8Bytes, {
      headers: ownerWrite,
    });
    assert.equal(longTextRes.status, 201);
    const { file: longTextFile } = await longTextRes.json();
    assert.equal(longTextFile.kind, 'text');
    assert.equal(longTextFile.previewKind, 'text');

    await delay(5);
    const htmlBytes = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>', 'utf8');
    const htmlRes = await center.uploadFile('/api/files?name=xss-page.html', htmlBytes, {
      headers: ownerWrite,
    });
    assert.equal(htmlRes.status, 201);
    const { file: htmlFile } = await htmlRes.json();
    assert.equal(htmlFile.kind, 'other');
    assert.equal(htmlFile.mime, 'text/html');
    assert.equal(htmlFile.previewKind, 'none');

    await delay(5);
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(2)</script></svg>', 'utf8');
    const svgRes = await center.uploadFile('/api/files?name=disguised.txt', svgBytes, {
      headers: ownerWrite,
    });
    assert.equal(svgRes.status, 201);
    const { file: svgFile } = await svgRes.json();
    assert.equal(svgFile.kind, 'other');
    assert.equal(svgFile.mime, 'image/svg+xml');
    assert.equal(svgFile.previewKind, 'none');

    // 3) List + search + kind filter + cursor pagination
    const collected = [];
    let cursor = null;
    do {
      const qs = new URLSearchParams({ limit: '2', ...(cursor ? { cursor } : {}) });
      const pageRes = await center.request(`/api/files?${qs.toString()}`, { headers: ownerRead });
      assert.equal(pageRes.status, 200);
      const page = await pageRes.json();
      assert.equal(page.libraryId, libraryId);
      assert.ok(page.items.length <= 2);
      collected.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    assert.equal(collected.length, 6);
    assert.equal(new Set(collected.map((item) => item.fileId)).size, 6);
    // Newest first ordering
    assert.deepEqual(
      collected.map((item) => item.fileId),
      [svgFile.fileId, htmlFile.fileId, longTextFile.fileId, pngFile.fileId, zhFile.fileId, emptyFile.fileId],
    );

    // Search is case-insensitive literal substring (% is literal, not a SQL LIKE wildcard)
    const searchPct = await (await center.request(`/api/files?q=${encodeURIComponent('diagram_100%')}`, { headers: ownerRead })).json();
    assert.deepEqual(searchPct.items.map((item) => item.fileId), [pngFile.fileId]);

    const searchZh = await (await center.request(`/api/files?q=${encodeURIComponent('季度报告')}`, { headers: ownerRead })).json();
    assert.deepEqual(searchZh.items.map((item) => item.fileId), [zhFile.fileId]);

    // Kind filter
    const imageList = await (await center.request('/api/files?kind=image', { headers: ownerRead })).json();
    assert.deepEqual(imageList.items.map((item) => item.fileId), [pngFile.fileId]);

    const textList = await (await center.request('/api/files?kind=text', { headers: ownerRead })).json();
    assert.deepEqual(textList.items.map((item) => item.fileId), [longTextFile.fileId, zhFile.fileId]);

    const badKindRes = await center.request('/api/files?kind=invalid-kind', { headers: ownerRead });
    assert.equal(badKindRes.status, 400);
    assert.equal((await badKindRes.json()).error.code, 'INVALID_ARGUMENT');

    // 4) Batch resolve (deduplicates, preserves order, reports active vs not_found)
    const missingId = randomUUID();
    const resolveRes = await center.request(
      `/api/files/resolve?ids=${encodeURIComponent([zhFile.fileId, missingId, pngFile.fileId, zhFile.fileId, 'not-a-uuid'].join(','))}`,
      { headers: ownerRead },
    );
    assert.equal(resolveRes.status, 200);
    const resolved = await resolveRes.json();
    assert.equal(resolved.libraryId, libraryId);
    assert.equal(resolved.items.length, 4);
    assert.equal(resolved.items[0].fileId, zhFile.fileId);
    assert.equal(resolved.items[0].status, 'active');
    assert.equal(resolved.items[0].file.name, zhName);
    assert.deepEqual(resolved.items[1], { fileId: missingId, status: 'not_found' });
    assert.equal(resolved.items[2].fileId, pngFile.fileId);
    assert.equal(resolved.items[2].status, 'active');
    assert.deepEqual(resolved.items[3], { fileId: 'not-a-uuid', status: 'not_found' });

    // 5) Download (GET + HEAD): Content-Disposition: attachment, nosniff, exact bytes & SHA-256
    const dlRes = await center.request(`/api/files/${zhFile.fileId}/content`, { headers: ownerRead });
    assert.equal(dlRes.status, 200);
    const disp = dlRes.headers.get('content-disposition') || '';
    assert.ok(disp.startsWith('attachment;'), `expected attachment disposition, got: ${disp}`);
    assert.ok(disp.includes(`filename*=UTF-8''${encodeURIComponent(zhName)}`), `expected RFC 5987 UTF-8 filename, got: ${disp}`);
    assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(dlRes.headers.get('cache-control'), 'private, no-store');
    assert.equal(dlRes.headers.get('etag'), `"${zhFile.sha256}"`);
    assert.equal(dlRes.headers.get('content-length'), String(zhBytes.length));
    const dlBytes = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(Buffer.compare(dlBytes, zhBytes), 0);
    assert.equal(sha256Hex(dlBytes), zhFile.sha256);

    const headRes = await center.request(`/api/files/${zhFile.fileId}/content`, { method: 'HEAD', headers: ownerRead });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headRes.headers.get('etag'), `"${zhFile.sha256}"`);
    assert.equal(headRes.headers.get('content-length'), String(zhBytes.length));
    assert.equal(await headRes.text(), '');

    // HTML download forces application/octet-stream + attachment + nosniff
    const htmlDlRes = await center.request(`/api/files/${htmlFile.fileId}/content`, { headers: ownerRead });
    assert.equal(htmlDlRes.status, 200);
    assert.ok((htmlDlRes.headers.get('content-type') || '').startsWith('application/octet-stream'));
    assert.ok((htmlDlRes.headers.get('content-disposition') || '').startsWith('attachment;'));
    assert.equal(htmlDlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(Buffer.compare(Buffer.from(await htmlDlRes.arrayBuffer()), htmlBytes), 0);

    // 6) Preview: truncated UTF-8 text + CSP, valid PNG image preview, HTML/SVG blocked
    const longPreviewRes = await center.request(`/api/files/${longTextFile.fileId}/preview`, { headers: ownerRead });
    assert.equal(longPreviewRes.status, 200);
    assert.equal(longPreviewRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(longPreviewRes.headers.get('x-content-type-options'), 'nosniff');
    const longPreview = await longPreviewRes.json();
    assert.equal(longPreview.previewKind, 'text');
    assert.equal(longPreview.truncated, true);
    assert.ok(Buffer.byteLength(longPreview.text, 'utf8') <= 64 * 1024);
    assert.ok(Buffer.byteLength(longPreview.text, 'utf8') > 64 * 1024 - 16);
    assert.equal(longPreview.text.includes('\uFFFD'), false);
    assert.ok(longUtf8Text.startsWith(longPreview.text));

    const pngPreviewRes = await center.request(`/api/files/${pngFile.fileId}/preview`, { headers: ownerRead });
    assert.equal(pngPreviewRes.status, 200);
    assert.equal(pngPreviewRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(pngPreviewRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((pngPreviewRes.headers.get('content-type') || '').startsWith('image/png'));
    assert.equal(Buffer.compare(Buffer.from(await pngPreviewRes.arrayBuffer()), PNG_1X1_BYTES), 0);

    for (const blockedId of [htmlFile.fileId, svgFile.fileId]) {
      const blockedPreviewRes = await center.request(`/api/files/${blockedId}/preview`, { headers: ownerRead });
      assert.equal(blockedPreviewRes.status, 200);
      assert.equal(blockedPreviewRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
      assert.equal(blockedPreviewRes.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(await blockedPreviewRes.json(), {
        libraryId,
        fileId: blockedId,
        previewKind: 'none',
      });
    }

    // 7) Rename
    const renamedRes = await center.request(`/api/files/${zhFile.fileId}`, {
      method: 'PATCH',
      headers: ownerWrite,
      body: { name: '年度汇总-已改名.txt' },
    });
    assert.equal(renamedRes.status, 200);
    const renamed = await renamedRes.json();
    assert.equal(renamed.file.fileId, zhFile.fileId);
    assert.equal(renamed.file.name, '年度汇总-已改名.txt');
    assert.equal(renamed.file.sha256, zhFile.sha256);

    const badRename = await center.request(`/api/files/${zhFile.fileId}`, {
      method: 'PATCH',
      headers: ownerWrite,
      body: { name: '../escape.txt' },
    });
    assert.equal(badRename.status, 400);
    assert.equal((await badRename.json()).error.code, 'INVALID_ARGUMENT');

    // 8) Policy CAS (REVISION_CONFLICT on stale revision, FILE_CONFLICT below usedBytes)
    const policyBefore = await (await center.request('/api/files/policy', { headers: ownerRead })).json();
    assert.equal(policyBefore.revision, 0);
    const expectedTotalUsed = emptyFile.sizeBytes + zhFile.sizeBytes + pngFile.sizeBytes + longTextFile.sizeBytes + htmlFile.sizeBytes + svgFile.sizeBytes;
    assert.equal(policyBefore.usedBytes, expectedTotalUsed);
    assert.equal(policyBefore.inFlightBytes, 0);

    const lowerBelowUsed = await center.request('/api/files/policy', {
      method: 'PATCH',
      headers: ownerWrite,
      body: {
        maxFileBytes: 1024,
        quotaBytes: Math.max(1024, expectedTotalUsed - 1),
        expectedRevision: policyBefore.revision,
      },
    });
    assert.equal(lowerBelowUsed.status, 409);
    assert.equal((await lowerBelowUsed.json()).error.code, 'FILE_CONFLICT');

    const updatePolicyRes = await center.request('/api/files/policy', {
      method: 'PATCH',
      headers: ownerWrite,
      body: {
        maxFileBytes: expectedTotalUsed,
        quotaBytes: expectedTotalUsed + 1024,
        expectedRevision: policyBefore.revision,
      },
    });
    assert.equal(updatePolicyRes.status, 200);
    const updatedPolicy = await updatePolicyRes.json();
    assert.equal(updatedPolicy.revision, 1);

    const staleCasRes = await center.request('/api/files/policy', {
      method: 'PATCH',
      headers: ownerWrite,
      body: {
        maxFileBytes: expectedTotalUsed,
        quotaBytes: expectedTotalUsed + 2048,
        expectedRevision: 0,
      },
    });
    assert.equal(staleCasRes.status, 409);
    assert.equal((await staleCasRes.json()).error.code, 'REVISION_CONFLICT');

    // 9) Delete -> 404 afterwards, disk blob removed, quota reclaimed
    const delRes = await center.request(`/api/files/${longTextFile.fileId}`, {
      method: 'DELETE',
      headers: ownerWrite,
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), {
      libraryId,
      fileId: longTextFile.fileId,
      deleted: true,
    });
    assert.equal(fs.existsSync(path.join(center.files.storageDir, longTextFile.fileId)), false);

    const afterGet = await center.request(`/api/files/${longTextFile.fileId}`, { headers: ownerRead });
    assert.equal(afterGet.status, 404);
    assert.equal((await afterGet.json()).error.code, 'FILE_NOT_FOUND');

    const afterContent = await center.request(`/api/files/${longTextFile.fileId}/content`, { headers: ownerRead });
    assert.equal(afterContent.status, 404);
    assert.equal((await afterContent.json()).error.code, 'FILE_NOT_FOUND');

    const policyAfterDel = await (await center.request('/api/files/policy', { headers: ownerRead })).json();
    assert.equal(policyAfterDel.usedBytes, expectedTotalUsed - longTextFile.sizeBytes);
  } finally {
    await center.close();
  }
});

test('Owner /api/files enforces exact maxFileBytes, maxFileBytes + 1 (413 FILE_TOO_LARGE), and concurrent/sequential over-quota (507 FILE_QUOTA_EXCEEDED)', async () => {
  const center = await openTestCenter();
  let inflightReq = null;
  try {
    const session = await center.loginOwner();
    const ownerRead = { cookie: session.cookie };
    const ownerWrite = { cookie: session.cookie, 'x-csrf-token': session.csrfToken };

    // Configure small policy bounds: maxFileBytes = 4096, quotaBytes = 6000
    const setPol = await center.request('/api/files/policy', {
      method: 'PATCH',
      headers: ownerWrite,
      body: { maxFileBytes: 4096, quotaBytes: 6000, expectedRevision: 0 },
    });
    assert.equal(setPol.status, 200);
    const policy = await setPol.json();

    // 1) maxFileBytes + 1 -> 413 FILE_TOO_LARGE
    const tooLargeRes = await center.uploadFile('/api/files?name=too-large.bin', Buffer.alloc(4097, 0x41), {
      headers: ownerWrite,
    });
    assert.equal(tooLargeRes.status, 413);
    assert.equal((await tooLargeRes.json()).error.code, 'FILE_TOO_LARGE');

    // No leaked inFlightBytes or staging .tmp-*.part files
    const polAfterTooLarge = await (await center.request('/api/files/policy', { headers: ownerRead })).json();
    assert.equal(polAfterTooLarge.usedBytes, 0);
    assert.equal(polAfterTooLarge.inFlightBytes, 0);
    assert.deepEqual(
      fs.readdirSync(center.files.storageDir).filter((entry) => entry.startsWith('.tmp-')),
      [],
    );

    // 2) Exact maxFileBytes (4096) succeeds, then delete it to start concurrent test from usedBytes = 0
    const exactBytes = Buffer.alloc(4096, 0x42);
    const exactRes = await center.uploadFile('/api/files?name=exact-max.bin', exactBytes, {
      headers: ownerWrite,
    });
    assert.equal(exactRes.status, 201);
    const { file: exactFile } = await exactRes.json();
    assert.equal(exactFile.sizeBytes, 4096);
    assert.equal(exactFile.sha256, sha256Hex(exactBytes));

    // Sequential over-quota: 4096 used + 1905 > 6000 -> 507 FILE_QUOTA_EXCEEDED
    const seqOver = await center.uploadFile('/api/files?name=seq-over.bin', Buffer.alloc(1905, 0x43), {
      headers: ownerWrite,
    });
    assert.equal(seqOver.status, 507);
    assert.equal((await seqOver.json()).error.code, 'FILE_QUOTA_EXCEEDED');

    // Reclaim quota
    const delExact = await center.request(`/api/files/${exactFile.fileId}`, {
      method: 'DELETE',
      headers: ownerWrite,
    });
    assert.equal(delExact.status, 200);

    // 3) Concurrent in-flight over-quota test (deterministic chunked streaming upload)
    const mp = buildMultipartBody(Buffer.alloc(0), { filename: 'inflight-a.bin' });
    const inflightPayload = Buffer.alloc(4000, 0x44);
    const inflightResult = new Promise((resolve, reject) => {
      inflightReq = http.request(new URL('/api/files?name=inflight-a.bin', center.baseUrl), {
        method: 'POST',
        agent: false,
        headers: {
          cookie: session.cookie,
          'x-csrf-token': session.csrfToken,
          'content-type': mp.contentType,
        },
      });
      inflightReq.once('error', reject);
      inflightReq.once('response', (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.once('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
        });
      });
      // Write multipart header + 4000 bytes WITHOUT closing boundary so the stream stays in flight.
      inflightReq.write(Buffer.concat([mp.header, inflightPayload]));
    });
    inflightResult.catch(() => {});

    const inflightPolicy = await waitFor(
      async () => {
        const p = await (await center.request('/api/files/policy', { headers: ownerRead })).json();
        return p.inFlightBytes >= 3500 ? p : null;
      },
      { label: 'in-flight upload reservation >= 3500 bytes' },
    );
    assert.equal(inflightPolicy.usedBytes, 0);
    assert.ok(inflightPolicy.inFlightBytes >= 3500);

    // Lowering quota below usedBytes + inFlightBytes must fail with 409 FILE_CONFLICT
    const conflictDuringInflight = await center.request('/api/files/policy', {
      method: 'PATCH',
      headers: ownerWrite,
      body: { maxFileBytes: 3000, quotaBytes: 3000, expectedRevision: policy.revision },
    });
    assert.equal(conflictDuringInflight.status, 409);
    assert.equal((await conflictDuringInflight.json()).error.code, 'FILE_CONFLICT');

    // Concurrent upload B (3000 bytes) exceeds remaining quota while A is in flight -> 507 FILE_QUOTA_EXCEEDED
    const concurrentOver = await center.uploadFile('/api/files?name=concurrent-b.bin', Buffer.alloc(3000, 0x45), {
      headers: ownerWrite,
    });
    assert.equal(concurrentOver.status, 507);
    assert.equal((await concurrentOver.json()).error.code, 'FILE_QUOTA_EXCEEDED');

    // Complete upload A -> 201 and inFlightBytes returns to 0
    inflightReq.end(mp.footer);
    inflightReq = null;
    const completedA = await inflightResult;
    assert.equal(completedA.status, 201);
    assert.equal(completedA.body.file.sizeBytes, 4000);
    assert.equal(completedA.body.file.sha256, sha256Hex(inflightPayload));

    const finalPolicy = await (await center.request('/api/files/policy', { headers: ownerRead })).json();
    assert.equal(finalPolicy.usedBytes, 4000);
    assert.equal(finalPolicy.inFlightBytes, 0);
  } finally {
    inflightReq?.destroy();
    await center.close();
  }
});

test('Paired device /api/host/files/* works without center:admin, rejects invalid/revoked tokens, and blocks policy mutation', async () => {
  const center = await openTestCenter();
  try {
    const session = await center.loginOwner();
    const ownerWrite = { cookie: session.cookie, 'x-csrf-token': session.csrfToken };

    const dev = await center.registerDevice(session, { displayName: 'Regular Laptop', platform: 'windows' });
    const deviceHeaders = {
      authorization: `Bearer ${dev.deviceToken}`,
      'x-device-id': dev.deviceId,
    };

    // Explicitly revoke center:admin OAuth delegation for this paired device.
    const disableOAuth = await center.request(`/api/devices/${dev.deviceId}/oauth-grant`, {
      method: 'PUT',
      headers: ownerWrite,
      body: { enabled: false },
    });
    assert.equal(disableOAuth.status, 200);
    assert.equal((await disableOAuth.json()).oauthAdminEnabled, false);

    // Confirm device truly has NO center:admin access.
    const adminAttempt = await center.request('/api/oauth/token', {
      method: 'POST',
      headers: deviceHeaders,
    });
    assert.equal(adminAttempt.status, 403);
    assert.equal((await adminAttempt.json()).error.code, 'OAUTH_ACCESS_REVOKED');

    // Normal paired device without center:admin can fully use /api/host/files/*
    const polRes = await center.request('/api/host/files/policy', { headers: deviceHeaders });
    assert.equal(polRes.status, 200);
    const pol = await polRes.json();
    assert.equal(pol.usedBytes, 0);

    const payload = Buffer.from('uploaded from paired device without center:admin', 'utf8');
    const upRes = await center.uploadFile('/api/host/files?name=from-device.txt', payload, {
      headers: deviceHeaders,
    });
    assert.equal(upRes.status, 201);
    const { file } = await upRes.json();
    assert.equal(file.name, 'from-device.txt');
    assert.equal(file.sha256, sha256Hex(payload));

    const listRes = await center.request('/api/host/files', { headers: deviceHeaders });
    assert.equal(listRes.status, 200);
    assert.deepEqual((await listRes.json()).items.map((item) => item.fileId), [file.fileId]);

    const getRes = await center.request(`/api/host/files/${file.fileId}`, { headers: deviceHeaders });
    assert.equal(getRes.status, 200);
    assert.equal((await getRes.json()).file.fileId, file.fileId);

    const dlRes = await center.request(`/api/host/files/${file.fileId}/content`, { headers: deviceHeaders });
    assert.equal(dlRes.status, 200);
    assert.equal(Buffer.compare(Buffer.from(await dlRes.arrayBuffer()), payload), 0);

    const previewRes = await center.request(`/api/host/files/${file.fileId}/preview`, { headers: deviceHeaders });
    assert.equal(previewRes.status, 200);
    assert.equal((await previewRes.json()).text, payload.toString('utf8'));

    const renameRes = await center.request(`/api/host/files/${file.fileId}`, {
      method: 'PATCH',
      headers: deviceHeaders,
      body: { name: 'renamed-by-device.txt' },
    });
    assert.equal(renameRes.status, 200);
    assert.equal((await renameRes.json()).file.name, 'renamed-by-device.txt');

    // Device cannot update policy via Owner /api/files/policy (401) or /api/host/files/policy
    // (no policy write route exists; Fastify matches :fileId="policy" and rejects policy fields with 400).
    const patchOwnerPolicy = await center.request('/api/files/policy', {
      method: 'PATCH',
      headers: deviceHeaders,
      body: { maxFileBytes: 1024, quotaBytes: 2048, expectedRevision: 0 },
    });
    assert.equal(patchOwnerPolicy.status, 401);
    assert.equal((await patchOwnerPolicy.json()).error.code, 'UNAUTHENTICATED');

    const patchHostPolicy = await center.request('/api/host/files/policy', {
      method: 'PATCH',
      headers: deviceHeaders,
      body: { maxFileBytes: 1024, quotaBytes: 2048, expectedRevision: 0 },
    });
    assert.equal(patchHostPolicy.status, 400);
    assert.equal((await patchHostPolicy.json()).error.code, 'INVALID_ARGUMENT');

    const policyUnchangedRes = await center.request('/api/host/files/policy', { headers: deviceHeaders });
    assert.equal(policyUnchangedRes.status, 200);
    assert.equal((await policyUnchangedRes.json()).revision, 0);

    // Invalid device token is rejected with 401
    const badTokenRes = await center.request('/api/host/files', {
      headers: {
        authorization: `Bearer ${randomBytes(32).toString('base64url')}`,
        'x-device-id': dev.deviceId,
      },
    });
    assert.equal(badTokenRes.status, 401);
    assert.equal((await badTokenRes.json()).error.code, 'UNAUTHENTICATED');

    const delRes = await center.request(`/api/host/files/${file.fileId}`, {
      method: 'DELETE',
      headers: deviceHeaders,
    });
    assert.equal(delRes.status, 200);

    // Revoking the device immediately rejects /api/host/files/*
    const revokeRes = await center.request(`/api/devices/${dev.deviceId}`, {
      method: 'DELETE',
      headers: ownerWrite,
    });
    assert.equal(revokeRes.status, 204);

    const revokedList = await center.request('/api/host/files', { headers: deviceHeaders });
    assert.equal(revokedList.status, 401);
    assert.equal((await revokedList.json()).error.code, 'UNAUTHENTICATED');

    const revokedUpload = await center.uploadFile('/api/host/files?name=revoked.txt', Buffer.from('x'), {
      headers: deviceHeaders,
    });
    assert.equal(revokedUpload.status, 401);
    assert.equal((await revokedUpload.json()).error.code, 'UNAUTHENTICATED');
  } finally {
    await center.close();
  }
});

test('SSE files-changed reaches Host /api/host/events and Owner /api/files/events on upload/rename/delete and Owner stream closes on DELETE /api/session', async () => {
  const center = await openTestCenter();
  let hostSse = null;
  let ownerSse = null;
  try {
    const session = await center.loginOwner();
    const ownerWrite = { cookie: session.cookie, 'x-csrf-token': session.csrfToken };
    const dev = await center.registerDevice(session, { displayName: 'SSE Host', platform: 'linux' });

    hostSse = openSseStream(new URL('/api/host/events', center.baseUrl), {
      Authorization: `Bearer ${dev.deviceToken}`,
      'X-Device-Id': dev.deviceId,
    });
    ownerSse = openSseStream(new URL('/api/files/events', center.baseUrl), {
      Cookie: session.cookie,
    });

    await Promise.all([hostSse.connected, ownerSse.connected]);
    assert.equal(hostSse.statusCode, 200);
    assert.equal(ownerSse.statusCode, 200);

    await waitFor(() => hostSse.count('heartbeat') >= 1 && ownerSse.count('heartbeat') >= 1, {
      label: 'initial SSE heartbeats',
    });

    // 1) Upload triggers files-changed on both Host and Owner SSE streams
    const upRes = await center.uploadFile('/api/files?name=sse-item.txt', Buffer.from('hello sse'), {
      headers: ownerWrite,
    });
    assert.equal(upRes.status, 201);
    const { file } = await upRes.json();

    await waitFor(() => hostSse.count('files-changed') === 1 && ownerSse.count('files-changed') === 1, {
      label: 'files-changed after upload',
    });

    // 2) Rename triggers files-changed on both streams
    const renRes = await center.request(`/api/files/${file.fileId}`, {
      method: 'PATCH',
      headers: ownerWrite,
      body: { name: 'sse-item-v2.txt' },
    });
    assert.equal(renRes.status, 200);

    await waitFor(() => hostSse.count('files-changed') === 2 && ownerSse.count('files-changed') === 2, {
      label: 'files-changed after rename',
    });

    // 3) Delete triggers files-changed on both streams
    const delRes = await center.request(`/api/files/${file.fileId}`, {
      method: 'DELETE',
      headers: ownerWrite,
    });
    assert.equal(delRes.status, 200);

    await waitFor(() => hostSse.count('files-changed') === 3 && ownerSse.count('files-changed') === 3, {
      label: 'files-changed after delete',
    });

    // 4) DELETE /api/session immediately closes the Owner /api/files/events SSE stream
    assert.equal(ownerSse.ended, false);
    const logoutRes = await center.request('/api/session', {
      method: 'DELETE',
      headers: ownerWrite,
    });
    assert.equal(logoutRes.status, 204);

    await waitFor(() => ownerSse.ended, { label: 'Owner /api/files/events closes on DELETE /api/session' });
    assert.equal(hostSse.ended, false);
  } finally {
    ownerSse?.close();
    hostSse?.close();
    await center.close();
  }
});

test('Bot operations/streaming and external OAuth MCP enforce delegation, active bot, 16 MiB cap, EmbeddedResource round-trip, and scopes', async () => {
  const clientFilesRead = {
    clientId: 'mcp-files-read',
    clientSecret: randomBytes(32).toString('base64url'),
    redirectUris: ['https://mcp-client.example.test/callback'],
    scopes: ['pibot:files:read', 'pibot:file-policy:read'],
  };
  const clientFilesRW = {
    clientId: 'mcp-files-rw',
    clientSecret: randomBytes(32).toString('base64url'),
    redirectUris: ['https://mcp-client.example.test/callback'],
    scopes: ['pibot:files:read', 'pibot:files:write'],
  };
  const clientPolicyWrite = {
    clientId: 'mcp-policy-write',
    clientSecret: randomBytes(32).toString('base64url'),
    redirectUris: ['https://mcp-client.example.test/callback'],
    scopes: ['pibot:files:read', 'pibot:file-policy:read', 'pibot:file-policy:write'],
  };

  const center = await openTestCenter({
    mcpClients: [clientFilesRead, clientFilesRW, clientPolicyWrite],
  });
  try {
    const session = await center.loginOwner();
    const ownerRead = { cookie: session.cookie };
    const ownerWrite = { cookie: session.cookie, 'x-csrf-token': session.csrfToken };

    // Register a Host device with one active Bot and one archived Bot
    const dev = await center.registerDevice(session, { displayName: 'Bot Host', platform: 'linux' });
    const hostHeaders = {
      authorization: `Bearer ${dev.deviceToken}`,
      'x-device-id': dev.deviceId,
    };
    const activeBotId = 'bot-active-1';
    const archivedBotId = 'bot-archived-1';
    center.store.replaceDeviceBots(dev.deviceId, [
      { deviceId: dev.deviceId, botId: activeBotId, name: 'Active Bot' },
      { deviceId: dev.deviceId, botId: archivedBotId, name: 'Archived Bot', archivedAt: '2026-01-01T00:00:00.000Z' },
    ]);

    const callBotOp = (name, args = {}, botId = activeBotId) => center.request('/api/host/operations/call', {
      method: 'POST',
      headers: hostHeaders,
      body: { botId, name, args },
    });

    // 1) Bot streaming upload + download on active bot
    const botUploadBytes = Buffer.from('Bot generated report\nLine 2\n', 'utf8');
    const botUpRes = await center.uploadFile(
      `/api/host/bots/${activeBotId}/files?name=bot-report.txt`,
      botUploadBytes,
      { headers: hostHeaders },
    );
    assert.equal(botUpRes.status, 201);
    const { libraryId, file: botFile } = await botUpRes.json();
    assert.equal(botFile.name, 'bot-report.txt');
    assert.equal(botFile.sha256, sha256Hex(botUploadBytes));

    const botDlRes = await center.request(
      `/api/host/bots/${activeBotId}/files/${botFile.fileId}/content`,
      { headers: hostHeaders },
    );
    assert.equal(botDlRes.status, 200);
    assert.equal(botDlRes.headers.get('etag'), `"${botFile.sha256}"`);
    assert.equal(Buffer.compare(Buffer.from(await botDlRes.arrayBuffer()), botUploadBytes), 0);

    const botHeadRes = await center.request(
      `/api/host/bots/${activeBotId}/files/${botFile.fileId}/content`,
      { method: 'HEAD', headers: hostHeaders },
    );
    assert.equal(botHeadRes.status, 200);

    // Seed a PNG file via Owner for Bot files_preview metadata check
    const pngUp = await center.uploadFile('/api/files?name=chart.png', PNG_1X1_BYTES, { headers: ownerWrite });
    assert.equal(pngUp.status, 201);
    const { file: pngFile } = await pngUp.json();

    // 2) Bot built-in operations parity: files_list, files_get (single & batch), files_preview, files_rename, files_delete, file_policy_get
    const opPolicy = await callBotOp('file_policy_get', {});
    assert.equal(opPolicy.status, 200);
    const botPolicyBody = await opPolicy.json();
    assert.equal(botPolicyBody.libraryId, libraryId);
    assert.equal(botPolicyBody.usedBytes, botFile.sizeBytes + pngFile.sizeBytes);

    const opList = await callBotOp('files_list', { q: 'report', kind: 'text' });
    assert.equal(opList.status, 200);
    assert.deepEqual((await opList.json()).items.map((item) => item.fileId), [botFile.fileId]);

    const opGetSingle = await callBotOp('files_get', { fileId: botFile.fileId });
    assert.equal(opGetSingle.status, 200);
    assert.equal((await opGetSingle.json()).file.sha256, botFile.sha256);

    const absentId = randomUUID();
    const opGetBatch = await callBotOp('files_get', { ids: [botFile.fileId, absentId] });
    assert.equal(opGetBatch.status, 200);
    const batchItems = (await opGetBatch.json()).items;
    assert.equal(batchItems[0].status, 'active');
    assert.deepEqual(batchItems[1], { fileId: absentId, status: 'not_found' });

    const opPreviewText = await callBotOp('files_preview', { fileId: botFile.fileId });
    assert.equal(opPreviewText.status, 200);
    assert.deepEqual(await opPreviewText.json(), {
      libraryId,
      fileId: botFile.fileId,
      previewKind: 'text',
      text: botUploadBytes.toString('utf8'),
      truncated: false,
    });

    const opPreviewImg = await callBotOp('files_preview', { fileId: pngFile.fileId });
    assert.equal(opPreviewImg.status, 200);
    assert.deepEqual(await opPreviewImg.json(), {
      libraryId,
      fileId: pngFile.fileId,
      previewKind: 'image',
      mime: 'image/png',
      width: 1,
      height: 1,
      sizeBytes: PNG_1X1_BYTES.length,
    });

    const opRename = await callBotOp('files_rename', { fileId: botFile.fileId, name: 'bot-report-final.txt' });
    assert.equal(opRename.status, 200);
    assert.equal((await opRename.json()).file.name, 'bot-report-final.txt');
    // Visible identically through Owner HTTP route
    const ownerCheck = await (await center.request(`/api/files/${botFile.fileId}`, { headers: ownerRead })).json();
    assert.equal(ownerCheck.file.name, 'bot-report-final.txt');

    // OAuth-only chunk tools must be forbidden for Bot actors
    const botChunkUp = await callBotOp('files_upload_part', {
      name: 'blocked.bin',
      offset: 0,
      dataBase64: '',
      final: true,
    });
    assert.equal(botChunkUp.status, 403);
    const botChunkDl = await callBotOp('files_download_part', {
      fileId: botFile.fileId,
      offset: 0,
    });
    assert.equal(botChunkDl.status, 403);

    // 3) Active bot & archived bot & delegation enforcement on BOTH operations and streaming routes
    for (const invalidBotId of ['bot-unknown', archivedBotId]) {
      assert.equal((await callBotOp('files_list', {}, invalidBotId)).status, 403);
      assert.equal(
        (await center.uploadFile(`/api/host/bots/${invalidBotId}/files?name=x.txt`, Buffer.from('x'), { headers: hostHeaders })).status,
        403,
      );
      assert.equal(
        (await center.request(`/api/host/bots/${invalidBotId}/files/${botFile.fileId}/content`, { headers: hostHeaders })).status,
        403,
      );
    }

    // Disable device management delegation -> Bot operations & Bot streaming routes are rejected with 403
    assert.equal(
      (await center.request(`/api/devices/${dev.deviceId}/oauth-grant`, {
        method: 'PUT',
        headers: ownerWrite,
        body: { enabled: false },
      })).status,
      200,
    );
    assert.equal((await callBotOp('files_list', {})).status, 403);
    assert.equal(
      (await center.uploadFile(`/api/host/bots/${activeBotId}/files?name=x.txt`, Buffer.from('x'), { headers: hostHeaders })).status,
      403,
    );
    assert.equal(
      (await center.request(`/api/host/bots/${activeBotId}/files/${botFile.fileId}/content`, { headers: hostHeaders })).status,
      403,
    );
    // Re-enable delegation and verify Bot files_delete works
    assert.equal(
      (await center.request(`/api/devices/${dev.deviceId}/oauth-grant`, {
        method: 'PUT',
        headers: ownerWrite,
        body: { enabled: true },
      })).status,
      200,
    );
    const opDelete = await callBotOp('files_delete', { fileId: botFile.fileId });
    assert.equal(opDelete.status, 200);
    assert.equal((await center.request(`/api/files/${botFile.fileId}`, { headers: ownerRead })).status, 404);

    // 4) External OAuth MCP: issue tokens for each distinct scope set
    const readToken = await center.issueMcpOAuthToken(session, clientFilesRead);
    const rwToken = await center.issueMcpOAuthToken(session, clientFilesRW);
    const policyToken = await center.issueMcpOAuthToken(session, clientPolicyWrite);

    // Non-OAuth credentials (device token and center:admin pboauth_ token) must be rejected on /mcp (401)
    const adminTokenBody = await (await center.request('/api/oauth/token', { method: 'POST', headers: hostHeaders })).json();
    for (const wrongToken of [dev.deviceToken, adminTokenBody.accessToken]) {
      const deniedMcp = await center.callMcp(wrongToken, 'tools/list');
      assert.equal(deniedMcp.status, 401);
      assert.match(deniedMcp.headers.get('www-authenticate') || '', /resource_metadata=/);
    }

    // Scope-filtered tools/list inspection
    const readTools = new Set((await center.callMcp(readToken, 'tools/list')).body.result.tools.map((t) => t.name));
    for (const allowed of ['files_list', 'files_get', 'files_preview', 'files_download_part', 'file_policy_get']) {
      assert.equal(readTools.has(allowed), true, `read token should list ${allowed}`);
    }
    for (const denied of ['files_rename', 'files_delete', 'files_upload_part', 'file_policy_set']) {
      assert.equal(readTools.has(denied), false, `read token must not list ${denied}`);
    }

    const rwTools = new Set((await center.callMcp(rwToken, 'tools/list')).body.result.tools.map((t) => t.name));
    for (const allowed of ['files_upload_part', 'files_download_part', 'files_rename', 'files_delete']) {
      assert.equal(rwTools.has(allowed), true, `rw token should list ${allowed}`);
    }
    assert.equal(rwTools.has('file_policy_set'), false);

    const policyTools = new Set((await center.callMcp(policyToken, 'tools/list')).body.result.tools.map((t) => t.name));
    assert.equal(policyTools.has('file_policy_set'), true);
    assert.equal(policyTools.has('files_upload_part'), false);
    assert.equal(policyTools.has('files_delete'), false);

    // 5) MCP files_upload_part + files_download_part multi-part round-trip with SHA-256 & EmbeddedResource blob
    const roundTripBytes = Buffer.alloc(CENTER_FILE_MCP_PART_MAX_BYTES + 73_765); // 204,837 bytes (2 parts)
    for (let i = 0; i < roundTripBytes.length; i += 1) {
      roundTripBytes[i] = i % 251;
    }
    const roundTripSha = sha256Hex(roundTripBytes);
    const chunk1 = roundTripBytes.subarray(0, CENTER_FILE_MCP_PART_MAX_BYTES);
    const chunk2 = roundTripBytes.subarray(CENTER_FILE_MCP_PART_MAX_BYTES);

    const upPart1 = await center.callMcp(rwToken, 'tools/call', {
      name: 'files_upload_part',
      arguments: {
        name: 'mcp-roundtrip.bin',
        offset: 0,
        dataBase64: chunk1.toString('base64'),
        final: false,
      },
    });
    assert.equal(upPart1.status, 200);
    assert.ok(!upPart1.body.result.isError, JSON.stringify(upPart1.body));
    const part1Json = JSON.parse(upPart1.body.result.content[0].text);
    assert.equal(part1Json.complete, false);
    assert.equal(part1Json.receivedBytes, chunk1.length);
    assert.equal(part1Json.nextOffset, chunk1.length);
    assert.equal(typeof part1Json.uploadId, 'string');

    const upPart2 = await center.callMcp(rwToken, 'tools/call', {
      name: 'files_upload_part',
      arguments: {
        uploadId: part1Json.uploadId,
        offset: chunk1.length,
        dataBase64: chunk2.toString('base64'),
        final: true,
        expectedSha256: roundTripSha,
      },
    });
    assert.equal(upPart2.status, 200);
    assert.ok(!upPart2.body.result.isError, JSON.stringify(upPart2.body));
    const part2Json = JSON.parse(upPart2.body.result.content[0].text);
    assert.equal(part2Json.complete, true);
    assert.equal(part2Json.file.name, 'mcp-roundtrip.bin');
    assert.equal(part2Json.file.sizeBytes, roundTripBytes.length);
    assert.equal(part2Json.file.sha256, roundTripSha);
    const mcpFileId = part2Json.file.fileId;

    // Mismatched expectedSha256 on final part fails with VALIDATION_FAILED
    const badShaRes = await center.callMcp(rwToken, 'tools/call', {
      name: 'files_upload_part',
      arguments: {
        name: 'bad-sha.bin',
        offset: 0,
        dataBase64: Buffer.from('abc').toString('base64'),
        final: true,
        expectedSha256: '0'.repeat(64),
      },
    });
    assert.equal(badShaRes.status, 200);
    assert.equal(badShaRes.body.result.isError, true);
    assert.equal(JSON.parse(badShaRes.body.result.content[0].text).error.code, 'VALIDATION_FAILED');

    // Download back using pibot:files:read token and verify EmbeddedResource blob + SHA-256
    const downloadedChunks = [];
    let dlOffset = 0;
    let dlParts = 0;
    while (true) {
      const dlCall = await center.callMcp(readToken, 'tools/call', {
        name: 'files_download_part',
        arguments: { fileId: mcpFileId, offset: dlOffset, limit: CENTER_FILE_MCP_PART_MAX_BYTES },
      });
      assert.equal(dlCall.status, 200);
      assert.ok(!dlCall.body.result.isError, JSON.stringify(dlCall.body));
      assert.equal(dlCall.body.result.content.length, 2);
      const [metaBlock, resourceBlock] = dlCall.body.result.content;
      assert.equal(metaBlock.type, 'text');
      const meta = JSON.parse(metaBlock.text);
      assert.equal('dataBase64' in meta, false);
      assert.equal(meta.fileId, mcpFileId);
      assert.equal(meta.sizeBytes, roundTripBytes.length);
      assert.equal(meta.sha256, roundTripSha);
      assert.equal(meta.offset, dlOffset);

      assert.equal(resourceBlock.type, 'resource');
      assert.equal(
        resourceBlock.resource.uri,
        `pibot-center-file:///${encodeURIComponent(mcpFileId)}?offset=${meta.offset}&nextOffset=${meta.nextOffset}`,
      );
      assert.equal(typeof resourceBlock.resource.mimeType, 'string');
      assert.equal(typeof resourceBlock.resource.blob, 'string');
      const chunkBytes = Buffer.from(resourceBlock.resource.blob, 'base64');
      assert.equal(chunkBytes.length, meta.nextOffset - meta.offset);
      downloadedChunks.push(chunkBytes);
      dlParts += 1;
      dlOffset = meta.nextOffset;
      if (meta.eof) break;
    }
    assert.equal(dlParts, 2);
    const reassembled = Buffer.concat(downloadedChunks);
    assert.equal(Buffer.compare(reassembled, roundTripBytes), 0);
    assert.equal(sha256Hex(reassembled), roundTripSha);

    // 6) Unauthorized scope enforcement across pibot:files:read vs pibot:files:write vs pibot:file-policy:write
    const readTriesDelete = await center.callMcp(readToken, 'tools/call', {
      name: 'files_delete',
      arguments: { fileId: mcpFileId },
    });
    assert.equal(readTriesDelete.body.result.isError, true);
    assert.equal(JSON.parse(readTriesDelete.body.result.content[0].text).error.code, 'TOOL_NOT_FOUND');

    const readTriesUpload = await center.callMcp(readToken, 'tools/call', {
      name: 'files_upload_part',
      arguments: { name: 'unauth.txt', offset: 0, dataBase64: '', final: true },
    });
    assert.equal(readTriesUpload.body.result.isError, true);

    const rwTriesPolicySet = await center.callMcp(rwToken, 'tools/call', {
      name: 'file_policy_set',
      arguments: { maxFileBytes: 128 * 1024 * 1024, quotaBytes: 256 * 1024 * 1024, expectedRevision: 0 },
    });
    assert.equal(rwTriesPolicySet.body.result.isError, true);

    const policyTriesDelete = await center.callMcp(policyToken, 'tools/call', {
      name: 'files_delete',
      arguments: { fileId: mcpFileId },
    });
    assert.equal(policyTriesDelete.body.result.isError, true);

    // Confirm unauthorized calls did NOT delete the file or mutate policy
    assert.equal((await center.request(`/api/files/${mcpFileId}`, { headers: ownerRead })).status, 200);
    assert.equal((await (await center.request('/api/files/policy', { headers: ownerRead })).json()).revision, 0);

    // Authorized pibot:file-policy:write call succeeds and persists to Owner policy view
    const policySetOk = await center.callMcp(policyToken, 'tools/call', {
      name: 'file_policy_set',
      arguments: {
        maxFileBytes: 64 * 1024 * 1024,
        quotaBytes: 512 * 1024 * 1024,
        expectedRevision: 0,
      },
    });
    assert.equal(policySetOk.status, 200);
    assert.ok(!policySetOk.body.result.isError, JSON.stringify(policySetOk.body));
    const policyAfterMcp = await (await center.request('/api/files/policy', { headers: ownerRead })).json();
    assert.equal(policyAfterMcp.revision, 1);
    assert.equal(policyAfterMcp.maxFileBytes, 64 * 1024 * 1024);

    // 7) Reject >16 MiB MCP transfers with MCP_TRANSFER_TOO_LARGE (both download via /mcp and upload)
    const over16MiBBytes = Buffer.alloc(CENTER_FILE_MCP_MAX_BYTES + 1, 0x00);
    const bigUpRes = await center.uploadFile('/api/files?name=over-16mib.bin', over16MiBBytes, {
      headers: ownerWrite,
    });
    assert.equal(bigUpRes.status, 201);
    const { file: bigFile } = await bigUpRes.json();
    assert.equal(bigFile.sizeBytes, CENTER_FILE_MCP_MAX_BYTES + 1);

    const bigMcpDownload = await center.callMcp(readToken, 'tools/call', {
      name: 'files_download_part',
      arguments: { fileId: bigFile.fileId, offset: 0 },
    });
    assert.equal(bigMcpDownload.status, 200);
    assert.equal(bigMcpDownload.body.result.isError, true);
    assert.equal(
      JSON.parse(bigMcpDownload.body.result.content[0].text).error.code,
      'MCP_TRANSFER_TOO_LARGE',
    );

    // Direct uploadPart verification for >16 MiB cap (avoids tripping the 60 req/min /mcp rate limit)
    const oauthActor = { kind: 'oauth', clientId: clientFilesRW.clientId, grantId: 'grant-over-16mib' };
    const fullPartBase64 = Buffer.alloc(CENTER_FILE_MCP_PART_MAX_BYTES, 0x33).toString('base64');
    let uploadId;
    let offset = 0;
    const partsTo16MiB = CENTER_FILE_MCP_MAX_BYTES / CENTER_FILE_MCP_PART_MAX_BYTES; // 128
    for (let i = 0; i < partsTo16MiB; i += 1) {
      const partRes = await center.files.uploadPart(oauthActor, {
        ...(uploadId ? { uploadId } : { name: 'mcp-over-16mib.bin' }),
        offset,
        dataBase64: fullPartBase64,
        final: false,
      });
      uploadId = partRes.uploadId;
      offset = partRes.nextOffset;
    }
    assert.equal(offset, CENTER_FILE_MCP_MAX_BYTES);
    await assert.rejects(
      () => center.files.uploadPart(oauthActor, {
        uploadId,
        offset,
        dataBase64: Buffer.from([0x01]).toString('base64'),
        final: true,
      }),
      (err) => err?.code === 'MCP_TRANSFER_TOO_LARGE',
    );
    assert.equal(center.files.getInFlightBytes(), 0);
    assert.deepEqual(
      fs.readdirSync(center.files.storageDir).filter((entry) => entry.startsWith('.tmp-')),
      [],
    );
  } finally {
    await center.close();
  }
});
