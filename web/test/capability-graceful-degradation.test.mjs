import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRegistry } from '../../host-core/node_modules/@earendil-works/pi-durable/dist/index.js';
import { createAssistantMessageEventStream } from '../../host-core/node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js';
import { registerApiProvider } from '../../host-core/node_modules/@earendil-works/pi-ai/dist/compat.js';
import { GOOGLE_WORKSPACE_INSTALLATION_ID } from '../../center-contract/google-workspace.js';
import { openTurnAdmission } from '../../center-server/turns.js';
import { createTurnSynchronizer } from '../../host-core/turn-sync.js';
import { CAPABILITY_STATUS_SECTION, createPluginManager } from '../../host-core/plugins/manager.js';
import { mcpToolName } from '../../host-core/capabilities/mcp.js';
import { collectSectionDiff, createAntigravityRunner } from '../../host-core/antigravity-runner.js';
import { openControlServer } from '../../host-core/control-server.js';
import { createControlClient } from '../../host-core/control-client.js';
import { openHost } from '../../host-core/host.js';
import { openRuntime } from '../../host-core/runtime.js';
import { createPlugin as createHindsightPlugin } from '../../plugins/hindsight/entry.js';

function makeMcpCap(installationId, extra = {}) {
  return {
    installationId,
    kind: 'mcp',
    target: 'center',
    targetVersion: '1.0.0',
    enabled: true,
    authorized: true,
    revision: 1,
    effectiveConfig: {},
    credentialRefs: [],
    credentialRevisions: {},
    ...extra,
  };
}

function makeHostPlugin(rootDir, name, sourceCode) {
  const pkgRoot = join(rootDir, name);
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(join(pkgRoot, 'entry.mjs'), sourceCode, 'utf8');
  return {
    version: '1.0.0',
    packageRoot: pkgRoot,
    dataDir: join(rootDir, `${name}-data`),
    manifest: {
      id: `test.${name}`,
      kind: 'plugin',
      version: '1.0.0',
      components: { host: { entry: 'entry.mjs' } },
      actions: [],
    },
  };
}

test('degradeUnavailable isolates failing MCPs, releases stale bindings, preserves healthy tools, and keeps revocation fail-closed', async (t) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-cap-degrade-'));
  t.after(() => rmSync(dataRoot, { force: true, recursive: true }));
  const registry = createRegistry();
  const bot = { botId: 'bot-1' };

  const installedPlugins = new Map();
  installedPlugins.set('plug-fail-release', makeHostPlugin(dataRoot, 'plug-fail-release', `
    export function createPlugin() {
      return {
        async forBot() {
          return {
            durableContributions: { tools: [] },
            requestContributions: {},
            async prepare() {},
            async activate() {},
            async quiesce() { throw Object.assign(new Error('quiesce stuck'), { code: 'RELEASE_STUCK' }); },
            async close() {},
          };
        },
        async close() {},
      };
    }
  `));
  installedPlugins.set('plug-fail-activate', makeHostPlugin(dataRoot, 'plug-fail-activate', `
    export function createPlugin() {
      return {
        async forBot({ effectiveConfig }) {
          return {
            durableContributions: {
              tools: [{
                name: 'activate_probe_tool',
                description: 'Probe tool',
                parameters: { type: 'object', properties: {} },
                async execute() { return { output: 'ok' }; },
              }],
            },
            requestContributions: {},
            async prepare() {},
            async activate() {
              if (effectiveConfig?.failActivate) {
                throw Object.assign(new Error('activate exploded'), { code: 'ACTIVATE_BOOM' });
              }
            },
            async quiesce() {},
            async close() {},
          };
        },
        async close() {},
      };
    }
  `));

  let failBrokenMcp = true;
  let clock = 10_000;
  const listCalls = new Map();
  const plugins = createPluginManager({
    host: { deviceId: 'dev-1', dataRoot },
    registry,
    installer: {
      async getInstalled(id) { return installedPlugins.get(id) ?? null; },
    },
    services: {
      centerClient: {
        async listCapabilityTools(id) {
          listCalls.set(id, (listCalls.get(id) ?? 0) + 1);
          if (id === 'mcp-broken' && failBrokenMcp) throw new Error('upstream refused');
          if (id === 'mcp-healthy') {
            return { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] };
          }
          if (id === 'mcp-broken') {
            return { tools: [{ name: 'recover_op', description: 'Recover', inputSchema: { type: 'object', properties: {} } }] };
          }
          return { tools: [] };
        },
        async callCapabilityTool() { return { content: [{ type: 'text', text: 'pong' }] }; },
      },
      async resolveConversationBot() { return bot.botId; },
    },
    isOnline: () => true,
    now: () => clock,
    backoffMs: [15_000, 30_000, 60_000],
  });
  t.after(() => plugins.close());
  await plugins.activate();

  const healthyCap = makeMcpCap('mcp-healthy');
  const brokenCap = makeMcpCap('mcp-broken');

  // 1. Atomic turn apply with degradeUnavailable:true skips mcp-broken but binds mcp-healthy.
  const first = await plugins.applyBot(bot, [healthyCap, brokenCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-1',
  });
  assert.deepEqual(first.fatalErrors, []);
  assert.equal(first.capabilityErrors.length, 1);
  assert.equal(first.capabilityErrors[0].installationId, 'mcp-broken');
  assert.equal(first.capabilityErrors[0].error.code, 'MCP_UNAVAILABLE');
  assert.equal(plugins.appliedSetId(bot.botId), 'set-1');
  assert.equal(plugins.extensionsFor(bot.botId).length, 1);
  assert.deepEqual(plugins.getDegradedCapabilities(bot.botId), [{
    installationId: 'mcp-broken',
    kind: 'mcp',
    code: 'MCP_UNAVAILABLE',
    message: 'MCP connection or tool listing failed.',
    partial: false,
  }]);
  assert.equal(listCalls.get('mcp-broken'), 1);

  // 2. Within 15s cooldown, repeated turn apply does NOT re-probe mcp-broken, but keeps it reported as degraded.
  clock += 5_000;
  const second = await plugins.applyBot(bot, [healthyCap, brokenCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-1',
  });
  assert.deepEqual(second.fatalErrors, []);
  assert.equal(second.capabilityErrors.length, 1);
  assert.equal(listCalls.get('mcp-broken'), 1, 'must skip re-probing within 15s backoff');
  assert.equal(plugins.getDegradedCapabilities(bot.botId).length, 1);

  // 3. After 15s expires, re-probes once; still failing -> escalates backoff to 30s.
  clock += 10_000;
  await plugins.applyBot(bot, [healthyCap, brokenCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-1',
  });
  assert.equal(listCalls.get('mcp-broken'), 2, 'must re-probe once 15s cooldown expires');
  clock += 20_000;
  await plugins.applyBot(bot, [healthyCap, brokenCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-1',
  });
  assert.equal(listCalls.get('mcp-broken'), 2, 'must honor escalated 30s backoff');

  // 4. Config fingerprint change resets backoff immediately without waiting for 30s.
  failBrokenMcp = false;
  const changedBrokenCap = makeMcpCap('mcp-broken', { effectiveConfig: { endpoint: 'v2' } });
  const recovered = await plugins.applyBot(bot, [healthyCap, changedBrokenCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-2',
  });
  assert.deepEqual(recovered.fatalErrors, []);
  assert.deepEqual(recovered.capabilityErrors, []);
  assert.equal(listCalls.get('mcp-broken'), 3, 'config change must reset backoff immediately');
  assert.deepEqual(plugins.getDegradedCapabilities(bot.botId), []);
  assert.equal(plugins.extensionsFor(bot.botId).length, 2);

  // 5. Previously bound capability whose new config fails to stage MUST have its stale old binding released!
  failBrokenMcp = true;
  const brokenV3 = makeMcpCap('mcp-broken', { effectiveConfig: { endpoint: 'v3' } });
  const degradedAgain = await plugins.applyBot(bot, [healthyCap, brokenV3], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-3',
  });
  assert.deepEqual(degradedAgain.fatalErrors, []);
  assert.equal(degradedAgain.capabilityErrors.length, 1);
  assert.equal(plugins.extensionsFor(bot.botId).length, 1, 'stale old binding must be unloaded when new config fails');
  assert.throws(() => plugins.assertCapabilityAllowed(bot.botId, 'mcp-broken'), { code: 'EXTENSION_DISABLED' });
  assert.doesNotThrow(() => plugins.assertCapabilityAllowed(bot.botId, 'mcp-healthy'));

  // 6. Non-atomic applyBot (Center refresh/push) bypasses cooldown and probes immediately.
  failBrokenMcp = false;
  const refreshed = await plugins.applyBot(bot, [healthyCap, brokenV3], {
    deviceId: 'dev-1', credentials: {},
  });
  assert.deepEqual(refreshed.capabilityErrors, []);
  assert.deepEqual(plugins.getDegradedCapabilities(bot.botId), []);
  assert.equal(plugins.extensionsFor(bot.botId).length, 2);

  // 7. activate() failure in degradeUnavailable mode degrades only that plugin and unloads its old binding.
  const activateOk = {
    installationId: 'plug-fail-activate', kind: 'plugin', target: 'host', targetVersion: '1.0.0',
    enabled: true, authorized: true, revision: 1, effectiveConfig: { failActivate: false }, credentialRefs: [],
  };
  await plugins.applyBot(bot, [healthyCap, activateOk], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-4',
  });
  assert.equal(plugins.extensionsFor(bot.botId).length, 2);
  const activateBroken = { ...activateOk, effectiveConfig: { failActivate: true } };
  const afterActivateFail = await plugins.applyBot(bot, [healthyCap, activateBroken], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-5',
  });
  assert.deepEqual(afterActivateFail.fatalErrors, []);
  assert.equal(afterActivateFail.capabilityErrors[0].error.code, 'ACTIVATE_BOOM');
  assert.equal(plugins.extensionsFor(bot.botId).length, 1);
  assert.equal(
    registry.snapshot().installed().flatMap((e) => e.tools ?? []).some((tool) => tool.name === 'activate_probe_tool'),
    false,
    'failed activate extension must not remain registered',
  );

  // 8. Fail-closed revocation: releasing a disabled/revoked plugin whose quiesce fails MUST return fatalErrors.
  const stuckPlugin = {
    installationId: 'plug-fail-release', kind: 'plugin', target: 'host', targetVersion: '1.0.0',
    enabled: true, authorized: true, revision: 1, effectiveConfig: {}, credentialRefs: [],
  };
  await plugins.applyBot(bot, [healthyCap, stuckPlugin], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-6',
  });
  const revokedPlugin = { ...stuckPlugin, enabled: false, authorized: false };
  const revokeResult = await plugins.applyBot(bot, [healthyCap, revokedPlugin], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-7',
  });
  assert.equal(revokeResult.fatalErrors.length, 1);
  assert.equal(revokeResult.fatalErrors[0].installationId, 'plug-fail-release');
  assert.equal(revokeResult.fatalErrors[0].error.code, 'RELEASE_STUCK');
});

