// host-core/relay-server.js
// Module 8 authenticated device relay + Module 9 control routing: one HTTP(S)
// listener with a single /v1/link WebSocket upgrade path. Authenticated sockets
// carry a role (host default, client explicit); hosts are the sole entry in
// deviceMap and route legacy delivery frames, while clients of the same
// registered device place control calls that are correlated by routeId.
// Module 12 routes managed-scope sync frames between hosts that negotiated
// scopeProtocol:1; no scope/history state or pending mailbox is kept here.
// The relay never persists messages and keeps no business state beyond peers.

import { randomUUID } from 'node:crypto';
import { createBrowserEgressRelay } from './bot-browser/egress-relay.js';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createSecureContext } from 'node:tls';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { WebSocketServer } from 'ws';
import { openRelayRegistry } from './relay-registry.js';
import {
  RELAY_CLOSE,
  RELAY_HIGH_WATER_BYTES,
  RELAY_HELLO_TIMEOUT_MS,
  RELAY_HEARTBEAT_MS,
  MAX_RELAY_FRAME_BYTES,
  DELIVERY_REJECT_CODES,
  readClientFrame,
  encodeRelayFrame
} from './relay-protocol.js';
import { assertId, digest, messageError } from './message-protocol.js';
import { openControlRoutes } from './relay-control.js';
import { openLiveRoutes } from './relay-live.js';
import { isShowerFeedback } from './shower-stream-packet.js';
import {
  ALL_LIVE_EXTENSIONS,
  NO_LIVE_EXTENSIONS,
  LIVE_EXTENSIONS_HEADER,
  LIVE_EXTENSIONS_HEADER_WIRE,
  normalizeLiveExtensions,
  normalizeLiveTarget,
  parseLiveExtensionsHeader,
  formatLiveExtensionsHeader,
  intersectLiveExtensions,
  projectLiveSnapshotForPeer,
  projectLiveUpdateForPeer
} from './remote-live-protocol.js';
import { controlMethodTimeoutMs, controlMethodVersion, normalizeCenterControlCall, PHONE_APP_METHOD, PHONE_APP_PROTOCOL } from './remote-control-protocol.js';
import { addressBrowserStreamPacket as addressVideoPacket, BROWSER_STREAM_HIGH_WATER_BYTES } from './bot-browser/stream-packet.js';
import { CLIPBOARD_UPGRADE_HEADER, createClipboardRelay } from './clipboard-relay.js';

const DEFAULT_PORT = 8790;
const DEFAULT_LISTEN_HOST = '127.0.0.1';
const MAX_CONNECTIONS = 256;
const WS_OPEN = 1; // WebSocket.OPEN

// In-process Center client live extensions: allows primary chat state lanes
// while keeping native Google approval, browser takeover and scope directory off.
const INTERNAL_LIVE_EXTENSIONS = normalizeLiveExtensions({
  durableWaits: true,
  hostSources: true,
  centerFiles: true,
  primaryDelta: true,
  turnNotices: true,
});

// Only authenticated host connections that negotiated scopeProtocol:1 may send
// these fixed business frames; anything else closes REVOKED without routing.
const SCOPE_BUSINESS_FRAME_TYPES = new Set([
  'scope-offer',
  'scope-ack',
  'scope-reject',
  'replica-request',
  'replica-result',
]);

function invalid(message) {
  return messageError('INVALID_ARGUMENT', message);
}

function noop() {}

function rejectUpgrade(socket, status, body) {
  socket.on('error', noop);
  const payload = Buffer.from(body);
  socket.end(
    `HTTP/1.1 ${status} ${status === 404 ? 'Not Found' : status === 403 ? 'Forbidden' : 'Service Unavailable'}\r\nContent-Type: text/plain\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n` + body
  );
}

// Bounded write: high-water check on every outbound frame (incl. ready).
// Returns false when the socket is closed or the buffer would exceed RELAY_HIGH_WATER_BYTES (80 MiB).
function writeFrame(ws, frame, onError) {
  let text;
  try {
    text = encodeRelayFrame(frame);
  } catch {
    return false;
  }
  if (ws.readyState !== WS_OPEN) return false;
  if (ws.bufferedAmount + Buffer.byteLength(text) > RELAY_HIGH_WATER_BYTES) {
    return false;
  }
  try {
    ws.send(text, (err) => {
      if (err) onError?.(err);
    });
  } catch {
    return false;
  }
  return true;
}

