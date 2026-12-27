import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { openHost } from './host.js';
import { openHostSettings, normalizeHostSettings } from './host-settings.js';
import { applyCenterModels, parseExecutionOptions } from './runtime-models.js';
import { connectCenter } from './center-client.js';
import { canReuseStable, isStableApply, normalizeConfigTag, sameConfigTag } from './center-config-sync.js';
import { openManagedInstaller } from './managed-install/index.js';
import { createTurnSynchronizer } from './turn-sync.js';
import { openControlServer } from './control-server.js';
import { openDeviceLink } from './device-link.js';
import { hostDevicePlatform } from './device-metadata.js';
import { assertDeviceToken, parseRelayUrl } from './relay-protocol.js';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,512}$/;
function invalidArgument(message) { return Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' }); }
function offlineError() { return Object.assign(new Error('center is disconnected'), { code: 'CENTER_OFFLINE' }); }

export async function openHostService(options) {
  for (const key of Object.keys(options ?? {})) {
    if (!new Set(['dataRoot', 'token', 'port', 'initialSettings', 'nativeBridge', 'onScheduleConnection', 'center', 'npmPath', 'displayName', 'platform', 'expectedDeviceId']).has(key)) throw invalidArgument(`unknown option: ${key}`);
  }
  const { dataRoot, token, port, initialSettings, nativeBridge, center, npmPath } = options ?? {};
  if (typeof dataRoot !== 'string' || !path.isAbsolute(dataRoot)) throw invalidArgument('dataRoot must be an absolute path');
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) throw invalidArgument('invalid control token');
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw invalidArgument('invalid port');
  if (nativeBridge !== undefined && typeof nativeBridge !== 'function') throw invalidArgument('nativeBridge must be a function');
  if (options.onScheduleConnection !== undefined && typeof options.onScheduleConnection !== 'function') {
    throw invalidArgument('onScheduleConnection must be a function');
  }
  if (npmPath !== undefined && (typeof npmPath !== 'string' || !path.isAbsolute(npmPath))) throw invalidArgument('npmPath must be an absolute path');
  if (!center || typeof center.url !== 'string') throw invalidArgument('center is required');
  assertDeviceToken(center.deviceToken);
  if (center.deviceToken === token) throw invalidArgument('device token must differ from control token');
  if (initialSettings !== undefined) normalizeHostSettings(initialSettings);
  const platform = options.platform ?? hostDevicePlatform();
  if (typeof platform !== 'string' || !platform.trim() || (options.displayName !== undefined && typeof options.displayName !== 'string')) throw invalidArgument('displayName and platform must be strings');
  const expectedDeviceId = options.expectedDeviceId;
  if (expectedDeviceId !== undefined && (typeof expectedDeviceId !== 'string' || expectedDeviceId.trim() === '')) throw invalidArgument('expectedDeviceId must be a non-empty string');

  const probe = openHost({ dataRoot, expectedDeviceId });
  const deviceId = probe.deviceId;
  probe.close();
  const displayName = options.displayName?.trim() || (platform !== 'android' && os.hostname().trim()) || `${platform}-${deviceId.slice(0, 8)}`;
  function readBots() {
    const host = openHost({ dataRoot });
    try {
      return host.listBots().map((bot) => ({
        deviceId,
        botId: bot.botId,
        name: bot.role,
        description: bot.description ?? '',
        modelRef: bot.modelRef ?? null,
        primaryConversationId: bot.primaryConversationId,
        createdAt: bot.createdAt,
        isPrimary: Boolean(bot.isPrimary),
        lastActivityAt: bot.lastActivityAt ?? null,
        lastPreview: bot.lastPreview ?? null,
        ...(bot.lastReply ? { lastReply: bot.lastReply } : {}),
        archivedAt: bot.archivedAt ?? null,
        deviceName: displayName,
        platform,
      }));
    } finally { host.close(); }
  }

  let settingsStore, control, link, installer, client;
  let phase = 'starting';
  let closed = false;
  let state = { state: 'connecting', centerUrl: center.url, appliedRevision: null, error: null };
  let activeRevision, lastRevision, frozen, timer, retryTimer, reconcileTimer;
  let generation = 0;
  let configDirty = false;
  let bootstrapPending = false;
  let refreshQueued = null;
  let offlineDone = Promise.resolve();
  let needsTurnRestore = false;
  let schedulesDisconnected = false;
  // 单调维护代次：仅用于检测 apply() 在途是否发生过 prepare/cancel 切换，不承载粘性布尔状态。
  let updateEpoch = 0;
  // null = 无待恢复；对象 = 冷启动/刷新中 pin 恢复失败的最近有界错误（恢复成功后置回 null）。
  let pendingTurnRestore = null;
  // 初次全局 resume 是否已发生：pin 恢复失败时保持 false，恢复成功的刷新中补一次。
  let schedulerResumed = false;
  // 上次完全稳定成功应用的基准（仅内存：服务端不透明标签 + 回执，不含快照正文/凭据，不落盘）。
  // 任一应用开始、失败、断线或更新维护状态变化都置空；只有它存在且状态未变时，
  // 普通核对才带 If-None-Match，两域都 304 时跳过重复 apply/回执/额外唤醒。
  let stableConfig = null;
  let serial = Promise.resolve();
  const RECONCILE_INTERVAL_MS = 30000;
  const RETRY_INTERVAL_MS = 1000;
  const enqueue = (fn) => {
    const next = serial.then(fn);
    serial = next.catch(() => {});
    return next;
  };
  const isOffline = (err) => err?.code === 'CENTER_OFFLINE' || err?.code === 'UNAUTHORIZED' || err?.code === 'CONTROL_UNAUTHORIZED';
  let lastReported = null;
  let lastApplyingRevision = null;
  /** 相同回执不重复上报（30 秒核对握手时保持安静），内容变化才发。 */
  async function reportRuntime(current, receipt) {
    const body = { deviceId, ...receipt };
    const key = JSON.stringify(body);
    if (key === lastReported) return;
    await current.reportRuntime(body);
    lastReported = key;
  }
  const linkWaiters = new Set();
  function notifyLinkStatus(status) {
    for (const waiter of linkWaiters) waiter(status);
    if (phase === 'running' && !closed) {
      if (status.phase === 'blocked' || (status.phase === 'online' && state.error)) changed();
    }
  }
  function disconnect() {
    // 只有真实断线才递增 generation、关闭准入并重建连接。
    generation++;
    for (const waiter of linkWaiters) waiter({ phase: 'closed' });
    const previous = client;
    client = null;
    if (previous) void previous.close();
    clearTimeout(retryTimer);
    retryTimer = null;
    lastReported = null;
    lastApplyingRevision = null;
    stableConfig = null;
    state = { ...state, state: 'disconnected', appliedRevision: null, error: { code: 'CENTER_OFFLINE', message: 'center disconnected' } };
    if (control) {
      if (!schedulesDisconnected) {
        schedulesDisconnected = true;
        options.onScheduleConnection?.(false);
      }
      needsTurnRestore = true;
      offlineDone = control.setCenterOnline(false).catch(() => {});
    }
    if (!closed && phase === 'running') scheduleReconnect();
  }
  function scheduleReconnect() {
    if (timer || closed) return;
    timer = setTimeout(() => { timer = null; void enqueue(reconnect).catch(() => { if (!closed) scheduleReconnect(); }); }, 2000);
    timer.unref?.();
  }
  async function waitLinkOnline(target) {
    const initial = target.getStatus().phase;
    if (initial === 'online') return;
    if (closed || initial === 'blocked' || initial === 'closed') throw offlineError();
    let onStatus;
    const ready = new Promise((resolve, reject) => {
      onStatus = (status) => {
        if (closed || target !== link) reject(offlineError());
        else if (status.phase === 'online') resolve();
        else if (status.phase === 'blocked' || status.phase === 'closed') reject(offlineError());
      };
    });
    const timeout = setTimeout(() => onStatus({ phase: 'closed' }), 15000);
    linkWaiters.add(onStatus);
    try {
      const now = target.getStatus().phase;
      if (now === 'online') return;
      if (closed || now === 'blocked' || now === 'closed') throw offlineError();
      target.wake();
      await ready;
    } finally {
      clearTimeout(timeout);
      linkWaiters.delete(onStatus);
    }
  }
  async function ensureLinkOnline(url) {
    parseRelayUrl(url);
    const currentPhase = link?.getStatus().phase;
    if (!link || url !== linkUrl || currentPhase === 'blocked' || currentPhase === 'closed') {
      if (link) {
        const previous = link;
        link = null;
        linkUrl = undefined;
        await previous.close();
      }
      link = await openDeviceLink({
        dataRoot, url, token: center.deviceToken, ca: center.ca, displayName, platform,
        control: { url: control.url, token }, nativeBridge,
        onStatus: notifyLinkStatus,
      });
      linkUrl = url;
    }
    try {
      await waitLinkOnline(link);
    } catch (err) {
      if (link && (link.getStatus().phase === 'blocked' || link.getStatus().phase === 'closed')) {
        const failed = link;
        link = null;
        linkUrl = undefined;
        await failed.close().catch(() => {});
      }
      throw err;
    }
  }
  /** fetched 为本轮已条件读到的新部署计划；缺省时在此（撤权之后）整包读取。每个计划仍逐个 apply 并回报。 */
  async function applyPlans(current, fetched = null) {
    let waiting = false;
    const planned = [];
    const failed = [];
    const digests = Object.create(null);
    let deployments;
    try {
      deployments = fetched ?? await current.getDeploymentsIfChanged(null);
    } catch (err) {
      if (current !== client) throw offlineError();
      throw err;
    }
    if (current !== client) throw offlineError();
    if (!Array.isArray(deployments?.value)) throw invalidArgument('invalid center deployments');
    for (const plan of deployments.value) {
      if (current !== client) throw offlineError();
      planned.push(plan.installationId);
      if (plan.action !== 'disable' && plan.action !== 'uninstall' &&
          typeof plan.targetVersion === 'string' && plan.targetVersion &&
          typeof plan.digest === 'string' && plan.digest) {
        digests[plan.installationId] = { version: plan.targetVersion, digest: plan.digest };
      }
      // 失败已由 installer 按计划回报中心；单个部署失败不再令整个 Host 断线。
      // 回执上报失败会抛出或转为 failed：本轮不会被记为稳定，后续核对会重新 apply 并补报。
      const receipt = await installer.apply(plan);
      if (receipt.phase === 'waiting-idle') waiting = true;
      if (receipt.phase === 'failed') failed.push(plan.installationId);
    }
    return { waiting, planned, failed, digests, deploymentsTag: deployments.etag ?? null };
  }
  /** 合并在线激活阶段的能力失败：只有真的全部应用才算 applied，不伪报。 */
  function mergeActivation(result, activation) {
    const errors = activation?.capabilityErrors ?? [];
    if (errors.length === 0) return result;
    const affected = new Set(errors.map((item) => item.botId));
    const bots = result.bots.map((bot) => (affected.has(bot.botId) && bot.status === 'applied'
      ? { ...bot, appliedRevision: null, status: 'failed',
        error: { code: 'CAPABILITY_ACTIVATE_FAILED', message: 'one or more capabilities could not be activated' } }
      : bot));
    const failed = bots.some((bot) => bot.status === 'failed');
    return { ...result, bots, status: failed ? 'failed' : result.status,
      appliedRevision: failed ? null : result.appliedRevision,
      error: failed ? { code: 'RUNTIME_APPLY_FAILED', message: 'runtime configuration was only partially applied' } : result.error,
      capabilityErrors: [...result.capabilityErrors, ...errors] };
  }
  const inMaintenance = () => Boolean(control?.getUpdateState?.().maintenance);
  const maintenanceReceipt = (snapshot) => ({
    revision: snapshot.revision, status: 'waiting-idle', appliedRevision: state.appliedRevision,
    error: null, bots: [], capabilityErrors: [],
  });
  function assertValidSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) ||
        snapshot.deviceId !== deviceId || snapshot.protocol !== 1) {
      throw invalidArgument('invalid center snapshot');
    }
    parseRelayUrl(snapshot.linkUrl);
  }
  async function apply(snapshot, current, gen, { plansApplied = false, resume = false, planning = null, deployments = null, snapshotTag = null } = {}) {
    assertValidSnapshot(snapshot);
    // 完整应用开始即作废旧基准；只有本轮完全稳定成功才重新记录。
    stableConfig = null;
    const maintenanceEpoch = updateEpoch;
    const maintenanceInterrupted = () => inMaintenance() || updateEpoch !== maintenanceEpoch;
    if (inMaintenance()) {
      // 维护期不恢复 pin、不下载部署、不改写 online/ready 状态；
      // 未销毁插件的普通暂停（stopActive:false）仍先同步撤销失效授权。
      if (!pendingTurnRestore && !needsTurnRestore) void control.revokeCenterCapabilities(snapshot);
      return maintenanceReceipt(snapshot);
    }
    // 冷启动 pin 恢复未完成时，每次刷新先重试恢复：成功才继续普通应用。
    // 恢复暂停期间绝不 revoke/plan/apply/setCenterOnline/resume——撤销与部署同样会
    // 在未钉的旧 set 上写授权/关实例，且在线激活会重开准入并唤醒 SDK 隐式 resume。
    // 保留恢复错误可见，安排重试后直接返回：HTTP 控制存活供查看/取消，
    // 普通执行与应用维持关闭，旧 pin 不被新配置覆盖。
    if (pendingTurnRestore || needsTurnRestore) {
      try {
        await control.restoreTurns();
        if (gen !== generation || current !== client || closed) throw offlineError();
        if (maintenanceInterrupted()) return maintenanceReceipt(snapshot);
        pendingTurnRestore = null;
        needsTurnRestore = false;
      } catch (err) {
        if (gen !== generation || current !== client || closed) throw offlineError();
        if (maintenanceInterrupted()) return maintenanceReceipt(snapshot);
        pendingTurnRestore = {
          code: typeof err?.code === 'string' && err.code ? err.code : 'TURN_RECOVERY_REQUIRED',
          message: typeof err?.message === 'string' && err.message ? err.message.slice(0, 200) : 'turn restoration incomplete',
        };
        state = { ...state, error: pendingTurnRestore };
        scheduleRetry(true);
        return { revision: snapshot.revision, status: 'waiting', appliedRevision: state.appliedRevision,
          error: pendingTurnRestore, bots: [], capabilityErrors: [] };
      }
    }
    // 新快照已校验：在此同步撤销该撤销的授权（同步删 policy，先于部署/空闲检查）。
    void control.revokeCenterCapabilities(snapshot);
    const plans = plansApplied
      ? (planning ?? { waiting: false, planned: [], failed: [], digests: Object.create(null), deploymentsTag: null })
      : await applyPlans(current, deployments);
    if (gen !== generation || current !== client) throw offlineError();
    if (maintenanceInterrupted()) return maintenanceReceipt(snapshot);
    await ensureLinkOnline(snapshot.linkUrl);
    if (gen !== generation || current !== client) throw offlineError();
    if (maintenanceInterrupted()) return maintenanceReceipt(snapshot);
    const previousRevision = state.appliedRevision;
    if (previousRevision !== snapshot.revision && lastApplyingRevision !== snapshot.revision) {
      lastApplyingRevision = snapshot.revision;
      // 进度心跳；中心可忽略，失败不影响应用。
      await reportRuntime(current, { revision: snapshot.revision, status: 'applying',
        appliedRevision: previousRevision, error: null, bots: [], capabilityErrors: [] }).catch(() => {});
    }
    if (gen !== generation || current !== client) throw offlineError();
    if (maintenanceInterrupted()) return maintenanceReceipt(snapshot);
    const applied = await control.applyCenterSnapshot(snapshot,
      { deployment: { planned: plans.planned, failed: plans.failed, digests: plans.digests ?? Object.create(null) } });
    if (gen !== generation || current !== client) throw offlineError();
    if (maintenanceInterrupted() || needsTurnRestore || pendingTurnRestore) return maintenanceReceipt(snapshot);
    let activation;
    try {
      activation = await control.setCenterOnline(true);
    } catch (err) {
      // setCenterOnline(true) 失败时 runtime 会 quiesce 插件；标记重做 pin 恢复以便下次重试自愈。
      needsTurnRestore = true;
      throw err;
    }
    if (gen !== generation || current !== client) throw offlineError();
    if (maintenanceInterrupted() || needsTurnRestore || pendingTurnRestore) return maintenanceReceipt(snapshot);
    // resume 只在恢复就绪时发生一次：恢复失败的轮次保持调度暂停，
    // 之后刷新重试成功走到这里补一次 resume；绝不缺定义 resume。
    if ((resume || !schedulerResumed) && !pendingTurnRestore) { schedulerResumed = true; control.resume(); }
    if (schedulesDisconnected) {
      schedulesDisconnected = false;
      options.onScheduleConnection?.(true);
    }
    const receipt = mergeActivation(applied, activation);
    await reportRuntime(current, { revision: snapshot.revision, status: receipt.status,
      appliedRevision: receipt.appliedRevision, error: receipt.error,
      bots: receipt.bots, capabilityErrors: receipt.capabilityErrors });
    if (gen !== generation || current !== client) throw offlineError();
    if (maintenanceInterrupted() || needsTurnRestore || pendingTurnRestore) return maintenanceReceipt(snapshot);
    state = { state: 'ready', centerUrl: center.url, appliedRevision: receipt.appliedRevision, error: receipt.error ?? null };
    scheduleRetry(plans.waiting || receipt.bots.some((bot) => bot.status === 'waiting-idle'));
    stableConfig = isStableApply({ snapshot, snapshotTag, deploymentsTag: plans.deploymentsTag, planning: plans, receipt, pendingTurnRestore })
      ? { client: current, generation: gen, revision: snapshot.revision, linkUrl: snapshot.linkUrl,
        snapshotTag, deploymentsTag: plans.deploymentsTag, receipt }
      : null;
    return receipt;
  }
  function reuseContext(current, gen) {
    return { client: current, generation: gen, state, pendingTurnRestore, schedulerResumed,
      linkUrl, linkOnline: Boolean(link) && link.getStatus().phase === 'online' };
  }
  async function refresh(bootstrap = false, { resume = false } = {}) {
    const current = client;
    const gen = generation;
    if (!current) throw offlineError();
    let snapshot;
    let snapshotTag = null;
    let deployments = null;
    try {
      if (bootstrap) {
        // 初次/重连/新 Bot 登记总是整包读取并完整应用；部署计划在 apply 内撤权之后整包读取。
        const booted = await current.bootstrap(readBots());
        if (gen !== generation || current !== client || closed) throw offlineError();
        snapshot = booted.snapshot;
        snapshotTag = normalizeConfigTag(booted.snapshotTag);
      } else {
        // 只有仍处在同一稳定成功状态时才带快照标签；否则整包读取，先走原 apply/撤权顺序，绝不先碰部署。
        const reusable = canReuseStable(stableConfig, reuseContext(current, gen)) ? stableConfig : null;
        const read = await current.getSnapshotIfChanged(reusable?.snapshotTag ?? null);
        if (gen !== generation || current !== client || closed) throw offlineError();
        if (!read.notModified) {
          snapshot = read.value;
          snapshotTag = read.etag;
        } else {
          // 快照 304：上次稳定应用已对同一快照撤权且 pin 已恢复（canReuseStable 保证），
          // 此时才条件核对部署；任一步失败都落入下方统一错误路径（作废基准、暴露错误、回报失败、安排重试）。
          let plans = null;
          if (stableConfig === reusable && canReuseStable(reusable, reuseContext(current, gen))) {
            plans = await current.getDeploymentsIfChanged(reusable.deploymentsTag);
            if (gen !== generation || current !== client || closed) throw offlineError();
            if (plans.notModified && stableConfig === reusable && canReuseStable(reusable, reuseContext(current, gen))) {
              return reusable.receipt;
            }
          }
          const fresh = await current.getSnapshotIfChanged(null);
          if (gen !== generation || current !== client || closed) throw offlineError();
          snapshot = fresh.value;
          snapshotTag = fresh.etag;
          // 仅部署变化时沿用已读计划；快照也变了或状态已变则丢弃，回到原顺序：撤权后再读部署。
          if (plans && !plans.notModified && sameConfigTag(snapshotTag, reusable.snapshotTag)) deployments = plans;
        }
      }
      const initialized = await initializeBotCwd(snapshot, snapshotTag, current, gen);
      // cwd 初始化重读过快照时，部署计划也随之重读以保持撤权后一致。
      if (initialized.snapshot !== snapshot) deployments = null;
      snapshot = initialized.snapshot;
      snapshotTag = initialized.snapshotTag;
      return await apply(snapshot, current, gen, { deployments, snapshotTag, resume });
    } catch (err) {
      stableConfig = null;
      if (gen !== generation || current !== client || closed) throw err;
      if (bootstrap && !snapshot) bootstrapPending = true;
      // 应用失败不改写已在线状态：旧执行内容仍在服务，交给核对/重试恢复。
      const error = { code: 'CENTER_APPLY_FAILED', message: 'center configuration could not be applied' };
      state = { ...state, error };
      scheduleRetry(true);
      await reportRuntime(current, { revision: snapshot?.revision ?? state.appliedRevision ?? 0,
        status: 'failed', appliedRevision: state.appliedRevision, error, bots: [], capabilityErrors: [] }).catch(() => {});
      throw Object.assign(new Error('center configuration could not be applied'), { code: 'CENTER_APPLY_FAILED', cause: err });
    }
  }
  /** 一次性 cwd 初始化：只对本次快照中缺值的本机 Bot 各尝试一次 expectedRevision:0 CAS；
   * 冲突即中心值胜出、绝不重试覆盖。发生过写入时返回一次最新快照及标签，否则原样返回。 */
  async function initializeBotCwd(snapshot, snapshotTag, current, gen) {
    if (gen !== generation || current !== client || closed) throw offlineError();
    assertValidSnapshot(snapshot);
    const pending = new Set();
    for (const bot of snapshot.bots ?? []) {
      if ((bot.cwd === undefined || bot.cwd === null) && typeof bot.botId === 'string' && bot.botId) pending.add(bot.botId);
    }
    if (pending.size === 0) return { snapshot, snapshotTag };
    const localCwds = new Map();
    const host = openHost({ dataRoot });
    try {
      for (const bot of host.listBots()) if (pending.has(bot.botId)) localCwds.set(bot.botId, bot.cwd);
    } finally { host.close(); }
    if (localCwds.size === 0) return { snapshot, snapshotTag };
    for (const [botId, cwd] of localCwds) {
      if (gen !== generation || current !== client || closed) throw offlineError();
      try {
        await current.botCwdSet(deviceId, botId, { expectedRevision: 0, value: cwd });
      } catch (err) {
        if (err?.code !== 'REQUEST_CONFLICT' && err?.code !== 'REVISION_CONFLICT') throw err;
      }
    }
    const updated = await current.getSnapshotIfChanged(null);
    if (gen !== generation || current !== client || closed) throw offlineError();
    assertValidSnapshot(updated.value);
    return { snapshot: updated.value, snapshotTag: updated.etag };
  }
  /** 串行合并刷新：冷启动期间仅记录脏标不并发入队；运行态下新事件置脏并串行合并。 */
  function requestRefresh({ bootstrap = false } = {}) {
    if (bootstrap) bootstrapPending = true;
    if (closed || !client || phase !== 'running') return Promise.resolve(null);
    if (refreshQueued) return refreshQueued;
    refreshQueued = enqueue(async () => {
      let result = null;
      try {
        do {
          configDirty = false;
          const useBootstrap = bootstrapPending;
          bootstrapPending = false;
          result = await refresh(useBootstrap);
        } while ((configDirty || bootstrapPending) && client && !closed);
        return result;
      } finally { refreshQueued = null; }
    });
    return refreshQueued;
  }
  let retryCount = 0;
  function scheduleRetry(needed) {
    if (!needed) {
      clearTimeout(retryTimer);
      retryTimer = null;
      retryCount = 0;
      return;
    }
    if (retryTimer || closed || !client) return;
    // 快重试有界：连续约 30 次后交给 30 秒核对，避免永久 1s 轮询。
    if (retryCount >= RECONCILE_INTERVAL_MS / RETRY_INTERVAL_MS) {
      retryCount = 0;
      return;
    }
    retryCount++;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void requestRefresh().catch(() => { if (!closed) scheduleRetry(true); });
    }, RETRY_INTERVAL_MS);
    retryTimer.unref?.();
  }
  function startReconcile() {
    if (reconcileTimer || closed) return;
    // 30 秒低频核对：SSE 静默时也收敛；轮询不会中止运行中的任务。
    reconcileTimer = setInterval(() => { if (!closed) void requestRefresh().catch(() => {}); }, RECONCILE_INTERVAL_MS);
    reconcileTimer.unref?.();
  }
  function changed() {
    configDirty = true;
    void requestRefresh().catch(() => {});
  }
  async function connect() {
    const gen = ++generation;
    const current = await connectCenter({ centerUrl: center.url, deviceId, deviceToken: center.deviceToken, ca: center.ca, onDisconnect: disconnect, onChange: changed, onWebhookReady: () => control?.notifyWebhookReady(), onTaskReady: () => control?.notifyTaskReady?.(),
      // Task list invalidation is separate from dispatch wakeups (task-ready).
      onTasksChanged: (hint) => control?.notifyTasksChanged?.(hint),
      // Bot directory / device online invalidation is independent from tasks.
      onBotDirectoryChanged: () => control?.notifyBotDirectoryChanged?.(),
      onCapabilities: () => control?.notifyCenterCapabilities?.() });
    if (closed || gen !== generation) { await current.close(); throw offlineError(); }
    client = current;
    return current;
  }
  async function reconnect() {
    if (closed || client) return;
    state = { ...state, state: 'connecting', error: null };
    let current;
    try {
      await offlineDone;
      if (closed || client) return;
      current = await connect();
      const connectedGeneration = generation;
      const booted = await current.bootstrap(readBots());
      const { snapshot, snapshotTag } = await initializeBotCwd(booted.snapshot, normalizeConfigTag(booted.snapshotTag), current, connectedGeneration);
      await apply(snapshot, current, connectedGeneration, { snapshotTag });
    } catch (err) {
      if (!current || isOffline(err)) {
        if (current) await current.close().catch(() => {});
        disconnect();
        throw err;
      }
      // 已连上但配置应用失败：保留连接，交给核对/重试恢复，不制造新的断线。
      bootstrapPending = true;
      state = { ...state, state: 'disconnected', error: { code: 'CENTER_APPLY_FAILED', message: 'center configuration could not be applied' } };
      scheduleRetry(true);
      throw err;
    }
  }
  let linkUrl;
  try {
    settingsStore = openHostSettings({ dataRoot, deviceId, initialSettings });
    const settings = settingsStore.get();
    activeRevision = lastRevision = settings.revision;
    const current = await connect();
    const initialGeneration = generation;
    configDirty = false;
    bootstrapPending = false;
    const booted = await current.bootstrap(readBots());
    if (initialGeneration !== generation || current !== client || closed) throw offlineError();
    const { snapshot, snapshotTag: bootSnapshotTag } = await initializeBotCwd(booted.snapshot, normalizeConfigTag(booted.snapshotTag), current, initialGeneration);
    let installedNpmPath = npmPath;
    if (!installedNpmPath && !nativeBridge && !process.env.ANDROID_ROOT) {
      try { installedNpmPath = path.join(path.dirname(createRequire(import.meta.url).resolve('npm/package.json')), 'bin', 'npm-cli.js'); }
      catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
    }
    installer = await openManagedInstaller({
      dataRoot, npmPath: installedNpmPath,
      fetchArtifact: (ref, context) => { if (!client) throw offlineError(); return client.fetchArtifact(ref, context); },
      report: (receipt) => { if (!client) throw offlineError(); return client.reportDeployment(receipt); },
    });
    const bootPlans = await applyPlans(current);
    if (initialGeneration !== generation || current !== client || closed) throw offlineError();
    const requireAntigravity = () => {
      if (!client) throw offlineError();
      if (!client.antigravity) throw Object.assign(new Error('antigravity client is unavailable'), { code: 'INVALID_STATE' });
      return client.antigravity;
    };
    const antigravityClient = {
      run: (...args) => requireAntigravity().run(...args),
      toolResult: (...args) => requireAntigravity().toolResult(...args),
      steer: (...args) => requireAntigravity().steer(...args),
      cancel: (...args) => (client?.antigravity?.cancel ? client.antigravity.cancel(...args) : Promise.resolve()),
    };
    const { models } = applyCenterModels(
      snapshot,
      undefined,
      (providerId, signal) => {
        if (!client) throw offlineError();
        return client.providerAuth(providerId, signal);
      },
      antigravityClient,
    );
    const execution = parseExecutionOptions(settings.settings.runtime);
    control = await openControlServer({
      dataRoot, token, port, models, ...execution, nativeBridge,
      settings: { store: settingsStore, activeRevision }, getServiceStatus: () => getStatus(),
      deferResume: true,
      centerRuntime: {
        snapshot,
        centerUrl: (() => { try { return new URL(center.url).origin; } catch { return null; } })(),
        getClient: () => client ?? null,
        installer,
        // 内部 Vault 桥：每次调用取当前 client，重连后不残留旧对象；只供 vault 服务
        // 内部使用，不作为模型服务公开。deviceId 由 Bearer 认证主体决定，不由参数传入。
        centerVault: {
          control: (input, options) => { const current = client; if (!current) throw offlineError(); return current.vaultControl(input, options); },
          find: (input, options) => { const current = client; if (!current) throw offlineError(); return current.vaultFind(input, options); },
          resolve: (input, options) => { const current = client; if (!current) throw offlineError(); return current.vaultResolve(input, options); },
        },
        // 每轮准入协调：只经 center client + installer.prepare，不重入快照/生命周期通道。
        // 平铺到 centerRuntime：runtime-turns 按 contract §3 直接调用 prepareTurn/confirmTurn/restoreTurn。
        ...createTurnSynchronizer({ getClient: () => client ?? null, installer }),
        globalTasks: (input, options) => { const current = client; if (!current) throw offlineError(); return current.globalTasks(input, options?.signal); },
        pollTaskDispatches: (input, options) => { const current = client; if (!current) throw offlineError(); return current.pollTaskDispatches(input, options?.signal); },
        reportTaskDispatch: (id, input, options) => { const current = client; if (!current) throw offlineError(); return current.reportTaskDispatch(id, input, options?.signal); },
        // 只读 Google 状态探测：使用已配对 device Bearer 认证调用 GET /api/host/google/status，不持有 owner 凭据。
        getGoogleStatus: (options) => { const current = client; if (!current) throw offlineError(); return current.getGoogleStatus(options); },
      },
      collaboration: { displayName, platform, relay: { url: snapshot.linkUrl, token: center.deviceToken, ...(center.ca ? { ca: center.ca } : {}) } },
      onBotsChanged: () => {
        if (!control) {
          return enqueue(async () => {
            if (!client || closed) return;
            try { await client.syncBots(readBots()); } catch { /* ignore transient sync error */ }
          });
        }
        // 新 Bot 需要中心登记；普通配置刷新走同一串行合并路径，不制造假断线。
        return requestRefresh({ bootstrap: true }).catch(() => null);
      },
      onBotsSync: () => enqueue(async () => {
        if (!client || closed) return;
        try { await client.syncBots(readBots()); } catch { /* ignore transient sync error */ }
      }),
      // 更新维护开始/取消会挂起或重置运行时能力：作废稳定基准并递增维护代次；
      // stopActive:true 会停止在飞工作并销毁插件，直接标记 needsTurnRestore（复用现有恢复状态）
      // 并将就绪态退回 connecting，避免维护期或并发刷新误报 ready；取消维护后走完整刷新收敛上线。
      onUpdateStateChanged: (action, detail) => {
        updateEpoch++;
        stableConfig = null;
        if (action === 'prepare') {
          if (detail?.stopActive === true) {
            needsTurnRestore = true;
            if (state.state === 'ready') {
              state = { ...state, state: 'connecting', appliedRevision: null, error: null };
            }
          }
        } else if (action === 'cancel') {
          if (!closed) changed();
        }
      },
    });
    if (initialGeneration !== generation || current !== client || closed) throw offlineError();
    await ensureLinkOnline(snapshot.linkUrl);
    if (initialGeneration !== generation || current !== client || closed) throw offlineError();
    // 冷启动恢复：先恢复上轮已准入的 turn 绑定/版本，再全局 resume。
    // 恢复失败不终止 Host：control/基础服务保持存活、调度暂停、错误可见，
    // 由 apply() 内 pendingTurnRestore 的重试链在后续刷新中恢复后再 resume。
    pendingTurnRestore = null;
    try {
      await control.restoreTurns();
    } catch (err) {
      if (initialGeneration !== generation || current !== client || closed) throw offlineError();
      pendingTurnRestore = {
        code: typeof err?.code === 'string' && err.code ? err.code : 'TURN_RECOVERY_REQUIRED',
        message: typeof err?.message === 'string' && err.message ? err.message.slice(0, 200) : 'turn restoration incomplete',
      };
    }
    if (initialGeneration !== generation || current !== client || closed) throw offlineError();
    // 冷启动期间通过 phase='starting' 合并普通推送不与首轮恢复交错；
    // 若期间收到配置更新或新 Bot 变更且 pin 恢复就绪，首次放行前复用统一 refresh() 收敛最新快照、撤权与部署。
    if (!pendingTurnRestore && (configDirty || bootstrapPending)) {
      configDirty = false;
      const useBootstrap = bootstrapPending;
      bootstrapPending = false;
      await refresh(useBootstrap, { resume: true });
    } else {
      await apply(snapshot, current, initialGeneration, { plansApplied: true, resume: true, planning: bootPlans, snapshotTag: bootSnapshotTag });
    }
    if (pendingTurnRestore) {
      state = { ...state, error: pendingTurnRestore };
      scheduleRetry(true);
    }
    phase = 'running';
    startReconcile();
    if ((configDirty || bootstrapPending) && client && !closed) {
      void requestRefresh().catch(() => {});
    }
  } catch (err) {
    closed = true;
    clearTimeout(timer);
    clearTimeout(retryTimer);
    if (reconcileTimer) clearInterval(reconcileTimer);
    for (const waiter of linkWaiters) waiter({ phase: 'closed' });
    if (client) await client.close().catch(() => {});
    if (link) await link.close().catch(() => {});
    if (control) await control.close().catch(() => {});
    if (installer) await installer.close().catch(() => {});
    if (settingsStore) settingsStore.close();
    throw err;
  }
  function getStatus() {
    if (frozen) return structuredClone(frozen);
    const revision = settingsStore.get().revision;
    lastRevision = revision;
    return { deviceId, phase, control: { url: control.url, listening: true }, relay: link?.getStatus() ?? null, activeSettingsRevision: activeRevision, settingsRevision: revision, restartRequired: revision !== activeRevision, center: { ...state } };
  }
  let closePromise;
  return {
    deviceId, url: control.url, getStatus,
    getScheduleFence(botId) {
      if (closed || phase !== 'running') throw Object.assign(new Error('host service is not ready'), { code: 'RUNTIME_BUSY' });
      return control.getScheduleFence(botId);
    },
    submitScheduled(botId, input) {
      if (closed || phase !== 'running') throw Object.assign(new Error('host service is not ready'), { code: 'RUNTIME_BUSY' });
      return control.submitScheduled(botId, input);
    },
    close() {
      return closePromise ??= (async () => {
        closed = true;
        phase = 'closing';
        clearTimeout(timer);
        clearTimeout(retryTimer);
        if (reconcileTimer) clearInterval(reconcileTimer);
        generation++;
        for (const waiter of linkWaiters) waiter({ phase: 'closed' });
        state = { ...state, state: 'disconnected' };
        const errors = [];
        try { await control.setCenterOnline(false); } catch (err) { errors.push(err); }
        try { if (client) await client.close(); } catch (err) { errors.push(err); }
        try { await serial; } catch (err) { errors.push(err); }
        try { if (link) await link.close(); } catch (err) { errors.push(err); }
        try { await control.close(); } catch (err) { errors.push(err); }
        try { await installer.close(); } catch (err) { errors.push(err); }
        try { settingsStore.close(); } catch (err) { errors.push(err); }
        frozen = { deviceId, phase: 'closed', control: { url: control.url, listening: false }, relay: link?.getStatus() ?? null, activeSettingsRevision: activeRevision, settingsRevision: lastRevision, restartRequired: lastRevision !== activeRevision, center: { ...state } };
        if (errors.length) throw new AggregateError(errors, 'host service close failed');
      })();
    },
  };
}
