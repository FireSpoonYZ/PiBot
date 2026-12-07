import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCenterStore } from '../../center-server/data/index.js';
import { openHostBridge } from '../../center-server/host-bridge.js';
import { registerAuth } from '../../center-server/auth.js';
import { hashOwnerPassword } from '../../center-server/config.js';
import { registerClientReleaseRoutes } from '../../center-server/client-releases.js';
import { registerRoutes } from '../../center-server/routes.js';
import { openOperations } from '../../center-server/operations/index.js';
import { operationScopes } from '../../center-contract/operations/index.js';
import { createOperationTools } from '../../host-core/operation-tools.js';
import { registerMcpOAuth, MCP_OAUTH_PATHS } from '../../center-server/mcp/oauth.js';
import { registerMcp } from '../../center-server/mcp/server.js';

const Fastify = createRequire(new URL('../../center-server/package.json', import.meta.url))('fastify');
const publicUrl = 'https://center.example.test';
const form = fields => new URLSearchParams(fields).toString();
const cookie = response => String(response.headers['set-cookie']).split(';')[0];

test('owner UI, deferred Bot tool and OAuth MCP share actual Center operations without sharing credentials', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-shared-operations-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({ dataRoot, store, relay: { getStatus: () => ({ onlineDeviceIds: [] }) } });
  const app = Fastify();
  let routes;
  try {
    app.setErrorHandler((err, _req, reply) => reply.code(
      ({ FORBIDDEN: 403, INVALID_ARGUMENT: 400, REVISION_CONFLICT: 409 })[err.code] ?? 500,
    ).send({ error: err.code ?? 'INTERNAL_ERROR' }));
    const password = 'owner-password-for-test';
    await registerAuth(app, { ownerPasswordHash: hashOwnerPassword(password), sessionKey: randomBytes(32) });
    const { listReleases } = registerClientReleaseRoutes(app, { store, dataRoot, registry: bridge.registry, internalDeviceId: bridge.deviceId, publicUrl });
    routes = registerRoutes(app, {
      store, bridge, packages: {}, execution: {}, oauth: {}, linkUrl: 'wss://center.example.test/v1/link',
      turns: {}, catalog: { status: () => ({ source: 'test' }) }, publicUrl, listReleases, createOperations: openOperations,
    });
    const client = {
      clientId: 'test-client', clientSecret: randomBytes(32).toString('base64url'),
      redirectUris: ['https://mcp-client.example.test/callback'], scopes: ['pibot:center:read'],
    };
    const collabClient = {
      clientId: 'collab-client', clientSecret: randomBytes(32).toString('base64url'),
      redirectUris: ['https://mcp-client.example.test/callback'], scopes: ['pibot:collaboration:write'],
    };
    const { authenticate } = registerMcpOAuth(app, { publicUrl, clients: [client, collabClient], supportedScopes: operationScopes });
    registerMcp(app, { publicUrl, authenticate, operations: routes.operations });
    await app.ready();

    const deviceId = 'test-host';
    const botId = 'working-bot';
    const deviceToken = randomBytes(32).toString('base64url');
    bridge.registry.register({ deviceId, token: deviceToken, displayName: 'Test Host' });
    store.replaceDeviceBots(deviceId, [{ deviceId, botId, name: 'Working Bot' }]);
    const hostHeaders = { authorization: `Bearer ${deviceToken}`, 'x-device-id': deviceId };
    const hostCall = (name, args = {}, fields = {}, headers = hostHeaders) => app.inject({
      method: 'POST', url: '/api/host/operations/call', headers, payload: { botId, name, args, ...fields },
    });
    const botTools = createOperationTools({});
    const botToolNames = new Set(botTools.map(item => item.name));
    assert.equal(botToolNames.has('collaboration_publish_room_message'), false);
    for (const allowed of ['collaboration_withdraw_queued', 'collaboration_steer_queued', 'collaboration_edit_message']) {
      assert.equal(botToolNames.has(allowed), true);
    }
    const botListed = new Set(routes.operations.list({ kind: 'bot', deviceId, botId }).map(item => item.name));
    assert.equal(botListed.has('collaboration_publish_room_message'), false);
    assert.equal(botListed.has('collaboration_withdraw_queued'), true);
    const tool = botTools.find(item => item.name === 'center_set_model_config');
    assert.equal(tool.deferred, true);
    assert.equal(tool.replay, 'unsafe');

    const result = await hostCall(tool.name, { expectedRevision: 0, value: { thinkingLevel: 'high' } });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().global.thinkingLevel, 'high');
    assert.equal((await hostCall('collaboration_publish_room_message', { deviceId, scopeId: 'room-1', text: 'hi' })).statusCode, 403);
    assert.equal((await hostCall('collaboration_withdraw_queued', { deviceId, botId })).statusCode, 403);
    assert.equal((await hostCall(tool.name, { expectedRevision: 0, value: { thinkingLevel: 'low' } })).statusCode, 409);
    assert.equal((await hostCall('center_get_model_config', { path: '/api/oauth/token' })).statusCode, 400);
    assert.equal((await hostCall('center_get_model_config', {}, { botId: 'absent' })).statusCode, 403);
    assert.equal((await hostCall('center_get_model_config', {}, { actor: { kind: 'owner' } })).statusCode, 400);
    const oldAdminToken = (await app.inject({ method: 'POST', url: '/api/oauth/token', headers: hostHeaders, payload: {} })).json().accessToken;
    store.setDeviceOAuthGrantEnabled(deviceId, false);
    assert.equal((await hostCall(tool.name, { expectedRevision: 1, value: { thinkingLevel: 'low' } })).statusCode, 403);

    const beforeLogin = await app.inject({ method: 'GET', url: '/api/session' });
    const login = await app.inject({
      method: 'POST', url: '/api/session',
      headers: { cookie: cookie(beforeLogin), 'x-csrf-token': beforeLogin.json().csrfToken },
      payload: { password },
    });
    assert.equal(login.statusCode, 200, login.body);
    const owner = { cookie: cookie(login) };
    const observed = await app.inject({ method: 'GET', url: '/api/model-config', headers: owner });
    assert.equal(observed.json().global.thinkingLevel, 'high');

    const resource = publicUrl + '/mcp';
    const issueToken = async (targetClient) => {
      const verifier = randomBytes(32).toString('base64url');
      const consent = await app.inject({
        method: 'GET', url: MCP_OAUTH_PATHS.authorize + '?' + form({
          response_type: 'code', client_id: targetClient.clientId, redirect_uri: targetClient.redirectUris[0],
          scope: targetClient.scopes.join(' '), state: 'client-test-state', resource,
          code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
        }), headers: owner,
      });
      assert.equal(consent.statusCode, 200, consent.body);
      const approved = await app.inject({
        method: 'POST', url: MCP_OAUTH_PATHS.authorize, headers: { ...owner, 'content-type': 'application/x-www-form-urlencoded' },
        payload: form({ consent_id: /name="consent_id" value="([^"]+)"/.exec(consent.body)[1],
          csrf_token: /name="csrf_token" value="([^"]+)"/.exec(consent.body)[1], decision: 'approve' }),
      });
      assert.equal(approved.statusCode, 302, approved.body);
      const grant = await app.inject({
        method: 'POST', url: MCP_OAUTH_PATHS.token, headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: form({ grant_type: 'authorization_code', code: new URL(approved.headers.location).searchParams.get('code'),
          code_verifier: verifier, redirect_uri: targetClient.redirectUris[0], client_id: targetClient.clientId,
          client_secret: targetClient.clientSecret, resource }),
      });
      assert.equal(grant.statusCode, 200, grant.body);
      return grant.json().access_token;
    };
    const token = await issueToken(client);
    const collabToken = await issueToken(collabClient);
    const rpc = (method, params = {}, bearer = token) => app.inject({
      method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${bearer}`, accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });

    const list = await rpc('tools/list');
    assert.equal(list.statusCode, 200, list.body);
    assert.ok(list.json().result.tools.some(tool => tool.name === 'center_get_model_config'));
    assert.ok(list.json().result.tools.every(tool => tool.annotations.readOnlyHint));
    const collabTools = new Set((await rpc('tools/list', {}, collabToken)).json().result.tools.map(item => item.name));
    for (const expected of ['collaboration_publish_room_message', 'collaboration_withdraw_queued', 'collaboration_steer_queued', 'collaboration_edit_message']) {
      assert.equal(collabTools.has(expected), true);
    }
    for (const [name, check] of [
      ['center_get_model_config', value => assert.equal(value.global.thinkingLevel, 'high')],
      ['center_list_client_releases', value => assert.deepEqual(value.releases, [])],
    ]) {
      const response = await rpc('tools/call', { name, arguments: {} });
      assert.equal(response.statusCode, 200, response.body);
      const result = response.json().result;
      assert.ok(result && !result.isError, response.body);
      check(result.structuredContent ?? JSON.parse(result.content[0].text));
    }
    const denied = await rpc('tools/call', { name: tool.name, arguments: { expectedRevision: 1, value: { thinkingLevel: 'low' } } });
    assert.ok(denied.json().result?.isError || denied.json().error, denied.body);
    assert.equal(store.getModelConfig().global.thinkingLevel, 'high');
    for (const incompatible of [oldAdminToken, deviceToken]) {
      const response = await rpc('tools/list', {}, incompatible);
      assert.equal(response.statusCode, 401);
      assert.match(response.headers['www-authenticate'], /resource_metadata=/);
    }
    assert.equal((await app.inject({ method: 'GET', url: '/api/model-config', headers: { authorization: `Bearer ${token}` } })).statusCode, 401);
    assert.equal((await hostCall('center_get_model_config', {}, {}, { ...hostHeaders, authorization: `Bearer ${token}` })).statusCode, 401);
  } finally {
    routes?.close();
    await app.close();
    bridge.close();
    store.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('pibot_bot_set_avatar shares the same Center implementation across Owner HTTP, Bot tool, and authorized MCP with strict validation and authorization', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-avatar-operations-'));
  const store = openCenterStore({ dataRoot, encryptionKey: randomBytes(32) });
  const bridge = openHostBridge({ dataRoot, store, relay: { getStatus: () => ({ onlineDeviceIds: [] }) } });
  const app = Fastify();
  let routes;
  try {
    app.setErrorHandler((err, _req, reply) => reply.code(
      ({
        FORBIDDEN: 403,
        INVALID_ARGUMENT: 400,
        VALIDATION_FAILED: 400,
        NOT_FOUND: 404,
        REVISION_CONFLICT: 409,
        UNAUTHENTICATED: 401,
      })[err.code] ?? 500,
    ).send({ error: err.code ?? 'INTERNAL_ERROR' }));

    const password = 'owner-password-for-avatar-test';
    await registerAuth(app, { ownerPasswordHash: hashOwnerPassword(password), sessionKey: randomBytes(32) });
    const { listReleases } = registerClientReleaseRoutes(app, {
      store,
      dataRoot,
      registry: bridge.registry,
      internalDeviceId: bridge.deviceId,
      publicUrl,
    });
    routes = registerRoutes(app, {
      store,
      bridge,
      packages: {},
      execution: {},
      oauth: {},
      linkUrl: 'wss://center.example.test/v1/link',
      turns: {},
      catalog: { status: () => ({ source: 'test' }) },
      publicUrl,
      listReleases,
      createOperations: openOperations,
    });

    const botsWriteClient = {
      clientId: 'bots-write-client',
      clientSecret: randomBytes(32).toString('base64url'),
      redirectUris: ['https://mcp-client.example.test/callback'],
      scopes: ['pibot:bots:read', 'pibot:bots:write'],
    };
    const botsReadOnlyClient = {
      clientId: 'bots-read-only-client',
      clientSecret: randomBytes(32).toString('base64url'),
      redirectUris: ['https://mcp-client.example.test/callback'],
      scopes: ['pibot:bots:read'],
    };
    const { authenticate } = registerMcpOAuth(app, {
      publicUrl,
      clients: [botsWriteClient, botsReadOnlyClient],
      supportedScopes: operationScopes,
    });
    registerMcp(app, { publicUrl, authenticate, operations: routes.operations });
    await app.ready();

    const deviceId = 'avatar-host';
    const botId = 'avatar-bot';
    const deviceToken = randomBytes(32).toString('base64url');
    bridge.registry.register({ deviceId, token: deviceToken, displayName: 'Avatar Host' });
    store.replaceDeviceBots(deviceId, [{ deviceId, botId, name: 'Avatar Bot' }]);

    const hostHeaders = { authorization: `Bearer ${deviceToken}`, 'x-device-id': deviceId };
    const hostCall = (name, args = {}, fields = {}, headers = hostHeaders) => app.inject({
      method: 'POST',
      url: '/api/host/operations/call',
      headers,
      payload: { botId, name, args, ...fields },
    });

    const botTools = createOperationTools({});
    const setAvatarTool = botTools.find((item) => item.name === 'pibot_bot_set_avatar');
    assert.ok(setAvatarTool);
    assert.equal(setAvatarTool.deferred, true);
    assert.equal(setAvatarTool.replay, 'unsafe');

    const legacyAvatar = {
      id: 'jarvis-blue',
      shape: 'blob',
      color: '#2B70F6',
      rotation: 0,
      expressionIndex: 0,
      labelZh: '经典蓝',
      labelEn: 'Classic Blue',
    };

    // Owner session + CSRF token for owner HTTP writes and OAuth consent
    const beforeLogin = await app.inject({ method: 'GET', url: '/api/session' });
    const login = await app.inject({
      method: 'POST',
      url: '/api/session',
      headers: { cookie: cookie(beforeLogin), 'x-csrf-token': beforeLogin.json().csrfToken },
      payload: { password },
    });
    assert.equal(login.statusCode, 200, login.body);
    const loginCookie = cookie(login);
    const afterLogin = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { cookie: loginCookie },
    });
    assert.equal(afterLogin.statusCode, 200, afterLogin.body);
    assert.equal(afterLogin.json().authenticated, true);
    const ownerCookie = afterLogin.headers['set-cookie'] ? cookie(afterLogin) : loginCookie;
    const owner = { cookie: ownerCookie };
    const ownerWrite = { cookie: ownerCookie, 'x-csrf-token': afterLogin.json().csrfToken };

    // 1. Owner HTTP: legacy 7-field write, invalid enum / unknown field rejection (400 VALIDATION_FAILED), and eyeStyle/mouthStyle write
    const ownerLegacy = await app.inject({
      method: 'PUT',
      url: `/api/devices/${deviceId}/bots/${botId}/avatar`,
      headers: ownerWrite,
      payload: { expectedRevision: 0, value: legacyAvatar },
    });
    assert.equal(ownerLegacy.statusCode, 200, ownerLegacy.body);
    assert.equal(ownerLegacy.json().revision, 1);
    assert.deepEqual(ownerLegacy.json().value, legacyAvatar);
    assert.equal('eyeStyle' in ownerLegacy.json().value, false);
    assert.equal('mouthStyle' in ownerLegacy.json().value, false);

    for (const invalidValue of [
      { ...legacyAvatar, eyeStyle: 'laser' },
      { ...legacyAvatar, mouthStyle: 'fangs' },
      { ...legacyAvatar, eyeStyle: 'happy', hatStyle: 'crown' },
    ]) {
      const badOwnerWrite = await app.inject({
        method: 'PUT',
        url: `/api/devices/${deviceId}/bots/${botId}/avatar`,
        headers: ownerWrite,
        payload: { expectedRevision: 1, value: invalidValue },
      });
      assert.equal(badOwnerWrite.statusCode, 400, badOwnerWrite.body);
      assert.equal(badOwnerWrite.json().error, 'VALIDATION_FAILED');
    }

    const ownerStyled = await app.inject({
      method: 'PUT',
      url: `/api/devices/${deviceId}/bots/${botId}/avatar`,
      headers: ownerWrite,
      payload: {
        expectedRevision: 1,
        value: { ...legacyAvatar, eyeStyle: 'happy', mouthStyle: 'smile' },
      },
    });
    assert.equal(ownerStyled.statusCode, 200, ownerStyled.body);
    assert.equal(ownerStyled.json().revision, 2);
    assert.equal(ownerStyled.json().value.eyeStyle, 'happy');
    assert.equal(ownerStyled.json().value.mouthStyle, 'smile');

    const ownerRead1 = await app.inject({
      method: 'GET',
      url: `/api/devices/${deviceId}/bots/${botId}/avatar`,
      headers: owner,
    });
    assert.equal(ownerRead1.statusCode, 200, ownerRead1.body);
    assert.equal(ownerRead1.json().revision, 2);
    assert.equal(ownerRead1.json().value.eyeStyle, 'happy');
    assert.equal(ownerRead1.json().value.mouthStyle, 'smile');

    // 2. Bot built-in tool (/api/host/operations/call): shares the same CAS revision & store
    const botAvatarUpdate = await hostCall('pibot_bot_set_avatar', {
      deviceId,
      botId,
      expectedRevision: 2,
      avatar: {
        ...legacyAvatar,
        id: 'coral-wedge',
        shape: 'wedge',
        color: '#EA403C',
        rotation: 12,
        expressionIndex: 2,
        eyeStyle: 'cyclops',
        mouthStyle: 'tiny',
      },
    });
    assert.equal(botAvatarUpdate.statusCode, 200, botAvatarUpdate.body);
    assert.equal(botAvatarUpdate.json().revision, 3);
    assert.equal(botAvatarUpdate.json().value.shape, 'wedge');
    assert.equal(botAvatarUpdate.json().value.eyeStyle, 'cyclops');
    assert.equal(botAvatarUpdate.json().value.mouthStyle, 'tiny');

    // Owner HTTP immediately observes Bot tool's write
    const ownerRead2 = await app.inject({
      method: 'GET',
      url: `/api/devices/${deviceId}/bots/${botId}/avatar`,
      headers: owner,
    });
    assert.equal(ownerRead2.statusCode, 200, ownerRead2.body);
    assert.equal(ownerRead2.json().revision, 3);
    assert.equal(ownerRead2.json().value.eyeStyle, 'cyclops');
    assert.equal(ownerRead2.json().value.mouthStyle, 'tiny');

    // Bot read operations preserve eyeStyle/mouthStyle
    const botGet = await hostCall('pibot_bot_get', { deviceId, botId });
    assert.equal(botGet.statusCode, 200, botGet.body);
    assert.equal(botGet.json().avatar.revision, 3);
    assert.equal(botGet.json().avatar.value.eyeStyle, 'cyclops');
    assert.equal(botGet.json().avatar.value.mouthStyle, 'tiny');
    assert.equal(botGet.json().bot.avatar.eyeStyle, 'cyclops');
    assert.equal(botGet.json().bot.avatar.mouthStyle, 'tiny');

    const botList = await hostCall('pibot_bots_list', { deviceId });
    assert.equal(botList.statusCode, 200, botList.body);
    assert.equal(botList.json().bots[0].avatar.eyeStyle, 'cyclops');
    assert.equal(botList.json().bots[0].avatar.mouthStyle, 'tiny');

    // Bot CAS conflict, invalid enum, unknown field, and absent Bot rejections
    assert.equal(
      (await hostCall('pibot_bot_set_avatar', { deviceId, botId, expectedRevision: 2, avatar: legacyAvatar })).statusCode,
      409,
    );
    assert.equal(
      (await hostCall('pibot_bot_set_avatar', {
        deviceId,
        botId,
        expectedRevision: 3,
        avatar: { ...legacyAvatar, eyeStyle: 'laser' },
      })).statusCode,
      400,
    );
    assert.equal(
      (await hostCall('pibot_bot_set_avatar', {
        deviceId,
        botId,
        expectedRevision: 3,
        avatar: { ...legacyAvatar, unknownKey: true },
      })).statusCode,
      400,
    );
    assert.equal(
      (await hostCall('pibot_bot_set_avatar', { deviceId, botId, expectedRevision: 3, avatar: legacyAvatar }, { botId: 'absent-bot' })).statusCode,
      403,
    );

    // 3. Authorized Center MCP (/mcp with pibot:bots:write) & read-only MCP (/mcp with pibot:bots:read)
    const resource = publicUrl + '/mcp';
    const issueToken = async (targetClient) => {
      const verifier = randomBytes(32).toString('base64url');
      const consent = await app.inject({
        method: 'GET',
        url: MCP_OAUTH_PATHS.authorize + '?' + form({
          response_type: 'code',
          client_id: targetClient.clientId,
          redirect_uri: targetClient.redirectUris[0],
          scope: targetClient.scopes.join(' '),
          state: 'avatar-mcp-state',
          resource,
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
        }),
        headers: owner,
      });
      assert.equal(consent.statusCode, 200, consent.body);
      const approved = await app.inject({
        method: 'POST',
        url: MCP_OAUTH_PATHS.authorize,
        headers: { ...owner, 'content-type': 'application/x-www-form-urlencoded' },
        payload: form({
          consent_id: /name="consent_id" value="([^"]+)"/.exec(consent.body)[1],
          csrf_token: /name="csrf_token" value="([^"]+)"/.exec(consent.body)[1],
          decision: 'approve',
        }),
      });
      assert.equal(approved.statusCode, 302, approved.body);
      const grant = await app.inject({
        method: 'POST',
        url: MCP_OAUTH_PATHS.token,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: form({
          grant_type: 'authorization_code',
          code: new URL(approved.headers.location).searchParams.get('code'),
          code_verifier: verifier,
          redirect_uri: targetClient.redirectUris[0],
          client_id: targetClient.clientId,
          client_secret: targetClient.clientSecret,
          resource,
        }),
      });
      assert.equal(grant.statusCode, 200, grant.body);
      return grant.json().access_token;
    };

    const botsWriteToken = await issueToken(botsWriteClient);
    const botsReadOnlyToken = await issueToken(botsReadOnlyClient);
    const rpc = (method, params = {}, bearer = botsWriteToken) => app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${bearer}`, accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });
    const parseMcpPayload = (response) => {
      const result = response.json().result;
      assert.ok(result && !result.isError, response.body);
      return result.structuredContent ?? JSON.parse(result.content[0].text);
    };

    const writeToolsList = await rpc('tools/list', {}, botsWriteToken);
    assert.equal(writeToolsList.statusCode, 200, writeToolsList.body);
    const mcpSetAvatarTool = writeToolsList.json().result.tools.find((t) => t.name === 'pibot_bot_set_avatar');
    assert.ok(mcpSetAvatarTool);
    const mcpAvatarObjSchema = mcpSetAvatarTool.inputSchema.properties.avatar.anyOf.find((v) => v.type === 'object');
    assert.ok(mcpAvatarObjSchema.properties.eyeStyle);
    assert.ok(mcpAvatarObjSchema.properties.mouthStyle);

    // Authorized MCP write with eyeStyle & mouthStyle (including newly added minimalist styles)
    const mcpStyledWrite = await rpc('tools/call', {
      name: 'pibot_bot_set_avatar',
      arguments: {
        deviceId,
        botId,
        expectedRevision: 3,
        avatar: {
          ...legacyAvatar,
          id: 'mint-hex',
          shape: 'hex',
          color: '#10B981',
          eyeStyle: 'star',
          mouthStyle: 'shock',
        },
      },
    }, botsWriteToken);
    assert.equal(mcpStyledWrite.statusCode, 200, mcpStyledWrite.body);
    const mcpStyledPayload = parseMcpPayload(mcpStyledWrite);
    assert.equal(mcpStyledPayload.revision, 4);
    assert.equal(mcpStyledPayload.value.shape, 'hex');
    assert.equal(mcpStyledPayload.value.eyeStyle, 'star');
    assert.equal(mcpStyledPayload.value.mouthStyle, 'shock');

    // Read-only MCP token can read eyeStyle/mouthStyle via pibot_bot_get and pibot_bots_list
    const mcpGet = await rpc('tools/call', {
      name: 'pibot_bot_get',
      arguments: { deviceId, botId },
    }, botsReadOnlyToken);
    assert.equal(mcpGet.statusCode, 200, mcpGet.body);
    const mcpGetPayload = parseMcpPayload(mcpGet);
    assert.equal(mcpGetPayload.avatar.revision, 4);
    assert.equal(mcpGetPayload.avatar.value.eyeStyle, 'star');
    assert.equal(mcpGetPayload.avatar.value.mouthStyle, 'shock');
    assert.equal(mcpGetPayload.bot.avatar.eyeStyle, 'star');
    assert.equal(mcpGetPayload.bot.avatar.mouthStyle, 'shock');

    const mcpList = await rpc('tools/call', {
      name: 'pibot_bots_list',
      arguments: { deviceId },
    }, botsReadOnlyToken);
    assert.equal(mcpList.statusCode, 200, mcpList.body);
    const mcpListPayload = parseMcpPayload(mcpList);
    assert.equal(mcpListPayload.bots[0].avatar.eyeStyle, 'star');
    assert.equal(mcpListPayload.bots[0].avatar.mouthStyle, 'shock');

    // Authorized MCP legacy 7-field write preserves clean 7-field object and updates Owner HTTP view
    const mcpLegacyWrite = await rpc('tools/call', {
      name: 'pibot_bot_set_avatar',
      arguments: { deviceId, botId, expectedRevision: 4, avatar: legacyAvatar },
    }, botsWriteToken);
    assert.equal(mcpLegacyWrite.statusCode, 200, mcpLegacyWrite.body);
    const mcpLegacyPayload = parseMcpPayload(mcpLegacyWrite);
    assert.equal(mcpLegacyPayload.revision, 5);
    assert.deepEqual(mcpLegacyPayload.value, legacyAvatar);
    assert.equal('eyeStyle' in mcpLegacyPayload.value, false);
    assert.equal('mouthStyle' in mcpLegacyPayload.value, false);

    const ownerRead3 = await app.inject({
      method: 'GET',
      url: `/api/devices/${deviceId}/bots/${botId}/avatar`,
      headers: owner,
    });
    assert.equal(ownerRead3.statusCode, 200, ownerRead3.body);
    assert.equal(ownerRead3.json().revision, 5);
    assert.deepEqual(ownerRead3.json().value, legacyAvatar);

    // Invalid mouthStyle via authorized MCP is rejected without mutating stored avatar
    const mcpInvalidWrite = await rpc('tools/call', {
      name: 'pibot_bot_set_avatar',
      arguments: {
        deviceId,
        botId,
        expectedRevision: 5,
        avatar: { ...legacyAvatar, mouthStyle: 'fangs' },
      },
    }, botsWriteToken);
    assert.equal(mcpInvalidWrite.statusCode, 200, mcpInvalidWrite.body);
    assert.ok(mcpInvalidWrite.json().result?.isError || mcpInvalidWrite.json().error, mcpInvalidWrite.body);
    assert.equal(store.getBotAvatar(deviceId, botId).revision, 5);

    // 4. Unauthorized rejections
    // 4a. OAuth MCP token with only pibot:bots:read (missing pibot:bots:write) cannot see or call pibot_bot_set_avatar
    const readOnlyTools = (await rpc('tools/list', {}, botsReadOnlyToken)).json().result.tools.map((t) => t.name);
    assert.equal(readOnlyTools.includes('pibot_bot_get'), true);
    assert.equal(readOnlyTools.includes('pibot_bots_list'), true);
    assert.equal(readOnlyTools.includes('pibot_bot_set_avatar'), false);

    const readOnlyDenied = await rpc('tools/call', {
      name: 'pibot_bot_set_avatar',
      arguments: {
        deviceId,
        botId,
        expectedRevision: 5,
        avatar: { ...legacyAvatar, eyeStyle: 'calm', mouthStyle: 'grin' },
      },
    }, botsReadOnlyToken);
    assert.equal(readOnlyDenied.statusCode, 200, readOnlyDenied.body);
    assert.ok(readOnlyDenied.json().result?.isError || readOnlyDenied.json().error, readOnlyDenied.body);
    assert.equal(store.getBotAvatar(deviceId, botId).revision, 5);

    // 4b. Device token (and legacy admin OAuth token) rejected on /mcp with 401 + resource_metadata
    const oldAdminToken = (await app.inject({
      method: 'POST',
      url: '/api/oauth/token',
      headers: hostHeaders,
      payload: {},
    })).json().accessToken;
    for (const incompatible of [deviceToken, oldAdminToken]) {
      const deniedList = await rpc('tools/list', {}, incompatible);
      assert.equal(deniedList.statusCode, 401);
      assert.match(deniedList.headers['www-authenticate'], /resource_metadata=/);
      const deniedCall = await rpc('tools/call', {
        name: 'pibot_bot_set_avatar',
        arguments: { deviceId, botId, expectedRevision: 5, avatar: legacyAvatar },
      }, incompatible);
      assert.equal(deniedCall.statusCode, 401);
      assert.match(deniedCall.headers['www-authenticate'], /resource_metadata=/);
    }
    assert.equal(store.getBotAvatar(deviceId, botId).revision, 5);

    // 4c. Revoked device OAuth grant rejected on /api/host/operations/call with 403
    store.setDeviceOAuthGrantEnabled(deviceId, false);
    const revokedHostCall = await hostCall('pibot_bot_set_avatar', {
      deviceId,
      botId,
      expectedRevision: 5,
      avatar: { ...legacyAvatar, eyeStyle: 'sleepy', mouthStyle: 'flat' },
    });
    assert.equal(revokedHostCall.statusCode, 403, revokedHostCall.body);
    assert.equal(store.getBotAvatar(deviceId, botId).revision, 5);

    // 4d. MCP OAuth token cannot call Owner HTTP or Host operations endpoints directly
    const mcpOnOwner = await app.inject({
      method: 'PUT',
      url: `/api/devices/${deviceId}/bots/${botId}/avatar`,
      headers: { authorization: `Bearer ${botsWriteToken}` },
      payload: { expectedRevision: 5, value: legacyAvatar },
    });
    assert.equal(mcpOnOwner.statusCode, 401);
    const mcpOnHost = await hostCall(
      'pibot_bot_set_avatar',
      { deviceId, botId, expectedRevision: 5, avatar: legacyAvatar },
      {},
      { ...hostHeaders, authorization: `Bearer ${botsWriteToken}` },
    );
    assert.equal(mcpOnHost.statusCode, 401);
  } finally {
    routes?.close();
    await app.close();
    bridge.close();
    store.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
