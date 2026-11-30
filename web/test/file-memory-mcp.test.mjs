import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { operationCatalog, operationScopes } from '../../center-contract/operations/index.js';
import { registerAuth } from '../../center-server/auth.js';
import { hashOwnerPassword } from '../../center-server/config.js';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { MCP_OAUTH_PATHS, registerMcpOAuth } from '../../center-server/mcp/oauth.js';
import { registerMcp } from '../../center-server/mcp/server.js';
import { createHandlers as createBotHandlers } from '../../center-server/operations/bots.js';
import { openOperations } from '../../center-server/operations/index.js';
import { createOperationTools } from '../../host-core/operation-tools.js';
import { createPlugin as createFileMemoryPlugin } from '../../plugins/file-memory/entry.js';

const centerRequire = createRequire(new URL('../../center-server/package.json', import.meta.url));
const Fastify = centerRequire('fastify');

const FILE_MEMORY_PACKAGE_ID = 'e-launcher.file-memory';
const FILE_MEMORY_VERSION = '1.0.0';
const FILE_MEMORY_OPS = Object.freeze([
  'file_memory_read',
  'file_memory_put',
  'file_memory_forget',
]);

const PUBLIC_URL = 'https://center.example.test';
const RESOURCE_URL = `${PUBLIC_URL}/mcp`;
const OWNER_PASSWORD = 'owner-password-for-file-memory-mcp-tests';

const EMPTY_CONFIG_SCHEMA = Object.freeze({
  type: 'object',
  properties: {},
  additionalProperties: false,
});

const FILE_MEMORY_MANIFEST = Object.freeze({
  manifestVersion: 1,
  id: FILE_MEMORY_PACKAGE_ID,
  version: FILE_MEMORY_VERSION,
  kind: 'plugin',
  displayName: '文件记忆',
  hostApi: '^1.0.0',
  durableApi: '1.5.2',
  components: { host: { entry: 'entry.js' } },
  platforms: ['windows', 'linux', 'android'],
  configSchema: 'config.schema.json',
  stateVersion: 1,
  contributions: ['tools', 'context', 'actions'],
  actions: [
    {
      id: 'file_memory_read',
      title: 'Read file memory notes',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                text: { type: 'string' },
                updatedAt: { type: 'string' },
              },
              required: ['key', 'text', 'updatedAt'],
              additionalProperties: false,
            },
          },
        },
        required: ['items'],
        additionalProperties: false,
      },
    },
    {
      id: 'file_memory_put',
      title: 'Save file memory note',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', minLength: 1, maxLength: 100 },
          text: { type: 'string', minLength: 1, maxLength: 2000 },
        },
        required: ['key', 'text'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          saved: { const: true },
        },
        required: ['key', 'saved'],
        additionalProperties: false,
      },
    },
    {
      id: 'file_memory_forget',
      title: 'Delete file memory note',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', minLength: 1, maxLength: 100 },
        },
        required: ['key'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          removed: { type: 'boolean' },
        },
        required: ['key', 'removed'],
        additionalProperties: false,
      },
    },
  ],
});

function formBody(fields) {
  return new URLSearchParams(fields).toString();
}

function cookieOf(res, previous = '') {
  const raw = res.headers['set-cookie'];
  const cookies = (Array.isArray(raw) ? raw : [raw])
    .filter(Boolean)
    .map((value) => value.split(';')[0]);
  return cookies.length ? cookies.join('; ') : previous;
}

function seedPluginPackage(store, {
  packageId = FILE_MEMORY_PACKAGE_ID,
  version = FILE_MEMORY_VERSION,
  manifest = FILE_MEMORY_MANIFEST,
} = {}) {
  store.putPackageVersion({
    packageId,
    version,
    kind: 'plugin',
    configSchema: EMPTY_CONFIG_SCHEMA,
    manifest,
  });
}

function installHostPlugin(store, {
  installationId,
  packageId = FILE_MEMORY_PACKAGE_ID,
  version = FILE_MEMORY_VERSION,
  displayName = '文件记忆',
  enabled = true,
  activationStatus = enabled ? 'enabled' : 'disabled',
} = {}) {
  return store.putInstallation({
    installationId,
    packageId,
    displayName,
    kind: 'plugin',
    source: { type: 'artifact', artifactRef: `builtin-${packageId}` },
    target: 'host',
    targetVersion: version,
    enabled,
    activation: { status: activationStatus, error: null, updatedAt: null },
  }, null);
}

function setBotPluginEnabled(store, deviceId, botId, installationId, enabled) {
  const current = store.getBotCapability(deviceId, botId, installationId);
  return store.putBotCapability(deviceId, botId, installationId, {
    expectedRevision: current.revision,
    enabled,
    overrides: {},
  });
}

function defaultActionResult(actionName, input) {
  if (actionName === 'file_memory_read') {
    return { result: { items: [] } };
  }
  if (actionName === 'file_memory_put') {
    return { result: { key: input.key.trim(), saved: true } };
  }
  if (actionName === 'file_memory_forget') {
    return { result: { key: input.key.trim(), removed: true } };
  }
  throw Object.assign(new Error(`Unexpected action: ${actionName}`), { code: 'NOT_FOUND' });
}

