import { randomUUID } from 'node:crypto';
import { mapCall } from './maps.js';
import { fail, remote } from './remote.js';

const ttl = 5 * 60_000;
const maxPlans = 100;
const maxPendings = 100;
const maxOrders = 200;
const hasState = value => typeof value?.businessData === 'string' && value.businessData.trim().length > 0;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (value, max = 256) => (
  typeof value === 'string' && value.isWellFormed() && value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= max
);
const isCancelAction = action => action === 'cancel' || action === 'confirmCancel';
const scenes = {
  plan: 'amap_car_plan', point: 'amap_car_point', order: 'amap_car_order',
  list: 'amap_car_order_list', cancel: 'amap_car_cancel_confirm',
};

function parsePublicOrigin(publicUrl) {
  if (publicUrl === undefined || publicUrl === null || publicUrl === '') return null;
  if (typeof publicUrl !== 'string') fail('INVALID_ARGUMENT');
  let parsed;
  try { parsed = new URL(publicUrl); } catch { fail('INVALID_ARGUMENT'); }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username || parsed.password || parsed.search || parsed.hash ||
      (parsed.pathname !== '/' && parsed.pathname !== '')) {
    fail('INVALID_ARGUMENT');
  }
  return parsed.origin;
}

function parseResetScope(scope) {
  if (scope === undefined || scope === 'all') return { map: true, taxi: true };
  if (scope === 'map') return { map: true, taxi: false };
  if (scope === 'taxi') return { map: false, taxi: true };
  fail('INVALID_ARGUMENT');
}

function planArguments(input, point) {
  const { pointId, ...args } = input;
  if (args.arrival_time && args.departure_time) fail('INVALID_ARGUMENT');
  const time = args.arrival_time || args.departure_time;
  if (time) {
    const iso = time.replace(' ', 'T') + ':00.000Z';
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== iso || date.getTime() <= Date.now() + 8 * 3600_000) fail('INVALID_ARGUMENT');
  }
  const [min, max] = args.price_range ?? ['', ''];
  if (min && max && Number(min) > Number(max)) fail('INVALID_ARGUMENT');
  return {
    departure_time: '', arrival_time: '', vehicle_type: [], vehicle_brands: [], price_range: ['', ''],
    price_reference: '', power_source: '', vehicle_body: [], incar_environment: [], driver_requirements: [],
    route_requirements: [], waypoints: [], ...args, businessData: point?.businessData ?? '',
  };
}

// A scene and its opaque context must be siblings. Don't combine fields across cards.
function findCard(value) {
  if (!value || typeof value !== 'object') return;
  if (typeof value.cardScene === 'string') return value;
  const cards = Object.values(value).map(findCard).filter(Boolean);
  if (cards.length === 1) return cards[0];
}

// Keep display fields, not wire contexts, credentials, or vendor instructions. Drop
// duplicate occurrences of opaque values too (e.g. embedded inside a text block).
function display(card, rememberOrder) {
  const secrets = [];
  const collect = value => {
    if (!value || typeof value !== 'object') return;
    if (hasState(value)) secrets.push(value.businessData.trim());
    Object.values(value).forEach(collect);
  };
  collect(card);
  function visit(value) {
    if (typeof value === 'string') {
      if (/business.?data|【模型引导】|https?:\/\/|bearer\s/i.test(value) || secrets.some(secret => value.includes(secret))) return;
      return value;
    }
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(visit).filter(item => item !== undefined);
    const fields = Object.entries(value).filter(([key]) =>
      !/business.?data|cardScene|token|key|password|credential|secret|signature|cookie|auth|instruction|context|session|__proto__|constructor|prototype|order_?id/i.test(key));
    const view = Object.fromEntries(fields.map(([key, item]) => [key, visit(item)]).filter(([, item]) => item !== undefined));
    const orderNumber = value.orderId ?? value.order_id;
    if (view.orderNumber === undefined && (typeof orderNumber === 'string' || typeof orderNumber === 'number')) {
      const safeOrderNumber = visit(orderNumber);
      if (safeOrderNumber !== undefined && String(safeOrderNumber).trim() !== '') view.orderNumber = safeOrderNumber;
    }
    if (rememberOrder && hasState(value) && (value.cardScene === scenes.order || (!value.cardScene && card.cardScene === scenes.list))) {
      view.orderId = rememberOrder(value, view);
    }
    return view;
  }
  return visit(card);
}

function hasContent(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasContent);
  return Object.values(value).some(hasContent);
}

