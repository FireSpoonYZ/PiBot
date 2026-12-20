import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export const fail = code => { throw Object.assign(new Error(code), { code }); };
const authText = /INVALID_USER_KEY|(?:^|\D)50401(?:\D|$)|未授权|未签约|未登录|鉴权失败|支付失败/;
const authCode = /^(?:INVALID_USER_KEY|50401|401|403)$/i;
const errorCodeKeys = ['code', 'infocode', 'errcode', 'errorCode', 'error_code', 'statusCode', 'resultCode', 'subCode'];
const errorMessageKeys = ['info', 'message', 'msg', 'errMsg', 'errmsg', 'errorMessage', 'error_message', 'detail', 'reason'];
const taxiCardScenes = new Set([
  'amap_car_plan', 'amap_car_point', 'amap_car_order', 'amap_car_order_list', 'amap_car_cancel_confirm',
]);

function hasAuthError(value, isError, depth = 0) {
  if (value == null || depth > 2) return false;
  if (typeof value === 'string') return authText.test(value);
  if (isError) {
    if (typeof value === 'number') return authText.test(String(value));
    if (Array.isArray(value)) return value.some(item => hasAuthError(item, true, depth + 1));
    if (typeof value === 'object') return Object.values(value).some(item => hasAuthError(item, true, depth + 1));
    return false;
  }
  if (Array.isArray(value)) return value.some(item => typeof item === 'string' && authText.test(item));
  if (typeof value !== 'object') return false;
  for (const field of errorCodeKeys) {
    const raw = value[field];
    if ((typeof raw === 'string' || typeof raw === 'number') && authCode.test(String(raw).trim())) return true;
  }
  if (typeof value.error === 'string' && authText.test(value.error)) return true;
  if (value.error && typeof value.error === 'object' && hasAuthError(value.error, true, depth + 1)) return true;
  const markedSuccess = value.status === '1' || value.status === 1 || value.success === true || value.ok === true;
  const markedFailure = value.status === '0' || value.status === 0 || value.success === false || value.ok === false;
  if (markedFailure && (value.infocode === '10001' || value.infocode === 10001)) return true;
  const validTaxiCard = typeof value.cardScene === 'string' && taxiCardScenes.has(value.cardScene) && (
    value.cardScene === 'amap_car_order_list'
      ? Array.isArray(value.orders)
      : typeof value.businessData === 'string' && value.businessData.trim().length > 0
  );
  if (markedFailure || (!markedSuccess && !validTaxiCard)) {
    for (const field of errorMessageKeys) {
      const raw = value[field];
      if (typeof raw === 'string' && authText.test(raw)) return true;
    }
  }
  for (const wrapper of ['data', 'result']) {
    const nested = value[wrapper];
    if (nested && typeof nested === 'object' && !Array.isArray(nested) && hasAuthError(nested, false, depth + 1)) {
      return true;
    }
  }
  return false;
}

// AMap requires a query credential. Never propagate SDK/fetch diagnostics or follow redirects.
export async function remote({ key, signal, feature }, name, args) {
  const url = new URL(feature === 'map' ? 'https://mcp.amap.com/mcp' : 'https://mcp.amap.com/rest/amap_car/dev/mcp');
  url.searchParams.set('key', key);
  const client = new Client({ name: 'PiBot', version: '1' });
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: (target, options) => fetch(target, {
      ...options, redirect: 'error', signal: AbortSignal.any([signal, options.signal].filter(Boolean)),
    }),
    reconnectionOptions: { maxRetries: 0 },
  });
  try {
    await client.connect(transport, { signal });
    const request = typeof name === 'function' ? name((await client.listTools({}, { signal })).tools) : { name, arguments: args };
    const result = await client.callTool(request, undefined, { signal });
    const parts = (Array.isArray(result.content) ? result.content : [])
      .filter(item => item?.type === 'text' && typeof item.text === 'string')
      .map(item => { try { return JSON.parse(item.text); } catch { return item.text; } });
    const value = result.structuredContent ?? (parts.length === 1 ? parts[0] : parts);
    const json = JSON.stringify(value) ?? '';
    if (hasAuthError(value, result.isError === true)) fail('AMAP_AUTH_REQUIRED');
    if (result.isError || json.includes(key) || (!result.structuredContent && !parts.length)) fail('AMAP_UNAVAILABLE');
    if (Buffer.byteLength(json) > 256 * 1024) fail('RESPONSE_TOO_LARGE');
    return value;
  } catch (error) {
    if (['RESPONSE_TOO_LARGE', 'UNSUPPORTED_TARGET'].includes(error.code)) fail(error.code);
    fail(error.code === 401 || error.code === 403 || error.code === 'AMAP_AUTH_REQUIRED' ? 'AMAP_AUTH_REQUIRED' : 'AMAP_UNAVAILABLE');
  } finally {
    await client.close().catch(() => {});
  }
}

// https://lbs.amap.com/api/webservice/guide/api/convert — up to 40 GPS pairs per request.
export async function convert({ key, signal }, locations) {
  const url = new URL('https://restapi.amap.com/v3/assistant/coordinate/convert');
  url.search = new URLSearchParams({ key, locations: locations.join('|'), coordsys: 'gps', output: 'json' });
  try {
    const response = await fetch(url, { signal, redirect: 'error' });
    if (!response.ok) fail('AMAP_UNAVAILABLE');
    const value = await response.json();
    if (value.status !== '1') fail('AMAP_UNAVAILABLE');
    const converted = value.locations.split(';');
    if (converted.length !== locations.length || converted.some(pair => {
      const [x, y] = pair.split(',').map(Number);
      return !/^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/.test(pair) || Math.abs(x) > 180 || Math.abs(y) > 90;
    })) fail('AMAP_UNAVAILABLE');
    return converted;
  } catch { fail('AMAP_UNAVAILABLE'); }
}
