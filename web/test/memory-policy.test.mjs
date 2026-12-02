import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { operationCatalog, operationScopes } from '../../center-contract/operations/index.js';
import { registerAuth } from '../../center-server/auth.js';
import { openCenterStore } from '../../center-server/data/index.js';
import {
  MEMORY_MODES,
  MEMORY_PACKAGE_IDS,
  compiledHindsightOverrides,
  mergeEffectiveConfig,
  validateHindsightBaseUrl,
} from '../../center-server/data/memory-policy.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { MCP_OAUTH_PATHS, registerMcpOAuth } from '../../center-server/mcp/oauth.js';
import { registerMcp } from '../../center-server/mcp/server.js';
import { openOperations } from '../../center-server/operations/index.js';
import { openPackageManager } from '../../center-server/packages/index.js';
import { registerRoutes } from '../../center-server/routes.js';
import { errorStatus } from '../../center-server/server.js';

const centerRequire = createRequire(new URL('../../center-server/package.json', import.meta.url));
const hostRequire = createRequire(new URL('../../host-core/package.json', import.meta.url));
const Fastify = centerRequire('fastify');
const NPM_CLI = path.join(path.dirname(centerRequire.resolve('npm/package.json')), 'bin', 'npm-cli.js');
const tar = hostRequire('tar');
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const HINDSIGHT_SCHEMA = JSON.parse(
  fs.readFileSync(new URL('../../plugins/hindsight/config.schema.json', import.meta.url), 'utf8'),
);
const HINDSIGHT_MANIFEST = JSON.parse(
  fs.readFileSync(new URL('../../plugins/hindsight/capability.json', import.meta.url), 'utf8'),
);
const FILE_MEMORY_SCHEMA = JSON.parse(
  fs.readFileSync(new URL('../../plugins/file-memory/config.schema.json', import.meta.url), 'utf8'),
);
const FILE_MEMORY_MANIFEST = JSON.parse(
  fs.readFileSync(new URL('../../plugins/file-memory/capability.json', import.meta.url), 'utf8'),
);

const PASSWORD = 'owner-password-for-memory-policy-tests';
const PUBLIC_URL = 'https://center.memory.test';
const RESOURCE_URL = `${PUBLIC_URL}/mcp`;
const ENCRYPTION_KEY = new Uint8Array(32).fill(11);

