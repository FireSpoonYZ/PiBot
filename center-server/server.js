import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { openRelayServer } from '../host-core/relay-server.js';
import { openCenterStore } from './data/index.js';
import { openPackageManager } from './packages/index.js';
import { registerAuth } from './auth.js';
import { registerClientReleaseRoutes } from './client-releases.js';
import { openCenterFiles } from './files.js';
import { registerRoutes } from './routes.js';
import { registerWebChatRoutes } from './web-chat.js';
import { openOperations } from './operations/index.js';
import { connectorRecord, openAmapConfig } from './connectors.js';
import { openAmap } from './amap/index.js';
import { openMijia } from './mijia/index.js';
import { OPERATION_ERROR_MESSAGES, OPERATION_ERROR_STATUS } from './operations/errors.js';
import { operationScopes } from '../center-contract/operations/index.js';
import { registerMcpOAuth } from './mcp/oauth.js';
import { validateClients, validateSupportedScopes } from './mcp/oauth-store.js';
import { registerMcp } from './mcp/server.js';
import { openHostBridge } from './host-bridge.js';
import { openCenterExecution } from './execution.js';
import { openTurnAdmission } from './turns.js';
import { openMcpOAuth } from './oauth/index.js';
import { openSkillManager } from './skills/index.js';
import { runLearningJob } from './learning-engine/index.js';
import { openLearningService } from './learning/index.js';
import { openBotManagement } from './bot-management.js';
import { openCenterVault } from './vault.js';
import { setupPiHttpRuntime } from './http-dispatcher.js';
import { initializeBuiltinPlugins } from './builtin-plugins.js';
import { openModelCatalog } from './model-catalog.js';
import { openProviderAuth } from './provider-auth.js';
import { openAntigravity } from './antigravity/index.js';
import { openGoogleAccounts } from './google-workspace/accounts.js';
import { openGoogleRules } from './google-workspace/rules.js';
import { createGoogleWorkspaceMcpAdapter } from './google-workspace/mcp-server.js';
import { GOOGLE_ERROR_STATUS } from './google-workspace/routes.js';
import { GOOGLE_WORKSPACE_INSTALLATION_ID } from './google-workspace/constants.js';

setupPiHttpRuntime();

const require = createRequire(import.meta.url);
const status = { INVALID_ARGUMENT: 400, INVALID_CWD: 400, UNSUPPORTED_TARGET: 400, VALIDATION_FAILED: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, CSRF_INVALID: 403, NOT_FOUND: 404, BOT_NOT_FOUND: 404, REVISION_CONFLICT: 409, REQUEST_CONFLICT: 409, TURN_SET_CHANGED: 409, TURN_SYNC_FAILED: 409, TURN_RECOVERY_REQUIRED: 403, INVALID_STATE: 409, PRIMARY_BOT_PROTECTED: 409, BOT_ARCHIVED: 409, PAYLOAD_TOO_LARGE: 413, RESPONSE_TOO_LARGE: 413, RATE_LIMITED: 429, PACKAGE_NOT_READY: 409, CALL_TIMEOUT: 504, TIMEOUT: 504, LEARNING_ERROR: 502, CENTER_OFFLINE: 503, DEVICE_OFFLINE: 503, VAULT_INVALID_ARGUMENT: 400, VAULT_FORBIDDEN: 403, VAULT_NOT_FOUND: 404, VAULT_NOT_CONFIGURED: 409, VAULT_NEEDS_LOGIN: 409, VAULT_LOGIN_CHALLENGE: 409, VAULT_STALE_SESSION: 409, VAULT_CONFLICT: 409, VAULT_REQUEST_EXPIRED: 409, VAULT_REQUEST_BUSY: 409, VAULT_NOT_INITIALIZED: 409, VAULT_ALREADY_INITIALIZED: 409, VAULT_LOCKED: 409, VAULT_UNLOCK_FAILED: 409, VAULT_UNSUPPORTED: 409, VAULT_CONNECTION_FAILED: 502, VAULT_UNAVAILABLE: 503, PAIRING_CODE_INVALID: 401, PAIRING_CODE_USED: 409, PAIRING_CODE_EXPIRED: 410, PAIRING_CODE_REVOKED: 410, PAIRING_CODE_DEVICE_MISMATCH: 409, DEVICE_ALREADY_REGISTERED: 409, ...OPERATION_ERROR_STATUS, ...GOOGLE_ERROR_STATUS };
/** The real error-code to HTTP-status map; exported so tests exercise it instead of a copy. */
export const errorStatus = status;

