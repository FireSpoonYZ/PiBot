import test from 'node:test';
import assert from 'node:assert/strict';
import { openAmap } from '../../center-server/amap/index.js';
import { openOperations } from '../../center-server/operations/index.js';

const bot = { kind: 'bot', deviceId: 'host', botId: 'bot' };
const oauth = { kind: 'oauth', clientId: 'client', scopes: ['pibot:taxi:read', 'pibot:taxi:write'] };
const ride = { origin: '甲站', destination: '乙站', origin_city: '某市', destination_city: '某市' };
const plan = { cardScene: 'amap_car_plan', businessData: 'opaque-plan', price: 42, selected: ['经济'] };
const order = { cardScene: 'amap_car_order', businessData: 'opaque-order', origin: '甲站', destination: '乙站', status: '待接单' };
const point = { latitude: 30, longitude: 110, coordinateSystem: 'WGS84' };

function fixture(t) {
  const key = 'synthetic-only';
  const calls = [], replies = [], requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { hostname, pathname, searchParams } = new URL(url);
    assert.equal(searchParams.get('key'), key);
    assert.equal(init.redirect, 'error');
    if (hostname === 'restapi.amap.com') {
      assert.equal(pathname, '/v3/assistant/coordinate/convert');
      assert.equal(searchParams.get('coordsys'), 'gps');
      assert.equal(searchParams.get('locations'), '110.000000,30.000000');
      return Response.json({ status: '1', locations: '110.001,30.002' });
    }
    assert.equal(hostname, 'mcp.amap.com');
    if (init.method === 'GET') return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(init.body);
    const respond = result => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') return respond({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } });
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method === 'tools/list') return respond({ tools: replies.shift() });
    assert.equal(method, 'tools/call');
    assert.equal(pathname, params.name.startsWith('maps_') ? '/mcp' : '/rest/amap_car/dev/mcp');
    calls.push(params.name);
    requests.push(params.arguments);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return respond({ content: [{ type: 'text', text: JSON.stringify(reply) }] });
  });
  const amap = openAmap({ requireKey: () => key });
  const ops = openOperations({
    owner: assert.fail, bridge: { call: assert.fail }, store: { acceptDispatchMessage: assert.fail, getDispatchMessage: assert.fail },
    amap, connectorTools: () => ({ amap: true, taxi: true }),
  });
  const call = (name, args, actor = bot) => ops.call(actor, name, args);
  return { amap, call, calls, requests, replies };
}

test('Amap converts GPS before sending fixed map calls and rejects unknown personal-map schemas', async t => {
  const { call, calls, requests, replies } = fixture(t);
  const route = { origin: point, destination: { ...point, coordinateSystem: 'GCJ02' } };
  await assert.rejects(call('amap_direction_walking', route, oauth), { code: 'FORBIDDEN' });
  await assert.rejects(call('amap_direction_walking', { ...route, origin: '110,30' }), { code: 'INVALID_ARGUMENT' });
  replies.push({ distance: '500' });
  await call('amap_direction_walking', route);
  assert.deepEqual(requests[0], { origin: '110.001,30.002', destination: '110.000000,30.000000' });
  assert.match((await call('amap_navigation', { destination: point })).url, /to=110.001,30.002&/);
  replies.push([]);
  await assert.rejects(call('amap_personal_map', { name: '行程', days: [{ description: '首日', points: [{ name: '甲', location: point }] }] }), { code: 'UNSUPPORTED_TARGET' });
  replies.push({ message: 'synthetic-only' });
  await assert.rejects(call('amap_weather', { city: '某市' }), { code: 'AMAP_UNAVAILABLE', message: 'AMAP_UNAVAILABLE' });
  assert.deepEqual(calls, ['maps_direction_walking', 'maps_weather']);
});