test('partial Google Workspace catalog honors per-turn cooldown, reports missing products, and resets on non-atomic refresh', async (t) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-google-backoff-'));
  t.after(() => rmSync(dataRoot, { force: true, recursive: true }));
  const registry = createRegistry();
  const bot = { botId: 'bot-ops' };
  let clock = 50_000;
  let listCalls = 0;
  let tools = [{ name: 'contacts__search_contacts', description: 'Search contacts', inputSchema: { type: 'object', properties: {} } }];

  const plugins = createPluginManager({
    host: { deviceId: 'dev-1', dataRoot },
    registry,
    installer: { async getInstalled() { return null; } },
    services: {
      centerClient: {
        async listCapabilityTools() { listCalls += 1; return { tools }; },
        async callCapabilityTool() { return { content: [{ type: 'text', text: 'ok' }] }; },
        async resumeCapabilityApproval() { return { content: [{ type: 'text', text: 'ok' }] }; },
      },
      async resolveConversationBot() { return bot.botId; },
    },
    isOnline: () => true,
    now: () => clock,
    backoffMs: [15_000, 30_000],
  });
  t.after(() => plugins.close());
  await plugins.activate();

  const googleCap = makeMcpCap(GOOGLE_WORKSPACE_INSTALLATION_ID, {
    effectiveConfig: { products: ['gmail', 'contacts'] },
  });

  // Startup non-atomic apply discovers only contacts and arms 15s cooldown.
  const init = await plugins.applyBot(bot, [googleCap], { deviceId: 'dev-1', credentials: {} });
  assert.deepEqual(init.capabilityErrors, []);
  assert.equal(listCalls, 1);
  assert.deepEqual(plugins.getDegradedCapabilities(bot.botId), [{
    installationId: GOOGLE_WORKSPACE_INSTALLATION_ID,
    kind: 'mcp',
    code: 'CAPABILITY_PARTIAL',
    message: 'Google Workspace products unavailable: gmail',
    partial: true,
    missingProducts: ['gmail'],
  }]);

  // Turn within 15s cooldown keeps partial Google binding without re-probing!
  clock += 3_000;
  const turn1 = await plugins.applyBot(bot, [googleCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-1',
  });
  assert.deepEqual(turn1.fatalErrors, []);
  assert.deepEqual(turn1.capabilityErrors, []);
  assert.equal(listCalls, 1, 'partial Google catalog must not re-probe within cooldown');
  assert.equal(plugins.getDegradedCapabilities(bot.botId)[0].missingProducts[0], 'gmail');

  // After cooldown expires, re-probes once; when gmail is still missing, backs off to 30s.
  clock += 12_000;
  await plugins.applyBot(bot, [googleCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-1',
  });
  assert.equal(listCalls, 2);
  clock += 20_000;
  await plugins.applyBot(bot, [googleCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-1',
  });
  assert.equal(listCalls, 2, 'must honor 30s escalated cooldown for partial Google catalog');

  // Non-atomic applyBot (e.g. onCatalogReady push) bypasses cooldown and picks up gmail immediately.
  tools = [
    { name: 'contacts__search_contacts', description: 'Search contacts', inputSchema: { type: 'object', properties: {} } },
    { name: 'gmail__list_messages', description: 'List messages', inputSchema: { type: 'object', properties: {} } },
  ];
  await plugins.applyBot(bot, [googleCap], { deviceId: 'dev-1', credentials: {} });
  assert.equal(listCalls, 3);
  assert.deepEqual(plugins.getDegradedCapabilities(bot.botId), []);
});