export function assertRemoteMcpOptions({ mcpEnabled = false, mcpClients = [] } = {}) {
  if (typeof mcpEnabled !== 'boolean') {
    throw new Error('mcpEnabled must be a boolean');
  }
  if (!mcpEnabled) return false;
  if (!Array.isArray(mcpClients) || mcpClients.length === 0) {
    throw new Error('mcpEnabled requires at least one valid MCP OAuth client');
  }
  const supported = validateSupportedScopes(operationScopes);
  const registry = validateClients(mcpClients, supported.set);
  if (![...registry.values()].some((client) => client.allowedScopes.length > 0)) {
    throw new Error('mcpEnabled requires at least one MCP OAuth client with a supported scope');
  }
  return true;
}

export async function registerRemoteMcpIfEnabled(app, { mcpEnabled = false, mcpClients = [], publicOrigin, operations }) {
  if (!assertRemoteMcpOptions({ mcpEnabled, mcpClients })) return null;
  const mcpOAuth = await registerMcpOAuth(app, { publicUrl: publicOrigin, clients: mcpClients, supportedScopes: operationScopes });
  await registerMcp(app, { publicUrl: publicOrigin, authenticate: mcpOAuth.authenticate, operations });
  return mcpOAuth;
}

export function isRemoteMcpPath(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const rawPath = rawUrl.split(/[?#]/, 1)[0];
  if (!rawPath.startsWith('/')) return false;
  const normalized = rawPath.replace(/^\/+/, '/');
  let pathname;
  try {
    pathname = new URL(normalized, 'http://center.local').pathname;
  } catch {
    pathname = normalized;
  }
  return pathname === '/mcp'
    || pathname.startsWith('/mcp/')
    || pathname === '/oauth/mcp'
    || pathname.startsWith('/oauth/mcp/')
    || pathname.startsWith('/.well-known/oauth-');
}

export async function registerCenterSpaFallback(app, webRoot) {
  if (!webRoot) return;
  await app.register(fastifyStatic, { root: webRoot, prefix: '/' });
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && !isRemoteMcpPath(req.url)) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  });
}