test('Amap point choice, revised booking and one-shot owner decision use only the correct card', async t => {
  const { call, calls, requests, replies, amap } = fixture(t);
  replies.push({ cardScene: 'amap_car_point', businessData: 'opaque-point', candidates: ['甲站东门'] }, plan,
    { ...plan, businessData: 'opaque-new', price: 51 }, order);
  const { pointId } = await call('taxi_plan', ride);
  const selected = { ...ride, origin: '甲站东门', departure_time: '2099-12-01 08:15', vehicle_type: ['经济'] };
  const first = await call('taxi_plan', { ...selected, pointId });
  assert.equal(requests[1].businessData, 'opaque-point');
  await assert.rejects(call('taxi_order', { planId: first.planId }, oauth), { code: 'STALE_INPUT' });
  await assert.rejects(call('taxi_order', { planId: first.planId, approve: true }), { code: 'INVALID_ARGUMENT' });
  await call('taxi_order', { planId: first.planId });
  const old = amap.pending().pending;
  const next = await call('taxi_plan', { ...selected, vehicle_brands: ['某品牌'] });
  assert.equal(requests[2].businessData, '');
  await assert.rejects(amap.decision({ id: old.id, approve: true }), { code: 'STALE_INPUT' });
  const { orderId } = await call('taxi_order', { planId: next.planId });
  await assert.rejects(call('taxi_query', { orderId }), { code: 'STALE_INPUT' });
  const pending = amap.pending().pending;
  assert.match(pending.summary, /51/);
  assert.doesNotMatch(JSON.stringify({ old, first, next, pending }), /opaque-|businessData|synthetic-only/);
  assert.deepEqual(calls, Array(3).fill('get_taxi_service'));
  const decision = { id: pending.id, approve: true };
  const submitted = amap.decision(decision);
  await assert.rejects(amap.decision(decision), { code: 'STALE_INPUT' });
  assert.equal((await submitted).status, 'submitted');
  assert.deepEqual(requests[3], { agent_name: 'PiBot', cardScene: 'amap_car_plan', businessData: 'opaque-new' });
  assert.equal(calls.length, 4);
  replies.push(order);
  await call('taxi_query', { orderId });
  assert.deepEqual(requests[4], { agent_name: 'PiBot', businessData: 'opaque-order', scene: '详情' });
});

test('Amap cancellation needs owner approval before cancel_order and again for a fee; no retry on unknown', async t => {
  const { call, calls, requests, replies, amap } = fixture(t);
  replies.push({ cardScene: 'amap_car_order_list', orders: [order] },
    { cardScene: 'amap_car_cancel_confirm', businessData: 'opaque-fee', fee: 5 }, new Error('synthetic-only'));
  const list = await call('taxi_query', {}, oauth);
  assert.doesNotMatch(JSON.stringify(list), /opaque/);
  const { orderId } = list.orders[0];
  await assert.rejects(call('taxi_cancel', { orderId }, { ...oauth, scopes: ['pibot:taxi:read'] }), { code: 'FORBIDDEN' });
  await call('taxi_cancel', { orderId }, oauth);
  assert.deepEqual(calls, ['query_orders']);
  const id = amap.pending().pending.id;
  const { pending } = await amap.decision({ id, approve: true });
  assert.equal(requests[1].businessData, 'opaque-order');
  assert.notEqual(pending.id, id);
  assert.match(pending.summary, /fee/);
  const decision = { id: pending.id, approve: true };
  assert.deepEqual(await amap.decision(decision), { status: 'unknown', pending: null });
  await assert.rejects(amap.decision(decision), { code: 'STALE_INPUT' });
  assert.deepEqual(calls, ['query_orders', 'cancel_order', 'confirm_order']);
  assert.deepEqual(requests[2], { agent_name: 'PiBot', businessData: 'opaque-fee', cardScene: 'amap_car_cancel_confirm' });
});

test('Amap rejected and reset proposals cannot execute', async t => {
  const { call, calls, replies, amap } = fixture(t);
  for (const reset of [false, true]) {
    replies.push(plan);
    const { planId } = await call('taxi_plan', ride);
    await call('taxi_order', { planId });
    const { id } = amap.pending().pending;
    if (reset) amap.reset();
    else assert.equal((await amap.decision({ id, approve: false })).status, 'rejected');
    await assert.rejects(amap.decision({ id, approve: true }), { code: 'STALE_INPUT' });
    await assert.rejects(call('taxi_order', { planId }), { code: 'STALE_INPUT' });
  }
  assert.deepEqual(calls, ['get_taxi_service', 'get_taxi_service']);
});

test('Amap quote changes are scoped to one caller and invalid times never replace pending decisions', async t => {
  const { call, replies, amap } = fixture(t);
  replies.push(plan, plan, plan);
  const reader = { ...oauth, scopes: ['pibot:taxi:read'] };
  const { planId } = await call('taxi_plan', ride);
  await call('taxi_plan', ride, reader);
  await call('taxi_order', { planId });
  const { id } = amap.pending().pending;
  await call('taxi_plan', ride, reader);
  for (const actor of [bot, reader]) {
    await assert.rejects(call('taxi_plan', { ...ride, departure_time: '2099-02-31 13:15' }, actor), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(amap.pending().pending.id, id);
});
