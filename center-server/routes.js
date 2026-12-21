import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import Ajv from 'ajv';
import { requireOwner, assertPublicCredentialId, setOwnerOAuthVerifier } from './auth.js';
import { assertId } from '../host-core/message-protocol.js';
import { assertDeviceId, assertDeviceToken } from '../host-core/relay-protocol.js';
import { discoverCenterProviderModels, validateCenterProvider } from '../host-core/runtime-models.js';
import { invokeOwnerAction, retainOwnerAction } from './operations/owner-actions.js';
import { listBotPresets } from './operations/bots.js';
import { registerWebhookRoutes } from './webhooks.js';
import { registerVaultRoutes } from './vault-routes.js';
import { registerPairingRoutes } from './pairing.js';
import { registerAntigravityRoutes } from './antigravity-routes.js';
import { ANTIGRAVITY_PROVIDER_ID } from '../center-contract/antigravity.js';
import { registerTaskRoutes } from './tasks.js';
import { registerGoogleWorkspaceRoutes } from './google-workspace/routes.js';
import { connectorTools, registerConnectorRoutes } from './connectors.js';
import { GOOGLE_TOOL_CALL_BODY_LIMIT } from './google-workspace/constants.js';
import { registerCenterFileRoutes } from './files-routes.js';
import { CENTER_FILES_SSE_EVENT } from '../center-contract/files.js';
import { MEMORY_PACKAGE_IDS } from './data/memory-policy.js';
import {
  CENTER_BOT_DIRECTORY_CHANGED_EVENT,
  CENTER_HOST_ADVERTISED_EVENTS,
  CENTER_HOST_CAPABILITIES_EVENT,
  CENTER_HOST_EVENTS_PROTOCOL,
  CENTER_TASKS_CHANGED_EVENT,
} from '../center-contract/host-events.js';
import {
  AVATAR_SHAPES,
  BOT_AVATAR_EYE_STYLES,
  BOT_AVATAR_MOUTH_STYLES,
} from '../center-contract/operations/bots.js';
import { taxiOperations } from '../center-contract/operations/amap.js';
import { isValidReadingBotGroups } from '../center-contract/reading-sync.js';

const TAXI_OPERATIONS = new Set(taxiOperations.map(op => op.name));
const TAXI_WRITE_OPERATIONS = new Set(taxiOperations.filter(op => !op.readOnly).map(op => op.name));

const HOST_EVENT_CAPABILITIES = JSON.stringify({ protocol: CENTER_HOST_EVENTS_PROTOCOL, events: [...CENTER_HOST_ADVERTISED_EVENTS] });
// Explicit whitelist of SSE event names permitted on /api/host/events.
const ALLOWED_HOST_SSE_EVENTS = new Set([
  'config-changed',
  'webhook-ready',
  'task-ready',
  'client-release-published',
  CENTER_FILES_SSE_EVENT,
  ...CENTER_HOST_ADVERTISED_EVENTS,
]);

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const required = (value, name) => value ?? fail('NOT_FOUND', `${name} not found`);
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : fail('INVALID_ARGUMENT', 'Expected an object');
const text = (value, name) => typeof value === 'string' && value.length > 0 ? value : fail('INVALID_ARGUMENT', `Invalid ${name}`);
const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');
const sha256Buffer = value => createHash('sha256').update(value, 'utf8').digest();
function createRouteAjv() {
  const instance = new Ajv({ strict: false });
  instance.addFormat('credential-ref', { type: 'string', validate: value => value.length > 0 });
  return instance;
}
let ajv = createRouteAjv();
const schemaByRef = new WeakMap();
const schemaByJson = new Map();
export function checkSchema(schema, value) {
  let validator = schema && typeof schema === 'object' ? schemaByRef.get(schema) : undefined;
  if (!validator) {
    const cacheKey = JSON.stringify(schema);
    validator = schemaByJson.get(cacheKey);
    if (!validator) {
      if (schemaByJson.size >= 512) {
        schemaByJson.clear();
        ajv = createRouteAjv();
      }
      validator = ajv.compile(schema);
      schemaByJson.set(cacheKey, validator);
    }
    if (schema && typeof schema === 'object') schemaByRef.set(schema, validator);
  }
  return Boolean(validator(value));
}

const string = { type: 'string', minLength: 1 };
/** Wire-bound identifiers: request/scope/set/admission IDs stay inside existing ID limits. */
const boundedId = { type: 'string', minLength: 1, maxLength: 128 };
const revision = { type: 'integer', minimum: 0 };
const readingKey = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const readingSyncSchema = {
  type: 'object', required: ['keys'], additionalProperties: false,
  properties: {
    groupId: { type: 'string' },
    keys: { type: 'array', maxItems: 256, items: readingKey },
    updates: {
      type: 'array', maxItems: 256,
      items: {
        type: 'object', required: ['key', 'position'], additionalProperties: false,
        properties: { key: readingKey, position: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } },
      },
    },
    pins: {
      type: 'object', required: ['revision', 'keys'], additionalProperties: false,
      properties: {
        revision: { ...revision, maximum: Number.MAX_SAFE_INTEGER },
        keys: { type: 'array', maxItems: 128, uniqueItems: true, items: readingKey },
      },
    },
    botGroups: { type: 'object' },
  },
};
const providerSchema = {
  type: 'object', required: ['name', 'api', 'baseUrl', 'credentialRef', 'enabled'],
  properties: { id: string, name: string, api: string, baseUrl: { type: 'string' }, credentialRef: { anyOf: [string, { type: 'null' }] }, enabled: { type: 'boolean' }, revision, native: { type: 'boolean' }, configured: { type: 'boolean' }, custom: { type: 'object' } },
  additionalProperties: false,
};
const modelSchema = {
  type: 'object', required: ['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoning', 'enabled'],
  properties: { id: string, name: string, api: string, baseUrl: string, headers: { type: 'object' }, contextWindow: { type: 'integer', minimum: 1 }, maxTokens: { type: 'integer', minimum: 1 }, input: { type: 'array', items: string }, reasoning: { type: 'boolean' }, enabled: { type: 'boolean' }, revision, thinkingLevelMap: { type: 'object' }, cost: { type: 'object' }, compat: { type: 'object' }, inputLimits: { type: 'object' }, promptCache: { type: 'object' }, samplingParams: { type: 'object' }, samplingParamsByThinkingLevel: { type: 'object' }, source: { enum: ['catalog', 'manual'] }, removed: { type: 'boolean' } },
  additionalProperties: false,
};
const batchModelsSchema = {
  type: 'object', required: ['models'],
  properties: { models: { type: 'array', minItems: 1, maxItems: 200, items: modelSchema } },
  additionalProperties: false,
};
const providerProbeBodySchema = {
  type: 'object',
  properties: {
    deviceId: { type: 'string' },
    baseUrl: { type: 'string', maxLength: 2048 },
    api: { type: 'string', maxLength: 128 },
    apiKey: { type: 'string', maxLength: 8192 },
    headers: { type: 'object' },
  },
  additionalProperties: false,
};
const selectionSchema = { type: 'object', properties: { modelRef: { anyOf: [string, { type: 'null' }] }, thinkingLevel: { anyOf: [string, { type: 'null' }] }, codemode: { anyOf: [{ type: 'boolean' }, { type: 'null' }] }, codemodeOnly: { anyOf: [{ type: 'boolean' }, { type: 'null' }] } }, additionalProperties: false };
const avatarWriteSchema = {
  type: 'object', required: ['expectedRevision', 'value'],
  properties: {
    expectedRevision: revision,
    value: { anyOf: [
      { type: 'null' },
      {
        type: 'object', required: ['id', 'shape', 'color', 'rotation', 'expressionIndex', 'labelZh', 'labelEn'],
        properties: {
          id: { type: 'string', maxLength: 128 },
          shape: { type: 'string', enum: [...AVATAR_SHAPES] },
          color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
          rotation: { type: 'number', minimum: -360, maximum: 360 },
          expressionIndex: { type: 'integer', minimum: 0, maximum: 5 },
          labelZh: { type: 'string', maxLength: 128 },
          labelEn: { type: 'string', maxLength: 128 },
          eyeStyle: { type: 'string', enum: [...BOT_AVATAR_EYE_STYLES] },
          mouthStyle: { type: 'string', enum: [...BOT_AVATAR_MOUTH_STYLES] },
        },
        additionalProperties: false,
      },
    ] },
  },
  additionalProperties: false,
};
/** Owner-set Bot cwd: non-empty absolute-path shape (POSIX, drive letter, or \\\\server\\share UNC);
 * control characters and incomplete UNC roots are unrepresentable on the wire; the Host revalidates existence. */
const isAbsolutePath = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024 && value.trim() === value &&
  !/[\x00-\x1f]/.test(value) &&
  (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/]+[\\/]+[^\\/]+/.test(value));
