import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Ajv from 'ajv';
import { defineExtension } from '@earendil-works/pi-durable';
import { loadNativePlugin } from './index.js';
import { createMcpDriver } from '../capabilities/mcp.js';
import { GOOGLE_WORKSPACE_INSTALLATION_ID } from '../../center-contract/google-workspace.js';
import { createSkillDriver } from '../capabilities/skill.js';
import { vaultError } from '../vault-protocol.js';

const error = (code, message) => Object.assign(new Error(message), { code });
const nameFor = (...parts) => 'cap-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const botKey = (botId, installationId) => botId + '\u0000' + installationId;
export const CAPABILITY_STATUS_SECTION = 'host-capability-status';
const DEFAULT_FAILURE_BACKOFF_MS = Object.freeze([15_000, 30_000, 60_000]);
const CAPABILITY_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const HINDSIGHT_MANIFEST_IDS = new Set(['e-launcher.hindsight', '@e-launcher/hindsight']);
const HINDSIGHT_STORE_FATAL_CODES = new Set([
  'UNSUPPORTED_SCHEMA',
  'HINDSIGHT_STORE_FAILED',
  'HINDSIGHT_BINDING_MISMATCH',
  'REQUEST_CONFLICT',
]);
const HINDSIGHT_RECOVERABLE_CODES = new Set([
  'HINDSIGHT_CLOSED',
  'HINDSIGHT_INACTIVE',
  'CAPABILITY_CLOSED',
]);
const NON_DEGRADABLE_CODES = new Set([
  'CENTER_OFFLINE',
  'BOT_CONTEXT_REQUIRED',
  'GOOGLE_WORKSPACE_PRIVACY_BLOCKED',
  'ABORTED',
  'RUNTIME_BUSY',
]);
const SAFE_ERROR_MESSAGES = Object.freeze({
  MCP_UNAVAILABLE: 'MCP connection or tool listing failed.',
  CAPABILITY_NOT_READY: 'capability is authorized but not yet ready',
  CAPABILITY_NOT_INSTALLED: 'capability version is not installed',
  CREDENTIAL_NOT_FOUND: 'capability credential is unavailable',
  CAPABILITY_TASK_CONFLICT: 'capability task names conflict with a loaded version',
  CAPABILITY_CLOSED: 'capability binding is closed',
  EXTENSION_DISABLED: 'capability is disabled for this Bot',
  CENTER_OFFLINE: 'center is offline',
  INVALID_STATE: 'capability state is invalid',
  INVALID_ARGUMENT: 'capability configuration is invalid',
  PLATFORM_UNSUPPORTED: 'package does not support this platform',
  ARTIFACT_INVALID: 'capability artifact could not be prepared',
  HINDSIGHT_CLOSED: 'Hindsight memory binding is closed.',
  HINDSIGHT_INACTIVE: 'Hindsight memory is not active.',
  HINDSIGHT_STORE_FAILED: 'Hindsight local memory store failed.',
  UNSUPPORTED_SCHEMA: 'Hindsight local memory store schema is unsupported.',
  HINDSIGHT_BINDING_MISMATCH: 'Hindsight local memory store binding mismatch.',
  REQUEST_CONFLICT: 'capability request conflicted with current state.',
  MEMORY_UNAVAILABLE: 'Hindsight memory is unavailable for this turn.',
  MEMORY_STORE_FAILED: 'Hindsight local memory store failed.',
  MEMORY_NOT_READY: 'Hindsight memory is not ready yet.',
  MEMORY_RECALL_UNAVAILABLE: 'Hindsight memory recall is unavailable for this turn.',
  CAPABILITY_APPLY_FAILED: 'capability could not be applied',
});
const isHindsightId = (id) => typeof id === 'string' && HINDSIGHT_MANIFEST_IDS.has(id);
const normalizeDigest = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

export function resolveCapabilityDigest(capability, digests) {
  const id = capability?.installationId;
  if (!id || !digests) return null;
  const entry = digests[id];
  return entry && entry.version === capability.targetVersion ? normalizeDigest(entry.digest) : null;
}

// 实例按安装 + 精确代码身份（版本 + 内容摘要 + 数据边界）索引：同版本不同内容与不同版本均互不串用。
const instanceKey = (installationId, version, dataBoundary, contentDigest = null) =>
  installationId + '\u0000' + (version ?? '') + '\u0000' + (contentDigest ?? '') + '\u0000' + (dataBoundary ?? '');
/** 授权意图：Center 提供 authorized 时以它为准（与瞬态部署状态分离），旧快照回退 enabled。 */
const isAuthorized = (capability) => capability?.authorized ?? capability?.enabled === true;
/** 授权且启用的能力才建立绑定；authorized:false 视为显式撤销，绝不由 pin 覆盖。 */
const canBind = (capability) => capability?.enabled === true && capability?.authorized !== false;
// 能力错误的线格式只允许规范错误码与固定安全文案，绝不透传原始异常消息、配置或凭证。
const describe = (err) => {
  const code = typeof err?.code === 'string' && CAPABILITY_CODE_PATTERN.test(err.code)
    ? err.code
    : 'CAPABILITY_APPLY_FAILED';
  const message = typeof err?.safeMessage === 'string' && err.safeMessage
    ? err.safeMessage.slice(0, 200)
    : (SAFE_ERROR_MESSAGES[code] ?? SAFE_ERROR_MESSAGES.CAPABILITY_APPLY_FAILED);
  return { code, message };
};

