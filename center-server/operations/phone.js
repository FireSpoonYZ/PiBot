import { operations, expressOperations, locationOperations } from '../../center-contract/operations/phone.js';
import { operationCatalog } from '../../center-contract/operations/index.js';
import { digest } from '../../host-core/message-protocol.js';
import { controlMethodTimeoutMs, PHONE_APP_METHOD } from '../../host-core/remote-control-protocol.js';

const fail = code => { throw Object.assign(new Error(code), { code }); };
const knownErrors = new Set([
  'INVALID_ARGUMENT', 'REQUEST_CONFLICT', 'RUNTIME_BUSY', 'RESPONSE_TOO_LARGE',
  'PHONE_APPS_DISABLED', 'PHONE_APPS_UNAVAILABLE', 'PHONE_APP_UNSUPPORTED',
  'PHONE_APP_REJECTED', 'PHONE_WRITE_UNCONFIRMED',
  'PHONE_LOCATION_PERMISSION', 'PHONE_LOCATION_OFF', 'PHONE_LOCATION_UNAVAILABLE',
  'PHONE_LOCATION_TIMEOUT', 'PHONE_LOCATION_CANCELLED',
]);

function writeKey(actor, requestId) {
  const identity = actor.kind === 'bot' ? [actor.deviceId, actor.botId] : [actor.clientId];
  if (!identity.every(id => typeof id === 'string' && id.trim())) fail('FORBIDDEN');
  return digest([actor.kind, ...identity, requestId]);
}

async function invoke(bridge, deviceId, params) {
  let reply;
  try {
    reply = await bridge.call(deviceId, PHONE_APP_METHOD, params);
  } catch (error) {
    if (error.code === 'DEVICE_OFFLINE' || error.code === 'OFFLINE') fail('DEVICE_OFFLINE');
    if (error.code === 'CONTROL_UNAVAILABLE') fail('PHONE_APP_UNSUPPORTED');
    if (error.code === 'INVALID_ARGUMENT' && error.outcome === 'not-sent') fail('INVALID_ARGUMENT');
    if (params.writeKey && error.outcome !== 'not-sent') fail('PHONE_WRITE_UNCONFIRMED');
    fail('PHONE_APPS_UNAVAILABLE');
  }
  if (reply?.ok === true && reply.data && typeof reply.data === 'object' && !Array.isArray(reply.data)) return reply.data;
  if (reply?.ok === false && knownErrors.has(reply.code)) fail(reply.code);
  fail(params.writeKey ? 'PHONE_WRITE_UNCONFIRMED' : 'PHONE_APPS_UNAVAILABLE');
}

// Include offline phones in selection: a reconnect must not silently change a write target.
const phones = bridge => bridge.listDirectoryDevices().filter(device => device.platform === 'android');

function phoneHandlers(bridge, definitions) {
  const handlers = {};
  for (const { name, readOnly } of definitions) {
    if (name === 'phone_apps_list') continue;
    handlers[name] = async ({ deviceId, requestId, ...args }, actor) => {
      if (name === 'phone_express_detail' && !Object.keys(args).length) fail('INVALID_ARGUMENT');
      const devices = phones(bridge);
      if (!deviceId && devices.length > 1) fail('PHONE_DEVICE_REQUIRED');
      const target = deviceId ? devices.find(d => d.deviceId === deviceId) : devices[0];
      if (!target) fail('NOT_FOUND');
      if (!target.online) fail('DEVICE_OFFLINE');
      const params = { name, args };
      if (!readOnly) {
        params.writeKey = writeKey(actor, requestId);
        params.expiresAt = Date.now() + controlMethodTimeoutMs(PHONE_APP_METHOD);
      }
      const result = await invoke(bridge, target.deviceId, params);
      return { deviceId: target.deviceId, ...(readOnly ? {} : { requestId }), result };
    };
  }
  return handlers;
}

export const createExpressHandlers = ({ bridge }) => phoneHandlers(bridge, expressOperations);
export const createLocationHandlers = ({ bridge }) => phoneHandlers(bridge, locationOperations);

export function createHandlers({ bridge }) {
  const handlers = phoneHandlers(bridge, operations);
  handlers.phone_apps_list = async (_, actor) => ({
    devices: await Promise.all(phones(bridge).map(async ({ deviceId, name, online }) => {
      const device = { deviceId, name, online };
      if (!online) return { ...device, state: 'offline', tools: [] };
      try {
        const status = await invoke(bridge, deviceId, { name: 'phone_apps_list', args: {} });
        const tools = operationCatalog.filter(op => op.name.startsWith('phone_') && op.name !== 'phone_apps_list'
          && (actor.kind === 'bot' || actor.scopes.includes(op.scope)) && status.tools?.includes(op.name));
        return { ...device, state: status.state, tools: tools.map(op => op.name) };
      } catch (error) {
        return { ...device, state: error.code === 'PHONE_APP_UNSUPPORTED' ? 'unsupported' : 'unavailable', tools: [] };
      }
    })),
  });
  return handlers;
}