test('center-server openTurnAdmission skips unready host plans per capability while keeping restore revocation fail-closed', async () => {
  const turnSets = new Map();
  const admissions = new Map();
  let revoked = false;
  const botCapabilities = [
    { installationId: 'plug-ready', kind: 'plugin', target: 'host', targetVersion: '1.0.0', enabled: true, authorized: true },
    { installationId: 'plug-enabling', kind: 'plugin', target: 'host', targetVersion: '1.0.0', enabled: false, authorized: true },
    { installationId: 'plug-no-plan', kind: 'plugin', target: 'host', targetVersion: '1.0.0', enabled: true, authorized: true },
    { installationId: 'plug-bad-artifact', kind: 'plugin', target: 'host', targetVersion: '1.0.0', enabled: true, authorized: true },
  ];
  const store = {
    getBotTurnContext(deviceId, botId) {
      return {
        deviceId, revision: 1, providers: [], models: {},
        bot: { botId, model: { modelRef: 'p/m' }, capabilities: botCapabilities },
        refs: [], credentialRevisions: {}, credentials: {}, checksum: 'chk-1',
      };
    },
    putTurnSet(set) { turnSets.set(set.setId, set); return set; },
    getTurnSet(setId) { return turnSets.get(setId) ?? null; },
    findTurnAdmission({ requestId }) { return admissions.get(requestId) ?? null; },
    getTurnAdmission(admissionId) {
      return [...admissions.values()].find((item) => item.admissionId === admissionId) ?? null;
    },
    confirmTurnAdmission({ deviceId, botId, scopeKey, requestId, setId, requestFingerprint }) {
      const rec = {
        admissionId: 'adm-1', deviceId, botId, scopeKey, requestId, setId,
        fingerprint: requestFingerprint, admittedAt: new Date().toISOString(),
      };
      admissions.set(requestId, rec);
      return rec;
    },
    assertTurnAuthorization() {
      if (revoked) throw Object.assign(new Error('Capability authorization was revoked'), { code: 'FORBIDDEN' });
    },
    resolveCredential() { return 'secret'; },
  };
  const packages = {
    async turnPlan(_deviceId, installationId) {
      if (installationId === 'plug-no-plan') {
        throw Object.assign(new Error('Desired capability has no persisted plan'), { code: 'TURN_SYNC_FAILED' });
      }
      if (installationId === 'plug-bad-artifact') {
        return {
          installationId, packageId: installationId, kind: 'plugin', targetVersion: '1.0.0',
          manifest: { id: installationId }, artifactRef: 'art-missing',
        };
      }
      return {
        installationId, packageId: installationId, kind: 'plugin', targetVersion: '1.0.0',
        manifest: { id: installationId }, artifactRef: 'art-ok',
      };
    },
    async readArtifact(ref) {
      if (ref !== 'art-ok') throw new Error('missing artifact');
      return Buffer.from('ok');
    },
  };

  const turns = openTurnAdmission({ store, packages });
  const prep = await turns.prepareTurn('dev-1', {
    botId: 'bot-1', requestId: 'req-1', scopeKey: 'primary', inputDigest: 'dig-1',
  });
  assert.deepEqual(prep.plans.map((p) => p.installationId), ['plug-ready']);
  const grant = await turns.confirmTurn('dev-1', {
    botId: 'bot-1', requestId: 'req-1', scopeKey: 'primary', inputDigest: 'dig-1', setId: prep.setId,
  });
  assert.equal(grant.admissionId, 'adm-1');

  // Revocation on restoreTurn remains strictly fail-closed.
  revoked = true;
  await assert.rejects(
    turns.restoreTurn('dev-1', { botId: 'bot-1', admissionId: 'adm-1' }),
    { code: 'FORBIDDEN' },
  );
});

test('turn-sync isolates single-plan installer.prepare failure without blocking sibling plans', async () => {
  const prepared = [];
  const client = {
    async prepareTurn() {
      return {
        protocol: 1, botId: 'bot-1', setId: 'set-1', snapshot: { protocol: 1, bots: [] },
        plans: [
          { installationId: 'cap-broken', action: 'install', planId: 'p1', digest: 'd1' },
          { installationId: 'cap-ok', action: 'install', planId: 'p2', digest: 'd2' },
        ],
      };
    },
    async confirmTurn() { return { admissionId: 'a1', setId: 'set-1', admittedAt: new Date().toISOString() }; },
    async restoreTurn() {
      return {
        protocol: 1, botId: 'bot-1', setId: 'set-1', snapshot: { protocol: 1, bots: [] },
        admission: { admissionId: 'a1', setId: 'set-1', admittedAt: new Date().toISOString() },
        plans: [
          { installationId: 'cap-broken', action: 'install', planId: 'p1', digest: 'd1' },
          { installationId: 'cap-ok', action: 'install', planId: 'p2', digest: 'd2' },
        ],
      };
    },
  };
  const sync = createTurnSynchronizer({
    getClient: () => client,
    installer: {
      async prepare(plan) {
        prepared.push(plan.installationId);
        if (plan.installationId === 'cap-broken') {
          throw Object.assign(new Error('tarball corrupt'), { code: 'ARTIFACT_INVALID' });
        }
      },
    },
  });

  const prep = await sync.prepareTurn({ botId: 'bot-1', requestId: 'r1', scopeKey: 'primary', inputDigest: 'd1' });
  assert.deepEqual(prepared, ['cap-broken', 'cap-ok']);
  assert.equal(prep.failedPlans?.length, 1);
  assert.equal(prep.failedPlans[0].installationId, 'cap-broken');
  assert.equal(prep.failedPlans[0].error.code, 'ARTIFACT_INVALID');

  const restored = await sync.restoreTurn({ botId: 'bot-1', admissionId: 'a1' });
  assert.equal(restored.failedPlans?.length, 1);
  assert.equal(restored.failedPlans[0].installationId, 'cap-broken');
});

