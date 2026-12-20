const fail = code => { throw Object.assign(new Error(code), { code }); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// One Center owner. Reserved IDs cannot be used in public credential refs or turn bundles.
export function connectorRecord(store, name) {
  const id = `center-internal-connector-${name}`;
  return {
    read() {
      const meta = store.getCredential(id);
      if (!meta?.configured) return { revision: meta?.revision ?? null, value: null };
      let value;
      try { value = JSON.parse(store.resolveCredential(id)); }
      catch { fail('INTERNAL_ERROR'); }
      if (value !== null && !object(value)) fail('INTERNAL_ERROR');
      return { revision: meta.revision, value };
    },
    write(revision, value) {
      // A null tombstone still advances the revision, even for an initial QR login.
      if (value !== null && !object(value)) fail('INVALID_ARGUMENT');
      return store.putCredential(id, { expectedRevision: revision, value: JSON.stringify(value) }).revision;
    },
  };
}

function fields(body, keys) {
  if (!object(body) || Object.keys(body).some(key => !keys.includes(key))) fail('INVALID_ARGUMENT');
}

function validParam(value, max = 256) {
  return typeof value === 'string' && value.isWellFormed() && value.trim() !== '' && Buffer.byteLength(value, 'utf8') <= max;
}

function pendingQuery(query) {
  if (query == null) return null;
  fields(query, ['deviceId', 'botId', 'conversationId', 'proposalId']);
  const keys = Object.keys(query);
  if (!keys.length) return null;
  if (Object.hasOwn(query, 'proposalId')) {
    if (keys.length !== 1 || !validParam(query.proposalId, 128)) fail('INVALID_ARGUMENT');
    return { proposalId: query.proposalId };
  }
  if (keys.length !== 3 || !validParam(query.deviceId) || !validParam(query.botId) || !validParam(query.conversationId)) {
    fail('INVALID_ARGUMENT');
  }
  return { deviceId: query.deviceId, botId: query.botId, conversationId: query.conversationId };
}

export function openAmapConfig(store) {
  const record = connectorRecord(store, 'amap');
  function status() {
    const { revision, value } = record.read();
    return { revision, configured: Boolean(value), mapEnabled: value?.mapEnabled === true, taxiEnabled: value?.taxiEnabled === true };
  }
  function change(body, remove) {
    fields(body, remove ? ['revision'] : ['revision', 'key', 'mapEnabled', 'taxiEnabled']);
    const { revision, mapEnabled, taxiEnabled } = body;
    if (revision !== null && (!Number.isSafeInteger(revision) || revision < 0)) fail('INVALID_ARGUMENT');
    const current = record.read();
    if (current.revision !== revision) fail('REVISION_CONFLICT');
    const prev = current.value;
    let next = null;
    if (!remove) {
      const key = Object.hasOwn(body, 'key') ? body.key : prev?.key;
      if (typeof key !== 'string' || !/^[a-zA-Z0-9]{32}$/.test(key) ||
          typeof mapEnabled !== 'boolean' || typeof taxiEnabled !== 'boolean') fail('INVALID_ARGUMENT');
      next = { key, mapEnabled, taxiEnabled };
    }
    const prevMap = prev?.mapEnabled === true;
    const prevTaxi = prev?.taxiEnabled === true;
    const nextMap = next?.mapEnabled === true;
    const nextTaxi = next?.taxiEnabled === true;
    const unchanged = remove
      ? prev === null
      : Boolean(prev && prev.key === next.key && prevMap === nextMap && prevTaxi === nextTaxi);
    if (!unchanged) record.write(revision, next);
    const keyInvalidated = Boolean(prev) && (next === null || prev.key !== next.key);
    // Map disable still aborts in-flight map calls without wiping taxi state.
    const resetMap = keyInvalidated || (prevMap && !nextMap);
    const resetTaxi = keyInvalidated || (prevTaxi && !nextTaxi);
    const reset = resetMap && resetTaxi ? 'all' : resetMap ? 'map' : resetTaxi ? 'taxi' : null;
    return { status: status(), reset, changed: !unchanged };
  }
  function requireKey(feature) {
    const { value } = record.read();
    if (!(feature === 'map' && value?.mapEnabled === true || feature === 'taxi' && value?.taxiEnabled === true)) fail('FORBIDDEN');
    return value.key;
  }
  return { status, change, requireKey };
}

export function connectorTools({ amapConfig, mijia }) {
  const { mapEnabled, taxiEnabled } = amapConfig.status();
  return { amap: mapEnabled, taxi: taxiEnabled, mijia: mijia.enabled() === true };
}

// Direct owner routes, never retained as reusable Bot/MCP actions.
export function registerConnectorRoutes(app, { owner, mutation, notifyAll, amapConfig, amap, mijia }) {
  function route(method, path, handler) {
    app.route({ method, url: `/api/connectors/${path}`, bodyLimit: 64 * 1024,
      onRequest: method === 'GET' ? owner : mutation, handler: async req => handler(req.body, req.query) });
  }
  route('GET', 'amap', () => amapConfig.status());
  for (const method of ['PUT', 'DELETE']) {
    route(method, 'amap', body => {
      const { status, reset, changed } = amapConfig.change(body, method === 'DELETE');
      if (reset) amap.reset(reset);
      if (changed) notifyAll();
      return status;
    });
  }
  route('GET', 'amap/pending', (_body, query) => {
    const filter = pendingQuery(query);
    if (!filter || !amapConfig.status().taxiEnabled) return { pending: null };
    return amap.pending(filter);
  });
  route('POST', 'amap/decision', body => {
    fields(body, ['id', 'approve']);
    if (typeof body.id !== 'string' || !body.id || body.id.length > 128 || typeof body.approve !== 'boolean') fail('INVALID_ARGUMENT');
    amapConfig.requireKey('taxi');
    return amap.decision(body);
  });
  route('GET', 'mijia', () => mijia.status());
  route('POST', 'mijia/login', body => mijia.login(body));
  route('PUT', 'mijia', body => mijia.select(body));
  route('DELETE', 'mijia', body => mijia.disconnect(body));
}