export async function openRelayServer(options = {}) {
  const dataRoot = options.dataRoot;
  const port = options.port === undefined ? DEFAULT_PORT : options.port;
  const listenHost = options.listenHost === undefined ? DEFAULT_LISTEN_HOST : options.listenHost;
  const tls = options.tls;
  const tlsTermination = options.tlsTermination;
  const httpServer = options.httpServer;
  const onHostDisconnect = typeof options.onHostDisconnect === 'function' ? options.onHostDisconnect : null;

  // All validation happens before any registry data / sockets are created.
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '' || !isAbsolute(dataRoot)) {
    throw invalid('dataRoot must be a non-empty absolute path');
  }

  // httpServer mode attaches the /v1/link upgrade handler to a caller-owned
  // HTTP listener (e.g. the center Fastify server behind a TLS-terminating
  // proxy). It excludes the standalone port/listenHost/tls options; the relay
  // never listens or loads certificates itself in this mode.
  const sharedServer = httpServer !== undefined;
  if (sharedServer) {
    if (
      typeof httpServer !== 'object' || httpServer === null ||
      typeof httpServer.on !== 'function' || typeof httpServer.once !== 'function' ||
      typeof httpServer.removeListener !== 'function' ||
      options.port !== undefined || options.listenHost !== undefined || tls !== undefined
    ) {
      throw invalid('httpServer requires a Node.js http.Server and excludes port/listenHost/tls');
    }
  } else {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw invalid('port must be an integer between 0 and 65535');
    }
    if (typeof listenHost !== 'string' || isIP(listenHost) === 0) {
      throw invalid('listenHost must be a literal IP address');
    }
  }

  if (tlsTermination !== undefined && tlsTermination !== 'proxy') {
    throw invalid("tlsTermination must be 'proxy'");
  }
  if (tlsTermination === 'proxy' && tls !== undefined) {
    throw invalid("tlsTermination 'proxy' cannot be combined with tls");
  }
  let tlsOptions = null;
  if (!sharedServer && tls !== undefined) {
    if (
      typeof tls !== 'object' || tls === null ||
      typeof tls.cert !== 'string' || tls.cert === '' ||
      typeof tls.key !== 'string' || tls.key === ''
    ) {
      throw invalid('tls requires non-empty PEM cert and key strings');
    }
    try {
      createSecureContext({ cert: tls.cert, key: tls.key });
    } catch {
      throw invalid('tls cert/key are not valid PEM');
    }
    tlsOptions = { cert: tls.cert, key: tls.key };
  } else if (!sharedServer && tlsTermination !== 'proxy' && listenHost !== '127.0.0.1' && listenHost !== '::1') {
    // Non-loopback standalone plaintext requires an explicit TLS proxy.
    throw invalid('TLS is required unless listening on literal 127.0.0.1 or ::1');
  }

  const requestHandler = (req, res) => {
    res.writeHead(404, {
      'Content-Type': 'text/plain',
      'Content-Length': 9,
      'Connection': 'close'
    });
    res.end('Not Found');
  };

  let wss = null;
  let server = null;
  let registry = null;
  let clipboardRelay = null;
  const upgradeLiveExtensions = new WeakMap();
  // The caller owns the HTTP listener in shared mode: close() cleans WS state
  // and the registry but never closes or reconfigures that server.
  let ownsServer = false;
  try {
    wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_RELAY_FRAME_BYTES,
      perMessageDeflate: false
    });
    wss.on('headers', (headers, req) => {
      if (req.headers['x-pibot-browser-egress'] === '1') headers.push('X-PiBot-Browser-Egress: 1');
      if (req.headers['x-pibot-browser-window-lifecycle'] === '1') headers.push('X-PiBot-Browser-Window-Lifecycle: 1');
      const negotiated = upgradeLiveExtensions.get(req);
      const value = formatLiveExtensionsHeader(negotiated);
      if (value !== null) {
        headers.push(`${LIVE_EXTENSIONS_HEADER_WIRE}: ${value}`);
      }
    });
    if (sharedServer) {
      server = httpServer;
    } else {
      server = tlsOptions
        ? createHttpsServer(tlsOptions, requestHandler)
        : createServer(requestHandler);
      ownsServer = true;
    }
    registry = openRelayRegistry({ dataRoot });
    clipboardRelay = createClipboardRelay({ registry });
  } catch (err) {
    try { await clipboardRelay?.close(); } catch { /* ignore */ }
    try { wss?.close(); } catch { /* ignore */ }
    try { if (ownsServer) server?.close(); } catch { /* ignore */ }
    try { registry?.close(); } catch { /* ignore */ }
    throw err;
  }

  const deviceMap = new Map(); // deviceId -> host conn (authenticated)
  const browserEgress = createBrowserEgressRelay({
    findHost: (deviceId) => deviceMap.get(deviceId), usable: peerUsable,
    send: (conn, frame) => writeFrame(conn.ws, frame, noop),
  });
  const allConns = new Set();  // every accepted WS, authenticated or not
  const upgradeSockets = new Set();
  const controlRoutes = openControlRoutes(); // control-call correlation
  const liveRoutes = openLiveRoutes(); // bounded live-observation correlation
  const directoryChangeListeners = new Set();
  let nextHostSessionSeq = 0;
  let closed = false;

  function notifyDirectoryChange(event) {
    if (closed || directoryChangeListeners.size === 0) return;
    for (const listener of directoryChangeListeners) {
      try {
        listener(event);
      } catch {
        /* callback must not break relay routing/teardown */
      }
    }
  }

  // Report once when the registered host conn leaves deviceMap so the center can cancel its learning jobs.
  function notifyHostDisconnect(conn) {
    if (onHostDisconnect === null || conn.disconnectNotified || conn.deviceId === null) return;
    conn.disconnectNotified = true;
    try {
      onHostDisconnect(conn.deviceId);
    } catch {
      /* callback must not break relay routing/teardown */
    }
  }

  function connCleanup(conn) {
    browserEgress.disconnect(conn);
    clearTimeout(conn.helloTimer);
    if (conn.deviceId !== null && deviceMap.get(conn.deviceId) === conn) {
      deviceMap.delete(conn.deviceId);
      if (!closed) {
        notifyHostDisconnect(conn);
        notifyDirectoryChange({ kind: 'host-offline', deviceId: conn.deviceId });
      }
    }
    // A leaving client abandons its pending calls and live watches (best-effort
    // host cancel); a leaving host fails its pending calls and live watches.
    cancelClientControlRoutes(conn);
    failHostControlRoutes(conn);
    cancelClientLiveRoutes(conn);
    failHostLiveRoutes(conn);
  }

  function closeWith(conn, code) {
    if (conn.dead) return;
    conn.dead = true;
    connCleanup(conn);
    try {
      conn.ws.close(code);
    } catch {
      /* already closing/closed */
    }
  }

  // Target must still be registered, un-revoked and on the same credentialVersion
  // before any forward, so a just-revoked peer cannot receive new content between
  // registry scans. Registry read failure => not usable (no unverified forward).
  function peerUsable(conn) {
    if (conn.dead || conn.replaced || conn.ws.readyState !== WS_OPEN) return false;
    try {
      const device = registry.get(conn.deviceId);
      return device !== null && device.revokedAt === null && device.credentialVersion === conn.version;
    } catch {
      return false;
    }
  }

  function sendUnavailable(conn, targetDeviceId, messageId, digestHex, code) {
    writeFrame(conn.ws, {
      type: 'unavailable',
      targetDeviceId,
      messageId,
      digest: digestHex,
      code
    }, noop);
  }

  // ScopeAck derived from a canonical ScopeRecord (same digest as MessageLog).
  function scopeAckFromRecord(record) {
    return {
      scopeId: record.scope.scopeId,
      revision: record.scope.revision,
      digest: digest(record)
    };
  }

  function sendScopeUnavailable(conn, targetDeviceId, ack, code) {
    writeFrame(conn.ws, {
      type: 'scope-unavailable',
      targetDeviceId,
      ack,
      code
    }, noop);
  }

  function sendReplicaUnavailable(conn, targetDeviceId, requestId, operation, code) {
    writeFrame(conn.ws, {
      type: 'replica-unavailable',
      targetDeviceId,
      requestId,
      operation,
      code
    }, noop);
  }

  function routeDeliver(conn, frame) {
    const target = frame.targetDeviceId;
    const peer = deviceMap.get(target);
    const message = frame.message;
    const digestHex = digest(message);
    const outbound = { type: 'deliver', fromDeviceId: conn.deviceId, message };
    if (!peer || !peerUsable(peer)) {
      return sendUnavailable(conn, target, message.messageId, digestHex, 'OFFLINE');
    }
    let text;
    try {
      text = encodeRelayFrame(outbound);
    } catch {
      return sendUnavailable(conn, target, message.messageId, digestHex, 'BACKPRESSURE');
    }
    if (peer.ws.bufferedAmount + Buffer.byteLength(text) > RELAY_HIGH_WATER_BYTES) {
      return sendUnavailable(conn, target, message.messageId, digestHex, 'BACKPRESSURE');
    }
    try {
      peer.ws.send(text, (err) => {
        if (err) {
          try { peer.ws.terminate(); } catch { /* socket gone */ }
        }
      });
    } catch {
      sendUnavailable(conn, target, message.messageId, digestHex, 'BACKPRESSURE');
    }
  }

  function routeAck(conn, frame) {
    const peer = deviceMap.get(frame.targetDeviceId);
    if (!peer || !peerUsable(peer)) return; // offline/revoked: drop, sender retries
    writeFrame(peer.ws, {
      type: 'ack',
      fromDeviceId: conn.deviceId,
      ack: frame.ack
    }, (err) => {
      if (err) {
        try { peer.ws.terminate(); } catch { /* socket gone */ }
      }
    });
  }

  function routeReject(conn, frame) {
    const peer = deviceMap.get(frame.targetDeviceId);
    if (!peer || !peerUsable(peer)) return; // offline/revoked: drop
    writeFrame(peer.ws, {
      type: 'reject',
      fromDeviceId: conn.deviceId,
      messageId: frame.messageId,
      digest: frame.digest,
      code: frame.code
    }, (err) => {
      if (err) {
        try { peer.ws.terminate(); } catch { /* socket gone */ }
      }
    });
  }

  // ---- Module 12 scope sync routing ----

  function routeScopeOffer(conn, frame) {
    // Source-authority binding: only the authenticated authority host may offer.
    if (frame.targetDeviceId === conn.deviceId || frame.record.authorityDeviceId !== conn.deviceId) {
      return closeWith(conn, RELAY_CLOSE.REVOKED);
    }
    const peer = deviceMap.get(frame.targetDeviceId);
    const ack = scopeAckFromRecord(frame.record);
    if (!peer || !peerUsable(peer)) {
      return sendScopeUnavailable(conn, frame.targetDeviceId, ack, 'OFFLINE');
    }
    if (peer.scopeProtocol !== 1) {
      return sendScopeUnavailable(conn, frame.targetDeviceId, ack, 'UNSUPPORTED');
    }
    const outbound = { type: 'scope-offer', fromDeviceId: conn.deviceId, record: frame.record };
    let text;
    try {
      text = encodeRelayFrame(outbound);
    } catch {
      return sendScopeUnavailable(conn, frame.targetDeviceId, ack, 'BACKPRESSURE');
    }
    if (peer.ws.bufferedAmount + Buffer.byteLength(text) > RELAY_HIGH_WATER_BYTES) {
      return sendScopeUnavailable(conn, frame.targetDeviceId, ack, 'BACKPRESSURE');
    }
    try {
      peer.ws.send(text, (err) => {
        if (err) {
          try { peer.ws.terminate(); } catch { /* socket gone */ }
        }
      });
    } catch {
      sendScopeUnavailable(conn, frame.targetDeviceId, ack, 'BACKPRESSURE');
    }
  }

  function routeScopeAck(conn, frame) {
    if (frame.targetDeviceId === conn.deviceId) {
      return closeWith(conn, RELAY_CLOSE.REVOKED);
    }
    const peer = deviceMap.get(frame.targetDeviceId);
    // Ephemeral ack: dropped when the target is offline/revoked or lacks scope
    // capability; the requester retries by timeout.
    if (!peer || !peerUsable(peer) || peer.scopeProtocol !== 1) return;
    writeFrame(peer.ws, {
      type: 'scope-ack',
      fromDeviceId: conn.deviceId,
      ack: frame.ack
    }, (err) => {
      if (err) {
        try { peer.ws.terminate(); } catch { /* socket gone */ }
      }
    });
  }

  function routeScopeReject(conn, frame) {
    if (frame.targetDeviceId === conn.deviceId) {
      return closeWith(conn, RELAY_CLOSE.REVOKED);
    }
    const peer = deviceMap.get(frame.targetDeviceId);
    if (!peer || !peerUsable(peer) || peer.scopeProtocol !== 1) return; // ephemeral: drop
    writeFrame(peer.ws, {
      type: 'scope-reject',
      fromDeviceId: conn.deviceId,
      ack: frame.ack,
      code: frame.code
    }, (err) => {
      if (err) {
        try { peer.ws.terminate(); } catch { /* socket gone */ }
      }
    });
  }

  function routeReplicaRequest(conn, frame) {
    if (frame.targetDeviceId === conn.deviceId) {
      return closeWith(conn, RELAY_CLOSE.REVOKED);
    }
    const peer = deviceMap.get(frame.targetDeviceId);
    if (!peer || !peerUsable(peer)) {
      return sendReplicaUnavailable(conn, frame.targetDeviceId, frame.requestId, frame.operation, 'OFFLINE');
    }
    if (peer.scopeProtocol !== 1) {
      return sendReplicaUnavailable(conn, frame.targetDeviceId, frame.requestId, frame.operation, 'UNSUPPORTED');
    }
    const outbound = {
      type: 'replica-request',
      fromDeviceId: conn.deviceId,
      requestId: frame.requestId,
      operation: frame.operation,
      query: frame.query
    };
    let text;
    try {
      text = encodeRelayFrame(outbound);
    } catch {
      return sendReplicaUnavailable(conn, frame.targetDeviceId, frame.requestId, frame.operation, 'BACKPRESSURE');
    }
    if (peer.ws.bufferedAmount + Buffer.byteLength(text) > RELAY_HIGH_WATER_BYTES) {
      return sendReplicaUnavailable(conn, frame.targetDeviceId, frame.requestId, frame.operation, 'BACKPRESSURE');
    }
    try {
      peer.ws.send(text, (err) => {
        if (err) {
          try { peer.ws.terminate(); } catch { /* socket gone */ }
        }
      });
    } catch {
      sendReplicaUnavailable(conn, frame.targetDeviceId, frame.requestId, frame.operation, 'BACKPRESSURE');
    }
  }

  function routeReplicaResult(conn, frame) {
    if (frame.targetDeviceId === conn.deviceId) {
      return closeWith(conn, RELAY_CLOSE.REVOKED);
    }
    const peer = deviceMap.get(frame.targetDeviceId);
    if (!peer || !peerUsable(peer) || peer.scopeProtocol !== 1) return; // ephemeral: drop
    const outbound = frame.ok
      ? { type: 'replica-result', fromDeviceId: conn.deviceId, requestId: frame.requestId, operation: frame.operation, ok: true, page: frame.page }
      : { type: 'replica-result', fromDeviceId: conn.deviceId, requestId: frame.requestId, operation: frame.operation, ok: false, code: frame.code };
    writeFrame(peer.ws, outbound, (err) => {
      if (err) {
        try { peer.ws.terminate(); } catch { /* socket gone */ }
      }
    });
  }

  // ---- Module 9 control routing ----

  function sendControlFailure(conn, callId, targetDeviceId, code, outcome) {
    if (!writeFrame(conn.ws, {
      type: 'control-result',
      callId,
      targetDeviceId,
      ok: false,
      code,
      outcome
    }, noop)) {
      try { conn.ws.terminate(); } catch { /* socket gone */ }
    }
  }

  // Shared placement path for wire control-call frames and the
  // in-process internal client: identical method-version gate, target identity
  // check and per-method deadline. Failures are delivered back through the
  // client conn's control-result channel.
  function placeControlCall(client, callId, targetDeviceId, method, params) {
    let methodVersion;
    try {
      methodVersion = controlMethodVersion(method);
    } catch {
      // Wire frames are already normalized upstream; internal callers validate
      // via normalizeCenterControlCall first, so this is unreachable in practice.
      return sendControlFailure(client, callId, targetDeviceId, 'INVALID_ARGUMENT', 'not-sent');
    }
    // Legacy clients (no controlProtocol) may still call v1 methods; a method
    // additionally requires each peer to declare controlProtocol >= its version.
    const clientCap = client.controlProtocol === 2 ? 2 : 1;
    if (clientCap < methodVersion) {
      return sendControlFailure(client, callId, targetDeviceId, 'CONTROL_UNAVAILABLE', 'not-sent');
    }
    const peer = deviceMap.get(targetDeviceId);
    if (!peer || !peerUsable(peer)) {
      return sendControlFailure(client, callId, targetDeviceId, 'OFFLINE', 'not-sent');
    }
    if (peer.controlProtocol < methodVersion ||
        (method === PHONE_APP_METHOD && (!peer.phoneApps || internalClients.get(client.deviceId) !== client))) {
      return sendControlFailure(client, callId, targetDeviceId, 'CONTROL_UNAVAILABLE', 'not-sent');
    }
    const outboundParams = (method === 'history' || method === 'workHistory')
      && params?.googleApproval && !(client.liveExtensions?.googleApproval && peer.liveExtensions?.googleApproval)
      ? (({ googleApproval: _, ...rest }) => rest)(params)
      : params;
    const record = controlRoutes.add(client, callId, peer, targetDeviceId, controlMethodTimeoutMs(method));
    if (!writeFrame(peer.ws, {
      type: 'control-request',
      routeId: record.routeId,
      fromDeviceId: client.deviceId,
      method,
      params: outboundParams
    }, (err) => {
      if (err) {
        // Accepted send failed asynchronously: the host may have seen it, so
        // the pending call resolves via close/timeout as unconfirmed.
        try { peer.ws.terminate(); } catch { /* socket gone */ }
      }
    })) {
      controlRoutes.remove(record.routeId);
      const code = peer.dead || peer.ws.readyState !== WS_OPEN ? 'OFFLINE' : 'BACKPRESSURE';
      sendControlFailure(client, callId, targetDeviceId, code, 'not-sent');
    }
  }

  function routeControlCall(conn, frame) {
    if (controlRoutes.findByClientCall(conn, frame.callId)) {
      return closeWith(conn, RELAY_CLOSE.BAD_FRAME);
    }
    placeControlCall(conn, frame.callId, frame.targetDeviceId, frame.method, frame.params);
  }

  function routeControlCancel(conn, frame) {
    const record = controlRoutes.findByClientCall(conn, frame.callId);
    if (!record) return; // duplicate/late cancel is harmless
    controlRoutes.remove(record.routeId);
    if (peerUsable(record.host)) {
      writeFrame(record.host.ws, {
        type: 'control-cancel',
        routeId: record.routeId
      }, noop);
    }
  }

  function routeControlResult(conn, frame) {
    const record = controlRoutes.findByRoute(frame.routeId);
    // Only the exact host conn a call was forwarded to may answer it; stale,
    // late, duplicate or wrong-host replies are ignored.
    if (!record || record.host !== conn) return;
    if (!peerUsable(conn)) {
      controlRoutes.remove(record.routeId);
      sendControlResult(record, false, 'DISCONNECTED', 'unconfirmed');
      return;
    }
    controlRoutes.remove(record.routeId);
    if (frame.ok) {
      sendControlResult(record, true, frame.result);
    } else {
      sendControlResult(record, false, frame.code, frame.outcome);
    }
  }

  function sendControlResult(record, ok, value, outcome) {
    if (!peerUsable(record.client)) return false;
    const frame = ok
      ? { type: 'control-result', callId: record.callId, targetDeviceId: record.targetDeviceId, ok: true, result: value }
      : { type: 'control-result', callId: record.callId, targetDeviceId: record.targetDeviceId, ok: false, code: value, outcome };
    if (!writeFrame(record.client.ws, frame, noop)) {
      // Backpressured client cannot learn the real outcome: terminate rather
      // than invent success.
      try { record.client.ws.terminate(); } catch { /* socket gone */ }
      return false;
    }
    return true;
  }

  // ---- In-process internal client (center -> host control calls) ----
  // The center calls host control methods through the same routeControlCall
  // placement path a remote client conn would use: identical method whitelist
  // (plus the Center-only phone method), target identity/peerUsable check and per-method
  // deadlines. The "client" is a conn-shaped object
  // whose ws is a synchronous in-memory sink: outbound control-result frames
  // settle the per-call promise instead of touching a socket. Internal conns
  // are never added to allConns, so heartbeat/registry scans and socket close
  // cleanup do not apply; relay close() fails every pending call explicitly.
  const internalPending = new Map(); // callId -> {resolve, reject}
  const internalLiveWatches = new Map(); // watchId -> {watchId, client, targetDeviceId, onFrame, onEnd, closed}
  const internalClients = new Map(); // deviceId -> conn-shaped client

  function internalResultError(code, outcome) {
    const err = new Error(`control call failed: ${code}`);
    err.code = typeof code === 'string' ? code : 'INTERNAL';
    err.outcome = typeof outcome === 'string' ? outcome : 'unconfirmed';
    return err;
  }

  function internalWs() {
    return {
      readyState: WS_OPEN,
      bufferedAmount: 0,
      send(text, cb) {
        let frame = null;
        try { frame = JSON.parse(text); } catch { frame = null; }
        let delivered = true;
        if (frame !== null) {
          if (frame.type === 'control-result') {
            const pending = internalPending.get(frame.callId);
            if (pending !== undefined) {
              internalPending.delete(frame.callId);
              if (frame.ok === true) pending.resolve(frame.result);
              else pending.reject(internalResultError(frame.code, frame.outcome));
            }
          } else if (frame.type === 'live-frame') {
            const watch = internalLiveWatches.get(frame.watchId);
            if (watch !== undefined && !watch.closed) {
              if (frame.targetDeviceId !== watch.targetDeviceId) {
                delivered = false;
              } else {
                try {
                  if (watch.onFrame(frame.frame) === false) delivered = false;
                } catch {
                  delivered = false;
                }
              }
              if (!delivered) {
                watch.closed = true;
                internalLiveWatches.delete(frame.watchId);
              }
            }
          } else if (frame.type === 'live-end') {
            const watch = internalLiveWatches.get(frame.watchId);
            if (watch !== undefined && !watch.closed) {
              watch.closed = true;
              internalLiveWatches.delete(frame.watchId);
              if (frame.targetDeviceId === watch.targetDeviceId) {
                const endFrame = frame.code === undefined
                  ? { type: 'end', reason: frame.reason }
                  : { type: 'end', reason: frame.reason, code: frame.code };
                try { watch.onEnd(endFrame); } catch { /* callback must not break routing */ }
              }
            }
          }
        }
        if (typeof cb === 'function') {
          try { cb(); } catch { /* delivery callback must not break routing */ }
        }
        if (!delivered) {
          throw new Error('internal live consumer rejected frame');
        }
      },
      ping() {},
      pong() {},
      terminate() {},
      close() {},
      on() { return this; },
      once() { return this; },
      off() { return this; },
      removeListener() { return this; },
    };
  }

  function internalClient(deviceId) {
    let conn = internalClients.get(deviceId);
    if (conn === undefined) {
      conn = {
        ws: internalWs(),
        deviceId,
        version: 0,
        role: 'client',
        controlProtocol: 2,
        scopeProtocol: 0,
        liveExtensions: INTERNAL_LIVE_EXTENSIONS,
        helloTimer: null,
        alive: true,
        dead: false,
        replaced: false,
        disconnectNotified: false,
      };
      internalClients.set(deviceId, conn);
    }
    return conn;
  }

  function internalCall(clientDeviceId, targetDeviceId, method, params) {
    if (closed) return Promise.reject(internalResultError('DISCONNECTED', 'not-sent'));
    let normalized;
    try {
      assertId(clientDeviceId, 'clientDeviceId');
      assertId(targetDeviceId, 'targetDeviceId');
      normalized = normalizeCenterControlCall(method, params);
    } catch (err) {
      const code = err && err.code === 'REQUEST_TOO_LARGE' ? 'REQUEST_TOO_LARGE' : 'INVALID_ARGUMENT';
      return Promise.reject(internalResultError(code, 'not-sent'));
    }
    const client = internalClient(clientDeviceId);
    let device = null;
    try { device = registry.get(clientDeviceId); } catch { device = null; }
    if (device === null || device.revokedAt !== null) {
      return Promise.reject(internalResultError('REVOKED', 'not-sent'));
    }
    // Refresh the credential version per call so a rotated registration cannot
    // leave a stale version silently dropping results until timeout.
    client.version = device.credentialVersion;
    const callId = randomUUID();
    if (controlRoutes.findByClientCall(client, callId)) {
      return Promise.reject(internalResultError('INVALID_ARGUMENT', 'not-sent'));
    }
    const promise = new Promise((resolve, reject) => {
      internalPending.set(callId, { resolve, reject });
    });
    placeControlCall(client, callId, targetDeviceId, normalized.method, normalized.params);
    return promise;
  }

  // In-process primary live watch: reuses routeLiveOpen/routeLiveCancel target
  // checks, quotas, peerUsable checks, opening deadlines and extension projection.
  function internalLive(clientDeviceId, targetDeviceId, target, handlers) {
    if (closed) throw internalResultError('DISCONNECTED', 'not-sent');
    if (!handlers || typeof handlers.onFrame !== 'function' || typeof handlers.onEnd !== 'function') {
      throw invalid('internal live requires onFrame and onEnd callbacks');
    }
    assertId(clientDeviceId, 'clientDeviceId');
    assertId(targetDeviceId, 'targetDeviceId');
    const normalizedTarget = normalizeLiveTarget(target);
    if (normalizedTarget.kind !== 'primary') {
      throw invalid('internal live only supports primary targets');
    }
    let device = null;
    try { device = registry.get(clientDeviceId); } catch { device = null; }
    if (device === null || device.revokedAt !== null) {
      throw internalResultError('REVOKED', 'not-sent');
    }
    const client = internalClient(clientDeviceId);
    if (client.dead) {
      throw internalResultError('DISCONNECTED', 'not-sent');
    }
    client.version = device.credentialVersion;
    const watchId = randomUUID();
    if (liveRoutes.findByClientWatch(client, watchId) || internalLiveWatches.has(watchId)) {
      throw internalResultError('INVALID_ARGUMENT', 'not-sent');
    }
    const watch = {
      watchId,
      client,
      targetDeviceId,
      onFrame: handlers.onFrame,
      onEnd: handlers.onEnd,
      closed: false,
    };
    internalLiveWatches.set(watchId, watch);
    routeLiveOpen(client, {
      type: 'live-open',
      watchId,
      targetDeviceId,
      target: normalizedTarget,
    });
    if (!watch.closed && !liveRoutes.findByClientWatch(client, watchId)) {
      watch.closed = true;
      internalLiveWatches.delete(watchId);
      try { watch.onEnd({ type: 'end', reason: 'error', code: 'DISCONNECTED' }); } catch { /* ignore */ }
    }
    return {
      watchId,
      cancel() {
        if (watch.closed) return;
        watch.closed = true;
        internalLiveWatches.delete(watchId);
        routeLiveCancel(client, { type: 'live-cancel', watchId });
      },
    };
  }

  // ---- Module 14 live observation routing ----

  function sendLiveEnd(conn, watchId, targetDeviceId, reason, code) {
    // No stream frame to a client that is no longer authenticated at the same
    // credential version; the route is already removed by the caller.
    if (!peerUsable(conn)) return false;
    const frame = code === undefined
      ? { type: 'live-end', watchId, targetDeviceId, reason }
      : { type: 'live-end', watchId, targetDeviceId, reason, code };
    if (!writeFrame(conn.ws, frame, noop)) {
      try { conn.ws.terminate(); } catch { /* socket gone */ }
      return false;
    }
    return true;
  }

  function sendLiveEndFixed(conn, watchId, targetDeviceId, code) {
    return sendLiveEnd(conn, watchId, targetDeviceId, 'error', code);
  }

  function routeLiveOpen(conn, frame) {
    if (liveRoutes.findByClientWatch(conn, frame.watchId)) {
      return closeWith(conn, RELAY_CLOSE.BAD_FRAME);
    }
    const peer = deviceMap.get(frame.targetDeviceId);
    if (!peer || !peerUsable(peer) || peer.controlProtocol !== 2) {
      const code = !peer || !peerUsable(peer) ? 'OFFLINE' : 'CONTROL_UNAVAILABLE';
      return sendLiveEndFixed(conn, frame.watchId, frame.targetDeviceId, code);
    }
    if ((frame.target.kind === 'browser' && !peer.liveExtensions.browserScreencast) ||
        (frame.target.kind === 'shower' && !peer.liveExtensions.showerVideo)) {
      return sendLiveEndFixed(conn, frame.watchId, frame.targetDeviceId, 'CONTROL_UNAVAILABLE');
    }
    if (frame.target.kind === 'scopes' && !peer.liveExtensions.scopeDirectory) {
      return sendLiveEndFixed(conn, frame.watchId, frame.targetDeviceId, 'CONTROL_UNAVAILABLE');
    }
    // Field deltas only when the watching client and the Host both negotiated
    // primary-delta-v1 with this relay; any legacy hop keeps full snapshots.
    const delta = frame.target.kind === 'primary' &&
      conn.liveExtensions.primaryDelta === true && peer.liveExtensions.primaryDelta === true;
    const outboundTarget = frame.target.googleApproval
      && !(conn.liveExtensions?.googleApproval && peer.liveExtensions?.googleApproval)
      ? (({ googleApproval: _, ...rest }) => rest)(frame.target)
      : frame.target;
    const record = liveRoutes.open(conn, frame.watchId, peer, frame.targetDeviceId, outboundTarget, delta);
    if (!record) {
      return sendLiveEndFixed(conn, frame.watchId, frame.targetDeviceId, 'RPC_BUSY');
    }
    if (!writeFrame(peer.ws, {
      type: 'live-request',
      routeId: record.routeId,
      fromDeviceId: conn.deviceId,
      target: record.target,
      ...(record.delta ? { delta: true } : {})
    }, (err) => {
      if (err) {
        try { peer.ws.terminate(); } catch { /* socket gone */ }
      }
    })) {
      liveRoutes.remove(record.routeId);
      const code = peer.dead || peer.ws.readyState !== WS_OPEN ? 'OFFLINE' : 'BACKPRESSURE';
      sendLiveEndFixed(conn, frame.watchId, frame.targetDeviceId, code);
    }
  }

  function routeLiveCancel(conn, frame) {
    const record = liveRoutes.findByClientWatch(conn, frame.watchId);
    if (!record) return; // duplicate/late cancel is harmless
    liveRoutes.remove(record.routeId);
    if (peerUsable(record.host)) {
      writeFrame(record.host.ws, {
        type: 'live-cancel',
        routeId: record.routeId
      }, noop);
    }
  }

  function receiveLiveRoute(conn, routeId) {
    const record = liveRoutes.findByRoute(routeId);
    // Only the exact host conn a watch was opened against may feed it; stale,
    // late, duplicate or wrong-host frames are ignored.
    if (!record || record.host !== conn) return;
    if (!peerUsable(record.client)) {
      liveRoutes.remove(record.routeId);
      if (peerUsable(record.host)) {
        writeFrame(record.host.ws, {
          type: 'live-cancel',
          routeId: record.routeId
        }, noop);
      }
      return;
    }
    return record;
  }

  // A Shower channel is full duplex. Only the endpoints parse RustDesk messages.
  function routeShowerInput(conn, packet) {
    const record = liveRoutes.findByClientWatch(conn, packet.streamId);
    if (record?.target.kind !== 'shower' || !peerUsable(record.host)) return;
    const ws = record.host.ws;
    if (ws.bufferedAmount + packet.bytes.length > RELAY_HIGH_WATER_BYTES) {
      liveRoutes.remove(record.routeId);
      writeFrame(ws, { type: 'live-cancel', routeId: record.routeId }, noop);
      return sendLiveEndFixed(conn, record.watchId, record.targetDeviceId, 'BACKPRESSURE');
    }
    ws.send(addressVideoPacket(packet, record.routeId), { binary: true }, err => { if (err) ws.terminate(); });
  }

  function routeVideoFrame(conn, packet) {
    const record = receiveLiveRoute(conn, packet.streamId);
    if (!record) return;
    const shower = packet.type === 'shower-frame';
    if (shower ? record.target.kind !== 'shower' :
        record.target.kind !== 'browser' || (record.seq !== null && packet.seq <= record.seq)) {
      return closeWith(conn, RELAY_CLOSE.BAD_FRAME);
    }
    const ws = record.client.ws;
    const feedback = shower && isShowerFeedback(packet.payload);
    const limit = feedback ? RELAY_HIGH_WATER_BYTES : BROWSER_STREAM_HIGH_WATER_BYTES;
    if (ws.readyState !== WS_OPEN || ws.bufferedAmount + packet.bytes.length > limit) {
      if (feedback) {
        routeLiveCancel(record.client, record);
        sendLiveEndFixed(record.client, record.watchId, record.targetDeviceId, 'BACKPRESSURE');
      }
      return; // The next sequence gap requests a fresh IDR; never queue stale pictures.
    }
    try {
      ws.send(addressVideoPacket(packet, record.watchId), { binary: true }, (err) => {
        if (err) ws.terminate();
      });
      if (!shower) record.seq = packet.seq;
      record.opening = false;
      delete record.openingDeadline;
    } catch {
      ws.terminate();
    }
  }

  function routeLiveAck(conn, frame) {
    const record = liveRoutes.findByClientWatch(conn, frame.watchId);
    if (!record || record.target.kind !== 'browser' || record.seq === null ||
        frame.seq > record.seq || frame.seq <= (record.ackedSeq ?? 0) || !peerUsable(record.host)) return;
    if (writeFrame(record.host.ws, {
      type: 'live-ack', routeId: record.routeId, seq: frame.seq,
    }, noop)) record.ackedSeq = frame.seq;
  }

  function routeLiveFrame(conn, frame) {
    const record = receiveLiveRoute(conn, frame.routeId);
    if (!record) return;
    const applied = liveRoutes.applyFrame(record, frame.frame, { liveExtensions: conn.liveExtensions });
    if (!applied.ok) {
      return closeWith(conn, RELAY_CLOSE.BAD_FRAME);
    }
    const outboundSnapshot =
      applied.snapshot.type === 'scope-snapshot' || applied.snapshot.type === 'scope-update'
        ? applied.snapshot
        : applied.snapshot.type === 'update'
          ? projectLiveUpdateForPeer(applied.snapshot, record.client.liveExtensions)
          : projectLiveSnapshotForPeer(applied.snapshot, record.client.liveExtensions);
    if (!writeFrame(record.client.ws, {
      type: 'live-frame',
      watchId: record.watchId,
      targetDeviceId: record.targetDeviceId,
      frame: outboundSnapshot
    }, noop)) {
      // Backpressured client cannot receive the stream: cancel the host and
      // terminate rather than queue unboundedly or silently drop frames.
      if (liveRoutes.remove(record.routeId) && peerUsable(record.host)) {
        writeFrame(record.host.ws, {
          type: 'live-cancel',
          routeId: record.routeId
        }, noop);
      }
      try { record.client.ws.terminate(); } catch { /* socket gone */ }
    }
  }

  function routeLiveEnd(conn, frame) {
    const record = liveRoutes.findByRoute(frame.routeId);
    if (!record || record.host !== conn) return;
    liveRoutes.remove(record.routeId);
    sendLiveEnd(record.client, record.watchId, record.targetDeviceId, frame.reason, frame.code);
  }

  function directoryItem(device, includeNames) {
    const host = deviceMap.get(device.deviceId);
    const online = host !== undefined && peerUsable(host);
    return {
      deviceId: device.deviceId,
      online,
      controlProtocol: online ? host.controlProtocol : 0,
      scopeProtocol: online ? host.scopeProtocol : 0,
      ...(includeNames ? {
        displayName: device.displayName ?? device.deviceId,
        ...(device.platform !== null ? { platform: device.platform } : {})
      } : {})
    };
  }

  function routeDeviceRename(conn, frame) {
    let result;
    let renamedDeviceId = null;
    try {
      const device = registry.rename(frame.deviceId, frame.displayName);
      renamedDeviceId = device.deviceId;
      result = { type: 'device-renamed', callId: frame.callId, ok: true, item: directoryItem(device, true) };
    } catch (err) {
      result = { type: 'device-renamed', callId: frame.callId, ok: false,
        code: err?.code === 'DEVICE_NOT_FOUND' ? 'DEVICE_NOT_FOUND' : 'INTERNAL' };
    }
    if (!writeFrame(conn.ws, result, noop)) {
      try { conn.ws.terminate(); } catch { /* socket gone */ }
    }
    if (renamedDeviceId !== null && !closed) {
      notifyDirectoryChange({ kind: 'device-renamed', deviceId: renamedDeviceId });
    }
  }

  function routeDevicesList(conn, frame) {
    let page;
    try {
      page = registry.listActive({
        limit: frame.limit === undefined ? 20 : frame.limit,
        cursor: frame.cursor === undefined ? null : frame.cursor
      });
    } catch {
      return sendDevicesResult(conn, frame.callId, { ok: false, code: 'INTERNAL' });
    }
    const items = page.items.map((device) => directoryItem(device, frame.names === 1));
    sendDevicesResult(conn, frame.callId, { ok: true, items, nextCursor: page.nextCursor });
  }

  function sendDevicesResult(conn, callId, result) {
    const outbound = result.ok
      ? { type: 'devices-result', callId, ok: true, items: result.items, nextCursor: result.nextCursor }
      : { type: 'devices-result', callId, ok: false, code: result.code };
    if (!writeFrame(conn.ws, outbound, noop)) {
      try { conn.ws.terminate(); } catch { /* socket gone */ }
    }
  }

  function cancelClientLiveRoutes(conn) {
    for (const record of liveRoutes.listForClient(conn)) {
      liveRoutes.remove(record.routeId);
      if (peerUsable(record.host)) {
        writeFrame(record.host.ws, {
          type: 'live-cancel',
          routeId: record.routeId
        }, noop);
      }
    }
  }

  function failHostLiveRoutes(conn) {
    for (const record of liveRoutes.listForHost(conn)) {
      liveRoutes.remove(record.routeId);
      sendLiveEndFixed(record.client, record.watchId, record.targetDeviceId, 'DISCONNECTED');
    }
  }

  function cancelClientControlRoutes(conn) {
    for (const record of controlRoutes.listForClient(conn)) {
      controlRoutes.remove(record.routeId);
      if (peerUsable(record.host)) {
        writeFrame(record.host.ws, {
          type: 'control-cancel',
          routeId: record.routeId
        }, noop);
      }
    }
  }

  function failHostControlRoutes(conn) {
    for (const record of controlRoutes.listForHost(conn)) {
      controlRoutes.remove(record.routeId);
      sendControlResult(record, false, 'DISCONNECTED', 'unconfirmed');
    }
  }

  function onFrame(conn, data, isBinary) {
    let frame;
    try {
      frame = readClientFrame(data, isBinary, { liveExtensions: conn.liveExtensions });
    } catch {
      return closeWith(conn, RELAY_CLOSE.BAD_FRAME);
    }

    if (conn.deviceId === null) {
      if (frame.type !== 'hello') {
        return closeWith(conn, RELAY_CLOSE.BAD_FRAME);
      }
      let device;
      try {
        device = registry.authenticate(frame.deviceId, frame.token);
      } catch {
        device = null;
      }
      if (device === null) {
        return closeWith(conn, RELAY_CLOSE.UNAUTHORIZED);
      }
      if ((frame.role ?? 'host') === 'host' && (frame.displayName !== undefined || frame.platform !== undefined)) {
        try {
          device = registry.updateMetadata(device.deviceId, frame);
        } catch {
          return closeWith(conn, RELAY_CLOSE.REVOKED);
        }
      }
      conn.deviceId = device.deviceId;
      conn.version = device.credentialVersion;
      conn.alive = true;
      conn.role = frame.role === 'client' ? 'client' : 'host';
      conn.controlProtocol = frame.controlProtocol === 2 ? 2 : (frame.controlProtocol === 1 ? 1 : 0);
      conn.scopeProtocol = frame.scopeProtocol === 1 ? 1 : 0;
      clearTimeout(conn.helloTimer);

      // One host conn per device (legacy REPLACED semantics); clients of the
      // same registered device are independent peers and never replace it.
      let replacedHost = false;
      if (conn.role === 'host') {
        conn.sessionSeq = ++nextHostSessionSeq;
        const previous = deviceMap.get(conn.deviceId);
        replacedHost = Boolean(previous);
        deviceMap.set(conn.deviceId, conn);
        if (previous) {
          previous.replaced = true;
          closeWith(previous, RELAY_CLOSE.REPLACED);
          // connCleanup cannot see the replaced host leave once the map points to the new conn.
          notifyHostDisconnect(previous);
        }
      }
      const ready = {
        type: 'ready',
        protocolVersion: 1,
        deviceId: conn.deviceId
      };
      if (conn.role === 'client') ready.role = 'client';
      if (conn.scopeProtocol === 1) ready.scopeProtocol = 1;
      if (conn.controlProtocol === 2) ready.controlProtocol = 2;
      if (!writeFrame(conn.ws, ready, noop)) {
        closeWith(conn, 1009);
      } else if (conn.role === 'host' && !closed) {
        notifyDirectoryChange({
          kind: replacedHost ? 'host-replaced' : 'host-online',
          deviceId: conn.deviceId,
        });
      }
      return;
    }

    if (frame.type === 'hello') {
      return closeWith(conn, RELAY_CLOSE.BAD_FRAME);
    }
    if (conn.replaced) return;

    // Source still enabled at the authenticated credentialVersion? Registry read
    // failure means the frame is not routed (no unverified pass-through).
    let current;
    try {
      current = registry.get(conn.deviceId);
    } catch {
      return;
    }
    if (
      current === null || current.revokedAt !== null ||
      current.credentialVersion !== conn.version
    ) {
      return closeWith(conn, RELAY_CLOSE.REVOKED);
    }

    if (frame.type === 'browser-egress') {
      if (conn.controlProtocol !== 2 || !conn.browserEgress) return closeWith(conn, RELAY_CLOSE.REVOKED);
      return browserEgress.handle(conn, frame);
    }
    // Roles separate traffic, not credential privilege: clients only
    // place/cancel control calls; hosts only send legacy frames and control
    // results. Role violations close 4403 (REVOKED) without routing.
    if (conn.role === 'client') {
      if (frame.type === 'control-call' || frame.type === 'control-cancel') {
        // v1 control: any authenticated client
      } else if (
        (frame.type === 'shower-input' || frame.type === 'live-open' || frame.type === 'live-cancel' || frame.type === 'live-ack' ||
          frame.type === 'devices-list' || frame.type === 'device-rename') &&
        conn.controlProtocol === 2
      ) {
        // v2 live client frames
      } else {
        return closeWith(conn, RELAY_CLOSE.REVOKED);
      }
    } else if (SCOPE_BUSINESS_FRAME_TYPES.has(frame.type)) {
      if (conn.scopeProtocol !== 1) {
        return closeWith(conn, RELAY_CLOSE.REVOKED);
      }
    } else if (frame.type === 'control-call' || frame.type === 'control-cancel' ||
               frame.type === 'shower-input' || frame.type === 'live-open' || frame.type === 'live-cancel' || frame.type === 'live-ack' ||
               frame.type === 'devices-list' || frame.type === 'device-rename') {
      return closeWith(conn, RELAY_CLOSE.REVOKED);
    } else if ((frame.type === 'live-frame' || frame.type === 'live-end' || frame.type === 'browser-frame' || frame.type === 'shower-frame') && conn.controlProtocol !== 2) {
      return closeWith(conn, RELAY_CLOSE.REVOKED);
    }

    switch (frame.type) {
      case 'deliver': {
        if (
          frame.message.sourceDeviceId !== conn.deviceId ||
          frame.targetDeviceId === conn.deviceId
        ) {
          return closeWith(conn, RELAY_CLOSE.REVOKED);
        }
        return routeDeliver(conn, frame);
      }
      case 'ack': {
        if (
          frame.ack.recipientDeviceId !== conn.deviceId ||
          frame.targetDeviceId === conn.deviceId
        ) {
          return closeWith(conn, RELAY_CLOSE.REVOKED);
        }
        return routeAck(conn, frame);
      }
      case 'reject': {
        if (!DELIVERY_REJECT_CODES.has(frame.code)) {
          return closeWith(conn, RELAY_CLOSE.BAD_FRAME);
        }
        return routeReject(conn, frame);
      }
      case 'scope-offer':
        return routeScopeOffer(conn, frame);
      case 'scope-ack':
        return routeScopeAck(conn, frame);
      case 'scope-reject':
        return routeScopeReject(conn, frame);
      case 'replica-request':
        return routeReplicaRequest(conn, frame);
      case 'replica-result':
        return routeReplicaResult(conn, frame);
      case 'control-call':
        return routeControlCall(conn, frame);
      case 'control-cancel':
        return routeControlCancel(conn, frame);
      case 'control-result':
        return routeControlResult(conn, frame);
      case 'live-open':
        return routeLiveOpen(conn, frame);
      case 'live-cancel':
        return routeLiveCancel(conn, frame);
      case 'live-ack':
        return routeLiveAck(conn, frame);
      case 'shower-input':
        return routeShowerInput(conn, frame);
      case 'devices-list':
        return routeDevicesList(conn, frame);
      case 'device-rename':
        return routeDeviceRename(conn, frame);
      case 'live-frame':
        return routeLiveFrame(conn, frame);
      case 'shower-frame':
      case 'browser-frame':
        return routeVideoFrame(conn, frame);
      case 'live-end':
        return routeLiveEnd(conn, frame);
      default:
        return closeWith(conn, RELAY_CLOSE.BAD_FRAME);
    }
  }

  function onConnection(ws, liveExtensions, headers) {
    if (closed) {
      try { ws.terminate(); } catch { /* socket gone */ }
      return;
    }
    const conn = {
      ws,
      deviceId: null,
      version: 0,
      role: 'host',
      controlProtocol: 0,
      scopeProtocol: 0,
      sessionSeq: 0,
      liveExtensions,
      browserEgress: headers['x-pibot-browser-egress'] === '1',
      phoneApps: headers['x-pibot-phone-apps'] === PHONE_APP_PROTOCOL,
      helloTimer: null,
      alive: true,
      dead: false,
      replaced: false,
      disconnectNotified: false
    };
    allConns.add(conn);

    ws.on('error', noop); // socket errors are terminal; close event cleans up
    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      if (conn.dead) return;
      onFrame(conn, data, isBinary);
    });
    ws.on('close', () => {
      conn.dead = true;
      connCleanup(conn);
      allConns.delete(conn);
    });

    conn.helloTimer = setTimeout(() => {
      closeWith(conn, RELAY_CLOSE.HELLO_TIMEOUT);
    }, RELAY_HELLO_TIMEOUT_MS);
  }

  function onUpgrade(req, socket, head) {
    if (closed) {
      return rejectUpgrade(socket, 503, 'Service Unavailable');
    }
    // Exact upgrade path only: no query/hash/userinfo.
    if (req.url !== '/v1/link') {
      return rejectUpgrade(socket, 404, 'Not Found');
    }
    if (req.headers.origin !== undefined || req.headers['sec-websocket-origin'] !== undefined) {
      return rejectUpgrade(socket, 403, 'Forbidden');
    }
    if (req.headers[CLIPBOARD_UPGRADE_HEADER] !== undefined) {
      return clipboardRelay.handleUpgrade(req, socket, head);
    }
    if (upgradeSockets.size >= MAX_CONNECTIONS) {
      return rejectUpgrade(socket, 503, 'Service Unavailable');
    }
    upgradeSockets.add(socket);
    socket.on('error', noop);
    socket.on('close', () => {
      upgradeSockets.delete(socket);
    });
    const liveExtensions = intersectLiveExtensions(
      ALL_LIVE_EXTENSIONS,
      parseLiveExtensionsHeader(req.headers?.[LIVE_EXTENSIONS_HEADER]),
    );
    upgradeLiveExtensions.set(req, liveExtensions);
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        onConnection(ws, liveExtensions, req.headers);
      });
    } catch {
      socket.destroy();
    }
  }

  // Same listener in both modes: on the caller-owned server it is detached on
  // close so a surviving HTTP listener keeps no stale upgrade path.
  server.on('upgrade', onUpgrade);
  server.on('error', noop); // listener errors after bind never crash the process

  // Credential and heartbeat scans cover every authenticated host AND client
  // connection, not only deviceMap hosts.
  const registryCheckTimer = setInterval(() => {
    for (const conn of allConns) {
      if (conn.dead || conn.replaced || conn.deviceId === null) continue;
      let device;
      try {
        device = registry.get(conn.deviceId);
      } catch {
        continue;
      }
      if (
        device === null || device.revokedAt !== null ||
        device.credentialVersion !== conn.version
      ) {
        closeWith(conn, RELAY_CLOSE.REVOKED);
      }
    }
  }, 1000);

  const heartbeatTimer = setInterval(() => {
    for (const conn of allConns) {
      if (conn.dead || conn.replaced || conn.deviceId === null) continue;
      if (!conn.alive) {
        // previous ping was unanswered: peer is dead
        try {
          conn.ws.terminate();
        } catch {
          /* socket gone */
        }
      } else {
        conn.alive = false;
        try {
          conn.ws.ping();
        } catch {
          /* socket gone */
        }
      }
    }
  }, RELAY_HEARTBEAT_MS);

  // Shared expiry scan (<=1s granularity): control calls expire ->
  // TIMEOUT/unconfirmed; live opening watchers that got no valid snapshot
  // within the deadline expire -> TIMEOUT end + best-effort host cancel.
  const controlTimer = setInterval(() => {
    const now = Date.now();
    for (const record of controlRoutes.expired(now)) {
      controlRoutes.remove(record.routeId);
      sendControlResult(record, false, 'TIMEOUT', 'unconfirmed');
      if (peerUsable(record.host)) {
        writeFrame(record.host.ws, {
          type: 'control-cancel',
          routeId: record.routeId
        }, noop);
      }
    }
    for (const record of liveRoutes.expiredOpening(now)) {
      liveRoutes.remove(record.routeId);
      if (peerUsable(record.host)) {
        writeFrame(record.host.ws, {
          type: 'live-cancel',
          routeId: record.routeId
        }, noop);
      }
      sendLiveEndFixed(record.client, record.watchId, record.targetDeviceId, 'TIMEOUT');
    }
  }, 1000);

  let closing = null;
  function close() {
    if (closing === null) {
      closing = (async () => {
        closed = true;
        directoryChangeListeners.clear();
        const errors = [];
        const capture = (fn) => {
          try { fn(); } catch (err) { errors.push(err); }
        };
        clearInterval(registryCheckTimer);
        clearInterval(heartbeatTimer);
        clearInterval(controlTimer);
        for (const conn of allConns) {
          clearTimeout(conn.helloTimer);
          conn.dead = true;
          capture(() => conn.ws.terminate());
        }
        deviceMap.clear();
        controlRoutes.clear();
        liveRoutes.clear();
        // In-process callers have no socket close event: fail every pending
        // internal call before the correlation tables are gone for good.
        for (const pending of internalPending.values()) {
          pending.reject(internalResultError('DISCONNECTED', 'unconfirmed'));
        }
        internalPending.clear();
        const activeInternalWatches = [...internalLiveWatches.values()];
        internalLiveWatches.clear();
        for (const watch of activeInternalWatches) {
          if (watch.closed) continue;
          watch.closed = true;
          try {
            watch.onEnd({ type: 'end', reason: 'error', code: 'DISCONNECTED' });
          } catch { /* callback must not break relay close */ }
        }
        for (const conn of internalClients.values()) conn.dead = true;
        internalClients.clear();
        for (const socket of upgradeSockets) {
          capture(() => socket.destroy());
        }
        upgradeSockets.clear();
        try {
          await clipboardRelay.close();
        } catch (err) {
          errors.push(err);
        }
        await new Promise((resolve) => {
          try {
            wss.close(() => resolve());
          } catch (err) {
            errors.push(err);
            resolve();
          }
        });
        if (!ownsServer) {
          // Caller-owned listener: detach the upgrade path only; the owner
          // (e.g. the center app) performs its own HTTP shutdown.
          capture(() => server.removeListener('upgrade', onUpgrade));
          capture(() => server.removeListener('error', noop));
        } else {
          await new Promise((resolve) => {
            let settled = false;
            const finish = () => {
              if (!settled) {
                settled = true;
                resolve();
              }
            };
            try {
              server.close(finish);
              // Pending slow/keep-alive HTTP connections must not block close.
              server.closeIdleConnections();
              server.closeAllConnections();
            } catch (err) {
              errors.push(err);
              finish();
            }
          });
        }
        capture(() => registry.close());
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, 'relay server close cleanup failed');
      })();
    }
    return closing;
  }

  if (ownsServer) {
    try {
      await new Promise((resolve, reject) => {
        const onListenError = (err) => reject(err);
        server.once('error', onListenError);
        server.listen(port, listenHost, () => {
          server.removeListener('error', onListenError);
          resolve();
        });
      });
    } catch (err) {
      closed = true;
      clearInterval(registryCheckTimer);
      clearInterval(heartbeatTimer);
      clearInterval(controlTimer);
      controlRoutes.clear();
      liveRoutes.clear();
      for (const conn of allConns) {
        clearTimeout(conn.helloTimer);
        try { conn.ws.terminate(); } catch { /* ignore */ }
      }
      for (const pending of internalPending.values()) {
        pending.reject(internalResultError('DISCONNECTED', 'unconfirmed'));
      }
      internalPending.clear();
      try { await clipboardRelay.close(); } catch { /* ignore */ }
      try { wss.close(); } catch { /* ignore */ }
      try { server.close(); } catch { /* ignore */ }
      try { registry.close(); } catch { /* ignore */ }
      throw err;
    }
  }

  const addr = ownsServer ? server.address() : null;
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : port;
  const scheme = tlsOptions ? 'wss' : 'ws';
  const hostPart = listenHost.includes(':') ? `[${listenHost}]` : listenHost;

  return {
    // In shared-server mode the public WSS URL is derived from the configured
    // public origin by the caller; the relay itself never listens here.
    url: ownsServer ? `${scheme}://${hostPart}:${actualPort}/v1/link` : null,
    getStatus() {
      const onlineDeviceIds = [];
      for (const [deviceId, conn] of deviceMap) {
        if (!conn.dead && !conn.replaced) onlineDeviceIds.push(deviceId);
      }
      onlineDeviceIds.sort();
      let pendingConnections = 0;
      for (const conn of allConns) {
        if (!conn.dead && conn.deviceId === null) pendingConnections += 1;
      }
      return { onlineDeviceIds, pendingConnections };
    },
    getOnlineHosts() {
      const hosts = new Map();
      for (const [deviceId, conn] of deviceMap) {
        if (peerUsable(conn)) {
          hosts.set(deviceId, {
            controlProtocol: conn.controlProtocol,
            scopeProtocol: conn.scopeProtocol,
            sessionSeq: conn.sessionSeq,
          });
        }
      }
      return hosts;
    },
    onDirectoryChange(listener) {
      if (typeof listener !== 'function') return () => {};
      directoryChangeListeners.add(listener);
      return () => { directoryChangeListeners.delete(listener); };
    },
    // In-process control call: same whitelist/identity/timeouts as a
    // remote client conn. Rejects with an Error carrying {code, outcome}.
    call: internalCall,
    // In-process primary live watch: reuses routeLiveOpen/routeLiveCancel.
    live: internalLive,
    close
  };
}
