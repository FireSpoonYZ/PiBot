import { randomBytes } from 'node:crypto';
import { WEBHOOK_NAME_MAX, WEBHOOK_INSTRUCTION_MAX, validWebhookText } from '../center-contract/webhookFields.js';
import {
  GOOGLE_ASSISTANT_POLL_HEADER,
  GOOGLE_ASSISTANT_POLL_VALUE,
} from '../center-contract/google-workspace.js';
import {
  MAX_DISPATCH_ANSWER_CHARS,
  MCP_DISPATCH_CAPABILITY_HEADER,
  MCP_DISPATCH_SESSION_ISOLATION,
} from './data/dispatch.js';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_ARGUMENT', 'Expected an object');
  return value;
}
function fields(value, allowed) {
  object(value);
  if (Object.keys(value).some(key => !allowed.includes(key))) fail('INVALID_ARGUMENT', 'Unknown field');
  return value;
}
function text(value, name, max) {
  if (!validWebhookText(value, max)) fail('INVALID_ARGUMENT', `Invalid ${name}`);
  return value;
}
function routeInput(value, create = false) {
  const body = fields(value, ['name', 'deviceId', 'botId', 'instruction', 'enabled']);
  const enabled = create && body.enabled === undefined ? true : body.enabled;
  if (typeof enabled !== 'boolean') fail('INVALID_ARGUMENT', 'Invalid enabled');
  return {
    name: text(body.name, 'name', WEBHOOK_NAME_MAX).trim(),
    instruction: text(body.instruction, 'instruction', WEBHOOK_INSTRUCTION_MAX),
    enabled,
    ...(create || body.deviceId !== undefined ? { deviceId: text(body.deviceId, 'deviceId', 128) } : {}),
    ...(create || body.botId !== undefined ? { botId: text(body.botId, 'botId', 128) } : {}),
  };
}
function errorInput(value) {
  fields(value, ['code', 'message']);
  if (typeof value.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(value.code) || typeof value.message !== 'string') {
    fail('INVALID_ARGUMENT', 'Invalid webhook error');
  }
  return { code: value.code, message: value.message.slice(0, 200) };
}
function receiptResultInput(value) {
  const body = fields(value, ['submissionId', 'answerText']);
  let submissionId;
  if (body.submissionId !== undefined && body.submissionId !== null) {
    if (typeof body.submissionId === 'number' && Number.isSafeInteger(body.submissionId) && body.submissionId >= 0) {
      submissionId = String(body.submissionId);
    } else {
      submissionId = text(body.submissionId, 'submissionId', 128);
    }
  }
  if (typeof body.answerText !== 'string' || body.answerText.length > MAX_DISPATCH_ANSWER_CHARS || !body.answerText.isWellFormed()) {
    fail('INVALID_ARGUMENT', 'Invalid webhook receipt answerText');
  }
  return {
    ...(submissionId !== undefined ? { submissionId } : {}),
    answerText: body.answerText,
  };
}
function receiptInput(value) {
  const body = fields(value, ['status', 'error', 'admission', 'result']);
  if (!['queued', 'running', 'succeeded', 'failed', 'cancelled'].includes(body.status)) fail('INVALID_ARGUMENT', 'Invalid webhook receipt');
  let admission;
  if (body.admission === null) admission = null;
  else if (body.admission !== undefined) {
    fields(body.admission, ['phase', 'error']);
    if (!['queued', 'checking', 'synchronizing', 'failed'].includes(body.admission.phase)) fail('INVALID_ARGUMENT', 'Invalid webhook admission');
    admission = {
      phase: body.admission.phase,
      ...(body.admission.error == null ? {} : { error: errorInput(body.admission.error) }),
    };
  }
  let result;
  if (body.result !== undefined && body.result !== null) {
    if (body.status !== 'succeeded') fail('INVALID_ARGUMENT', 'Webhook receipt result is only allowed for succeeded status');
    result = receiptResultInput(body.result);
  }
  return {
    status: body.status,
    error: body.error == null ? null : errorInput(body.error),
    admission,
    ...(result !== undefined ? { result } : {}),
  };
}
function stopInput(value) {
  const body = fields(value, ['botId', 'stopEpoch']);
  if (!Number.isSafeInteger(body.stopEpoch) || body.stopEpoch <= 0) fail('INVALID_ARGUMENT', 'Invalid stopEpoch');
  return { botId: text(body.botId, 'botId', 128), stopEpoch: body.stopEpoch };
}

// Sort object keys without recursion: even a deeply nested, size-bounded JSON body is untrusted.
function stablePayload(payload) {
  object(payload);
  const chunks = [];
  const stack = [{ value: payload }];
  while (stack.length) {
    const item = stack.pop();
    if (typeof item === 'string') { chunks.push(item); continue; }
    const value = item.value;
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'number' && !Number.isFinite(value)) fail('INVALID_ARGUMENT', 'Invalid JSON number');
      chunks.push(JSON.stringify(value));
      continue;
    }
    const array = Array.isArray(value);
    const keys = array ? Object.keys(value) : Object.keys(value).sort();
    chunks.push(array ? '[' : '{');
    stack.push(array ? ']' : '}');
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index];
      stack.push({ value: value[key] });
      if (!array) stack.push(JSON.stringify(key) + ':');
      if (index > 0) stack.push(',');
    }
  }
  return chunks.join('');
}
const bearer = req => /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization || '')?.[1];