function createCenterFixture({
  actionImpl = null,
  installDefault = true,
  bindBot1 = true,
  bindAllBots = false,
} = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-file-memory-mcp-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({
    dataRoot,
    store,
    relay: { getStatus: () => ({ onlineDeviceIds: [] }) },
  });

  bridge.registry.register({
    deviceId: 'dev-1',
    token: randomBytes(32).toString('base64url'),
    displayName: 'Workstation',
  });
  bridge.registry.register({
    deviceId: 'dev-2',
    token: randomBytes(32).toString('base64url'),
    displayName: 'Laptop',
  });

  store.replaceDeviceBots('dev-1', [
    { deviceId: 'dev-1', botId: 'bot-1', name: 'Alpha', isPrimary: true },
    { deviceId: 'dev-1', botId: 'bot-2', name: 'Beta', isPrimary: false },
  ]);
  store.replaceDeviceBots('dev-2', [
    { deviceId: 'dev-2', botId: 'bot-3', name: 'Gamma', isPrimary: true },
  ]);

  let defaultInstallation = null;
  if (installDefault) {
    seedPluginPackage(store);
    defaultInstallation = installHostPlugin(store, {
      installationId: 'inst-file-memory-1',
      enabled: true,
      activationStatus: 'enabled',
    });
    if (bindBot1 || bindAllBots) {
      setBotPluginEnabled(store, 'dev-1', 'bot-1', defaultInstallation.installationId, true);
    }
    if (bindAllBots) {
      setBotPluginEnabled(store, 'dev-1', 'bot-2', defaultInstallation.installationId, true);
      setBotPluginEnabled(store, 'dev-2', 'bot-3', defaultInstallation.installationId, true);
    }
  }

  const actionCalls = [];
  let currentActionImpl = actionImpl;
  const mockBridge = {
    deviceId: bridge.deviceId,
    registry: bridge.registry,
    async call() {
      throw new Error('file_memory_* operations must not call raw bridge.call directly');
    },
  };
  const mockOwner = async () => {
    throw new Error('file_memory_* operations must not call owner HTTP actions');
  };
  const action = async (installationId, actionName, request) => {
    actionCalls.push({ installationId, actionName, request });
    if (typeof currentActionImpl === 'function') {
      return currentActionImpl(installationId, actionName, request);
    }
    return defaultActionResult(actionName, request.input);
  };

  const operations = openOperations({
    store,
    bridge: mockBridge,
    owner: mockOwner,
    action,
  });
  const botHandlers = createBotHandlers({
    store,
    bridge: mockBridge,
    owner: mockOwner,
    action,
  });

  return {
    dataRoot,
    store,
    bridge,
    operations,
    botHandlers,
    actionCalls,
    defaultInstallation,
    setActionImpl(next) {
      currentActionImpl = next;
    },
    cleanup() {
      bridge.close();
      store.close();
      rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

function createPluginHost(botId, { allowed = () => true, dataPrivacy = null } = {}) {
  return {
    sdk: {
      defineTool: (spec) => spec,
      section: (name, render) => ({ name, render }),
    },
    assertCapabilityAllowed(targetBotId, targetInstallationId) {
      if (!allowed(targetBotId, targetInstallationId)) {
        throw Object.assign(new Error('Capability is disabled for this Bot.'), {
          code: 'EXTENSION_DISABLED',
        });
      }
    },
    resolveConversationBot: async () => botId,
    ...(dataPrivacy ? { dataPrivacy } : {}),
  };
}

async function executeLocalTool(tool, args, callId) {
  const res = await tool.execute(
    args,
    { conversationId: 101, taskId: 1, callId },
    { abortSignal: new AbortController().signal },
  );
  const text = res.output?.[0]?.text ?? '';
  return {
    isError: Boolean(res.isError),
    data: text ? JSON.parse(text) : null,
    raw: text,
  };
}

async function startMcpHttpHarness({ operations, clients }) {
  const app = Fastify({ logger: false });
  await registerAuth(app, {
    ownerPasswordHash: hashOwnerPassword(OWNER_PASSWORD),
    sessionKey: randomBytes(32),
  });
  const mcpOAuth = registerMcpOAuth(app, {
    publicUrl: PUBLIC_URL,
    clients,
    supportedScopes: operationScopes,
    cleanupIntervalMs: 60 * 60 * 1000,
  });
  registerMcp(app, {
    publicUrl: PUBLIC_URL,
    authenticate: mcpOAuth.authenticate,
    operations,
    rateLimit: { max: 200, ipMax: 200 },
  });
  await app.ready();

  let rpcId = 1;

  async function loginOwner() {
    let res = await app.inject({ method: 'GET', url: '/api/session' });
    let cookie = cookieOf(res);
    res = await app.inject({
      method: 'POST',
      url: '/api/session',
      headers: { cookie, 'x-csrf-token': res.json().csrfToken },
      payload: { password: OWNER_PASSWORD },
    });
    assert.equal(res.statusCode, 200, res.body);
    cookie = cookieOf(res, cookie);
    return cookie;
  }

  async function issueToken(ownerCookie, client, scope = client.scopes.join(' ')) {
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
      headers: { cookie: ownerCookie },
    });
    assert.equal(consentRes.statusCode, 200, consentRes.body);
    const consentId = /name="consent_id"\s+value="([^"]+)"/.exec(consentRes.body)?.[1];
    const csrfToken = /name="csrf_token"\s+value="([^"]+)"/.exec(consentRes.body)?.[1];
    assert.ok(consentId, 'consent_id hidden input must be present');
    assert.ok(csrfToken, 'csrf_token hidden input must be present');

    const approveRes = await app.inject({
      method: 'POST',
      url: MCP_OAUTH_PATHS.authorize,
      headers: {
        cookie: ownerCookie,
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
    assert.ok(code, 'authorization code must be returned');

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

  async function rpc(token, method, params = {}) {
    return app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: rpcId++,
        method,
        params,
      },
    });
  }

  async function callTool(token, name, args) {
    const res = await rpc(token, 'tools/call', { name, arguments: args });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.jsonrpc, '2.0', res.body);
    assert.ok(body.result, `expected MCP tool result: ${res.body}`);
    const text = body.result.content?.[0]?.text ?? '';
    return {
      isError: Boolean(body.result.isError),
      data: text ? JSON.parse(text) : null,
      raw: res.body,
    };
  }

  return {
    app,
    loginOwner,
    issueToken,
    rpc,
    callTool,
    async close() {
      mcpOAuth.close();
      await app.close();
    },
  };
}

