/**
 * Host 侧 Center 配置/部署按变化读取的判定。新 Center 对 GET /api/host/snapshot、
 * /api/host/deployments 返回服务端 HMAC 标签（不含正文或凭据），并在设备鉴权通过后对匹配的
 * If-None-Match 回 304。标签与上次稳定回执只存内存，不落盘缓存快照正文；旧 Center 不回标签
 * 时 Host 永不进入快速路径，按原契约每次完整应用。
 */

const TAG_PATTERN = /^(?:W\/)?"[A-Za-z0-9_-]{16,160}"$/;

/** 只接受有界的不透明标签；其余一律视为“无标签”。 */
export function normalizeConfigTag(value) {
  return typeof value === 'string' && TAG_PATTERN.test(value) ? value : null;
}

/** 标签等价比较（强/弱形式等价）；任一方无效即不等。 */
export function sameConfigTag(a, b) {
  const left = normalizeConfigTag(a);
  const right = normalizeConfigTag(b);
  return Boolean(left && right && left.replace(/^W\//, '') === right.replace(/^W\//, ''));
}

/**
 * 只有完全稳定成功的一轮才可作为后续“未变即跳过”的基准：两域都有服务端标签、
 * 无冷启动 pin 待恢复、部署无 waiting-idle/失败、运行时回执 applied 且对齐本快照 revision、
 * 无能力激活错误、每个 Bot 都 applied。
 */
export function isStableApply({ snapshot, snapshotTag, deploymentsTag, planning, receipt, pendingTurnRestore }) {
  if (!normalizeConfigTag(snapshotTag) || !normalizeConfigTag(deploymentsTag) || pendingTurnRestore) return false;
  if (!planning || planning.waiting || (planning.failed?.length ?? 0) > 0) return false;
  if (!receipt || receipt.status !== 'applied' || receipt.error || (receipt.capabilityErrors?.length ?? 0) > 0) return false;
  if (!Number.isSafeInteger(snapshot?.revision) || receipt.appliedRevision !== snapshot.revision) return false;
  return (receipt.bots ?? []).every((bot) => bot?.status === 'applied');
}

/**
 * 当前是否仍处在记录基准时的同一稳定状态：同一连接/代次、服务 ready 无错误、
 * appliedRevision 未被改写、调度已恢复且无 pin 待恢复、中继链路在线且指向同一 linkUrl。
 */
export function canReuseStable(stable, context) {
  if (!stable || !context) return false;
  const { client, generation, state, pendingTurnRestore, schedulerResumed, linkUrl, linkOnline } = context;
  return Boolean(
    client && stable.client === client && stable.generation === generation &&
    !pendingTurnRestore && schedulerResumed === true && linkOnline === true &&
    typeof linkUrl === 'string' && linkUrl === stable.linkUrl &&
    state?.state === 'ready' && !state.error && state.appliedRevision === stable.revision &&
    normalizeConfigTag(stable.snapshotTag) && normalizeConfigTag(stable.deploymentsTag),
  );
}
