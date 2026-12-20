import { randomUUID } from 'node:crypto';
import { mapCall } from './maps.js';
import { fail, remote } from './remote.js';

const ttl = 5 * 60_000;
const caller = actor => JSON.stringify([actor.kind, actor.deviceId, actor.botId, actor.clientId, actor.grantId]);
const hasState = value => typeof value?.businessData === 'string' && value.businessData.trim();
const scenes = {
  plan: 'amap_car_plan', point: 'amap_car_point', order: 'amap_car_order',
  list: 'amap_car_order_list', cancel: 'amap_car_cancel_confirm',
};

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
    if (hasState(value)) secrets.push(value.businessData);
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
    const fields = Object.entries(value).filter(([key]) => !/business.?data|cardScene|token|key|password|credential|secret|signature|cookie|auth|instruction|context|session|__proto__|order_?id/i.test(key));
    const view = Object.fromEntries(fields.map(([key, item]) => [key, visit(item)]).filter(([, item]) => item !== undefined));
    const orderNumber = value.orderId ?? value.order_id;
    if (typeof orderNumber === 'string' || typeof orderNumber === 'number') view.orderNumber = visit(orderNumber);
    if (rememberOrder && hasState(value) && (value.cardScene === scenes.order || !value.cardScene && card.cardScene === scenes.list)) {
      view.orderId = rememberOrder(value, view);
    }
    return view;
  }
  return visit(card);
}

function summary(view) {
  const text = JSON.stringify(view, null, 2);
  if (text === '{}' || text.length > 16000) fail('AMAP_UNAVAILABLE');
  return text;
}