export function createPluginManager({
  host, registry, installer, services, isOnline, vaultFacade, tasksFacade, waitsFacade, googleApproval,
  now = Date.now, backoffMs = DEFAULT_FAILURE_BACKOFF_MS,
}) {
  const ajv = new Ajv({ allErrors: true, coerceTypes: false, useDefaults: false, strict: false });
  ajv.addFormat('credential-ref', true);
  const backoffSchedule = Array.isArray(backoffMs) && backoffMs.length > 0 ? backoffMs : DEFAULT_FAILURE_BACKOFF_MS;
  let instances = new Map(); // instanceKey(installationId, version) -> { key, installationId, plugin, manifest, version, bots, taskExtension }
  let active = false;
  let accepting = false;
  const activeOperations = new Map(); // 在飞操作 -> 所属 Bot（未知为 null）
  let policy = new Map(); // botId -> Map(installationId -> EffectiveCapability)
  const activeActions = new Set();
  const fingerprints = new Map(); // botId\0installationId -> 已应用的执行内容摘要
  const authorizations = new Map(); // botId\0installationId -> 已授权的授权摘要（kind/target + 凭据修订或值）
  const appliedSets = new Map(); // botId -> 最近一次完整原子应用成功的 setId
  const degraded = new Map(); // botId\0installationId -> 降级/退避状态（不含配置或凭据）
  const knownManifestIds = new Map(); // installationId -> 最近核实过的 manifest.id（或 null，避免重复读盘）
  // 本轮 applyBot 的准备上下文：仅用于放行能力自身在 prepare 期间的中心只读调用。
  let round = null;

  function isHindsightInstance(instance) {
    return isHindsightId(instance?.manifest?.id) || isHindsightId(instance?.installationId);
  }

  function isHindsightCapability(installationId, manifestId = null) {
    return isHindsightId(installationId)
      || isHindsightId(manifestId)
      || isHindsightId(knownManifestIds.get(installationId));
  }

  function hindsightImpactFor(botId, mode = null) {
    if (mode === 'read-only') return 'recall_only';
    if (services.isAntigravityBot?.(botId) === true) return 'retain_only';
    return 'recall_and_retain';
  }

  function backoffDelay(attempts) {
    const index = Math.min(Math.max(1, attempts) - 1, backoffSchedule.length - 1);
    const delay = backoffSchedule[index];
    return Number.isFinite(delay) && delay >= 0 ? delay : 0;
  }

  function expectedGoogleProducts(capability) {
    if (capability?.installationId !== GOOGLE_WORKSPACE_INSTALLATION_ID) return [];
    if (!Array.isArray(capability.effectiveConfig?.products) || capability.effectiveConfig.products.length === 0) return [];
    const proactive = capability.effectiveConfig.proactiveAssistant;
    const isDedicated = proactive?.enabled !== false && (proactive?.role ?? proactive?.mode) === 'dedicated';
    return isDedicated
      ? capability.effectiveConfig.products.filter((product) => product === 'gmail' || product === 'calendar')
      : [...capability.effectiveConfig.products];
  }

  function missingGoogleProducts(capability, bound) {
    const expected = expectedGoogleProducts(capability);
    if (expected.length === 0) return [];
    const registeredTools = bound?.entry?.extension?.tools ?? [];
    return expected.filter(
      (product) => !registeredTools.some((tool) => typeof tool.description === 'string' && tool.description.startsWith(`MCP tool ${product}__`)),
    );
  }

  function recordDegraded(botId, capability, fingerprint, err, {
    partial = false, missingProducts = [], resetAttempts = false,
    recovery = null, immediate = false,
  } = {}) {
    const id = capability?.installationId;
    if (!id) return;
    const key = botKey(botId, id);
    const prev = degraded.get(key);
    const attempts = immediate
      ? 0
      : (!resetAttempts && prev && prev.fingerprint === fingerprint && prev.partial === partial
          ? prev.attempts + 1
          : 1);
    const info = describe(err);
    const retryAfter = recovery === 'persistent'
      ? Infinity
      : (immediate ? now() : now() + backoffDelay(attempts));
    degraded.set(key, {
      botId,
      installationId: id,
      kind: capability.kind ?? prev?.kind ?? null,
      mode: capability.effectiveConfig?.mode ?? prev?.mode ?? null,
      code: info.code,
      message: info.message,
      fingerprint,
      partial,
      missingProducts: Array.isArray(missingProducts) ? [...missingProducts] : [],
      recovery,
      attempts,
      retryAfter,
    });
  }

  function syncBoundDegradedState(botId, capability, entry, fingerprint, { resetAttempts = false } = {}) {
    const id = capability?.installationId;
    if (!id) return;
    const key = botKey(botId, id);
    if (id === GOOGLE_WORKSPACE_INSTALLATION_ID) {
      const expected = expectedGoogleProducts(capability);
      if (entry?.bot?.discoveryFailed === true) {
        recordDegraded(
          botId,
          capability,
          fingerprint,
          error('MCP_UNAVAILABLE', 'Google Workspace tool discovery failed'),
          { partial: true, missingProducts: expected, resetAttempts },
        );
        return;
      }
      const missing = missingGoogleProducts(capability, { entry });
      if (missing.length > 0) {
        const partialErr = error('CAPABILITY_PARTIAL', `Google Workspace products unavailable: ${missing.join(', ')}`);
        partialErr.safeMessage = partialErr.message;
        recordDegraded(
          botId,
          capability,
          fingerprint,
          partialErr,
          { partial: true, missingProducts: missing, resetAttempts },
        );
        return;
      }
    }
    const prev = degraded.get(key);
    // Hindsight 存储惰性打开：不能仅凭 activate() 成功就冒充记忆已恢复；保留待核验状态直至真实成功使用。
    if (isHindsightCapability(id) && prev && prev.fingerprint === fingerprint &&
        (prev.recovery !== null || prev.code === 'MEMORY_UNAVAILABLE' || prev.code === 'MEMORY_STORE_FAILED' ||
          HINDSIGHT_STORE_FATAL_CODES.has(prev.code) || HINDSIGHT_RECOVERABLE_CODES.has(prev.code))) {
      const nextAttempts = Math.max(prev.attempts ?? 0, 1);
      degraded.set(key, {
        ...prev,
        mode: capability.effectiveConfig?.mode ?? prev.mode ?? null,
        recovery: 'verify',
        attempts: nextAttempts,
        retryAfter: now() + backoffDelay(nextAttempts),
      });
      return;
    }
    degraded.delete(key);
  }

  function syncUnavailableDesiredState(botId, desired, known, excludedByModel, credentials, digests = null) {
    for (const id of known) {
      const capability = desired.get(id);
      const key = botKey(botId, id);
      if (!capability) {
        degraded.delete(key);
        continue;
      }
      const fp = capabilityFingerprint(capability, credentials, resolveCapabilityDigest(capability, digests));
      if (!canBind(capability)) {
        if (capability.authorized === true && capability.enabled === false && !excludedByModel.has(id)) {
          const prev = degraded.get(key);
          degraded.set(key, {
            botId,
            installationId: id,
            kind: capability.kind ?? null,
            mode: capability.effectiveConfig?.mode ?? prev?.mode ?? null,
            code: 'CAPABILITY_NOT_READY',
            message: SAFE_ERROR_MESSAGES.CAPABILITY_NOT_READY,
            fingerprint: fp,
            partial: false,
            missingProducts: [],
            recovery: null,
            attempts: 1,
            retryAfter: Infinity,
          });
        } else {
          degraded.delete(key);
        }
        continue;
      }
      const prev = degraded.get(key);
      if (prev && prev.fingerprint !== fp) {
        degraded.delete(key);
      }
    }
  }

  function getDegradedCapabilities(botId) {
    const items = [];
    for (const entry of degraded.values()) {
      if (entry.botId !== botId) continue;
      items.push({
        installationId: entry.installationId,
        kind: entry.kind,
        code: entry.code,
        message: entry.message,
        partial: entry.partial === true,
        ...(entry.missingProducts.length > 0 ? { missingProducts: [...entry.missingProducts] } : {}),
      });
    }
    items.sort((a, b) => (a.installationId < b.installationId ? -1 : a.installationId > b.installationId ? 1 : 0));
    return items;
  }

  function clearCapabilityBackoff(botId, installationId = null) {
    if (installationId != null) {
      degraded.delete(botKey(botId, installationId));
      return;
    }
    for (const [key, entry] of degraded) {
      if (entry.botId === botId) degraded.delete(key);
    }
  }

  function assertCapabilityAllowed(botId, installationId) {
    if (!isOnline()) throw error('CENTER_OFFLINE', 'center is offline');
    const bound = boundEntry(botId, installationId);
    if (nativeHistoryExcludes(botId, bound?.instance)) {
      throw error('EXTENSION_DISABLED', 'Billion Context is disabled for Antigravity sessions');
    }
    if (!isAuthorized(policy.get(botId)?.get(installationId))) {
      throw error('EXTENSION_DISABLED', 'capability is disabled for this Bot');
    }
  }

  /** 按 Bot + 安装 ID 查找当前绑定的实例/贡献；同一安装的不同版本实例可并存。 */
  function boundEntry(botId, installationId) {
    for (const instance of instances.values()) {
      if (instance.installationId !== installationId) continue;
      const entry = instance.bots.get(botId);
      if (entry) return { instance, entry };
    }
    return null;
  }

  /** 同一安装 ID 当前加载的全部版本实例（用于关闭/通知覆盖正确版本）。 */
  function instancesFor(installationId) {
    return [...instances.values()].filter((instance) => instance.installationId === installationId);
  }

  async function runAccepted(operation, botId = null) {
    if (!accepting) throw error('RUNTIME_BUSY', 'capability execution is not accepting new work');
    const running = Promise.resolve().then(operation);
    activeOperations.set(running, botId);
    try { return await running; } finally { activeOperations.delete(running); }
  }

  async function checkOwner(botId, installationId, conversationId) {
    assertCapabilityAllowed(botId, installationId);
    if (await services.resolveConversationBot(conversationId) !== botId) {
      throw error('BOT_CONTEXT_REQUIRED', 'conversation is not owned by this Bot');
    }
    assertCapabilityAllowed(botId, installationId);
  }

  function guardContributions(bot, installationId, botId, skillTelemetry = false) {
    const source = bot.durableContributions ?? {};
    if (source.tasks?.length) throw error('INVALID_ARGUMENT', 'Bot contributions cannot register tasks');
    const tools = source.tools?.map((tool) => ({
      ...tool,
      async execute(args, api, context) {
        return runAccepted(async () => {
          await checkOwner(botId, installationId, api.conversationId);
          return tool.execute(args, api, context);
        }, botId);
      },
    }));
    const sections = source.sections?.map((item) => ({
      ...item,
      async render(input, context) {
        return runAccepted(async () => {
          await checkOwner(botId, installationId, input.conversationId);
          return item.render(input, context);
        }, botId);
      },
    }));
    const hooks = source.hooks?.map((item) => ({
      ...item,
      handlers: Object.fromEntries(Object.entries(item.handlers).map(([key, fn]) => [key, async (...args) => {
        try {
          return await runAccepted(async () => {
            const api = args[args.length - 2];
            await checkOwner(botId, installationId, api.conversationId);
            return fn(...args);
          }, botId);
        } catch (error) {
          // Read telemetry cannot turn a completed tool into a policy/connection error.
          if (!skillTelemetry || key !== 'afterTool') throw error;
        }
      }])),
    }));
    const wraps = source.wraps?.map((item) => ({
      ...item,
      wrap(original) {
        const wrapped = item.wrap(original);
        if (item.tool) return { ...wrapped, async execute(args, api, context) {
          return runAccepted(async () => {
            await checkOwner(botId, installationId, api.conversationId);
            return wrapped.execute(args, api, context);
          }, botId);
        } };
        return { ...wrapped, async render(input, context) {
          return runAccepted(async () => {
            await checkOwner(botId, installationId, input.conversationId);
            return wrapped.render(input, context);
          }, botId);
        } };
      },
    }));
    return { ...source, tasks: undefined, tools, sections, hooks, wraps };
  }

  /** 执行内容摘要：只包含会改变执行结果的字段（配置、凭证值、版本、内容摘要、数据边界），不含展示名称。 */
  function capabilityFingerprint(capability, credentials, contentDigest = null) {
    const refs = capability.target === 'host' ? capability.credentialRefs ?? [] : [];
    return createHash('sha256').update(JSON.stringify([
      capability.kind, capability.target, capability.targetVersion,
      normalizeDigest(contentDigest),
      capability.dataBoundary ?? null,
      capability.effectiveConfig ?? null,
      refs.map((ref) => [ref, credentials?.[ref] ?? null]),
    ])).digest('hex');
  }

  /**
   * 授权摘要：只含“立即撤销”语义的字段——能力身份（kind/target）与凭据修订。
   * 凭据修订号优先；修订缺失的旧快照回退比较值。版本/普通配置变化不在这里，
   * 它们属于安全边界的绑定切换，不应即时中断在飞任务。
   */
  function authorizationFingerprint(capability, credentials) {
    const refs = capability?.target === 'host' ? capability.credentialRefs ?? [] : [];
    return createHash('sha256').update(JSON.stringify([
      capability?.kind ?? null, capability?.target ?? null,
      refs.map((ref) => [ref, capability?.credentialRevisions?.[ref] ?? credentials?.[ref] ?? null]),
    ])).digest('hex');
  }

  /**
   * 需要立即撤销授权的能力：当前已授权或已绑定，但已禁用/移除/显式 unauthorized，
   * 或引用凭据的修订（旧快照无修订时为值）发生变化。
   * 只返回硬撤销；版本/普通配置变化由 changedGrants 在安全边界处理。
   * 供调用方在“等空闲之前”先收紧授权。
   */
  function staleGrants(botId, capabilities, credentials) {
    const desired = new Map();
    for (const capability of capabilities ?? []) desired.set(capability.installationId, capability);
    const ids = new Set([...(policy.get(botId)?.keys() ?? [])]);
    for (const instance of instances.values()) {
      if (instance.bots.has(botId)) ids.add(instance.installationId);
    }
    const stale = [];
    for (const id of ids) {
      const next = desired.get(id);
      if (!isAuthorized(next)) { stale.push(id); continue; }
      if (authorizations.get(botKey(botId, id)) !== authorizationFingerprint(next, credentials)) stale.push(id);
    }
    return stale;
  }

  /**
   * 需要在安全边界重建绑定的能力：仍获授权，但执行内容（版本/内容摘要/配置/凭据值）已变。
   * 不立即撤销授权、不结束任务；调用方在 Bot 空闲时通过 applyBot 切换，
   * 切换前旧绑定继续以原授权服务已在飞的固定工作。
   */
  function changedGrants(botId, capabilities, credentials, digests = null) {
    const desired = new Map();
    for (const capability of capabilities ?? []) desired.set(capability.installationId, capability);
    const changed = [];
    for (const [id, capability] of desired) {
      if (!canBind(capability) || !boundEntry(botId, id)) continue;
      if (fingerprints.get(botKey(botId, id)) !== capabilityFingerprint(capability, credentials, resolveCapabilityDigest(capability, digests))) changed.push(id);
    }
    return changed;
  }

  /**
   * 同步删除授权（策略维度，不做任何 await）：供调用方在拿到新快照后先于部署/空闲检查执行。
   * 返回确实被删除的安装 ID（用于后续幂等通知）。
   */
  function dropGrants(botId, installationIds) {
    const dropped = [];
    let invalidated = false;
    for (const id of installationIds ?? []) {
      const key = botKey(botId, id);
      const hadGrant = policy.get(botId)?.delete(id) === true;
      const hadFp = fingerprints.delete(key);
      const hadAuth = authorizations.delete(key);
      degraded.delete(key);
      if (hadGrant) dropped.push(id);
      if (hadGrant || hadFp || hadAuth) invalidated = true;
    }
    if (invalidated) appliedSets.delete(botId);
    return dropped;
  }

  /** 异步通知插件策略（按 Bot 安全顺序由调用方安排）；覆盖该 Bot 绑定的全部已加载版本，失败不阻止撤销。 */
  async function notifyGrants(botId, installationIds, capabilities) {
    const desired = new Map();
    for (const capability of capabilities ?? []) desired.set(capability.installationId, capability);
    for (const id of installationIds ?? []) {
      const next = desired.get(id);
      for (const instance of instancesFor(id)) {
        const entry = instance.bots.get(botId);
        if (!entry) continue;
        try {
          await entry.bot.onPolicyChanged?.({ enabled: isAuthorized(next),
            effectiveConfig: next?.effectiveConfig ?? {} });
        } catch { /* 策略通知失败不阻止撤销 */ }
      }
    }
  }

  /**
   * 立即撤销这些能力的授权并通知插件策略（策略维度，独立于实例生命周期）：
   * 旧贡献即使还没释放，后续工具/hook/动作调用也会在授权检查处被拒绝。
   */
  async function revoke(botId, installationIds, capabilities) {
    const dropped = dropGrants(botId, installationIds);
    if (dropped.length) await notifyGrants(botId, dropped, capabilities);
  }

  /** 这些安装实例注册的 Durable 任务名：用于撤销时只结束受影响任务（覆盖全部已加载版本）。 */
  function capabilityTaskNames(installationIds) {
    const names = new Set();
    for (const id of installationIds ?? []) {
      for (const instance of instancesFor(id)) {
        for (const task of instance.plugin.durableTasks ?? []) names.add(task.definition.name);
      }
    }
    return names;
  }

  async function releaseInstance(instance) {
    if (!instance || instance.bots.size > 0 || instances.get(instance.key) !== instance) return;
    instances.delete(instance.key);
    if (instance.taskExtension) registry.uninstall(instance.taskExtension);
    await instance.plugin.close();
  }

  /** 撤销一个 Bot/能力绑定：先收紧授权，再关闭贡献，错误只收集不抛出。
      extensionAlreadyReplaced：同名新扩展已原位替换旧扩展——按名 uninstall 会误删新扩展。
      retainInstance：同版本实例上有暂存未发布的新绑定——bots 暂空时不能 close 实例。
      skipQuiesce：调用方已在排空前执行过 quiesce，避免重复上报同一 quiesce 错。 */
  async function releaseEntry(id, botId, notify, { extensionAlreadyReplaced = false, retainInstance = false, skipQuiesce = false } = {}) {
    policy.get(botId)?.delete(id);
    fingerprints.delete(botKey(botId, id));
    authorizations.delete(botKey(botId, id));
    appliedSets.delete(botId);
    const found = boundEntry(botId, id);
    if (!found) return [];
    const { instance, entry } = found;
    instance.bots.delete(botId);
    if (entry.extension && !extensionAlreadyReplaced) registry.uninstall(entry.extension);
    const errors = [];
    if (notify) {
      try { await entry.bot.onPolicyChanged?.(notify); } catch (err) { errors.push(err); }
    }
    if (!skipQuiesce) {
      try { await entry.bot.quiesce(); } catch (err) { errors.push(err); }
    }
    try { await entry.bot.close(); } catch (err) { errors.push(err); }
    if (!retainInstance) {
      try { await releaseInstance(instance); } catch (err) { errors.push(err); }
    }
    return errors;
  }

  /** 打开（或复用）一个精确版本与内容摘要的安装实例；不同版本或同版本不同内容实例可并存，由各自 Bot 绑定持有。 */
  async function openInstance(capability, contentDigest = null) {
    const id = capability.installationId;
    const wantedDigest = normalizeDigest(contentDigest);
    const key = instanceKey(id, capability.targetVersion, capability.dataBoundary, wantedDigest);
    const existing = instances.get(key);
    if (existing) return { instance: existing, created: false };
    let installed = null;
    if (!(capability.kind === 'mcp' && capability.target === 'center')) {
      // 精确版本 + 内容摘要选择器：消除同版本不同内容歧义，并支持 pin 恢复旧版本。
      const selector = wantedDigest
        ? { version: capability.targetVersion, digest: wantedDigest }
        : { version: capability.targetVersion };
      installed = await installer.getInstalled(id, selector);
      if (
        !installed ||
        installed.version !== capability.targetVersion ||
        (wantedDigest && installed.digest && normalizeDigest(installed.digest) !== wantedDigest)
      ) {
        throw error('CAPABILITY_NOT_INSTALLED', 'capability version is not installed');
      }
      if (installed.manifest?.id) knownManifestIds.set(id, installed.manifest.id);
    }
    const checkTarget = (requestedId, botId, allowPreparation) => {
      if (requestedId !== id) throw error('FORBIDDEN', 'capability does not match');
      if (allowPreparation && round?.preparing.has(botKey(botId, id)) && round.enabled.has(botKey(botId, id))) return;
      assertCapabilityAllowed(botId, id);
    };
    const assertVaultAllowed = botId => {
      if (!accepting || !canBind(policy.get(botId)?.get(id)) || !boundEntry(botId, id)) {
        throw vaultError('VAULT_FORBIDDEN');
      }
      assertCapabilityAllowed(botId, id);
    };
    const isGoogleWorkspace = id === GOOGLE_WORKSPACE_INSTALLATION_ID && capability.target === 'center';
    const scopedHost = { ...services,
      ...(isGoogleWorkspace && googleApproval ? { googleApproval } : {}),
      ...(installed?.manifest?.id === 'e-launcher.ask-user-question' && waitsFacade ? {
        waits: {
          async open(botId, input, api, context) {
            checkTarget(input?.installationId, botId, false);
            await checkOwner(botId, id, api?.conversationId);
            return waitsFacade.open(botId, input, api, context);
          },
          async get(botId, input, context) {
            checkTarget(input?.installationId, botId, false);
            await checkOwner(botId, id, input?.conversationId);
            return waitsFacade.get(botId, input, context);
          },
          async answer(botId, input, resolveAnswer, context) {
            checkTarget(input?.installationId, botId, false);
            await checkOwner(botId, id, input?.conversationId);
            return waitsFacade.answer(botId, input, resolveAnswer, context);
          },
        },
      } : {}),
      ...(installed?.manifest?.id === 'e-launcher.vault' && vaultFacade ? {
        vault: vaultFacade(async conversationId => {
          const botId = await services.resolveConversationBot(conversationId);
          await checkOwner(botId, id, conversationId);
          assertVaultAllowed(botId);
        }, assertVaultAllowed, id),
      } : {}),
      ...(installed?.manifest?.id === 'e-launcher.tasks' && tasksFacade ? {
        tasks: {
          invoke: async (botId, input, conversationId, nativeTaskId) => {
            if (conversationId !== undefined) await checkOwner(botId, id, conversationId);
            else assertCapabilityAllowed(botId, id);
            return tasksFacade.invoke(botId, input, conversationId, nativeTaskId);
          },
          getActiveForBot: (botId, conversationId) => {
            if (conversationId !== undefined) {
              return checkOwner(botId, id, conversationId).then(
                () => tasksFacade.getActiveForBot(botId),
                () => [],
              );
            }
            try {
              assertCapabilityAllowed(botId, id);
              return tasksFacade.getActiveForBot(botId);
            } catch {
              return [];
            }
          },
          getExecutionContext: async (botId, conversationId) => {
            if (conversationId === undefined) return null;
            await checkOwner(botId, id, conversationId);
            return tasksFacade.getExecutionContext?.(botId, conversationId) ?? null;
          },
          listDirectoryBots: (botId, conversationId) => {
            if (conversationId !== undefined) {
              return checkOwner(botId, id, conversationId).then(
                () => tasksFacade.listDirectoryBots(),
                () => [],
              );
            }
            try {
              assertCapabilityAllowed(botId, id);
              return tasksFacade.listDirectoryBots();
            } catch {
              return [];
            }
          },
        },
      } : {}),
      async tryRunBackgroundTask(botId, task) {
        if (!accepting || !isOnline() || !isAuthorized(policy.get(botId)?.get(id))) return false;
        await runAccepted(async () => { assertCapabilityAllowed(botId, id); await task(); }, botId);
        return true;
      },
      centerClient: {
        async listCapabilityTools(requestedId, botId, ...args) {
          checkTarget(requestedId, botId, true);
          const result = await services.centerClient.listCapabilityTools(requestedId, botId, ...args);
          checkTarget(requestedId, botId, true);
          return result;
        },
        async callCapabilityTool(requestedId, botId, ...args) {
          checkTarget(requestedId, botId, false);
          const result = await services.centerClient.callCapabilityTool(requestedId, botId, ...args);
          checkTarget(requestedId, botId, false);
          return result;
        },
        ...(isGoogleWorkspace ? {
          async resumeCapabilityApproval(requestedId, botId, ...args) {
            checkTarget(requestedId, botId, false);
            const result = await services.centerClient.resumeCapabilityApproval(requestedId, botId, ...args);
            checkTarget(requestedId, botId, false);
            return result;
          },
        } : {}),
      },
    };
    const args = {
      installationId: id, version: capability.targetVersion,
      target: capability.target, dataBoundary: capability.dataBoundary,
      packageRoot: installed?.packageRoot ?? null,
      dataDir: installed?.dataDir ?? join(host.dataRoot, 'center-capabilities', id),
      host: scopedHost,
    };
    const manifest = installed?.manifest ?? {};
    const plugin = capability.kind === 'mcp' ? await createMcpDriver(args)
      : capability.kind === 'skill' ? await createSkillDriver(args)
      : await loadNativePlugin({ ...args, entry: manifest.components?.host?.entry });
    const instance = {
      key,
      installationId: id,
      kind: capability.kind,
      plugin,
      manifest,
      version: capability.targetVersion,
      digest: normalizeDigest(installed?.digest) ?? wantedDigest,
      bots: new Map(),
      taskExtension: null,
    };
    instances.set(key, instance);
    if (plugin.durableTasks?.length) {
      // 任务定义名在 registry 全局唯一：同一安装的其他版本仍在服务时无法共存，
      // 返回明确的阻塞准备错误并保留旧绑定，绝不卸载在飞任务强行推进。
      const names = new Set(plugin.durableTasks.map((task) => task.definition.name));
      const conflict = instancesFor(id).some((other) => other !== instance &&
        (other.plugin.durableTasks ?? []).some((task) => names.has(task.definition.name)));
      if (conflict) {
        instances.delete(key);
        try { await plugin.close(); } catch { /* 清理失败不掩盖原错误 */ }
        throw error('CAPABILITY_TASK_CONFLICT', 'capability task names conflict with a loaded version');
      }
      const tasks = plugin.durableTasks.map((task) => ({ ...task, definition: {
        ...task.definition,
        phases: Object.fromEntries(Object.entries(task.definition.phases).map(([name, phase]) => [name, async (taskState, runtime, context) => {
          return runAccepted(async () => {
            const botId = await services.resolveConversationBot(runtime.conversationId);
            assertCapabilityAllowed(botId, id);
            return phase(taskState, runtime, context);
          });
        }])),
      } }));
      // 扩展名含版本，任务定义名不变：旧任务 checkpoint 在活动版本卸载前仍可解析。
      instance.taskExtension = defineExtension({ name: nameFor(id, capability.targetVersion, 'tasks'), tasks });
      try {
        registry.install(instance.taskExtension);
      } catch (err) {
        instances.delete(key);
        try { await plugin.close(); } catch { /* 清理失败不掩盖原错误 */ }
        throw err;
      }
    }
    return { instance, created: true };
  }

  /** 准备单个 Bot/能力绑定；失败时只清理本次新建的实例，不影响其他 Bot 或能力。 */
  async function stageEntry(bot, capability, { deviceId, credentials, contentDigest = null }) {
    const id = capability.installationId;
    const botId = bot.botId;
    const scopedCredentials = Object.create(null);
    for (const ref of capability.target === 'host' ? capability.credentialRefs ?? [] : []) {
      if (typeof credentials?.[ref] !== 'string') throw error('CREDENTIAL_NOT_FOUND', 'capability credential is unavailable');
      scopedCredentials[ref] = credentials[ref];
    }
    let opened = null;
    try {
      opened = await openInstance(capability, contentDigest);
      const effectiveDigest = normalizeDigest(contentDigest ?? opened.instance.digest);
      const context = { deviceId, botId, installationId: id,
        effectiveConfig: capability.effectiveConfig, credentials: Object.freeze(scopedCredentials) };
      round?.preparing.add(botKey(botId, id));
      try {
        const contribution = await opened.instance.plugin.forBot(context);
        await contribution.prepare();
        const extension = defineExtension({ name: nameFor(id, capability.targetVersion, botId), ...guardContributions(contribution, id, botId, capability.kind === 'skill') });
        return { id, instance: opened.instance, created: opened.created,
          entry: { bot: contribution, context, extension },
          fingerprint: capabilityFingerprint(capability, credentials, effectiveDigest),
          authorization: authorizationFingerprint(capability, credentials) };
      } finally { round?.preparing.delete(botKey(botId, id)); }
    } catch (err) {
      if (opened?.created && opened.instance.bots.size === 0) {
        try { await releaseInstance(opened.instance); } catch { /* 清理失败不掩盖原错误 */ }
      }
      throw err;
    }
  }

  async function dropStaged(staged) {
    try { await staged.entry.bot.quiesce(); } catch { /* 已失败绑定的销毁错误忽略 */ }
    try { await staged.entry.bot.close(); } catch { /* 已失败绑定的销毁错误忽略 */ }
    if (staged.created && staged.instance.bots.size === 0) {
      try { await releaseInstance(staged.instance); } catch { /* 已失败实例的释放错误忽略 */ }
    }
  }


  /** 禁用且从未绑定的 Host 插件也要撤销本地写策略，避免沿用上次运行的持久化授权。 */
  async function notifyDisabled(bot, capability, deviceId) {
    const id = capability.installationId;
    const loaded = instancesFor(id);
    if (loaded.length) {
      for (const instance of loaded) {
        await instance.plugin.onBotPolicyChanged?.({ deviceId, botId: bot.botId,
          enabled: false, effectiveConfig: capability.effectiveConfig });
      }
      return;
    }
    const installed = await installer.getInstalled(id);
    if (!installed) return;
    const offline = () => { throw error('CENTER_OFFLINE', 'capability is disabled'); };
    const temporary = await loadNativePlugin({ installationId: id, version: installed.version,
      entry: installed.manifest.components?.host?.entry, packageRoot: installed.packageRoot, dataDir: installed.dataDir,
      host: { ...services, tryRunBackgroundTask: async () => false,
        centerClient: { listCapabilityTools: offline, callCapabilityTool: offline } } });
    try {
      await temporary.onBotPolicyChanged?.({ deviceId, botId: bot.botId, enabled: false,
        effectiveConfig: capability.effectiveConfig });
    } finally { await temporary.close(); }
  }

  function nativeHistoryExcludes(botId, instance) {
    return services.isAntigravityBot?.(botId) === true
      && instance?.manifest?.id === BILLION_CONTEXT_MANIFEST_ID;
  }

  async function capabilitiesForModel(botId, capabilities) {
    const excludedIds = new Set();
    if (services.isAntigravityBot?.(botId) !== true) return { capabilities, excludedIds };
    const allowed = [];
    for (const capability of capabilities ?? []) {
      let instance = instancesFor(capability.installationId)[0];
      if (!instance && capability.kind === 'plugin' && capability.target === 'host') {
        instance = await installer.getInstalled(capability.installationId);
      }
      // Preserve Center authorization/bindings and plugin data, but do not activate BC for native history.
      if (nativeHistoryExcludes(botId, instance)) {
        excludedIds.add(capability.installationId);
        allowed.push({ ...capability, authorized: isAuthorized(capability), enabled: false });
      } else {
        allowed.push(capability);
      }
    }
    return { capabilities: allowed, excludedIds };
  }

  function desiredMap(capabilities) {
    const desired = new Map();
    for (const capability of capabilities ?? []) desired.set(capability.installationId, capability);
    return desired;
  }

  function knownIds(botId, desired) {
    const known = new Set([...desired.keys(), ...(policy.get(botId)?.keys() ?? [])]);
    for (const instance of instances.values()) if (instance.bots.has(botId)) known.add(instance.installationId);
    for (const entry of degraded.values()) if (entry.botId === botId) known.add(entry.installationId);
    return known;
  }

  async function resolveCapabilityDigests(capabilities, digests = null) {
    const resolved = Object.create(null);
    for (const capability of capabilities ?? []) {
      const id = capability?.installationId;
      if (!id) continue;
      const planDigest = resolveCapabilityDigest(capability, digests);
      if (planDigest) {
        resolved[id] = { version: capability.targetVersion, digest: planDigest };
      }
      if (
        !(capability.kind === 'mcp' && capability.target === 'center') &&
        typeof installer?.getInstalled === 'function'
      ) {
        const needDigest = !planDigest && canBind(capability);
        const needManifestForNotReady = !canBind(capability) && capability.authorized === true && !knownManifestIds.has(id);
        if (needDigest || needManifestForNotReady) {
          try {
            const selector = planDigest
              ? { version: capability.targetVersion, digest: planDigest }
              : { version: capability.targetVersion };
            const installed = await installer.getInstalled(id, selector);
            knownManifestIds.set(id, installed?.manifest?.id ?? null);
            if (needDigest) {
              const installedDigest = normalizeDigest(installed?.digest);
              if (installedDigest) {
                resolved[id] = { version: capability.targetVersion, digest: installedDigest };
              }
            }
          } catch {
            /* 安装查询失败留给后续 stageEntry/openInstance 处理 */
          }
        }
      }
    }
    return resolved;
  }

  function keepSet(botId, desired, credentials, active, { degradeUnavailable = false, digests = null } = {}) {
    const keep = new Set();
    for (const [id, capability] of desired) {
      if (!canBind(capability)) continue;
      const bound = boundEntry(botId, id);
      const fp = capabilityFingerprint(capability, credentials, resolveCapabilityDigest(capability, digests));
      // A missing or partial Google catalog is a soft failure, not a permanent pin for configured products.
      // During degraded-mode per-turn admission, honor per-capability cooldown before re-probing.
      if (id === GOOGLE_WORKSPACE_INSTALLATION_ID) {
        const missing = missingGoogleProducts(capability, bound);
        const failedDiscovery = bound?.entry?.bot?.discoveryFailed === true;
        if (missing.length > 0 || failedDiscovery) {
          if (degradeUnavailable && active && bound && fingerprints.get(botKey(botId, id)) === fp) {
            const prev = degraded.get(botKey(botId, id));
            if (prev?.partial === true && prev.fingerprint === fp && now() < prev.retryAfter) {
              keep.add(id);
            }
          }
          continue;
        }
      }
      if (!active || !bound || fingerprints.get(botKey(botId, id)) !== fp) continue;
      const prev = degraded.get(botKey(botId, id));
      // 持久本地存储故障：不逐轮拆装，保持现有绑定直到配置/版本变更或真实成功使用。
      if (prev?.recovery === 'persistent' && prev.fingerprint === fp) {
        keep.add(id);
        continue;
      }
      // 已关闭或标记可恢复重建的损坏绑定不得继续复用；退避期由准入逻辑统一控制，不留半死实例。
      if (bound.entry.bot.isClosed?.() === true || (prev?.recovery === 'rebuild' && prev.fingerprint === fp)) {
        continue;
      }
      keep.add(id);
    }
    return keep;
  }

  /** 授权意图与瞬态部署状态分离：authorized 但未 enabled 的能力保留授权但不建立绑定。 */
  function grantAuthorizedExtras(botId, desired, granted, credentials) {
    for (const [id, capability] of desired) {
      if (capability.enabled === true || !isAuthorized(capability)) continue;
      granted.set(id, capability);
      authorizations.set(botKey(botId, id), authorizationFingerprint(capability, credentials));
    }
  }

  /** 校验一批暂存贡献的工具名唯一性与单一 context provider；返回可提交子集，失败记入 fail。 */
  function validateStaged(botId, staged, keep, releasing, fail) {
    // 排除全部受管插件扩展（含将被替换的 releasing）：toolNames 先仅收集非插件内置扩展，
    // 再单独加回当前 Bot 保留的 keep 扩展，避免原位替换同一能力时与旧扩展自身工具名冲突。
    const toolKey = (name) => String(name ?? '').toLowerCase();
    const pluginExtensions = new Set(releasing);
    for (const instance of instances.values()) {
      for (const entry of instance.bots.values()) {
        if (entry.extension) pluginExtensions.add(entry.extension);
      }
    }
    const toolNames = new Set(registry.snapshot().installed()
      .filter((extension) => !pluginExtensions.has(extension))
      .flatMap((extension) => (extension.tools ?? []).map((tool) => toolKey(tool.name))));
    const mcpToolNames = new Set();
    let contextProvider = false;
    for (const id of keep) {
      const found = boundEntry(botId, id);
      const entry = found?.entry;
      const isMcp = found?.instance?.kind === 'mcp';
      for (const tool of entry?.extension?.tools ?? []) {
        const key = toolKey(tool.name);
        toolNames.add(key);
        if (isMcp) mcpToolNames.add(key);
      }
      if (entry?.bot.requestContributions?.prepareContext) contextProvider = true;
    }
    const ordered = [...staged].sort((a, b) => {
      const aGoogle = a.id === GOOGLE_WORKSPACE_INSTALLATION_ID ? 0 : 1;
      const bGoogle = b.id === GOOGLE_WORKSPACE_INSTALLATION_ID ? 0 : 1;
      return aGoogle - bGoogle;
    });
    const committed = [];
    for (const stagedEntry of ordered) {
      let tools = stagedEntry.entry.extension.tools ?? [];
      const collidesNonMcp = (list) => list.some((tool) => {
        const key = toolKey(tool.name);
        return toolNames.has(key) && !mcpToolNames.has(key);
      });
      const collidesAny = (list) => list.some((tool) => toolNames.has(toolKey(tool.name)));
      if (
        stagedEntry.instance?.kind === 'mcp' &&
        !collidesNonMcp(tools) &&
        collidesAny(tools) &&
        typeof stagedEntry.entry.bot.disambiguateTools === 'function'
      ) {
        stagedEntry.entry.bot.disambiguateTools();
        stagedEntry.entry.extension = defineExtension({
          name: stagedEntry.entry.extension.name,
          ...guardContributions(stagedEntry.entry.bot, stagedEntry.id, botId, false),
        });
        tools = stagedEntry.entry.extension.tools ?? [];
      }
      if (collidesAny(tools)) {
        fail(stagedEntry.id, error('INVALID_STATE', 'capability tool name is not unique for this Bot'));
        continue;
      }
      const provider = Boolean(stagedEntry.entry.bot.requestContributions?.prepareContext);
      if (provider && contextProvider) {
        fail(stagedEntry.id, error('INVALID_STATE', 'multiple context providers for this Bot'));
        continue;
      }
      const isMcp = stagedEntry.instance?.kind === 'mcp';
      for (const tool of tools) {
        const key = toolKey(tool.name);
        toolNames.add(key);
        if (isMcp) mcpToolNames.add(key);
      }
      if (provider) contextProvider = true;
      committed.push(stagedEntry);
    }
    return committed;
  }

  /**
   * atomic:true：先暂存并校验启用贡献，再切换。
   * - degradeUnavailable:false（默认严格模式）：任一失败整体回滚并保留旧绑定。
   * - degradeUnavailable:true（每轮准入降级模式）：单个启用能力的准备/校验/安装/激活失败只跳过并卸载该能力
   *   （记录退避与降级状态），其余健康能力照常生效且不阻断聊天；但撤销/禁用失败仍记为 fatalErrors 阻断。
   * 调用方须保证该 Bot 已在安全边界（无在飞原生工作）。
   */
  async function applyBotAtomic(bot, capabilities, {
    deviceId, credentials, setId, degradeUnavailable = false, prepareErrors = null, excludedByModel = new Set(), digests = null,
  }) {
    const botId = bot.botId;
    const capabilityErrors = [];
    const fatalErrors = [];
    const fail = (installationId, err, { fatal = !degradeUnavailable } = {}) => {
      const record = { botId, installationId, error: describe(err) };
      capabilityErrors.push(record);
      if (fatal) fatalErrors.push(record);
    };
    const desired = desiredMap(capabilities);
    const known = knownIds(botId, desired);
    syncUnavailableDesiredState(botId, desired, known, excludedByModel, credentials, digests);
    const keep = keepSet(botId, desired, credentials, active, { degradeUnavailable, digests });

    // 1. 暂存全部新绑定（旧绑定仍在线）；严格模式下任一失败即整体放弃，降级模式下按能力隔离并支持退避。
    round = { preparing: new Set(), enabled: new Set() };
    for (const [id, capability] of desired) if (capability.enabled === true) round.enabled.add(botKey(botId, id));
    const staged = [];
    let blocked = false;
    try {
      for (const id of known) {
        const capability = desired.get(id);
        if (!capability || !canBind(capability) || keep.has(id)) continue;
        const contentDigest = resolveCapabilityDigest(capability, digests);
        const fp = capabilityFingerprint(capability, credentials, contentDigest);
        if (degradeUnavailable) {
          const prev = degraded.get(botKey(botId, id));
          const existingBound = boundEntry(botId, id);
          if (
            prev && !prev.partial && prev.recovery !== 'persistent' && prev.recovery !== 'verify' &&
            prev.fingerprint === fp && now() < prev.retryAfter &&
            (!existingBound || prev.recovery === 'rebuild')
          ) {
            fail(id, error(prev.code, prev.message), { fatal: false });
            continue;
          }
        }
        try {
          staged.push(await stageEntry(bot, capability, { deviceId, credentials, contentDigest }));
        } catch (err) {
          const effectiveErr = err?.code === 'CAPABILITY_NOT_INSTALLED' && prepareErrors?.has(id)
            ? prepareErrors.get(id)
            : err;
          fail(id, effectiveErr, { fatal: !degradeUnavailable });
          if (degradeUnavailable) {
            recordDegraded(botId, capability, fp, effectiveErr, {
              recovery: isHindsightCapability(id) ? 'rebuild' : null,
            });
          } else {
            blocked = true;
          }
        }
      }
    } finally { round = null; }

    // 2. 暂存完成后统一校验（不计将被替换的旧扩展）。
    const releasing = new Set();
    for (const instance of instances.values()) {
      const entry = instance.bots.get(botId);
      if (entry?.extension && !keep.has(instance.installationId)) releasing.add(entry.extension);
    }
    const validationErrors = new Map();
    const onValidateFail = (id, err) => {
      validationErrors.set(id, err);
      fail(id, err, { fatal: !degradeUnavailable });
    };
    const committed = blocked ? [] : validateStaged(botId, staged, keep, releasing, onValidateFail);
    if (!degradeUnavailable) {
      if (blocked || committed.length !== staged.length) {
        for (const stagedEntry of staged) await dropStaged(stagedEntry);
        return { capabilityErrors, fatalErrors };
      }
    } else {
      for (const stagedEntry of staged) {
        if (!committed.includes(stagedEntry)) {
          await dropStaged(stagedEntry);
          recordDegraded(
            botId,
            desired.get(stagedEntry.id),
            stagedEntry.fingerprint,
            validationErrors.get(stagedEntry.id) ?? error('INVALID_STATE', 'capability validation failed'),
          );
        }
      }
    }

    // 3. 校验通过后切换：
    // - 严格模式：任一步失败整体回滚并恢复被同名替换的旧扩展。
    // - 降级模式：按能力逐个安装与激活，单能力失败仅拆除该新绑定并在第 4 步释放其旧绑定（不留陈旧凭据/配置）。
    const granted = new Map();
    for (const id of keep) granted.set(id, desired.get(id));
    // 同版本仅配置变化会产生同名扩展：install 是原位替换，回滚时须装回旧对象。
    const replacedByName = new Map(); // extension.name -> 被替换的旧 extension 对象
    for (const extension of registry.snapshot().installed()) {
      replacedByName.set(extension.name, extension);
    }
    const installed = [];
    const uninstalledReplacedNames = new Set();
    if (!degradeUnavailable) {
      const rollback = async (unpublished) => {
        for (const done of installed.reverse()) {
          try { registry.uninstall(done.entry.extension); } catch { /* 卸载失败不掩盖原错误 */ }
          const prior = replacedByName.get(done.entry.extension.name);
          if (prior) {
            try { registry.install(prior); } catch { /* 恢复旧扩展失败不掩盖原错误 */ }
          }
          await dropStaged(done);
        }
        for (const rest of unpublished) await dropStaged(rest);
        return { capabilityErrors, fatalErrors };
      };
      for (let index = 0; index < committed.length; index += 1) {
        const stagedEntry = committed[index];
        try {
          registry.install(stagedEntry.entry.extension);
        } catch (err) {
          fail(stagedEntry.id, err, { fatal: true });
          return rollback(committed.slice(index));
        }
        installed.push(stagedEntry);
      }
      const priorPolicy = policy.get(botId);
      const preGranted = new Map();
      for (const id of keep) preGranted.set(id, desired.get(id));
      for (const stagedEntry of installed) preGranted.set(stagedEntry.id, desired.get(stagedEntry.id));
      const priorExtrasAuth = new Map();
      for (const [id, capability] of desired) {
        if (capability.enabled === true || !isAuthorized(capability)) continue;
        priorExtrasAuth.set(id, authorizations.get(botKey(botId, id)));
      }
      grantAuthorizedExtras(botId, desired, preGranted, credentials);
      policy.set(botId, preGranted);
      if (active) {
        for (let index = 0; index < installed.length; index += 1) {
          const stagedEntry = installed[index];
          try { await stagedEntry.entry.bot.activate(); }
          catch (err) {
            fail(stagedEntry.id, err, { fatal: true });
            policy.set(botId, priorPolicy ?? new Map());
            if (!priorPolicy) policy.delete(botId);
            for (const [extraId, priorAuth] of priorExtrasAuth) {
              if (priorAuth === undefined) authorizations.delete(botKey(botId, extraId));
              else authorizations.set(botKey(botId, extraId), priorAuth);
            }
            return rollback([]);
          }
        }
      }
    } else {
      const preGranted = new Map();
      for (const id of keep) preGranted.set(id, desired.get(id));
      for (const stagedEntry of committed) preGranted.set(stagedEntry.id, desired.get(stagedEntry.id));
      grantAuthorizedExtras(botId, desired, preGranted, credentials);
      policy.set(botId, preGranted);
      for (const stagedEntry of committed) {
        try {
          registry.install(stagedEntry.entry.extension);
        } catch (err) {
          fail(stagedEntry.id, err, { fatal: false });
          recordDegraded(botId, desired.get(stagedEntry.id), stagedEntry.fingerprint, err, {
            recovery: isHindsightInstance(stagedEntry.instance) ? 'rebuild' : null,
          });
          preGranted.delete(stagedEntry.id);
          await dropStaged(stagedEntry);
          continue;
        }
        if (active) {
          try {
            await stagedEntry.entry.bot.activate();
          } catch (err) {
            fail(stagedEntry.id, err, { fatal: false });
            recordDegraded(botId, desired.get(stagedEntry.id), stagedEntry.fingerprint, err, {
              recovery: isHindsightInstance(stagedEntry.instance) ? 'rebuild' : null,
            });
            preGranted.delete(stagedEntry.id);
            try { registry.uninstall(stagedEntry.entry.extension); } catch { /* 卸载失败不掩盖原错误 */ }
            if (replacedByName.has(stagedEntry.entry.extension.name)) {
              uninstalledReplacedNames.add(stagedEntry.entry.extension.name);
            }
            await dropStaged(stagedEntry);
            continue;
          }
        }
        installed.push(stagedEntry);
      }
    }

    // 4. 全部新绑定已就绪：先让旧绑定感知新政策，再退休旧绑定并发布新集合。
    // 同名扩展已被新绑定原位替换（或降级失败拆除）的旧条目不得再按名卸载；同版本实例保留给暂存新绑定。
    const installedIds = new Set(installed.map((stagedEntry) => stagedEntry.id));
    const replacedNames = new Set([
      ...installed.map((stagedEntry) => stagedEntry.entry.extension.name),
      ...uninstalledReplacedNames,
    ]);
    const retainedInstances = new Set(installed.map((stagedEntry) => stagedEntry.instance));
    const releasedIds = new Set();
    for (const id of known) {
      if (keep.has(id)) continue;
      const next = desired.get(id);
      const found = boundEntry(botId, id);
      const nextEnabled = isAuthorized(next) && (!canBind(next) || installedIds.has(id));
      const errors = await releaseEntry(id, botId,
        { enabled: nextEnabled, effectiveConfig: next?.effectiveConfig ?? {} },
        {
          extensionAlreadyReplaced: Boolean(found?.entry?.extension && replacedNames.has(found.entry.extension.name)),
          retainInstance: Boolean(found && retainedInstances.has(found.instance)),
        });
      releasedIds.add(id);
      // 禁用/撤销旧绑定失败始终是致命安全错误（fail-closed）。
      if (!canBind(next)) for (const err of errors) fail(id, err, { fatal: true });
    }
    for (const stagedEntry of installed) {
      const { id, instance, entry } = stagedEntry;
      instance.bots.set(botId, entry);
      fingerprints.set(botKey(botId, id), stagedEntry.fingerprint);
      authorizations.set(botKey(botId, id), stagedEntry.authorization);
      granted.set(id, desired.get(id));
      syncBoundDegradedState(botId, desired.get(id), entry, stagedEntry.fingerprint);
    }
    grantAuthorizedExtras(botId, desired, granted, credentials);
    policy.set(botId, granted);
    // 发布后通知属于非致命尾部：set 已不可回滚，通知失败不当作原子失败上报（与普通 applyBot 一致）。
    for (const stagedEntry of installed) {
      const { entry } = stagedEntry;
      try { await entry.bot.onPolicyChanged?.({ enabled: true, effectiveConfig: entry.context.effectiveConfig }); }
      catch { /* 已发布集合的通知失败不阻断本轮准入 */ }
    }

    // 5. 禁用且本次未释放过的 Host 插件撤销本地策略（避免沿用上次运行的持久化授权）；撤销失败始终致命。
    for (const [id, capability] of desired) {
      if (canBind(capability) || capability.kind !== 'plugin' || capability.target !== 'host') continue;
      if (keep.has(id) || releasedIds.has(id)) continue;
      try { await notifyDisabled(bot, capability, deviceId); } catch (err) { fail(id, err, { fatal: true }); }
    }
    if (fatalErrors.length === 0 && (degradeUnavailable || capabilityErrors.length === 0) && setId != null) {
      appliedSets.set(botId, setId);
    }
    return { capabilityErrors, fatalErrors };
  }

  /**
   * 按 Bot 增量应用中心快照：保留未变化绑定，只重建变化/新增的能力；
   * 单个能力准备或注册失败只记录 RuntimeCapabilityError，其他 Bot 与基础聊天继续服务。
   * atomic:true 时先暂存并校验启用集合再发布；degradeUnavailable:true 时单能力不可用降级跳过。
   * 调用方须保证该 Bot 已在安全边界（空闲）。
   */
  async function applyBot(bot, capabilities, {
    deviceId, credentials, atomic = false, setId = null, degradeUnavailable = false, prepareErrors = null, digests = null,
  }) {
    const resolved = await capabilitiesForModel(bot.botId, capabilities);
    capabilities = resolved.capabilities;
    const excludedByModel = resolved.excludedIds;
    const effectiveDigests = await resolveCapabilityDigests(capabilities, digests);
    if (atomic) {
      return applyBotAtomic(bot, capabilities, {
        deviceId, credentials, setId, degradeUnavailable, prepareErrors, excludedByModel, digests: effectiveDigests,
      });
    }
    const botId = bot.botId;
    appliedSets.delete(botId);
    const capabilityErrors = [];
    const fatalErrors = [];
    const fail = (installationId, err, { fatal = false } = {}) => {
      const record = { botId, installationId, error: describe(err) };
      capabilityErrors.push(record);
      if (fatal) fatalErrors.push(record);
    };
    const desired = desiredMap(capabilities);
    const known = knownIds(botId, desired);
    syncUnavailableDesiredState(botId, desired, known, excludedByModel, credentials, effectiveDigests);
    const keep = keepSet(botId, desired, credentials, active, { digests: effectiveDigests });
    const inRebuildBackoff = new Set();
    for (const id of known) {
      const capability = desired.get(id);
      if (!capability || !canBind(capability) || keep.has(id)) continue;
      const fp = capabilityFingerprint(capability, credentials, resolveCapabilityDigest(capability, effectiveDigests));
      const prev = degraded.get(botKey(botId, id));
      if (prev?.recovery === 'rebuild' && prev.fingerprint === fp && now() < prev.retryAfter) {
        inRebuildBackoff.add(id);
      }
    }
    const granted = new Map();
    for (const id of keep) granted.set(id, desired.get(id));
    policy.set(botId, granted);

    // 2. 释放被替换、移除或进入重建退避的旧绑定（不留已失权半死实例；退避期内不重建）。
    const releasedIds = new Set();
    for (const id of known) {
      if (keep.has(id)) continue;
      const next = desired.get(id);
      const errors = await releaseEntry(id, botId,
        { enabled: isAuthorized(next), effectiveConfig: next?.effectiveConfig ?? {} });
      releasedIds.add(id);
      // 被替换能力的清理错误不掩盖新绑定结果；移除/禁用的才作为能力错误上报。
      if (!canBind(next)) for (const err of errors) fail(id, err, { fatal: true });
    }
    // 授权未撤销但暂不启用的能力保留授权（不建立绑定）。
    grantAuthorizedExtras(botId, desired, granted, credentials);
    policy.set(botId, granted);

    // 3. 准备新绑定，单个能力失败隔离（常规刷新对普通 MCP 立即探测，但尊重 Hindsight 重建退避）。
    round = { preparing: new Set(), enabled: new Set() };
    for (const [id, capability] of desired) if (capability.enabled === true) round.enabled.add(botKey(botId, id));
    const staged = [];
    try {
      for (const id of known) {
        const capability = desired.get(id);
        if (!capability || !canBind(capability) || keep.has(id)) continue;
        if (inRebuildBackoff.has(id)) {
          const prev = degraded.get(botKey(botId, id));
          if (prev) fail(id, error(prev.code, prev.message));
          continue;
        }
        const contentDigest = resolveCapabilityDigest(capability, effectiveDigests);
        const fp = capabilityFingerprint(capability, credentials, contentDigest);
        try {
          staged.push(await stageEntry(bot, capability, { deviceId, credentials, contentDigest }));
        } catch (err) {
          fail(id, err);
          const hindsight = isHindsightCapability(id);
          recordDegraded(botId, capability, fp, err, {
            resetAttempts: !hindsight,
            recovery: hindsight ? 'rebuild' : null,
          });
        }
      }
    } finally { round = null; }

    // 4. 该 Bot 的工具名唯一性与单一 context provider。
    const validationErrors = new Map();
    const committed = validateStaged(botId, staged, keep, new Set(), (id, err) => {
      validationErrors.set(id, err);
      fail(id, err);
    });
    for (const stagedEntry of staged) {
      if (!committed.includes(stagedEntry)) {
        await dropStaged(stagedEntry);
        recordDegraded(
          botId,
          desired.get(stagedEntry.id),
          stagedEntry.fingerprint,
          validationErrors.get(stagedEntry.id) ?? error('INVALID_STATE', 'capability validation failed'),
          { resetAttempts: true },
        );
      }
    }

    // 5. 提交新绑定（旧绑定已释放，同名扩展不会互相覆盖）。
    for (const stagedEntry of committed) {
      const { id, instance, entry } = stagedEntry;
      try {
        registry.install(entry.extension);
      } catch (err) {
        fail(id, err);
        const hindsight = isHindsightInstance(instance);
        recordDegraded(botId, desired.get(id), stagedEntry.fingerprint, err, {
          resetAttempts: !hindsight,
          recovery: hindsight ? 'rebuild' : null,
        });
        await dropStaged(stagedEntry);
        continue;
      }
      instance.bots.set(botId, entry);
      fingerprints.set(botKey(botId, id), stagedEntry.fingerprint);
      authorizations.set(botKey(botId, id), stagedEntry.authorization);
      granted.set(id, desired.get(id));
      policy.set(botId, granted);
      if (active) {
        try { await entry.bot.activate(); }
        catch (err) {
          fail(id, err);
          const hindsight = isHindsightInstance(instance);
          recordDegraded(botId, desired.get(id), stagedEntry.fingerprint, err, {
            resetAttempts: !hindsight,
            recovery: hindsight ? 'rebuild' : null,
          });
          await releaseEntry(id, botId, { enabled: false, effectiveConfig: entry.context.effectiveConfig });
          granted.delete(id);
          policy.set(botId, granted);
          continue;
        }
      }
      syncBoundDegradedState(botId, desired.get(id), entry, stagedEntry.fingerprint, { resetAttempts: true });
      try { await entry.bot.onPolicyChanged?.({ enabled: true, effectiveConfig: entry.context.effectiveConfig }); }
      catch (err) { fail(id, err); }
    }

    // 6. 禁用且本次未释放过的 Host 插件撤销本地策略（避免沿用上次运行的持久化授权）。
    for (const [id, capability] of desired) {
      if (canBind(capability) || capability.kind !== 'plugin' || capability.target !== 'host') continue;
      if (keep.has(id) || releasedIds.has(id)) continue;
      try { await notifyDisabled(bot, capability, deviceId); } catch (err) { fail(id, err, { fatal: true }); }
    }
    if (capabilityErrors.length === 0 && setId != null) appliedSets.set(botId, setId);
    return { capabilityErrors, fatalErrors };
  }

  async function activate() {
    if (active) return { capabilityErrors: [] };
    const capabilityErrors = [];
    for (const instance of [...instances.values()]) {
      for (const [botId, entry] of [...instance.bots]) {
        if (nativeHistoryExcludes(botId, instance)) continue;
        try {
          await entry.bot.activate();
        } catch (err) {
          capabilityErrors.push({ botId, installationId: instance.installationId, error: describe(err) });
          const currentCap = policy.get(botId)?.get(instance.installationId);
          const fp = fingerprints.get(botKey(botId, instance.installationId)) ?? '';
          if (currentCap) {
            recordDegraded(botId, currentCap, fp, err, {
              resetAttempts: true,
              recovery: isHindsightInstance(instance) ? 'rebuild' : null,
            });
          }
          // 半激活的能力必须撤销授权，不能沿用旧权限继续执行。
          await releaseEntry(instance.installationId, botId, { enabled: false, effectiveConfig: entry.context.effectiveConfig });
        }
      }
    }
    active = true;
    return { capabilityErrors };
  }

  async function teardownAll(errorMessage) {
    active = false;
    accepting = false;
    for (const action of activeActions) action.controller.abort(error('CENTER_OFFLINE', 'center is offline'));
    const errors = [];
    for (const instance of [...instances.values()]) {
      for (const entry of [...instance.bots.values()]) {
        try { await entry.bot.quiesce(); } catch (err) { errors.push(err); }
      }
    }
    await Promise.allSettled([...activeOperations.keys(), ...[...activeActions].map((action) => action.operation)]);
    for (const instance of [...instances.values()]) {
      for (const botId of [...instance.bots.keys()]) {
        errors.push(...await releaseEntry(instance.installationId, botId, null, { skipQuiesce: true, retainInstance: true }));
      }
      try { await releaseInstance(instance); } catch (err) { errors.push(err); }
    }
    instances = new Map();
    policy = new Map();
    fingerprints.clear();
    authorizations.clear();
    appliedSets.clear();
    degraded.clear();
    knownManifestIds.clear();
    if (errors.length) throw new AggregateError(errors, errorMessage);
  }

  async function quiesce() {
    await teardownAll('plugin quiesce failed');
  }

  function extensionsFor(botId) {
    return [...instances.values()].flatMap((instance) => {
      if (nativeHistoryExcludes(botId, instance)) return [];
      const entry = instance.bots.get(botId);
      return entry ? [entry.extension] : [];
    });
  }

  const preparedContextBindings = new WeakMap();
  const BILLION_CONTEXT_MANIFEST_ID = 'e-launcher.billion-context';
  const COMPACT_CONTEXT_STATUSES = new Set(['compacted', 'unchanged', 'no_range', 'summary_failed', 'still_over_limit']);

  function isBillionContextProvider(provider) {
    return Boolean(
      provider &&
      provider.instance?.manifest?.id === BILLION_CONTEXT_MANIFEST_ID &&
      provider.instance?.manifest?.kind === 'plugin',
    );
  }

  function canCompactBillionContext(provider) {
    return isBillionContextProvider(provider) &&
      typeof provider.entry?.bot?.requestContributions?.compactContext === 'function';
  }

  function selectContextProviders(botId) {
    return [...instances.values()].flatMap((instance) => {
      if (nativeHistoryExcludes(botId, instance)) return [];
      const entry = instance.bots.get(botId);
      const hook = entry?.bot.requestContributions?.prepareContext;
      return hook ? [{ id: instance.installationId, hook, instance, entry }] : [];
    });
  }

  async function shouldDeclineThresholdCompaction(agent, api, context) {
    context?.abortSignal?.throwIfAborted();
    if (!active || !accepting || !isOnline()) return false;
    if (!Array.isArray(agent?.extensions)) return false;
    let botId;
    try {
      botId = await services.resolveConversationBot(api.conversationId);
    } catch (err) {
      if (context?.abortSignal?.aborted) throw err;
      return false;
    }
    const providers = selectContextProviders(botId);
    if (providers.length !== 1) return false;
    const provider = providers[0];
    const { id, entry } = provider;
    if (!canCompactBillionContext(provider)) {
      return false;
    }
    if (!agent.extensions.some((extension) => extension === entry.extension)) return false;
    try {
      await checkOwner(botId, id, api.conversationId);
      return active && accepting && isOnline();
    } catch (err) {
      if (context?.abortSignal?.aborted) throw err;
      return false;
    }
  }

  async function prepareContext(request, api, context, turnKey, preflightTarget) {
    const botId = await services.resolveConversationBot(api.conversationId);
    const providers = selectContextProviders(botId);
    if (providers.length > 1) throw error('INVALID_STATE', 'multiple context providers for this Bot');
    if (!providers.length) return request;
    const { id, hook, instance, entry } = providers[0];
    return runAccepted(async () => {
      context.abortSignal?.throwIfAborted();
      await checkOwner(botId, id, api.conversationId);
      context.abortSignal?.throwIfAborted();
      const prepared = isBillionContextProvider(providers[0])
        ? await hook(request, api, context, turnKey, preflightTarget)
        : await hook(request, api, context);
      const next = { ...request, ...prepared };
      context.abortSignal?.throwIfAborted();
      await checkOwner(botId, id, api.conversationId);
      context.abortSignal?.throwIfAborted();
      preparedContextBindings.set(next, { botId, id, instance, entry });
      return next;
    }, botId);
  }

  function getBillionContextBinding(requestView) {
    if (!requestView || typeof requestView !== 'object') return null;
    const binding = preparedContextBindings.get(requestView);
    if (!canCompactBillionContext(binding)) return null;
    return { ...binding, autoFold: binding.entry.context.effectiveConfig?.autoFold === true };
  }

  async function compactContext(options, api, context, expectedBinding = null) {
    context?.abortSignal?.throwIfAborted();
    if (!active || !accepting || !isOnline()) return null;
    if (!expectedBinding || !isBillionContextProvider(expectedBinding)) return null;
    if (!options || (options.reason !== 'preflight' && options.reason !== 'overflow')) {
      throw error('INVALID_ARGUMENT', 'invalid compactContext reason');
    }
    const botId = await services.resolveConversationBot(api.conversationId);
    if (botId !== expectedBinding.botId) return null;
    const providers = selectContextProviders(botId);
    if (providers.length !== 1) return null;
    const current = providers[0];
    if (
      !isBillionContextProvider(current) ||
      current.id !== expectedBinding.id ||
      current.instance !== expectedBinding.instance ||
      current.entry !== expectedBinding.entry
    ) {
      return null;
    }
    const hook = current.entry?.bot?.requestContributions?.compactContext;
    if (typeof hook !== 'function') return null;
    if (!isAuthorized(policy.get(botId)?.get(current.id))) return null;
    if (typeof api?.agent === 'function') {
      const agent = await api.agent(context);
      if (!Array.isArray(agent?.extensions) || !agent.extensions.some((ext) => ext === current.entry.extension)) {
        return null;
      }
    }
    return runAccepted(async () => {
      context?.abortSignal?.throwIfAborted();
      await checkOwner(botId, current.id, api.conversationId);
      context?.abortSignal?.throwIfAborted();
      const result = await hook({
        reason: options.reason,
        targetTokens: options.targetTokens,
        estimateTokens: options.estimateTokens,
        ...(options.turnKey !== undefined ? { turnKey: options.turnKey } : {}),
      }, api, context);
      context?.abortSignal?.throwIfAborted();
      await checkOwner(botId, current.id, api.conversationId);
      context?.abortSignal?.throwIfAborted();
      if (!result || typeof result !== 'object') return null;
      if (!COMPACT_CONTEXT_STATUSES.has(result.status)) return null;
      return {
        status: result.status,
        ...(Array.isArray(result.messages) ? { messages: result.messages } : {}),
      };
    }, botId);
  }

  function classifyOptionalHindsightFailure(entry, err) {
    const code = typeof err?.code === 'string' ? err.code : null;
    const closedBinding = entry?.bot?.isClosed?.() === true;
    const legacyInactive = code === 'EXTENSION_DISABLED' && err?.message === 'Hindsight is not active.';
    // 绝不把任意 EXTENSION_DISABLED 当可恢复；仅确证绑定已关闭或旧 Hindsight 特有信号（且已二次确认授权/归属）才降级。
    if (code === 'EXTENSION_DISABLED' && !closedBinding && !legacyInactive) return null;
    if (code && HINDSIGHT_STORE_FATAL_CODES.has(code)) {
      return { code: 'MEMORY_STORE_FAILED', recovery: 'persistent' };
    }
    if ((code && HINDSIGHT_RECOVERABLE_CODES.has(code)) || closedBinding || legacyInactive) {
      return { code: 'MEMORY_UNAVAILABLE', recovery: 'rebuild' };
    }
    return { code: 'MEMORY_UNAVAILABLE', recovery: null };
  }

  async function beforeRequest(request, api, context, { onTurnNotice } = {}) {
    const botId = await services.resolveConversationBot(api.conversationId);
    let result = request;
    const emittedHindsightIds = new Set();
    const emitNotice = (notice) => {
      if (!notice || typeof notice !== 'object') return;
      if (notice.capability === 'hindsight' && notice.installationId) {
        emittedHindsightIds.add(notice.installationId);
      }
      if (typeof onTurnNotice === 'function') onTurnNotice(notice);
    };
    for (const instance of [...instances.values()]) {
      if (nativeHistoryExcludes(botId, instance)) continue;
      const entry = instance.bots.get(botId);
      const hook = entry?.bot.requestContributions?.beforeRequest;
      if (!hook) continue;
      const id = instance.installationId;
      const hindsight = isHindsightInstance(instance);
      let skipped = false;
      const hookOptions = {
        onTurnNotice(notice) {
          if (!notice || typeof notice !== 'object') return;
          emitNotice({
            capability: hindsight ? 'hindsight' : notice.capability,
            installationId: id,
            code: notice.code,
            ...(notice.impact ? { impact: notice.impact } : {}),
          });
        },
        ...(hindsight ? { markSkipped() { skipped = true; } } : {}),
      };
      try {
        result = await runAccepted(async () => {
          context.abortSignal?.throwIfAborted();
          await checkOwner(botId, id, api.conversationId);
          context.abortSignal?.throwIfAborted();
          const next = { ...result, ...(await hook(result, api, context, hookOptions)) };
          context.abortSignal?.throwIfAborted();
          await checkOwner(botId, id, api.conversationId);
          context.abortSignal?.throwIfAborted();
          return next;
        }, botId);
        // 真正成功使用 Hindsight 后清除对应故障/待核验记录（不凭 activate 成功冒充，跳过或发出召回告警时不清除）。
        if (hindsight && !skipped && !emittedHindsightIds.has(id)) degraded.delete(botKey(botId, id));
      } catch (err) {
        if (!hindsight || context?.abortSignal?.aborted || err?.name === 'SessionFailed' || !isOnline()) throw err;
        const code = typeof err?.code === 'string' ? err.code : null;
        if (code && NON_DEGRADABLE_CODES.has(code)) throw err;
        // 二次确认绑定、授权与会话归属均仍有效才允许降级；撤销/离线/跨会话一律 fail-closed。
        if (boundEntry(botId, id)?.entry !== entry) throw err;
        await checkOwner(botId, id, api.conversationId);
        const classified = classifyOptionalHindsightFailure(entry, err);
        if (!classified) throw err;
        const cap = policy.get(botId)?.get(id) ?? {
          installationId: id,
          kind: instance.kind ?? 'plugin',
          effectiveConfig: entry?.context?.effectiveConfig ?? {},
        };
        const key = botKey(botId, id);
        const fp = fingerprints.get(key) ?? '';
        const prev = degraded.get(key);
        if (classified.recovery === 'persistent') {
          recordDegraded(botId, cap, fp, error(classified.code, SAFE_ERROR_MESSAGES[classified.code]), {
            recovery: 'persistent',
          });
        } else if (classified.recovery === 'rebuild') {
          const repeatedAfterRebuild = prev && prev.fingerprint === fp && (prev.recovery === 'verify' || prev.attempts > 0);
          recordDegraded(botId, cap, fp, error(classified.code, SAFE_ERROR_MESSAGES[classified.code]), {
            recovery: 'rebuild',
            immediate: !repeatedAfterRebuild,
          });
          appliedSets.delete(botId);
        }
        emitNotice({
          capability: 'hindsight',
          installationId: id,
          code: classified.code,
          impact: hindsightImpactFor(botId, entry?.context?.effectiveConfig?.mode ?? null),
        });
      }
    }
    // 准入/部署阶段已降级（未绑定、持久故障或 CAPABILITY_NOT_READY）的已授权 Hindsight 同样向用户发出非阻断告警。
    for (const item of degraded.values()) {
      if (item.botId !== botId || item.recovery === 'verify' || emittedHindsightIds.has(item.installationId)) continue;
      if (!isHindsightCapability(item.installationId)) continue;
      const noticeCode = item.code === 'CAPABILITY_NOT_READY'
        ? 'MEMORY_NOT_READY'
        : (item.code === 'MEMORY_STORE_FAILED' || HINDSIGHT_STORE_FATAL_CODES.has(item.code)
            ? 'MEMORY_STORE_FAILED'
            : 'MEMORY_UNAVAILABLE');
      const mode = item.mode ?? policy.get(botId)?.get(item.installationId)?.effectiveConfig?.mode ?? null;
      emitNotice({
        capability: 'hindsight',
        installationId: item.installationId,
        code: noticeCode,
        impact: hindsightImpactFor(botId, mode),
      });
    }
    return result;
  }

  async function action(installationId, actionId, request, { signal } = {}) {
    signal?.throwIfAborted();
    if (!accepting) throw error('RUNTIME_BUSY', 'capability execution is not accepting new work');
    if (!request || typeof request.requestId !== 'string' || !request.requestId || typeof request.botId !== 'string' || !request.botId || !Object.hasOwn(request, 'input')) {
      throw error('INVALID_ARGUMENT', 'invalid capability action request');
    }
    if (request.deviceId !== host.deviceId) throw error('FORBIDDEN', 'device does not match');
    assertCapabilityAllowed(request.botId, installationId);
    const found = boundEntry(request.botId, installationId);
    const entry = found?.entry;
    const descriptor = found?.instance.manifest.actions?.find((item) => item.id === actionId);
    const action = entry?.bot.actions?.[actionId];
    if (!descriptor || !action) throw error('NOT_FOUND', 'capability action not found');
    if (!ajv.validate(descriptor.inputSchema, request.input) || !ajv.validate(action.inputSchema, request.input)) throw error('VALIDATION_FAILED', 'invalid action input');
    const controller = new AbortController();
    const cancel = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(error('TIMEOUT', 'capability action timed out')), 120000);
    timer.unref?.();
    const operation = Promise.resolve().then(() => {
      assertCapabilityAllowed(request.botId, installationId);
      controller.signal.throwIfAborted();
      return action.execute(request.input, { ...entry.context, requestId: request.requestId, abortSignal: controller.signal });
    });
    const running = { operation, controller, botId: request.botId };
    activeActions.add(running);
    operation.then(() => activeActions.delete(running), () => activeActions.delete(running));
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    let result;
    try { result = await Promise.race([operation, aborted]); }
    finally { clearTimeout(timer); controller.signal.removeEventListener('abort', onAbort); signal?.removeEventListener('abort', cancel); }
    assertCapabilityAllowed(request.botId, installationId);
    if (descriptor.outputSchema !== undefined && !ajv.validate(descriptor.outputSchema, result)) {
      throw error('VALIDATION_FAILED', 'invalid action output');
    }
    return { result };
  }

  async function actionByName(botId, actionId, input, options = {}) {
    const matches = [...instances.values()].filter((instance) => instance.bots.has(botId) &&
      instance.manifest.actions?.some((descriptor) => descriptor.id === actionId));
    if (matches.length === 0) throw error('EXTENSION_DISABLED', 'capability action is unavailable');
    if (matches.length > 1) throw error('INVALID_STATE', 'capability action is ambiguous');
    return (await action(matches[0].installationId, actionId, { deviceId: host.deviceId, botId, requestId: input?.requestId ?? randomUUID(), input: input ?? {} }, options)).result;
  }

  async function close() {
    await teardownAll('plugin cleanup failed');
  }

  return {
    applyBot, activate, quiesce, close, staleGrants, changedGrants, revoke, dropGrants, notifyGrants, capabilityTaskNames,
    assertCapabilityAllowed, extensionsFor, prepareContext, getBillionContextBinding, compactContext, shouldDeclineThresholdCompaction, beforeRequest, action, actionByName,
    getDegradedCapabilities, clearCapabilityBackoff,
    isActive: () => active,
    appliedSetId: (botId) => appliedSets.get(botId) ?? null,
    hasActiveExecutions: (botId) => botId === undefined
      ? activeOperations.size > 0 || activeActions.size > 0
      : [...activeOperations.values()].some((id) => id === botId) || [...activeActions].some((item) => item.botId === botId),
    suspend() { accepting = false; },
    resumeAdmissions() { accepting = true; },
    abortActions() { for (const action of activeActions) action.controller.abort(error('CENTER_OFFLINE', 'center is offline')); },
  };
}