function ownerPasswordHash(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 64).toString('hex')}`;
}

function cookieOf(res, previous = '') {
  const raw = res.headers['set-cookie'];
  const cookies = (Array.isArray(raw) ? raw : [raw])
    .filter(Boolean)
    .map((value) => value.split(';')[0]);
  return cookies.length ? cookies.join('; ') : previous;
}

function formBody(fields) {
  return new URLSearchParams(fields).toString();
}

function seedBuiltinMemoryPlugins(
  store,
  {
    hindsightId = 'inst-hindsight',
    fileMemoryId = 'inst-file-memory',
    hindsightEnabled = true,
    fileMemoryEnabled = true,
    hindsightGlobalConfig = null,
  } = {},
) {
  store.putPackageVersion({
    packageId: MEMORY_PACKAGE_IDS.hindsight,
    version: HINDSIGHT_MANIFEST.version,
    kind: 'plugin',
    digest: 'sha256:hindsight-test',
    artifactRef: null,
    manifest: HINDSIGHT_MANIFEST,
    configSchema: HINDSIGHT_SCHEMA,
  });
  store.putPackageVersion({
    packageId: MEMORY_PACKAGE_IDS.file,
    version: FILE_MEMORY_MANIFEST.version,
    kind: 'plugin',
    digest: 'sha256:file-memory-test',
    artifactRef: null,
    manifest: FILE_MEMORY_MANIFEST,
    configSchema: FILE_MEMORY_SCHEMA,
  });

  store.putInstallation({
    installationId: hindsightId,
    packageId: MEMORY_PACKAGE_IDS.hindsight,
    displayName: 'Hindsight（需配置服务地址）',
    kind: 'plugin',
    source: { type: 'artifact', artifactRef: 'builtin-hindsight' },
    target: 'host',
    targetVersion: HINDSIGHT_MANIFEST.version,
    enabled: hindsightEnabled,
    activation: {
      status: hindsightEnabled ? 'enabled' : 'disabled',
      error: null,
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    revision: 0,
  }, null);

  if (hindsightGlobalConfig) {
    const current = store.getInstallationConfig(hindsightId);
    store.putInstallationConfig(hindsightId, {
      expectedRevision: current.revision,
      globalConfig: hindsightGlobalConfig,
    });
  }

  store.putInstallation({
    installationId: fileMemoryId,
    packageId: MEMORY_PACKAGE_IDS.file,
    displayName: '文件记忆',
    kind: 'plugin',
    source: { type: 'artifact', artifactRef: 'builtin-file-memory' },
    target: 'host',
    targetVersion: FILE_MEMORY_MANIFEST.version,
    enabled: fileMemoryEnabled,
    activation: {
      status: fileMemoryEnabled ? 'enabled' : 'disabled',
      error: null,
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    revision: 0,
  }, null);

  return { hindsightId, fileMemoryId };
}

async function makePluginArchive(workDir, { packageId, pkgName, displayName, version, configSchema, actions = [] }) {
  const stage = path.join(workDir, `${pkgName}-${version}`);
  fs.mkdirSync(stage, { recursive: true });
  fs.writeFileSync(
    path.join(stage, 'package.json'),
    JSON.stringify({ name: pkgName, version, type: 'module' }, null, 2),
  );
  fs.writeFileSync(
    path.join(stage, 'capability.json'),
    JSON.stringify(
      {
        manifestVersion: 1,
        id: packageId,
        version,
        kind: 'plugin',
        displayName,
        hostApi: '^1.0.0',
        durableApi: '1.5.2',
        components: { host: { entry: 'entry.js' } },
        platforms: ['windows', 'linux', 'android'],
        configSchema: 'config.schema.json',
        stateVersion: 1,
        contributions: ['tools', 'actions'],
        actions,
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(stage, 'config.schema.json'),
    JSON.stringify(configSchema, null, 2),
  );
  fs.writeFileSync(path.join(stage, 'entry.js'), `export default function () { return { version: '${version}' }; }\n`);
  fs.writeFileSync(
    path.join(stage, 'package-lock.json'),
    JSON.stringify(
      {
        name: pkgName,
        version,
        lockfileVersion: 3,
        requires: true,
        packages: { '': { name: pkgName, version } },
      },
      null,
      2,
    ),
  );
  const archive = path.join(workDir, `${pkgName}-${version}.tgz`);
  await tar.create({ cwd: stage, file: archive, gzip: true, portable: true }, fs.readdirSync(stage));
  return fs.readFileSync(archive);
}

function seedAdditionalMemoryInstallation(
  store,
  { installationId, packageId, displayName, version, enabled = true },
) {
  store.putInstallation({
    installationId,
    packageId,
    displayName,
    kind: 'plugin',
    source: { type: 'artifact', artifactRef: `builtin-${installationId}` },
    target: 'host',
    targetVersion: version,
    enabled,
    activation: {
      status: enabled ? 'enabled' : 'disabled',
      error: null,
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    revision: 0,
  }, null);
}

async function createIsolatedBuiltinPluginsFixture(manifestItems) {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-builtin-fixture-'));
  const builtinDir = path.join(fixtureRoot, 'build', 'builtin-plugins');
  const serverDir = path.join(fixtureRoot, 'center-server');
  fs.mkdirSync(builtinDir, { recursive: true });
  fs.mkdirSync(serverDir, { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');

  const manifest = [];
  for (const { archiveBuffer, ...entry } of manifestItems) {
    if (archiveBuffer) {
      fs.writeFileSync(path.join(builtinDir, entry.file), archiveBuffer);
    }
    manifest.push(entry);
  }
  fs.writeFileSync(path.join(builtinDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  const builtinPluginsCopy = path.join(serverDir, 'builtin-plugins.js');
  fs.copyFileSync(path.join(REPO_ROOT, 'center-server', 'builtin-plugins.js'), builtinPluginsCopy);
  const { initializeBuiltinPlugins } = await import(pathToFileURL(builtinPluginsCopy).href);

  return {
    fixtureRoot,
    initializeBuiltinPlugins,
    cleanup() {
      fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

function openDeviceEventStream(baseUrl, deviceId, token) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let buffer = '';
    let settled = false;

    const req = http.request(
      `${baseUrl}/api/host/events`,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          'x-device-id': deviceId,
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          if (!settled) {
            settled = true;
            reject(new Error(`SSE failed for ${deviceId}: HTTP ${res.statusCode}`));
          }
          return;
        }
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const match = /^event:\s*(.+)$/m.exec(frame);
            if (!match) continue;
            const name = match[1].trim();
            events.push(name);
            for (let i = waiters.length - 1; i >= 0; i -= 1) {
              if (waiters[i].check()) {
                const { resolve: done, timer } = waiters[i];
                waiters.splice(i, 1);
                clearTimeout(timer);
                done();
              }
            }
          }
          if (!settled && events.includes('heartbeat')) {
            settled = true;
            resolve(handle);
          }
        });
      },
    );

    const handle = {
      events,
      waitForEvent(eventName, minCount = 1, timeoutMs = 3000) {
        const count = () => events.filter((item) => item === eventName).length;
        if (count() >= minCount) return Promise.resolve();
        return new Promise((resWait, rejWait) => {
          const timer = setTimeout(() => {
            const idx = waiters.findIndex((item) => item.timer === timer);
            if (idx !== -1) waiters.splice(idx, 1);
            rejWait(
              new Error(`Timed out waiting for ${minCount} '${eventName}' event(s) on ${deviceId}; saw ${JSON.stringify(events)}`),
            );
          }, timeoutMs);
          waiters.push({ check: () => count() >= minCount, resolve: resWait, timer });
        });
      },
      close() {
        for (const item of waiters.splice(0)) clearTimeout(item.timer);
        req.destroy();
      },
    };

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

async function openCenterHarness({
  seedPlugins = true,
  hindsightGlobalConfig = null,
  relayCall = null,
  reconcileDevice = null,
  mcpClients = [],
} = {}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-memory-policy-http-'));
  const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
  const relayCalls = [];
  const reconciledDevices = [];
  const onlineDeviceIds = ['dev-1', 'dev-2'];

  const bridge = openHostBridge({
    dataRoot,
    store,
    linkUrl: 'wss://127.0.0.1:1',
    relay: {
      getStatus: () => ({ onlineDeviceIds }),
      async call(_from, target, method, params) {
        relayCalls.push({ target, method, params });
        if (typeof relayCall === 'function') {
          return relayCall({ target, method, params });
        }
        throw Object.assign(new Error('Device offline'), { code: 'DEVICE_OFFLINE' });
      },
    },
  });

  const dev1Token = randomBytes(32).toString('base64url');
  const dev2Token = randomBytes(32).toString('base64url');
  bridge.registry.register({ deviceId: 'dev-1', token: dev1Token, displayName: 'Workstation' });
  bridge.registry.register({ deviceId: 'dev-2', token: dev2Token, displayName: 'Laptop' });
  store.ensureDeviceOAuthGrant('dev-1');
  store.ensureDeviceOAuthGrant('dev-2');

  let pluginIds = null;
  if (seedPlugins) {
    pluginIds = seedBuiltinMemoryPlugins(store, { hindsightGlobalConfig });
  }

  store.replaceDeviceBots('dev-1', [
    { deviceId: 'dev-1', botId: 'bot-1', name: 'Alpha', isPrimary: true },
    { deviceId: 'dev-1', botId: 'bot-2', name: 'Beta', isPrimary: false },
  ]);
  store.replaceDeviceBots('dev-2', [
    { deviceId: 'dev-2', botId: 'bot-3', name: 'Gamma', isPrimary: true },
  ]);

  const packages = {
    async reconcileDevice(deviceId) {
      reconciledDevices.push(deviceId);
      if (typeof reconcileDevice === 'function') {
        return reconcileDevice(deviceId);
      }
    },
    revalidate() {},
  };

  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    let code = error.code;
    if (code === 'FST_CSRF_INVALID_TOKEN' || code === 'FST_CSRF_MISSING_SECRET') code = 'CSRF_INVALID';
    else if (error.statusCode === 429) code = 'RATE_LIMITED';
    else if (error.statusCode === 400 && !errorStatus[code]) code = 'INVALID_ARGUMENT';
    if (!errorStatus[code]) code = 'INTERNAL_ERROR';
    reply.code(errorStatus[code] || 500).send({ error: { code, message: error.message } });
  });

  await registerAuth(app, { sessionKey: randomBytes(32), ownerPasswordHash: ownerPasswordHash(PASSWORD) });
  const routes = registerRoutes(app, {
    store,
    packages,
    bridge,
    execution: {},
    oauth: {},
    linkUrl: 'wss://127.0.0.1:1',
    turns: {},
    catalog: { status: () => ({ source: 'test' }) },
    publicUrl: PUBLIC_URL,
    createOperations: openOperations,
  });

  let mcpOAuth = null;
  if (mcpClients.length > 0) {
    mcpOAuth = registerMcpOAuth(app, {
      publicUrl: PUBLIC_URL,
      clients: mcpClients,
      supportedScopes: operationScopes,
      cleanupIntervalMs: 60 * 60 * 1000,
    });
    registerMcp(app, {
      publicUrl: PUBLIC_URL,
      authenticate: mcpOAuth.authenticate,
      operations: routes.operations,
      rateLimit: { max: 200, ipMax: 200 },
    });
  }

  await app.ready();

  let rpcSeq = 1;

  async function login() {
    let res = await app.inject({ method: 'GET', url: '/api/session' });
    let cookie = cookieOf(res);
    res = await app.inject({
      method: 'POST',
      url: '/api/session',
      headers: { cookie, 'x-csrf-token': res.json().csrfToken },
      payload: { password: PASSWORD },
    });
    assert.equal(res.statusCode, 200, res.body);
    cookie = cookieOf(res, cookie);
    res = await app.inject({ method: 'GET', url: '/api/session', headers: { cookie } });
    assert.equal(res.json().authenticated, true);
    return { cookie: cookieOf(res, cookie), csrf: res.json().csrfToken };
  }

  function owner(session) {
    const headers = (write) => ({
      cookie: session.cookie,
      ...(write ? { 'x-csrf-token': session.csrf } : {}),
    });
    return {
      get: (url) => app.inject({ method: 'GET', url, headers: headers(false) }),
      post: (url, payload = {}) => app.inject({ method: 'POST', url, headers: headers(true), payload }),
      put: (url, payload) => app.inject({ method: 'PUT', url, headers: headers(true), payload }),
      del: (url) => app.inject({ method: 'DELETE', url, headers: headers(true) }),
    };
  }

  async function issueMcpToken(ownerSession, client, scope = client.scopes.join(' ')) {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: client.clientId,
      redirect_uri: client.redirectUris[0],
      scope,
      state: `state-${client.clientId}`,
      resource: RESOURCE_URL,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });

    const consentRes = await app.inject({
      method: 'GET',
      url: `${MCP_OAUTH_PATHS.authorize}?${query.toString()}`,
      headers: { cookie: ownerSession.cookie },
    });
    assert.equal(consentRes.statusCode, 200, consentRes.body);
    const consentId = /name="consent_id"\s+value="([^"]+)"/.exec(consentRes.body)?.[1];
    const csrfToken = /name="csrf_token"\s+value="([^"]+)"/.exec(consentRes.body)?.[1];
    assert.ok(consentId && csrfToken);

    const approveRes = await app.inject({
      method: 'POST',
      url: MCP_OAUTH_PATHS.authorize,
      headers: {
        cookie: ownerSession.cookie,
        origin: PUBLIC_URL,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: formBody({
        consent_id: consentId,
        csrf_token: csrfToken,
        decision: 'approve',
      }),
    });
    assert.equal(approveRes.statusCode, 302, approveRes.body);
    const code = new URL(approveRes.headers.location).searchParams.get('code');
    assert.ok(code);

    const tokenRes = await app.inject({
      method: 'POST',
      url: MCP_OAUTH_PATHS.token,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: formBody({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: client.redirectUris[0],
        client_id: client.clientId,
        client_secret: client.clientSecret,
        resource: RESOURCE_URL,
      }),
    });
    assert.equal(tokenRes.statusCode, 200, tokenRes.body);
    return tokenRes.json().access_token;
  }

  async function mcpRpc(token, method, params = {}) {
    return app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: rpcSeq++,
        method,
        params,
      },
    });
  }

  async function mcpCallTool(token, name, args) {
    const res = await mcpRpc(token, 'tools/call', { name, arguments: args });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.ok(body.result, `expected MCP result: ${res.body}`);
    const text = body.result.content?.[0]?.text ?? '';
    return {
      isError: Boolean(body.result.isError),
      data: text ? JSON.parse(text) : null,
      raw: res.body,
    };
  }

  function hostOperationCall(deviceId, botId, name, args = {}) {
    const token = deviceId === 'dev-1' ? dev1Token : dev2Token;
    return app.inject({
      method: 'POST',
      url: '/api/host/operations/call',
      headers: {
        authorization: `Bearer ${token}`,
        'x-device-id': deviceId,
      },
      payload: { botId, name, args },
    });
  }

  return {
    app,
    store,
    bridge,
    routes,
    dataRoot,
    pluginIds,
    deviceTokens: { 'dev-1': dev1Token, 'dev-2': dev2Token },
    relayCalls,
    reconciledDevices,
    login,
    owner,
    issueMcpToken,
    mcpRpc,
    mcpCallTool,
    hostOperationCall,
    async close() {
      routes.close();
      if (mcpOAuth) mcpOAuth.close();
      await app.close();
      bridge.close();
      store.close();
      fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('schema v13 -> v14 lossless migration preserves active Hindsight config, custom Bot overrides, disabled Bots, and file-memory overrides', () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-migrate-hs-'));
  const sql = (fn) => {
    const db = new DatabaseSync(path.join(dataRoot, 'center.sqlite'));
    try { return fn(db); } finally { db.close(); }
  };

  try {
    let store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
    seedBuiltinMemoryPlugins(store, {
      hindsightId: 'inst-hs',
      fileMemoryId: 'inst-fm',
      hindsightEnabled: true,
      fileMemoryEnabled: true,
      hindsightGlobalConfig: {
        baseUrl: 'https://hs.example.com',
        projectId: 'global-proj',
        mode: 'read-write',
        agentUse: 'coding',
        sharedMemory: false,
      },
    });
    store.replaceDeviceBots('dev-1', [
      { deviceId: 'dev-1', botId: 'bot-inherit', name: 'Inherit', isPrimary: true },
      { deviceId: 'dev-1', botId: 'bot-custom', name: 'Custom', isPrimary: false },
      { deviceId: 'dev-1', botId: 'bot-disabled', name: 'Disabled', isPrimary: false },
      { deviceId: 'dev-1', botId: 'bot-file', name: 'FileBot', isPrimary: false },
    ]);
    store.close();

    // Rewind to schema v13 with realistic pre-v14 bindings.
    sql((db) => {
      db.exec(`
        DROP TABLE bot_memory_policies;
        DROP TABLE memory_policy;
        DELETE FROM bindings;
        PRAGMA user_version = 13;
      `);
      const insertBinding = db.prepare('INSERT INTO bindings (device_id, bot_id, installation_id, json) VALUES (?, ?, ?, ?)');
      insertBinding.run(
        'dev-1',
        'bot-inherit',
        'inst-hs',
        JSON.stringify({
          deviceId: 'dev-1',
          botId: 'bot-inherit',
          installationId: 'inst-hs',
          enabled: true,
          overrides: {},
          revision: 1,
        }),
      );
      insertBinding.run(
        'dev-1',
        'bot-custom',
        'inst-hs',
        JSON.stringify({
          deviceId: 'dev-1',
          botId: 'bot-custom',
          installationId: 'inst-hs',
          enabled: true,
          overrides: { projectId: 'legacy-bank-custom', mode: 'read-only' },
          revision: 2,
        }),
      );
      insertBinding.run(
        'dev-1',
        'bot-disabled',
        'inst-hs',
        JSON.stringify({
          deviceId: 'dev-1',
          botId: 'bot-disabled',
          installationId: 'inst-hs',
          enabled: false,
          overrides: { projectId: 'kept-while-disabled' },
          revision: 2,
        }),
      );
      insertBinding.run(
        'dev-1',
        'bot-file',
        'inst-hs',
        JSON.stringify({
          deviceId: 'dev-1',
          botId: 'bot-file',
          installationId: 'inst-hs',
          enabled: false,
          overrides: {},
          revision: 1,
        }),
      );
      insertBinding.run(
        'dev-1',
        'bot-file',
        'inst-fm',
        JSON.stringify({
          deviceId: 'dev-1',
          botId: 'bot-file',
          installationId: 'inst-fm',
          enabled: true,
          overrides: {},
          revision: 1,
        }),
      );
    });

    store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
    try {
      assert.equal(sql((db) => db.prepare('PRAGMA user_version').get().user_version), 14);

      const policy = store.getMemoryPolicy();
      assert.equal(policy.mode, 'hindsight');
      assert.equal(policy.revision, 0);
      assert.equal(policy.hindsight.globalConfig.baseUrl, 'https://hs.example.com');
      assert.equal(policy.hindsight.globalConfig.projectId, 'global-proj');

      const inheritView = store.getBotMemoryPolicy('dev-1', 'bot-inherit');
      assert.equal(inheritView.overrideMode, null);
      assert.equal(inheritView.effectiveMode, 'hindsight');
      assert.deepEqual(inheritView.hindsight.overrides, {});

      const customView = store.getBotMemoryPolicy('dev-1', 'bot-custom');
      assert.equal(customView.overrideMode, 'hindsight');
      assert.equal(customView.effectiveMode, 'hindsight');
      assert.deepEqual(customView.hindsight.overrides, {
        projectId: 'legacy-bank-custom',
        mode: 'read-only',
      });
      assert.equal(customView.hindsight.effectiveConfig.projectId, 'legacy-bank-custom');

      const disabledView = store.getBotMemoryPolicy('dev-1', 'bot-disabled');
      assert.equal(disabledView.overrideMode, 'off');
      assert.equal(disabledView.effectiveMode, 'off');
      assert.deepEqual(disabledView.hindsight.overrides, { projectId: 'kept-while-disabled' });

      const fileView = store.getBotMemoryPolicy('dev-1', 'bot-file');
      assert.equal(fileView.overrideMode, 'file');
      assert.equal(fileView.effectiveMode, 'file');
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('schema v13 -> v14 migrates file-memory bindings cleanly and fresh DB defaults to off with zero Host deployment', async () => {
  // Part A & B: v13 -> v14 with active file-memory (all Bots bound vs subset bound).
  for (const bindAll of [true, false]) {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-migrate-fm-'));
    try {
      let store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
      seedBuiltinMemoryPlugins(store, {
        hindsightId: 'inst-hs',
        fileMemoryId: 'inst-fm',
        hindsightEnabled: false,
        fileMemoryEnabled: true,
      });
      store.replaceDeviceBots('dev-1', [
        { deviceId: 'dev-1', botId: 'bot-a', name: 'Alpha', isPrimary: true },
        { deviceId: 'dev-1', botId: 'bot-b', name: 'Beta', isPrimary: false },
      ]);
      store.close();

      const db = new DatabaseSync(path.join(dataRoot, 'center.sqlite'));
      try {
        db.exec(`
          DROP TABLE bot_memory_policies;
          DROP TABLE memory_policy;
          DELETE FROM bindings;
          PRAGMA user_version = 13;
        `);
        const insertBinding = db.prepare('INSERT INTO bindings (device_id, bot_id, installation_id, json) VALUES (?, ?, ?, ?)');
        insertBinding.run(
          'dev-1',
          'bot-a',
          'inst-fm',
          JSON.stringify({
            deviceId: 'dev-1',
            botId: 'bot-a',
            installationId: 'inst-fm',
            enabled: true,
            overrides: {},
            revision: 1,
          }),
        );
        if (bindAll) {
          insertBinding.run(
            'dev-1',
            'bot-b',
            'inst-fm',
            JSON.stringify({
              deviceId: 'dev-1',
              botId: 'bot-b',
              installationId: 'inst-fm',
              enabled: true,
              overrides: {},
              revision: 1,
            }),
          );
        }
      } finally {
        db.close();
      }

      store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
      try {
        const policy = store.getMemoryPolicy();
        if (bindAll) {
          assert.equal(policy.mode, 'file');
          assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-a').overrideMode, null);
          assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-a').effectiveMode, 'file');
          assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-b').overrideMode, null);
          assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-b').effectiveMode, 'file');
        } else {
          assert.equal(policy.mode, 'off');
          assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-a').overrideMode, 'file');
          assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-a').effectiveMode, 'file');
          assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-b').overrideMode, null);
          assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-b').effectiveMode, 'off');
        }
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  // Part C: Fresh DB with both built-in plugins globally active (enabled: true) and NO Hindsight baseUrl -> mode 'off', zero Host deployment.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-fresh-archives-'));
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-fresh-center-'));
  const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
  const packages = await openPackageManager({
    dataRoot,
    store,
    npmPath: NPM_CLI,
    onChange: () => {},
    withActivation: async (_id, publish) => {
      await publish();
      return true;
    },
    probeCenterMcp: async () => ({ tools: [] }),
  });

  try {
    store.replaceDeviceBots('dev-1', [
      { deviceId: 'dev-1', botId: 'bot-a', name: 'Alpha', isPrimary: true },
      { deviceId: 'dev-1', botId: 'bot-b', name: 'Beta', isPrimary: false },
    ]);

    const hsArchive = await makePluginArchive(workDir, {
      packageId: MEMORY_PACKAGE_IDS.hindsight,
      pkgName: 'e-launcher-hindsight',
      displayName: 'Hindsight（需配置服务地址）',
      version: '1.2.2',
      configSchema: HINDSIGHT_SCHEMA,
      actions: HINDSIGHT_MANIFEST.actions,
    });
    const fmArchive = await makePluginArchive(workDir, {
      packageId: MEMORY_PACKAGE_IDS.file,
      pkgName: 'e-launcher-file-memory',
      displayName: '文件记忆',
      version: '1.0.0',
      configSchema: FILE_MEMORY_SCHEMA,
      actions: FILE_MEMORY_MANIFEST.actions,
    });

    const hsUpload = await packages.uploadArtifact([hsArchive]);
    const hsInstall = await packages.install({
      requestId: randomUUID(),
      kind: 'plugin',
      target: 'host',
      displayName: 'Hindsight（需配置服务地址）',
      source: { type: 'artifact', artifactRef: hsUpload.artifactRef },
    });
    await packages.idle();
    const hsInstId = store.getOperation(hsInstall.operationId).installationId;
    // Enabling Hindsight globally with NO baseUrl succeeds because e-launcher.hindsight is not in DEFAULT_BINDINGS.
    await packages.enable(hsInstId, { requestId: randomUUID() });
    await packages.idle();

    const fmUpload = await packages.uploadArtifact([fmArchive]);
    const fmInstall = await packages.install({
      requestId: randomUUID(),
      kind: 'plugin',
      target: 'host',
      displayName: '文件记忆',
      source: { type: 'artifact', artifactRef: fmUpload.artifactRef },
    });
    await packages.idle();
    const fmInstId = store.getOperation(fmInstall.operationId).installationId;
    await packages.enable(fmInstId, { requestId: randomUUID() });
    await packages.idle();

    const policy = store.getMemoryPolicy();
    assert.equal(policy.mode, 'off');
    assert.equal(policy.hindsight.available, true);
    assert.equal(policy.hindsight.activationStatus, 'enabled');
    assert.equal(policy.hindsight.globalConfig.baseUrl, undefined);
    assert.equal(policy.fileMemory.available, true);
    assert.equal(policy.fileMemory.activationStatus, 'enabled');

    // Zero Host deployment when mode is 'off' and no Bot overrides.
    await packages.reconcileDevice('dev-1');
    assert.deepEqual(store.listDeploymentPlans('dev-1'), []);

    // Enabling file mode on Bot A deploys ONLY file-memory (never Hindsight).
    store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: 0, overrideMode: 'file' });
    await packages.reconcileDevice('dev-1');
    const plansOnFile = store.listDeploymentPlans('dev-1');
    assert.equal(plansOnFile.length, 1);
    assert.equal(plansOnFile[0].installationId, fmInstId);
    assert.notEqual(plansOnFile[0].action, 'disable');

    // Switching Bot A back to 'off' produces a disable plan for file-memory and still zero plan for Hindsight.
    store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: 1, overrideMode: 'off' });
    await packages.reconcileDevice('dev-1');
    const plansAfterOff = store.listDeploymentPlans('dev-1');
    assert.equal(plansAfterOff.length, 1);
    assert.equal(plansAfterOff[0].installationId, fmInstId);
    assert.equal(plansAfterOff[0].action, 'disable');
  } finally {
    await packages.close();
    store.close();
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('full 3-tier global x per-Bot inheritance/override matrix compiles mutually exclusive bindings and preserves hindsightOverrides round-trip', () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-matrix-'));
  const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });

  try {
    assert.deepEqual(MEMORY_MODES, ['off', 'file', 'hindsight']);
    const { hindsightId, fileMemoryId } = seedBuiltinMemoryPlugins(store);

    store.replaceDeviceBots('dev-1', [
      { deviceId: 'dev-1', botId: 'bot-a', name: 'Alpha', isPrimary: true },
      { deviceId: 'dev-1', botId: 'bot-b', name: 'Beta', isPrimary: false },
      { deviceId: 'dev-1', botId: 'bot-c', name: 'Gamma', isPrimary: false },
    ]);
    store.replaceDeviceBots('dev-2', [
      { deviceId: 'dev-2', botId: 'bot-d', name: 'Delta', isPrimary: true },
    ]);

    const bindingState = (deviceId, botId) => ({
      file: store.getBotCapability(deviceId, botId, fileMemoryId),
      hindsight: store.getBotCapability(deviceId, botId, hindsightId),
    });

    // 1. Global 'off' + Bot inherit (null) -> both disabled.
    assert.equal(store.getMemoryPolicy().mode, 'off');
    for (const [deviceId, botId] of [['dev-1', 'bot-a'], ['dev-1', 'bot-b'], ['dev-1', 'bot-c'], ['dev-2', 'bot-d']]) {
      const state = bindingState(deviceId, botId);
      assert.equal(state.file.enabled, false);
      assert.equal(state.hindsight.enabled, false);
    }

    // 2. Global 'off' + Bot override 'file' -> file-memory enabled, hindsight disabled.
    const botAFile = store.putBotMemoryPolicy('dev-1', 'bot-a', {
      expectedRevision: 0,
      overrideMode: 'file',
    });
    assert.equal(botAFile.effectiveMode, 'file');
    assert.deepEqual(botAFile.affectedDeviceIds, ['dev-1']);
    assert.equal(bindingState('dev-1', 'bot-a').file.enabled, true);
    assert.equal(bindingState('dev-1', 'bot-a').hindsight.enabled, false);
    assert.equal(bindingState('dev-1', 'bot-b').file.enabled, false);

    // 3. Global 'off' + Bot override 'hindsight' using per-Bot baseUrl (even when global baseUrl is unset!).
    const botBHindsight = store.putBotMemoryPolicy('dev-1', 'bot-b', {
      expectedRevision: 0,
      overrideMode: 'hindsight',
      hindsightOverrides: {
        baseUrl: 'http://localhost:8888/',
        projectId: 'bot-b-local',
      },
    });
    assert.equal(botBHindsight.effectiveMode, 'hindsight');
    assert.equal(botBHindsight.hindsight.overrides.baseUrl, 'http://localhost:8888');
    assert.equal(bindingState('dev-1', 'bot-b').hindsight.enabled, true);
    assert.equal(bindingState('dev-1', 'bot-b').file.enabled, false);
    assert.equal(bindingState('dev-1', 'bot-b').hindsight.effectiveConfig.baseUrl, 'http://localhost:8888');

    // 4. Global 'off' with saved global baseUrl + Bot C override 'hindsight' (inherits global baseUrl).
    const globalWithHsCfg = store.putMemoryPolicy({
      expectedRevision: 0,
      mode: 'off',
      hindsightGlobalConfig: {
        baseUrl: 'https://hs.global.test/',
        projectId: 'global-default',
        mode: 'read-write',
        agentUse: 'coding',
        sharedMemory: false,
      },
    });
    assert.equal(globalWithHsCfg.mode, 'off');
    assert.equal(globalWithHsCfg.revision, 1);
    assert.equal(globalWithHsCfg.hindsight.globalConfig.baseUrl, 'https://hs.global.test');

    const botCHs = store.putBotMemoryPolicy('dev-1', 'bot-c', {
      expectedRevision: 0,
      overrideMode: 'hindsight',
      hindsightOverrides: {
        projectId: 'bot-c-custom',
        mode: 'read-only',
        timeoutMs: 12000,
      },
    });
    assert.equal(botCHs.effectiveMode, 'hindsight');
    assert.equal(bindingState('dev-1', 'bot-c').hindsight.enabled, true);
    assert.equal(bindingState('dev-1', 'bot-c').file.enabled, false);
    assert.equal(bindingState('dev-1', 'bot-c').hindsight.effectiveConfig.baseUrl, 'https://hs.global.test');
    assert.equal(bindingState('dev-1', 'bot-c').hindsight.effectiveConfig.projectId, 'bot-c-custom');

    // 5. Global 'file': inheriting Bot D gets file-memory immediately; independent overrides stay intact.
    const globalFile = store.putMemoryPolicy({ expectedRevision: 1, mode: 'file' });
    assert.equal(globalFile.mode, 'file');
    assert.equal(globalFile.revision, 2);
    assert.ok(globalFile.affectedDeviceIds.includes('dev-2'));
    assert.equal(bindingState('dev-2', 'bot-d').file.enabled, true);
    assert.equal(bindingState('dev-2', 'bot-d').hindsight.enabled, false);
    assert.equal(bindingState('dev-1', 'bot-b').hindsight.enabled, true);
    assert.equal(bindingState('dev-1', 'bot-b').file.enabled, false);

    // Give Bot A an explicit 'off' override, then switch Global 'file' -> 'hindsight'.
    store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: 1, overrideMode: 'off' });
    assert.equal(bindingState('dev-1', 'bot-a').file.enabled, false);
    assert.equal(bindingState('dev-1', 'bot-a').hindsight.enabled, false);

    const globalHs = store.putMemoryPolicy({ expectedRevision: 2, mode: 'hindsight' });
    assert.equal(globalHs.mode, 'hindsight');
    assert.equal(globalHs.revision, 3);
    // Inheriting Bot D switches immediately from file-memory -> hindsight with clean {} overrides!
    assert.equal(bindingState('dev-2', 'bot-d').file.enabled, false);
    assert.equal(bindingState('dev-2', 'bot-d').hindsight.enabled, true);
    assert.deepEqual(bindingState('dev-2', 'bot-d').hindsight.overrides, {});
    // Bot A ('off' override) stays disabled!
    assert.equal(bindingState('dev-1', 'bot-a').file.enabled, false);
    assert.equal(bindingState('dev-1', 'bot-a').hindsight.enabled, false);

    // 6. Global 'hindsight' + Bot A override 'file' -> mutually exclusive bindings.
    store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: 2, overrideMode: 'file' });
    assert.equal(bindingState('dev-1', 'bot-a').file.enabled, true);
    assert.equal(bindingState('dev-1', 'bot-a').hindsight.enabled, false);

    // 7. Round-trip preservation of Bot C hindsightOverrides across hindsight -> file -> off -> inherit -> hindsight!
    const expectedSavedOverrides = {
      projectId: 'bot-c-custom',
      mode: 'read-only',
      timeoutMs: 12000,
    };

    const cFile = store.putBotMemoryPolicy('dev-1', 'bot-c', { expectedRevision: 1, overrideMode: 'file' });
    assert.equal(cFile.effectiveMode, 'file');
    assert.deepEqual(cFile.hindsight.overrides, expectedSavedOverrides);
    assert.equal(bindingState('dev-1', 'bot-c').file.enabled, true);
    assert.equal(bindingState('dev-1', 'bot-c').hindsight.enabled, false);

    const cOff = store.putBotMemoryPolicy('dev-1', 'bot-c', { expectedRevision: 2, overrideMode: 'off' });
    assert.equal(cOff.effectiveMode, 'off');
    assert.deepEqual(cOff.hindsight.overrides, expectedSavedOverrides);
    assert.equal(bindingState('dev-1', 'bot-c').file.enabled, false);
    assert.equal(bindingState('dev-1', 'bot-c').hindsight.enabled, false);

    // Inherit while Global is 'hindsight': compiled Hindsight binding overrides MUST be clean {} while stored overrides stay preserved!
    const cInherit = store.putBotMemoryPolicy('dev-1', 'bot-c', { expectedRevision: 3, overrideMode: null });
    assert.equal(cInherit.overrideMode, null);
    assert.equal(cInherit.effectiveMode, 'hindsight');
    assert.deepEqual(cInherit.hindsight.overrides, expectedSavedOverrides);
    assert.equal(cInherit.hindsight.effectiveConfig.projectId, 'global-default');
    assert.equal(bindingState('dev-1', 'bot-c').hindsight.enabled, true);
    assert.deepEqual(bindingState('dev-1', 'bot-c').hindsight.overrides, {});
    assert.equal(bindingState('dev-1', 'bot-c').file.enabled, false);

    const policyDuringInherit = store.getMemoryPolicy();
    const botCSummary = policyDuringInherit.bots.find((b) => b.botId === 'bot-c');
    assert.equal(botCSummary.overrideMode, null);
    assert.equal(botCSummary.hasCustomHindsightOverrides, false);

    // Switch back to overrideMode 'hindsight' without passing hindsightOverrides -> custom overrides restore seamlessly!
    const cBackToHs = store.putBotMemoryPolicy('dev-1', 'bot-c', { expectedRevision: 4, overrideMode: 'hindsight' });
    assert.equal(cBackToHs.overrideMode, 'hindsight');
    assert.deepEqual(cBackToHs.hindsight.overrides, expectedSavedOverrides);
    assert.deepEqual(bindingState('dev-1', 'bot-c').hindsight.overrides, expectedSavedOverrides);
    assert.equal(bindingState('dev-1', 'bot-c').hindsight.effectiveConfig.projectId, 'bot-c-custom');

    // 8. Resetting Bot A to overrideMode: null restores inheritance cleanly when Global flips hindsight -> off -> file.
    store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: 3, overrideMode: null });
    assert.equal(bindingState('dev-1', 'bot-a').hindsight.enabled, true);
    assert.equal(bindingState('dev-1', 'bot-a').file.enabled, false);

    store.putMemoryPolicy({ expectedRevision: 3, mode: 'off' });
    assert.equal(bindingState('dev-1', 'bot-a').hindsight.enabled, false);
    assert.equal(bindingState('dev-1', 'bot-a').file.enabled, false);
    assert.equal(bindingState('dev-2', 'bot-d').hindsight.enabled, false);
    assert.equal(bindingState('dev-1', 'bot-c').hindsight.enabled, true);

    // 9. Newly registered Bot automatically inherits current Global mode.
    store.putMemoryPolicy({ expectedRevision: 4, mode: 'file' });
    store.upsertDeviceBot('dev-2', { deviceId: 'dev-2', botId: 'bot-new', name: 'NewBot' });
    assert.equal(bindingState('dev-2', 'bot-new').file.enabled, true);
    assert.equal(bindingState('dev-2', 'bot-new').hindsight.enabled, false);
  } finally {
    store.close();
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('validation, CAS conflicts, legacy putBotCapability mutual exclusion, and Bot removal cleanup', () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-validation-'));
  const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
  const sql = (fn) => {
    const db = new DatabaseSync(path.join(dataRoot, 'center.sqlite'));
    try { return fn(db); } finally { db.close(); }
  };

  try {
    const { hindsightId, fileMemoryId } = seedBuiltinMemoryPlugins(store);
    store.replaceDeviceBots('dev-1', [
      { deviceId: 'dev-1', botId: 'bot-a', name: 'Alpha', isPrimary: true },
      { deviceId: 'dev-1', botId: 'bot-b', name: 'Beta', isPrimary: false },
      { deviceId: 'dev-1', botId: 'bot-c', name: 'Gamma', isPrimary: false },
    ]);

    // Backend validateHindsightBaseUrl sanity checks.
    assert.deepEqual(validateHindsightBaseUrl('https://hs.example.com/'), { ok: true, normalized: 'https://hs.example.com' });
    assert.deepEqual(validateHindsightBaseUrl('http://127.0.0.1:8888/'), { ok: true, normalized: 'http://127.0.0.1:8888' });
    assert.deepEqual(validateHindsightBaseUrl('http://[::1]:8888'), { ok: true, normalized: 'http://[::1]:8888' });
    assert.equal(validateHindsightBaseUrl('http://remote.example:8888').code, 'HTTPS_REQUIRED');
    assert.equal(validateHindsightBaseUrl('https://user:pass@hs.example.com').code, 'INVALID_URL');
    assert.equal(validateHindsightBaseUrl('').code, 'EMPTY');

    // CAS rejection on global & Bot PUT.
    assert.throws(
      () => store.putMemoryPolicy({ expectedRevision: 99, mode: 'file' }),
      (err) => err?.code === 'REVISION_CONFLICT',
    );
    assert.throws(
      () => store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: 5, overrideMode: 'file' }),
      (err) => err?.code === 'REVISION_CONFLICT',
    );

    // Invalid argument rejection.
    assert.throws(
      () => store.putMemoryPolicy({ expectedRevision: 0, mode: 'invalid-tier' }),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: 0, overrideMode: 'bad' }),
      (err) => err?.code === 'INVALID_ARGUMENT',
    );
    assert.throws(
      () => store.putBotMemoryPolicy('dev-1', 'bot-missing', { expectedRevision: 0, overrideMode: 'file' }),
      (err) => err?.code === 'NOT_FOUND',
    );

    // Enabling Hindsight globally or per-Bot without a valid baseUrl fails with VALIDATION_FAILED.
    assert.throws(
      () => store.putMemoryPolicy({ expectedRevision: 0, mode: 'hindsight' }),
      (err) => err?.code === 'VALIDATION_FAILED',
    );
    assert.throws(
      () => store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: 0, overrideMode: 'hindsight' }),
      (err) => err?.code === 'VALIDATION_FAILED',
    );

    // Remote http://, userinfo, query, and fragment URLs fail with VALIDATION_FAILED.
    for (const badUrl of [
      'http://remote.hindsight.example:8888',
      'http://192.168.1.99:8888',
      'https://user:secret@hs.example.com',
      'https://hs.example.com?token=1',
      'https://hs.example.com#section',
      'not-a-url',
    ]) {
      assert.throws(
        () => store.putMemoryPolicy({
          expectedRevision: 0,
          mode: 'hindsight',
          hindsightGlobalConfig: { baseUrl: badUrl },
        }),
        (err) => err?.code === 'VALIDATION_FAILED',
        `expected VALIDATION_FAILED for global baseUrl ${badUrl}`,
      );
      assert.throws(
        () => store.putBotMemoryPolicy('dev-1', 'bot-a', {
          expectedRevision: 0,
          overrideMode: 'hindsight',
          hindsightOverrides: { baseUrl: badUrl },
        }),
        (err) => err?.code === 'VALIDATION_FAILED',
        `expected VALIDATION_FAILED for Bot baseUrl ${badUrl}`,
      );
    }

    // Save a valid global Hindsight baseUrl (staying mode='off') so legacy putBotCapability can enable Hindsight.
    store.putMemoryPolicy({
      expectedRevision: 0,
      mode: 'off',
      hindsightGlobalConfig: { baseUrl: 'https://hs.valid.test' },
    });

    // Legacy putBotCapability mutual exclusion: enabling one memory plugin automatically disables its peer.
    let fmCap = store.getBotCapability('dev-1', 'bot-a', fileMemoryId);
    store.putBotCapability('dev-1', 'bot-a', fileMemoryId, {
      expectedRevision: fmCap.revision,
      enabled: true,
      overrides: {},
    });
    assert.equal(store.getBotCapability('dev-1', 'bot-a', fileMemoryId).enabled, true);
    assert.equal(store.getBotCapability('dev-1', 'bot-a', hindsightId).enabled, false);
    assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-a').overrideMode, 'file');

    // Now directly enable Hindsight via legacy putBotCapability -> file-memory MUST be auto-disabled!
    let hsCap = store.getBotCapability('dev-1', 'bot-a', hindsightId);
    store.putBotCapability('dev-1', 'bot-a', hindsightId, {
      expectedRevision: hsCap.revision,
      enabled: true,
      overrides: { projectId: 'legacy-override-proj' },
    });
    assert.equal(store.getBotCapability('dev-1', 'bot-a', hindsightId).enabled, true);
    assert.equal(store.getBotCapability('dev-1', 'bot-a', fileMemoryId).enabled, false);
    assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-a').overrideMode, 'hindsight');
    assert.deepEqual(store.getBotMemoryPolicy('dev-1', 'bot-a').hindsight.overrides, {
      projectId: 'legacy-override-proj',
    });

    // Switch back to file-memory via legacy putBotCapability -> hindsight auto-disabled, overrides preserved!
    fmCap = store.getBotCapability('dev-1', 'bot-a', fileMemoryId);
    store.putBotCapability('dev-1', 'bot-a', fileMemoryId, {
      expectedRevision: fmCap.revision,
      enabled: true,
      overrides: {},
    });
    assert.equal(store.getBotCapability('dev-1', 'bot-a', fileMemoryId).enabled, true);
    assert.equal(store.getBotCapability('dev-1', 'bot-a', hindsightId).enabled, false);
    assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-a').overrideMode, 'file');
    assert.deepEqual(store.getBotMemoryPolicy('dev-1', 'bot-a').hindsight.overrides, {
      projectId: 'legacy-override-proj',
    });

    // Disabling active file-memory via legacy putBotCapability sets override_mode = 'off'.
    fmCap = store.getBotCapability('dev-1', 'bot-a', fileMemoryId);
    store.putBotCapability('dev-1', 'bot-a', fileMemoryId, {
      expectedRevision: fmCap.revision,
      enabled: false,
      overrides: {},
    });
    assert.equal(store.getBotCapability('dev-1', 'bot-a', fileMemoryId).enabled, false);
    assert.equal(store.getBotCapability('dev-1', 'bot-a', hindsightId).enabled, false);
    assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-a').overrideMode, 'off');

    // Bot removal cleanup via removeDeviceBot and replaceDeviceBots.
    store.putBotMemoryPolicy('dev-1', 'bot-b', { expectedRevision: 0, overrideMode: 'file' });
    store.putBotMemoryPolicy('dev-1', 'bot-c', { expectedRevision: 0, overrideMode: 'off' });
    assert.equal(
      sql((db) => db.prepare('SELECT COUNT(*) AS count FROM bot_memory_policies WHERE device_id = ?').get('dev-1').count),
      3,
    );

    store.removeDeviceBot('dev-1', 'bot-a');
    assert.equal(
      sql((db) => db.prepare('SELECT COUNT(*) AS count FROM bot_memory_policies WHERE device_id = ? AND bot_id = ?').get('dev-1', 'bot-a').count),
      0,
    );
    assert.equal(
      sql((db) => db.prepare('SELECT COUNT(*) AS count FROM bot_memory_policies WHERE device_id = ?').get('dev-1').count),
      2,
    );

    store.replaceDeviceBots('dev-1', [
      { deviceId: 'dev-1', botId: 'bot-b', name: 'Beta', isPrimary: true },
    ]);
    assert.equal(
      sql((db) => db.prepare('SELECT COUNT(*) AS count FROM bot_memory_policies WHERE device_id = ? AND bot_id = ?').get('dev-1', 'bot-c').count),
      0,
    );
    assert.equal(
      sql((db) => db.prepare('SELECT COUNT(*) AS count FROM bot_memory_policies WHERE device_id = ? AND bot_id = ?').get('dev-1', 'bot-b').count),
      1,
    );
  } finally {
    store.close();
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('HTTP memory policy routes and MCP file_memory_* gating', async () => {
  const fileMemoryNotes = new Map();

  const center = await openCenterHarness({
    relayCall: async ({ method, params }) => {
      assert.equal(method, 'callCapabilityAction');
      if (params.action === 'file_memory_put') {
        fileMemoryNotes.set(params.request.input.key, {
          key: params.request.input.key,
          text: params.request.input.text,
          updatedAt: '2026-12-01T00:00:00.000Z',
        });
        return { result: { key: params.request.input.key, saved: true } };
      }
      if (params.action === 'file_memory_read') {
        return { result: { items: [...fileMemoryNotes.values()] } };
      }
      if (params.action === 'file_memory_forget') {
        const removed = fileMemoryNotes.delete(params.request.input.key);
        return { result: { key: params.request.input.key, removed } };
      }
      throw Object.assign(new Error(`Unexpected action ${params.action}`), { code: 'NOT_FOUND' });
    },
  });

  try {
    // 1. Auth & CSRF enforcement on all memory-policy endpoints.
    assert.equal((await center.app.inject({ method: 'GET', url: '/api/memory-policy' })).statusCode, 401);
    assert.equal((await center.app.inject({ method: 'PUT', url: '/api/memory-policy', payload: { expectedRevision: 0, mode: 'file' } })).statusCode, 401);
    assert.equal((await center.app.inject({ method: 'GET', url: '/api/devices/dev-1/bots/bot-1/memory-policy' })).statusCode, 401);
    assert.equal((await center.app.inject({ method: 'PUT', url: '/api/devices/dev-1/bots/bot-1/memory-policy', payload: { expectedRevision: 0, overrideMode: 'file' } })).statusCode, 401);

    const session = await center.login();
    const owner = center.owner(session);
    assert.equal(
      (await center.app.inject({ method: 'PUT', url: '/api/memory-policy', headers: { cookie: session.cookie }, payload: { expectedRevision: 0, mode: 'file' } })).statusCode,
      403,
    );

    // 2. GET /api/memory-policy returns initial 'off' policy & Bot summaries.
    const initialRes = await owner.get('/api/memory-policy');
    assert.equal(initialRes.statusCode, 200, initialRes.body);
    const initialPolicy = initialRes.json();
    assert.equal(initialPolicy.mode, 'off');
    assert.equal(initialPolicy.revision, 0);
    assert.equal(initialPolicy.hindsight.available, true);
    assert.equal(initialPolicy.fileMemory.available, true);
    assert.equal(initialPolicy.bots.length, 3);
    assert.equal(initialPolicy.bots.every((bot) => bot.effectiveMode === 'off' && bot.overrideMode === null), true);

    // 3. MCP file_memory_* gating while Bot 1 resolves to 'off' -> EXTENSION_DISABLED!
    const fileMemOAuthActor = {
      kind: 'oauth',
      clientId: 'oauth-file-memory',
      scopes: ['pibot:bots:read', 'pibot:bots:write'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
    };
    const assertFileMemoryDisabled = async () => {
      await assert.rejects(
        () => center.routes.operations.call(fileMemOAuthActor, 'file_memory_read', { deviceId: 'dev-1', botId: 'bot-1' }),
        (err) => err?.code === 'EXTENSION_DISABLED',
      );
      await assert.rejects(
        () => center.routes.operations.call(fileMemOAuthActor, 'file_memory_put', { deviceId: 'dev-1', botId: 'bot-1', key: 'k', text: 'v' }),
        (err) => err?.code === 'EXTENSION_DISABLED',
      );
      await assert.rejects(
        () => center.routes.operations.call(fileMemOAuthActor, 'file_memory_forget', { deviceId: 'dev-1', botId: 'bot-1', key: 'k' }),
        (err) => err?.code === 'EXTENSION_DISABLED',
      );
    };
    await assertFileMemoryDisabled();

    // 4. Switch Bot 1 to 'file' via HTTP PUT -> reconciles dev-1 AND unlocks file_memory_* MCP calls!
    const bot1FileRes = await owner.put('/api/devices/dev-1/bots/bot-1/memory-policy', {
      expectedRevision: 0,
      overrideMode: 'file',
    });
    assert.equal(bot1FileRes.statusCode, 200, bot1FileRes.body);
    assert.equal(bot1FileRes.json().effectiveMode, 'file');
    assert.equal(bot1FileRes.json().revision, 1);
    assert.equal(Object.hasOwn(bot1FileRes.json(), 'affectedDeviceIds'), false);
    assert.ok(center.reconciledDevices.includes('dev-1'));

    const putRes = await center.routes.operations.call(fileMemOAuthActor, 'file_memory_put', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      key: 'deploy-day',
      text: 'Prefer Tuesday releases',
    });
    assert.deepEqual(putRes, { key: 'deploy-day', saved: true });
    const readRes = await center.routes.operations.call(fileMemOAuthActor, 'file_memory_read', {
      deviceId: 'dev-1',
      botId: 'bot-1',
    });
    assert.equal(readRes.items.length, 1);
    assert.equal(readRes.items[0].key, 'deploy-day');
    const forgetRes = await center.routes.operations.call(fileMemOAuthActor, 'file_memory_forget', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      key: 'deploy-day',
    });
    assert.deepEqual(forgetRes, { key: 'deploy-day', removed: true });

    // Stale CAS on Bot PUT -> 409 REVISION_CONFLICT.
    const botConflict = await owner.put('/api/devices/dev-1/bots/bot-1/memory-policy', {
      expectedRevision: 0,
      overrideMode: 'off',
    });
    assert.equal(botConflict.statusCode, 409);
    assert.equal(botConflict.json().error.code, 'REVISION_CONFLICT');

    // Missing Bot -> 404 NOT_FOUND.
    assert.equal((await owner.get('/api/devices/dev-1/bots/no-such-bot/memory-policy')).statusCode, 404);

    // 5. Switch Bot 1 to 'hindsight' -> MCP file_memory_* immediately fails with EXTENSION_DISABLED.
    center.store.putCredential('cred-hs-bot1', { expectedRevision: null, value: 'hs-bot1-secret-token' });
    const bot1HsRes = await owner.put('/api/devices/dev-1/bots/bot-1/memory-policy', {
      expectedRevision: 1,
      overrideMode: 'hindsight',
      hindsightOverrides: {
        baseUrl: 'http://127.0.0.1:8888',
        apiKeyRef: 'cred-hs-bot1',
      },
    });
    assert.equal(bot1HsRes.statusCode, 200, bot1HsRes.body);
    assert.equal(bot1HsRes.json().effectiveMode, 'hindsight');
    await assertFileMemoryDisabled();

    // 6. Switch Global to 'file' + reset Bot 1 to inherit (null) -> file_memory_* succeeds; Global -> 'off' -> EXTENSION_DISABLED.
    const globalFileRes = await owner.put('/api/memory-policy', {
      expectedRevision: 0,
      mode: 'file',
    });
    assert.equal(globalFileRes.statusCode, 200, globalFileRes.body);
    assert.equal(globalFileRes.json().mode, 'file');
    assert.equal(globalFileRes.json().revision, 1);
    assert.equal(Object.hasOwn(globalFileRes.json(), 'affectedDeviceIds'), false);
    // Bot 1 still overrides to 'hindsight', so file_memory_* stays disabled until reset to null.
    await assertFileMemoryDisabled();

    const bot1InheritRes = await owner.put('/api/devices/dev-1/bots/bot-1/memory-policy', {
      expectedRevision: 2,
      overrideMode: null,
    });
    assert.equal(bot1InheritRes.statusCode, 200, bot1InheritRes.body);
    assert.equal(bot1InheritRes.json().effectiveMode, 'file');
    assert.deepEqual(
      await center.routes.operations.call(fileMemOAuthActor, 'file_memory_read', { deviceId: 'dev-1', botId: 'bot-1' }),
      { items: [] },
    );

    // Global CAS conflict -> 409 REVISION_CONFLICT.
    const globalConflict = await owner.put('/api/memory-policy', { expectedRevision: 0, mode: 'off' });
    assert.equal(globalConflict.statusCode, 409);
    assert.equal(globalConflict.json().error.code, 'REVISION_CONFLICT');

    // Global -> 'off' disables inheriting Bot 1 immediately.
    const globalOffRes = await owner.put('/api/memory-policy', { expectedRevision: 1, mode: 'off' });
    assert.equal(globalOffRes.statusCode, 200, globalOffRes.body);
    await assertFileMemoryDisabled();
  } finally {
    await center.close();
  }
});

test('built-in operations capability_memory_policy_* and capability_bot_memory_* enforce parity, sanitization, restricted-field rejection, and OAuth scopes', async () => {
  // 1. Contract descriptors in operationCatalog.
  const expectedOps = [
    { name: 'capability_memory_policy_get', readOnly: true, scope: 'pibot:capabilities:read' },
    { name: 'capability_memory_policy_set', readOnly: false, scope: 'pibot:capabilities:write' },
    { name: 'capability_bot_memory_get', readOnly: true, scope: 'pibot:capabilities:read' },
    { name: 'capability_bot_memory_set', readOnly: false, scope: 'pibot:capabilities:write' },
  ];
  for (const spec of expectedOps) {
    const op = operationCatalog.find((item) => item.name === spec.name);
    assert.ok(op, `operationCatalog must include ${spec.name}`);
    assert.equal(op.domain, 'capabilities');
    assert.equal(op.readOnly, spec.readOnly);
    assert.equal(op.destructive, false);
    assert.equal(op.scope, spec.scope);
    assert.deepEqual(op.audiences, ['bot', 'oauth']);
  }

  const SECRET_URL = 'https://secret-hindsight.internal.test';
  const SECRET_CRED_REF = 'cred-hs-secret-ref';
  const SECRET_CRED_VALUE = 'super-secret-hindsight-token-999';
  const BOT_RESTRICTED_URL = 'https://bot-private-hs.internal.test';

  const capRwClient = {
    clientId: 'mcp-cap-rw',
    clientSecret: randomBytes(32).toString('base64url'),
    redirectUris: ['https://mcp-client.example.test/callback'],
    scopes: ['pibot:capabilities:read', 'pibot:capabilities:write'],
  };
  const capRoClient = {
    clientId: 'mcp-cap-ro',
    clientSecret: randomBytes(32).toString('base64url'),
    redirectUris: ['https://mcp-client.example.test/callback'],
    scopes: ['pibot:capabilities:read'],
  };
  const unrelatedClient = {
    clientId: 'mcp-bots-only',
    clientSecret: randomBytes(32).toString('base64url'),
    redirectUris: ['https://mcp-client.example.test/callback'],
    scopes: ['pibot:bots:read', 'pibot:bots:write'],
  };

  const center = await openCenterHarness({
    hindsightGlobalConfig: {
      baseUrl: SECRET_URL,
      apiKeyRef: SECRET_CRED_REF,
      projectId: 'proj-alpha',
      mode: 'read-write',
      agentUse: 'coding',
      sharedMemory: false,
      timeoutMs: 15000,
    },
    mcpClients: [capRwClient, capRoClient, unrelatedClient],
  });

  const assertNoSecrets = (payload, label) => {
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const secret of [SECRET_URL, SECRET_CRED_REF, SECRET_CRED_VALUE, BOT_RESTRICTED_URL]) {
      assert.equal(serialized.includes(secret), false, `${label} must not leak ${secret}`);
    }
  };

  try {
    center.store.putCredential(SECRET_CRED_REF, { expectedRevision: null, value: SECRET_CRED_VALUE });

    const session = await center.login();
    const owner = center.owner(session);

    const rwToken = await center.issueMcpToken(session, capRwClient);
    const roToken = await center.issueMcpToken(session, capRoClient);
    const unrelatedToken = await center.issueMcpToken(session, unrelatedClient);

    // 2. OAuth MCP tools/list scope filtering & unauthorized scope rejection (FORBIDDEN).
    const roTools = new Set((await center.mcpRpc(roToken, 'tools/list')).json().result.tools.map((t) => t.name));
    assert.equal(roTools.has('capability_memory_policy_get'), true);
    assert.equal(roTools.has('capability_bot_memory_get'), true);
    assert.equal(roTools.has('capability_memory_policy_set'), false);
    assert.equal(roTools.has('capability_bot_memory_set'), false);

    const unrelatedTools = new Set((await center.mcpRpc(unrelatedToken, 'tools/list')).json().result.tools.map((t) => t.name));
    for (const spec of expectedOps) {
      assert.equal(unrelatedTools.has(spec.name), false);
    }

    const roWriteDenied = await center.mcpCallTool(roToken, 'capability_memory_policy_set', {
      expectedRevision: 1,
      mode: 'file',
    });
    assert.equal(roWriteDenied.isError, true);
    assert.equal(roWriteDenied.data?.error?.code, 'TOOL_NOT_FOUND');

    const roBotWriteDenied = await center.mcpCallTool(roToken, 'capability_bot_memory_set', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      expectedRevision: 0,
      overrideMode: 'file',
    });
    assert.equal(roBotWriteDenied.isError, true);
    assert.equal(roBotWriteDenied.data?.error?.code, 'TOOL_NOT_FOUND');

    const unrelatedReadDenied = await center.mcpCallTool(unrelatedToken, 'capability_memory_policy_get', {});
    assert.equal(unrelatedReadDenied.isError, true);
    assert.equal(unrelatedReadDenied.data?.error?.code, 'TOOL_NOT_FOUND');

    // Direct openOperations enforcement rejects missing/insufficient scopes with FORBIDDEN.
    const roOAuthActor = { kind: 'oauth', clientId: 'mcp-cap-ro', scopes: ['pibot:capabilities:read'] };
    const unrelatedOAuthActor = { kind: 'oauth', clientId: 'mcp-bots-only', scopes: ['pibot:bots:read', 'pibot:bots:write'] };
    await assert.rejects(
      () => center.routes.operations.call(roOAuthActor, 'capability_memory_policy_set', { expectedRevision: 1, mode: 'file' }),
      (err) => err?.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => center.routes.operations.call(roOAuthActor, 'capability_bot_memory_set', {
        deviceId: 'dev-1',
        botId: 'bot-1',
        expectedRevision: 0,
        overrideMode: 'file',
      }),
      (err) => err?.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => center.routes.operations.call(unrelatedOAuthActor, 'capability_memory_policy_get', {}),
      (err) => err?.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => center.routes.operations.call(unrelatedOAuthActor, 'capability_bot_memory_get', {
        deviceId: 'dev-1',
        botId: 'bot-1',
      }),
      (err) => err?.code === 'FORBIDDEN',
    );

    // 3. Authorized OAuth MCP read returns sanitized policy with zero secret/URL leaks.
    // Note: seedBuiltinMemoryPlugins calls putInstallationConfig on built-in Hindsight, advancing memory_policy.revision to 1.
    const mcpGet = await center.mcpCallTool(roToken, 'capability_memory_policy_get', {});
    assert.equal(mcpGet.isError, false, mcpGet.raw);
    assertNoSecrets(mcpGet.raw, 'MCP capability_memory_policy_get');
    assert.equal(mcpGet.data.mode, 'off');
    assert.equal(mcpGet.data.revision, 1);
    assert.equal(mcpGet.data.hindsight.safeGlobalConfig.projectId, 'proj-alpha');
    assert.equal(mcpGet.data.hindsight.safeGlobalConfig.mode, 'read-write');
    assert.equal(mcpGet.data.hindsight.safeGlobalConfig.timeoutMs, 15000);
    assert.ok(mcpGet.data.hindsight.restrictedFields.includes('baseUrl'));
    assert.ok(mcpGet.data.hindsight.restrictedFields.includes('apiKeyRef'));
    assert.ok(mcpGet.data.hindsight.configuredRestrictedFields.includes('baseUrl'));
    assert.ok(mcpGet.data.hindsight.configuredRestrictedFields.includes('apiKeyRef'));
    assert.deepEqual(mcpGet.data.hindsight.credentialSlots, [
      { path: '/apiKeyRef', refSet: true, configured: true, revision: 0 },
    ]);

    // 4. Restricted fields (baseUrl, apiKeyRef) rejected with FORBIDDEN in global & Bot patches.
    for (const badPatch of [
      { baseUrl: 'https://evil.example.test' },
      { baseUrl: null },
      { apiKeyRef: 'other-cred' },
      { apiKeyRef: null },
    ]) {
      const deniedGlobal = await center.mcpCallTool(rwToken, 'capability_memory_policy_set', {
        expectedRevision: 1,
        mode: 'hindsight',
        safeHindsightConfigPatch: badPatch,
      });
      assert.equal(deniedGlobal.isError, true);
      assert.equal(deniedGlobal.data?.error?.code, 'FORBIDDEN');

      const deniedBot = await center.mcpCallTool(rwToken, 'capability_bot_memory_set', {
        deviceId: 'dev-1',
        botId: 'bot-1',
        expectedRevision: 0,
        overrideMode: 'hindsight',
        safeHindsightOverridesPatch: badPatch,
      });
      assert.equal(deniedBot.isError, true);
      assert.equal(deniedBot.data?.error?.code, 'FORBIDDEN');
    }

    // 5. Authorized OAuth MCP safe global update invokes the same owner route & preserves UI-configured restricted fields!
    const mcpSetGlobal = await center.mcpCallTool(rwToken, 'capability_memory_policy_set', {
      expectedRevision: 1,
      mode: 'hindsight',
      safeHindsightConfigPatch: { mode: 'read-only', projectId: 'proj-beta', timeoutMs: 20000 },
    });
    assert.equal(mcpSetGlobal.isError, false, mcpSetGlobal.raw);
    assertNoSecrets(mcpSetGlobal.raw, 'MCP capability_memory_policy_set');
    assert.equal(mcpSetGlobal.data.mode, 'hindsight');
    assert.equal(mcpSetGlobal.data.revision, 2);
    assert.equal(mcpSetGlobal.data.hindsight.safeGlobalConfig.projectId, 'proj-beta');
    assert.equal(mcpSetGlobal.data.hindsight.safeGlobalConfig.mode, 'read-only');
    assert.equal(mcpSetGlobal.data.hindsight.safeGlobalConfig.timeoutMs, 20000);

    // Owner GET confirms exact same underlying state AND restricted fields stayed intact.
    const ownerGlobalAfter = (await owner.get('/api/memory-policy')).json();
    assert.equal(ownerGlobalAfter.mode, 'hindsight');
    assert.equal(ownerGlobalAfter.revision, 2);
    assert.equal(ownerGlobalAfter.hindsight.globalConfig.baseUrl, SECRET_URL);
    assert.equal(ownerGlobalAfter.hindsight.globalConfig.apiKeyRef, SECRET_CRED_REF);
    assert.equal(ownerGlobalAfter.hindsight.globalConfig.projectId, 'proj-beta');
    assert.equal(ownerGlobalAfter.hindsight.globalConfig.mode, 'read-only');

    // Seed a UI-configured restricted per-Bot baseUrl override on Bot 1 to verify Bot safe patch preserves it.
    const seedBotOverride = await owner.put('/api/devices/dev-1/bots/bot-1/memory-policy', {
      expectedRevision: 0,
      overrideMode: 'hindsight',
      hindsightOverrides: { baseUrl: BOT_RESTRICTED_URL, projectId: 'bot1-initial' },
    });
    assert.equal(seedBotOverride.statusCode, 200, seedBotOverride.body);

    // 6. Local Bot via /api/host/operations/call uses the exact same owner routes.
    const botGetGlobal = await center.hostOperationCall('dev-1', 'bot-1', 'capability_memory_policy_get', {});
    assert.equal(botGetGlobal.statusCode, 200, botGetGlobal.body);
    assertNoSecrets(botGetGlobal.body, 'Bot capability_memory_policy_get');
    assert.equal(botGetGlobal.json().mode, 'hindsight');

    // Non-owner Bot cannot mutate global policy while other Bots exist -> 403 FORBIDDEN.
    const botGlobalDenied = await center.hostOperationCall('dev-1', 'bot-1', 'capability_memory_policy_set', {
      expectedRevision: 2,
      mode: 'file',
    });
    assert.equal(botGlobalDenied.statusCode, 403);
    assert.equal(botGlobalDenied.json().error.code, 'FORBIDDEN');

    // Bot omits deviceId/botId to inspect & safely patch its own Bot memory policy.
    const botGetSelf = await center.hostOperationCall('dev-1', 'bot-1', 'capability_bot_memory_get', {});
    assert.equal(botGetSelf.statusCode, 200, botGetSelf.body);
    assertNoSecrets(botGetSelf.body, 'Bot capability_bot_memory_get');
    assert.equal(botGetSelf.json().deviceId, 'dev-1');
    assert.equal(botGetSelf.json().botId, 'bot-1');
    assert.equal(botGetSelf.json().revision, 1);
    assert.equal(botGetSelf.json().hindsight.safeOverrides.projectId, 'bot1-initial');

    // Bot safe override patch rejected when containing restricted fields.
    const botRestrictedDenied = await center.hostOperationCall('dev-1', 'bot-1', 'capability_bot_memory_set', {
      expectedRevision: 1,
      overrideMode: 'hindsight',
      safeHindsightOverridesPatch: { baseUrl: 'https://evil.bot.test' },
    });
    assert.equal(botRestrictedDenied.statusCode, 403);
    assert.equal(botRestrictedDenied.json().error.code, 'FORBIDDEN');

    // Bot safe override patch succeeds and preserves UI-configured BOT_RESTRICTED_URL untouched!
    const botSafeSet = await center.hostOperationCall('dev-1', 'bot-1', 'capability_bot_memory_set', {
      expectedRevision: 1,
      overrideMode: 'hindsight',
      safeHindsightOverridesPatch: { projectId: 'bot1-updated', sharedMemory: true },
    });
    assert.equal(botSafeSet.statusCode, 200, botSafeSet.body);
    assertNoSecrets(botSafeSet.body, 'Bot capability_bot_memory_set');
    assert.equal(botSafeSet.json().revision, 2);
    assert.equal(botSafeSet.json().hindsight.safeOverrides.projectId, 'bot1-updated');
    assert.equal(botSafeSet.json().hindsight.safeOverrides.sharedMemory, true);

    const ownerBotAfter = (await owner.get('/api/devices/dev-1/bots/bot-1/memory-policy')).json();
    assert.equal(ownerBotAfter.hindsight.overrides.baseUrl, BOT_RESTRICTED_URL);
    assert.equal(ownerBotAfter.hindsight.overrides.projectId, 'bot1-updated');
    assert.equal(ownerBotAfter.hindsight.overrides.sharedMemory, true);

    // Authorized OAuth MCP observes the exact same Bot policy state and resets Bot 1 back to inherit (null).
    const mcpBotGet = await center.mcpCallTool(roToken, 'capability_bot_memory_get', {
      deviceId: 'dev-1',
      botId: 'bot-1',
    });
    assert.equal(mcpBotGet.isError, false, mcpBotGet.raw);
    assertNoSecrets(mcpBotGet.raw, 'MCP capability_bot_memory_get');
    assert.equal(mcpBotGet.data.hindsight.safeOverrides.projectId, 'bot1-updated');

    const mcpBotReset = await center.mcpCallTool(rwToken, 'capability_bot_memory_set', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      expectedRevision: 2,
      overrideMode: null,
    });
    assert.equal(mcpBotReset.isError, false, mcpBotReset.raw);
    assert.equal(mcpBotReset.data.overrideMode, null);
    assert.equal(mcpBotReset.data.effectiveMode, 'hindsight');
    assert.equal((await owner.get('/api/devices/dev-1/bots/bot-1/memory-policy')).json().overrideMode, null);

    // When Bot 1 is the sole remaining Bot, it is permitted to update global memory policy.
    center.store.removeDeviceBot('dev-1', 'bot-2');
    center.store.removeDeviceBot('dev-2', 'bot-3');
    const soleBotGlobalSet = await center.hostOperationCall('dev-1', 'bot-1', 'capability_memory_policy_set', {
      expectedRevision: 2,
      mode: 'file',
    });
    assert.equal(soleBotGlobalSet.statusCode, 200, soleBotGlobalSet.body);
    assert.equal(soleBotGlobalSet.json().mode, 'file');
    assert.equal((await owner.get('/api/memory-policy')).json().mode, 'file');
  } finally {
    await center.close();
  }
});

test('schema v13 -> v14 preserves real v13 default seed in legacy_project_id across Bot rename, global switches, and off -> inherit round-trip', () => {
  // Direct unit checks on compiledHindsightOverrides helper.
  assert.deepEqual(
    compiledHindsightOverrides({ overrideMode: null, hindsightOverrides: {}, legacyProjectId: 'OriginalName-bot1' }),
    { projectId: 'OriginalName-bot1' },
  );
  assert.deepEqual(
    compiledHindsightOverrides({ overrideMode: null, hindsightOverrides: { projectId: 'stored-unused' }, legacyProjectId: null }),
    {},
  );
  assert.deepEqual(
    compiledHindsightOverrides({ overrideMode: 'hindsight', hindsightOverrides: { mode: 'read-only' }, legacyProjectId: 'OriginalName-bot1' }),
    { mode: 'read-only', projectId: 'OriginalName-bot1' },
  );
  assert.deepEqual(
    compiledHindsightOverrides({ overrideMode: 'hindsight', hindsightOverrides: { topic: 'legacy-topic' }, legacyProjectId: 'OriginalName-bot1' }),
    { topic: 'legacy-topic' },
  );

  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-v13-seed-'));
  const sql = (fn) => {
    const db = new DatabaseSync(path.join(dataRoot, 'center.sqlite'));
    try { return fn(db); } finally { db.close(); }
  };

  try {
    let store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
    seedBuiltinMemoryPlugins(store, {
      hindsightId: 'inst-hs',
      fileMemoryId: 'inst-fm',
      hindsightEnabled: true,
      fileMemoryEnabled: true,
      hindsightGlobalConfig: {
        baseUrl: 'https://hs.example.com',
        projectId: 'global-proj',
        mode: 'read-write',
      },
    });
    // Bot was originally named 'OriginalName' when v13 seeded its binding, then later renamed to 'RenamedBot'.
    store.replaceDeviceBots('dev-1', [
      { deviceId: 'dev-1', botId: 'bot-1', name: 'RenamedBot', isPrimary: true },
    ]);
    store.close();

    // Rewind to schema v13 with a real v13 DEFAULT_BINDINGS auto-seed row (no explicitAssigned, revision: 1).
    sql((db) => {
      db.exec(`
        DROP TABLE bot_memory_policies;
        DROP TABLE memory_policy;
        DELETE FROM bindings;
        PRAGMA user_version = 13;
      `);
      db.prepare('INSERT INTO bindings (device_id, bot_id, installation_id, json) VALUES (?, ?, ?, ?)').run(
        'dev-1',
        'bot-1',
        'inst-hs',
        JSON.stringify({
          deviceId: 'dev-1',
          botId: 'bot-1',
          installationId: 'inst-hs',
          enabled: true,
          overrides: { projectId: 'OriginalName-bot1' },
          revision: 1,
        }),
      );
    });

    store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
    try {
      assert.equal(store.getMemoryPolicy().mode, 'hindsight');
      assert.equal(store.getMemoryPolicy().revision, 0);

      const rawPolicyRow = sql((db) =>
        db.prepare(
          'SELECT override_mode, hindsight_overrides_json, legacy_project_id FROM bot_memory_policies WHERE device_id = ? AND bot_id = ?',
        ).get('dev-1', 'bot-1'),
      );
      assert.equal(rawPolicyRow.override_mode, null);
      assert.equal(rawPolicyRow.hindsight_overrides_json, '{}');
      assert.equal(rawPolicyRow.legacy_project_id, 'OriginalName-bot1');

      const migratedView = store.getBotMemoryPolicy('dev-1', 'bot-1');
      assert.equal(migratedView.overrideMode, null);
      assert.equal(migratedView.effectiveMode, 'hindsight');
      assert.deepEqual(migratedView.hindsight.overrides, {});
      assert.equal(migratedView.hindsight.effectiveConfig.projectId, 'OriginalName-bot1');

      // Switching global to 'off' disables Hindsight on the migrated inheriting Bot.
      store.putMemoryPolicy({ expectedRevision: 0, mode: 'off' });
      assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-1').overrideMode, null);
      assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-1').effectiveMode, 'off');
      assert.equal(store.getBotCapability('dev-1', 'bot-1', 'inst-hs').enabled, false);
      assert.equal(store.getBotCapability('dev-1', 'bot-1', 'inst-fm').enabled, false);

      // Switching global to 'file' disables Hindsight and enables file-memory on the migrated Bot.
      store.putMemoryPolicy({ expectedRevision: 1, mode: 'file' });
      assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-1').effectiveMode, 'file');
      assert.equal(store.getBotCapability('dev-1', 'bot-1', 'inst-hs').enabled, false);
      assert.equal(store.getBotCapability('dev-1', 'bot-1', 'inst-fm').enabled, true);

      // Switching global back to 'hindsight' preserves 'OriginalName-bot1' in compiled binding.
      store.putMemoryPolicy({ expectedRevision: 2, mode: 'hindsight' });
      assert.equal(store.getBotCapability('dev-1', 'bot-1', 'inst-fm').enabled, false);
      assert.equal(store.getBotCapability('dev-1', 'bot-1', 'inst-hs').enabled, true);
      assert.deepEqual(store.getBotCapability('dev-1', 'bot-1', 'inst-hs').overrides, {
        projectId: 'OriginalName-bot1',
      });
      assert.equal(store.getBotCapability('dev-1', 'bot-1', 'inst-hs').effectiveConfig.projectId, 'OriginalName-bot1');

      // Per-Bot off -> inherit round-trip increments revision without losing legacy_project_id.
      const botOff = store.putBotMemoryPolicy('dev-1', 'bot-1', { expectedRevision: 0, overrideMode: 'off' });
      assert.equal(botOff.revision, 1);
      assert.equal(store.getBotCapability('dev-1', 'bot-1', 'inst-hs').enabled, false);

      const botBackInherit = store.putBotMemoryPolicy('dev-1', 'bot-1', { expectedRevision: 1, overrideMode: null });
      assert.equal(botBackInherit.revision, 2);
      assert.equal(botBackInherit.overrideMode, null);
      assert.equal(botBackInherit.effectiveMode, 'hindsight');
      assert.equal(botBackInherit.hindsight.effectiveConfig.projectId, 'OriginalName-bot1');
      assert.equal(store.getBotCapability('dev-1', 'bot-1', 'inst-hs').enabled, true);
      assert.deepEqual(store.getBotCapability('dev-1', 'bot-1', 'inst-hs').overrides, {
        projectId: 'OriginalName-bot1',
      });

      // Independent Hindsight override without projectId/topic still keeps legacy_project_id; explicit projectId wins.
      store.putBotMemoryPolicy('dev-1', 'bot-1', {
        expectedRevision: 2,
        overrideMode: 'hindsight',
        hindsightOverrides: { mode: 'read-only' },
      });
      assert.deepEqual(store.getBotCapability('dev-1', 'bot-1', 'inst-hs').overrides, {
        mode: 'read-only',
        projectId: 'OriginalName-bot1',
      });

      store.putBotMemoryPolicy('dev-1', 'bot-1', {
        expectedRevision: 3,
        overrideMode: 'hindsight',
        hindsightOverrides: { projectId: 'explicit-new-bank' },
      });
      assert.deepEqual(store.getBotCapability('dev-1', 'bot-1', 'inst-hs').overrides, {
        projectId: 'explicit-new-bank',
      });

      // Contrast: a brand-new Bot (no legacy_project_id) returning to overrideMode: null compiles clean {} overrides.
      store.upsertDeviceBot('dev-1', { deviceId: 'dev-1', botId: 'bot-fresh', name: 'FreshBot', isPrimary: false });
      store.putBotMemoryPolicy('dev-1', 'bot-fresh', {
        expectedRevision: 0,
        overrideMode: 'hindsight',
        hindsightOverrides: { projectId: 'fresh-custom-bank' },
      });
      const freshInherit = store.putBotMemoryPolicy('dev-1', 'bot-fresh', {
        expectedRevision: 1,
        overrideMode: null,
      });
      assert.equal(freshInherit.overrideMode, null);
      assert.equal(freshInherit.effectiveMode, 'hindsight');
      assert.deepEqual(freshInherit.hindsight.overrides, { projectId: 'fresh-custom-bank' });
      assert.equal(freshInherit.hindsight.effectiveConfig.projectId, 'global-proj');
      assert.deepEqual(store.getBotCapability('dev-1', 'bot-fresh', 'inst-hs').overrides, {});
      const freshRow = sql((db) =>
        db.prepare('SELECT legacy_project_id FROM bot_memory_policies WHERE device_id = ? AND bot_id = ?')
          .get('dev-1', 'bot-fresh'),
      );
      assert.equal(freshRow.legacy_project_id, null);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('schema v13 -> v14 when global Hindsight is disabled preserves saved overrides and explicit disables without activating Hindsight, and ignores orphan bindings', () => {
  const scenarios = [
    {
      label: 'hindsight installation disabled',
      hindsightEnabled: false,
      hindsightGlobalConfig: { baseUrl: 'https://dormant-global.example.test' },
      includePerBotUrlBot: true,
    },
    {
      label: 'hindsight enabled without global baseUrl',
      hindsightEnabled: true,
      hindsightGlobalConfig: null,
      includePerBotUrlBot: false,
    },
  ];

  for (const scenario of scenarios) {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-v13-disabled-'));
    const sql = (fn) => {
      const db = new DatabaseSync(path.join(dataRoot, 'center.sqlite'));
      try { return fn(db); } finally { db.close(); }
    };

    try {
      let store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
      seedBuiltinMemoryPlugins(store, {
        hindsightId: 'inst-hs',
        fileMemoryId: 'inst-fm',
        hindsightEnabled: scenario.hindsightEnabled,
        fileMemoryEnabled: true,
        hindsightGlobalConfig: scenario.hindsightGlobalConfig,
      });
      const bots = [
        { deviceId: 'dev-1', botId: 'bot-disabled', name: 'DisabledBot', isPrimary: true },
        { deviceId: 'dev-1', botId: 'bot-dormant', name: 'DormantBot', isPrimary: false },
        { deviceId: 'dev-1', botId: 'bot-seed', name: 'SeedBot', isPrimary: false },
      ];
      if (scenario.includePerBotUrlBot) {
        bots.push({ deviceId: 'dev-1', botId: 'bot-dormant-url', name: 'DormantUrlBot', isPrimary: false });
      }
      store.replaceDeviceBots('dev-1', bots);
      store.close();

      sql((db) => {
        db.exec(`
          DROP TABLE bot_memory_policies;
          DROP TABLE memory_policy;
          DELETE FROM bindings;
          PRAGMA user_version = 13;
        `);
        const insertBinding = db.prepare('INSERT INTO bindings (device_id, bot_id, installation_id, json) VALUES (?, ?, ?, ?)');
        insertBinding.run(
          'dev-1',
          'bot-disabled',
          'inst-hs',
          JSON.stringify({
            deviceId: 'dev-1',
            botId: 'bot-disabled',
            installationId: 'inst-hs',
            enabled: false,
            overrides: { projectId: 'kept-disabled-proj', mode: 'read-only' },
            revision: 2,
          }),
        );
        insertBinding.run(
          'dev-1',
          'bot-dormant',
          'inst-hs',
          JSON.stringify({
            deviceId: 'dev-1',
            botId: 'bot-dormant',
            installationId: 'inst-hs',
            enabled: true,
            explicitAssigned: true,
            overrides: { projectId: 'dormant-custom-proj', mode: 'read-only' },
            revision: 2,
          }),
        );
        insertBinding.run(
          'dev-1',
          'bot-seed',
          'inst-hs',
          JSON.stringify({
            deviceId: 'dev-1',
            botId: 'bot-seed',
            installationId: 'inst-hs',
            enabled: true,
            overrides: { projectId: 'DormantSeed-bot' },
            revision: 1,
          }),
        );
        if (scenario.includePerBotUrlBot) {
          insertBinding.run(
            'dev-1',
            'bot-dormant-url',
            'inst-hs',
            JSON.stringify({
              deviceId: 'dev-1',
              botId: 'bot-dormant-url',
              installationId: 'inst-hs',
              enabled: true,
              explicitAssigned: true,
              overrides: { baseUrl: 'https://private-hs.example.test', projectId: 'private-dormant' },
              revision: 2,
            }),
          );
        }
        // Orphan bindings for Bots absent from device_bots must NOT be imported into bot_memory_policies.
        insertBinding.run(
          'dev-1',
          'bot-orphan-hs',
          'inst-hs',
          JSON.stringify({
            deviceId: 'dev-1',
            botId: 'bot-orphan-hs',
            installationId: 'inst-hs',
            enabled: true,
            explicitAssigned: true,
            overrides: { projectId: 'orphan-proj' },
            revision: 2,
          }),
        );
        insertBinding.run(
          'dev-1',
          'bot-orphan-fm',
          'inst-fm',
          JSON.stringify({
            deviceId: 'dev-1',
            botId: 'bot-orphan-fm',
            installationId: 'inst-fm',
            enabled: true,
            overrides: {},
            revision: 1,
          }),
        );
      });

      store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
      try {
        assert.equal(store.getMemoryPolicy().mode, 'off', scenario.label);

        const disabledView = store.getBotMemoryPolicy('dev-1', 'bot-disabled');
        assert.equal(disabledView.overrideMode, 'off', scenario.label);
        assert.equal(disabledView.effectiveMode, 'off', scenario.label);
        assert.deepEqual(disabledView.hindsight.overrides, {
          projectId: 'kept-disabled-proj',
          mode: 'read-only',
        });

        const dormantView = store.getBotMemoryPolicy('dev-1', 'bot-dormant');
        assert.equal(dormantView.overrideMode, null, scenario.label);
        assert.equal(dormantView.effectiveMode, 'off', scenario.label);
        assert.deepEqual(dormantView.hindsight.overrides, {
          projectId: 'dormant-custom-proj',
          mode: 'read-only',
        });

        const seedView = store.getBotMemoryPolicy('dev-1', 'bot-seed');
        assert.equal(seedView.overrideMode, null, scenario.label);
        assert.equal(seedView.effectiveMode, 'off', scenario.label);
        assert.equal(
          sql((db) => db.prepare('SELECT legacy_project_id FROM bot_memory_policies WHERE device_id = ? AND bot_id = ?')
            .get('dev-1', 'bot-seed')?.legacy_project_id),
          'DormantSeed-bot',
        );

        if (scenario.includePerBotUrlBot) {
          const dormantUrlView = store.getBotMemoryPolicy('dev-1', 'bot-dormant-url');
          assert.equal(dormantUrlView.overrideMode, null, scenario.label);
          assert.equal(dormantUrlView.effectiveMode, 'off', scenario.label);
          assert.deepEqual(dormantUrlView.hindsight.overrides, {
            baseUrl: 'https://private-hs.example.test',
            projectId: 'private-dormant',
          });
        }

        // Orphan rows absent from device_bots were NOT imported.
        const orphanCount = sql((db) =>
          db.prepare("SELECT COUNT(*) AS count FROM bot_memory_policies WHERE bot_id IN ('bot-orphan-hs', 'bot-orphan-fm')").get().count,
        );
        assert.equal(orphanCount, 0, scenario.label);

        // Startup reconciliation clears stale raw bindings without losing saved bot_memory_policies overrides.
        store.reconcileMemoryPolicyBindings();
        assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-disabled').overrideMode, 'off');
        assert.deepEqual(store.getBotMemoryPolicy('dev-1', 'bot-disabled').hindsight.overrides, {
          projectId: 'kept-disabled-proj',
          mode: 'read-only',
        });
        assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-dormant').overrideMode, null);
        assert.deepEqual(store.getBotMemoryPolicy('dev-1', 'bot-dormant').hindsight.overrides, {
          projectId: 'dormant-custom-proj',
          mode: 'read-only',
        });
        assert.equal(store.getBotCapability('dev-1', 'bot-orphan-hs', 'inst-hs').enabled, false);
        assert.equal(store.getBotCapability('dev-1', 'bot-orphan-fm', 'inst-fm').enabled, false);

        // Recreating a Bot with a former orphan ID starts clean (no leaked policy or overrides).
        store.upsertDeviceBot('dev-1', { deviceId: 'dev-1', botId: 'bot-orphan-hs', name: 'Recreated', isPrimary: false });
        const recreated = store.getBotMemoryPolicy('dev-1', 'bot-orphan-hs');
        assert.equal(recreated.overrideMode, null);
        assert.equal(recreated.effectiveMode, 'off');
        assert.deepEqual(recreated.hindsight.overrides, {});
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

test('Off and tier switches disable all non-selected memory installations, 0 or >1 active installations fail INVALID_STATE, and putInstallationActivation recompiles in the same transaction', () => {
  // Part 1: 0 active installations -> selecting 'file' or 'hindsight' fails INVALID_STATE.
  {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-zero-active-'));
    const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
    try {
      seedBuiltinMemoryPlugins(store, { hindsightEnabled: false, fileMemoryEnabled: false });
      store.replaceDeviceBots('dev-1', [
        { deviceId: 'dev-1', botId: 'bot-a', name: 'Alpha', isPrimary: true },
      ]);

      const policy = store.getMemoryPolicy();
      assert.equal(policy.fileMemory.available, false);
      assert.equal(policy.hindsight.available, false);

      assert.throws(
        () => store.putMemoryPolicy({ expectedRevision: 0, mode: 'file' }),
        (err) => err?.code === 'INVALID_STATE',
      );
      assert.throws(
        () => store.putMemoryPolicy({
          expectedRevision: 0,
          mode: 'hindsight',
          hindsightGlobalConfig: { baseUrl: 'https://hs.example.test' },
        }),
        (err) => err?.code === 'INVALID_STATE',
      );
      assert.throws(
        () => store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: 0, overrideMode: 'file' }),
        (err) => err?.code === 'INVALID_STATE',
      );
      assert.throws(
        () => store.putBotMemoryPolicy('dev-1', 'bot-a', {
          expectedRevision: 0,
          overrideMode: 'hindsight',
          hindsightOverrides: { baseUrl: 'https://hs.example.test' },
        }),
        (err) => err?.code === 'INVALID_STATE',
      );
    } finally {
      store.close();
      fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  // Part 2: >1 active installations fail INVALID_STATE, and Off / tier switches disable ALL non-selected bindings (including a 2nd file-memory installation).
  {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-multi-inst-'));
    const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
    const sql = (fn) => {
      const db = new DatabaseSync(path.join(dataRoot, 'center.sqlite'));
      try { return fn(db); } finally { db.close(); }
    };
    try {
      const { hindsightId, fileMemoryId } = seedBuiltinMemoryPlugins(store, {
        hindsightGlobalConfig: { baseUrl: 'https://hs.example.test' },
      });
      const secondFileMemoryId = 'inst-file-memory-2';
      seedAdditionalMemoryInstallation(store, {
        installationId: secondFileMemoryId,
        packageId: MEMORY_PACKAGE_IDS.file,
        displayName: '文件记忆 2',
        version: FILE_MEMORY_MANIFEST.version,
        enabled: true,
      });
      store.replaceDeviceBots('dev-1', [
        { deviceId: 'dev-1', botId: 'bot-a', name: 'Alpha', isPrimary: true },
      ]);

      const policyAmbiguous = store.getMemoryPolicy();
      assert.equal(policyAmbiguous.revision, 1);
      assert.equal(policyAmbiguous.fileMemory.available, false);
      assert.equal(policyAmbiguous.fileMemory.installationId, null);

      assert.throws(
        () => store.putMemoryPolicy({ expectedRevision: 1, mode: 'file' }),
        (err) => err?.code === 'INVALID_STATE',
      );
      assert.throws(
        () => store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: 0, overrideMode: 'file' }),
        (err) => err?.code === 'INVALID_STATE',
      );

      // Enable BOTH file-memory installations on bot-a via legacy putBotCapability.
      store.putBotCapability('dev-1', 'bot-a', fileMemoryId, { expectedRevision: 0, enabled: true, overrides: {} });
      store.putBotCapability('dev-1', 'bot-a', secondFileMemoryId, { expectedRevision: 0, enabled: true, overrides: {} });
      assert.equal(store.getBotCapability('dev-1', 'bot-a', fileMemoryId).enabled, true);
      assert.equal(store.getBotCapability('dev-1', 'bot-a', secondFileMemoryId).enabled, true);

      // Switching to 'off' succeeds even while file-memory is ambiguous, and disables BOTH file-memory bindings!
      let botRev = store.getBotMemoryPolicy('dev-1', 'bot-a').revision;
      store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: botRev, overrideMode: 'off' });
      assert.equal(store.getBotCapability('dev-1', 'bot-a', fileMemoryId).enabled, false);
      assert.equal(store.getBotCapability('dev-1', 'bot-a', secondFileMemoryId).enabled, false);

      // Re-enable both file-memory bindings, then switch to 'hindsight' -> BOTH file-memory bindings disabled!
      store.putBotCapability('dev-1', 'bot-a', fileMemoryId, {
        expectedRevision: store.getBotCapability('dev-1', 'bot-a', fileMemoryId).revision,
        enabled: true,
        overrides: {},
      });
      store.putBotCapability('dev-1', 'bot-a', secondFileMemoryId, {
        expectedRevision: store.getBotCapability('dev-1', 'bot-a', secondFileMemoryId).revision,
        enabled: true,
        overrides: {},
      });
      botRev = store.getBotMemoryPolicy('dev-1', 'bot-a').revision;
      store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: botRev, overrideMode: 'hindsight' });
      assert.equal(store.getBotCapability('dev-1', 'bot-a', hindsightId).enabled, true);
      assert.equal(store.getBotCapability('dev-1', 'bot-a', fileMemoryId).enabled, false);
      assert.equal(store.getBotCapability('dev-1', 'bot-a', secondFileMemoryId).enabled, false);

      // Deactivate the 2nd file-memory installation, seed a stale enabled binding on it, then select 'file':
      // unique active fileMemoryId is enabled while BOTH hindsightId and the 2nd inactive file-memory binding are disabled!
      store.putInstallationActivation(secondFileMemoryId, { status: 'disabled', error: null });
      sql((db) => {
        db.prepare('INSERT INTO bindings VALUES (?, ?, ?, ?) ON CONFLICT(device_id, bot_id, installation_id) DO UPDATE SET json = excluded.json').run(
          'dev-1',
          'bot-a',
          secondFileMemoryId,
          JSON.stringify({
            deviceId: 'dev-1',
            botId: 'bot-a',
            installationId: secondFileMemoryId,
            enabled: true,
            overrides: {},
            revision: 99,
          }),
        );
      });
      botRev = store.getBotMemoryPolicy('dev-1', 'bot-a').revision;
      store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: botRev, overrideMode: 'file' });
      assert.equal(store.getBotCapability('dev-1', 'bot-a', fileMemoryId).enabled, true);
      assert.equal(store.getBotCapability('dev-1', 'bot-a', hindsightId).enabled, false);
      assert.equal(store.getBotCapability('dev-1', 'bot-a', secondFileMemoryId).enabled, false);

      // >1 active Hindsight installations also fail INVALID_STATE when selecting 'hindsight'.
      seedAdditionalMemoryInstallation(store, {
        installationId: 'inst-hindsight-2',
        packageId: MEMORY_PACKAGE_IDS.hindsight,
        displayName: 'Hindsight 2',
        version: HINDSIGHT_MANIFEST.version,
        enabled: true,
      });
      assert.equal(store.getMemoryPolicy().hindsight.available, false);
      assert.throws(
        () => store.putMemoryPolicy({ expectedRevision: 1, mode: 'hindsight' }),
        (err) => err?.code === 'INVALID_STATE',
      );
      botRev = store.getBotMemoryPolicy('dev-1', 'bot-a').revision;
      assert.throws(
        () => store.putBotMemoryPolicy('dev-1', 'bot-a', { expectedRevision: botRev, overrideMode: 'hindsight' }),
        (err) => err?.code === 'INVALID_STATE',
      );
    } finally {
      store.close();
      fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  // Part 3: Activating a memory installation via putInstallationActivation recompiles memory policy bindings in the same transaction.
  {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-activation-recompile-'));
    const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
    try {
      const { fileMemoryId } = seedBuiltinMemoryPlugins(store);
      store.putMemoryPolicy({ expectedRevision: 0, mode: 'file' });

      // Put file-memory into 'enabling' (enabled: true, not yet active) before a Bot registers.
      store.putInstallationActivation(fileMemoryId, { status: 'enabling', error: null });
      assert.equal(store.getMemoryPolicy().fileMemory.available, false);

      store.upsertDeviceBot('dev-1', { deviceId: 'dev-1', botId: 'bot-late', name: 'LateBot', isPrimary: true });
      assert.equal(store.getBotCapability('dev-1', 'bot-late', fileMemoryId).enabled, false);

      // Transitioning activation to 'enabled' must recompile bot-late's file-memory binding atomically in the same transaction.
      store.putInstallationActivation(fileMemoryId, { status: 'enabled', error: null });
      assert.equal(store.getMemoryPolicy().fileMemory.available, true);
      assert.equal(store.getBotCapability('dev-1', 'bot-late', fileMemoryId).enabled, true);
    } finally {
      store.close();
      fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

test('initializeBuiltinPlugins respects disabled Hindsight on upgraded DB without ensure-active crash and tolerates optional memory plugin init failure', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-builtin-work-'));
  try {
    const hsArchive = await makePluginArchive(workDir, {
      packageId: MEMORY_PACKAGE_IDS.hindsight,
      pkgName: 'e-launcher-hindsight',
      displayName: 'Hindsight（需配置服务地址）',
      version: '1.2.2',
      configSchema: HINDSIGHT_SCHEMA,
      actions: HINDSIGHT_MANIFEST.actions,
    });
    const fmArchive = await makePluginArchive(workDir, {
      packageId: MEMORY_PACKAGE_IDS.file,
      pkgName: 'e-launcher-file-memory',
      displayName: '文件记忆',
      version: '1.0.0',
      configSchema: FILE_MEMORY_SCHEMA,
      actions: FILE_MEMORY_MANIFEST.actions,
    });
    const tasksArchive = await makePluginArchive(workDir, {
      packageId: 'e-launcher.tasks',
      pkgName: 'e-launcher-tasks',
      displayName: '全局任务',
      version: '1.0.0',
      configSchema: { type: 'object', properties: {}, additionalProperties: false },
    });

    // Part A: Upgraded DB with pre-installed disabled Hindsight (no baseUrl + stale enabled binding) does NOT run ensure-active loop or crash.
    {
      const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-builtin-upgrade-'));
      const fixture = await createIsolatedBuiltinPluginsFixture([
        {
          id: MEMORY_PACKAGE_IDS.hindsight,
          kind: 'plugin',
          version: '1.2.2',
          displayName: 'Hindsight（需配置服务地址）',
          enabled: true,
          file: 'hindsight.tgz',
          archiveBuffer: hsArchive,
        },
        {
          id: MEMORY_PACKAGE_IDS.file,
          kind: 'plugin',
          version: '1.0.0',
          displayName: '文件记忆',
          enabled: true,
          file: 'file-memory.tgz',
          archiveBuffer: fmArchive,
        },
      ]);
      const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
      const packages = await openPackageManager({
        dataRoot,
        store,
        npmPath: NPM_CLI,
        onChange: () => {},
        withActivation: async (_id, publish) => {
          await publish();
          return true;
        },
        probeCenterMcp: async () => ({ tools: [] }),
      });

      try {
        store.replaceDeviceBots('dev-1', [
          { deviceId: 'dev-1', botId: 'bot-a', name: 'Alpha', isPrimary: true },
        ]);

        // Pre-install Hindsight while leaving it globally disabled (user choice on upgraded DB).
        const hsUpload = await packages.uploadArtifact([hsArchive]);
        const hsInstall = await packages.install({
          requestId: randomUUID(),
          kind: 'plugin',
          target: 'host',
          displayName: 'Hindsight（需配置服务地址）',
          source: { type: 'artifact', artifactRef: hsUpload.artifactRef },
        });
        await packages.idle();
        const hsInstId = store.getOperation(hsInstall.operationId).installationId;
        assert.equal(store.getInstallation(hsInstId).enabled, false);

        // Seed a stale enabled binding lacking baseUrl that would have crashed any ensure-active enable attempt.
        const db = new DatabaseSync(path.join(dataRoot, 'center.sqlite'));
        try {
          db.prepare('INSERT INTO bindings (device_id, bot_id, installation_id, json) VALUES (?, ?, ?, ?)').run(
            'dev-1',
            'bot-a',
            hsInstId,
            JSON.stringify({
              deviceId: 'dev-1',
              botId: 'bot-a',
              installationId: hsInstId,
              enabled: true,
              overrides: {},
              revision: 1,
            }),
          );
        } finally {
          db.close();
        }

        const enableCalls = [];
        const wrappedPackages = {
          uploadArtifact: (...args) => packages.uploadArtifact(...args),
          install: (...args) => packages.install(...args),
          update: (...args) => packages.update(...args),
          disable: (...args) => packages.disable(...args),
          idle: (...args) => packages.idle(...args),
          enable: (id, opts) => {
            enableCalls.push(id);
            if (id === hsInstId) throw new Error('must not auto-enable disabled Hindsight');
            return packages.enable(id, opts);
          },
        };

        await fixture.initializeBuiltinPlugins({ dataRoot, store, packages: wrappedPackages });

        assert.equal(enableCalls.includes(hsInstId), false);
        assert.equal(store.getInstallation(hsInstId).enabled, false);
        assert.equal(store.isActive(store.getInstallation(hsInstId)), false);
        assert.equal(store.getBotCapability('dev-1', 'bot-a', hsInstId).enabled, false);

        const fmInst = store.listInstallations().find((inst) => inst.packageId === MEMORY_PACKAGE_IDS.file);
        assert.ok(fmInst);
        assert.equal(store.isActive(fmInst), true);

        const receipt = JSON.parse(fs.readFileSync(path.join(dataRoot, 'builtin-plugins.json'), 'utf8'));
        assert.equal(Object.hasOwn(receipt, `${MEMORY_PACKAGE_IDS.hindsight}:memory-policy-active`), false);
        assert.equal(Object.hasOwn(receipt, `${MEMORY_PACKAGE_IDS.file}:memory-policy-active`), false);
      } finally {
        await packages.close();
        store.close();
        fixture.cleanup();
        fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }

    // Part B: Optional memory plugin install/enable failure logs warning, skips receipt entry, and does NOT crash startup.
    {
      const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-builtin-optfail-'));
      const fixture = await createIsolatedBuiltinPluginsFixture([
        {
          id: MEMORY_PACKAGE_IDS.hindsight,
          kind: 'plugin',
          version: '1.2.2',
          displayName: 'Hindsight（需配置服务地址）',
          enabled: true,
          file: 'missing-hindsight.tgz',
        },
        {
          id: MEMORY_PACKAGE_IDS.file,
          kind: 'plugin',
          version: '1.0.0',
          displayName: '文件记忆',
          enabled: true,
          file: 'file-memory.tgz',
          archiveBuffer: fmArchive,
        },
        {
          id: 'e-launcher.tasks',
          kind: 'plugin',
          version: '1.0.0',
          displayName: '全局任务',
          enabled: true,
          file: 'tasks.tgz',
          archiveBuffer: tasksArchive,
        },
      ]);
      const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
      const packages = await openPackageManager({
        dataRoot,
        store,
        npmPath: NPM_CLI,
        onChange: () => {},
        withActivation: async (_id, publish) => {
          await publish();
          return true;
        },
        probeCenterMcp: async () => ({ tools: [] }),
      });

      try {
        const wrappedPackages = {
          uploadArtifact: (...args) => packages.uploadArtifact(...args),
          install: (...args) => packages.install(...args),
          update: (...args) => packages.update(...args),
          disable: (...args) => packages.disable(...args),
          idle: (...args) => packages.idle(...args),
          enable: (id, opts) => {
            if (store.getInstallation(id)?.packageId === MEMORY_PACKAGE_IDS.file) {
              throw new Error('simulated file-memory enable failure');
            }
            return packages.enable(id, opts);
          },
        };

        await fixture.initializeBuiltinPlugins({ dataRoot, store, packages: wrappedPackages });

        const receipt = JSON.parse(fs.readFileSync(path.join(dataRoot, 'builtin-plugins.json'), 'utf8'));
        assert.equal(receipt[MEMORY_PACKAGE_IDS.hindsight], undefined);
        assert.equal(receipt[MEMORY_PACKAGE_IDS.file], undefined);
        assert.equal(receipt['e-launcher.tasks'], '1.0.0');

        const tasksInst = store.listInstallations().find((inst) => inst.packageId === 'e-launcher.tasks');
        assert.ok(tasksInst);
        assert.equal(store.isActive(tasksInst), true);
      } finally {
        await packages.close();
        store.close();
        fixture.cleanup();
        fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }

    // Part C: Non-memory built-in plugin install failure still rejects startup.
    {
      const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-builtin-reqfail-'));
      const fixture = await createIsolatedBuiltinPluginsFixture([
        {
          id: 'e-launcher.tasks',
          kind: 'plugin',
          version: '1.0.0',
          displayName: '全局任务',
          enabled: true,
          file: 'missing-tasks.tgz',
        },
      ]);
      const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
      const packages = await openPackageManager({
        dataRoot,
        store,
        npmPath: NPM_CLI,
        onChange: () => {},
        withActivation: async (_id, publish) => {
          await publish();
          return true;
        },
        probeCenterMcp: async () => ({ tools: [] }),
      });

      try {
        await assert.rejects(() => fixture.initializeBuiltinPlugins({ dataRoot, store, packages }));
      } finally {
        await packages.close();
        store.close();
        fixture.cleanup();
        fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('mergeEffectiveConfig cross-origin apiKeyRef isolation, whitespace text rejection, configured apiKeyRef enforcement, and post-delete snapshot safety', () => {
  // 1. Direct mergeEffectiveConfig unit checks.
  const hsMeta = { packageId: MEMORY_PACKAGE_IDS.hindsight };
  const globalCfg = {
    baseUrl: 'https://prod-hs.example.com/v1',
    apiKeyRef: 'cred-global',
    mode: 'read-write',
  };

  const crossOriginDropped = mergeEffectiveConfig(hsMeta, globalCfg, { baseUrl: 'http://127.0.0.1:8888' });
  assert.equal(crossOriginDropped.baseUrl, 'http://127.0.0.1:8888');
  assert.equal(crossOriginDropped.apiKeyRef, undefined);
  assert.equal(crossOriginDropped.mode, 'read-write');

  const crossOriginExplicit = mergeEffectiveConfig(hsMeta, globalCfg, {
    baseUrl: 'https://other-hs.example.com',
    apiKeyRef: 'cred-bot',
  });
  assert.equal(crossOriginExplicit.baseUrl, 'https://other-hs.example.com');
  assert.equal(crossOriginExplicit.apiKeyRef, 'cred-bot');

  const sameOriginInherited = mergeEffectiveConfig(hsMeta, globalCfg, {
    baseUrl: 'https://prod-hs.example.com/v2',
  });
  assert.equal(sameOriginInherited.baseUrl, 'https://prod-hs.example.com/v2');
  assert.equal(sameOriginInherited.apiKeyRef, 'cred-global');

  const nonUrlOverride = mergeEffectiveConfig(hsMeta, globalCfg, { projectId: 'proj-1' });
  assert.equal(nonUrlOverride.baseUrl, 'https://prod-hs.example.com/v1');
  assert.equal(nonUrlOverride.apiKeyRef, 'cred-global');

  // 2. Store-level validation & credential safety.
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-cred-safety-'));
  const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
  try {
    const { hindsightId, fileMemoryId } = seedBuiltinMemoryPlugins(store);

    // Zero Bots globally: enabling Hindsight with an unconfigured or deleted apiKeyRef MUST fail VALIDATION_FAILED.
    assert.throws(
      () => store.putMemoryPolicy({
        expectedRevision: 0,
        mode: 'hindsight',
        hindsightGlobalConfig: { baseUrl: 'https://prod-hs.example.com/v1', apiKeyRef: 'cred-unconfigured' },
      }),
      (err) => err?.code === 'VALIDATION_FAILED',
    );
    store.putCredential('cred-deleted-before', { expectedRevision: null, value: 'temp-secret' });
    store.deleteCredential('cred-deleted-before', 0);
    assert.throws(
      () => store.putMemoryPolicy({
        expectedRevision: 0,
        mode: 'hindsight',
        hindsightGlobalConfig: { baseUrl: 'https://prod-hs.example.com/v1', apiKeyRef: 'cred-deleted-before' },
      }),
      (err) => err?.code === 'VALIDATION_FAILED',
    );

    // Whitespace-only projectId / topic rejected globally.
    assert.throws(
      () => store.putMemoryPolicy({
        expectedRevision: 0,
        mode: 'hindsight',
        hindsightGlobalConfig: { baseUrl: 'https://prod-hs.example.com/v1', projectId: '   ' },
      }),
      (err) => err?.code === 'VALIDATION_FAILED',
    );
    assert.throws(
      () => store.putMemoryPolicy({
        expectedRevision: 0,
        mode: 'hindsight',
        hindsightGlobalConfig: { baseUrl: 'https://prod-hs.example.com/v1', topic: '\t\n ' },
      }),
      (err) => err?.code === 'VALIDATION_FAILED',
    );

    // Register 3 Bots on dev-1 and configure global Hindsight with a real credential.
    store.replaceDeviceBots('dev-1', [
      { deviceId: 'dev-1', botId: 'bot-cross', name: 'CrossBot', isPrimary: true },
      { deviceId: 'dev-1', botId: 'bot-same', name: 'SameBot', isPrimary: false },
      { deviceId: 'dev-1', botId: 'bot-file', name: 'FileBot', isPrimary: false },
    ]);
    store.putCredential('cred-global-hs', { expectedRevision: null, value: 'global-secret-token' });
    store.putMemoryPolicy({
      expectedRevision: 0,
      mode: 'hindsight',
      hindsightGlobalConfig: {
        baseUrl: 'https://prod-hs.example.com/v1',
        apiKeyRef: 'cred-global-hs',
        mode: 'read-write',
      },
    });

    // Per-Bot & legacy putBotCapability reject whitespace-only projectId/topic and unconfigured apiKeyRef.
    assert.throws(
      () => store.putBotMemoryPolicy('dev-1', 'bot-cross', {
        expectedRevision: 0,
        overrideMode: 'hindsight',
        hindsightOverrides: { projectId: '   ' },
      }),
      (err) => err?.code === 'VALIDATION_FAILED',
    );
    assert.throws(
      () => store.putBotMemoryPolicy('dev-1', 'bot-cross', {
        expectedRevision: 0,
        overrideMode: 'hindsight',
        hindsightOverrides: { topic: '  \t ' },
      }),
      (err) => err?.code === 'VALIDATION_FAILED',
    );
    assert.throws(
      () => store.putBotMemoryPolicy('dev-1', 'bot-cross', {
        expectedRevision: 0,
        overrideMode: 'hindsight',
        hindsightOverrides: { apiKeyRef: 'cred-unconfigured' },
      }),
      (err) => err?.code === 'VALIDATION_FAILED',
    );

    const legacyCap = store.getBotCapability('dev-1', 'bot-cross', hindsightId);
    for (const badOverrides of [{ projectId: '   ' }, { topic: '   ' }, { apiKeyRef: 'cred-unconfigured' }]) {
      assert.throws(
        () => store.putBotCapability('dev-1', 'bot-cross', hindsightId, {
          expectedRevision: legacyCap.revision,
          enabled: true,
          overrides: badOverrides,
        }),
        (err) => err?.code === 'VALIDATION_FAILED',
      );
    }

    // Cross-origin Bot drops inherited global apiKeyRef; same-origin Bot keeps it; bot-file uses file-memory.
    store.putBotMemoryPolicy('dev-1', 'bot-cross', {
      expectedRevision: 0,
      overrideMode: 'hindsight',
      hindsightOverrides: { baseUrl: 'http://127.0.0.1:8888', projectId: 'local-bank' },
    });
    store.putBotMemoryPolicy('dev-1', 'bot-same', {
      expectedRevision: 0,
      overrideMode: 'hindsight',
      hindsightOverrides: { baseUrl: 'https://prod-hs.example.com/v2', projectId: 'same-origin-bank' },
    });
    store.putBotMemoryPolicy('dev-1', 'bot-file', {
      expectedRevision: 0,
      overrideMode: 'file',
    });

    assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-cross').hindsight.effectiveConfig.apiKeyRef, undefined);
    assert.equal(store.getBotCapability('dev-1', 'bot-cross', hindsightId).effectiveConfig.apiKeyRef, undefined);
    assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-same').hindsight.effectiveConfig.apiKeyRef, 'cred-global-hs');
    assert.equal(store.getBotCapability('dev-1', 'bot-same', hindsightId).effectiveConfig.apiKeyRef, 'cred-global-hs');

    const snapBefore = store.getDeviceSnapshot('dev-1', 'wss://127.0.0.1:1');
    assert.equal(snapBefore.credentials['cred-global-hs'], 'global-secret-token');
    const crossSnapCap = snapBefore.bots.find((b) => b.botId === 'bot-cross').capabilities.find((c) => c.installationId === hindsightId);
    const sameSnapCap = snapBefore.bots.find((b) => b.botId === 'bot-same').capabilities.find((c) => c.installationId === hindsightId);
    assert.equal(crossSnapCap.effectiveConfig.apiKeyRef, undefined);
    assert.deepEqual(crossSnapCap.credentialRefs, []);
    assert.equal(sameSnapCap.effectiveConfig.apiKeyRef, 'cred-global-hs');
    assert.deepEqual(sameSnapCap.credentialRefs, ['cred-global-hs']);

    // Deleting the configured apiKeyRef AFTER enabling Hindsight must NOT make getDeviceSnapshot throw for dev-1 / bot-file!
    store.deleteCredential('cred-global-hs', 0);
    const snapAfter = store.getDeviceSnapshot('dev-1', 'wss://127.0.0.1:1');
    assert.equal(Object.hasOwn(snapAfter.credentials, 'cred-global-hs'), false);
    const fileSnapCap = snapAfter.bots.find((b) => b.botId === 'bot-file').capabilities.find((c) => c.installationId === fileMemoryId);
    assert.equal(fileSnapCap.enabled, true);
    const sameSnapCapAfter = snapAfter.bots.find((b) => b.botId === 'bot-same').capabilities.find((c) => c.installationId === hindsightId);
    assert.deepEqual(sameSnapCapAfter.credentialRefs, ['cred-global-hs']);

    // Switching global mode to 'off' remains permitted even after credential deletion.
    const switchedOff = store.putMemoryPolicy({ expectedRevision: 1, mode: 'off' });
    assert.equal(switchedOff.mode, 'off');
  } finally {
    store.close();
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('legacy putBotCapability rejects nonexistent Bots and preserves saved hindsightOverrides on enable-only toggle; putInstallationConfig advances memory_policy.revision', () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'el-mem-legacy-cas-'));
  const store = openCenterStore({ dataRoot, encryptionKey: ENCRYPTION_KEY });
  const sql = (fn) => {
    const db = new DatabaseSync(path.join(dataRoot, 'center.sqlite'));
    try { return fn(db); } finally { db.close(); }
  };

  try {
    const { hindsightId, fileMemoryId } = seedBuiltinMemoryPlugins(store);
    store.replaceDeviceBots('dev-1', [
      { deviceId: 'dev-1', botId: 'bot-a', name: 'Alpha', isPrimary: true },
    ]);

    // 1. putInstallationConfig on built-in Hindsight advances memory_policy.revision so stale putMemoryPolicy fails REVISION_CONFLICT.
    assert.equal(store.getMemoryPolicy().revision, 0);
    const hsCfg = store.getInstallationConfig(hindsightId);
    store.putInstallationConfig(hindsightId, {
      expectedRevision: hsCfg.revision,
      globalConfig: { baseUrl: 'https://hs-legacy-cas.example.test', projectId: 'global-hs' },
    });
    assert.equal(store.getMemoryPolicy().revision, 1);

    assert.throws(
      () => store.putMemoryPolicy({ expectedRevision: 0, mode: 'file' }),
      (err) => err?.code === 'REVISION_CONFLICT',
    );
    const updatedGlobal = store.putMemoryPolicy({ expectedRevision: 1, mode: 'off' });
    assert.equal(updatedGlobal.revision, 2);

    // Updating non-Hindsight installation config does NOT advance memory_policy.revision.
    const fmCfg = store.getInstallationConfig(fileMemoryId);
    store.putInstallationConfig(fileMemoryId, { expectedRevision: fmCfg.revision, globalConfig: {} });
    assert.equal(store.getMemoryPolicy().revision, 2);

    // 2. Legacy putBotCapability rejects nonexistent Bots with NOT_FOUND and creates no bot_memory_policies row.
    for (const [instId, enabled] of [
      [fileMemoryId, true],
      [fileMemoryId, false],
      [hindsightId, true],
    ]) {
      assert.throws(
        () => store.putBotCapability('dev-1', 'bot-ghost', instId, {
          expectedRevision: 0,
          enabled,
          overrides: {},
        }),
        (err) => err?.code === 'NOT_FOUND',
      );
    }
    assert.equal(
      sql((db) => db.prepare('SELECT COUNT(*) AS count FROM bot_memory_policies WHERE bot_id = ?').get('bot-ghost').count),
      0,
    );

    // 3. Legacy putBotCapability enable-only toggle ({} overrides) preserves saved hindsightOverrides!
    store.putBotMemoryPolicy('dev-1', 'bot-a', {
      expectedRevision: 0,
      overrideMode: 'hindsight',
      hindsightOverrides: { projectId: 'saved-hs-bank', mode: 'read-only' },
    });
    store.putBotMemoryPolicy('dev-1', 'bot-a', {
      expectedRevision: 1,
      overrideMode: 'off',
    });
    const beforeCap = store.getBotCapability('dev-1', 'bot-a', hindsightId);
    assert.equal(beforeCap.enabled, false);
    assert.deepEqual(beforeCap.overrides, {});

    const afterToggle = store.putBotCapability('dev-1', 'bot-a', hindsightId, {
      expectedRevision: beforeCap.revision,
      enabled: true,
      overrides: {},
    });
    assert.equal(afterToggle.enabled, true);
    assert.deepEqual(afterToggle.overrides, { projectId: 'saved-hs-bank', mode: 'read-only' });
    assert.equal(afterToggle.effectiveConfig.projectId, 'saved-hs-bank');
    assert.equal(store.getBotMemoryPolicy('dev-1', 'bot-a').overrideMode, 'hindsight');
    assert.deepEqual(store.getBotMemoryPolicy('dev-1', 'bot-a').hindsight.overrides, {
      projectId: 'saved-hs-bank',
      mode: 'read-only',
    });

    // Explicit edit while already enabled still updates hindsightOverrides as requested.
    const afterExplicitEdit = store.putBotCapability('dev-1', 'bot-a', hindsightId, {
      expectedRevision: afterToggle.revision,
      enabled: true,
      overrides: { projectId: 'edited-hs-bank' },
    });
    assert.deepEqual(afterExplicitEdit.overrides, { projectId: 'edited-hs-bank' });
    assert.deepEqual(store.getBotMemoryPolicy('dev-1', 'bot-a').hindsight.overrides, {
      projectId: 'edited-hs-bank',
    });
  } finally {
    store.close();
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('PUT /api/memory-policy isolates per-device reconcileDevice errors, still notifies remaining devices, and returns HTTP 200 with committed policy', async () => {
  const reconcileAttempts = [];
  let failNextDevice = true;
  let failedDeviceId = null;

  const center = await openCenterHarness({
    reconcileDevice: async (deviceId) => {
      reconcileAttempts.push(deviceId);
      if (failNextDevice) {
        failNextDevice = false;
        failedDeviceId = deviceId;
        throw new Error(`simulated reconciliation error on ${deviceId}`);
      }
    },
  });

  let dev1Stream = null;
  let dev2Stream = null;
  try {
    const baseUrl = await center.app.listen({ host: '127.0.0.1', port: 0 });
    dev1Stream = await openDeviceEventStream(baseUrl, 'dev-1', center.deviceTokens['dev-1']);
    dev2Stream = await openDeviceEventStream(baseUrl, 'dev-2', center.deviceTokens['dev-2']);

    const session = await center.login();
    const owner = center.owner(session);

    reconcileAttempts.length = 0;
    const putRes = await owner.put('/api/memory-policy', {
      expectedRevision: 0,
      mode: 'file',
    });
    assert.equal(putRes.statusCode, 200, putRes.body);
    const body = putRes.json();
    assert.equal(body.mode, 'file');
    assert.equal(body.revision, 1);
    assert.equal(Object.hasOwn(body, 'affectedDeviceIds'), false);
    assert.equal(body.bots.length, 3);
    assert.equal(body.bots.every((bot) => bot.effectiveMode === 'file'), true);
    assert.equal(body.bots.find((bot) => bot.deviceId === 'dev-1').deviceName, 'Workstation');
    assert.equal(body.bots.find((bot) => bot.deviceId === 'dev-2').deviceName, 'Laptop');

    assert.equal(reconcileAttempts.length, 2);
    assert.deepEqual([...reconcileAttempts].sort(), ['dev-1', 'dev-2']);
    assert.equal(failedDeviceId, reconcileAttempts[0]);

    // Both the failing device (via finally) and the second device MUST receive config-changed notifications!
    await dev1Stream.waitForEvent('config-changed', 1);
    await dev2Stream.waitForEvent('config-changed', 1);

    // Per-Bot PUT also isolates reconcileDevice failure, still notifies the device, and returns HTTP 200.
    failNextDevice = true;
    const botRes = await owner.put('/api/devices/dev-1/bots/bot-1/memory-policy', {
      expectedRevision: 0,
      overrideMode: 'off',
    });
    assert.equal(botRes.statusCode, 200, botRes.body);
    const botBody = botRes.json();
    assert.equal(botBody.overrideMode, 'off');
    assert.equal(botBody.effectiveMode, 'off');
    assert.equal(botBody.revision, 1);
    assert.equal(Object.hasOwn(botBody, 'affectedDeviceIds'), false);
    await dev1Stream.waitForEvent('config-changed', 2);
  } finally {
    dev1Stream?.close();
    dev2Stream?.close();
    await center.close();
  }
});