function pollOptionsFromRequest(req) {
  const raw = req.headers?.[MCP_DISPATCH_CAPABILITY_HEADER];
  const mcpDispatch = typeof raw === 'string' && raw.trim() === MCP_DISPATCH_SESSION_ISOLATION
    ? MCP_DISPATCH_SESSION_ISOLATION
    : null;
  const rawAssistant = req.headers?.[GOOGLE_ASSISTANT_POLL_HEADER];
  const googleAssistantBatch = typeof rawAssistant === 'string'
    && rawAssistant.trim() === GOOGLE_ASSISTANT_POLL_VALUE;
  return { mcpDispatch, googleAssistantBatch };
}

export function registerWebhookRoutes(app, { store, bridge, route, host, publicUrl, notify }) {
  const present = value => ({ ...value, url: new URL(`/api/webhooks/${value.id}/events`, publicUrl).href });
  const changed = value => { notify(value.deviceId); return present(value); };
  route('GET', '/api/webhooks', () => ({ items: store.listWebhookRoutes().map(present) }));
  route('POST', '/api/webhooks', (req, reply) => {
    const input = routeInput(req.body, true);
    const device = bridge.registry.get(input.deviceId);
    if (!device || device.revokedAt !== null || input.deviceId === bridge.deviceId) fail('NOT_FOUND', 'Device not found');
    if (!store.listDeviceBots(input.deviceId).some(bot => bot.botId === input.botId)) fail('BOT_NOT_FOUND', 'Bot not found');
    const token = randomBytes(32).toString('base64url');
    const value = store.createWebhookRoute(input, token);
    return reply.code(201).send({ route: changed(value), token });
  }, true);
  route('PUT', '/api/webhooks/:id', req => {
    const input = routeInput(req.body, false);
    const existing = store.getWebhookRoute(req.params.id);
    const targetDeviceId = input.deviceId ?? existing.deviceId;
    const targetBotId = input.botId ?? existing.botId;
    if (input.deviceId !== undefined || input.botId !== undefined) {
      const device = bridge.registry.get(targetDeviceId);
      if (!device || device.revokedAt !== null || targetDeviceId === bridge.deviceId) fail('NOT_FOUND', 'Device not found');
      if (!store.listDeviceBots(targetDeviceId).some(bot => bot.botId === targetBotId)) fail('BOT_NOT_FOUND', 'Bot not found');
    }
    const updated = store.updateWebhookRoute(req.params.id, {
      ...input,
      deviceId: targetDeviceId,
      botId: targetBotId,
    });
    if (existing.deviceId !== updated.deviceId) notify(existing.deviceId);
    return changed(updated);
  }, true);
  route('POST', '/api/webhooks/:id/rotate-token', req => {
    fields(req.body, []);
    const token = randomBytes(32).toString('base64url');
    return { route: changed(store.rotateWebhookToken(req.params.id, token)), token };
  }, true);
  route('DELETE', '/api/webhooks/:id', (req, reply) => {
    const value = store.deleteWebhookRoute(req.params.id);
    notify(value.deviceId);
    return reply.code(204).send();
  }, true);
  route('GET', '/api/webhooks/:id/events', req => ({ items: store.listWebhookEvents(req.params.id) }));

  app.post('/api/webhooks/:id/events', {
    bodyLimit: 64 * 1024,
    onRequest(req, _reply, done) {
      store.authenticateWebhookRoute(req.params.id, bearer(req));
      if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') fail('INVALID_ARGUMENT', 'Content-Type must be application/json');
      done();
    },
    preHandler: app.rateLimit({ max: 30, timeWindow: 60 * 1000, keyGenerator: req => req.params.id }),
  }, (req, reply) => {
    const key = text(req.headers['idempotency-key'], 'Idempotency-Key', 200);
    const { event, created } = store.acceptWebhookEvent(req.params.id, bearer(req), key, stablePayload(req.body));
    if (created) notify(event.deviceId);
    return reply.code(202).send({ eventId: event.id, status: event.status });
  });

  host('POST', '/api/host/webhook-events/poll', req => {
    const body = fields(req.body, ['cursor']);
    return store.pollWebhookEvents(req.centerDevice.deviceId, body.cursor, Date.now(), pollOptionsFromRequest(req));
  });
  host('POST', '/api/host/webhook-events/stop', req => {
    const deviceId = req.centerDevice.deviceId;
    const result = store.stopWebhookEvents(deviceId, stopInput(req.body));
    notify(deviceId);
    return result;
  });
  host('POST', '/api/host/webhook-events/:id/receipt', req =>
    store.reportWebhookEvent(req.centerDevice.deviceId, req.params.id, receiptInput(req.body)));
}