const cwdWriteSchema = {
  type: 'object', required: ['expectedRevision', 'value'],
  properties: { expectedRevision: revision, value: string },
  additionalProperties: false,
};
const prepareTurnSchema = {
  type: 'object', required: ['botId', 'requestId', 'scopeKey', 'inputDigest'],
  properties: { botId: boundedId, requestId: boundedId, scopeKey: boundedId, inputDigest: { type: 'string', minLength: 1, maxLength: 128 }, knownSetId: boundedId },
  additionalProperties: false,
};
const confirmTurnSchema = {
  type: 'object', required: ['botId', 'requestId', 'scopeKey', 'inputDigest', 'setId'],
  properties: { botId: boundedId, requestId: boundedId, scopeKey: boundedId, inputDigest: { type: 'string', minLength: 1, maxLength: 128 }, setId: boundedId },
  additionalProperties: false,
};
const restoreTurnSchema = {
  type: 'object', required: ['botId', 'admissionId'],
  properties: { botId: boundedId, admissionId: boundedId },
  additionalProperties: false,
};
const memoryModeSchema = { enum: ['off', 'file', 'hindsight'] };
const putMemoryPolicySchema = {
  type: 'object',
  required: ['expectedRevision', 'mode'],
  properties: {
    expectedRevision: revision,
    mode: memoryModeSchema,
    hindsightGlobalConfig: { type: 'object' },
  },
  additionalProperties: false,
};
const putBotMemoryPolicySchema = {
  type: 'object',
  required: ['expectedRevision', 'overrideMode'],
  properties: {
    expectedRevision: revision,
    overrideMode: { anyOf: [memoryModeSchema, { type: 'null' }] },
    hindsightOverrides: { type: 'object' },
  },
  additionalProperties: false,
};
const putLearningPolicySchema = {
  type: 'object',
  required: ['expectedRevision', 'enabled'],
  properties: {
    expectedRevision: revision,
    enabled: { type: 'boolean' },
  },
  additionalProperties: false,
};
function validate(schema, value) { if (!checkSchema(schema, value)) fail('VALIDATION_FAILED', 'Invalid input'); return value; }
/** Hosts report these; 'pending' is derived by the center and never accepted. */
const runtimeStatuses = ['applying', 'waiting-idle', 'applied', 'failed'];
const runtimeError = value => value == null ? null : { code: typeof value.code === 'string' ? value.code : 'INTERNAL_ERROR', message: typeof value.message === 'string' ? value.message : '' };
function runtimeBotReceipt(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_ARGUMENT', 'Invalid runtime receipt');
  if (!Number.isSafeInteger(value.desiredRevision) || value.desiredRevision < 0 || !runtimeStatuses.includes(value.status)) fail('INVALID_ARGUMENT', 'Invalid runtime receipt');
  if (value.appliedRevision != null && (!Number.isSafeInteger(value.appliedRevision) || value.appliedRevision < 0)) fail('INVALID_ARGUMENT', 'Invalid runtime receipt');
  return { botId: text(value.botId, 'botId'), desiredRevision: value.desiredRevision, appliedRevision: value.appliedRevision ?? null, status: value.status, error: runtimeError(value.error) };
}
/** Owner-registered device platforms; the Host hello may refine the stored value later. */
const devicePlatforms = ['windows', 'linux', 'macos', 'android'];
function deviceRegistration(value) {
  const body = object(value);
  if (Object.keys(body).some(key => key !== 'displayName' && key !== 'platform' && key !== 'deviceId' && key !== 'replaceExisting' && key !== 'deviceToken')) fail('INVALID_ARGUMENT', 'Invalid device registration');
  const displayName = typeof body.displayName === 'string' && body.displayName.isWellFormed() ? body.displayName.trim() : '';
  if (displayName.length < 1 || displayName.length > 64 || /[\x00-\x1f\x7f]/.test(displayName)) fail('INVALID_ARGUMENT', 'displayName must contain 1-64 characters');
  if (!devicePlatforms.includes(body.platform)) fail('INVALID_ARGUMENT', 'Invalid platform');
  if (body.deviceId !== undefined) {
    assertDeviceId(body.deviceId);
    // center-* is reserved for the center's own relay client identity.
    if (body.deviceId.startsWith('center-')) fail('FORBIDDEN', 'Reserved device ID');
  }
  if (body.replaceExisting !== undefined && (typeof body.replaceExisting !== 'boolean' || body.deviceId === undefined)) fail('INVALID_ARGUMENT', 'replaceExisting requires a deviceId');
  if (body.deviceToken !== undefined) {
    if (body.deviceId === undefined) fail('INVALID_ARGUMENT', 'deviceToken requires a deviceId');
    assertDeviceToken(body.deviceToken);
  }
  return { displayName, platform: body.platform, deviceId: body.deviceId, replaceExisting: body.replaceExisting, deviceToken: body.deviceToken };
}
function runtimeCapabilityError(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.error == null) fail('INVALID_ARGUMENT', 'Invalid runtime receipt');
  return { botId: text(value.botId, 'botId'), installationId: text(value.installationId, 'installationId'), error: runtimeError(value.error) };
}

function assertConfigCredentials(schema, value) {
  if (!schema || typeof schema !== 'object' || value == null) return;
  if (schema.type === 'string' && schema.format === 'credential-ref') { assertPublicCredentialId(value); return; }
  if (Array.isArray(value)) {
    for (const item of value) assertConfigCredentials(schema.items, item);
  } else if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) assertConfigCredentials(schema.properties?.[key] ?? schema.additionalProperties, item);
  }
}