function summary(view) {
  if (!hasContent(view)) fail('AMAP_UNAVAILABLE');
  const text = JSON.stringify(view, null, 2);
  if (text === '{}' || text.length > 16000) fail('AMAP_UNAVAILABLE');
  return text;
}

function extractOrderNumber(view) {
  if (!view || typeof view !== 'object') return null;
  const raw = view.orderNumber ?? view.orderNo ?? view.order_no;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const value = String(raw).trim();
  return value || null;
}

function cancelTargetOf(item) {
  const tokens = new Set();
  if (typeof item.businessData === 'string' && item.businessData) tokens.add(item.businessData);
  if (typeof item.originalBusinessData === 'string' && item.originalBusinessData) tokens.add(item.originalBusinessData);
  return { orderNumber: item.orderNumber ?? null, tokens };
}

function sameOrderTarget(a, b) {
  if (a.orderNumber && b.orderNumber && a.orderNumber === b.orderNumber) return true;
  for (const token of a.tokens) if (b.tokens.has(token)) return true;
  return false;
}

function botScopeKey(deviceId, botId, conversationId) {
  return JSON.stringify(['bot', deviceId, botId, conversationId ?? null]);
}

function toPublicPending(item) {
  if (!item) return null;
  const out = {
    id: item.id,
    proposalId: item.proposalId,
    action: item.action,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
    source: { ...item.source },
    summary: item.summary,
    details: structuredClone(item.details),
  };
  if (item.request !== undefined) out.request = structuredClone(item.request);
  if (item.order !== undefined) out.order = structuredClone(item.order);
  return out;
}

