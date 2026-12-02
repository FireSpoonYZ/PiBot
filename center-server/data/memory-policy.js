import { isDeepStrictEqual } from 'node:util';
import deepmerge from 'deepmerge';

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

export function isBuiltinMemoryInstallation(inst, packageId = null) {
  if (!inst || inst.target !== 'host' || inst.kind !== 'plugin' || inst.ownerBot) return false;
  if (packageId !== null) return inst.packageId === packageId;
  return isMemoryPackageId(inst.packageId);
}

function extractUrlOrigin(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

/**
 * Merges installation globalConfig with per-Bot overrides.
 * For Hindsight, if a Bot overrides baseUrl to a different URL origin without explicitly
 * specifying overrides.apiKeyRef, drop the inherited global apiKeyRef so production credentials
 * are never silently forwarded to another endpoint.
 */
export function mergeEffectiveConfig(installation, globalConfig, overrides) {
  const base = isPlainObject(globalConfig) ? globalConfig : {};
  const ov = isPlainObject(overrides) ? overrides : {};
  const effective = deepmerge(base, ov, { arrayMerge: (_target, source) => source });
  if (
    installation?.packageId === MEMORY_PACKAGE_IDS.hindsight
    && typeof ov.baseUrl === 'string'
    && ov.baseUrl.trim().length > 0
    && ov.apiKeyRef === undefined
  ) {
    const globalOrigin = extractUrlOrigin(base.baseUrl);
    const overrideOrigin = extractUrlOrigin(ov.baseUrl);
    if (!overrideOrigin || overrideOrigin !== globalOrigin) {
      delete effective.apiKeyRef;
    }
  }
  return effective;
}

/**
 * Computes the compiled Hindsight overrides for a Bot policy row:
 * - overrideMode === 'hindsight': returns hindsightOverrides, injecting legacyProjectId when neither projectId nor topic is set.
 * - overrideMode === null: returns { projectId: legacyProjectId } when migrated from a v13 auto-seed, otherwise {}.
 */
export function compiledHindsightOverrides(botPolicy) {
  const overrides = isPlainObject(botPolicy?.hindsightOverrides) ? botPolicy.hindsightOverrides : {};
  const legacyProjectId = typeof botPolicy?.legacyProjectId === 'string' && botPolicy.legacyProjectId
    ? botPolicy.legacyProjectId
    : null;
  if (botPolicy?.overrideMode === 'hindsight') {
    return overrides.projectId === undefined && overrides.topic === undefined && legacyProjectId
      ? { ...overrides, projectId: legacyProjectId }
      : overrides;
  }
  return botPolicy?.overrideMode === null && legacyProjectId ? { projectId: legacyProjectId } : {};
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

/** Rejects whitespace-only or malformed Hindsight projectId / topic strings before they reach Host. */
export function validateHindsightTextFields(config) {
  if (!isPlainObject(config)) return;
  for (const field of ['projectId', 'topic']) {
    if (config[field] !== undefined) {
      if (
        typeof config[field] !== 'string'
        || !config[field].isWellFormed()
        || config[field].trim().length === 0
        || config[field].length > 256
      ) {
        fail('VALIDATION_FAILED', `Hindsight ${field} must be a non-blank string of at most 256 characters`);
      }
    }
  }
}

function resolveBuiltinMemoryBackend(allInstallations, packageId, activeInstallation) {
  const matches = allInstallations.filter((inst) => isBuiltinMemoryInstallation(inst, packageId));
  const active = matches.filter((inst) => activeInstallation(inst));
  if (active.length === 1) {
    return {
      status: 'ready',
      available: true,
      ambiguous: false,
      activeInst: active[0],
      displayInst: active[0],
      allMatches: matches,
    };
  }
  if (active.length > 1) {
    return {
      status: 'ambiguous',
      available: false,
      ambiguous: true,
      activeInst: null,
      displayInst: null,
      allMatches: matches,
    };
  }
  return {
    status: 'unavailable',
    available: false,
    ambiguous: false,
    activeInst: null,
    displayInst: matches.length === 1 ? matches[0] : null,
    allMatches: matches,
  };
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
 * Ensures schema v14 tables have the explicit legacy_project_id column and singleton memory_policy row
 * (handles both fresh/migrated DBs and pre-release v14 DBs cleanly).
 */
export function ensureMemoryPolicySchema(db) {
  const cols = db.prepare('PRAGMA table_info(bot_memory_policies)').all();
  if (cols.length > 0 && !cols.some((col) => col.name === 'legacy_project_id')) {
    db.exec('ALTER TABLE bot_memory_policies ADD COLUMN legacy_project_id TEXT DEFAULT NULL');
  }
  const existingPolicy = db.prepare('SELECT id FROM memory_policy WHERE id = 1').get();
  if (!existingPolicy) {
    db.prepare('INSERT INTO memory_policy (id, mode, revision, updated_at) VALUES (1, ?, 0, ?)')
      .run('off', new Date().toISOString());
  }
}

/**
 * Lossless SQLite schema migration v13 -> v14 for unified 3-tier Memory Policy.
 * Iterates device_bots only (ignoring orphan bindings), distinguishes v13 auto-seeded projectId
 * (stored in legacy_project_id so ordinary Bots inherit global switches without bank drift),
 * and preserves explicit disables and dormant Hindsight overrides without retroactively enabling Hindsight.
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
      legacy_project_id TEXT DEFAULT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (device_id, bot_id)
    );
  `);

  const existingPolicy = db.prepare('SELECT id FROM memory_policy WHERE id = 1').get();
  if (existingPolicy) {
    ensureMemoryPolicySchema(db);
    return;
  }

  const nowIso = new Date().toISOString();
  const installations = db.prepare('SELECT json FROM installations ORDER BY id').all()
    .map((row) => withActivation(JSON.parse(row.json)));

  const hindsightBackend = resolveBuiltinMemoryBackend(installations, MEMORY_PACKAGE_IDS.hindsight, activeInstallation);
  const fileBackend = resolveBuiltinMemoryBackend(installations, MEMORY_PACKAGE_IDS.file, activeInstallation);

  const hindsightInst = hindsightBackend.activeInst ?? hindsightBackend.displayInst;
  const fileMemoryInst = fileBackend.activeInst ?? fileBackend.displayInst;

  const hindsightActive = hindsightBackend.available;
  const fileMemoryActive = fileBackend.available;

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

  // Iterate device_bots only so orphan binding rows never pollute bot_memory_policies.
  const allBots = db.prepare('SELECT device_id, bot_id FROM device_bots ORDER BY device_id, bot_id').all()
    .map((row) => ({ deviceId: row.device_id, botId: row.bot_id }));

  let globalMode = 'off';
  if (hindsightActive && hindsightHasValidBaseUrl) {
    globalMode = 'hindsight';
  } else if (fileMemoryActive && allBots.length > 0) {
    const allFileBound = allBots.every(
      ({ deviceId, botId }) => fileMemoryBindings.get(`${deviceId}\0${botId}`)?.enabled === true,
    );
    if (allFileBound) globalMode = 'file';
  }

  const botOverrides = [];
  for (const { deviceId, botId } of allBots) {
    const key = `${deviceId}\0${botId}`;
    const hsBinding = hindsightBindings.get(key) ?? null;
    const fmBinding = fileMemoryBindings.get(key) ?? null;
    const hsOverrides = isPlainObject(hsBinding?.overrides) ? hsBinding.overrides : {};
    const hsKeys = Object.keys(hsOverrides);
    const hasHsOverrides = hsKeys.length > 0;
    const fmEnabled = Boolean(fileMemoryActive && fmBinding?.enabled === true);

    const isV13AutoSeed = Boolean(
      hsBinding
      && hsBinding.enabled === true
      && !hsBinding.explicitAssigned
      && hsBinding.revision === 1
      && hsKeys.length === 1
      && hsKeys[0] === 'projectId'
      && typeof hsOverrides.projectId === 'string'
      && hsOverrides.projectId.trim().length > 0,
    );

    let overrideMode = null;
    let storedHsOverrides = {};
    let legacyProjectId = null;

    if (isV13AutoSeed) {
      legacyProjectId = hsOverrides.projectId;
      if (globalMode !== 'hindsight' && fmEnabled && globalMode !== 'file') {
        overrideMode = 'file';
      }
    } else if (hsBinding && hsBinding.enabled === false) {
      overrideMode = fmEnabled ? 'file' : 'off';
      storedHsOverrides = hsOverrides;
    } else if (hsBinding && hsBinding.enabled === true) {
      storedHsOverrides = hsOverrides;
      const effectiveBaseUrl = hsOverrides.baseUrl !== undefined ? hsOverrides.baseUrl : hindsightGlobalConfig.baseUrl;
      const hsUsableForBot = Boolean(hindsightActive && validateHindsightBaseUrl(effectiveBaseUrl).ok);
      if (globalMode === 'hindsight') {
        if (hasHsOverrides && hsUsableForBot) {
          overrideMode = 'hindsight';
        }
      } else if (fmEnabled) {
        overrideMode = globalMode === 'file' ? null : 'file';
      } else if (hsUsableForBot) {
        overrideMode = 'hindsight';
      }
    } else if (fmEnabled && globalMode !== 'file') {
      overrideMode = 'file';
    }

    if (overrideMode !== null || Object.keys(storedHsOverrides).length > 0 || legacyProjectId !== null) {
      botOverrides.push({
        deviceId,
        botId,
        overrideMode,
        hindsightOverridesJson: JSON.stringify(storedHsOverrides),
        legacyProjectId,
      });
    }
  }

  db.prepare('INSERT INTO memory_policy (id, mode, revision, updated_at) VALUES (1, ?, 0, ?)').run(globalMode, nowIso);
  const insertBotStmt = db.prepare(`
    INSERT INTO bot_memory_policies (device_id, bot_id, override_mode, hindsight_overrides_json, legacy_project_id, revision, updated_at)
    VALUES (?, ?, ?, ?, ?, 0, ?)
  `);
  for (const entry of botOverrides) {
    insertBotStmt.run(
      entry.deviceId,
      entry.botId,
      entry.overrideMode,
      entry.hindsightOverridesJson,
      entry.legacyProjectId,
      nowIso,
    );
  }
}

export function memoryPolicyStore(db, transaction, helpers) {
  const {
    bump,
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

  function readPolicyRow() {
    const row = db.prepare('SELECT mode, revision, updated_at FROM memory_policy WHERE id = 1').get();
    if (!row) fail('INVALID_STATE', 'Memory policy row is missing');
    return {
      mode: MEMORY_MODE_SET.has(row.mode) ? row.mode : 'off',
      revision: Number(row.revision),
      updatedAt: row.updated_at,
    };
  }

  function readBotPolicyRow(deviceId, botId) {
    const row = db.prepare(
      'SELECT override_mode, hindsight_overrides_json, legacy_project_id, revision, updated_at FROM bot_memory_policies WHERE device_id = ? AND bot_id = ?',
    ).get(deviceId, botId);
    if (!row) {
      return {
        overrideMode: null,
        hindsightOverrides: {},
        legacyProjectId: null,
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
      legacyProjectId: typeof row.legacy_project_id === 'string' && row.legacy_project_id ? row.legacy_project_id : null,
      revision: Number(row.revision),
      updatedAt: row.updated_at,
      exists: true,
    };
  }

  function upsertBotPolicyRow({ deviceId, botId, overrideMode, hindsightOverrides, legacyProjectId = null, revision, updatedAt }) {
    db.prepare(`
      INSERT INTO bot_memory_policies (device_id, bot_id, override_mode, hindsight_overrides_json, legacy_project_id, revision, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id, bot_id) DO UPDATE SET
        override_mode = excluded.override_mode,
        hindsight_overrides_json = excluded.hindsight_overrides_json,
        legacy_project_id = excluded.legacy_project_id,
        revision = excluded.revision,
        updated_at = excluded.updated_at
    `).run(deviceId, botId, overrideMode, JSON.stringify(hindsightOverrides), legacyProjectId, revision, updatedAt);
  }

  function resolveMemoryBackends(allInstallations = listInstallations()) {
    return {
      allInstallations,
      memoryInstallations: allInstallations.filter((inst) => isBuiltinMemoryInstallation(inst)),
      fileBackend: resolveBuiltinMemoryBackend(allInstallations, MEMORY_PACKAGE_IDS.file, activeInstallation),
      hindsightBackend: resolveBuiltinMemoryBackend(allInstallations, MEMORY_PACKAGE_IDS.hindsight, activeInstallation),
    };
  }

  function assertBackendAvailable(tier, backend) {
    if (backend.available) return;
    const label = tier === 'hindsight' ? 'Hindsight' : 'File-memory';
    if (backend.ambiguous) {
      fail('INVALID_STATE', `Multiple active ${label} plugin installations found`);
    }
    fail('INVALID_STATE', `${label} plugin is not active`);
  }

  function assertConfiguredApiKeyRef(config) {
    if (!isPlainObject(config)) return;
    const ref = config.apiKeyRef;
    if (typeof ref === 'string' && ref.length > 0 && !credential(ref)?.configured) {
      fail('VALIDATION_FAILED', 'Referenced Hindsight API key credential is not configured');
    }
  }

  function validateEffectiveHindsightConfig(configSchema, effectiveConfig) {
    const urlCheck = validateHindsightBaseUrl(effectiveConfig.baseUrl);
    if (!urlCheck.ok) fail('VALIDATION_FAILED', urlCheck.message);
    validateHindsightTextFields(effectiveConfig);
    if (configSchema) {
      validate(configSchema, effectiveConfig, false);
    }
    assertConfiguredApiKeyRef(effectiveConfig);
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

  function createStatusCache() {
    const plansByDevice = new Map();
    const runtimeByDevice = new Map();
    const runtimeReceiptByDevice = new Map();
    const receiptsByInstallation = new Map();
    return {
      getPlans(deviceId) {
        if (!plansByDevice.has(deviceId)) plansByDevice.set(deviceId, listDeploymentPlans(deviceId));
        return plansByDevice.get(deviceId);
      },
      getRuntimeStatus(deviceId) {
        if (!runtimeByDevice.has(deviceId)) runtimeByDevice.set(deviceId, getDeviceRuntimeStatus(deviceId, false));
        return runtimeByDevice.get(deviceId);
      },
      getRuntimeReceipt(deviceId) {
        if (!runtimeReceiptByDevice.has(deviceId)) runtimeReceiptByDevice.set(deviceId, getRuntimeReceipt(deviceId));
        return runtimeReceiptByDevice.get(deviceId);
      },
      getReceipts(installationId) {
        if (!receiptsByInstallation.has(installationId)) {
          receiptsByInstallation.set(installationId, listDeploymentReceipts(installationId));
        }
        return receiptsByInstallation.get(installationId);
      },
    };
  }

  function computeBackendStatus(backend, deviceId, botId, enabledForBot, cache) {
    if (backend.ambiguous) {
      return {
        deploymentStatus: 'failed',
        runtimeApplied: false,
        error: { code: 'INVALID_STATE', message: 'Multiple active memory plugin installations found' },
      };
    }
    const inst = backend.activeInst ?? backend.displayInst;
    if (!inst) {
      return { deploymentStatus: 'unavailable', runtimeApplied: false, error: null };
    }
    if (!backend.available) {
      return {
        deploymentStatus: inst.activation?.status === 'failed' ? 'failed' : 'disabled',
        runtimeApplied: false,
        error: inst.activation?.error ?? null,
      };
    }
    if (!enabledForBot) {
      return { deploymentStatus: 'disabled', runtimeApplied: false, error: null };
    }
    const plan = cache.getPlans(deviceId).find((item) => item.installationId === inst.installationId) ?? null;
    const receipt = plan
      ? cache.getReceipts(inst.installationId)
          .find((item) => item.deviceId === deviceId && item.planId === plan.planId) ?? null
      : null;
    const runtime = cache.getRuntimeStatus(deviceId);
    const lastRuntime = cache.getRuntimeReceipt(deviceId);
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
   * Deterministically compiles mutually exclusive bindings across ALL built-in memory plugin
   * installations for the given Bots, disabling every existing binding except the unique selected
   * active target for each Bot's effectiveMode. Caller must hold a SQLite transaction.
   */
  function compileMemoryPolicyForBots(bots, { allowSkipInvalidHindsight = false } = {}) {
    const policy = readPolicyRow();
    const { memoryInstallations, fileBackend, hindsightBackend } = resolveMemoryBackends();
    const hsConfig = hindsightBackend.activeInst ? configFor(hindsightBackend.activeInst.installationId) : null;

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

    function disableAllExcept(deviceId, botId, keepInstallationId = null) {
      for (const inst of memoryInstallations) {
        if (keepInstallationId !== null && inst.installationId === keepInstallationId) continue;
        syncBinding(deviceId, botId, inst, false, {});
      }
    }

    for (const bot of bots) {
      const { deviceId, botId } = bot;
      const botPolicy = readBotPolicyRow(deviceId, botId);
      const effectiveMode = botPolicy.overrideMode ?? policy.mode;

      if (effectiveMode === 'off') {
        disableAllExcept(deviceId, botId, null);
        continue;
      }

      if (effectiveMode === 'file') {
        if (fileBackend.available) {
          disableAllExcept(deviceId, botId, fileBackend.activeInst.installationId);
          syncBinding(deviceId, botId, fileBackend.activeInst, true, {});
        } else {
          disableAllExcept(deviceId, botId, null);
        }
        continue;
      }

      // effectiveMode === 'hindsight'
      if (hindsightBackend.available && hsConfig) {
        const targetId = hindsightBackend.activeInst.installationId;
        disableAllExcept(deviceId, botId, targetId);
        const compiledOverrides = compiledHindsightOverrides(botPolicy);
        const effectiveConfig = mergeEffectiveConfig(hindsightBackend.activeInst, hsConfig.globalConfig, compiledOverrides);
        if (allowSkipInvalidHindsight) {
          try {
            validateEffectiveHindsightConfig(hsConfig.configSchema, effectiveConfig);
          } catch {
            continue;
          }
        } else {
          validateEffectiveHindsightConfig(hsConfig.configSchema, effectiveConfig);
        }
        syncBinding(deviceId, botId, hindsightBackend.activeInst, true, compiledOverrides);
      } else {
        disableAllExcept(deviceId, botId, null);
      }
    }

    return { changed, affectedDeviceIds: [...affectedDevices] };
  }

  /**
   * Resolves the binding and stored policy overrides for legacy putBotCapability enabling Hindsight.
   * For an enable-only toggle (!currentEnabled && inputEnabled with empty current and input overrides),
   * preserves existingPolicy.hindsightOverrides (and legacyProjectId if applicable) instead of erasing them.
   */
  function prepareLegacyHindsightEnable({ deviceId, botId, currentEnabled, currentOverrides, inputOverrides }) {
    const existingPolicy = readBotPolicyRow(deviceId, botId);
    const isEnableOnlyToggle = Boolean(
      !currentEnabled
      && Object.keys(isPlainObject(currentOverrides) ? currentOverrides : {}).length === 0
      && Object.keys(isPlainObject(inputOverrides) ? inputOverrides : {}).length === 0,
    );
    const policyHindsightOverrides = isEnableOnlyToggle
      ? existingPolicy.hindsightOverrides
      : (isPlainObject(inputOverrides) ? inputOverrides : {});
    const bindingOverrides = compiledHindsightOverrides({
      overrideMode: 'hindsight',
      hindsightOverrides: policyHindsightOverrides,
      legacyProjectId: existingPolicy.legacyProjectId,
    });
    return { bindingOverrides, policyHindsightOverrides };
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
      upsertBotPolicyRow({
        deviceId,
        botId,
        overrideMode: tier,
        hindsightOverrides: nextHindsightOverrides,
        legacyProjectId: existingPolicy.legacyProjectId,
        revision: existingPolicy.revision + 1,
        updatedAt: nowIso,
      });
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

    const globalPolicy = readPolicyRow();
    const effective = existingPolicy.overrideMode ?? globalPolicy.mode;
    const nextHindsightOverrides = tier === 'hindsight' && isPlainObject(overrides) && Object.keys(overrides).length > 0
      ? overrides
      : existingPolicy.hindsightOverrides;

    if (effective === tier) {
      upsertBotPolicyRow({
        deviceId,
        botId,
        overrideMode: 'off',
        hindsightOverrides: nextHindsightOverrides,
        legacyProjectId: existingPolicy.legacyProjectId,
        revision: existingPolicy.revision + 1,
        updatedAt: nowIso,
      });
    } else if (tier === 'hindsight' && !isDeepStrictEqual(nextHindsightOverrides, existingPolicy.hindsightOverrides)) {
      upsertBotPolicyRow({
        deviceId,
        botId,
        overrideMode: existingPolicy.overrideMode,
        hindsightOverrides: nextHindsightOverrides,
        legacyProjectId: existingPolicy.legacyProjectId,
        revision: existingPolicy.revision + 1,
        updatedAt: nowIso,
      });
    }
  }

  function buildMemoryPolicyView({ devices = [] } = {}) {
    const policy = readPolicyRow();
    const { fileBackend, hindsightBackend } = resolveMemoryBackends();
    const hindsightInst = hindsightBackend.activeInst ?? hindsightBackend.displayInst;
    const fileInst = fileBackend.activeInst ?? fileBackend.displayInst;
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
      'SELECT device_id, bot_id, override_mode, hindsight_overrides_json, legacy_project_id, revision, updated_at FROM bot_memory_policies',
    ).all()) {
      let hindsightOverrides = {};
      try {
        const parsed = JSON.parse(row.hindsight_overrides_json);
        if (isPlainObject(parsed)) hindsightOverrides = parsed;
      } catch { /* Ignore malformed row. */ }
      botPolicyRows.set(`${row.device_id}\0${row.bot_id}`, {
        overrideMode: row.override_mode === null ? null : (MEMORY_MODE_SET.has(row.override_mode) ? row.override_mode : null),
        hindsightOverrides,
        legacyProjectId: typeof row.legacy_project_id === 'string' && row.legacy_project_id ? row.legacy_project_id : null,
      });
    }

    const botRecords = db.prepare('SELECT json FROM device_bots').all()
      .map((row) => JSON.parse(row.json))
      .sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : compareBotRefs(a, b)));

    const statusCache = createStatusCache();

    const bots = botRecords.map((bot) => {
      const devInfo = deviceMap.get(bot.deviceId);
      const override = botPolicyRows.get(`${bot.deviceId}\0${bot.botId}`);
      const overrideMode = override?.overrideMode ?? null;
      const effectiveMode = overrideMode ?? policy.mode;
      const hasCustomHindsightOverrides = overrideMode === 'hindsight'
        && Object.keys(override?.hindsightOverrides ?? {}).length > 0;

      let status = { deploymentStatus: 'disabled', runtimeApplied: false };
      if (effectiveMode === 'file') {
        const fmBinding = fileBackend.activeInst
          ? readRawBinding(bot.deviceId, bot.botId, fileBackend.activeInst.installationId)
          : null;
        status = computeBackendStatus(fileBackend, bot.deviceId, bot.botId, Boolean(fmBinding?.enabled), statusCache);
      } else if (effectiveMode === 'hindsight') {
        const hsBinding = hindsightBackend.activeInst
          ? readRawBinding(bot.deviceId, bot.botId, hindsightBackend.activeInst.installationId)
          : null;
        status = computeBackendStatus(hindsightBackend, bot.deviceId, bot.botId, Boolean(hsBinding?.enabled), statusCache);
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
        available: hindsightBackend.available,
        activationStatus: hindsightInst?.activation?.status ?? null,
        globalConfig: hsGlobalConfig,
        configSchema: hsConfig?.configSchema ?? null,
        uiSchema: hsConfig?.uiSchema ?? null,
        credentialSlots: hsCredentialSlots,
      },
      fileMemory: {
        installationId: fileInst?.installationId ?? null,
        available: fileBackend.available,
        activationStatus: fileInst?.activation?.status ?? null,
      },
      bots,
    };
  }

  function buildBotMemoryPolicyView(deviceId, botId) {
    const botRow = db.prepare('SELECT json FROM device_bots WHERE device_id = ? AND bot_id = ?').get(deviceId, botId);
    if (!botRow) fail('NOT_FOUND', 'Bot not found');

    const policy = readPolicyRow();
    const botPolicy = readBotPolicyRow(deviceId, botId);
    const effectiveMode = botPolicy.overrideMode ?? policy.mode;
    const { fileBackend, hindsightBackend } = resolveMemoryBackends();
    const hindsightInst = hindsightBackend.activeInst ?? hindsightBackend.displayInst;
    const fileInst = fileBackend.activeInst ?? fileBackend.displayInst;
    const hsConfig = hindsightInst ? configFor(hindsightInst.installationId) : null;
    const hsGlobalConfig = hsConfig?.globalConfig ?? {};
    const appliedOverrides = compiledHindsightOverrides(botPolicy);
    const hsEffectiveConfig = mergeEffectiveConfig(hindsightInst, hsGlobalConfig, appliedOverrides);

    const statusCache = createStatusCache();
    const hsBinding = hindsightBackend.activeInst
      ? readRawBinding(deviceId, botId, hindsightBackend.activeInst.installationId)
      : null;
    const fmBinding = fileBackend.activeInst
      ? readRawBinding(deviceId, botId, fileBackend.activeInst.installationId)
      : null;
    const hsStatus = computeBackendStatus(
      hindsightBackend,
      deviceId,
      botId,
      effectiveMode === 'hindsight' && Boolean(hsBinding?.enabled),
      statusCache,
    );
    const fmStatus = computeBackendStatus(
      fileBackend,
      deviceId,
      botId,
      effectiveMode === 'file' && Boolean(fmBinding?.enabled),
      statusCache,
    );

    return {
      deviceId,
      botId,
      globalMode: policy.mode,
      overrideMode: botPolicy.overrideMode,
      effectiveMode,
      revision: botPolicy.revision,
      hindsight: {
        installationId: hindsightInst?.installationId ?? null,
        available: hindsightBackend.available,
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
        available: fileBackend.available,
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
    validateHindsightTextFields(copy);
    if (configSchema) {
      validate(configSchema, copy, allowMissing);
    }
    return copy;
  }

  return {
    _compileMemoryPolicyForBots: compileMemoryPolicyForBots,
    _prepareLegacyHindsightEnable: prepareLegacyHindsightEnable,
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
        const current = readPolicyRow();
        if (current.revision !== expectedRevision) {
          fail('REVISION_CONFLICT', 'Memory policy revision does not match');
        }

        const { fileBackend, hindsightBackend } = resolveMemoryBackends();
        if (mode === 'file') assertBackendAvailable('file', fileBackend);
        if (mode === 'hindsight') assertBackendAvailable('hindsight', hindsightBackend);

        const targetHsInst = hindsightBackend.activeInst ?? hindsightBackend.displayInst;
        const hsCurrentConfig = targetHsInst ? configFor(targetHsInst.installationId) : null;

        let nextGlobalConfig = hsCurrentConfig?.globalConfig ?? {};
        let hsConfigChanged = false;

        if (hindsightGlobalConfig !== undefined) {
          if (!targetHsInst) {
            if (hindsightBackend.ambiguous) {
              fail('INVALID_STATE', 'Multiple active Hindsight plugin installations found');
            }
            if (hindsightGlobalConfig.baseUrl !== undefined) {
              const check = validateHindsightBaseUrl(hindsightGlobalConfig.baseUrl);
              if (!check.ok) fail('VALIDATION_FAILED', check.message);
            }
            validateHindsightTextFields(hindsightGlobalConfig);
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

        // Validate global Hindsight config (baseUrl, schema, configured apiKeyRef) whenever enabling global 'hindsight', even with 0 Bots.
        if (mode === 'hindsight') {
          validateEffectiveHindsightConfig(hsCurrentConfig?.configSchema ?? null, nextGlobalConfig);
        }

        // Track devices with Bots resolving to 'hindsight'; validate their effective configs when enabling Hindsight or changing global Hindsight config.
        const shouldValidateHindsightBots = mode === 'hindsight' || (hsConfigChanged && hindsightBackend.available);
        const hindsightDeviceIds = new Set();
        for (const bot of allBots) {
          const botPolicy = readBotPolicyRow(bot.deviceId, bot.botId);
          const effectiveMode = botPolicy.overrideMode ?? mode;
          if (effectiveMode !== 'hindsight') continue;
          hindsightDeviceIds.add(bot.deviceId);
          if (!shouldValidateHindsightBots) continue;
          const compiledOverrides = compiledHindsightOverrides(botPolicy);
          const effectiveConfig = mergeEffectiveConfig(
            hindsightBackend.activeInst ?? targetHsInst,
            nextGlobalConfig,
            compiledOverrides,
          );
          validateEffectiveHindsightConfig(hsCurrentConfig?.configSchema ?? null, effectiveConfig);
        }

        if (hsConfigChanged && targetHsInst) {
          db.prepare('UPDATE installation_configs SET json = ?, revision = ? WHERE installation_id = ?')
            .run(JSON.stringify(nextGlobalConfig), hsCurrentConfig.revision + 1, targetHsInst.installationId);
        }

        const nowIso = new Date().toISOString();
        const nextRevision = current.revision + 1;
        db.prepare('UPDATE memory_policy SET mode = ?, revision = ?, updated_at = ? WHERE id = 1')
          .run(mode, nextRevision, nowIso);

        const compiled = compileMemoryPolicyForBots(allBots, {
          allowSkipInvalidHindsight: !shouldValidateHindsightBots,
        });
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

    putBotMemoryPolicy(deviceId, botId, input, _options = {}) {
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

        const globalPolicy = readPolicyRow();
        const current = readBotPolicyRow(deviceId, botId);
        if (current.revision !== expectedRevision) {
          fail('REVISION_CONFLICT', 'Bot memory policy revision does not match');
        }

        const { fileBackend, hindsightBackend } = resolveMemoryBackends();
        const effectiveMode = overrideMode ?? globalPolicy.mode;
        if (effectiveMode === 'file') assertBackendAvailable('file', fileBackend);
        if (effectiveMode === 'hindsight') assertBackendAvailable('hindsight', hindsightBackend);

        const targetHsInst = hindsightBackend.activeInst ?? hindsightBackend.displayInst;
        const hsConfig = targetHsInst ? configFor(targetHsInst.installationId) : null;
        const hsGlobalConfig = hsConfig?.globalConfig ?? {};

        let nextHindsightOverrides = current.hindsightOverrides;
        if (hindsightOverrides !== undefined) {
          if (!targetHsInst && Object.keys(hindsightOverrides).length > 0) {
            if (hindsightBackend.ambiguous) {
              fail('INVALID_STATE', 'Multiple active Hindsight plugin installations found');
            }
            if (hindsightOverrides.baseUrl !== undefined) {
              const check = validateHindsightBaseUrl(hindsightOverrides.baseUrl);
              if (!check.ok) fail('VALIDATION_FAILED', check.message);
            }
            validateHindsightTextFields(hindsightOverrides);
            fail('INVALID_STATE', 'Hindsight plugin is not installed');
          }
          nextHindsightOverrides = normalizeHindsightConfigObject(
            hindsightOverrides,
            hsConfig?.configSchema ?? null,
            { allowMissing: true },
          );
        }

        if (effectiveMode === 'hindsight') {
          const compiledOverrides = compiledHindsightOverrides({
            overrideMode,
            hindsightOverrides: nextHindsightOverrides,
            legacyProjectId: current.legacyProjectId,
          });
          const effectiveConfig = mergeEffectiveConfig(hindsightBackend.activeInst, hsGlobalConfig, compiledOverrides);
          validateEffectiveHindsightConfig(hsConfig?.configSchema ?? null, effectiveConfig);
        }

        const nowIso = new Date().toISOString();
        upsertBotPolicyRow({
          deviceId,
          botId,
          overrideMode,
          hindsightOverrides: nextHindsightOverrides,
          legacyProjectId: current.legacyProjectId,
          revision: current.revision + 1,
          updatedAt: nowIso,
        });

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
        const { memoryInstallations } = resolveMemoryBackends();
        for (const inst of memoryInstallations) {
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