export function registerRoutes(app, { store, packages, bridge, execution, oauth, linkUrl, turns, skills, learning, botManagement, catalog, providerAuth, antigravity, publicUrl, vault, google, files, connectors, createOperations, listReleases, setReleasePublished }) {
  const streams = new Map();
  let closed = false;
  // Named events carry at most a small JSON hint (never business content);
  // only explicitly listed event names may be written to /api/host/events.
  function notify(deviceId, event = 'config-changed', data = '{}') {
    if (!ALLOWED_HOST_SSE_EVENTS.has(event)) return;
    const payload = typeof data === 'string' && !/[\r\n]/.test(data) ? data : '{}';
    for (const stream of streams.get(deviceId) || []) {
      if (!bridge.registry.authenticate(deviceId, stream.token)) stream.reply.end();
      else stream.reply.write(`event: ${event}\ndata: ${payload}\n\n`);
    }
  }
  function notifyAll(event = 'config-changed', data = '{}') { for (const deviceId of streams.keys()) notify(deviceId, event, data); }
  // Bot directory / device membership / online / protocol capability invalidation.
  // Payload-free (`{}`) because online/device mutations do not advance bot seq;
  // microtask-coalesced so paired registry + store writes emit one frame.
  let botDirectoryNotifyScheduled = false;
  function notifyBotDirectoryChanged() {
    if (closed || botDirectoryNotifyScheduled) return;
    botDirectoryNotifyScheduled = true;
    queueMicrotask(() => {
      botDirectoryNotifyScheduled = false;
      if (!closed) notifyAll(CENTER_BOT_DIRECTORY_CHANGED_EVENT);
    });
  }
  const unsubscribeBotDirectoryStore = typeof store?.onBotDirectoryChanged === 'function'
    ? store.onBotDirectoryChanged(() => notifyBotDirectoryChanged())
    : null;
  const unsubscribeBridgeDirectory = typeof bridge?.onDirectoryChange === 'function'
    ? bridge.onDirectoryChange(() => notifyBotDirectoryChanged())
    : null;
  function notifyInstallation(id) { for (const deviceId of new Set(store.listBotBindings({ installationId: id }).map(b => b.deviceId))) notify(deviceId); }
  setOwnerOAuthVerifier(app, (token) => {
    const grant = store.verifyOAuthAdminToken(sha256(token));
    if (!grant) return null;
    const device = bridge.registry.get(grant.deviceId);
    if (!device || device.revokedAt !== null || grant.deviceId === bridge.deviceId) return null;
    return grant.deviceId;
  });
  const csrfUnlessOAuth = (req, reply, done) => {
    if (req.oauthDeviceId) return done();
    return app.csrfProtection(req, reply, done);
  };
  const owner = [requireOwner];
  const mutation = [requireOwner, csrfUnlessOAuth];
  const ownerActions = createOperations ? new Map() : null;
  if (ownerActions) {
    if (listReleases) retainOwnerAction(ownerActions, 'GET', '/api/client-releases', listReleases);
    if (setReleasePublished) retainOwnerAction(ownerActions, 'POST', '/api/client-releases/:id/publish', setReleasePublished);
  }
  const route = (method, path, handler, write = false, bodyLimit) => {
    if (ownerActions) retainOwnerAction(ownerActions, method, path, handler);
    return app.route({ method, url: path, onRequest: write ? mutation : owner, handler, ...(bodyLimit !== undefined ? { bodyLimit } : {}) });
  };
  store.pruneReadingSyncDevices(bridge.registry.get);
  const passwordOwner = req => req.session?.get('owner') === true && req.session.get('passwordVerified') === true &&
    !req.oauthDeviceId && !req.headers.authorization;
  const readingCredentialVersion = reg => configTag('reading-sync', reg.deviceId, [reg.createdAt, reg.credentialVersion]);
  const presentDevice = (device, includeReadingSync = false) => {
    if (!device) return device;
    const reg = bridge.registry.get(device.deviceId);
    return {
      ...device,
      ...(reg?.platform ? { platform: reg.platform } : {}),
      oauthAdminEnabled: store.isDeviceOAuthGrantEnabled(device.deviceId),
      ...(includeReadingSync && reg?.revokedAt === null ? {
        readingSyncEnabled: store.isReadingSyncEnabled(reg),
        readingSyncCredentialVersion: readingCredentialVersion(reg),
      } : {}),
    };
  };
  const listOwnerDevices = (includeReadingSync = false) => bridge.listDevices().map(device => presentDevice(device, includeReadingSync));
  const listHostDirectoryDevices = () => (typeof bridge.listDirectoryDevices === 'function'
    ? bridge.listDirectoryDevices().map(device => presentDevice(device))
    : listOwnerDevices());
  const changed = (result, deviceId) => { deviceId ? notify(deviceId) : notifyAll(); return result; };

  function putBotModelConfig(req) {
    const { deviceId, botId } = req.params;
    const body = object(req.body);
    return changed(
      store.putBotModelConfig(deviceId, botId, body.expectedRevision, validate(selectionSchema, body.value)),
      deviceId,
    );
  }

  function putGlobalModelConfig(req) {
    const body = object(req.body);
    return changed(store.putModelConfig(body.expectedRevision, validate(selectionSchema, body.value)));
  }

  const providerInput = async (id, overrides = {}) => {
    const stored = required(store.getProvider(id), 'Provider');
    const customBaseUrl = typeof stored.custom?.baseUrl === 'string' && stored.custom.baseUrl.trim() ? stored.custom.baseUrl : stored.baseUrl;
    const customApi = typeof stored.custom?.api === 'string' && stored.custom.api.trim() ? stored.custom.api : stored.api;
    const customHeaders = stored.custom?.headers && typeof stored.custom.headers === 'object' && !Array.isArray(stored.custom.headers)
      ? stored.custom.headers
      : undefined;
    const provider = {
      ...stored,
      baseUrl: typeof overrides.baseUrl === 'string' && overrides.baseUrl.trim() ? overrides.baseUrl.trim() : customBaseUrl,
      api: typeof overrides.api === 'string' && overrides.api.trim() ? overrides.api.trim() : customApi,
      ...(overrides.headers ? { headers: overrides.headers } : customHeaders ? { headers: customHeaders } : {}),
    };
    const models = store.listModels(id).map(({ source: _source, removed: _removed, ...model }) => model);
    let credential;
    if (typeof overrides.apiKey === 'string' && overrides.apiKey.trim()) {
      credential = overrides.apiKey.trim();
    } else {
      const ref = stored.credentialRef && assertPublicCredentialId(stored.credentialRef);
      if (ref && store.getCredential(ref)?.configured) {
        credential = store.resolveCredential(ref);
      } else if (catalog.hasOAuth(id)) {
        const runtime = await catalog.runtime();
        const resolved = await runtime.getAuth(id).catch(() => null);
        credential = resolved?.auth?.apiKey;
      }
    }
    return { provider, models, ...(credential === undefined ? {} : { credential }) };
  };
  const modelMetadataKeys = ['name', 'api', 'baseUrl', 'headers', 'contextWindow', 'maxTokens', 'input', 'reasoning', 'thinkingLevelMap', 'cost', 'compat', 'inputLimits', 'promptCache', 'samplingParams', 'samplingParamsByThinkingLevel'];
  const modelPicker = () => ({ ...store.getModelPicker(), sync: catalog.status() });
  const setModelStar = req => {
    const body = validate({
      type: 'object', required: ['modelRef', 'starred'], additionalProperties: false,
      properties: { modelRef: { type: 'string', minLength: 3, maxLength: 512 }, starred: { type: 'boolean' } },
    }, req.body);
    return store.setModelStar(body.modelRef, body.starred);
  };
  route('GET', '/api/model-picker', modelPicker);
  route('PUT', '/api/model-stars', setModelStar, true);
  route('GET', '/api/model-catalog', () => catalog.status());
  route('POST', '/api/model-catalog/sync', async () => { await catalog.sync().catch(() => {}); return catalog.status(); }, true);
  route('GET', '/api/providers', () => store.listProviders());
  route('POST', '/api/providers', async (req, reply) => {
    const provider = store.putProvider({ ...validate(providerSchema, req.body), credentialRef: assertPublicCredentialId(req.body.credentialRef), id: req.body.id || randomUUID(), configured: true, revision: 0 }, null);
    await catalog.apply();
    return reply.code(201).send(changed(provider));
  }, true);
  route('POST', '/api/providers/discover', async req => {
    const body = validate(providerProbeBodySchema, req.body ?? {});
    const baseUrl = text(body.baseUrl, 'baseUrl');
    const probe = {
      provider: {
        id: 'draft',
        name: 'draft',
        baseUrl,
        api: typeof body.api === 'string' && body.api.trim() ? body.api.trim() : 'openai-completions',
        credentialRef: null,
        enabled: true,
        revision: 0,
        ...(body.headers ? { headers: body.headers } : {}),
      },
      models: [],
      ...(typeof body.apiKey === 'string' && body.apiKey.trim() ? { credential: body.apiKey.trim() } : {}),
    };
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    if (deviceId) return bridge.call(deviceId, 'discoverCenterProviderModels', probe);
    return discoverCenterProviderModels(probe);
  }, true);
  route('GET', '/api/providers/:id', req => required(store.getProvider(req.params.id), 'Provider'));
  // Pi native OAuth is interactive; these endpoints expose only flow prompts,
  // never access or refresh tokens. All mutations retain owner + CSRF checks.
  route('GET', '/api/provider-auth-status', () => providerAuth.describeAll());
  route('GET', '/api/providers/:id/auth-status', req => providerAuth.describe(req.params.id));
  route('POST', '/api/providers/:id/login', req => providerAuth.start(req.params.id), true);
  route('GET', '/api/providers/:id/login/:flowId', req => providerAuth.status(req.params.id, req.params.flowId));
  route('POST', '/api/providers/:id/login/:flowId/answer', req => providerAuth.answer(req.params.id, req.params.flowId, req.body?.answer), true);
  route('POST', '/api/providers/:id/login/:flowId/cancel', req => providerAuth.cancel(req.params.id, req.params.flowId), true);
  route('POST', '/api/providers/:id/logout', req => providerAuth.logout(req.params.id), true);
  route('PUT', '/api/providers/:id', async req => {
    const body = object(req.body);
    validate(providerSchema, body.value);
    assertPublicCredentialId(body.value.credentialRef);
    const provider = store.putProvider({
      ...body.value,
      id: req.params.id,
      configured: body.value.configured ?? true,
    }, body.expectedRevision);
    await catalog.apply();
    return changed(provider);
  }, true);
  route('DELETE', '/api/providers/:id', async req => {
    required(store.getProvider(req.params.id), 'Provider');
    await providerAuth.clearAuth(req.params.id);
    const result = store.deleteProvider(req.params.id, catalog.bundledResetSpec(req.params.id));
    await catalog.apply();
    return changed(result);
  }, true);
  route('POST', '/api/providers/:id/validate', async req => {
    const body = validate(providerProbeBodySchema, req.body ?? {});
    if (req.params.id === ANTIGRAVITY_PROVIDER_ID) return antigravityRoutes.validateProvider();
    const input = await providerInput(req.params.id, body);
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    if (deviceId) return bridge.call(deviceId, 'validateCenterProvider', input);
    return validateCenterProvider(input);
  }, true);
  route('POST', '/api/providers/:id/discover', async req => {
    const body = validate(providerProbeBodySchema, req.body ?? {});
    if (req.params.id === ANTIGRAVITY_PROVIDER_ID) return antigravityRoutes.discoverModels();
    const input = await providerInput(req.params.id, body);
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    if (deviceId) return bridge.call(deviceId, 'discoverCenterProviderModels', input);
    return discoverCenterProviderModels(input);
  }, true);
  route('GET', '/api/providers/:id/models', req => {
    required(store.getProvider(req.params.id), 'Provider');
    return store.listModels(req.params.id, { includeRemoved: req.query?.includeRemoved === '1' });
  });
  route('POST', '/api/providers/:id/models', async (req, reply) => {
    required(store.getProvider(req.params.id), 'Provider');
    const validated = validate(modelSchema, req.body);
    const value = store.putModel(req.params.id, { ...validated, source: validated.source ?? 'manual', removed: false, revision: 0 }, null);
    await catalog.apply();
    return reply.code(201).send(changed(value));
  }, true);
  route('POST', '/api/providers/:id/models/batch', async req => {
    required(store.getProvider(req.params.id), 'Provider');
    const body = validate(batchModelsSchema, req.body);
    const models = store.putModelsBatch(
      req.params.id,
      body.models.map(item => ({ ...item, source: item.source ?? 'manual', removed: false })),
    );
    await catalog.apply();
    return changed({ models });
  }, true);
  // Some reverse proxies decode %2F before forwarding namespaced model IDs.
  function modelRoute(method, handler) {
    route(method, '/api/providers/:id/models/:modelId', handler, true);
    route(method, '/api/providers/:id/models/*', req => {
      req.params.modelId = text(req.params['*'], 'Model ID');
      return handler(req);
    }, true);
  }
  modelRoute('PUT', async req => {
    const body = object(req.body);
    const validated = validate(modelSchema, body.value);
    const existing = store.listModels(req.params.id, { includeRemoved: true }).find(item => item.id === req.params.modelId);
    const keepCatalogSource = existing?.source === 'catalog' && modelMetadataKeys.every(key => isDeepStrictEqual(validated[key], existing[key]));
    const value = store.putModel(req.params.id, {
      ...validated,
      id: req.params.modelId,
      source: keepCatalogSource ? 'catalog' : 'manual',
      removed: validated.removed === true,
    }, body.expectedRevision);
    await catalog.apply();
    return changed(value);
  });
  modelRoute('DELETE', async req => {
    const result = store.deleteModel(req.params.id, req.params.modelId);
    await catalog.apply();
    return changed(result);
  });
  route('GET', '/api/model-config', () => store.getModelConfig());
  route('PUT', '/api/model-config', putGlobalModelConfig, true);
  route('GET', '/api/devices', req => listOwnerDevices(req.query.readingSync === '1' && passwordOwner(req)));
  // A trust decision, not a reusable owner operation or a center:admin permission.
  app.put('/api/devices/:deviceId/reading-sync', {
    onRequest: [requireOwner, (req, reply, done) => {
      if (!passwordOwner(req)) fail('FORBIDDEN', 'Password login required');
      return app.csrfProtection(req, reply, done);
    }],
    bodyLimit: 1024,
  }, req => {
    const { deviceId } = req.params;
    const reg = deviceId === bridge.deviceId ? null : bridge.registry.get(deviceId);
    if (!reg || reg.revokedAt !== null) fail('NOT_FOUND', 'Device not found');
    const body = object(req.body);
    if (Object.keys(body).some(key => key !== 'enabled' && key !== 'credentialVersion') ||
        typeof body.enabled !== 'boolean' || typeof body.credentialVersion !== 'string') fail('INVALID_ARGUMENT', 'Invalid reading sync grant');
    if (body.credentialVersion !== readingCredentialVersion(reg)) fail('REVISION_CONFLICT', 'Reload devices before changing access');
    store.pruneReadingSyncDevices(bridge.registry.get);
    store.setReadingSyncEnabled(reg, body.enabled);
    return { enabled: body.enabled };
  });
  // 所有者登记/重绑设备：令牌只在本响应中返回一次，中心只保存其哈希，不写日志。
  route('POST', '/api/devices', (req, reply) => {
    const { displayName, platform, deviceId: requestedId, replaceExisting, deviceToken: requestedToken } = deviceRegistration(req.body);
    const deviceId = requestedId ?? randomUUID();
    const deviceToken = requestedToken ?? randomBytes(32).toString('base64url');
    const existing = requestedId === undefined ? null : bridge.registry.get(requestedId);
    if (existing !== null && replaceExisting !== true && requestedToken === undefined) fail('REQUEST_CONFLICT', 'Device already registered');
    if (existing === null || replaceExisting !== true) {
      bridge.registry.register({ deviceId, token: deviceToken, displayName });
      bridge.registry.updateMetadata(deviceId, { platform });
      store.ensureDeviceOAuthGrant(deviceId);
      notifyBotDirectoryChanged();
      return reply.code(existing === null ? 201 : 200).send({ deviceId, deviceToken, displayName, platform });
    }
    // 以既有身份重绑：轮换新令牌（仅存哈希），保留 Bot/会话/全部记录，按输入
    // 更新名称与平台；notify 使仍持有旧凭据的 SSE 流失效。
    bridge.registry.rotate({ deviceId, token: deviceToken });
    bridge.registry.rename(deviceId, displayName);
    bridge.registry.updateMetadata(deviceId, { platform });
    store.ensureDeviceOAuthGrant(deviceId, { resetToken: true });
    notify(deviceId);
    notifyBotDirectoryChanged();
    return reply.code(200).send({ deviceId, deviceToken, displayName, platform });
  }, true);
  route('PUT', '/api/devices/:deviceId/oauth-grant', req => {
    const { deviceId } = req.params;
    const reg = deviceId === bridge.deviceId ? null : bridge.registry.get(deviceId);
    if (!reg || reg.revokedAt !== null) fail('NOT_FOUND', 'Device not found');
    const body = object(req.body);
    if (Object.keys(body).some(key => key !== 'enabled') || typeof body.enabled !== 'boolean') {
      fail('INVALID_ARGUMENT', 'enabled must be boolean');
    }
    store.setDeviceOAuthGrantEnabled(deviceId, body.enabled);
    const listed = bridge.listDevices().find(item => item.deviceId === deviceId);
    return presentDevice(listed ?? { deviceId, name: reg.displayName || deviceId, online: false });
  }, true);
  route('PATCH', '/api/devices/:deviceId', req => {
    const { deviceId } = req.params;
    if (deviceId === bridge.deviceId || !bridge.listDevices().some(device => device.deviceId === deviceId)) fail('NOT_FOUND', 'Device not found');
    const device = bridge.registry.rename(deviceId, object(req.body).name);
    store.replaceDeviceBots(deviceId, store.listDeviceBots(deviceId).map(bot => ({ ...bot, deviceName: device.displayName })), { bumpRevision: false });
    notifyBotDirectoryChanged();
    return { deviceId, name: device.displayName, online: bridge.listDevices().find(item => item.deviceId === deviceId).online };
  }, true);
  route('DELETE', '/api/devices/:deviceId', (req, reply) => {
    const { deviceId } = req.params;
    if (deviceId === bridge.deviceId || !bridge.registry.get(deviceId)) fail('NOT_FOUND', 'Device not found');
    bridge.registry.revoke(deviceId);
    store.revokeDeviceOAuthGrant(deviceId);
    store.replaceDeviceBots(deviceId, []);
    notify(deviceId);
    notifyBotDirectoryChanged();
    return reply.code(204).send();
  }, true);
  const botPresets = () => ({ presets: listBotPresets(store) });
  route('GET', '/api/bot-presets', botPresets);
  route('GET', '/api/bot-sync', req => store.getBotSync({
    epoch: typeof req.query?.epoch === 'string' ? req.query.epoch : undefined,
    sinceSeq: req.query?.sinceSeq !== undefined ? Number(req.query.sinceSeq) : undefined,
    devices: listOwnerDevices(),
  }));
  route('GET', '/api/devices/:deviceId/bots', req => store.listDeviceBots(req.params.deviceId).map(bot => store.withResolvedModel(bot)));
  route('GET', '/api/devices/:deviceId/runtime-status', req => {
    const device = bridge.listDevices().find(item => item.deviceId === req.params.deviceId);
    if (!device) fail('NOT_FOUND', 'Device not found');
    return store.getDeviceRuntimeStatus(device.deviceId, device.online);
  });
  route('POST', '/api/devices/:deviceId/bots', async (req, reply) => {
    const { deviceId } = req.params;
    const created = await bridge.call(deviceId, 'createBot', {
      requestId: req.body?.requestId || randomUUID(),
      role: text(req.body?.role, 'role'),
      ...(req.body?.description !== undefined ? { description: String(req.body.description) } : {}),
      ...(req.body?.cwd ? { cwd: text(req.body.cwd, 'cwd') } : {}),
      ...(typeof req.body?.makePrimary === 'boolean' ? { makePrimary: req.body.makePrimary } : {}),
    });
    const devicePlatform = bridge.registry.get(deviceId)?.platform;
    let bot = store.upsertDeviceBot(deviceId, {
      ...created,
      deviceId,
      name: typeof created?.name === 'string' ? created.name : created?.role ?? text(req.body?.role, 'role'),
      ...(typeof created?.platform === 'string' ? {} : devicePlatform ? { platform: devicePlatform } : {}),
      ...(typeof req.body?.makePrimary === 'boolean' && created?.isPrimary === undefined ? { isPrimary: req.body.makePrimary } : {}),
    });
    // 创建回执是新 Bot cwd 的唯一隐式初始化来源：中心仍缺值时按其声明的实际目录
    // 做一次 expectedRevision:0 CAS（等价于创建初始化，不产生第二 revision）；
    // 中心已有值绝不覆盖。不夹网络 await，返回的始终是最新记录。
    if (bot.cwd === undefined && typeof created?.cwd === 'string' && isAbsolutePath(created.cwd)) {
      try {
        bot = store.upsertDeviceBot(deviceId, { botId: bot.botId, name: bot.name }, { kind: 'cwd', expectedRevision: 0, value: created.cwd });
      } catch (err) {
        if (err?.code !== 'REVISION_CONFLICT') throw err;
        // 并发写入已先行：中心值胜出，重读最新记录返回。
        bot = store.upsertDeviceBot(deviceId, { botId: bot.botId, name: bot.name });
      }
    }
    await packages.reconcileDevice(deviceId);
    notify(deviceId);
    scheduleTaskReconcile(deviceId);
    return reply.code(201).send(store.withResolvedModel(bot));
  }, true);
  route('PATCH', '/api/devices/:deviceId/bots/:botId', async req => {
    const { deviceId, botId } = req.params;
    const updated = await bridge.call(deviceId, 'updateBotProfile', {
      botId,
      ...(req.body?.name !== undefined ? { name: req.body.name } : {}),
      ...(req.body?.description !== undefined ? { description: req.body.description } : {}),
    });
    return store.withResolvedModel(store.upsertDeviceBot(deviceId, {
      ...updated,
      deviceId,
      botId,
      ...(typeof updated?.name === 'string' ? { name: updated.name } : typeof updated?.role === 'string' ? { name: updated.role } : {}),
    }));
  }, true);
  route('POST', '/api/devices/:deviceId/bots/:botId/primary', async req => {
    const { deviceId, botId } = req.params;
    const updated = await bridge.call(deviceId, 'setPrimaryBot', { botId });
    return store.withResolvedModel(store.upsertDeviceBot(deviceId, {
      ...updated,
      deviceId,
      botId,
      ...(typeof updated?.name === 'string' ? { name: updated.name } : typeof updated?.role === 'string' ? { name: updated.role } : {}),
      isPrimary: true,
    }));
  }, true);
  route('POST', '/api/devices/:deviceId/bots/:botId/archive', async req => {
    const { deviceId, botId } = req.params;
    const updated = await bridge.call(deviceId, 'archiveBot', { botId });
    return store.withResolvedModel(store.upsertDeviceBot(deviceId, {
      ...updated,
      deviceId,
      botId,
      ...(typeof updated?.name === 'string' ? { name: updated.name } : typeof updated?.role === 'string' ? { name: updated.role } : {}),
      ...(updated?.archivedAt !== undefined ? { archivedAt: updated.archivedAt } : { archivedAt: new Date().toISOString() }),
    }));
  }, true);
  route('POST', '/api/devices/:deviceId/bots/:botId/unarchive', async req => {
    const { deviceId, botId } = req.params;
    const updated = await bridge.call(deviceId, 'unarchiveBot', { botId });
    const bot = store.upsertDeviceBot(deviceId, {
      ...updated,
      deviceId,
      botId,
      ...(typeof updated?.name === 'string' ? { name: updated.name } : typeof updated?.role === 'string' ? { name: updated.role } : {}),
      archivedAt: updated?.archivedAt ?? null,
    });
    scheduleTaskReconcile(deviceId);
    return store.withResolvedModel(bot);
  }, true);
  route('DELETE', '/api/devices/:deviceId/bots/:botId', async (req, reply) => {
    const { deviceId, botId } = req.params;
    await bridge.call(deviceId, 'deleteBot', { botId });
    store.removeDeviceBot(deviceId, botId);

    return reply.code(204).send();
  }, true);
  async function putAvatar(req) {
    const body = validate(avatarWriteSchema, req.body);
    const { deviceId, botId } = req.params;
    if (!store.listDeviceBots(deviceId).some(bot => bot.botId === botId)) {
      const bot = required((await bridge.call(deviceId, 'listBots', {})).find(bot => bot.botId === botId), 'Bot');
      store.upsertDeviceBot(deviceId, { ...bot, name: bot.name ?? bot.role });
    }
    return store.putBotAvatar(deviceId, botId, body.expectedRevision, body.value);
  }
  route('GET', '/api/devices/:deviceId/bots/:botId/avatar', req => store.getBotAvatar(req.params.deviceId, req.params.botId));
  route('PUT', '/api/devices/:deviceId/bots/:botId/avatar', putAvatar, true);
  route('GET', '/api/devices/:deviceId/bots/:botId/cwd', req => store.getBotCwd(req.params.deviceId, req.params.botId));
  route('PUT', '/api/devices/:deviceId/bots/:botId/cwd', req => {
    const body = validate(cwdWriteSchema, req.body);
    if (!isAbsolutePath(body.value)) fail('INVALID_ARGUMENT', 'cwd must be a non-empty absolute path on the target Host');
    return changed(store.putBotCwd(req.params.deviceId, req.params.botId, body.expectedRevision, body.value), req.params.deviceId);
  }, true);
  route('GET', '/api/devices/:deviceId/bots/:botId/model-config', req => store.getBotModelConfig(req.params.deviceId, req.params.botId));
  route('PUT', '/api/devices/:deviceId/bots/:botId/model-config', putBotModelConfig, true);
  const credentialId = assertPublicCredentialId;
  route('GET', '/api/credentials/:id', req => required(store.getCredential(credentialId(req.params.id)), 'Credential'));
  route('PUT', '/api/credentials/:id', req => changed(store.putCredential(credentialId(req.params.id), object(req.body))), true);
  route('DELETE', '/api/credentials/:id', (req, reply) => { store.deleteCredential(credentialId(req.params.id), object(req.body).expectedRevision); notifyAll(); return reply.code(204).send(); }, true);
  route('POST', '/api/artifacts', async (req, reply) => {
    const file = await req.file();
    if (!file) fail('INVALID_ARGUMENT', 'File required');
    if (file.fieldname !== 'file') { file.file.resume(); fail('INVALID_ARGUMENT', 'File required'); }
    async function* content() {
      for await (const chunk of file.file) yield chunk;
      if (file.file.truncated) fail('PAYLOAD_TOO_LARGE', 'Artifact too large');
    }
    return reply.code(201).send(await packages.uploadArtifact(content()));
  }, true);
  route('GET', '/api/capabilities', () => store.listInstallations());
  route('POST', '/api/installations', async (req, reply) => {
    const body = object(req.body);
    if (body.target === 'center' && (body.kind === 'plugin' || body.kind === 'skill')) fail('UNSUPPORTED_TARGET', 'Native plugins and skills run on Hosts');
    if (body.kind === 'skill' && body.source?.type === 'inline') {
      const prepared = await skills.prepareInlineSkill({ displayName: body.displayName, files: body.source.files });
      return reply.code(202).send(await packages.install({
        ...body,
        source: { type: 'artifact', artifactRef: prepared.artifactRef },
        autoEnable: body.autoEnable ?? true,
      }));
    }
    return reply.code(202).send(await packages.install(body));
  }, true);
  route('GET', '/api/installations/:id', req => required(store.getInstallation(req.params.id), 'Installation'));
  route('PATCH', '/api/installations/:id', async req => {
    const body = object(req.body);
    const beforeDevices = store.listBotBindings({ installationId: req.params.id }).map(b => b.deviceId);
    const result = store.renameInstallation(req.params.id, body);
    if (body.visibilityScope !== undefined) {
      const afterDevices = store.listBotBindings({ installationId: req.params.id }).map(b => b.deviceId);
      const affected = new Set([...beforeDevices, ...afterDevices]);
      for (const deviceId of affected) {
        try { await packages.reconcileDevice(deviceId); } finally { notify(deviceId); }
      }
      notifyInstallation(req.params.id);
    }
    return result;
  }, true);
  route('GET', '/api/installations/:id/skill-files', req => skills.readInstallationFiles(req.params.id));
  route('PUT', '/api/installations/:id/skill-files', async req => {
    const body = object(req.body);
    const result = await skills.writeInstallationFiles(req.params.id, body.files, { requestId: body.requestId });
    notifyInstallation(req.params.id);
    return result;
  }, true);
  route('GET', '/api/installations/:id/config', req => store.getInstallationConfig(req.params.id));
  route('GET', '/api/installations/:id/bot-bindings', req => {
    required(store.getInstallation(req.params.id), 'Installation');
    const bindings = {};
    for (const device of listOwnerDevices()) {
      for (const bot of store.listDeviceBots(device.deviceId)) {
        if (bot.archivedAt) continue;
        bindings[`${device.deviceId}:${bot.botId}`] = store.getBotCapability(device.deviceId, bot.botId, req.params.id);
      }
    }
    return { bindings };
  });
  route('PUT', '/api/installations/:id/config', req => {
    const body = object(req.body);
    assertConfigCredentials(store.getInstallationConfig(req.params.id).configSchema, body.globalConfig);
    const result = store.putInstallationConfig(req.params.id, body);
    notifyInstallation(req.params.id);
    // A global config change can invalidate a previous successful enable.
    if (store.getInstallation(req.params.id).enabled) packages.revalidate(req.params.id);
    return result;
  }, true);
  route('GET', '/api/devices/:deviceId/bots/:botId/capabilities', req => {
    const { deviceId, botId } = req.params;
    if (!store.listDeviceBots(deviceId).some(bot => bot.botId === botId)) fail('NOT_FOUND', 'Bot not found');
    return store.listBotCapabilities(deviceId, botId);
  });
  route('GET', '/api/devices/:deviceId/bots/:botId/capabilities/:id', req => store.getBotCapability(req.params.deviceId, req.params.botId, req.params.id));
  route('PUT', '/api/devices/:deviceId/bots/:botId/capabilities/:id', async req => { const { deviceId, botId, id } = req.params; if (execution.hasBuiltin?.(id)) fail('FORBIDDEN', 'Shared built-in capability cannot be toggled per Bot'); const body = object(req.body); assertConfigCredentials(store.getInstallationConfig(id).configSchema, body.overrides); const result = store.putBotCapability(deviceId, botId, id, body); try { await packages.reconcileDevice(deviceId); } finally { notify(deviceId); } return result; }, true);
  function actions(id) {
    const installation = required(store.getInstallation(id), 'Installation');
    const version = required(store.getPackageVersion(installation.packageId, installation.targetVersion), 'Package version');
    return version.manifest.actions || [];
  }
  route('GET', '/api/installations/:id/actions', req => actions(req.params.id));
  async function action(id, name, input) {
    const declared = actions(id).find(item => item.id === name);
    if (!declared) fail('NOT_FOUND', 'Action not declared');
    object(input); text(input.deviceId, 'deviceId'); text(input.botId, 'botId'); text(input.requestId, 'requestId');
    if (!store.isActive(store.getInstallation(id)) || !store.getBotCapability(input.deviceId, input.botId, id).enabled) fail('FORBIDDEN', 'Capability unavailable');
    if (!checkSchema(declared.inputSchema, input.input)) fail('VALIDATION_FAILED', 'Invalid action input');
    const result = await bridge.call(input.deviceId, 'callCapabilityAction', { installationId: id, action: name, request: input });
    if (declared.outputSchema !== undefined && !checkSchema(declared.outputSchema, result.result)) fail('INVALID_STATE', 'Invalid action output');
    return result;
  }
  route('POST', '/api/installations/:id/actions/:action', req => action(req.params.id, req.params.action, req.body), true);
  function findBuiltinHindsightInstallation() {
    const candidates = store.listInstallations().filter(
      inst => inst.packageId === MEMORY_PACKAGE_IDS.hindsight && inst.target === 'host' && inst.kind === 'plugin' && !inst.ownerBot,
    );
    if (candidates.length === 0) return null;
    return candidates.find(inst => store.isActive(inst)) ?? candidates[0];
  }
  function assertHindsightConfigCredentials(config) {
    const hsInst = findBuiltinHindsightInstallation();
    if (hsInst) {
      assertConfigCredentials(store.getInstallationConfig(hsInst.installationId).configSchema, config);
    } else if (typeof config?.apiKeyRef === 'string') {
      assertPublicCredentialId(config.apiKeyRef);
    }
  }
  async function reconcileAffectedDevices(req, affectedDeviceIds) {
    for (const deviceId of affectedDeviceIds) {
      try {
        if (packages?.reconcileDevice) await packages.reconcileDevice(deviceId);
      } catch (err) {
        req.log?.warn?.({ err, deviceId }, 'Memory policy device reconciliation failed');
      } finally {
        notify(deviceId);
      }
    }
  }
  route('GET', '/api/memory-policy', () => store.getMemoryPolicy({ devices: listOwnerDevices() }));
  route('PUT', '/api/memory-policy', async req => {
    const body = validate(putMemoryPolicySchema, object(req.body));
    if (body.hindsightGlobalConfig !== undefined) {
      assertHindsightConfigCredentials(body.hindsightGlobalConfig);
    }
    const { affectedDeviceIds = [], ...view } = store.putMemoryPolicy(body, { devices: listOwnerDevices() });
    await reconcileAffectedDevices(req, affectedDeviceIds);
    return view;
  }, true);
  route('GET', '/api/devices/:deviceId/bots/:botId/memory-policy', req =>
    store.getBotMemoryPolicy(req.params.deviceId, req.params.botId));
  route('PUT', '/api/devices/:deviceId/bots/:botId/memory-policy', async req => {
    const { deviceId, botId } = req.params;
    const body = validate(putBotMemoryPolicySchema, object(req.body));
    if (body.hindsightOverrides !== undefined) {
      assertHindsightConfigCredentials(body.hindsightOverrides);
    }
    const { affectedDeviceIds = [], ...view } = store.putBotMemoryPolicy(deviceId, botId, body);
    await reconcileAffectedDevices(req, affectedDeviceIds);
    return view;
  }, true);
  route('GET', '/api/learning-policy', () => {
    if (typeof learning?.getPolicy !== 'function') fail('NOT_FOUND', 'Learning policy is unavailable');
    return learning.getPolicy();
  });
  route('PUT', '/api/learning-policy', req => {
    if (typeof learning?.putPolicy !== 'function') fail('NOT_FOUND', 'Learning policy is unavailable');
    const body = validate(putLearningPolicySchema, object(req.body));
    return changed(learning.putPolicy(body));
  }, true);
  route('POST', '/api/installations/:id/tools/list', async req => {
    const body = object(req.body); const deviceId = text(body.deviceId, 'deviceId'); const botId = text(body.botId, 'botId');
    if (execution.hasBuiltin?.(req.params.id)) {
      if (!store.listDeviceBots(deviceId).some(bot => bot.botId === botId)) fail('FORBIDDEN', 'Capability unavailable');
      return execution.listTools(deviceId, req.params.id, { botId });
    }
    const installation = required(store.getInstallation(req.params.id), 'Installation');
    if (installation.kind !== 'mcp' || !store.isActive(installation) || !store.listDeviceBots(deviceId).some(bot => bot.botId === botId) || !store.getBotCapability(deviceId, botId, req.params.id).enabled) fail('FORBIDDEN', 'Capability unavailable');
    if (installation.target === 'center') return execution.listTools(deviceId, req.params.id, { botId });
    if (installation.target !== 'host') fail('UNSUPPORTED_TARGET', 'Unsupported MCP target');
    const result = await action(req.params.id, 'listTools', { requestId: randomUUID(), deviceId, botId, input: {} });
    return result.result;
  }, true);
  route('POST', '/api/installations/:id/validate', async req => {
    const body = object(req.body); text(body.deviceId, 'deviceId'); text(body.botId, 'botId');
    if (!actions(req.params.id).some(item => item.id === 'validate')) return { ok: false, message: 'Connection validation is not supported' };
    const result = await action(req.params.id, 'validate', { requestId: randomUUID(), deviceId: body.deviceId, botId: body.botId, input: {} });
    return result.result;
  }, true);
  route('POST', '/api/installations/:id/updates/check', req => packages.checkUpdates(req.params.id), true);
  route('POST', '/api/installations/:id/enable', async (req, reply) => {
    const body = object(req.body);
    const request = { requestId: text(body.requestId, 'requestId') };
    if (body.validationBot !== undefined) {
      const validationBot = object(body.validationBot);
      const deviceId = text(validationBot.deviceId, 'deviceId');
      const botId = text(validationBot.botId, 'botId');
      if (!store.listDeviceBots(deviceId).some(bot => bot.botId === botId)) fail('NOT_FOUND', 'Bot not found');
      request.validationBot = { deviceId, botId };
    }
    return reply.code(202).send(await packages.enable(req.params.id, request));
  }, true);
  for (const [method, path, fn] of [['POST','update','update'],['POST','disable','disable'],['DELETE','','uninstall']]) {
    route(method, `/api/installations/:id${path ? `/${path}` : ''}`, async (req, reply) => reply.code(202).send(await packages[fn](req.params.id, object(req.body))), true);
  }
  route('GET', '/api/installations/:id/deployments', req => store.listDeploymentReceipts(req.params.id));
  route('GET', '/api/operations/:id', req => required(store.getOperation(req.params.id), 'Operation'));
  // Bot-scoped management: same services as the paired-device routes below,
  // owner authority. Skills/learning pass the Bot identity through unchanged.
  const botScope = (req) => {
    const { deviceId, botId } = req.params;
    if (!store.listDeviceBots(deviceId).some((bot) => bot.botId === botId)) fail('NOT_FOUND', 'Bot not found');
    return { deviceId, botId };
  };
  async function unshareForArchive(scope, input) {
    let installationId = typeof input.installationId === 'string' && input.installationId ? input.installationId : null;
    let targetState = null;
    if (!installationId) {
      const list = await skills.review(scope, { action: 'list', includeArchived: true });
      const target = list.items.find((item) =>
        (typeof input.skillId === 'string' && item.skillId === input.skillId)
        || (typeof input.name === 'string' && item.name === input.name)
      );
      installationId = target?.installationId ?? null;
      targetState = target?.state ?? null;
    }
    if (!installationId || targetState === 'archived') return [];
    const affectedDevices = [...new Set(store.listBotBindings({ installationId }).map((b) => b.deviceId))];
    const { changed } = store.unshareInstallationForArchive(installationId, scope.deviceId, scope.botId);
    return changed ? affectedDevices : [];
  }
  async function reconcileUnsharedDevices(affectedDevices, ownerDeviceId) {
    for (const deviceId of affectedDevices) {
      if (deviceId === ownerDeviceId) continue;
      try { await packages.reconcileDevice(deviceId); } finally { notify(deviceId); }
    }
  }
  async function runSkillWithOptionalUnshare(scope, rawBody, run) {
    const body = object(rawBody);
    const { forceUnshare, ...rest } = body;
    if (forceUnshare !== undefined && typeof forceUnshare !== 'boolean') fail('INVALID_ARGUMENT', 'forceUnshare must be boolean');
    const affectedDevices = rest.action === 'archive' && forceUnshare === true
      ? await unshareForArchive(scope, rest)
      : [];
    const result = await run(rest);
    await reconcileUnsharedDevices(affectedDevices, scope.deviceId);
    return result;
  }
  function handleSkillExecute(scope, rawBody, identityExtra = {}) {
    return runSkillWithOptionalUnshare(scope, rawBody, rest => skills.execute({ ...scope, ...identityExtra }, rest));
  }
  function handleSkillReview(scope, rawBody) {
    return runSkillWithOptionalUnshare(scope, rawBody, rest => skills.review(scope, rest));
  }
  route('POST', '/api/devices/:deviceId/bots/:botId/skills', req => handleSkillExecute(botScope(req), req.body, { origin: 'foreground' }), true);
  route('POST', '/api/devices/:deviceId/bots/:botId/skill-reviews', req => handleSkillReview(botScope(req), req.body), true);
  route('POST', '/api/devices/:deviceId/bots/:botId/learning', async req => {
    const body = object(req.body);
    const scope = botScope(req);
    if (body.action === 'curate' || body.action === 'review') {
      const input = {
        action: body.action,
        ...(typeof body.focus === 'string' && body.focus.trim() ? { focus: body.focus.trim() } : {}),
      };
      return await bridge.call(scope.deviceId, 'manageBotLearning', { botId: scope.botId, input });
    }
    // Only the target Host may drive learning jobs directly; the owner may inspect,
    // configure, cancel, or trigger a Host-driven curate/review via bridge above.
    if (!['status', 'configure', 'cancel'].includes(body.action)) fail('FORBIDDEN', 'Learning jobs are driven by the target Host');
    const result = await learning.execute(scope, body);
    if (body.action === 'configure') notify(scope.deviceId);
    return result;
  }, true);
  route('POST', '/api/devices/:deviceId/bots/:botId/installations', req => botManagement.execute(botScope(req), object(req.body), { allowShared: true, callAction: action }), true);
  const oauthInput = req => ({ installationId: req.params.id, deviceId: text(req.body?.deviceId, 'deviceId'), botId: text(req.body?.botId, 'botId') });
  route('POST', '/api/installations/:id/oauth/start', req => oauth.start(oauthInput(req)), true);
  route('GET', '/api/oauth/mcp/flows/:flowId', req => required(oauth.status(req.params.flowId), 'OAuth flow'));
  route('POST', '/api/installations/:id/oauth/logout', async (req, reply) => {
    const input = oauthInput(req);
    await oauth.logout(input);
    await execution.invalidate(input.deviceId, input.botId, input.installationId);
    notify(input.deviceId);
    return reply.code(204).send();
  }, true);
  app.get('/api/oauth/mcp/callback', async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    const state = text(req.query?.state, 'state');
    await oauth.complete({ state, code: req.query?.code, error: req.query?.error, iss: req.query?.iss });
    return reply.type('text/plain; charset=utf-8').send(req.query?.error ? 'Authorization was not completed. You may close this window.' : 'Authorization complete. You may close this window.');
  });
  function snapshot(deviceId) {
    const value = store.getDeviceSnapshot(deviceId, linkUrl);
    for (const id of Object.keys(value.credentials)) assertPublicCredentialId(id);
    if (connectors) value.connectorTools = connectorTools(connectors);
    if (typeof learning?.getDeviceLearningPolicy === 'function') {
      value.learningPolicy = learning.getDeviceLearningPolicy(deviceId);
    }
    return value;
  }
  // Host 配置/部署条件读：标签是进程内随机密钥对 (域, 设备, 正文) 的 HMAC，不含也不可反推
  // 凭据；密钥不落盘，Center 重启后所有标签自然失效，Host 全量重读一次。标签覆盖完整正文，
  // 同一 revision 下 linkUrl、授权、凭据或计划（manifest/lockfile）变化都会换标签。
  const configTagKey = randomBytes(32);
  function configTag(kind, deviceId, value, extra = '') {
    const hmac = createHmac('sha256', configTagKey).update(`${kind}\0${deviceId}\0`);
    if (extra) hmac.update(`${extra}\0`);
    const digest = hmac.update(JSON.stringify(value) ?? 'null').digest('base64url');
    return `"${kind}-${digest}"`;
  }
  function snapshotTagExtra() {
    const version = google?.gateway?.catalogVersion?.();
    return Number.isSafeInteger(version) && version > 0 ? `google-catalog:${version}` : '';
  }
  function configTagMatches(header, tag) {
    // 只认精确标签（允许代理改写的 W/ 前缀）；不接受 "*"，避免未持有标签就被判未变。
    if (typeof header !== 'string' || header.length > 2048) return false;
    return header.split(',').some(part => part.trim().replace(/^W\//, '') === tag);
  }
  /** 已通过设备鉴权（onRequest）后才到这里：未变回 304 空正文，变化或旧 Host（无 If-None-Match）回整包。 */
  function sendHostConfig(req, reply, kind, value, extra = '') {
    const tag = configTag(kind, req.centerDevice.deviceId, value, extra);
    reply.header('ETag', tag).header('Cache-Control', 'no-store');
    if (configTagMatches(req.headers['if-none-match'], tag)) return reply.code(304).send();
    return value;
  }


  function authenticate(req, reply, done) {
    const token = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization || '')?.[1];
    const deviceId = req.headers['x-device-id'];
    const identity = token && typeof deviceId === 'string' && bridge.registry.authenticate(deviceId, token);
    if (!identity || deviceId === bridge.deviceId) return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Device authentication required' } });
    req.centerDevice = { deviceId, token };
    done();
  }
  const host = (method, url, handler, bodyLimit) => app.route({ method, url, onRequest: authenticate, handler, ...(bodyLimit !== undefined ? { bodyLimit } : {}) });
  host('POST', '/api/oauth/token', (req, reply) => {
    const { deviceId } = req.centerDevice;
    const device = bridge.registry.get(deviceId);
    if (!device || device.revokedAt !== null) {
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Device authentication required' } });
    }
    const accessToken = `pboauth_${randomBytes(32).toString('base64url')}`;
    if (!store.issueDeviceOAuthToken(deviceId, sha256(accessToken))) {
      return reply.code(403).send({
        error: { code: 'OAUTH_ACCESS_REVOKED', message: 'Center admin access is disabled for this device' },
      });
    }
    reply.header('Cache-Control', 'no-store');
    return { accessToken, tokenType: 'Bearer', scopes: ['center:admin'] };
  });

  const QR_LOGIN_TTL_MS = 180 * 1000;
  const QR_LOGIN_MAX_ENTRIES = 200;
  const qrChallenges = new Map();
  function pruneQrChallenges(now = Date.now()) {
    for (const [id, entry] of qrChallenges) {
      if (entry.expiresAtMs <= now) qrChallenges.delete(id);
    }
    while (qrChallenges.size >= QR_LOGIN_MAX_ENTRIES) {
      const oldest = qrChallenges.keys().next().value;
      if (!oldest) break;
      qrChallenges.delete(oldest);
    }
  }
  function resolveQrCenterOrigin(req) {
    if (typeof publicUrl === 'string' && publicUrl.trim()) {
      return new URL(publicUrl.trim()).origin;
    }
    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (/^https?:\/\//i.test(rawOrigin)) {
      try { return new URL(rawOrigin).origin; } catch { /* Fall through to INVALID_STATE. */ }
    }
    fail('INVALID_STATE', 'Center public URL is not configured');
  }
  function authenticateQrApprover(req, reply, done) {
    const deviceId = req.headers['x-device-id'];
    const token = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization || '')?.[1];
    if (typeof deviceId === 'string' && token && !token.startsWith('pboauth_')) {
      const identity = bridge.registry.authenticate(deviceId, token);
      if (!identity || deviceId === bridge.deviceId) {
        return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Device authentication required' } });
      }
      if (!store.isDeviceOAuthGrantEnabled(deviceId)) {
        return reply.code(403).send({
          error: { code: 'OAUTH_ACCESS_REVOKED', message: 'Center admin access is disabled for this device' },
        });
      }
      req.oauthDeviceId = deviceId;
      req.centerDevice = { deviceId, token };
      return done();
    }
    return requireOwner(req, reply, done);
  }
  app.post('/api/session/qr', {
    bodyLimit: 4 * 1024,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, (req, reply) => {
    const centerOrigin = resolveQrCenterOrigin(req);
    const now = Date.now();
    pruneQrChallenges(now);
    const challengeId = randomUUID();
    const qrNonce = randomBytes(24).toString('base64url');
    const browserSecret = randomBytes(24).toString('base64url');
    const expiresAtMs = now + QR_LOGIN_TTL_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();
    qrChallenges.set(challengeId, {
      status: 'pending',
      qrNonceHash: sha256Buffer(qrNonce),
      browserSecretHash: sha256Buffer(browserSecret),
      expiresAtMs,
    });
    const qrCode = 'pibotlogin1.' + Buffer.from(JSON.stringify({ u: centerOrigin, id: challengeId, s: qrNonce }), 'utf8').toString('base64url');
    reply.header('Cache-Control', 'no-store');
    return { challengeId, browserSecret, qrCode, expiresAt, ttlSeconds: QR_LOGIN_TTL_MS / 1000 };
  });
  app.post('/api/oauth/qr-approve', {
    onRequest: [authenticateQrApprover, csrfUnlessOAuth],
    bodyLimit: 4 * 1024,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, (req) => {
    const body = object(req.body);
    const challengeId = text(body.challengeId, 'challengeId');
    const qrNonce = text(body.qrNonce, 'qrNonce');
    const challenge = qrChallenges.get(challengeId);
    if (!challenge || challenge.expiresAtMs <= Date.now()) {
      qrChallenges.delete(challengeId);
      fail('NOT_FOUND', 'QR login challenge not found or expired');
    }
    const actual = sha256Buffer(qrNonce);
    if (actual.length !== challenge.qrNonceHash.length || !timingSafeEqual(actual, challenge.qrNonceHash)) {
      fail('FORBIDDEN', 'Invalid QR challenge nonce');
    }
    challenge.status = 'approved';
    return { approved: true };
  });
  app.post('/api/session/qr/:challengeId/claim', {
    bodyLimit: 4 * 1024,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, (req, reply) => {
    const challengeId = text(req.params?.challengeId, 'challengeId');
    const body = object(req.body);
    const browserSecret = text(body.browserSecret, 'browserSecret');
    reply.header('Cache-Control', 'no-store');
    const challenge = qrChallenges.get(challengeId);
    if (!challenge || challenge.expiresAtMs <= Date.now()) {
      qrChallenges.delete(challengeId);
      return { status: 'expired' };
    }
    const actual = sha256Buffer(browserSecret);
    if (actual.length !== challenge.browserSecretHash.length || !timingSafeEqual(actual, challenge.browserSecretHash)) {
      return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'Invalid browser secret' } });
    }
    if (challenge.status !== 'approved') {
      return { status: 'pending' };
    }
    qrChallenges.delete(challengeId);
    req.session.regenerate();
    req.session.set('owner', true);
    req.session.set('passwordVerified', false);
    req.session.set('ownerSessionId', randomBytes(16).toString('base64url'));
    return { status: 'approved', authenticated: true, csrfToken: reply.generateCsrf() };
  });
  registerWebhookRoutes(app, { store, bridge, route, host, publicUrl, notify: deviceId => notify(deviceId, 'webhook-ready') });
  if (connectors) registerConnectorRoutes(app, { owner, mutation, notifyAll, ...connectors });
  if (google) registerGoogleWorkspaceRoutes(app, { route, store, bridge, notifyDevice: notify, notifyAll, learning, packages, publicUrl, google });
  const taskCoordinator = registerTaskRoutes({
    route,
    host,
    store,
    bridge,
    packages,
    notify,
    notifyConfig: deviceId => notify(deviceId),
    notifyTaskReady: deviceId => notify(deviceId, 'task-ready'),
    // Task list invalidation for every authenticated Host stream (tasks are
    // owner-global); only the opaque change cursor travels in the frame.
    notifyTasksChanged: cursor => notifyAll(CENTER_TASKS_CHANGED_EVENT, JSON.stringify({ epoch: cursor.epoch, seq: cursor.seq })),
    isAbsolutePath,
  });
  const scheduleTaskReconcile = (deviceId) => {
    setImmediate(() => {
      void taskCoordinator.reconcilePendingTasks(deviceId).catch(() => {});
    });
  };
  registerPairingRoutes(app, { store, bridge, route, notify, notifyBotDirectoryChanged, publicUrl, deviceRegistration });
  if (vault) registerVaultRoutes(app, { route, host, vault });
  if (files) registerCenterFileRoutes(app, { files, store, bridge, authenticate });
  const antigravityRoutes = registerAntigravityRoutes({ store, bridge, catalog, host, antigravity, changed });
  // Learning start carries a transcript snapshot the service bounds at 8 MiB;
  // this route's body limit sits just above it — never a global raise.
  const LEARNING_BODY_LIMIT = 9 * 1024 * 1024;
  host('GET', '/api/host/events', (req, reply) => {
    const { deviceId, token } = req.centerDevice;
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    reply.raw.write('event: heartbeat\ndata: {}\n\n');
    // Explicit per-connection capability handshake; older clients ignore it.
    reply.raw.write(`event: ${CENTER_HOST_CAPABILITIES_EVENT}\ndata: ${HOST_EVENT_CAPABILITIES}\n\n`);
    const set = streams.get(deviceId) || new Set(); const stream = { reply: reply.raw, token }; set.add(stream); streams.set(deviceId, set);
    scheduleTaskReconcile(deviceId);
    const timer = setInterval(() => { if (!bridge.registry.authenticate(deviceId, token)) return reply.raw.end(); reply.raw.write('event: heartbeat\ndata: {}\n\n'); }, 15000);
    reply.raw.on('error', () => reply.raw.destroy());
    reply.raw.on('close', () => { clearInterval(timer); set.delete(stream); if (!set.size) streams.delete(deviceId); });
  });
  host('POST', '/api/host/bootstrap', async req => {
    const body = object(req.body); const id = req.centerDevice.deviceId;
    if (body.deviceId !== id || body.capabilityProtocol !== 1 || !Array.isArray(body.bots) || body.bots.some(bot => !bot || bot.deviceId !== id || typeof bot.botId !== 'string' || !bot.botId || typeof bot.name !== 'string')) fail('INVALID_ARGUMENT', 'Invalid bootstrap');
    const platform = req.centerDevice.platform ?? bridge.registry.get(id)?.platform;
    const bots = body.bots
      .filter(bot => typeof bot.isPrimary === 'boolean')
      .map(bot => (typeof bot.platform === 'string' || !platform ? bot : { ...bot, platform }));
    store.replaceDeviceBots(id, bots, { bumpRevision: true });
    await packages.reconcileDevice(id);
    scheduleTaskReconcile(id);
    // snapshotTag 与 GET /api/host/snapshot 的 ETag 同口径；旧 Host 忽略该字段。
    const value = snapshot(id);
    return { snapshot: value, snapshotTag: configTag('snapshot', id, value, snapshotTagExtra()) };
  });
  host('POST', '/api/host/bots-sync', async req => {
    const body = object(req.body); const id = req.centerDevice.deviceId;
    if (body.deviceId !== id || !Array.isArray(body.bots)) fail('INVALID_ARGUMENT', 'Invalid bots sync');
    const known = new Set(store.listDeviceBots(id).map(bot => bot.botId));
    const platform = req.centerDevice.platform ?? bridge.registry.get(id)?.platform;
    const bots = body.bots.map(bot => (typeof bot?.platform === 'string' || !platform ? bot : { ...bot, platform }));
    const result = store.replaceDeviceBots(id, bots, { bumpRevision: false });
    if (body.bots.some(bot => !known.has(bot.botId))) {
      await packages.reconcileDevice(id);
      notify(id);
    }
    scheduleTaskReconcile(id);
    return result;
  });
  app.post('/api/host/reading-sync', {
    onRequest: authenticate,
    bodyLimit: 256 * 1024,
    config: { rateLimit: { hook: 'preHandler', max: 120, timeWindow: '1 minute', keyGenerator: req => req.centerDevice.deviceId } },
  }, (req, reply) => {
    const body = validate(readingSyncSchema, req.body);
    if (body.botGroups !== undefined && !isValidReadingBotGroups(body.botGroups)) {
      fail('VALIDATION_FAILED', 'Invalid input');
    }
    // Credentials may have changed while the request body was in flight.
    const { deviceId, token } = req.centerDevice;
    const device = bridge.registry.authenticate(deviceId, token);
    if (!device) fail('UNAUTHENTICATED', 'Device authentication required');
    reply.header('Cache-Control', 'no-store');
    return store.syncReading(device, body);
  });
  host('GET', '/api/host/bot-presets', botPresets);
  host('GET', '/api/host/bot-directory', req => {
    const epoch = typeof req.query?.epoch === 'string' && req.query.epoch.length > 0 ? req.query.epoch : undefined;
    const rawSinceSeq = typeof req.query?.sinceSeq === 'string' ? req.query.sinceSeq.trim() : '';
    const sinceSeq = /^\d+$/.test(rawSinceSeq) ? Number(rawSinceSeq) : undefined;
    return store.getBotSync({ epoch, sinceSeq, devices: listHostDirectoryDevices() });
  });
  if (google?.accounts) {
    // The setup wizard reads readiness; configuring clients and grants remains owner-only.
    host('GET', '/api/host/google/status', async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const status = await google.accounts.status();
      const assistant = typeof store?.getGoogleAssistant === 'function' ? store.getGoogleAssistant() : null;
      return {
        ...status,
        assistant: assistant ? {
          enabled: Boolean(assistant.enabled),
          deviceId: assistant.deviceId,
          botId: assistant.botId,
          mode: assistant.mode,
          accounts: Array.isArray(assistant.accounts) ? [...assistant.accounts] : [],
        } : null,
      };
    });
  }
  host('GET', '/api/host/model-picker', modelPicker);
  host('GET', '/api/host/providers/:id/auth', async req => {
    const providerId = req.params.id;
    const authorized = store.listDeviceBots(req.centerDevice.deviceId).some(bot => {
      const modelRef = store.getBotModelConfig(req.centerDevice.deviceId, bot.botId).effective.modelRef;
      return modelRef?.startsWith(providerId + '/');
    });
    if (!authorized) fail('FORBIDDEN', 'Provider is not assigned to this device');
    return catalog.getAuth(providerId);
  });
  host('PUT', '/api/host/model-stars', setModelStar);
  host('GET', '/api/host/connection', req => ({ protocol: 1, deviceId: req.centerDevice.deviceId, linkUrl }));
  host('GET', '/api/host/devices/:deviceId/runtime-status', req => {
    const device = bridge.listDevices().find(item => item.deviceId === req.params.deviceId);
    if (!device) fail('NOT_FOUND', 'Device not found');
    return store.getDeviceRuntimeStatus(device.deviceId, device.online);
  });
  host('GET', '/api/host/devices/:deviceId/bots/:botId/avatar', req => store.getBotAvatar(req.params.deviceId, req.params.botId));
  host('PUT', '/api/host/devices/:deviceId/bots/:botId/avatar', putAvatar);
  host('GET', '/api/host/devices/:deviceId/bots/:botId/cwd', req => store.getBotCwd(req.params.deviceId, req.params.botId));
  host('PUT', '/api/host/devices/:deviceId/bots/:botId/cwd', req => {
    const body = validate(cwdWriteSchema, req.body);
    if (!isAbsolutePath(body.value)) fail('INVALID_ARGUMENT', 'cwd must be a non-empty absolute path on the target Host');
    return changed(store.putBotCwd(req.params.deviceId, req.params.botId, body.expectedRevision, body.value), req.params.deviceId);
  });
  host('GET', '/api/host/devices/:deviceId/bots/:botId/model-config', req => store.getBotModelConfig(req.params.deviceId, req.params.botId));
  host('PUT', '/api/host/devices/:deviceId/bots/:botId/model-config', putBotModelConfig);
  host('GET', '/api/host/devices/:deviceId/bots/:botId/capabilities', req => {
    const { deviceId, botId } = req.params;
    if (!store.listDeviceBots(deviceId).some(bot => bot.botId === botId)) fail('NOT_FOUND', 'Bot not found');
    return store.listBotCapabilities(deviceId, botId);
  });
  host('GET', '/api/host/devices/:deviceId/bots/:botId/capabilities/:id', req => store.getBotCapability(req.params.deviceId, req.params.botId, req.params.id));
  host('PUT', '/api/host/devices/:deviceId/bots/:botId/capabilities/:id', async req => {
    const { deviceId, botId, id } = req.params;
    if (execution.hasBuiltin?.(id)) fail('FORBIDDEN', 'Shared built-in capability cannot be toggled per Bot');
    const body = object(req.body);
    assertConfigCredentials(store.getInstallationConfig(id).configSchema, body.overrides);
    const result = store.putBotCapability(deviceId, botId, id, body);
    try { await packages.reconcileDevice(deviceId); } finally { notify(deviceId); }
    return result;
  });
  host('POST', '/api/host/devices/:deviceId/bots/:botId/skills', req => handleSkillExecute(botScope(req), req.body, { origin: 'foreground' }));
  host('POST', '/api/host/devices/:deviceId/bots/:botId/skill-reviews', req => {
    const scope = botScope(req);
    if (scope.deviceId !== req.centerDevice.deviceId) fail('FORBIDDEN', 'Device mismatch');
    return handleSkillReview(scope, req.body);
  });
  host('POST', '/api/host/devices/:deviceId/bots/:botId/skills/usage', req => {
    const scope = botScope(req);
    if (scope.deviceId !== req.centerDevice.deviceId) fail('FORBIDDEN', 'Device mismatch');
    return skills.reportUse(scope, object(req.body));
  });
  host('POST', '/api/host/devices/:deviceId/bots/:botId/learning', async req => {
    const scope = botScope(req);
    // The learning job's agent.run callbacks are handed to the initiating
    // Host; a forged cross-device source must never drive another Host's jobs.
    if (scope.deviceId !== req.centerDevice.deviceId) fail('FORBIDDEN', 'Device mismatch');
    const body = object(req.body);
    const result = await learning.execute(scope, body);
    if (body.action === 'configure') notify(scope.deviceId);
    return result;
  }, LEARNING_BODY_LIMIT);
  host('POST', '/api/host/devices/:deviceId/bots/:botId/installations', req => botManagement.execute(botScope(req), object(req.body), { callAction: action }));
  host('GET', '/api/host/snapshot', async (req, reply) => sendHostConfig(req, reply, 'snapshot', snapshot(req.centerDevice.deviceId), snapshotTagExtra()));
  host('POST', '/api/host/receipt', (req, reply) => {
    const body = object(req.body);
    if (body.deviceId !== req.centerDevice.deviceId) fail('FORBIDDEN', 'Device mismatch');
    if (!Number.isSafeInteger(body.revision) || body.revision < 0 || !runtimeStatuses.includes(body.status)) fail('INVALID_ARGUMENT', 'Invalid runtime receipt');
    if (body.appliedRevision != null && (!Number.isSafeInteger(body.appliedRevision) || body.appliedRevision < 0 || body.appliedRevision > body.revision)) fail('INVALID_ARGUMENT', 'Invalid runtime receipt');
    if (body.bots !== undefined && (!Array.isArray(body.bots) || body.bots.length > 500)) fail('INVALID_ARGUMENT', 'Invalid runtime receipt');
    if (body.capabilityErrors !== undefined && (!Array.isArray(body.capabilityErrors) || body.capabilityErrors.length > 500)) fail('INVALID_ARGUMENT', 'Invalid runtime receipt');
    store.putRuntimeReceipt({
      deviceId: body.deviceId, revision: body.revision, status: body.status, error: runtimeError(body.error),
      appliedRevision: body.appliedRevision ?? null,
      bots: (body.bots ?? []).map(runtimeBotReceipt),
      capabilityErrors: (body.capabilityErrors ?? []).map(runtimeCapabilityError),
    });
    return reply.code(204).send();
  });
  host('GET', '/api/host/deployments', async (req, reply) => sendHostConfig(req, reply, 'deployments', await packages.listDeploymentPlans(req.centerDevice.deviceId)));
  host('POST', '/api/host/deployments/receipt', async (req, reply) => {
    const body = object(req.body), deviceId = req.centerDevice.deviceId;
    const plan = store.listDeploymentPlans(deviceId).find(p => p.installationId === body.installationId);
    if (body.deviceId !== deviceId || !plan || plan.operationId !== body.operationId || plan.planId !== body.planId || plan.desiredRevision !== body.desiredRevision) fail('FORBIDDEN', 'Deployment not assigned');
    if (!['queued', 'downloading', 'preparing', 'waiting-idle', 'activating', 'applied', 'failed', 'removed'].includes(body.phase) || !['ready', 'disconnected', 'needs-auth', 'unsupported', 'disabled'].includes(body.health) || (body.appliedRevision !== null && (!Number.isSafeInteger(body.appliedRevision) || body.appliedRevision < 0)) || (body.actualVersion !== null && typeof body.actualVersion !== 'string')) fail('INVALID_ARGUMENT', 'Invalid deployment receipt');
    if (['applied', 'removed'].includes(body.phase) && body.appliedRevision !== plan.desiredRevision) fail('INVALID_ARGUMENT', 'Deployment revision mismatch');
    if (body.phase === 'applied' && ['install', 'update', 'enable'].includes(plan.action) && body.actualVersion !== plan.targetVersion) fail('INVALID_ARGUMENT', 'Deployment version mismatch');
    store.putDeploymentReceipt({ ...body, error: body.error ? { code: 'INTERNAL_ERROR', message: 'Deployment failed' } : null });
    const operation = store.getOperation(plan.operationId);
    if (operation && operation.target === 'host' && operation.deviceIds.length && !['applied', 'removed', 'failed'].includes(operation.phase)) {
      const receipts = store.listDeploymentReceipts(plan.installationId);
      const matched = operation.deviceIds.map(id => {
        const current = store.listDeploymentPlans(id).find(p => p.installationId === plan.installationId && p.operationId === operation.operationId);
        return current && receipts.find(r => r.deviceId === id && r.operationId === operation.operationId && r.planId === current.planId && r.desiredRevision === current.desiredRevision);
      });
      if (matched.some(receipt => receipt?.phase === 'failed')) store.updateOperation(operation.operationId, { phase: 'failed', error: { code: 'INTERNAL_ERROR', message: 'Deployment failed' } });
      else if (matched.every(receipt => receipt && ['applied', 'removed'].includes(receipt.phase))) packages.setOperationPhase(operation.operationId, operation.action === 'uninstall' ? 'removed' : 'applied', null);
    }
    return reply.code(204).send();
  });
  host('POST', '/api/host/turns/prepare', async req => {
    const body = validate(prepareTurnSchema, object(req.body));
    return turns.prepareTurn(req.centerDevice.deviceId, body);
  });
  host('POST', '/api/host/turns/confirm', async req => {
    const body = validate(confirmTurnSchema, object(req.body));
    return turns.confirmTurn(req.centerDevice.deviceId, body);
  });
  host('POST', '/api/host/turns/restore', async req => {
    const body = validate(restoreTurnSchema, object(req.body));
    return turns.restoreTurn(req.centerDevice.deviceId, body);
  });
  host('GET', '/api/host/artifacts/:artifactRef', async (req, reply) => {
    const plans = store.listDeploymentPlans(req.centerDevice.deviceId);
    const admissionId = req.query?.admissionId;
    if (!plans.some(plan => plan.artifactRef === req.params.artifactRef)) {
      if (typeof admissionId !== 'string' || !(await turns.isArtifactAuthorized(req.centerDevice.deviceId, req.params.artifactRef, admissionId))) {
        fail('FORBIDDEN', 'Artifact not assigned');
      }
    }
    return reply.type('application/octet-stream').send(Buffer.from(await packages.readArtifact(req.params.artifactRef)));
  });
  function validateToolCallerOptions(body) {
    for (const key of ['backgroundProactive', 'interactiveApproval']) {
      if (body[key] !== undefined && typeof body[key] !== 'boolean') fail('INVALID_ARGUMENT', `${key} must be boolean`);
    }
    if (body.acceptLanguage !== undefined && (typeof body.acceptLanguage !== 'string' || !/^[\x20-\x7e]{0,256}$/.test(body.acceptLanguage))) {
      fail('INVALID_ARGUMENT', 'Invalid acceptLanguage');
    }
  }
  async function withToolSignal(reply, run) {
    const controller = new AbortController();
    const cancel = () => { if (!reply.raw.writableFinished) controller.abort(); };
    reply.raw.once('close', cancel);
    try { return await run(controller.signal); }
    finally { reply.raw.off('close', cancel); }
  }
  host('POST', '/api/host/capabilities/:installationId/tools/list', req => {
    const body = object(req.body);
    validateToolCallerOptions(body);
    return execution.listTools(req.centerDevice.deviceId, req.params.installationId, body);
  });
  host('POST', '/api/host/capabilities/:installationId/tools/call', (req, reply) => {
    const body = object(req.body);
    text(body.callId, 'callId');
    text(body.name, 'name');
    object(body.args);
    validateToolCallerOptions(body);
    const { deviceId } = req.centerDevice;
    const { installationId } = req.params;
    return execution.hasBuiltin?.(installationId)
      ? withToolSignal(reply, signal => execution.callTool(deviceId, installationId, { ...body, signal }))
      : execution.callTool(deviceId, installationId, body);
  }, GOOGLE_TOOL_CALL_BODY_LIMIT);
  host('POST', '/api/host/capabilities/:installationId/tools/approval', (req, reply) => {
    const body = object(req.body);
    const { botId, callId, challengeId, choice, cancelled } = body;
    if (Object.keys(body).some(key => !['botId', 'callId', 'challengeId', 'choice', 'cancelled'].includes(key))) {
      fail('INVALID_ARGUMENT', 'Unexpected tool approval field');
    }
    assertId(botId, 'botId');
    assertId(callId, 'callId');
    assertId(challengeId, 'challengeId');
    if (cancelled !== undefined && typeof cancelled !== 'boolean') fail('INVALID_ARGUMENT', 'cancelled must be boolean');
    if ((choice === undefined && cancelled !== true) || (choice !== undefined &&
      (typeof choice !== 'string' || !choice.trim() || !choice.isWellFormed() || choice.length > 256))) {
      fail('INVALID_ARGUMENT', 'Invalid approval choice');
    }
    return withToolSignal(reply, signal => execution.resumeToolApproval(
      req.centerDevice.deviceId, req.params.installationId, { botId, callId, challengeId, choice, cancelled, signal },
    ));
  }, 4 * 1024);
  const operations = createOperations?.({
    store, packages, bridge, execution, skills, learning, botManagement, catalog, notify, notifyAll, notifyInstallation, publicUrl, action, files,
    amap: connectors?.amap, mijia: connectors?.mijia,
    connectorTools: () => connectors && connectorTools(connectors),
    // Invoke the same domain callback, not a synthetic HTTP request or an owner session.
    owner: (method, path, input) => invokeOwnerAction(ownerActions, method, path, input),
  });
  if (operations) {
    app.post('/api/host/operations/call', {
      onRequest: authenticate, bodyLimit: 256 * 1024,
      config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: req => req.centerDevice?.deviceId ?? req.ip } },
    }, async (req) => {
      const { deviceId } = req.centerDevice;
      const body = object(req.body);
      const name = text(body.name, 'name');
      const isTaxi = TAXI_OPERATIONS.has(name);
      const allowedFields = isTaxi ? ['botId', 'name', 'args', 'taxiConversationId'] : ['botId', 'name', 'args'];
      if (Object.keys(body).some(key => !allowedFields.includes(key))) fail('INVALID_ARGUMENT', 'Unexpected field');
      const botId = text(body.botId, 'botId');
      const hasTaxiConversation = isTaxi && Object.hasOwn(body, 'taxiConversationId') && body.taxiConversationId !== undefined;
      if (hasTaxiConversation) assertId(body.taxiConversationId, 'taxiConversationId');
      const args = object(body.args);
      const activeBot = store.isDeviceOAuthGrantEnabled(deviceId)
        ? store.listDeviceBots(deviceId).find(bot => bot.botId === botId && !bot.archivedAt)
        : null;
      if (!activeBot) {
        fail('FORBIDDEN', 'Device management permission and an active local Bot are required');
      }
      const actor = { kind: 'bot', deviceId, botId };
      if (isTaxi) {
        if (hasTaxiConversation) {
          const primaryConversationId = typeof activeBot.primaryConversationId === 'string' && activeBot.primaryConversationId.trim() !== ''
            ? activeBot.primaryConversationId
            : null;
          if (!primaryConversationId || body.taxiConversationId !== primaryConversationId) {
            fail('FORBIDDEN', 'Taxi conversation does not match the active Bot primary conversation');
          }
          actor.conversationId = primaryConversationId;
        } else if (TAXI_WRITE_OPERATIONS.has(name)) {
          fail('FORBIDDEN', 'Verified primary chat conversation is required for taxi order or cancel requests');
        }
      }
      return operations.call(actor, name, args);
    });
  }
  return { operations, notifyAll, notifyInstallation, notifyDevice: notify, close() { closed = true; unsubscribeBotDirectoryStore?.(); unsubscribeBridgeDirectory?.(); antigravityRoutes.close(); taskCoordinator.close?.(); for (const set of streams.values()) for (const stream of set) stream.reply.end(); streams.clear(); } };
}