export async function openCenterServer({ dataRoot, encryptionKey, sessionKey, ownerPasswordHash, listenHost = '127.0.0.1', port = 8080, trustProxy = false, webRoot, npmPath, publicUrl, mcpEnabled = false, mcpClients = [] }) {
  // Single public HTTPS origin; the WSS link URL, OAuth callback and client
  // downloads are all derived from it. The service itself never terminates TLS:
  // the user's reverse proxy owns certificates and forwards plain HTTP here.
  if (typeof publicUrl !== 'string' || publicUrl === '') throw new Error('publicUrl is required');
  let publicOrigin;
  try { publicOrigin = new URL(publicUrl); } catch { throw new Error('publicUrl must be a valid URL'); }
  if (publicOrigin.protocol !== 'https:' || publicOrigin.username || publicOrigin.password || publicOrigin.search || publicOrigin.hash || publicOrigin.pathname !== '/') {
    throw new Error('publicUrl must be an HTTPS origin (scheme, host and optional port only)');
  }
  const linkUrl = `wss://${publicOrigin.host}/v1/link`;
  if (!(encryptionKey instanceof Uint8Array) || !(sessionKey instanceof Uint8Array) || encryptionKey.byteLength !== 32 || sessionKey.byteLength !== 32 || Buffer.from(encryptionKey).equals(Buffer.from(sessionKey))) throw new Error('Independent encryption and session keys are required');
  assertRemoteMcpOptions({ mcpEnabled, mcpClients });
  let store, relay, bridge, packages, execution, oauth, routes, webChat, app, skills, learning, botManagement, catalog, providerAuth, antigravity, vault, googleAccounts, googleWorkspaceMcp, googleRules, files, mcpOAuth, amap, mijia;
  let closing;
  async function close() {
    if (!closing) closing = (async () => {
      const errors = [];
      // Relay WS teardown runs before app.close() so upgraded sockets are
      // stopped while the HTTP listener is still owned by this process.
      // Google rule polling stops first; skill/learning services close before
      // the package manager and store they mutate through; execution closes
      // before the built-in Google MCP adapter and accounts service.
      for (const fn of [() => googleRules?.close(), () => providerAuth?.close(), () => catalog?.close(), () => webChat?.close(), () => files?.close(), () => routes?.close(), () => antigravity?.close(), () => relay?.close(), () => app?.close(), () => mcpOAuth?.close?.(), () => amap?.reset(), () => mijia?.close(), () => learning?.close(), () => skills?.close(), () => vault?.close(), () => packages?.close(), () => execution?.close(), () => googleWorkspaceMcp?.close(), () => googleAccounts?.close(), () => oauth?.close(), () => bridge?.close(), () => store?.close()]) {
        try { await fn(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, 'Center shutdown failed');
    })();
    return closing;
  }
  try {
    store = openCenterStore({ dataRoot, encryptionKey });
    app = Fastify({ logger: false, bodyLimit: 1024 * 1024, trustProxy });
    app.addHook('onRequest', (req, reply, done) => {
      if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
      done();
    });
    app.setErrorHandler((error, req, reply) => {
      let code = error.code;
      if (code === 'FST_CSRF_INVALID_TOKEN' || code === 'FST_CSRF_MISSING_SECRET') code = 'CSRF_INVALID';
      else if (error.statusCode === 429) code = 'RATE_LIMITED';
      else if (error.statusCode === 413 && !Object.hasOwn(status, code)) code = 'PAYLOAD_TOO_LARGE';
      else if (error.statusCode === 400 && !Object.hasOwn(status, code)) code = 'INVALID_ARGUMENT';
      else if (['OFFLINE', 'NOT_CONNECTED', 'DISCONNECTED', 'CONNECT_FAILED'].includes(code)) code = 'DEVICE_OFFLINE';
      if (!Object.hasOwn(status, code)) code = 'INTERNAL_ERROR';
      const message = (code === 'AGY_HISTORY_CHANGED' || code === 'AGY_CLI_UNAVAILABLE') ? OPERATION_ERROR_MESSAGES[code]
        : code === 'INTERNAL_ERROR' ? 'Internal error' : code.replaceAll('_', ' ').toLowerCase();
      reply.code(status[code] || 500).send({ error: { code, message } });
    });
    // The relay shares this HTTP server: native ws noServer handleUpgrade on
    // /v1/link keeps first-frame auth, hello timeout, backpressure and
    // disconnect cleanup; the center keeps sole ownership of shutdown.
    relay = await openRelayServer({ dataRoot, httpServer: app.server, onHostDisconnect: (deviceId) => { if (!closing) learning?.cancelDevice(deviceId); } });
    bridge = openHostBridge({ dataRoot, store, relay });
    store.setDevicePlatformResolver((deviceId) => bridge.registry.get(deviceId)?.platform);
    oauth = openMcpOAuth({ store, publicUrl });
    googleAccounts = await openGoogleAccounts({ store, publicUrl });
    googleWorkspaceMcp = createGoogleWorkspaceMcpAdapter({
      accounts: googleAccounts,
      getAssistantBinding: () => (typeof store?.getGoogleAssistant === 'function' ? store.getGoogleAssistant() : null),
      onCatalogReady: () => routes?.notifyAll(),
    });
    const builtinAdapters = new Map([[GOOGLE_WORKSPACE_INSTALLATION_ID, googleWorkspaceMcp]]);
    execution = openCenterExecution({ store, packages: { getInstalled: id => packages.getInstalled(id) }, oauth, builtinAdapters });
    packages = await openPackageManager({ dataRoot, store, npmPath: npmPath || join(dirname(require.resolve('npm/package.json')), 'bin', 'npm-cli.js'), onChange: id => routes?.notifyInstallation(id), withActivation: (id, publish) => execution.withActivation(id, publish), probeCenterMcp: (installation, config, identity) => execution.probeGlobal(installation, config, identity) });
    await initializeBuiltinPlugins({ dataRoot, store, packages, bridge });
    antigravity = openAntigravity({ dataRoot });
    catalog = openModelCatalog({ store, dataRoot, antigravity, onChange: () => routes?.notifyAll() });
    await catalog.ready;
    providerAuth = openProviderAuth({ store, catalog, antigravity, onChange: () => routes?.notifyAll() });
    await registerAuth(app, {
      sessionKey,
      ownerPasswordHash,
      onOwnerLogout: (ownerSessionId) => {
        files?.closeOwnerSession?.(ownerSessionId);
        webChat?.closeOwnerSession?.(ownerSessionId);
      },
    });
    // Already configured: unauthenticated read-only probes for setup polling
    // and health checks; no reset or mutation endpoint exists here.
    app.get('/api/setup', () => ({ required: false }));
    app.get('/api/health', () => ({ status: 'ready' }));
    await app.register(multipart, { limits: { files: 1, fileSize: 100 * 1024 * 1024, fields: 0 } });
    const { listReleases, setReleasePublished } = registerClientReleaseRoutes(app, { store, dataRoot, registry: bridge.registry, internalDeviceId: bridge.deviceId, publicUrl, onReleasePublished: () => routes?.notifyAll('client-release-published') });
    const turns = openTurnAdmission({ store, packages });
    // New services are constructed after packages (publish/mutation backend)
    // and before routes; notify is delegated lazily until routes exists.
    skills = await openSkillManager({ dataRoot, store, packages, notify: (deviceId) => routes?.notifyDevice?.(deviceId) });
    learning = await openLearningService({ dataRoot, store, skills, runLearningJob });
    botManagement = openBotManagement({ store, packages, notify: (deviceId) => routes?.notifyDevice?.(deviceId) });
    vault = await openCenterVault({ dataRoot, encryptionKey, store });
    googleRules = await openGoogleRules({
      store,
      accounts: googleAccounts,
      gateway: googleWorkspaceMcp,
      notify: (deviceId) => routes?.notifyDevice?.(deviceId, 'webhook-ready'),
      bridge,
    });
    googleAccounts.setOnPurgeGrant(grant => {
      googleWorkspaceMcp.cancelChallengesForAccount(grant.sub, grant.email);
      googleWorkspaceMcp.evictProductCatalog();
      try { googleRules.clearAccountRuntime(grant); }
      finally { routes?.notifyAll(); }
    });
    googleAccounts.setOnReconnectRequired(grant => {
      googleWorkspaceMcp.cancelChallengesForAccount(grant.sub, grant.email);
      googleWorkspaceMcp.evictProductCatalog();
      try { googleRules.clearAccountRuntime(grant); }
      finally { routes?.notifyAll(); }
    });
    googleAccounts.setOnAccountRenamed(info => {
      googleWorkspaceMcp.cancelChallengesForAccount(null, info.previousEmail);
      try { googleRules.clearAccountRuntime({ email: info.previousEmail }); }
      finally { routes?.notifyAll(); }
    });
    googleAccounts.setOnAccountConnected(info => {
      try { googleRules.onAccountChanged(info.email); }
      finally { routes?.notifyAll(); }
    });
    files = openCenterFiles({ dataRoot, store, notifyAll: (event) => routes?.notifyAll?.(event) });
    const amapConfig = openAmapConfig(store);
    amap = openAmap({ requireKey: amapConfig.requireKey, publicUrl: publicOrigin.origin });
    mijia = await openMijia({ record: connectorRecord(store, 'mijia'), publicUrl, notifyAll: () => routes?.notifyAll() });
    routes = registerRoutes(app, { store, packages, bridge, execution, oauth, linkUrl, turns, skills, learning, botManagement, catalog, providerAuth, antigravity, publicUrl, vault, connectors: { amapConfig, amap, mijia }, google: { accounts: googleAccounts, rules: googleRules, gateway: googleWorkspaceMcp }, files, createOperations: openOperations, listReleases, setReleasePublished });
    webChat = registerWebChatRoutes(app, { store, bridge, publicUrl });
    mcpOAuth = await registerRemoteMcpIfEnabled(app, {
      mcpEnabled,
      mcpClients,
      publicOrigin: publicOrigin.origin,
      operations: routes.operations,
    });
    await registerCenterSpaFallback(app, webRoot);
    const url = await app.listen({ host: listenHost, port });
    await googleRules.start?.();
    void catalog.sync().catch(() => {});
    return { url, linkUrl, close };
  } catch (error) { try { await close(); } catch {} throw error; }
}