export function openAmap({ requireKey, publicUrl }) {
  const reviewOrigin = parsePublicOrigin(publicUrl);
  let mapController = new AbortController();
  let taxiController = new AbortController();
  let mapEpoch = 0;
  let taxiEpoch = 0;
  const plans = new Map();
  const orders = new Map();
  const pendings = new Map();
  const submittingScopes = new Set();
  const cancelingTargets = new Set();

  function reset(scope = 'all') {
    const target = parseResetScope(scope);
    if (target.map) {
      mapEpoch += 1;
      mapController.abort();
      mapController = new AbortController();
    }
    if (target.taxi) {
      taxiEpoch += 1;
      taxiController.abort();
      taxiController = new AbortController();
      plans.clear();
      orders.clear();
      pendings.clear();
      submittingScopes.clear();
      cancelingTargets.clear();
    }
  }

  function resolveScope(actor, write) {
    if (!actor || typeof actor !== 'object') fail('FORBIDDEN');
    if (actor.kind === 'bot') {
      if (!validId(actor.deviceId) || !validId(actor.botId)) fail('FORBIDDEN');
      const hasConv = actor.conversationId !== undefined && actor.conversationId !== null;
      if (hasConv && !validId(actor.conversationId)) fail('FORBIDDEN');
      if (write && !hasConv) fail('FORBIDDEN');
      const conversationId = hasConv ? actor.conversationId : null;
      return {
        kind: 'bot',
        key: botScopeKey(actor.deviceId, actor.botId, conversationId),
        source: conversationId
          ? { kind: 'bot', deviceId: actor.deviceId, botId: actor.botId, conversationId }
          : null,
      };
    }
    if (actor.kind === 'oauth') {
      if (!validId(actor.clientId)) fail('FORBIDDEN');
      // Read non-enumerable grantId directly; never spread actor.
      const hasGrant = actor.grantId !== undefined && actor.grantId !== null;
      if (hasGrant && !validId(actor.grantId)) fail('FORBIDDEN');
      if (write && !hasGrant) fail('FORBIDDEN');
      if (write && !reviewOrigin) fail('INVALID_STATE');
      const grantId = hasGrant ? actor.grantId : null;
      return {
        kind: 'oauth',
        key: JSON.stringify(['oauth', actor.clientId, grantId]),
        source: { kind: 'oauth', clientId: actor.clientId },
      };
    }
    fail('FORBIDDEN');
  }

  function context(feature) {
    const featureController = feature === 'map' ? mapController : taxiController;
    const signal = AbortSignal.any([featureController.signal, AbortSignal.timeout(20000)]);
    return { feature, signal, resetSignal: featureController.signal, key: requireKey(feature) };
  }

  async function taxi(name, args, epoch = taxiEpoch) {
    const ctx = context('taxi');
    try {
      const value = await remote(ctx, name, { agent_name: 'PiBot', ...args });
      if (taxiEpoch !== epoch || ctx.signal.aborted) fail('STALE_INPUT');
      const card = findCard(value);
      if (!card || !Object.values(scenes).includes(card.cardScene)) fail('AMAP_UNAVAILABLE');
      return card;
    } catch (error) {
      if (taxiEpoch !== epoch || ctx.resetSignal.aborted) fail('STALE_INPUT');
      throw error;
    }
  }

  function prunePlans() {
    const now = Date.now();
    for (const [key, item] of plans) if (item.expiresAt <= now) plans.delete(key);
  }

  function prunePendings() {
    const now = Date.now();
    for (const [key, item] of pendings) if (item.expiresAt <= now) pendings.delete(key);
  }

  function lookupPlan(id, scope) {
    if (!validId(id, 128)) fail('STALE_INPUT');
    const item = plans.get(scope.key);
    if (!item || item.id !== id || item.expiresAt <= Date.now() || item.scopeKey !== scope.key) fail('STALE_INPUT');
    return item;
  }

  function lookupOrder(id, scope) {
    if (!validId(id, 128)) fail('STALE_INPUT');
    const item = orders.get(id);
    if (!item || item.scopeKey !== scope.key) fail('STALE_INPUT');
    // Touch LRU position; confirmed/queried orders do not expire with the 5-minute quote TTL.
    orders.delete(id);
    orders.set(id, item);
    return item;
  }

  function rememberOrder(item) {
    if (orders.has(item.id)) orders.delete(item.id);
    else if (orders.size >= maxOrders) orders.delete(orders.keys().next().value);
    orders.set(item.id, item);
    return item.id;
  }

  function forgetMatchingOrders(item) {
    const target = cancelTargetOf(item);
    for (const [key, order] of orders) {
      if (sameOrderTarget(cancelTargetOf(order), target)) orders.delete(key);
    }
  }

  function hasConflictingCancel(target) {
    for (const item of pendings.values()) {
      if (isCancelAction(item.action) && sameOrderTarget(cancelTargetOf(item), target)) return true;
    }
    for (const active of cancelingTargets) {
      if (sameOrderTarget(active, target)) return true;
    }
    return false;
  }

  function hasInFlightCancel(target) {
    for (const active of cancelingTargets) {
      if (sameOrderTarget(active, target)) return true;
    }
    return false;
  }

  function findPendingById(id) {
    for (const item of pendings.values()) if (item.id === id) return item;
    return null;
  }

  function readPending(query) {
    prunePendings();
    if (!isObject(query)) return { pending: null };
    if (typeof query.proposalId === 'string' && query.proposalId &&
        query.deviceId === undefined && query.botId === undefined && query.conversationId === undefined) {
      for (const item of pendings.values()) {
        if (item.proposalId === query.proposalId && item.source.kind === 'oauth') {
          return { pending: toPublicPending(item) };
        }
      }
      return { pending: null };
    }
    if (query.proposalId === undefined &&
        typeof query.deviceId === 'string' && query.deviceId &&
        typeof query.botId === 'string' && query.botId &&
        typeof query.conversationId === 'string' && query.conversationId) {
      return { pending: toPublicPending(pendings.get(botScopeKey(query.deviceId, query.botId, query.conversationId))) };
    }
    return { pending: null };
  }

  function reservePendingSlot(scope) {
    prunePendings();
    if (submittingScopes.has(scope.key) || pendings.has(scope.key) || pendings.size >= maxPendings) {
      fail('CONFLICT');
    }
  }

  return {
    reset,
    pending: readPending,
    async map(name, input) {
      const epoch = mapEpoch;
      const ctx = context('map');
      try {
        const result = await mapCall(ctx, name, input);
        if (mapEpoch !== epoch || ctx.signal.aborted) fail('STALE_INPUT');
        return result;
      } catch (error) {
        if (mapEpoch !== epoch || ctx.resetSignal.aborted) fail('STALE_INPUT');
        throw error;
      }
    },
    async plan(input, actor) {
      requireKey('taxi');
      const scope = resolveScope(actor, false);
      if (submittingScopes.has(scope.key)) fail('CONFLICT');
      const point = input.pointId && lookupPlan(input.pointId, scope);
      if (point && point.cardScene !== scenes.point) fail('STALE_INPUT');
      const args = planArguments(input, point);
      prunePlans();
      if (!plans.has(scope.key) && plans.size >= maxPlans) fail('CONFLICT');
      const epoch = taxiEpoch;
      const current = { expiresAt: Date.now() + ttl };
      plans.set(scope.key, current);
      prunePendings();
      if (pendings.get(scope.key)?.action === 'create') pendings.delete(scope.key);
      let card;
      try {
        card = await taxi('get_taxi_service', args, epoch);
      } catch (error) {
        if (taxiEpoch === epoch && plans.get(scope.key) === current) plans.delete(scope.key);
        throw error;
      }
      if (taxiEpoch !== epoch || plans.get(scope.key) !== current || current.expiresAt <= Date.now()) {
        if (taxiEpoch === epoch && plans.get(scope.key) === current) plans.delete(scope.key);
        fail('STALE_INPUT');
      }
      if (!hasState(card) || ![scenes.point, scenes.plan].includes(card.cardScene)) {
        plans.delete(scope.key);
        fail('AMAP_UNAVAILABLE');
      }
      const details = display(card);
      const { pointId: _pointId, ...rawRequest } = input;
      const request = display(rawRequest);
      let text;
      try {
        text = summary(details);
      } catch (error) {
        if (taxiEpoch === epoch && plans.get(scope.key) === current) plans.delete(scope.key);
        throw error;
      }
      const latest = {
        id: randomUUID(),
        scopeKey: scope.key,
        source: scope.source,
        expiresAt: Date.now() + ttl,
        businessData: card.businessData,
        cardScene: card.cardScene,
        request,
        details,
        summary: `请求条件：${JSON.stringify(request)}\n高德返回：${text}`,
      };
      plans.set(scope.key, latest);
      return { [card.cardScene === scenes.point ? 'pointId' : 'planId']: latest.id, details, expiresAt: latest.expiresAt };
    },
    async query({ orderId, scene } = {}, actor) {
      requireKey('taxi');
      const scope = resolveScope(actor, false);
      if ((orderId && scene === '列表') || (!orderId && scene === '详情')) fail('INVALID_ARGUMENT');
      const args = orderId
        ? { scene: '详情', businessData: lookupOrder(orderId, scope).businessData }
        : { scene: scene ?? '' };
      const epoch = taxiEpoch;
      const card = await taxi('query_orders', args, epoch);
      if (taxiEpoch !== epoch) fail('STALE_INPUT');
      if (![scenes.order, scenes.list].includes(card.cardScene)) fail('AMAP_UNAVAILABLE');
      const staged = [];
      const result = display(card, (orderCard, view) => {
        const cleanView = structuredClone(view);
        const id = randomUUID();
        staged.push({
          id,
          scopeKey: scope.key,
          source: scope.source,
          businessData: orderCard.businessData,
          cardScene: orderCard.cardScene,
          orderNumber: extractOrderNumber(cleanView),
          order: cleanView,
          details: cleanView,
          summary: summary(cleanView),
        });
        return id;
      });
      for (const entry of staged) rememberOrder(entry);
      return result;
    },
    requestOrder(id, actor) {
      requireKey('taxi');
      const scope = resolveScope(actor, true);
      const item = lookupPlan(id, scope);
      if (item.cardScene !== scenes.plan) fail('STALE_INPUT');
      reservePendingSlot(scope);
      const now = Date.now();
      const proposalId = randomUUID();
      const orderId = randomUUID();
      const entry = {
        id: randomUUID(),
        proposalId,
        scopeKey: scope.key,
        source: scope.source,
        action: 'create',
        createdAt: now,
        expiresAt: item.expiresAt,
        businessData: item.businessData,
        cardScene: item.cardScene,
        // Lookup handle only. It cannot resolve until the vendor confirms an order.
        orderId,
        request: item.request,
        details: item.details,
        summary: item.summary,
      };
      plans.delete(scope.key);
      pendings.set(scope.key, entry);
      if (scope.kind === 'oauth') {
        const reviewUrl = `${reviewOrigin}/ride/${proposalId}`;
        return {
          status: 'pending',
          proposalId,
          orderId,
          expiresAt: entry.expiresAt,
          reviewUrl,
          message: '尚未提交。请本人打开 reviewUrl 登录中心核对实际报价并确认或拒绝；仅在确认下单成功后可用 orderId 查详情。',
        };
      }
      return {
        status: 'pending',
        proposalId,
        orderId,
        expiresAt: entry.expiresAt,
        message: '尚未提交。请在当前对话中的打车确认卡核对实际报价并确认或拒绝；仅在确认下单成功后可用 orderId 查详情。',
      };
    },
    requestCancel(id, actor) {
      requireKey('taxi');
      const scope = resolveScope(actor, true);
      const target = lookupOrder(id, scope);
      reservePendingSlot(scope);
      const targetInfo = cancelTargetOf(target);
      if (hasConflictingCancel(targetInfo)) fail('CONFLICT');
      const now = Date.now();
      const proposalId = randomUUID();
      const entry = {
        id: randomUUID(),
        proposalId,
        scopeKey: scope.key,
        source: scope.source,
        action: 'cancel',
        createdAt: now,
        expiresAt: now + ttl,
        businessData: target.businessData,
        originalBusinessData: target.businessData,
        cardScene: target.cardScene,
        orderNumber: target.orderNumber,
        order: target.order,
        details: target.details,
        summary: target.summary,
      };
      pendings.set(scope.key, entry);
      if (scope.kind === 'oauth') {
        const reviewUrl = `${reviewOrigin}/ride/${proposalId}`;
        return {
          status: 'pending',
          proposalId,
          expiresAt: entry.expiresAt,
          reviewUrl,
          message: '尚未提交。请本人打开 reviewUrl 登录中心核对订单并确认或拒绝取消。',
        };
      }
      return {
        status: 'pending',
        proposalId,
        expiresAt: entry.expiresAt,
        message: '尚未提交。请在当前对话中的打车确认卡核对订单并确认或拒绝取消。',
      };
    },
    async decision({ id, approve }) {
      requireKey('taxi');
      if (!validId(id, 128) || typeof approve !== 'boolean') fail('INVALID_ARGUMENT');
      prunePendings();
      const item = findPendingById(id);
      if (!item || submittingScopes.has(item.scopeKey)) fail('STALE_INPUT');
      const cancelLock = approve && isCancelAction(item.action) ? cancelTargetOf(item) : null;
      if (cancelLock && hasInFlightCancel(cancelLock)) fail('CONFLICT');
      // Consume synchronously before the first await. Unknown outcomes require a fresh query, not a replay.
      pendings.delete(item.scopeKey);
      if (!approve) return { status: 'rejected', pending: null };
      const epoch = taxiEpoch;
      submittingScopes.add(item.scopeKey);
      if (cancelLock) cancelingTargets.add(cancelLock);
      if (isCancelAction(item.action)) forgetMatchingOrders(item);
      try {
        const { businessData, cardScene } = item;
        const card = item.action === 'cancel'
          ? await taxi('cancel_order', { businessData }, epoch)
          : await taxi('confirm_order', { businessData, cardScene }, epoch);
        if (taxiEpoch !== epoch) return { status: 'unknown', pending: null };
        if (item.action === 'create' && card.cardScene === scenes.order && hasState(card)) {
          const view = display(card);
          let orderSummary = null;
          try { orderSummary = summary(view); } catch {}
          if (orderSummary) {
            rememberOrder({
              id: item.orderId,
              scopeKey: item.scopeKey,
              source: item.source,
              businessData: card.businessData,
              cardScene: card.cardScene,
              orderNumber: extractOrderNumber(view),
              order: view,
              details: view,
              summary: `${item.summary}\n高德订单：${orderSummary}`,
            });
          }
        }
        if (isCancelAction(item.action) && card.cardScene === scenes.cancel && hasState(card)) {
          if (Date.now() < item.expiresAt) {
            const feeDetails = display(card);
            let feeSummary = null;
            try { feeSummary = summary(feeDetails); } catch {}
            if (feeSummary && !pendings.has(item.scopeKey)) {
              const now = Date.now();
              const next = {
                id: randomUUID(),
                proposalId: item.proposalId,
                scopeKey: item.scopeKey,
                source: item.source,
                action: 'confirmCancel',
                createdAt: now,
                expiresAt: now + ttl,
                cardScene: card.cardScene,
                businessData: card.businessData,
                originalBusinessData: item.originalBusinessData ?? item.businessData,
                orderNumber: item.orderNumber ?? extractOrderNumber(feeDetails),
                order: item.order,
                details: feeDetails,
                summary: `${item.summary}\n高德取消提示：${feeSummary}`,
              };
              pendings.set(next.scopeKey, next);
              return { status: 'confirmCancel', pending: toPublicPending(next) };
            }
          }
          return { status: 'unknown', pending: null };
        }
        const accepted = card.cardScene === scenes.order || (item.action !== 'create' && card.cardScene === scenes.list);
        return { status: accepted ? 'submitted' : 'unknown', pending: null };
      } catch (error) {
        if (taxiEpoch !== epoch) return { status: 'unknown', pending: null };
        return { status: error.code === 'AMAP_AUTH_REQUIRED' ? 'failed' : 'unknown', pending: null };
      } finally {
        if (taxiEpoch === epoch) {
          submittingScopes.delete(item.scopeKey);
          if (cancelLock) {
            forgetMatchingOrders(item);
            cancelingTargets.delete(cancelLock);
          }
        }
      }
    },
  };
}
