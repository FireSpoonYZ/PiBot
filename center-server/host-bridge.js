import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openRelayRegistry } from '../host-core/relay-registry.js';

const credentialId = 'center-internal-relay-client';
export function openHostBridge({ dataRoot, store, relay }) {
  const registry = openRelayRegistry({ dataRoot });
  const path = join(dataRoot, 'center-relay-client.json');
  let deviceId;
  try {
    try { deviceId = JSON.parse(readFileSync(path, 'utf8')).deviceId; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      deviceId = `center-${randomUUID()}`;
      writeFileSync(path, JSON.stringify({ deviceId }), { flag: 'wx', mode: 0o600 });
    }
    let credential = store.getCredential(credentialId);
    if (!credential) credential = store.putCredential(credentialId, { value: randomBytes(32).toString('base64url'), expectedRevision: null });
    const token = store.resolveCredential(credentialId);
    registry.register({ deviceId, token });
    const unsubscribers = new Set();
    const activeLiveCancels = new Set();
    let closed = false;
    return {
      deviceId,
      registry,
      listDevices() {
        const online = new Set(relay.getStatus().onlineDeviceIds);
        return registry.list().filter(d => d.deviceId !== deviceId && d.revokedAt === null).map(d => ({ deviceId: d.deviceId, name: d.displayName || d.deviceId, online: online.has(d.deviceId) }));
      },
      // Authoritative owner devices for host bot-directory sync: excludes the
      // internal relay client and revoked devices, and carries live relay
      // protocol capabilities and per-connection sessionSeq when available.
      listDirectoryDevices() {
        const hasOnlineHosts = typeof relay.getOnlineHosts === 'function';
        const onlineHosts = hasOnlineHosts ? relay.getOnlineHosts() : null;
        const onlineIds = hasOnlineHosts ? null : new Set(relay.getStatus().onlineDeviceIds);
        const lookupOnlineHost = (id) => {
          if (!onlineHosts) return null;
          if (onlineHosts instanceof Map) return onlineHosts.get(id) ?? null;
          return Object.prototype.hasOwnProperty.call(onlineHosts, id) ? (onlineHosts[id] ?? null) : null;
        };
        return registry.list()
          .filter(d => d.deviceId !== deviceId && d.revokedAt === null)
          .map(d => {
            const host = lookupOnlineHost(d.deviceId);
            const online = onlineHosts ? Boolean(host) : onlineIds.has(d.deviceId);
            return {
              deviceId: d.deviceId,
              name: d.displayName || d.deviceId,
              online,
              ...(d.platform ? { platform: d.platform } : {}),
              ...(onlineHosts ? {
                controlProtocol: online ? host.controlProtocol : 0,
                scopeProtocol: online ? host.scopeProtocol : 0,
                hostSessionSeq: online ? host.sessionSeq : 0,
              } : {}),
            };
          });
      },
      onDirectoryChange(listener) {
        if (typeof listener !== 'function' || typeof relay.onDirectoryChange !== 'function') return () => {};
        const off = relay.onDirectoryChange((event) => {
          if (event?.deviceId === deviceId) return;
          listener(event);
        });
        const cleanup = () => {
          unsubscribers.delete(cleanup);
          off();
        };
        unsubscribers.add(cleanup);
        return cleanup;
      },
      // In-process relay client call: reuses the relay's control route table,
      // method whitelist, target identity and timeouts — no
      // second WebSocket to the public link URL and no relaxed permissions.
      async call(target, method, params) {
        if (!relay.getStatus().onlineDeviceIds.includes(target)) throw Object.assign(new Error('Device offline'), { code: 'DEVICE_OFFLINE', outcome: 'not-sent' });
        return relay.call(deviceId, target, method, params);
      },
      // In-process primary live observation over the relay's internalClient path.
      live(target, liveTarget, handlers) {
        if (closed) throw Object.assign(new Error('Host bridge closed'), { code: 'DISCONNECTED', outcome: 'not-sent' });
        if (typeof relay.live !== 'function') {
          throw Object.assign(new Error('Live streaming unavailable'), { code: 'CONTROL_UNAVAILABLE', outcome: 'not-sent' });
        }
        let cleaned = false;
        let cancelRef = null;
        const release = () => {
          if (cleaned) return;
          cleaned = true;
          if (cancelRef) activeLiveCancels.delete(cancelRef);
        };
        const watch = relay.live(deviceId, target, liveTarget, {
          onFrame: (frame) => handlers.onFrame(frame),
          onEnd: (endFrame) => {
            release();
            handlers.onEnd(endFrame);
          },
        });
        const cancel = () => {
          release();
          watch.cancel();
        };
        cancelRef = cancel;
        if (!cleaned) activeLiveCancels.add(cancel);
        return { watchId: watch.watchId, cancel };
      },
      close() {
        closed = true;
        for (const cancel of [...activeLiveCancels]) {
          try { cancel(); } catch { /* ignore */ }
        }
        activeLiveCancels.clear();
        for (const cleanup of [...unsubscribers]) cleanup();
        registry.close();
      },
    };
  } catch (error) { registry.close(); throw error; }
}