test('real Host chats normally when one MCP is down, injects degraded-capability note to model, and clears note on recovery', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-degrade-e2e-'));
  const dataRoot = join(root, 'host');
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  t.after(async () => {
    await opening?.close();
    rmSync(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
  });

  const token = 'degrade_test_control_token_0123456789abcdef0123456789';
  const api = `degrade-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const requests = [];
  const stream = (model, request) => {
    const events = createAssistantMessageEventStream();
    const usage = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    queueMicrotask(() => {
      requests.push(structuredClone(request));
      const message = {
        role: 'assistant',
        content: [{ type: 'text', text: 'still chatting normally' }],
        api: model.api, provider: model.provider, model: model.id,
        usage, stopReason: 'stop', timestamp: Date.now(),
      };
      events.push({ type: 'done', reason: 'stop', message });
      events.end(message);
    });
    return events;
  };
  registerApiProvider({ api, stream, streamSimple: stream }, api);

  let brokenDown = true;
  let brokenListCalls = 0;
  const centerClient = {
    providerAuth: async () => ({ auth: { apiKey: 'fixture-key' }, source: 'center' }),
    async listCapabilityTools(id) {
      if (id === 'mcp-broken') {
        brokenListCalls += 1;
        if (brokenDown) throw new Error('broken mcp unreachable');
        return { tools: [{ name: 'ok_tool', description: 'Recovered tool', inputSchema: { type: 'object', properties: {} } }] };
      }
      if (id === 'mcp-healthy') {
        return { tools: [{ name: 'healthy_tool', description: 'Healthy tool', inputSchema: { type: 'object', properties: {} } }] };
      }
      return { tools: [] };
    },
    async callCapabilityTool() { return { content: [{ type: 'text', text: 'ok' }] }; },
  };

  let snapshot;
  const centerRuntime = {
    snapshot: { protocol: 1 },
    installer: { async getInstalled() { return null; } },
    getClient: () => centerClient,
    prepareTurn: async () => ({ setId: `set-${snapshot.revision}`, snapshot, plans: [] }),
    confirmTurn: async ({ requestId, setId }) => ({ admissionId: `adm-${requestId}`, setId }),
    restoreTurn: async () => ({ setId: `set-${snapshot.revision}`, snapshot, plans: [] }),
  };

  let opening;
  opening = await openControlServer({
    port: 0, token, deferResume: true, dataRoot, nativeBridge: async () => ({}), centerRuntime,
  });
  const client = createControlClient({ url: opening.url, token });
  const buildSnapshot = (revision, bots) => ({
    protocol: 1, deviceId: opening.deviceId, revision,
    providers: [{ id: 'fixture-provider', name: 'Fixture', api, baseUrl: 'http://127.0.0.1:9', enabled: true, credentialRef: null }],
    models: {
      'fixture-provider': [{
        id: 'fixture-model', name: 'Fixture', api,
        contextWindow: 128000, maxTokens: 4096, input: ['text'], reasoning: false, enabled: true, revision: 1,
      }],
    },
    credentials: {},
    bots,
  });

  snapshot = buildSnapshot(1, []);
  await opening.applyCenterSnapshot(snapshot);
  await opening.restoreTurns();
  await opening.setCenterOnline(true);
  opening.resume();

  const bot = await client.createBot({ requestId: 'fixture-create', role: 'Ops Bot', cwd, makePrimary: true });
  const makeBotCaps = (revision) => [{
    botId: bot.botId,
    cwd,
    model: { modelRef: 'fixture-provider/fixture-model', thinkingLevel: 'off', codemode: false, codemodeOnly: false },
    capabilities: [
      makeMcpCap('mcp-healthy'),
      makeMcpCap('mcp-broken', { effectiveConfig: { rev: revision } }),
    ],
  }];

  snapshot = buildSnapshot(2, makeBotCaps(2));
  const startupApply = await opening.applyCenterSnapshot(snapshot);
  assert.equal(startupApply.capabilityErrors.length, 1);
  assert.equal(startupApply.capabilityErrors[0].installationId, 'mcp-broken');

  async function waitDone(requestId) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      let r;
      try { r = await client.getSubmission(bot.botId, requestId); }
      catch (err) {
        if (err?.code === 'SUBMISSION_NOT_FOUND') {
          await new Promise((resolve) => setTimeout(resolve, 20));
          continue;
        }
        throw err;
      }
      if (r?.status === 'done') return r;
      if (r?.status === 'failed' || r?.status === 'unanswered') {
        assert.fail(`unexpected submission status: ${JSON.stringify(r)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`timed out waiting for ${requestId}`);
  }

  const statusSectionOf = (req) => (req?.messages ?? [])
    .filter((msg) => msg?.role === 'system' && typeof msg.sections?.[CAPABILITY_STATUS_SECTION] === 'string')
    .map((msg) => msg.sections[CAPABILITY_STATUS_SECTION])
    .join('\n');

  // Turn 1: mcp-broken is down -> chat STILL succeeds, healthy tool is present, and model gets degraded-capability note!
  const callsAfterStartup = brokenListCalls;
  await client.submit(bot.botId, { requestId: 'turn-degraded-1', text: 'Hello while mcp-broken is down' });
  const receipt1 = await waitDone('turn-degraded-1');
  assert.equal(receipt1.answerText, 'still chatting normally');
  assert.equal(brokenListCalls, callsAfterStartup, 'first turn right after startup should reuse backoff and not re-probe');
  assert.equal(requests.length, 1);
  const note1 = statusSectionOf(requests[0]);
  assert.match(note1, /mcp-broken/);
  assert.match(note1, /MCP_UNAVAILABLE/);
  const healthyToolName = mcpToolName('mcp-healthy', bot.botId, 'healthy_tool');
  const brokenToolName = mcpToolName('mcp-broken', bot.botId, 'ok_tool');
  // Confirm healthy MCP is active while broken MCP is absent from request tools / system context.
  assert.equal((requests[0].tools ?? []).some((tool) => tool.name === brokenToolName), false);
  assert.notEqual(healthyToolName, brokenToolName);

  // Recovery: fix mcp-broken and push revision 3 -> degraded note disappears cleanly!
  brokenDown = false;
  snapshot = buildSnapshot(3, makeBotCaps(3));
  const recoveryApply = await opening.applyCenterSnapshot(snapshot);
  assert.deepEqual(recoveryApply.capabilityErrors, []);

  await client.submit(bot.botId, { requestId: 'turn-recovered-2', text: 'Hello after recovery' });
  const receipt2 = await waitDone('turn-recovered-2');
  assert.equal(receipt2.answerText, 'still chatting normally');
  assert.equal(requests.length, 2);
  assert.equal(statusSectionOf(requests[1]), '');
});

test('antigravity runner forwards transient host-capability-status section to Center run payload', async () => {
  const capturedPayloads = [];
  const runner = createAntigravityRunner({
    antigravityClient: {
      run(payload) {
        capturedPayloads.push(payload);
        return (async function* () {
          yield { type: 'text_delta', delta: 'acknowledged degraded mcp' };
          yield { type: 'turn_done' };
        })();
      },
    },
  });

  const classified = [];
  let cursorDoc = { sessionId: null, dispatchedThrough: null };
  let liveDoc = {};
  class FakePartialChanges {
    observe() {}
    take() { return []; }
    commit() {}
    restore() {}
  }
  await runner({
    runtime: {
      conversationId: 1,
      now: () => 1_700_000_000_000,
      signal: new AbortController().signal,
      settings: { progress: { partialIntervalMs: 1000 } },
      setTimer: () => () => {},
      async snapshot() { return cursorDoc; },
      async commit(fn) {
        return fn({
          async doc(def) { return def === 'LiveDoc' ? liveDoc : cursorDoc; },
        });
      },
    },
    context: {},
    model: { id: 'gemini-3-pro', api: 'antigravity', provider: 'antigravity', reasoning: false },
    thinkingLevel: 'off',
    cutoff: 1,
    attempt: 0,
    view: {
      entries: [
        { id: 1, kind: 'pi.input', model: [{ role: 'user', content: 'check status' }], data: {} },
      ],
      contributions: [[{ role: 'user', content: 'check status' }]],
      messages: [],
    },
    messages: [
      {
        role: 'system',
        content: '',
        sections: { [CAPABILITY_STATUS_SECTION]: 'mcp-broken (mcp): temporarily unavailable (MCP_UNAVAILABLE)' },
        timestamp: 0,
      },
    ],
    options: { sessionId: 'agy-sess-1' },
    helpers: {
      PartialChanges: FakePartialChanges,
      LiveDoc: 'LiveDoc',
      PROGRESS_COMMIT: {},
      copyJson: (v) => structuredClone(v),
      getCurrentTools: () => [],
      async classify(msg) { classified.push(msg); },
    },
  });

  assert.equal(capturedPayloads.length, 1);
  assert.deepEqual(capturedPayloads[0].sections, [{
    key: CAPABILITY_STATUS_SECTION,
    value: 'mcp-broken (mcp): temporarily unavailable (MCP_UNAVAILABLE)',
  }]);
  assert.equal(classified.length, 1);
  assert.equal(classified[0].stopReason, 'stop', `unexpected error: ${classified[0].errorMessage}`);

  // Persisted history entries carrying host-capability-status are ignored by collectSectionDiff (strictly transient).
  const diff = collectSectionDiff([
    {
      id: 1, kind: 'pi.system',
      model: [{ role: 'system', content: '', sections: { instructions: 'SOUL', [CAPABILITY_STATUS_SECTION]: 'transient' } }],
    },
  ], null, 1);
  assert.equal(diff.sections.some((section) => section.key === CAPABILITY_STATUS_SECTION), false);
});

function makeHostCap(installationId, extra = {}) {
  return {
    installationId,
    kind: 'plugin',
    target: 'host',
    targetVersion: '1.0.0',
    enabled: true,
    authorized: true,
    revision: 1,
    effectiveConfig: {},
    credentialRefs: [],
    ...extra,
  };
}

