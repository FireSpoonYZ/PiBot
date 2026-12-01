import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { operationCatalog, operationScopes } from '../../center-contract/operations/index.js';
import { registerAuth } from '../../center-server/auth.js';
import { openCenterStore } from '../../center-server/data/index.js';
import {
  MEMORY_MODES,
  MEMORY_PACKAGE_IDS,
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

async function startMockHindsightServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function openCenterHarness({
  seedPlugins = true,
  hindsightGlobalConfig = null,
  relayCall = null,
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

test('HTTP memory policy routes, Hindsight probe endpoint, and MCP file_memory_* gating', async () => {
  const PROBE_SECRET = 'hs-probe-secret-token-771';
  let serverBehavior = 'ok';
  const receivedProbeRequests = [];

  const mockHs = await startMockHindsightServer((req, res) => {
    receivedProbeRequests.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization ?? null,
    });
    if (serverBehavior === 'unauthorized') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (serverBehavior === 'server-error') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'boom' }));
      return;
    }
    if (serverBehavior === 'invalid-json') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('not-valid-json');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ banks: [] }));
  });

  const fileMemoryNotes = new Map();
  let hostProbeCalls = 0;

  const center = await openCenterHarness({
    relayCall: async ({ method, params }) => {
      assert.equal(method, 'callCapabilityAction');
      if (params.action === 'probe') {
        hostProbeCalls += 1;
        return { result: { ok: true, version: HINDSIGHT_MANIFEST.version, operation: 'listBanks' } };
      }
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
    assert.equal((await center.app.inject({ method: 'POST', url: '/api/memory-policy/hindsight/probe', payload: { baseUrl: mockHs.baseUrl } })).statusCode, 401);

    const session = await center.login();
    const owner = center.owner(session);
    assert.equal(
      (await center.app.inject({ method: 'PUT', url: '/api/memory-policy', headers: { cookie: session.cookie }, payload: { expectedRevision: 0, mode: 'file' } })).statusCode,
      403,
    );
    assert.equal(
      (await center.app.inject({ method: 'POST', url: '/api/memory-policy/hindsight/probe', headers: { cookie: session.cookie }, payload: { baseUrl: mockHs.baseUrl } })).statusCode,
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

    // 5. POST /api/memory-policy/hindsight/probe validation, credential resolution, direct HTTP & Host delegation.
    const badProbe = await owner.post('/api/memory-policy/hindsight/probe', {
      baseUrl: 'http://remote-hindsight.example:8888',
    });
    assert.equal(badProbe.statusCode, 400);
    assert.equal(badProbe.json().error.code, 'VALIDATION_FAILED');

    const missingCredProbe = await owner.post('/api/memory-policy/hindsight/probe', {
      baseUrl: mockHs.baseUrl,
      apiKeyRef: 'missing-cred-ref',
    });
    assert.equal(missingCredProbe.statusCode, 200);
    assert.equal(missingCredProbe.json().ok, false);
    assert.equal(missingCredProbe.json().code, 'CREDENTIAL_NOT_CONFIGURED');

    center.store.putCredential('cred-hs-probe', { expectedRevision: null, value: PROBE_SECRET });
    const okProbe = await owner.post('/api/memory-policy/hindsight/probe', {
      baseUrl: `${mockHs.baseUrl}/`,
      apiKeyRef: 'cred-hs-probe',
    });
    assert.equal(okProbe.statusCode, 200, okProbe.body);
    assert.equal(okProbe.json().ok, true);
    assert.equal(typeof okProbe.json().latencyMs, 'number');
    assert.equal(okProbe.body.includes(PROBE_SECRET), false, 'probe response must never echo API key');
    assert.equal(receivedProbeRequests.length, 1);
    assert.equal(receivedProbeRequests[0].url, '/v1/default/banks');
    assert.equal(receivedProbeRequests[0].authorization, `Bearer ${PROBE_SECRET}`);

    serverBehavior = 'unauthorized';
    const authFailProbe = await owner.post('/api/memory-policy/hindsight/probe', {
      baseUrl: mockHs.baseUrl,
      apiKeyRef: 'cred-hs-probe',
    });
    assert.equal(authFailProbe.statusCode, 200);
    assert.equal(authFailProbe.json().ok, false);
    assert.equal(authFailProbe.json().code, 'HINDSIGHT_AUTH_FAILED');

    serverBehavior = 'server-error';
    const err500Probe = await owner.post('/api/memory-policy/hindsight/probe', { baseUrl: mockHs.baseUrl });
    assert.equal(err500Probe.statusCode, 200);
    assert.equal(err500Probe.json().ok, false);
    assert.equal(err500Probe.json().code, 'HINDSIGHT_HTTP_ERROR');

    serverBehavior = 'invalid-json';
    const invalidJsonProbe = await owner.post('/api/memory-policy/hindsight/probe', { baseUrl: mockHs.baseUrl });
    assert.equal(invalidJsonProbe.statusCode, 200);
    assert.equal(invalidJsonProbe.json().ok, false);
    assert.equal(invalidJsonProbe.json().code, 'HINDSIGHT_INVALID_RESPONSE');
    serverBehavior = 'ok';

    // 6. Switch Bot 1 to 'hindsight' -> MCP file_memory_* immediately fails with EXTENSION_DISABLED, and Host probe delegates!
    const bot1HsRes = await owner.put('/api/devices/dev-1/bots/bot-1/memory-policy', {
      expectedRevision: 1,
      overrideMode: 'hindsight',
      hindsightOverrides: {
        baseUrl: mockHs.baseUrl,
        apiKeyRef: 'cred-hs-probe',
      },
    });
    assert.equal(bot1HsRes.statusCode, 200, bot1HsRes.body);
    assert.equal(bot1HsRes.json().effectiveMode, 'hindsight');
    await assertFileMemoryDisabled();

    const httpRequestsBeforeDelegatedProbe = receivedProbeRequests.length;
    const delegatedProbe = await owner.post('/api/memory-policy/hindsight/probe', {
      deviceId: 'dev-1',
      botId: 'bot-1',
    });
    assert.equal(delegatedProbe.statusCode, 200, delegatedProbe.body);
    assert.equal(delegatedProbe.json().ok, true);
    assert.equal(hostProbeCalls, 1);
    assert.equal(receivedProbeRequests.length, httpRequestsBeforeDelegatedProbe);

    // 7. Switch Global to 'file' + reset Bot 1 to inherit (null) -> file_memory_* succeeds; Global -> 'off' -> EXTENSION_DISABLED.
    const globalFileRes = await owner.put('/api/memory-policy', {
      expectedRevision: 0,
      mode: 'file',
    });
    assert.equal(globalFileRes.statusCode, 200, globalFileRes.body);
    assert.equal(globalFileRes.json().mode, 'file');
    assert.equal(globalFileRes.json().revision, 1);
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
    await mockHs.close();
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
      expectedRevision: 0,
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
      () => center.routes.operations.call(roOAuthActor, 'capability_memory_policy_set', { expectedRevision: 0, mode: 'file' }),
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
    const mcpGet = await center.mcpCallTool(roToken, 'capability_memory_policy_get', {});
    assert.equal(mcpGet.isError, false, mcpGet.raw);
    assertNoSecrets(mcpGet.raw, 'MCP capability_memory_policy_get');
    assert.equal(mcpGet.data.mode, 'off');
    assert.equal(mcpGet.data.revision, 0);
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
        expectedRevision: 0,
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
      expectedRevision: 0,
      mode: 'hindsight',
      safeHindsightConfigPatch: { mode: 'read-only', projectId: 'proj-beta', timeoutMs: 20000 },
    });
    assert.equal(mcpSetGlobal.isError, false, mcpSetGlobal.raw);
    assertNoSecrets(mcpSetGlobal.raw, 'MCP capability_memory_policy_set');
    assert.equal(mcpSetGlobal.data.mode, 'hindsight');
    assert.equal(mcpSetGlobal.data.revision, 1);
    assert.equal(mcpSetGlobal.data.hindsight.safeGlobalConfig.projectId, 'proj-beta');
    assert.equal(mcpSetGlobal.data.hindsight.safeGlobalConfig.mode, 'read-only');
    assert.equal(mcpSetGlobal.data.hindsight.safeGlobalConfig.timeoutMs, 20000);

    // Owner GET confirms exact same underlying state AND restricted fields stayed intact.
    const ownerGlobalAfter = (await owner.get('/api/memory-policy')).json();
    assert.equal(ownerGlobalAfter.mode, 'hindsight');
    assert.equal(ownerGlobalAfter.revision, 1);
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
      expectedRevision: 1,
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
      expectedRevision: 1,
      mode: 'file',
    });
    assert.equal(soleBotGlobalSet.statusCode, 200, soleBotGlobalSet.body);
    assert.equal(soleBotGlobalSet.json().mode, 'file');
    assert.equal((await owner.get('/api/memory-policy')).json().mode, 'file');
  } finally {
    await center.close();
  }
});
