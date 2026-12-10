import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OPTIONAL_MEMORY_PACKAGE_IDS = new Set([
  'e-launcher.hindsight',
  'e-launcher.file-memory',
]);
const VERSIONED_UPGRADE_PLUGIN_IDS = new Set([
  'e-launcher.hindsight',
  'e-launcher.rtk',
]);

export async function initializeBuiltinPlugins({ dataRoot, store, packages, bridge }) {
  const directory = fileURLToPath(new URL('../build/builtin-plugins/', import.meta.url));
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  const receiptFile = path.join(dataRoot, 'builtin-plugins.json');
  const initialized = await readFile(receiptFile, 'utf8').then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return {};
    throw error;
  });
  async function complete(accepted) {
    await packages.idle();
    const operation = store.getOperation(accepted.operationId);
    if (operation.phase === 'failed') throw new Error('Built-in plugin initialization failed: ' + operation.installationId);
    return operation;
  }
  async function saveInitialized() {
    await writeFile(receiptFile + '.tmp', JSON.stringify(initialized) + '\n', { mode: 0o600 });
    await rename(receiptFile + '.tmp', receiptFile);
  }
  for (const item of manifest) {
    const kind = item.kind ?? 'plugin';
    const previousVersion = initialized[item.id];
    const supportsVersionedUpgrade = kind === 'skill' || VERSIONED_UPGRADE_PLUGIN_IDS.has(item.id);
    if (previousVersion && (!supportsVersionedUpgrade || previousVersion === item.version)) continue;
    let installation = store.listInstallations().find(
      value => value.packageId === item.id && value.target === 'host' && value.kind === kind && !value.ownerBot,
    );
    if (previousVersion) {
      if (installation) {
        const artifact = await packages.uploadArtifact([await readFile(path.join(directory, item.file))]);
        await complete(await packages.update(installation.installationId, {
          requestId: randomUUID(),
          source: { type: 'artifact', artifactRef: artifact.artifactRef },
        }));
        const updated = store.getInstallation(installation.installationId);
        if (updated && updated.displayName !== item.displayName) {
          store.renameInstallation(updated.installationId, {
            displayName: item.displayName,
            expectedRevision: updated.revision,
          });
        }
      }
    } else if (!installation) {
      const isOptionalMemory = kind === 'plugin' && OPTIONAL_MEMORY_PACKAGE_IDS.has(item.id);
      try {
        const artifact = await packages.uploadArtifact([await readFile(path.join(directory, item.file))]);
        const operation = await complete(await packages.install({
          requestId: randomUUID(), kind, target: 'host',
          displayName: item.displayName, source: { type: 'artifact', artifactRef: artifact.artifactRef },
        }));
        installation = store.getInstallation(operation.installationId);
        if (item.enabled) await complete(await packages.enable(installation.installationId, { requestId: randomUUID() }));
      } catch (err) {
        if (!isOptionalMemory) throw err;
        console.warn(`[center] Optional built-in memory plugin ${item.id} initialization failed; continuing startup:`, err?.message || err);
        continue;
      }
    }
    // User choices, including uninstalling or disabling a bundled item, survive restarts.
    initialized[item.id] = item.version;
    await saveInitialized();
  }
  const retireKey = 'e-launcher.todo:retired';
  if (!manifest.some(item => item.id === 'e-launcher.todo') && !initialized[retireKey]) {
    const legacy = store.listInstallations().find(value => value.packageId === 'e-launcher.todo' && value.target === 'host');
    if (legacy && (legacy.enabled || legacy.desiredEnabled)) {
      await complete(await packages.disable(legacy.installationId, { requestId: randomUUID() }));
    }
    initialized[retireKey] = true;
    await saveInitialized();
  }
  // Bots that already existed when a new default capability (e.g. vault, rtk) shipped never ran initializeBotDefaults for it; the backfill is idempotent and keeps explicit disables.
  const resolveDevicePlatform = typeof bridge?.registry?.get === 'function'
    ? (deviceId) => bridge.registry.get(deviceId)?.platform
    : undefined;
  store.backfillDefaultBindings({ resolveDevicePlatform });
  store.reconcileMemoryPolicyBindings?.();
}