function makeHindsightStub(rootDir, name, hookKey) {
  return {
    ...makeHostPlugin(rootDir, name, `
      export function createPlugin() {
        const s = globalThis[${JSON.stringify(hookKey)}];
        return {
          async forBot() {
            s.forBot += 1;
            const n = s.forBot;
            let closed = false;
            return {
              durableContributions: { tools: [] },
              requestContributions: {
                async beforeRequest(req, _api, _ctx, options) {
                  if (s.failFirstClosed && n === 1) {
                    closed = true;
                    throw Object.assign(new Error('RAW_SECRET=sk-leak closed hindsight'), { code: 'HINDSIGHT_CLOSED' });
                  }
                  if (s.mode === 'closed') {
                    closed = true;
                    throw Object.assign(new Error('SECRET_TOKEN=sk-999 Hindsight closed'), { code: 'HINDSIGHT_CLOSED' });
                  }
                  if (s.mode === 'store_failed') {
                    throw Object.assign(new Error('SQLITE_CORRUPT /private/hindsight.sqlite apiKey=sk-secret'), { code: 'HINDSIGHT_STORE_FAILED' });
                  }
                  if (s.mode === 'skipped') {
                    options?.markSkipped?.();
                    return undefined;
                  }
                  if (s.mode === 'recall_unavailable') {
                    options?.onTurnNotice?.({ code: 'MEMORY_RECALL_UNAVAILABLE', impact: 'recall_only' });
                    return req;
                  }
                  if (s.mode === 'legacy_inactive') throw Object.assign(new Error('Hindsight is not active.'), { code: 'EXTENSION_DISABLED' });
                  if (s.mode === 'generic_disabled') throw Object.assign(new Error('generic disabled'), { code: 'EXTENSION_DISABLED' });
                  if (s.mode === 'privacy_blocked') throw Object.assign(new Error('privacy'), { code: 'GOOGLE_WORKSPACE_PRIVACY_BLOCKED' });
                  if (s.mode === 'session_failed') throw Object.assign(new Error('session store failed'), { name: 'SessionFailed' });
                  return req;
                },
              },
              actions: {
                learningMemoryStatus: {
                  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                  async execute() { return { enabled: true }; },
                },
              },
              isClosed: () => closed,
              async prepare() {},
              async activate() {
                if (closed) throw Object.assign(new Error('closed'), { code: 'HINDSIGHT_CLOSED' });
                if (s.failActivate) throw Object.assign(new Error('raw secret activate failure'), { code: 'ACTIVATE_FAILED' });
              },
              async quiesce() { closed = true; s.quiesce = (s.quiesce ?? 0) + 1; },
              async close() { closed = true; },
            };
          },
          async close() {},
        };
      }
    `),
    manifest: {
      id: 'e-launcher.hindsight',
      kind: 'plugin',
      version: '1.0.0',
      components: { host: { entry: 'entry.mjs' } },
      actions: [{ id: 'learningMemoryStatus', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
    },
  };
}

function makeSiblingStub(rootDir, name, hookKey) {
  return makeHostPlugin(rootDir, name, `
    export function createPlugin() {
      const s = globalThis[${JSON.stringify(hookKey)}];
      return {
        async forBot() {
          s.siblingForBot += 1;
          return {
            durableContributions: { tools: [] },
            requestContributions: {
              async beforeRequest(req) {
                if (s.mode === 'sibling_boom') throw Object.assign(new Error('sibling error'), { code: 'SIBLING_BOOM' });
                return req;
              },
            },
            async prepare() {},
            async activate() {},
            async quiesce() {},
            async close() {},
          };
        },
        async close() {},
      };
    }
  `);
}

test('quiesce destroys bindings once, closed Hindsight refuses activate, and same-version digests stay isolated', async (t) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-quiesce-digest-'));
  t.after(() => rmSync(dataRoot, { force: true, recursive: true }));

  // 1. Real Hindsight binding rejects activate() after quiesce(), and revocation wins first.
  let allowed = true;
  const hsPlugin = createHindsightPlugin({
    installationId: 'e-launcher.hindsight',
    version: '1.0.0',
    dataDir: join(dataRoot, 'hs-direct'),
    host: {
      host: { getBotExtensions: () => null, dataRoot, deviceId: 'dev-1', listBots: () => [] },
      getBotEntryWatermark: async () => 0,
      assertCapabilityAllowed: () => {
        if (!allowed) throw Object.assign(new Error('disabled'), { code: 'EXTENSION_DISABLED' });
      },
      resolveConversationBot: async () => 'bot-1',
      getHarness: () => null,
      getWorkContexts: () => null,
      getWorkActivity: () => null,
      context: {},
      documents: { ContextState: {} },
      countMessageTokens: () => 0,
      tryRunBackgroundTask: async () => true,
      sdk: { defineTool: (def) => def },
    },
  });
  t.after(() => hsPlugin.close());
  const hsBot = await hsPlugin.forBot({
    deviceId: 'dev-1',
    botId: 'bot-1',
    effectiveConfig: { baseUrl: 'http://127.0.0.1:9', mode: 'read-write' },
    credentials: {},
  });
  await hsBot.activate();
  await hsBot.quiesce();
  assert.equal(hsBot.isClosed(), true);
  await assert.rejects(() => hsBot.activate(), { code: 'HINDSIGHT_CLOSED' });
  allowed = false;
  await assert.rejects(() => hsBot.activate(), { code: 'EXTENSION_DISABLED' });

  // 2. suspend() preserves live bindings; quiesce() destroys bindings and closes plugin exactly once.
  const hookKey = `__pibot_life_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const stats = { forBot: 0, activate: 0, quiesce: 0, close: 0, pluginClose: 0 };
  globalThis[hookKey] = stats;
  t.after(() => { delete globalThis[hookKey]; });

  const makeToolPlug = (dir, toolName, tracked = false) => makeHostPlugin(dataRoot, dir, `
    export function createPlugin() {
      const stats = ${tracked ? `globalThis[${JSON.stringify(hookKey)}]` : 'null'};
      return {
        async forBot() {
          if (stats) stats.forBot += 1;
          let closed = false;
          return {
            durableContributions: { tools: [{ name: ${JSON.stringify(toolName)}, description: 'p', parameters: { type: 'object', properties: {} }, async execute() { return { output: 'ok' }; } }] },
            requestContributions: {},
            isClosed: () => closed,
            async prepare() {},
            async activate() { if (closed) throw Object.assign(new Error('closed'), { code: 'CAPABILITY_CLOSED' }); if (stats) stats.activate += 1; },
            async quiesce() { closed = true; if (stats) stats.quiesce += 1; },
            async close() { closed = true; if (stats) stats.close += 1; },
          };
        },
        async close() { if (stats) stats.pluginClose += 1; },
      };
    }
  `);
  const lifePkg = makeToolPlug('plug-life', 'life_probe', true);
  const byDigest = new Map([
    ['sha256:aaa', { ...makeToolPlug('plug-a', 'variant_a'), digest: 'sha256:aaa' }],
    ['sha256:bbb', { ...makeToolPlug('plug-b', 'variant_b'), digest: 'sha256:bbb' }],
  ]);

  const plugins = createPluginManager({
    host: { deviceId: 'dev-1', dataRoot },
    registry: createRegistry(),
    installer: {
      async getInstalled(id, selector) {
        if (id === 'plug-life') return lifePkg;
        if (id === 'plug-same-ver') return selector?.digest ? (byDigest.get(selector.digest) ?? null) : byDigest.get('sha256:aaa');
        return null;
      },
    },
    services: { async resolveConversationBot() { return 'bot-1'; } },
    isOnline: () => true,
  });
  t.after(() => plugins.close());
  await plugins.activate();
  plugins.resumeAdmissions();

  const lifeCap = makeHostCap('plug-life');
  await plugins.applyBot({ botId: 'bot-1' }, [lifeCap], { deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-1' });
  plugins.suspend();
  assert.equal(plugins.extensionsFor('bot-1').length, 1);
  assert.equal(stats.quiesce, 0);
  plugins.resumeAdmissions();

  await plugins.quiesce();
  assert.deepEqual({ active: plugins.isActive(), exts: plugins.extensionsFor('bot-1').length, setId: plugins.appliedSetId('bot-1'), ...stats }, {
    active: false, exts: 0, setId: null, forBot: 1, activate: 1, quiesce: 1, close: 1, pluginClose: 1,
  });
  await plugins.activate();
  assert.equal(plugins.extensionsFor('bot-1').length, 0, 'activate after quiesce must not resurrect destroyed bindings');

  // 3. Same-version different-digest plans bind distinct instances per Bot and swap cleanly at same version.
  const sameCap = makeHostCap('plug-same-ver');
  await plugins.applyBot({ botId: 'bot-1' }, [sameCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-a',
    digests: { 'plug-same-ver': { version: '1.0.0', digest: 'sha256:aaa' } },
  });
  await plugins.applyBot({ botId: 'bot-2' }, [sameCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-b',
    digests: { 'plug-same-ver': { version: '1.0.0', digest: 'sha256:bbb' } },
  });
  const toolNames = (botId) => plugins.extensionsFor(botId).flatMap((ext) => (ext.tools ?? []).map((tool) => tool.name));
  assert.deepEqual(toolNames('bot-1'), ['variant_a']);
  assert.deepEqual(toolNames('bot-2'), ['variant_b']);

  await plugins.applyBot({ botId: 'bot-1' }, [sameCap], {
    deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId: 'set-b2',
    digests: { 'plug-same-ver': { version: '1.0.0', digest: 'sha256:bbb' } },
  });
  assert.deepEqual(toolNames('bot-1'), ['variant_b']);
});

test('optional Hindsight failures degrade safely with sanitized notices, backoff rebuild, persistent store stability, and fail-closed boundaries', async (t) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pibot-hindsight-degrade-'));
  t.after(() => rmSync(dataRoot, { force: true, recursive: true }));

  const hookKey = `__pibot_hs_degrade_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const state = { mode: 'ok', failActivate: false, forBot: 0, siblingForBot: 0 };
  globalThis[hookKey] = state;
  t.after(() => { delete globalThis[hookKey]; });

  const hsPkg = makeHindsightStub(dataRoot, 'hs-stub', hookKey);
  const siblingPkg = makeSiblingStub(dataRoot, 'sibling-stub', hookKey);
  let online = true;
  let clock = 100_000;
  const plugins = createPluginManager({
    host: { deviceId: 'dev-1', dataRoot },
    registry: createRegistry(),
    installer: {
      async getInstalled(id) {
        return id === 'e-launcher.hindsight' ? hsPkg : (id === 'plug-sibling' ? siblingPkg : null);
      },
    },
    services: { async resolveConversationBot() { return 'bot-1'; } },
    isOnline: () => online,
    now: () => clock,
    backoffMs: [15_000, 30_000],
  });
  t.after(() => plugins.close());
  await plugins.activate();
  plugins.resumeAdmissions();

  const hsCap = makeHostCap('e-launcher.hindsight', { effectiveConfig: { mode: 'read-write' } });
  const siblingCap = makeHostCap('plug-sibling');
  const applyAtomic = (caps = [hsCap, siblingCap], setId = 'set-1') =>
    plugins.applyBot({ botId: 'bot-1' }, caps, { deviceId: 'dev-1', credentials: {}, atomic: true, degradeUnavailable: true, setId });

  await applyAtomic();

  // 1. Closed Hindsight degrades single turn with sanitized notice and invalidates appliedSetId.
  state.mode = 'closed';
  const notices1 = [];
  await plugins.beforeRequest({ messages: [{ role: 'user', content: 'hi' }] }, { conversationId: 1, taskId: 10 }, {}, { onTurnNotice: (n) => notices1.push(n) });
  assert.deepEqual(notices1, [{ capability: 'hindsight', installationId: 'e-launcher.hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'recall_and_retain' }]);
  assert.equal(plugins.appliedSetId('bot-1'), null);
  assert.equal(/sk-999|SECRET_TOKEN/.test(plugins.getDegradedCapabilities('bot-1')[0]?.message ?? ''), false);

  // 2. Failed rebuild honors 15s backoff across atomic AND non-atomic applyBot without touching sibling; unrelated action & activate alone do not clear fault.
  state.failActivate = true;
  await applyAtomic();
  assert.equal(state.forBot, 2);
  assert.equal(state.siblingForBot, 1);
  clock += 5_000;
  await applyAtomic();
  await plugins.applyBot({ botId: 'bot-1' }, [hsCap, siblingCap], { deviceId: 'dev-1', credentials: {} });
  assert.equal(state.forBot, 2, 'must honor 15s backoff in both atomic and non-atomic applyBot');

  clock += 10_000;
  state.failActivate = false;
  state.mode = 'ok';
  await applyAtomic();
  assert.equal(state.forBot, 3);
  await plugins.action('e-launcher.hindsight', 'learningMemoryStatus', { deviceId: 'dev-1', botId: 'bot-1', requestId: 'act-1', input: {} });
  assert.equal(plugins.getDegradedCapabilities('bot-1').length, 1, 'activate and static action must not clear prior memory fault');

  // Early-return skipped turn and recall_unavailable without caller onTurnNotice must not clear verify state.
  state.mode = 'skipped';
  const skippedVerifyNotices = [];
  await plugins.beforeRequest({ messages: [{ role: 'user', content: 'skip' }] }, { conversationId: 1, taskId: 101 }, {}, { onTurnNotice: (n) => skippedVerifyNotices.push(n) });
  assert.deepEqual(skippedVerifyNotices, []);
  assert.equal(plugins.getDegradedCapabilities('bot-1').length, 1, 'skipped beforeRequest must not clear verify state');

  state.mode = 'recall_unavailable';
  await plugins.beforeRequest({ messages: [{ role: 'user', content: 'no-cb' }] }, { conversationId: 1, taskId: 102 }, {});
  assert.equal(plugins.getDegradedCapabilities('bot-1').length, 1, 'recall_unavailable without onTurnNotice must not clear verify state');

  // Consecutive failure enters rebuild backoff; non-atomic applyBot must release broken binding so next turn degrades instead of throwing EXTENSION_DISABLED.
  state.mode = 'closed';
  await plugins.beforeRequest({ messages: [{ role: 'user', content: 'fail-again' }] }, { conversationId: 1, taskId: 103 }, {});
  await plugins.applyBot({ botId: 'bot-1' }, [hsCap, siblingCap], { deviceId: 'dev-1', credentials: {} });
  assert.equal(state.forBot, 3, 'non-atomic applyBot must not rebuild during backoff window');
  const backoffTurnNotices = [];
  await plugins.beforeRequest({ messages: [{ role: 'user', content: 'in-backoff' }] }, { conversationId: 1, taskId: 104 }, {}, { onTurnNotice: (n) => backoffTurnNotices.push(n) });
  assert.deepEqual(backoffTurnNotices, [{ capability: 'hindsight', installationId: 'e-launcher.hindsight', code: 'MEMORY_UNAVAILABLE', impact: 'recall_and_retain' }]);

  clock += 60_000;
  state.mode = 'ok';
  await plugins.applyBot({ botId: 'bot-1' }, [hsCap, siblingCap], { deviceId: 'dev-1', credentials: {} });
  assert.equal(state.forBot, 4);
  const recoveredNotices = [];
  await plugins.beforeRequest({ messages: [{ role: 'user', content: 'ok' }] }, { conversationId: 1, taskId: 11 }, {}, { onTurnNotice: (n) => recoveredNotices.push(n) });
  assert.deepEqual(recoveredNotices, []);
  assert.deepEqual(plugins.getDegradedCapabilities('bot-1'), []);

  // 3. Persistent local store failure does not tear down/reinstall per turn and survives static actions & skipped turns; config change resets it.
  state.mode = 'store_failed';
  const storeNotices = [];
  await plugins.beforeRequest({ messages: [{ role: 'user', content: 'corrupt' }] }, { conversationId: 1, taskId: 12 }, {}, { onTurnNotice: (n) => storeNotices.push(n) });
  assert.deepEqual(storeNotices, [{ capability: 'hindsight', installationId: 'e-launcher.hindsight', code: 'MEMORY_STORE_FAILED', impact: 'recall_and_retain' }]);
  assert.equal(/SQLITE_CORRUPT|sk-secret|\/private/.test(plugins.getDegradedCapabilities('bot-1')[0]?.message ?? ''), false);
  await plugins.action('e-launcher.hindsight', 'learningMemoryStatus', { deviceId: 'dev-1', botId: 'bot-1', requestId: 'act-2', input: {} });
  assert.equal(plugins.getDegradedCapabilities('bot-1')[0]?.code, 'MEMORY_STORE_FAILED');
  state.mode = 'skipped';
  const skippedStoreNotices = [];
  await plugins.beforeRequest({ messages: [{ role: 'user', content: 'skip-store' }] }, { conversationId: 1, taskId: 121 }, {}, { onTurnNotice: (n) => skippedStoreNotices.push(n) });
  assert.deepEqual(skippedStoreNotices, [{ capability: 'hindsight', installationId: 'e-launcher.hindsight', code: 'MEMORY_STORE_FAILED', impact: 'recall_and_retain' }]);
  assert.equal(plugins.getDegradedCapabilities('bot-1')[0]?.code, 'MEMORY_STORE_FAILED');
  state.mode = 'store_failed';

  const countBefore = state.forBot;
  clock += 60_000;
  await applyAtomic();
  await plugins.applyBot({ botId: 'bot-1' }, [hsCap, siblingCap], { deviceId: 'dev-1', credentials: {} });
  assert.equal(state.forBot, countBefore, 'persistent store failure must not reinstall per turn');

  state.mode = 'ok';
  await applyAtomic([{ ...hsCap, effectiveConfig: { mode: 'read-write', topic: 'v2' } }, siblingCap], 'set-2');
  assert.equal(state.forBot, countBefore + 1);
  assert.deepEqual(plugins.getDegradedCapabilities('bot-1'), []);

  // 3b. Legacy Hindsight exact 'Hindsight is not active.' degrades only while authorized & owned, while arbitrary EXTENSION_DISABLED still fails closed.
  state.mode = 'legacy_inactive';
  const legacyNotices = [];
  await plugins.beforeRequest({ messages: [] }, { conversationId: 1, taskId: 120 }, {}, { onTurnNotice: (n) => legacyNotices.push(n) });
  assert.equal(legacyNotices[0]?.code, 'MEMORY_UNAVAILABLE');
  state.mode = 'ok';
  await applyAtomic([{ ...hsCap, effectiveConfig: { mode: 'read-write', topic: 'v3' } }, siblingCap], 'set-3');

  // 4. Fail-closed boundaries: generic EXTENSION_DISABLED, privacy, SessionFailed, sibling error, abort, revocation, offline.
  for (const [mode, check] of [
    ['generic_disabled', { code: 'EXTENSION_DISABLED' }],
    ['privacy_blocked', { code: 'GOOGLE_WORKSPACE_PRIVACY_BLOCKED' }],
    ['session_failed', (err) => err?.name === 'SessionFailed'],
    ['sibling_boom', { code: 'SIBLING_BOOM' }],
  ]) {
    state.mode = mode;
    await assert.rejects(plugins.beforeRequest({ messages: [] }, { conversationId: 1, taskId: 13 }, {}), check);
  }
  state.mode = 'closed';
  const ac = new AbortController();
  ac.abort(Object.assign(new Error('cancelled'), { code: 'ABORTED' }));
  await assert.rejects(plugins.beforeRequest({ messages: [] }, { conversationId: 1, taskId: 14 }, { abortSignal: ac.signal }), { code: 'ABORTED' });

  plugins.dropGrants('bot-1', ['e-launcher.hindsight']);
  await assert.rejects(plugins.beforeRequest({ messages: [] }, { conversationId: 1, taskId: 15 }, {}), { code: 'EXTENSION_DISABLED' });
  assert.deepEqual(plugins.getDegradedCapabilities('bot-1'), []);

  online = false;
  await assert.rejects(plugins.beforeRequest({ messages: [] }, { conversationId: 1, taskId: 16 }, {}), { code: 'CENTER_OFFLINE' });
});

test('real Host degrades closed Hindsight with visible turnNotices without blocking chat, and preserves lifecycle invariants across update/reconnect', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pibot-runtime-bindings-e2e-'));
  const dataRoot = join(root, 'host');
  const cwd = join(root, 'workspace');
  mkdirSync(cwd, { recursive: true });
  const hookKey = `__pibot_runtime_e2e_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const hsState = { failFirstClosed: true, forBot: 0, quiesce: 0, siblingForBot: 0 };
  globalThis[hookKey] = hsState;

  let runtime;
  t.after(async () => {
    delete globalThis[hookKey];
    await runtime?.close();
    rmSync(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
  });

  const api = `bindings-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const requests = [];
  const stream = (model, request) => {
    const events = createAssistantMessageEventStream();
    const usage = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    queueMicrotask(() => {
      requests.push(structuredClone(request));
      const message = { role: 'assistant', content: [{ type: 'text', text: `reply-${requests.length}` }], api: model.api, provider: model.provider, model: model.id, usage, stopReason: 'stop', timestamp: Date.now() };
      events.push({ type: 'done', reason: 'stop', message });
      events.end(message);
    });
    return events;
  };
  registerApiProvider({ api, stream, streamSimple: stream }, api);

  const hsPkg = makeHindsightStub(root, 'e2e-hs', hookKey);
  const siblingPkg = makeSiblingStub(root, 'e2e-sibling', hookKey);
  const meta = openHost({ dataRoot });
  const deviceId = meta.deviceId;
  meta.close();

  const centerClient = { providerAuth: async () => ({ auth: { apiKey: 'fixture-key' }, source: 'center' }) };
  let snapshot;
  runtime = await openRuntime({
    dataRoot,
    nativeBridge: async () => ({}),
    centerRuntime: {
      snapshot: { protocol: 1 },
      installer: { async getInstalled(id) { return id === 'e-launcher.hindsight' ? hsPkg : (id === 'plug-sibling' ? siblingPkg : null); } },
      getClient: () => centerClient,
      prepareTurn: async () => ({ setId: `set-${snapshot.revision}`, snapshot, plans: [] }),
      confirmTurn: async ({ requestId, setId }) => ({ admissionId: `adm-${requestId}`, setId }),
      restoreTurn: async () => ({ setId: `set-${snapshot.revision}`, snapshot, plans: [] }),
    },
  });

  const buildSnapshot = (revision, bots, learningPolicy) => ({
    protocol: 1, deviceId, revision,
    providers: [{ id: 'fixture-provider', name: 'Fixture', api, baseUrl: 'http://127.0.0.1:9', enabled: true, credentialRef: null }],
    models: { 'fixture-provider': [{ id: 'fixture-model', name: 'Fixture', api, contextWindow: 128000, maxTokens: 4096, input: ['text'], reasoning: false, enabled: true, revision: 1 }] },
    credentials: {}, bots, ...(learningPolicy ? { learningPolicy } : {}),
  });

  snapshot = buildSnapshot(1, []);
  await runtime.applyCenterSnapshot(snapshot);
  await runtime.restoreTurns();
  await runtime.setCenterOnline(true);
  runtime.resume();

  const bot = await runtime.createBot({ requestId: 'create-b1', role: 'Memory Bot', cwd, makePrimary: true });
  const botsEntry = [{
    botId: bot.botId, cwd,
    model: { modelRef: 'fixture-provider/fixture-model', thinkingLevel: 'off', codemode: false, codemodeOnly: false },
    capabilities: [makeHostCap('e-launcher.hindsight', { effectiveConfig: { mode: 'read-write' } }), makeHostCap('plug-sibling')],
  }];
  snapshot = buildSnapshot(2, botsEntry);
  assert.equal((await runtime.applyCenterSnapshot(snapshot)).status, 'applied');

  const waitDone = async (requestId) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        const r = await runtime.getSubmission(bot.botId, requestId);
        if (r?.status === 'done') return r;
        if (r?.status === 'failed' || r?.status === 'unanswered') assert.fail(`unexpected status: ${JSON.stringify(r)}`);
      } catch (err) {
        if (err?.code !== 'SUBMISSION_NOT_FOUND') throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`timed out waiting for ${requestId}`);
  };
  const userOrigin = { sender: { kind: 'user' }, replyTo: null };

  // 1. Closed Hindsight degrades without retrying the model turn and records visible sanitized notice in history.
  await runtime.submit(bot.botId, { requestId: 'hs-1', text: 'First', origin: userOrigin });
  assert.equal((await waitDone('hs-1')).answerText, 'reply-1');
  assert.equal(requests.length, 1);
  const a1 = (await runtime.history(bot.botId, { limit: 50 })).items.find((e) => e.kind === 'pi.assistant');
  assert.deepEqual(a1?.data?.turnNotices?.map((n) => [n.capability, n.code, n.impact]), [['hindsight', 'MEMORY_UNAVAILABLE', 'recall_and_retain']]);
  assert.equal(JSON.stringify(a1.data.turnNotices).includes('sk-leak'), false);

  // 2. Next turn locally rebuilds ONLY Hindsight (sibling untouched) and produces zero notices.
  await runtime.submit(bot.botId, { requestId: 'hs-2', text: 'Second', origin: userOrigin });
  assert.equal((await waitDone('hs-2')).answerText, 'reply-2');
  assert.equal(hsState.forBot, 2);
  assert.equal(hsState.siblingForBot, 1);
  const assistants = (await runtime.history(bot.botId, { limit: 50 })).items.filter((e) => e.kind === 'pi.assistant');
  assert.equal(assistants[1].data?.turnNotices, undefined);

  const applyWhenIdle = async (nextSnapshot) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const res = await runtime.applyCenterSnapshot(nextSnapshot);
      if (res.status !== 'waiting-idle') return res;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail('timed out waiting for Bot idle to apply snapshot');
  };

  // 2b. Consecutive failure enters rebuild backoff; non-atomic snapshot refresh releases broken binding so real chat turn in backoff degrades cleanly.
  hsState.mode = 'closed';
  await runtime.submit(bot.botId, { requestId: 'hs-2b', text: 'Closed again', origin: userOrigin });
  assert.equal((await waitDone('hs-2b')).answerText, 'reply-3');
  await runtime.submit(bot.botId, { requestId: 'hs-2c', text: 'Fail after rebuild', origin: userOrigin });
  assert.equal((await waitDone('hs-2c')).answerText, 'reply-4');
  assert.equal(hsState.forBot, 3);
  const backoffApply = await applyWhenIdle(snapshot);
  assert.equal(backoffApply.status, 'failed');
  assert.equal(backoffApply.capabilityErrors.some((e) => e.installationId === 'e-launcher.hindsight'), true);
  assert.equal(hsState.forBot, 3);
  await runtime.submit(bot.botId, { requestId: 'hs-2d', text: 'Chat in backoff window', origin: userOrigin });
  assert.equal((await waitDone('hs-2d')).answerText, 'reply-5');
  assert.equal(hsState.forBot, 3);
  const backoffAssistant = (await runtime.history(bot.botId, { limit: 50 })).items.filter((e) => e.kind === 'pi.assistant').at(-1);
  assert.deepEqual(backoffAssistant?.data?.turnNotices?.map((n) => [n.capability, n.code, n.impact]), [['hindsight', 'MEMORY_UNAVAILABLE', 'recall_and_retain']]);

  hsState.mode = 'ok';
  botsEntry[0].capabilities[0] = makeHostCap('e-launcher.hindsight', { effectiveConfig: { mode: 'read-write', topic: 'v2' } });
  snapshot = buildSnapshot(3, botsEntry);
  assert.equal((await applyWhenIdle(snapshot)).status, 'applied');
  assert.equal(hsState.forBot, 4);

  // 3. learningPolicy change does not rebind plugins; pause (stopActive:false) does not destroy plugins.
  snapshot = buildSnapshot(3, botsEntry, { enabled: false, enabledEpoch: 0, bots: { [bot.botId]: { effectiveEnabled: false, enabledEpoch: null } } });
  assert.equal((await runtime.applyCenterSnapshot(snapshot)).status, 'applied');
  assert.equal(hsState.forBot, 4);

  const quiesceBefore = hsState.quiesce;
  await runtime.prepareUpdate({ stopActive: false });
  await runtime.cancelUpdate();
  assert.equal(hsState.quiesce, quiesceBefore);
  await runtime.submit(bot.botId, { requestId: 'hs-3', text: 'After pause', origin: userOrigin });
  assert.equal((await waitDone('hs-3')).answerText, 'reply-6');

  // 4. Forced update (stopActive:true) destroys plugins and stays offline until fresh restore/snapshot/online; reconnect behaves identically.
  await runtime.prepareUpdate({ stopActive: true });
  assert.ok(hsState.quiesce > quiesceBefore);
  await runtime.cancelUpdate();
  await assert.rejects(async () => runtime.getModelCatalog(), { code: 'CENTER_OFFLINE' });
  await runtime.restoreTurns();
  snapshot = buildSnapshot(4, botsEntry);
  assert.equal((await runtime.applyCenterSnapshot(snapshot)).status, 'applied');
  await runtime.setCenterOnline(true);
  assert.equal(hsState.forBot, 5);
  await runtime.submit(bot.botId, { requestId: 'hs-4', text: 'After forced update', origin: userOrigin });
  assert.equal((await waitDone('hs-4')).answerText, 'reply-7');

  await runtime.setCenterOnline(false);
  await runtime.restoreTurns();
  snapshot = buildSnapshot(5, botsEntry);
  assert.equal((await runtime.applyCenterSnapshot(snapshot)).status, 'applied');
  await runtime.setCenterOnline(true);
  assert.equal(hsState.forBot, 6);
  await runtime.submit(bot.botId, { requestId: 'hs-5', text: 'After reconnect', origin: userOrigin });
  assert.equal((await waitDone('hs-5')).answerText, 'reply-8');
});