test('catalog & audience exposure: OAuth-only bots-domain file_memory_* descriptors are hidden from local Bots and scoped for OAuth', async () => {
  const readOp = operationCatalog.find((op) => op.name === 'file_memory_read');
  const putOp = operationCatalog.find((op) => op.name === 'file_memory_put');
  const forgetOp = operationCatalog.find((op) => op.name === 'file_memory_forget');

  assert.ok(readOp, 'operationCatalog must include file_memory_read');
  assert.equal(readOp.domain, 'bots');
  assert.equal(readOp.scope, 'pibot:bots:read');
  assert.equal(readOp.readOnly, true);
  assert.equal(readOp.destructive, false);
  assert.deepEqual(readOp.audiences, ['oauth']);
  assert.equal(readOp.inputSchema.type, 'object');
  assert.equal(readOp.inputSchema.additionalProperties, false);
  assert.deepEqual(readOp.inputSchema.required, ['deviceId', 'botId']);
  assert.deepEqual(Object.keys(readOp.inputSchema.properties).sort(), ['botId', 'deviceId', 'query']);

  assert.ok(putOp, 'operationCatalog must include file_memory_put');
  assert.equal(putOp.domain, 'bots');
  assert.equal(putOp.scope, 'pibot:bots:write');
  assert.equal(putOp.readOnly, false);
  assert.equal(putOp.destructive, false);
  assert.deepEqual(putOp.audiences, ['oauth']);
  assert.equal(putOp.inputSchema.type, 'object');
  assert.equal(putOp.inputSchema.additionalProperties, false);
  assert.deepEqual(putOp.inputSchema.required, ['deviceId', 'botId', 'key', 'text']);
  assert.deepEqual(Object.keys(putOp.inputSchema.properties).sort(), ['botId', 'deviceId', 'key', 'text']);

  assert.ok(forgetOp, 'operationCatalog must include file_memory_forget');
  assert.equal(forgetOp.domain, 'bots');
  assert.equal(forgetOp.scope, 'pibot:bots:write');
  assert.equal(forgetOp.readOnly, false);
  assert.equal(forgetOp.destructive, true);
  assert.deepEqual(forgetOp.audiences, ['oauth']);
  assert.equal(forgetOp.inputSchema.type, 'object');
  assert.equal(forgetOp.inputSchema.additionalProperties, false);
  assert.deepEqual(forgetOp.inputSchema.required, ['deviceId', 'botId', 'key']);
  assert.deepEqual(Object.keys(forgetOp.inputSchema.properties).sort(), ['botId', 'deviceId', 'key']);

  assert.equal(operationScopes.includes('pibot:bots:read'), true);
  assert.equal(operationScopes.includes('pibot:bots:write'), true);

  // Local Host Bot Center-relay tools must NOT duplicate native plugin file_memory_* tools.
  const localRelayTools = createOperationTools({});
  const localRelayNames = new Set(localRelayTools.map((tool) => tool.name));
  assert.equal(localRelayNames.has('pibot_bots_list'), true);
  for (const opName of FILE_MEMORY_OPS) {
    assert.equal(localRelayNames.has(opName), false, `createOperationTools must not expose ${opName}`);
  }

  const fixture = createCenterFixture();
  try {
    const botActor = { kind: 'bot', deviceId: 'dev-1', botId: 'bot-1' };
    const botListed = new Set(fixture.operations.list(botActor).map((op) => op.name));
    assert.equal(botListed.has('pibot_bots_list'), true);
    for (const opName of FILE_MEMORY_OPS) {
      assert.equal(botListed.has(opName), false, `openOperations.list(botActor) must omit ${opName}`);
    }

    await assert.rejects(
      () => fixture.operations.call(botActor, 'file_memory_read', { deviceId: 'dev-1', botId: 'bot-1' }),
      (err) => err?.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => fixture.operations.call(botActor, 'file_memory_put', { deviceId: 'dev-1', botId: 'bot-1', key: 'k', text: 'v' }),
      (err) => err?.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => fixture.operations.call(botActor, 'file_memory_forget', { deviceId: 'dev-1', botId: 'bot-1', key: 'k' }),
      (err) => err?.code === 'FORBIDDEN',
    );

    // Even a Bot actor carrying spoofed scopes/botTargets is rejected at both openOperations and handler layers.
    const spoofedBotActor = {
      kind: 'bot',
      deviceId: 'dev-1',
      botId: 'bot-1',
      scopes: ['pibot:bots:read', 'pibot:bots:write'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
    };
    assert.equal(
      fixture.operations.list(spoofedBotActor).some((op) => FILE_MEMORY_OPS.includes(op.name)),
      false,
    );
    await assert.rejects(
      () => fixture.operations.call(spoofedBotActor, 'file_memory_read', { deviceId: 'dev-1', botId: 'bot-1' }),
      (err) => err?.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => fixture.botHandlers.file_memory_read({ deviceId: 'dev-1', botId: 'bot-1' }, botActor),
      (err) => err?.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => fixture.botHandlers.file_memory_put({ deviceId: 'dev-1', botId: 'bot-1', key: 'k', text: 'v' }, botActor),
      (err) => err?.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => fixture.botHandlers.file_memory_forget({ deviceId: 'dev-1', botId: 'bot-1', key: 'k' }, botActor),
      (err) => err?.code === 'FORBIDDEN',
    );

    // OAuth list exposure strictly follows pibot:bots:read vs pibot:bots:write.
    const readOnlyOAuth = { kind: 'oauth', clientId: 'client-ro', scopes: ['pibot:bots:read'], botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }] };
    const readOnlyNames = new Set(fixture.operations.list(readOnlyOAuth).map((op) => op.name));
    assert.equal(readOnlyNames.has('file_memory_read'), true);
    assert.equal(readOnlyNames.has('file_memory_put'), false);
    assert.equal(readOnlyNames.has('file_memory_forget'), false);

    const writeOnlyOAuth = { kind: 'oauth', clientId: 'client-wo', scopes: ['pibot:bots:write'], botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }] };
    const writeOnlyNames = new Set(fixture.operations.list(writeOnlyOAuth).map((op) => op.name));
    assert.equal(writeOnlyNames.has('file_memory_read'), false);
    assert.equal(writeOnlyNames.has('file_memory_put'), true);
    assert.equal(writeOnlyNames.has('file_memory_forget'), true);

    const readWriteOAuth = {
      kind: 'oauth',
      clientId: 'client-rw',
      scopes: ['pibot:bots:read', 'pibot:bots:write'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
    };
    const readWriteNames = new Set(fixture.operations.list(readWriteOAuth).map((op) => op.name));
    for (const opName of FILE_MEMORY_OPS) {
      assert.equal(readWriteNames.has(opName), true, `expected ${opName} with read+write scopes`);
    }

    for (const unrelatedScopes of [['pibot:messages:write'], ['pibot:capabilities:read'], []]) {
      const names = new Set(
        fixture.operations.list({ kind: 'oauth', clientId: 'client-other', scopes: unrelatedScopes }).map((op) => op.name),
      );
      for (const opName of FILE_MEMORY_OPS) {
        assert.equal(names.has(opName), false, `unrelated scope ${unrelatedScopes.join(',')} must not list ${opName}`);
      }
    }

    assert.equal(fixture.actionCalls.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test('authorization & fail-closed rejection: scopes, botTargets, unknown fields, and non-existent Bots', async () => {
  const fixture = createCenterFixture({ installDefault: true, bindAllBots: true });
  try {
    // 1. OAuth client with ONLY pibot:bots:read can read, but put/forget are FORBIDDEN.
    const readOnlyActor = {
      kind: 'oauth',
      clientId: 'oauth-read-only',
      scopes: ['pibot:bots:read'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
    };

    const readRes = await fixture.operations.call(readOnlyActor, 'file_memory_read', {
      deviceId: 'dev-1',
      botId: 'bot-1',
    });
    assert.deepEqual(readRes, { items: [] });
    assert.equal(fixture.actionCalls.length, 1);
    assert.equal(fixture.actionCalls[0].installationId, 'inst-file-memory-1');
    assert.equal(fixture.actionCalls[0].actionName, 'file_memory_read');
    assert.equal(fixture.actionCalls[0].request.deviceId, 'dev-1');
    assert.equal(fixture.actionCalls[0].request.botId, 'bot-1');
    assert.equal(typeof fixture.actionCalls[0].request.requestId, 'string');
    assert.ok(fixture.actionCalls[0].request.requestId.length > 0);
    assert.equal(Object.hasOwn(fixture.actionCalls[0].request.input, 'query'), false);

    await fixture.operations.call(readOnlyActor, 'file_memory_read', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      query: 'timezone',
    });
    assert.equal(fixture.actionCalls.length, 2);
    assert.deepEqual(fixture.actionCalls[1].request.input, { query: 'timezone' });

    await assert.rejects(
      () => fixture.operations.call(readOnlyActor, 'file_memory_put', {
        deviceId: 'dev-1',
        botId: 'bot-1',
        key: 'pref',
        text: 'cannot write with read scope',
      }),
      (err) => err?.code === 'FORBIDDEN',
    );
    await assert.rejects(
      () => fixture.operations.call(readOnlyActor, 'file_memory_forget', {
        deviceId: 'dev-1',
        botId: 'bot-1',
        key: 'pref',
      }),
      (err) => err?.code === 'FORBIDDEN',
    );

    // 2. OAuth client with ONLY pibot:messages:write or pibot:capabilities:read is rejected for all 3 ops.
    for (const wrongScope of ['pibot:messages:write', 'pibot:capabilities:read']) {
      const actor = {
        kind: 'oauth',
        clientId: `oauth-${wrongScope}`,
        scopes: [wrongScope],
        botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
      };
      await assert.rejects(
        () => fixture.operations.call(actor, 'file_memory_read', { deviceId: 'dev-1', botId: 'bot-1' }),
        (err) => err?.code === 'FORBIDDEN',
      );
      await assert.rejects(
        () => fixture.operations.call(actor, 'file_memory_put', { deviceId: 'dev-1', botId: 'bot-1', key: 'k', text: 'v' }),
        (err) => err?.code === 'FORBIDDEN',
      );
      await assert.rejects(
        () => fixture.operations.call(actor, 'file_memory_forget', { deviceId: 'dev-1', botId: 'bot-1', key: 'k' }),
        (err) => err?.code === 'FORBIDDEN',
      );
    }

    // 3. OAuth client with full bots scopes but empty or missing botTargets is rejected fail-closed.
    for (const badTargetsActor of [
      { kind: 'oauth', clientId: 'oauth-empty-targets', scopes: ['pibot:bots:read', 'pibot:bots:write'], botTargets: [] },
      { kind: 'oauth', clientId: 'oauth-missing-targets', scopes: ['pibot:bots:read', 'pibot:bots:write'] },
    ]) {
      await assert.rejects(
        () => fixture.operations.call(badTargetsActor, 'file_memory_read', { deviceId: 'dev-1', botId: 'bot-1' }),
        (err) => err?.code === 'FORBIDDEN',
      );
      await assert.rejects(
        () => fixture.operations.call(badTargetsActor, 'file_memory_put', { deviceId: 'dev-1', botId: 'bot-1', key: 'k', text: 'v' }),
        (err) => err?.code === 'FORBIDDEN',
      );
      await assert.rejects(
        () => fixture.operations.call(badTargetsActor, 'file_memory_forget', { deviceId: 'dev-1', botId: 'bot-1', key: 'k' }),
        (err) => err?.code === 'FORBIDDEN',
      );
    }

    // 4. OAuth client targeting a (deviceId, botId) NOT in its botTargets is rejected.
    const scopedActor = {
      kind: 'oauth',
      clientId: 'oauth-bot1-only',
      scopes: ['pibot:bots:read', 'pibot:bots:write'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
    };
    for (const unauthorizedTarget of [
      { deviceId: 'dev-1', botId: 'bot-2' },
      { deviceId: 'dev-2', botId: 'bot-1' },
      { deviceId: 'dev-2', botId: 'bot-3' },
    ]) {
      await assert.rejects(
        () => fixture.operations.call(scopedActor, 'file_memory_read', unauthorizedTarget),
        (err) => err?.code === 'FORBIDDEN',
      );
      await assert.rejects(
        () => fixture.operations.call(scopedActor, 'file_memory_put', { ...unauthorizedTarget, key: 'k', text: 'v' }),
        (err) => err?.code === 'FORBIDDEN',
      );
      await assert.rejects(
        () => fixture.operations.call(scopedActor, 'file_memory_forget', { ...unauthorizedTarget, key: 'k' }),
        (err) => err?.code === 'FORBIDDEN',
      );
    }

    // 5. Unknown extra fields (installationId, source, action, actor) are rejected with INVALID_ARGUMENT.
    for (const extraField of [
      { installationId: 'inst-file-memory-1' },
      { source: 'oauth' },
      { action: 'file_memory_put' },
      { actor: { kind: 'oauth', clientId: 'forged' } },
    ]) {
      await assert.rejects(
        () => fixture.operations.call(scopedActor, 'file_memory_read', {
          deviceId: 'dev-1',
          botId: 'bot-1',
          ...extraField,
        }),
        (err) => err?.code === 'INVALID_ARGUMENT',
      );
      await assert.rejects(
        () => fixture.operations.call(scopedActor, 'file_memory_put', {
          deviceId: 'dev-1',
          botId: 'bot-1',
          key: 'pref',
          text: 'value',
          ...extraField,
        }),
        (err) => err?.code === 'INVALID_ARGUMENT',
      );
      await assert.rejects(
        () => fixture.operations.call(scopedActor, 'file_memory_forget', {
          deviceId: 'dev-1',
          botId: 'bot-1',
          key: 'pref',
          ...extraField,
        }),
        (err) => err?.code === 'INVALID_ARGUMENT',
      );
    }

    // 6. Non-existent Bot on device fails with NOT_FOUND (even when explicitly authorized in botTargets).
    const missingBotActor = {
      kind: 'oauth',
      clientId: 'oauth-missing-bot',
      scopes: ['pibot:bots:read', 'pibot:bots:write'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-does-not-exist' }],
    };
    await assert.rejects(
      () => fixture.operations.call(missingBotActor, 'file_memory_read', { deviceId: 'dev-1', botId: 'bot-does-not-exist' }),
      (err) => err?.code === 'NOT_FOUND',
    );
    await assert.rejects(
      () => fixture.operations.call(missingBotActor, 'file_memory_put', {
        deviceId: 'dev-1',
        botId: 'bot-does-not-exist',
        key: 'pref',
        text: 'value',
      }),
      (err) => err?.code === 'NOT_FOUND',
    );
    await assert.rejects(
      () => fixture.operations.call(missingBotActor, 'file_memory_forget', {
        deviceId: 'dev-1',
        botId: 'bot-does-not-exist',
        key: 'pref',
      }),
      (err) => err?.code === 'NOT_FOUND',
    );

    // No rejected call ever reached deps.action.
    assert.equal(fixture.actionCalls.length, 2);
  } finally {
    fixture.cleanup();
  }
});

test('binding resolution: uninstalled, globally inactive, and Bot-disabled fail with EXTENSION_DISABLED; duplicate active bindings fail with INVALID_STATE', async () => {
  const fixture = createCenterFixture({ installDefault: false, bindBot1: false });
  try {
    const actor = {
      kind: 'oauth',
      clientId: 'oauth-binding-checks',
      scopes: ['pibot:bots:read', 'pibot:bots:write'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
    };

    const assertAllReject = async (expectedCode) => {
      await assert.rejects(
        () => fixture.operations.call(actor, 'file_memory_read', { deviceId: 'dev-1', botId: 'bot-1' }),
        (err) => err?.code === expectedCode,
      );
      await assert.rejects(
        () => fixture.operations.call(actor, 'file_memory_put', { deviceId: 'dev-1', botId: 'bot-1', key: 'k', text: 'v' }),
        (err) => err?.code === expectedCode,
      );
      await assert.rejects(
        () => fixture.operations.call(actor, 'file_memory_forget', { deviceId: 'dev-1', botId: 'bot-1', key: 'k' }),
        (err) => err?.code === expectedCode,
      );
    };

    // 1. Plugin not installed -> EXTENSION_DISABLED (even if another unrelated plugin is enabled on the Bot).
    await assertAllReject('EXTENSION_DISABLED');
    seedPluginPackage(fixture.store, {
      packageId: 'e-launcher.unrelated-plugin',
      version: '1.0.0',
      manifest: {
        ...FILE_MEMORY_MANIFEST,
        id: 'e-launcher.unrelated-plugin',
        displayName: 'Unrelated Plugin',
        actions: [],
      },
    });
    installHostPlugin(fixture.store, {
      installationId: 'inst-unrelated',
      packageId: 'e-launcher.unrelated-plugin',
      displayName: 'Unrelated Plugin',
      enabled: true,
      activationStatus: 'enabled',
    });
    setBotPluginEnabled(fixture.store, 'dev-1', 'bot-1', 'inst-unrelated', true);
    await assertAllReject('EXTENSION_DISABLED');

    // 2. Installed & globally active, but NOT enabled on target Bot -> EXTENSION_DISABLED.
    seedPluginPackage(fixture.store);
    installHostPlugin(fixture.store, {
      installationId: 'inst-fm-1',
      enabled: true,
      activationStatus: 'enabled',
    });
    await assertAllReject('EXTENSION_DISABLED');

    // Enabling on Bot makes calls succeed.
    setBotPluginEnabled(fixture.store, 'dev-1', 'bot-1', 'inst-fm-1', true);
    const okBeforeDisable = await fixture.operations.call(actor, 'file_memory_read', {
      deviceId: 'dev-1',
      botId: 'bot-1',
    });
    assert.deepEqual(okBeforeDisable, { items: [] });
    assert.equal(fixture.actionCalls.length, 1);
    assert.equal(fixture.actionCalls[0].installationId, 'inst-fm-1');

    // Explicitly disabling on target Bot -> EXTENSION_DISABLED.
    setBotPluginEnabled(fixture.store, 'dev-1', 'bot-1', 'inst-fm-1', false);
    await assertAllReject('EXTENSION_DISABLED');

    // 3. Re-enable on Bot, then globally disable (!store.isActive) via activation status and via enabled=false -> EXTENSION_DISABLED.
    setBotPluginEnabled(fixture.store, 'dev-1', 'bot-1', 'inst-fm-1', true);
    fixture.store.putInstallationActivation('inst-fm-1', { status: 'disabled', error: null });
    assert.equal(fixture.store.isActive(fixture.store.getInstallation('inst-fm-1')), false);
    await assertAllReject('EXTENSION_DISABLED');

    fixture.store.putInstallationActivation('inst-fm-1', { status: 'enabled', error: null });
    const inst1 = fixture.store.getInstallation('inst-fm-1');
    fixture.store.putInstallation({
      ...inst1,
      enabled: false,
      activation: { status: 'disabled', error: null, updatedAt: null },
    }, inst1.revision);
    assert.equal(fixture.store.isActive(fixture.store.getInstallation('inst-fm-1')), false);
    await assertAllReject('EXTENSION_DISABLED');

    // 4. Ambiguous binding: 2 active enabled e-launcher.file-memory installations on same Bot -> INVALID_STATE.
    const disabledInst1 = fixture.store.getInstallation('inst-fm-1');
    fixture.store.putInstallation({
      ...disabledInst1,
      enabled: true,
      activation: { status: 'enabled', error: null, updatedAt: null },
    }, disabledInst1.revision);
    installHostPlugin(fixture.store, {
      installationId: 'inst-fm-2',
      displayName: '文件记忆 2',
      enabled: true,
      activationStatus: 'enabled',
    });
    setBotPluginEnabled(fixture.store, 'dev-1', 'bot-1', 'inst-fm-2', true);

    assert.equal(fixture.store.isActive(fixture.store.getInstallation('inst-fm-1')), true);
    assert.equal(fixture.store.isActive(fixture.store.getInstallation('inst-fm-2')), true);
    assert.equal(fixture.store.getBotCapability('dev-1', 'bot-1', 'inst-fm-1').enabled, true);
    assert.equal(fixture.store.getBotCapability('dev-1', 'bot-1', 'inst-fm-2').enabled, true);
    await assertAllReject('INVALID_STATE');
    assert.equal(fixture.actionCalls.length, 1);

    // Disabling the second installation on the Bot resolves ambiguity and resumes routing to inst-fm-1.
    setBotPluginEnabled(fixture.store, 'dev-1', 'bot-1', 'inst-fm-2', false);
    const resolvedRead = await fixture.operations.call(actor, 'file_memory_read', {
      deviceId: 'dev-1',
      botId: 'bot-1',
    });
    assert.deepEqual(resolvedRead, { items: [] });
    assert.equal(fixture.actionCalls.length, 2);
    assert.equal(fixture.actionCalls[1].installationId, 'inst-fm-1');
  } finally {
    fixture.cleanup();
  }
});

test('end-to-end Bot & authorized OAuth MCP share the same real plugins/file-memory/entry.js instance over Fastify /mcp', async () => {
  const fixture = createCenterFixture({ installDefault: true, bindBot1: true });
  const pluginDataDir = join(fixture.dataRoot, 'plugin-file-memory-data');
  const installationId = 'inst-file-memory-1';

  const plugin = createFileMemoryPlugin({
    installationId,
    dataDir: pluginDataDir,
    host: createPluginHost('bot-1'),
  });
  let mcpHarness = null;

  try {
    const botBinding = await plugin.forBot({ deviceId: 'dev-1', botId: 'bot-1' });
    await botBinding.prepare();
    await botBinding.activate();

    const localToolsByName = new Map(botBinding.durableContributions.tools.map((tool) => [tool.name, tool]));
    const localRead = localToolsByName.get('file_memory_read');
    const localPut = localToolsByName.get('file_memory_put');
    const localForget = localToolsByName.get('file_memory_forget');
    assert.ok(localRead && localPut && localForget, 'real plugin must expose all 3 local Bot tools');

    // Wire Center deps.action directly into the exact same real plugin instance's actions.
    fixture.setActionImpl(async (targetInstallationId, actionName, request) => {
      assert.equal(targetInstallationId, installationId);
      assert.equal(request.deviceId, 'dev-1');
      assert.equal(request.botId, 'bot-1');
      assert.equal(typeof request.requestId, 'string');
      const actionDef = botBinding.actions[actionName];
      assert.ok(actionDef, `real plugin must expose action ${actionName}`);
      const result = await actionDef.execute(request.input, {
        deviceId: request.deviceId,
        botId: request.botId,
        installationId: targetInstallationId,
        effectiveConfig: {},
        credentials: Object.freeze(Object.create(null)),
        requestId: request.requestId,
        abortSignal: new AbortController().signal,
      });
      return { result };
    });

    const rwClient = {
      clientId: 'mcp-file-memory-rw',
      clientSecret: randomBytes(32).toString('base64url'),
      redirectUris: ['https://mcp-client.example.test/callback'],
      scopes: ['pibot:bots:read', 'pibot:bots:write'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
    };
    const roClient = {
      clientId: 'mcp-file-memory-ro',
      clientSecret: randomBytes(32).toString('base64url'),
      redirectUris: ['https://mcp-client.example.test/callback'],
      scopes: ['pibot:bots:read'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
    };
    const noTargetClient = {
      clientId: 'mcp-file-memory-no-targets',
      clientSecret: randomBytes(32).toString('base64url'),
      redirectUris: ['https://mcp-client.example.test/callback'],
      scopes: ['pibot:bots:read', 'pibot:bots:write'],
      botTargets: [],
    };
    const unrelatedScopeClient = {
      clientId: 'mcp-file-memory-unrelated',
      clientSecret: randomBytes(32).toString('base64url'),
      redirectUris: ['https://mcp-client.example.test/callback'],
      scopes: ['pibot:messages:write'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
    };

    mcpHarness = await startMcpHttpHarness({
      operations: fixture.operations,
      clients: [rwClient, roClient, noTargetClient, unrelatedScopeClient],
    });
    const ownerCookie = await mcpHarness.loginOwner();
    const rwToken = await mcpHarness.issueToken(ownerCookie, rwClient);
    const roToken = await mcpHarness.issueToken(ownerCookie, roClient);
    const noTargetToken = await mcpHarness.issueToken(ownerCookie, noTargetClient);
    const unrelatedToken = await mcpHarness.issueToken(ownerCookie, unrelatedScopeClient);

    // Verify MCP tools/list annotations & scope filtering.
    const rwList = await mcpHarness.rpc(rwToken, 'tools/list');
    assert.equal(rwList.statusCode, 200, rwList.body);
    const rwToolsByName = new Map(rwList.json().result.tools.map((tool) => [tool.name, tool]));
    assert.deepEqual(rwToolsByName.get('file_memory_read')?.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
    });
    assert.deepEqual(rwToolsByName.get('file_memory_put')?.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
    });
    assert.deepEqual(rwToolsByName.get('file_memory_forget')?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
    });

    const roList = await mcpHarness.rpc(roToken, 'tools/list');
    assert.equal(roList.statusCode, 200, roList.body);
    const roNames = new Set(roList.json().result.tools.map((tool) => tool.name));
    assert.equal(roNames.has('file_memory_read'), true);
    assert.equal(roNames.has('file_memory_put'), false);
    assert.equal(roNames.has('file_memory_forget'), false);

    const unrelatedList = await mcpHarness.rpc(unrelatedToken, 'tools/list');
    assert.equal(unrelatedList.statusCode, 200, unrelatedList.body);
    const unrelatedNames = new Set(unrelatedList.json().result.tools.map((tool) => tool.name));
    for (const opName of FILE_MEMORY_OPS) {
      assert.equal(unrelatedNames.has(opName), false);
    }

    // Read-only OAuth MCP client cannot write or forget; empty botTargets and wrong Bot are rejected.
    const roPutDenied = await mcpHarness.callTool(roToken, 'file_memory_put', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      key: 'blocked',
      text: 'must not be saved',
    });
    assert.equal(roPutDenied.isError, true);

    const noTargetDenied = await mcpHarness.callTool(noTargetToken, 'file_memory_read', {
      deviceId: 'dev-1',
      botId: 'bot-1',
    });
    assert.equal(noTargetDenied.isError, true);
    assert.equal(noTargetDenied.data?.error?.code, 'FORBIDDEN');

    const wrongBotDenied = await mcpHarness.callTool(rwToken, 'file_memory_read', {
      deviceId: 'dev-1',
      botId: 'bot-2',
    });
    assert.equal(wrongBotDenied.isError, true);
    assert.equal(wrongBotDenied.data?.error?.code, 'FORBIDDEN');

    // Step 1: Write a note via local Bot tool -> read via authorized OAuth MCP -> identical { items } content!
    const botPutRes = await executeLocalTool(
      localPut,
      { key: 'release-window', text: 'Prefer Tuesday 10:00 UTC deployments with smoke tests.' },
      'local-put-1',
    );
    assert.equal(botPutRes.isError, false, botPutRes.raw);
    assert.deepEqual(botPutRes.data, { key: 'release-window', saved: true });

    const botReadAfterPut = await executeLocalTool(localRead, {}, 'local-read-1');
    assert.equal(botReadAfterPut.isError, false, botReadAfterPut.raw);
    assert.equal(botReadAfterPut.data.items.length, 1);

    const mcpReadAfterBotPut = await mcpHarness.callTool(roToken, 'file_memory_read', {
      deviceId: 'dev-1',
      botId: 'bot-1',
    });
    assert.equal(mcpReadAfterBotPut.isError, false, mcpReadAfterBotPut.raw);
    assert.deepEqual(mcpReadAfterBotPut.data, botReadAfterPut.data);

    const mcpQueryRead = await mcpHarness.callTool(roToken, 'file_memory_read', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      query: 'smoke tests',
    });
    assert.equal(mcpQueryRead.isError, false, mcpQueryRead.raw);
    assert.deepEqual(mcpQueryRead.data, botReadAfterPut.data);

    // Step 2: Update the note via authorized OAuth MCP -> read via local Bot tool -> sees updated text!
    const updatedText = 'Prefer Thursday 14:00 UTC deployments after staging verification.';
    const mcpUpdateRes = await mcpHarness.callTool(rwToken, 'file_memory_put', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      key: 'release-window',
      text: updatedText,
    });
    assert.equal(mcpUpdateRes.isError, false, mcpUpdateRes.raw);
    assert.deepEqual(mcpUpdateRes.data, { key: 'release-window', saved: true });

    const botReadAfterMcpUpdate = await executeLocalTool(localRead, {}, 'local-read-2');
    assert.equal(botReadAfterMcpUpdate.isError, false, botReadAfterMcpUpdate.raw);
    assert.equal(botReadAfterMcpUpdate.data.items.length, 1);
    assert.equal(botReadAfterMcpUpdate.data.items[0].key, 'release-window');
    assert.equal(botReadAfterMcpUpdate.data.items[0].text, updatedText);

    const mcpReadAfterUpdate = await mcpHarness.callTool(rwToken, 'file_memory_read', {
      deviceId: 'dev-1',
      botId: 'bot-1',
    });
    assert.equal(mcpReadAfterUpdate.isError, false, mcpReadAfterUpdate.raw);
    assert.deepEqual(mcpReadAfterUpdate.data, botReadAfterMcpUpdate.data);

    // Step 3: Delete via authorized OAuth MCP -> local Bot tool reads empty, removed: true, second forget -> removed: false!
    const mcpForgetFirst = await mcpHarness.callTool(rwToken, 'file_memory_forget', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      key: 'release-window',
    });
    assert.equal(mcpForgetFirst.isError, false, mcpForgetFirst.raw);
    assert.deepEqual(mcpForgetFirst.data, { key: 'release-window', removed: true });

    const botReadAfterForget = await executeLocalTool(localRead, {}, 'local-read-3');
    assert.equal(botReadAfterForget.isError, false, botReadAfterForget.raw);
    assert.deepEqual(botReadAfterForget.data, { items: [] });

    const mcpForgetSecond = await mcpHarness.callTool(rwToken, 'file_memory_forget', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      key: 'release-window',
    });
    assert.equal(mcpForgetSecond.isError, false, mcpForgetSecond.raw);
    assert.deepEqual(mcpForgetSecond.data, { key: 'release-window', removed: false });
  } finally {
    if (mcpHarness) await mcpHarness.close();
    await plugin.close();
    fixture.cleanup();
  }
});

