import { isDeepStrictEqual } from 'node:util';

export const MEMORY_MODES = Object.freeze(['off', 'file', 'hindsight']);
export const MEMORY_PACKAGE_IDS = Object.freeze({
  file: 'e-launcher.file-memory',
  hindsight: 'e-launcher.hindsight',
});

const MEMORY_MODE_SET = new Set(MEMORY_MODES);

function fail(code, message, details) {
  const err = new Error(message);
  err.code = code;
  if (details !== undefined) err.details = details;
  throw err;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isMemoryPackageId(packageId) {
  return packageId === MEMORY_PACKAGE_IDS.file || packageId === MEMORY_PACKAGE_IDS.hindsight;
}

function isBuiltinMemoryInstallation(inst, packageId = null) {
  if (!inst || inst.target !== 'host' || inst.kind !== 'plugin' || inst.ownerBot) return false;
  if (packageId !== null) return inst.packageId === packageId;
  return isMemoryPackageId(inst.packageId);
}

/**
 * Validates and normalizes a Hindsight base URL matching plugins/hindsight/hindsight-client.js:79-102:
 * - Allows https:// or loopback http:// (localhost, 127.0.0.1, [::1])
 * - Forbids username/password credentials, query strings, and URL fragments
 * - Trims surrounding whitespace and trailing slashes
 */
export function validateHindsightBaseUrl(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'EMPTY', message: 'Hindsight baseUrl is required' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, code: 'EMPTY', message: 'Hindsight baseUrl is required' };
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, code: 'INVALID_URL', message: 'Hindsight baseUrl is not a valid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, code: 'INVALID_URL', message: 'Hindsight baseUrl must use http or https' };
  }
  if (url.username || url.password) {
    return { ok: false, code: 'INVALID_URL', message: 'Hindsight baseUrl must not contain credentials' };
  }
  if (url.search || url.hash || trimmed.includes('?') || trimmed.includes('#')) {
    return { ok: false, code: 'INVALID_URL', message: 'Hindsight baseUrl must not contain query or fragment' };
  }
  if (url.protocol === 'http:') {
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
      return {
        ok: false,
        code: 'HTTPS_REQUIRED',
        message: 'Hindsight http baseUrl must target loopback (use https for remote hosts)',
      };
    }
  }
  return { ok: true, normalized: url.href.replace(/\/+$/, '') };
}

function collectMemoryCredentialSlots(schema, value, getCredential, pointer = '') {
  if (!schema || typeof schema !== 'object') return [];
  if (schema.format === 'credential-ref') {
    const ref = typeof value === 'string' && value.length > 0 ? value : null;
    const record = ref ? getCredential(ref) : null;
    return [{
      path: pointer || '/',
      credentialRef: ref,
      refSet: Boolean(ref),
      configured: record?.configured === true,
      revision: record?.revision ?? null,
    }];
  }
  if (Array.isArray(value) && schema.items) {
    return value.flatMap((item, index) =>
      collectMemoryCredentialSlots(schema.items, item, getCredential, `${pointer}/${index}`),
    );
  }
  const properties = isPlainObject(schema.properties) ? { ...schema.properties } : {};
  if (isPlainObject(schema.additionalProperties) && isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (properties[key] === undefined) properties[key] = schema.additionalProperties;
    }
  }
  return Object.entries(properties).flatMap(([key, child]) =>
    collectMemoryCredentialSlots(
      child,
      isPlainObject(value) && Object.hasOwn(value, key) ? value[key] : undefined,
      getCredential,
      `${pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`,
    ),
  );
}

/**
 * Lossless SQLite schema migration v13 -> v14 for unified 3-tier Memory Policy.
 * Preserves existing Hindsight/file-memory global configs and per-Bot overrides
 * (including Hindsight projectId overrides so hindsightBankId never drifts).
 */