export function openAmap({ requireKey }) {
  let controller = new AbortController();
  let pending, submitting = false;
  const plans = new Map(), orders = new Map();
  function reset() {
    controller.abort();
    controller = new AbortController();
    pending = undefined;
    plans.clear();
    orders.clear();
  }
  function context(feature) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    return { feature, signal, key: requireKey(feature) };
  }
  async function taxi(name, args) {
    const ctx = context('taxi');
    const value = await remote(ctx, name, { agent_name: 'PiBot', ...args });
    if (ctx.signal.aborted) fail('STALE_INPUT');
    const card = findCard(value);
    if (!card || !Object.values(scenes).includes(card.cardScene)) fail('AMAP_UNAVAILABLE');
    return card;
  }
  function lookup(item, id, actor) {
    if (!item || item.id !== id || item.expiresAt <= Date.now() || item.caller !== caller(actor)) fail('STALE_INPUT');
    return item;
  }
  function ticket(card, actor) {
    return { id: randomUUID(), caller: caller(actor), expiresAt: Date.now() + ttl, businessData: card.businessData, cardScene: card.cardScene };
  }
  function rememberOrder(item) {
    if (orders.size >= 100) orders.delete(orders.keys().next().value);
    orders.set(item.id, item);
    return item.id;
  }
  function readPending() {
    if (pending && pending.expiresAt <= Date.now()) pending = undefined;
    if (!pending) return { pending: null };
    const { id, action, summary, expiresAt } = pending;
    return { pending: { id, action, summary, expiresAt } };
  }
  function propose(item, action) {
    requireKey('taxi');
    if (submitting || readPending().pending) fail('CONFLICT');
    pending = { ...item, id: randomUUID(), action };
    plans.delete(item.caller);
    return { status: 'pending', expiresAt: item.expiresAt, message: '尚未提交。请本人到中心管理 → 连接器 → 高德刷新并核对确认。' };
  }
  return {
    reset, pending: readPending,
    async map(name, input) {
      const ctx = context('map');
      const result = await mapCall(ctx, name, input);
      if (ctx.signal.aborted) fail('STALE_INPUT');
      return result;
    },
    async plan(input, actor) {
      requireKey('taxi');
      if (submitting) fail('CONFLICT');
      const owner = caller(actor);
      const point = input.pointId && lookup(plans.get(owner), input.pointId, actor);
      if (point && point.cardScene !== scenes.point) fail('STALE_INPUT');
      const args = planArguments(input, point);
      for (const [key, plan] of plans) if (plan.expiresAt <= Date.now()) plans.delete(key);
      if (!plans.has(owner) && plans.size >= 100) fail('CONFLICT');
      const current = { expiresAt: Date.now() + ttl };
      plans.set(owner, current);
      if (pending?.action === 'create' && pending.caller === owner) pending = undefined;
      const card = await taxi('get_taxi_service', args);
      if (plans.get(owner) !== current) fail('STALE_INPUT');
      if (!hasState(card) || ![scenes.point, scenes.plan].includes(card.cardScene)) fail('AMAP_UNAVAILABLE');
      const details = display(card);
      const { pointId, ...request } = input;
      const text = summary(details);
      const latest = { ...ticket(card, actor), summary: `请求条件：${JSON.stringify(request)}\n高德返回：${text}` };
      plans.set(owner, latest);
      return { [card.cardScene === scenes.point ? 'pointId' : 'planId']: latest.id, details, expiresAt: latest.expiresAt };
    },
    async query({ orderId, scene }, actor) {
      if (orderId && scene === '列表' || !orderId && scene === '详情') fail('INVALID_ARGUMENT');
      const args = orderId ? { scene: '详情', businessData: lookup(orders.get(orderId), orderId, actor).businessData } : { scene: scene ?? '' };
      const card = await taxi('query_orders', args);
      if (![scenes.order, scenes.list].includes(card.cardScene)) fail('AMAP_UNAVAILABLE');
      return display(card, (order, view) => rememberOrder({ ...ticket(order, actor), summary: summary(view) }));
    },
    requestOrder(id, actor) {
      const item = lookup(plans.get(caller(actor)), id, actor);
      if (item.cardScene !== scenes.plan) fail('STALE_INPUT');
      const receipt = propose(item, 'create');
      // A lookup handle only. It cannot resolve until the vendor confirms an order.
      pending.orderId = randomUUID();
      return { ...receipt, orderId: pending.orderId, message: `${receipt.message} 仅在确认下单成功后可用 orderId 查详情。` };
    },
    requestCancel(id, actor) {
      const target = lookup(orders.get(id), id, actor);
      const result = propose(target, 'cancel');
      for (const [key, order] of orders) if (order.businessData === target.businessData) orders.delete(key);
      return result;
    },
    async decision({ id, approve }) {
      requireKey('taxi');
      if (typeof approve !== 'boolean') fail('INVALID_ARGUMENT');
      if (!pending || pending.id !== id || pending.expiresAt <= Date.now() || submitting) fail('STALE_INPUT');
      // Consume before the first await. Unknown outcomes require a fresh query, not a replay.
      const item = pending;
      pending = undefined;
      if (!approve) return { status: 'rejected', pending: null };
      submitting = true;
      try {
        const { businessData, cardScene } = item;
        const card = item.action === 'cancel'
          ? await taxi('cancel_order', { businessData })
          : await taxi('confirm_order', { businessData, cardScene });
        if (item.action === 'create' && card.cardScene === scenes.order && hasState(card)) {
          rememberOrder({ id: item.orderId, caller: item.caller, expiresAt: Date.now() + ttl, businessData: card.businessData,
            cardScene: card.cardScene, summary: `${item.summary}\n高德订单：${summary(display(card))}` });
        }
        if (item.action === 'cancel' && card.cardScene === scenes.cancel && hasState(card)) {
          pending = { id: randomUUID(), action: 'confirmCancel', expiresAt: Date.now() + ttl,
            cardScene: card.cardScene, businessData: card.businessData,
            summary: `${item.summary}\n高德取消提示：${summary(display(card))}` };
          return { status: 'confirmCancel', ...readPending() };
        }
        const accepted = card.cardScene === scenes.order || item.action !== 'create' && card.cardScene === scenes.list;
        return { status: accepted ? 'submitted' : 'unknown', pending: null };
      } catch (error) {
        return { status: error.code === 'AMAP_AUTH_REQUIRED' ? 'failed' : 'unknown', pending: null };
      } finally {
        submitting = false;
      }
    },
  };
}