test('OAuth MCP errors never leak raw note text, queries, or absolute paths', async () => {
  const fixture = createCenterFixture({ installDefault: true, bindBot1: true });
  const pluginDataDir = join(fixture.dataRoot, 'secret-plugin-data-dir');
  const installationId = 'inst-file-memory-1';
  const notesFilePath = join(
    pluginDataDir,
    createHash('sha256').update('bot-1').digest('hex'),
    'notes.json',
  );

  const SECRET_NOTE = 'PRIVATE_NOTE_SENTINEL_ALPHA_991';
  const SECRET_KEY = 'PRIVATE_KEY_SENTINEL_BETA_992';
  const SECRET_QUERY = 'PRIVATE_QUERY_SENTINEL_GAMMA_993';
  const SECRET_CORRUPT = 'CORRUPT_DISK_NOTE_SENTINEL_DELTA_994';

  const assertNoLeak = (payloadText, label) => {
    for (const sensitive of [
      SECRET_NOTE,
      SECRET_KEY,
      SECRET_QUERY,
      SECRET_CORRUPT,
      pluginDataDir,
      notesFilePath,
      fixture.dataRoot,
      'notes.json',
    ]) {
      assert.equal(
        payloadText.includes(sensitive),
        false,
        `${label} must not leak sensitive value: ${sensitive}`,
      );
    }
  };

  const plugin = createFileMemoryPlugin({
    installationId,
    dataDir: pluginDataDir,
    host: createPluginHost('bot-1'),
  });
  let mcpHarness = null;

  try {
    const botBinding = await plugin.forBot({ deviceId: 'dev-1', botId: 'bot-1' });
    await botBinding.prepare();
    await botBinding.activate();

    const wireRealPluginAction = () => {
      fixture.setActionImpl(async (targetInstallationId, actionName, request) => {
        const result = await botBinding.actions[actionName].execute(request.input, {
          deviceId: request.deviceId,
          botId: request.botId,
          installationId: targetInstallationId,
          effectiveConfig: {},
          credentials: Object.freeze(Object.create(null)),
          requestId: request.requestId,
          abortSignal: new AbortController().signal,
        });
        return { result };
      });
    };
    wireRealPluginAction();

    const rwClient = {
      clientId: 'mcp-error-safety-client',
      clientSecret: randomBytes(32).toString('base64url'),
      redirectUris: ['https://mcp-client.example.test/callback'],
      scopes: ['pibot:bots:read', 'pibot:bots:write'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
    };
    mcpHarness = await startMcpHttpHarness({
      operations: fixture.operations,
      clients: [rwClient],
    });
    const ownerCookie = await mcpHarness.loginOwner();
    const token = await mcpHarness.issueToken(ownerCookie, rwClient);

    const directActor = {
      kind: 'oauth',
      clientId: rwClient.clientId,
      scopes: ['pibot:bots:read', 'pibot:bots:write'],
      botTargets: [{ deviceId: 'dev-1', botId: 'bot-1' }],
    };

    // 1. Validation failures (control chars, oversized text/query, unknown fields) never leak inputs or paths.
    const invalidCases = [
      {
        label: 'control char key',
        name: 'file_memory_put',
        args: { deviceId: 'dev-1', botId: 'bot-1', key: `${SECRET_KEY}\n`, text: `${SECRET_NOTE} ${notesFilePath}` },
      },
      {
        label: 'oversized text',
        name: 'file_memory_put',
        args: { deviceId: 'dev-1', botId: 'bot-1', key: 'valid-key', text: `${SECRET_NOTE} ${'x'.repeat(2005)}` },
      },
      {
        label: 'unknown extra field',
        name: 'file_memory_put',
        args: { deviceId: 'dev-1', botId: 'bot-1', key: 'valid-key', text: SECRET_NOTE, installationId: 'forged' },
      },
      {
        label: 'oversized query',
        name: 'file_memory_read',
        args: { deviceId: 'dev-1', botId: 'bot-1', query: `${SECRET_QUERY} ${'q'.repeat(205)}` },
      },
    ];
    for (const tc of invalidCases) {
      const mcpErr = await mcpHarness.callTool(token, tc.name, tc.args);
      assert.equal(mcpErr.isError, true, tc.label);
      assert.equal(mcpErr.data?.error?.code, 'INVALID_ARGUMENT', tc.label);
      assertNoLeak(mcpErr.raw, `MCP ${tc.label}`);

      await assert.rejects(
        () => fixture.operations.call(directActor, tc.name, tc.args),
        (err) => {
          assert.equal(err?.code, 'INVALID_ARGUMENT', tc.label);
          assertNoLeak(String(err?.message ?? ''), `openOperations ${tc.label}`);
          return true;
        },
      );
    }

    // 2. Corrupt notes.json on disk -> INVALID_STATE without leaking corrupt contents, queries, note text, or path.
    mkdirSync(dirname(notesFilePath), { recursive: true });
    writeFileSync(notesFilePath, `{ "corrupt": "${SECRET_CORRUPT}" `, 'utf8');

    for (const [label, name, args] of [
      ['corrupt read', 'file_memory_read', { deviceId: 'dev-1', botId: 'bot-1', query: SECRET_QUERY }],
      ['corrupt put', 'file_memory_put', { deviceId: 'dev-1', botId: 'bot-1', key: SECRET_KEY, text: SECRET_NOTE }],
      ['corrupt forget', 'file_memory_forget', { deviceId: 'dev-1', botId: 'bot-1', key: SECRET_KEY }],
    ]) {
      const mcpErr = await mcpHarness.callTool(token, name, args);
      assert.equal(mcpErr.isError, true, label);
      assert.equal(mcpErr.data?.error?.code, 'INVALID_STATE', label);
      assert.equal(mcpErr.data?.error?.message, 'Invalid state', label);
      assertNoLeak(mcpErr.raw, `MCP ${label}`);

      await assert.rejects(
        () => fixture.operations.call(directActor, name, args),
        (err) => {
          assert.equal(err?.code, 'INVALID_STATE', label);
          assertNoLeak(String(err?.message ?? ''), `openOperations ${label}`);
          return true;
        },
      );
    }

    // 3. Disabled Bot capability -> EXTENSION_DISABLED with safe static message and zero leakage.
    setBotPluginEnabled(fixture.store, 'dev-1', 'bot-1', installationId, false);
    const disabledErr = await mcpHarness.callTool(token, 'file_memory_put', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      key: SECRET_KEY,
      text: SECRET_NOTE,
    });
    assert.equal(disabledErr.isError, true);
    assert.equal(disabledErr.data?.error?.code, 'EXTENSION_DISABLED');
    assert.equal(typeof disabledErr.data?.error?.message, 'string');
    assert.ok(disabledErr.data.error.message.length > 0);
    assertNoLeak(disabledErr.raw, 'MCP EXTENSION_DISABLED');

    await assert.rejects(
      () => fixture.operations.call(directActor, 'file_memory_read', {
        deviceId: 'dev-1',
        botId: 'bot-1',
        query: SECRET_QUERY,
      }),
      (err) => {
        assert.equal(err?.code, 'EXTENSION_DISABLED');
        assertNoLeak(String(err?.message ?? ''), 'openOperations EXTENSION_DISABLED');
        return true;
      },
    );

    // 4. Unauthorized target -> FORBIDDEN without leaking note text or key.
    const forbiddenErr = await mcpHarness.callTool(token, 'file_memory_put', {
      deviceId: 'dev-1',
      botId: 'bot-2',
      key: SECRET_KEY,
      text: `${SECRET_NOTE} ${notesFilePath}`,
    });
    assert.equal(forbiddenErr.isError, true);
    assert.equal(forbiddenErr.data?.error?.code, 'FORBIDDEN');
    assertNoLeak(forbiddenErr.raw, 'MCP FORBIDDEN');

    // 5. Unexpected host FS error carrying raw note text, query, and absolute path is scrubbed by MCP server.
    setBotPluginEnabled(fixture.store, 'dev-1', 'bot-1', installationId, true);
    fixture.setActionImpl(async () => {
      throw Object.assign(
        new Error(`EACCES open ${notesFilePath} while processing ${SECRET_NOTE} / ${SECRET_QUERY}`),
        { code: 'EACCES' },
      );
    });
    const unexpectedErr = await mcpHarness.callTool(token, 'file_memory_read', {
      deviceId: 'dev-1',
      botId: 'bot-1',
      query: SECRET_QUERY,
    });
    assert.equal(unexpectedErr.isError, true);
    assert.deepEqual(unexpectedErr.data, {
      error: {
        code: 'TOOL_EXECUTION_FAILED',
        message: 'Tool execution failed',
      },
    });
    assertNoLeak(unexpectedErr.raw, 'MCP unexpected EACCES');
    assert.equal(unexpectedErr.raw.includes('EACCES'), false);
  } finally {
    if (mcpHarness) await mcpHarness.close();
    await plugin.close();
    fixture.cleanup();
  }
});
