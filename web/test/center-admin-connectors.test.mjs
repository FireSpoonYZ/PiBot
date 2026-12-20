import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrokerCenterTransport, createCenterApi, createFetchCenterTransport } from '../src/center-admin/transport.ts';

test('connector admin writes use only the explicit grant, revision or proposal id', async () => {
  const calls = [];
  const api = createCenterApi(createBrokerCenterTransport(async (op, params) => {
    assert.equal(op, 'center_admin_request');
    calls.push(params);
  }));
  const amap = '/api/connectors/amap';
  const mijia = '/api/connectors/mijia';
  const initial = { revision: null, mapEnabled: false, taxiEnabled: false };
  const key = 'x'.repeat(32);
  await api.getAmap();
  await api.saveAmap({ ...initial, configured: false }, key);
  await api.saveAmap({ ...initial, revision: 0, configured: true, taxiEnabled: true });
  await api.getPendingTaxi();
  await api.decideTaxi('proposal', false);
  await api.removeAmap(1);
  await api.getMijia();
  await api.loginMijia(null);
  await api.selectMijia(1, 'home', ['device']);
  await api.selectMijia(2, 'home', []);
  await api.disconnectMijia(3);
  assert.deepEqual(calls, [
    { method: 'GET', path: amap },
    { method: 'PUT', path: amap, body: { ...initial, key } },
    { method: 'PUT', path: amap, body: { revision: 0, mapEnabled: false, taxiEnabled: true } },
    { method: 'GET', path: `${amap}/pending` },
    { method: 'POST', path: `${amap}/decision`, body: { id: 'proposal', approve: false } },
    { method: 'DELETE', path: amap, body: { revision: 1 } },
    { method: 'GET', path: mijia },
    { method: 'POST', path: `${mijia}/login`, body: { revision: null } },
    { method: 'PUT', path: mijia, body: { revision: 1, homeId: 'home', deviceIds: ['device'] } },
    { method: 'PUT', path: mijia, body: { revision: 2, homeId: 'home', deviceIds: [] } },
    { method: 'DELETE', path: mijia, body: { revision: 3 } },
  ]);
});

test('browser connector grants require CSRF; uncertain ride decisions are not replayed', async t => {
  const transport = createFetchCenterTransport();
  const api = createCenterApi(transport);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  await assert.rejects(api.loginMijia(null), { code: 'CSRF_INVALID' });
  await assert.rejects(api.decideTaxi('proposal', true), { code: 'CSRF_INVALID' });
  assert.equal(fetch.mock.callCount(), 0);
  transport.setCsrfToken('test');
  await assert.rejects(api.decideTaxi('proposal', true));
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, '/api/connectors/amap/decision');
  assert.equal(options.headers.get('x-csrf-token'), 'test');
  assert.deepEqual(JSON.parse(options.body), { id: 'proposal', approve: true });
});
