/**
 * Host 侧 Center 配置快照与部署计划的按变化读取。
 *
 * - 新 Center 对 GET /api/host/snapshot、/api/host/deployments 返回不透明 ETag（服务端 HMAC，
 *   不含正文或凭据），并在设备鉴权通过后对匹配的 If-None-Match 回 304。
 * - 只在内存里保留标签与上次稳定成功的回执；从不落盘缓存快照正文。
 * - 配置与部署分别校验：任一域变化都重读两域正文并走完整应用；只比 revision 不够
 *   （同一 revision 可能带不同 linkUrl、授权或计划）。
 * - 旧 Center 不回 ETag、或客户端没有条件读方法时，退回每次整包读取与完整应用（原契约）。
 */

const TAG_PATTERN = /^(?:W\/)?"[A-Za-z0-9_-]{16,160}"$/;

/** 只接受有界的不透明标签；其余一律视为“无标签”（即旧端）。 */
export function normalizeConfigTag(value) {
  return typeof value === 'string' && TAG_PATTERN.test(value) ? value : null;
}

function badResponse() {
  return Object.assign(new Error('invalid center response'), { code: 'CENTER_REQUEST_FAILED' });
}

function assertSnapshotBody(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badResponse();
}

function assertPlansBody(value) {
  if (!Array.isArray(value)) throw badResponse();
}

async function readDomain(client, conditionalMethod, legacyMethod, tag, assertBody) {
  const sendTag = normalizeConfigTag(tag);
  if (typeof client?.[conditionalMethod] !== 'function') {
    const value = await client[legacyMethod]();
    assertBody(value);
    return { notModified: false, etag: null, value };
  }
  const result = await client[conditionalMethod](sendTag);
  if (result?.notModified === true) {
    // 未发送标签却声称未变、或回显的标签不一致，都不可信：按失败处理，绝不当作未变。
    if (!sendTag || result.etag !== sendTag) throw badResponse();
    return { notModified: true, etag: sendTag, value: undefined };
  }
  assertBody(result?.value);
  return { notModified: false, etag: normalizeConfigTag(result.etag), value: result.value };
}

/** 读取配置快照；tag 为空时总是整包读取。 */
export function readCenterSnapshot(client, tag = null) {
  return readDomain(client, 'getSnapshotIfChanged', 'getSnapshot', tag, assertSnapshotBody);
}

/** 读取部署计划；tag 为空时总是整包读取。 */
export function readCenterDeployments(client, tag = null) {
  return readDomain(client, 'getDeploymentsIfChanged', 'getDeployments', tag, assertPlansBody);
}

/**
 * 一次普通（非 bootstrap）核对的读取编排。
 * stable 为空：两域都整包读取。stable 存在：两域都带标签条件读取；两域都 304 才返回
 * { unchanged: true }；只有一域变化时，另一域改为整包重读，保证随后完整应用拿到两域正文。
 */
export async function readCenterConfig(client, stable = null) {
  const snapshotTag = stable ? normalizeConfigTag(stable.snapshotTag) : null;
  const deploymentsTag = stable ? normalizeConfigTag(stable.deploymentsTag) : null;
  let snapshotRead = await readCenterSnapshot(client, snapshotTag);
  let deploymentsRead = await readCenterDeployments(client, deploymentsTag);
  if (snapshotRead.notModified && deploymentsRead.notModified) return { unchanged: true };
  if (snapshotRead.notModified) snapshotRead = await readCenterSnapshot(client, null);
  if (deploymentsRead.notModified) deploymentsRead = await readCenterDeployments(client, null);
  return {
    unchanged: false,
    snapshot: snapshotRead.value,
    snapshotTag: snapshotRead.etag,
    deploymentsRead,
  };
}

/**
 * 只有完全稳定成功的一轮才可作为后续“未变即跳过”的基准：两域都有服务端标签、
 * 无冷启动 pin 待恢复、部署无 waiting-idle/失败、运行时回执 applied 且对齐本快照 revision、
 * 无能力激活错误、每个 Bot 都 applied。其余状态（含旧 Center 无标签）一律保持原有重试/核对。
 */
export function isStableApply({ snapshot, snapshotTag, deploymentsTag, planning, receipt, pendingTurnRestore }) {
  if (!normalizeConfigTag(snapshotTag) || !normalizeConfigTag(deploymentsTag)) return false;
  if (pendingTurnRestore) return false;
  if (!planning || planning.waiting || (planning.failed?.length ?? 0) > 0) return false;
  if (!receipt || receipt.status !== 'applied' || receipt.error) return false;
  if (!snapshot || !Number.isSafeInteger(snapshot.revision) || receipt.appliedRevision !== snapshot.revision) return false;
  if ((receipt.capabilityErrors?.length ?? 0) > 0) return false;
  return (receipt.bots ?? []).every((bot) => bot?.status === 'applied');
}

/**
 * 当前是否仍处在记录 stable 时的同一稳定状态：同一连接/代次、服务仍 ready 无错误、
 * appliedRevision 未被改写、调度已恢复且无 pin 待恢复、中继链路仍在线且指向同一 linkUrl。
 * 任一条件不满足都必须完整读取并应用，不能用标签跳过。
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