export function migrateMemoryPolicyV13ToV14(db, { withActivation, activeInstallation }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_policy (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'file', 'hindsight')),
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bot_memory_policies (
      device_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      override_mode TEXT CHECK (override_mode IS NULL OR override_mode IN ('off', 'file', 'hindsight')),
      hindsight_overrides_json TEXT NOT NULL DEFAULT '{}',
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (device_id, bot_id)
    );
  `);

  const existingPolicy = db.prepare('SELECT id FROM memory_policy WHERE id = 1').get();
  if (existingPolicy) return;

  const nowIso = new Date().toISOString();
  const installations = db.prepare('SELECT json FROM installations ORDER BY id').all()
    .map((row) => withActivation(JSON.parse(row.json)));

  const findInst = (packageId) => {
    const matches = installations.filter((inst) => isBuiltinMemoryInstallation(inst, packageId));
    if (matches.length === 0) return null;
    return matches.find((inst) => activeInstallation(inst)) ?? matches[0];
  };

  const hindsightInst = findInst(MEMORY_PACKAGE_IDS.hindsight);
  const fileMemoryInst = findInst(MEMORY_PACKAGE_IDS.file);

  const hindsightActive = Boolean(hindsightInst && activeInstallation(hindsightInst));
  const fileMemoryActive = Boolean(fileMemoryInst && activeInstallation(fileMemoryInst));

  let hindsightGlobalConfig = {};
  if (hindsightInst) {
    const cfgRow = db.prepare('SELECT json FROM installation_configs WHERE installation_id = ?')
      .get(hindsightInst.installationId);
    if (cfgRow) {
      try {
        const parsed = JSON.parse(cfgRow.json);
        if (isPlainObject(parsed)) hindsightGlobalConfig = parsed;
      } catch { /* Ignore malformed legacy JSON; treat as empty. */ }
    }
  }

  const hindsightHasValidBaseUrl = validateHindsightBaseUrl(hindsightGlobalConfig.baseUrl).ok;

  const readBindingsMap = (inst) => {
    const map = new Map();
    if (!inst) return map;
    const rows = db.prepare('SELECT device_id, bot_id, json FROM bindings WHERE installation_id = ?')
      .all(inst.installationId);
    for (const row of rows) {
      try {
        map.set(`${row.device_id}\0${row.bot_id}`, JSON.parse(row.json));
      } catch { /* Skip malformed binding row. */ }
    }
    return map;
  };

  const hindsightBindings = readBindingsMap(hindsightInst);
  const fileMemoryBindings = readBindingsMap(fileMemoryInst);

  const botKeyMap = new Map();
  for (const row of db.prepare('SELECT device_id, bot_id FROM device_bots ORDER BY device_id, bot_id').all()) {
    botKeyMap.set(`${row.device_id}\0${row.bot_id}`, { deviceId: row.device_id, botId: row.bot_id });
  }
  for (const key of hindsightBindings.keys()) {
    if (!botKeyMap.has(key)) {
      const sep = key.indexOf('\0');
      botKeyMap.set(key, { deviceId: key.slice(0, sep), botId: key.slice(sep + 1) });
    }
  }
  for (const key of fileMemoryBindings.keys()) {
    if (!botKeyMap.has(key)) {
      const sep = key.indexOf('\0');
      botKeyMap.set(key, { deviceId: key.slice(0, sep), botId: key.slice(sep + 1) });
    }
  }

  const allBots = [...botKeyMap.values()];
  const botOverrides = [];
  let globalMode = 'off';

  if (hindsightActive && hindsightHasValidBaseUrl) {
    globalMode = 'hindsight';
    for (const { deviceId, botId } of allBots) {
      const key = `${deviceId}\0${botId}`;
      const hsBinding = hindsightBindings.get(key);
      const fmBinding = fileMemoryBindings.get(key);
      const hsOverrides = isPlainObject(hsBinding?.overrides) ? hsBinding.overrides : {};
      const hasCustomHsOverrides = Object.keys(hsOverrides).length > 0;

      if (hsBinding && hsBinding.enabled === false) {
        const overrideMode = fileMemoryActive && fmBinding?.enabled === true ? 'file' : 'off';
        botOverrides.push({
          deviceId,
          botId,
          overrideMode,
          hindsightOverridesJson: JSON.stringify(hsOverrides),
        });
      } else if (!hsBinding && fileMemoryActive && fmBinding?.enabled === true) {
        botOverrides.push({
          deviceId,
          botId,
          overrideMode: 'file',
          hindsightOverridesJson: '{}',
        });
      } else if (hasCustomHsOverrides) {
        // Preserve custom Hindsight overrides (e.g. legacy projectId) to prevent hindsightBankId drift.
        botOverrides.push({
          deviceId,
          botId,
          overrideMode: 'hindsight',
          hindsightOverridesJson: JSON.stringify(hsOverrides),
        });
      }
    }
  } else {
    const fmBoundBots = fileMemoryActive
      ? allBots.filter(({ deviceId, botId }) => fileMemoryBindings.get(`${deviceId}\0${botId}`)?.enabled === true)
      : [];

    if (fileMemoryActive && fmBoundBots.length > 0) {
      if (fmBoundBots.length === allBots.length) {
        globalMode = 'file';
      } else {
        globalMode = 'off';
        for (const { deviceId, botId } of fmBoundBots) {
          botOverrides.push({
            deviceId,
            botId,
            overrideMode: 'file',
            hindsightOverridesJson: '{}',
          });
        }
      }
    }

    // Preserve any Bot that individually had an enabled Hindsight binding with its own valid baseUrl override.
    if (hindsightActive) {
      const overrideKeys = new Set(botOverrides.map((entry) => `${entry.deviceId}\0${entry.botId}`));
      for (const { deviceId, botId } of allBots) {
        const key = `${deviceId}\0${botId}`;
        if (overrideKeys.has(key)) continue;
        const hsBinding = hindsightBindings.get(key);
        const hsOverrides = isPlainObject(hsBinding?.overrides) ? hsBinding.overrides : {};
        if (hsBinding?.enabled === true && validateHindsightBaseUrl(hsOverrides.baseUrl).ok) {
          botOverrides.push({
            deviceId,
            botId,
            overrideMode: 'hindsight',
            hindsightOverridesJson: JSON.stringify(hsOverrides),
          });
        }
      }
    }
  }

  db.prepare('INSERT INTO memory_policy (id, mode, revision, updated_at) VALUES (1, ?, 0, ?)').run(globalMode, nowIso);
  const insertBotStmt = db.prepare(`
    INSERT INTO bot_memory_policies (device_id, bot_id, override_mode, hindsight_overrides_json, revision, updated_at)
    VALUES (?, ?, ?, ?, 0, ?)
  `);
  for (const entry of botOverrides) {
    insertBotStmt.run(entry.deviceId, entry.botId, entry.overrideMode, entry.hindsightOverridesJson, nowIso);
  }
}

export function memoryPolicyStore(db, transaction, helpers) {
  const {
    bump,
    merge,
    validate,
    configFor,
    credential,
    assertId,
    compareBotRefs,
    activeInstallation,
    listInstallations,
    listDeploymentPlans,
    listDeploymentReceipts,
    getDeviceRuntimeStatus,
    getRuntimeReceipt,
  } = helpers;

  function ensurePolicyRow() {
    const row = db.prepare('SELECT mode, revision, updated_at FROM memory_policy WHERE id = 1').get();
    if (row) {
      return {
        mode: MEMORY_MODE_SET.has(row.mode) ? row.mode : 'off',
        revision: Number(row.revision),
        updatedAt: row.updated_at,
      };
    }
    return transaction(() => {
      const existing = db.prepare('SELECT mode, revision, updated_at FROM memory_policy WHERE id = 1').get();
      if (existing) {
        return {
          mode: MEMORY_MODE_SET.has(existing.mode) ? existing.mode : 'off',
          revision: Number(existing.revision),
          updatedAt: existing.updated_at,
        };
      }
      const nowIso = new Date().toISOString();
      db.prepare('INSERT INTO memory_policy (id, mode, revision, updated_at) VALUES (1, ?, 0, ?)').run('off', nowIso);
      return { mode: 'off', revision: 0, updatedAt: nowIso };
    });
  }

  function readBotPolicyRow(deviceId, botId) {
    const row = db.prepare(
      'SELECT override_mode, hindsight_overrides_json, revision, updated_at FROM bot_memory_policies WHERE device_id = ? AND bot_id = ?',
    ).get(deviceId, botId);
    if (!row) {
      return {
        overrideMode: null,
        hindsightOverrides: {},
        revision: 0,
        updatedAt: null,
        exists: false,
      };
    }
    let hindsightOverrides = {};
    try {
      const parsed = JSON.parse(row.hindsight_overrides_json);
      if (isPlainObject(parsed)) hindsightOverrides = parsed;
    } catch { /* Fallback to empty overrides. */ }
    return {
      overrideMode: row.override_mode === null ? null : (MEMORY_MODE_SET.has(row.override_mode) ? row.override_mode : null),
      hindsightOverrides,
      revision: Number(row.revision),
      updatedAt: row.updated_at,
      exists: true,
    };
  }

  function findBuiltinMemoryInstallations() {
    const all = listInstallations();
    const findOne = (packageId) => {
      const matches = all.filter((inst) => isBuiltinMemoryInstallation(inst, packageId));
      if (matches.length === 0) return null;
      return matches.find((inst) => activeInstallation(inst)) ?? matches[0];
    };
    return {
      fileInst: findOne(MEMORY_PACKAGE_IDS.file),
      hindsightInst: findOne(MEMORY_PACKAGE_IDS.hindsight),
    };
  }

  function readRawBinding(deviceId, botId, installationId) {
    const row = db.prepare('SELECT json FROM bindings WHERE device_id = ? AND bot_id = ? AND installation_id = ?')
      .get(deviceId, botId, installationId);
    return row ? JSON.parse(row.json) : null;
  }

  function writeRawBinding(deviceId, botId, installationId, binding) {
    db.prepare(
      'INSERT INTO bindings VALUES (?, ?, ?, ?) ON CONFLICT(device_id, bot_id, installation_id) DO UPDATE SET json = excluded.json',
    ).run(deviceId, botId, installationId, JSON.stringify(binding));
  }

  function computeBackendStatus(inst, deviceId, botId, enabledForBot) {
    if (!inst) {
      return { deploymentStatus: 'unavailable', runtimeApplied: false, error: null };
    }
    if (!activeInstallation(inst)) {
      return {
        deploymentStatus: inst.activation?.status === 'failed' ? 'failed' : 'disabled',
        runtimeApplied: false,
        error: inst.activation?.error ?? null,
      };
    }
    if (!enabledForBot) {
      return { deploymentStatus: 'disabled', runtimeApplied: false, error: null };
    }
    const plan = listDeploymentPlans(deviceId).find((item) => item.installationId === inst.installationId) ?? null;
    const receipt = plan
      ? listDeploymentReceipts(inst.installationId)
          .filter((item) => item.deviceId === deviceId)
          .find((item) => item.planId === plan.planId) ?? null
      : null;
    const runtime = getDeviceRuntimeStatus(deviceId, false);
    const lastRuntime = getRuntimeReceipt(deviceId);
    const botReceipt = lastRuntime?.bots?.find((item) => item.botId === botId) ?? null;
    const capError = lastRuntime?.capabilityErrors?.find(
      (item) => item.botId === botId && item.installationId === inst.installationId,
    )?.error ?? null;
    const currentBotReceipt = botReceipt?.desiredRevision === runtime.desiredRevision;
    const packageApplied = Boolean(
      plan
      && receipt?.phase === 'applied'
      && receipt.health === 'ready'
      && receipt.appliedRevision === plan.desiredRevision
      && receipt.actualVersion === inst.targetVersion
      && plan.targetVersion === inst.targetVersion
      && !['disable', 'uninstall'].includes(plan.action),
    );
    const configApplied = Boolean(
      currentBotReceipt
      && botReceipt.status === 'applied'
      && botReceipt.appliedRevision === runtime.desiredRevision,
    );
    const failed = receipt?.phase === 'failed'
      || (currentBotReceipt && botReceipt.status === 'failed')
      || Boolean(currentBotReceipt && capError);
    const deploymentStatus = failed
      ? 'failed'
      : packageApplied && configApplied
        ? 'deployed'
        : receipt
          ? 'stale'
          : 'not-deployed';
    const runtimeApplied = Boolean(!failed && packageApplied && configApplied);
    const err = failed
      ? (capError ?? (currentBotReceipt ? botReceipt?.error : null) ?? receipt?.error ?? null)
      : null;
    return { deploymentStatus, runtimeApplied, error: err };
  }

  /**
   * Deterministically compiles mutually exclusive bindings for built-in file-memory and hindsight
   * Host plugins for the given Bots. Caller must hold a SQLite transaction.
   */
  function compileMemoryPolicyForBots(bots, { allowSkipInvalidHindsight = false } = {}) {
    const policy = ensurePolicyRow();
    const { fileInst, hindsightInst } = findBuiltinMemoryInstallations();
    const fileActive = Boolean(fileInst && activeInstallation(fileInst));
    const hindsightActive = Boolean(hindsightInst && activeInstallation(hindsightInst));
    const hsConfig = hindsightInst ? configFor(hindsightInst.installationId) : null;

    let changed = false;
    const affectedDevices = new Set();

    function syncBinding(deviceId, botId, inst, desiredEnabled, desiredOverrides) {
      if (!inst) return;
      const existing = readRawBinding(deviceId, botId, inst.installationId);
      if (!desiredEnabled) {
        if (!existing) return;
        const existingOverrides = isPlainObject(existing.overrides) ? existing.overrides : {};
        if (existing.enabled === false && Object.keys(existingOverrides).length === 0) return;
        writeRawBinding(deviceId, botId, inst.installationId, {
          deviceId,
          botId,
          installationId: inst.installationId,
          enabled: false,
          overrides: {},
          revision: (existing.revision ?? 0) + 1,
        });
        changed = true;
        affectedDevices.add(deviceId);
        return;
      }

      const existingOverrides = isPlainObject(existing?.overrides) ? existing.overrides : {};
      if (existing && existing.enabled === true && isDeepStrictEqual(existingOverrides, desiredOverrides)) {
        return;
      }
      writeRawBinding(deviceId, botId, inst.installationId, {
        deviceId,
        botId,
        installationId: inst.installationId,
        enabled: true,
        overrides: desiredOverrides,
        revision: (existing?.revision ?? 0) + 1,
      });
      changed = true;
      affectedDevices.add(deviceId);
    }

    for (const bot of bots) {
      const { deviceId, botId } = bot;
      const botPolicy = readBotPolicyRow(deviceId, botId);
      const effectiveMode = botPolicy.overrideMode ?? policy.mode;

      if (effectiveMode === 'off') {
        syncBinding(deviceId, botId, fileInst, false, {});
        syncBinding(deviceId, botId, hindsightInst, false, {});
        continue;
      }

      if (effectiveMode === 'file') {
        syncBinding(deviceId, botId, hindsightInst, false, {});
        if (fileActive) {
          syncBinding(deviceId, botId, fileInst, true, {});
        }
        continue;
      }

      // effectiveMode === 'hindsight'
      syncBinding(deviceId, botId, fileInst, false, {});
      if (hindsightActive && hsConfig) {
        const compiledOverrides = botPolicy.overrideMode === 'hindsight' ? botPolicy.hindsightOverrides : {};
        const effectiveConfig = merge(hsConfig.globalConfig, compiledOverrides);
        if (allowSkipInvalidHindsight) {
          try {
            validate(hsConfig.configSchema, effectiveConfig, false);
          } catch {
            continue;
          }
        } else {
          validate(hsConfig.configSchema, effectiveConfig, false);
        }
        syncBinding(deviceId, botId, hindsightInst, true, compiledOverrides);
      }
    }

    return { changed, affectedDeviceIds: [...affectedDevices] };
  }

  /**
   * Synchronizes bot_memory_policies and disables the peer built-in memory plugin when a caller
   * directly mutates a built-in memory plugin binding via legacy putBotCapability.
   * Note: Only disables the PEER memory package (file-memory <-> hindsight), never another
   * installation of the SAME packageId (preserving multi-installation ambiguity semantics).
   * Caller must hold a SQLite transaction and have already written the target binding row.
   */
  function syncFromLegacyBotCapability({ deviceId, botId, installation, enabled, overrides }) {
    if (!isBuiltinMemoryInstallation(installation)) return;
    const tier = installation.packageId === MEMORY_PACKAGE_IDS.hindsight ? 'hindsight' : 'file';
    const peerPackageId = tier === 'hindsight' ? MEMORY_PACKAGE_IDS.file : MEMORY_PACKAGE_IDS.hindsight;
    const nowIso = new Date().toISOString();
    const existingPolicy = readBotPolicyRow(deviceId, botId);
    const allInstallations = listInstallations();

    if (enabled) {
      // Disable any enabled peer memory plugin binding for this Bot to guarantee mutual exclusion.
      for (const peerInst of allInstallations) {
        if (!isBuiltinMemoryInstallation(peerInst, peerPackageId)) continue;
        const peerBinding = readRawBinding(deviceId, botId, peerInst.installationId);
        if (!peerBinding) continue;
        const peerOverrides = isPlainObject(peerBinding.overrides) ? peerBinding.overrides : {};
        if (peerBinding.enabled === false && Object.keys(peerOverrides).length === 0) continue;
        writeRawBinding(deviceId, botId, peerInst.installationId, {
          deviceId,
          botId,
          installationId: peerInst.installationId,
          enabled: false,
          overrides: {},
          revision: (peerBinding.revision ?? 0) + 1,
        });
      }

      const nextHindsightOverrides = tier === 'hindsight'
        ? (isPlainObject(overrides) ? overrides : {})
        : existingPolicy.hindsightOverrides;
      const nextRevision = existingPolicy.exists ? existingPolicy.revision + 1 : 1;
      db.prepare(`
        INSERT INTO bot_memory_policies (device_id, bot_id, override_mode, hindsight_overrides_json, revision, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id, bot_id) DO UPDATE SET
          override_mode = excluded.override_mode,
          hindsight_overrides_json = excluded.hindsight_overrides_json,
          revision = excluded.revision,
          updated_at = excluded.updated_at
      `).run(deviceId, botId, tier, JSON.stringify(nextHindsightOverrides), nextRevision, nowIso);
      return;
    }

    // Disabling: if another installation of the same packageId is still enabled on this Bot, keep policy untouched.
    const anotherSameEnabled = allInstallations.some((other) => {
      if (other.installationId === installation.installationId) return false;
      if (!isBuiltinMemoryInstallation(other, installation.packageId)) return false;
      const otherBinding = readRawBinding(deviceId, botId, other.installationId);
      return otherBinding?.enabled === true;
    });
    if (anotherSameEnabled) return;

    const globalPolicy = ensurePolicyRow();
    const effective = existingPolicy.overrideMode ?? globalPolicy.mode;
    const nextHindsightOverrides = tier === 'hindsight' && isPlainObject(overrides) && Object.keys(overrides).length > 0
      ? overrides
      : existingPolicy.hindsightOverrides;

    if (effective === tier) {
      const nextRevision = existingPolicy.exists ? existingPolicy.revision + 1 : 1;
      db.prepare(`
        INSERT INTO bot_memory_policies (device_id, bot_id, override_mode, hindsight_overrides_json, revision, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id, bot_id) DO UPDATE SET
          override_mode = excluded.override_mode,
          hindsight_overrides_json = excluded.hindsight_overrides_json,
          revision = excluded.revision,
          updated_at = excluded.updated_at
      `).run(deviceId, botId, 'off', JSON.stringify(nextHindsightOverrides), nextRevision, nowIso);
    } else if (tier === 'hindsight' && !isDeepStrictEqual(nextHindsightOverrides, existingPolicy.hindsightOverrides)) {
      const nextRevision = existingPolicy.exists ? existingPolicy.revision + 1 : 1;
      db.prepare(`
        INSERT INTO bot_memory_policies (device_id, bot_id, override_mode, hindsight_overrides_json, revision, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id, bot_id) DO UPDATE SET
          override_mode = excluded.override_mode,
          hindsight_overrides_json = excluded.hindsight_overrides_json,
          revision = excluded.revision,
          updated_at = excluded.updated_at
      `).run(deviceId, botId, existingPolicy.overrideMode, JSON.stringify(nextHindsightOverrides), nextRevision, nowIso);
    }
  }

  function buildMemoryPolicyView({ devices = [] } = {}) {
    const policy = ensurePolicyRow();
    const { fileInst, hindsightInst } = findBuiltinMemoryInstallations();
    const hsConfig = hindsightInst ? configFor(hindsightInst.installationId) : null;
    const hsGlobalConfig = hsConfig?.globalConfig ?? {};
    const hsCredentialSlots = hsConfig
      ? collectMemoryCredentialSlots(hsConfig.configSchema, hsGlobalConfig, credential)
      : [];

    const deviceMap = new Map(
      Array.isArray(devices)
        ? devices.filter((device) => device && typeof device.deviceId === 'string').map((device) => [device.deviceId, device])
        : [],
    );

    const botPolicyRows = new Map();
    for (const row of db.prepare(
      'SELECT device_id, bot_id, override_mode, hindsight_overrides_json, revision, updated_at FROM bot_memory_policies',
    ).all()) {
      let hindsightOverrides = {};
      try {
        const parsed = JSON.parse(row.hindsight_overrides_json);
        if (isPlainObject(parsed)) hindsightOverrides = parsed;
      } catch { /* Ignore malformed row. */ }
      botPolicyRows.set(`${row.device_id}\0${row.bot_id}`, {
        overrideMode: row.override_mode === null ? null : (MEMORY_MODE_SET.has(row.override_mode) ? row.override_mode : null),
        hindsightOverrides,
      });
    }

    const botRecords = db.prepare('SELECT json FROM device_bots').all()
      .map((row) => JSON.parse(row.json))
      .sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : compareBotRefs(a, b)));

    const bots = botRecords.map((bot) => {
      const devInfo = deviceMap.get(bot.deviceId);
      const override = botPolicyRows.get(`${bot.deviceId}\0${bot.botId}`);
      const overrideMode = override?.overrideMode ?? null;
      const effectiveMode = overrideMode ?? policy.mode;
      const hasCustomHindsightOverrides = overrideMode === 'hindsight'
        && Object.keys(override?.hindsightOverrides ?? {}).length > 0;

      let status = { deploymentStatus: 'disabled', runtimeApplied: false };
      if (effectiveMode === 'file') {
        const fmBinding = fileInst ? readRawBinding(bot.deviceId, bot.botId, fileInst.installationId) : null;
        status = computeBackendStatus(fileInst, bot.deviceId, bot.botId, Boolean(fmBinding?.enabled));
      } else if (effectiveMode === 'hindsight') {
        const hsBinding = hindsightInst ? readRawBinding(bot.deviceId, bot.botId, hindsightInst.installationId) : null;
        status = computeBackendStatus(hindsightInst, bot.deviceId, bot.botId, Boolean(hsBinding?.enabled));
      }

      return {
        deviceId: bot.deviceId,
        deviceName: devInfo?.name || devInfo?.displayName || bot.deviceName || bot.deviceId,
        online: Boolean(devInfo?.online),
        botId: bot.botId,
        botName: bot.name,
        archivedAt: bot.archivedAt ?? null,
        overrideMode,
        effectiveMode,
        hasCustomHindsightOverrides,
        deploymentStatus: status.deploymentStatus,
        runtimeApplied: status.runtimeApplied,
      };
    });

    return {
      mode: policy.mode,
      revision: policy.revision,
      hindsight: {
        installationId: hindsightInst?.installationId ?? null,
        available: Boolean(hindsightInst && activeInstallation(hindsightInst)),
        activationStatus: hindsightInst?.activation?.status ?? null,
        globalConfig: hsGlobalConfig,
        configSchema: hsConfig?.configSchema ?? null,
        uiSchema: hsConfig?.uiSchema ?? null,
        credentialSlots: hsCredentialSlots,
      },
      fileMemory: {
        installationId: fileInst?.installationId ?? null,
        available: Boolean(fileInst && activeInstallation(fileInst)),
        activationStatus: fileInst?.activation?.status ?? null,
      },
      bots,
    };
  }

  function buildBotMemoryPolicyView(deviceId, botId) {
    const botRow = db.prepare('SELECT json FROM device_bots WHERE device_id = ? AND bot_id = ?').get(deviceId, botId);
    if (!botRow) fail('NOT_FOUND', 'Bot not found');

    const policy = ensurePolicyRow();
    const botPolicy = readBotPolicyRow(deviceId, botId);
    const effectiveMode = botPolicy.overrideMode ?? policy.mode;
    const { fileInst, hindsightInst } = findBuiltinMemoryInstallations();
    const hsConfig = hindsightInst ? configFor(hindsightInst.installationId) : null;
    const hsGlobalConfig = hsConfig?.globalConfig ?? {};
    const appliedOverrides = botPolicy.overrideMode === 'hindsight' ? botPolicy.hindsightOverrides : {};
    const hsEffectiveConfig = merge(hsGlobalConfig, appliedOverrides);

    const hsBinding = hindsightInst ? readRawBinding(deviceId, botId, hindsightInst.installationId) : null;
    const fmBinding = fileInst ? readRawBinding(deviceId, botId, fileInst.installationId) : null;
    const hsStatus = computeBackendStatus(hindsightInst, deviceId, botId, Boolean(hsBinding?.enabled));
    const fmStatus = computeBackendStatus(fileInst, deviceId, botId, Boolean(fmBinding?.enabled));

    return {
      deviceId,
      botId,
      globalMode: policy.mode,
      overrideMode: botPolicy.overrideMode,
      effectiveMode,
      revision: botPolicy.revision,
      hindsight: {
        installationId: hindsightInst?.installationId ?? null,
        available: Boolean(hindsightInst && activeInstallation(hindsightInst)),
        globalConfig: hsGlobalConfig,
        overrides: botPolicy.hindsightOverrides,
        effectiveConfig: hsEffectiveConfig,
        configSchema: hsConfig?.configSchema ?? null,
        uiSchema: hsConfig?.uiSchema ?? null,
        deploymentStatus: hsStatus.deploymentStatus,
        runtimeApplied: hsStatus.runtimeApplied,
        error: hsStatus.error,
      },
      fileMemory: {
        installationId: fileInst?.installationId ?? null,
        available: Boolean(fileInst && activeInstallation(fileInst)),
        deploymentStatus: fmStatus.deploymentStatus,
        runtimeApplied: fmStatus.runtimeApplied,
        error: fmStatus.error,
      },
    };
  }

  function normalizeHindsightConfigObject(raw, configSchema, { allowMissing }) {
    if (!isPlainObject(raw)) fail('INVALID_ARGUMENT', 'Hindsight configuration must be an object');
    const copy = { ...raw };
    if (copy.baseUrl !== undefined) {
      const check = validateHindsightBaseUrl(copy.baseUrl);
      if (!check.ok) fail('VALIDATION_FAILED', check.message);
      copy.baseUrl = check.normalized;
    }
    if (configSchema) {
      validate(configSchema, copy, allowMissing);
    }
    return copy;
  }

  return {
    _compileMemoryPolicyForBots: compileMemoryPolicyForBots,
    _syncFromLegacyBotCapability: syncFromLegacyBotCapability,

    getMemoryPolicy(options = {}) {
      return transaction(() => buildMemoryPolicyView(options), 'DEFERRED');
    },

    putMemoryPolicy(input, options = {}) {
      if (!isPlainObject(input)) fail('INVALID_ARGUMENT', 'Expected an object');
      const { expectedRevision, mode, hindsightGlobalConfig } = input;
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        fail('INVALID_ARGUMENT', 'expectedRevision must be a non-negative integer');
      }
      if (typeof mode !== 'string' || !MEMORY_MODE_SET.has(mode)) {
        fail('INVALID_ARGUMENT', 'mode must be one of: off, file, hindsight');
      }
      if (hindsightGlobalConfig !== undefined && !isPlainObject(hindsightGlobalConfig)) {
        fail('INVALID_ARGUMENT', 'hindsightGlobalConfig must be an object');
      }

      return transaction(() => {
        const current = ensurePolicyRow();
        if (current.revision !== expectedRevision) {
          fail('REVISION_CONFLICT', 'Memory policy revision does not match');
        }

        const { hindsightInst } = findBuiltinMemoryInstallations();
        const hsCurrentConfig = hindsightInst ? configFor(hindsightInst.installationId) : null;

        let nextGlobalConfig = hsCurrentConfig?.globalConfig ?? {};
        let hsConfigChanged = false;

        if (hindsightGlobalConfig !== undefined) {
          if (!hindsightInst) {
            if (hindsightGlobalConfig.baseUrl !== undefined) {
              const check = validateHindsightBaseUrl(hindsightGlobalConfig.baseUrl);
              if (!check.ok) fail('VALIDATION_FAILED', check.message);
            }
            fail('INVALID_STATE', 'Hindsight plugin is not installed');
          }
          nextGlobalConfig = normalizeHindsightConfigObject(
            hindsightGlobalConfig,
            hsCurrentConfig.configSchema,
            { allowMissing: true },
          );
          hsConfigChanged = !isDeepStrictEqual(hsCurrentConfig.globalConfig, nextGlobalConfig);
        }

        const allBots = db.prepare('SELECT device_id, bot_id FROM device_bots').all()
          .map((row) => ({ deviceId: row.device_id, botId: row.bot_id }));

        // Validate global Hindsight baseUrl whenever the target global mode is 'hindsight'.
        if (mode === 'hindsight') {
          const globalUrlCheck = validateHindsightBaseUrl(nextGlobalConfig.baseUrl);
          if (!globalUrlCheck.ok) fail('VALIDATION_FAILED', globalUrlCheck.message);
          if (hsCurrentConfig) {
            validate(hsCurrentConfig.configSchema, nextGlobalConfig, false);
          }
        }

        // Validate every Bot that will resolve to 'hindsight' (including per-Bot overrides when global mode != 'hindsight').
        const hindsightDeviceIds = new Set();
        for (const bot of allBots) {
          const botPolicy = readBotPolicyRow(bot.deviceId, bot.botId);
          const effectiveMode = botPolicy.overrideMode ?? mode;
          if (effectiveMode !== 'hindsight') continue;
          hindsightDeviceIds.add(bot.deviceId);
          const compiledOverrides = botPolicy.overrideMode === 'hindsight' ? botPolicy.hindsightOverrides : {};
          const effectiveConfig = merge(nextGlobalConfig, compiledOverrides);
          const urlCheck = validateHindsightBaseUrl(effectiveConfig.baseUrl);
          if (!urlCheck.ok) fail('VALIDATION_FAILED', urlCheck.message);
          if (hsCurrentConfig) {
            validate(hsCurrentConfig.configSchema, effectiveConfig, false);
          }
        }

        if (hsConfigChanged && hindsightInst) {
          db.prepare('UPDATE installation_configs SET json = ?, revision = ? WHERE installation_id = ?')
            .run(JSON.stringify(nextGlobalConfig), hsCurrentConfig.revision + 1, hindsightInst.installationId);
        }

        const nowIso = new Date().toISOString();
        const nextRevision = current.revision + 1;
        db.prepare('UPDATE memory_policy SET mode = ?, revision = ?, updated_at = ? WHERE id = 1')
          .run(mode, nextRevision, nowIso);

        const compiled = compileMemoryPolicyForBots(allBots);
        const affectedDevices = new Set(compiled.affectedDeviceIds);
        if (hsConfigChanged) {
          for (const deviceId of hindsightDeviceIds) affectedDevices.add(deviceId);
        }
        if (compiled.changed || hsConfigChanged) {
          bump();
        }

        return {
          ...buildMemoryPolicyView(options),
          affectedDeviceIds: [...affectedDevices],
        };
      });
    },

    getBotMemoryPolicy(deviceId, botId) {
      assertId(deviceId);
      assertId(botId);
      return transaction(() => buildBotMemoryPolicyView(deviceId, botId), 'DEFERRED');
    },

    putBotMemoryPolicy(deviceId, botId, input) {
      assertId(deviceId);
      assertId(botId);
      if (!isPlainObject(input)) fail('INVALID_ARGUMENT', 'Expected an object');
      const { expectedRevision, overrideMode, hindsightOverrides } = input;
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        fail('INVALID_ARGUMENT', 'expectedRevision must be a non-negative integer');
      }
      if (overrideMode !== null && (typeof overrideMode !== 'string' || !MEMORY_MODE_SET.has(overrideMode))) {
        fail('INVALID_ARGUMENT', 'overrideMode must be null or one of: off, file, hindsight');
      }
      if (hindsightOverrides !== undefined && !isPlainObject(hindsightOverrides)) {
        fail('INVALID_ARGUMENT', 'hindsightOverrides must be an object');
      }

      return transaction(() => {
        const botRow = db.prepare('SELECT json FROM device_bots WHERE device_id = ? AND bot_id = ?').get(deviceId, botId);
        if (!botRow) fail('NOT_FOUND', 'Bot not found');

        const globalPolicy = ensurePolicyRow();
        const current = readBotPolicyRow(deviceId, botId);
        if (current.revision !== expectedRevision) {
          fail('REVISION_CONFLICT', 'Bot memory policy revision does not match');
        }

        const { hindsightInst } = findBuiltinMemoryInstallations();
        const hsConfig = hindsightInst ? configFor(hindsightInst.installationId) : null;
        const hsGlobalConfig = hsConfig?.globalConfig ?? {};

        let nextHindsightOverrides = current.hindsightOverrides;
        if (hindsightOverrides !== undefined) {
          if (!hindsightInst && Object.keys(hindsightOverrides).length > 0) {
            if (hindsightOverrides.baseUrl !== undefined) {
              const check = validateHindsightBaseUrl(hindsightOverrides.baseUrl);
              if (!check.ok) fail('VALIDATION_FAILED', check.message);
            }
            fail('INVALID_STATE', 'Hindsight plugin is not installed');
          }
          nextHindsightOverrides = normalizeHindsightConfigObject(
            hindsightOverrides,
            hsConfig?.configSchema ?? null,
            { allowMissing: true },
          );
        }

        const effectiveMode = overrideMode ?? globalPolicy.mode;
        if (effectiveMode === 'hindsight') {
          const compiledOverrides = overrideMode === 'hindsight' ? nextHindsightOverrides : {};
          const effectiveConfig = merge(hsGlobalConfig, compiledOverrides);
          const urlCheck = validateHindsightBaseUrl(effectiveConfig.baseUrl);
          if (!urlCheck.ok) fail('VALIDATION_FAILED', urlCheck.message);
          if (hsConfig) {
            validate(hsConfig.configSchema, effectiveConfig, false);
          }
        }

        const nowIso = new Date().toISOString();
        const nextRevision = current.revision + 1;
        db.prepare(`
          INSERT INTO bot_memory_policies (device_id, bot_id, override_mode, hindsight_overrides_json, revision, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(device_id, bot_id) DO UPDATE SET
            override_mode = excluded.override_mode,
            hindsight_overrides_json = excluded.hindsight_overrides_json,
            revision = excluded.revision,
            updated_at = excluded.updated_at
        `).run(deviceId, botId, overrideMode, JSON.stringify(nextHindsightOverrides), nextRevision, nowIso);

        const compiled = compileMemoryPolicyForBots([{ deviceId, botId }]);
        if (compiled.changed) {
          bump();
        }

        return {
          ...buildBotMemoryPolicyView(deviceId, botId),
          affectedDeviceIds: compiled.affectedDeviceIds,
        };
      });
    },

    reconcileMemoryPolicyBindings() {
      return transaction(() => {
        const allBots = db.prepare('SELECT device_id, bot_id FROM device_bots').all()
          .map((row) => ({ deviceId: row.device_id, botId: row.bot_id }));
        const knownBotKeys = new Set(allBots.map((bot) => `${bot.deviceId}\0${bot.botId}`));
        const compiled = compileMemoryPolicyForBots(allBots, { allowSkipInvalidHindsight: true });
        let changed = compiled.changed;
        const affectedDevices = new Set(compiled.affectedDeviceIds);
        const { fileInst, hindsightInst } = findBuiltinMemoryInstallations();
        for (const inst of [fileInst, hindsightInst]) {
          if (!inst) continue;
          const rows = db.prepare('SELECT device_id, bot_id, json FROM bindings WHERE installation_id = ?')
            .all(inst.installationId);
          for (const row of rows) {
            if (knownBotKeys.has(`${row.device_id}\0${row.bot_id}`)) continue;
            const existing = JSON.parse(row.json);
            const existingOverrides = isPlainObject(existing?.overrides) ? existing.overrides : {};
            if (existing?.enabled === false && Object.keys(existingOverrides).length === 0) continue;
            writeRawBinding(row.device_id, row.bot_id, inst.installationId, {
              deviceId: row.device_id,
              botId: row.bot_id,
              installationId: inst.installationId,
              enabled: false,
              overrides: {},
              revision: (existing?.revision ?? 0) + 1,
            });
            changed = true;
            affectedDevices.add(row.device_id);
          }
        }
        if (changed) {
          bump();
        }
        return { changed, affectedDeviceIds: [...affectedDevices] };
      });
    },
  };
}
