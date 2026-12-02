// gbot-ui lane：跨来源 scope 会话列表 hook（只读）。
// 在已认证 Host/Relay 路径上优先经 scope-directory-v1 live 流接收按 Host/kind 过滤的有界短摘要
// 与删除墓碑，无变化不拉正文也不跑 5s 轮询；旧端回退到 listScopeStates（带 summary 时仍跳过
// 每群 scopeHistory，仅真正旧 Host 逐群兜底）。每来源显式冻结 DesktopIdentity，不修改全局 identity。
// 传入 partitionKey 时支持首帧同步从 localStorage 恢复同分区缓存，在线刷新后原地更新并写回缓存（F4 / H3 / H5）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DesktopIdentity, ScopeReadApi } from '../../../desktop/web/src/scope-api';
import type {
  DesktopObservationEvent,
  DesktopUiSnapshot,
  LiveTarget,
  ObservationHandle,
  RemoteControlMethodMap,
} from '../../../desktop/web/src/types';
import type {
  MessageHistoryPage,
  ScopeDirectorySnapshotFrame,
  ScopeDirectoryUpdateFrame,
  ScopeInfo,
  ScopeListCursor,
  ScopeListPage,
  StoredMessage,
} from '../../../host-core/index.js';
import { useText } from '../ui';
import { conversationTitle } from './ConversationChat';
import type { ConversationBot } from './ConversationChat';
import {
  normalizePartitionKey,
  readScopeConversationsCacheEntry,
  removeCachedScopeConversation,
  writeCachedScopeConversations,
  type CachedScopeConversation,
  type ScopeCacheStorage,
} from './scopeCache';
import {
  applyScopeDirectorySnapshot,
  applyScopeDirectoryUpdate,
  applyTruncatedDirectoryFrameToItems,
  createSourceDirectoryState,
  createTruncatedCatchUpState,
  hasScopeSummary,
  isScopeDeletedInfo,
  isScopeDirectoryUnsupportedError,
  isScopeLiveRevokedError,
  mergeScopeDirectoryRecords,
  onTruncatedCatchUpFinished,
  onTruncatedCatchUpRetryStart,
  onTruncatedSourceDirty,
  resetTruncatedCatchUpState,
  scopeInfoFromDirectoryEntry,
  type ScopeLiveMode,
  type SourceDirectoryState,
  type TruncatedCatchUpState,
} from './scopeDirectorySync';

export interface ScopeConversationSource {
  api: ScopeReadApi;
  /** 冻结的读取身份：分页/历史请求始终用它，不跟随 api.identity 漂移。 */
  identity: DesktopIdentity;
  /** 成员名/头像目录；无信息时成员名用自然 fallback（已移除的 Bot），不回退 ID。 */
  bots?: readonly ConversationBot[];
  /** 来源标签（错误提示可区分哪一端失败）。 */
  label?: string;
}

export interface ScopeConversation {
  /** 稳定 key：来源序号 + 全局 scopeId（同 scopeId 跨设备副本合并后唯一）。 */
  key: string;
  api: ScopeReadApi;
  identity: DesktopIdentity;
  scope: ScopeInfo;
  title: string;
  lastPreview: string;
  /** undefined 表示尚未读到历史，null 表示确认没有消息。 */
  lastActivityAt: string | null | undefined;
}

export interface UseScopeConversationsOptions {
  /**
   * 持久化缓存分区键（如 Host.tsx 的 pinStorageScope / Desktop 的 profileKey）。
   * 传入后首帧同步从 localStorage 恢复该分区群聊列表，切换分区同步切换缓存，
   * 在线刷新后原地更新并写回缓存。缺省或空串时不启用跨重启 localStorage 缓存，保持既有调用方完全兼容。
   */
  partitionKey?: string | null;
  /**
   * 宿主仍在等待更多来源接入（例如远端 Center 尚未就绪、仅本机来源先连上）。
   * 为 true 时保留缓存中尚未出现在 sources 里的其他账号会话，避免本机先返回把远端群聊短暂冲掉。
   */
  awaitingSources?: boolean;
  /** 可选自定义存储后端（单元测试注入用；缺省使用 window.localStorage）。 */
  storage?: ScopeCacheStorage | null;
}

export interface UseScopeConversationsResult {
  items: ScopeConversation[];
  loading: boolean;
  /** 当前来源及会话类型已完成至少一次在线读取。 */
  loaded: boolean;
  /** 当前分区是否已完成首屏水合（命中本地缓存或至少完成一次在线读取）；用于区分骨架行与空态（H5）。 */
  hasHydrated: boolean;
  /** hasHydrated 的同义别名，便于调用方按语义读取。 */
  hasInitialData: boolean;
  error: string | null;
  /** 等待本轮（或与在途合并后的）实际刷新结束。 */
  refresh: () => Promise<void>;
  /** 外部（如权威节点 getScopeState/deleteScope 确认墓碑后）立即登记已删除 scopeId 并剔除残留副本。 */
  markDeleted: (scopeId: string) => void;
}

const POLL_INTERVAL_MS = 5_000;
const LIVE_RECONNECT_INITIAL_MS = 1_500;
const LIVE_RECONNECT_MAX_MS = 15_000;
// 单轮历史并发上限 3：原生 RPC 共 8 槽，余量留给中心状态/本机列表/用户操作。
const HISTORY_CONCURRENCY = 3;
const LIST_PAGE_LIMIT = 20;
const TRUNCATED_PAGE_LIMIT = 100;

type ScopeKind = 'room' | 'dm';

interface PartitionItemsState {
  cacheKey: string | null;
  items: ScopeConversation[];
  hydrated: boolean;
}

interface AccountSnapshot {
  items: ScopeConversation[];
  history: Map<string, { preview: string; at: string | null }>;
}

function isPeerOfflineError(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const code = (e as { code?: unknown }).code;
  return code === 'OFFLINE' || code === 'CONTROL_UNAVAILABLE' || code === 'DISCONNECTED';
}

function errText(e: unknown): string {
  if (e && typeof e === 'object') {
    const r = e as Record<string, unknown>;
    const code = typeof r.code === 'string' ? r.code.trim() : '';
    let message = typeof r.message === 'string' ? r.message.trim() : '';
    if (code && message.startsWith(`${code}:`)) {
      message = message.slice(code.length + 1).trim();
    }
    if (
      message === code ||
      /^(unconfirmed|not-sent|responded)$/i.test(message) ||
      /^(unconfirmed|not-sent|responded):\s*[A-Z0-9_]+$/i.test(message)
    ) {
      message = '';
    }
    if (code) return message ? code + ': ' + message : code;
    if (message) return message;
  }
  return String(e);
}

function previewOf(message: StoredMessage): string {
  return message.message.text;
}

/** 判定 scope 是否带有删除墓碑（deletedAt 非空字符串）。 */
function isScopeDeleted(info: ScopeInfo): boolean {
  return isScopeDeletedInfo(info);
}

/** 来源稳定键：冻结身份四元组。 */
function sourceKey(s: ScopeConversationSource): string {
  const id = s.identity;
  return id.profileId + '|' + id.kind + '|' + id.generation + '|' + id.targetDeviceId;
}

/** 离线保留同账户最近快照：键为账户级（不含 generation）。 */
function accountKeyOfIdentity(id: DesktopIdentity): string {
  return id.profileId + '|' + id.kind + '|' + id.targetDeviceId;
}

function accountKey(s: ScopeConversationSource): string {
  return accountKeyOfIdentity(s.identity);
}

/**
 * 为冷启动缓存项构造安全离线只读 ScopeReadApi 占位：
 * 在真实 source 连上前点击缓存群聊也能安全打开详情（transportConnected=false），
 * 真实 source 就绪后由调用方按 identity 无缝升级为 liveApi。
 */
function createOfflineScopeReadApi(identity: DesktopIdentity): ScopeReadApi {
  const frozenIdentity: DesktopIdentity = {
    profileId: identity.profileId,
    targetDeviceId: identity.targetDeviceId,
    generation: 0,
    kind: identity.kind,
  };
  return {
    identity: frozenIdentity,
    identityForTarget(targetDeviceId: string): DesktopIdentity {
      return { ...frozenIdentity, targetDeviceId };
    },
    snapshot: null as DesktopUiSnapshot | null,
    transportConnected: false,
    async call<M extends keyof RemoteControlMethodMap>(
      _id: DesktopIdentity,
      _method: M,
      _params: RemoteControlMethodMap[M]['params'],
    ): Promise<RemoteControlMethodMap[M]['result']> {
      throw Object.assign(new Error('Offline'), {
        code: 'OFFLINE',
        message: 'Offline',
        outcome: 'not-sent' as const,
      });
    },
    observe(
      _id: DesktopIdentity,
      _target: LiveTarget,
      _onEvent: (event: DesktopObservationEvent) => void,
    ): ObservationHandle {
      return {
        ready: Promise.resolve(),
        close: async () => {},
      };
    },
    reportError(): void {
      // Offline cached placeholder: ignore error reports.
    },
  };
}

function resolveCachedTitle(
  item: ScopeConversation,
  bots: readonly ConversationBot[],
  t?: (zh: string, en: string) => string,
): string {
  const customTitle = typeof item.scope.scope.title === 'string' ? item.scope.scope.title.trim() : '';
  if (customTitle) return customTitle;
  if (
    bots.length > 0 &&
    item.scope.scope.members.some((m) =>
      bots.some((b) => b.deviceId === m.deviceId && b.botId === m.botId),
    )
  ) {
    return conversationTitle(item.scope.scope, bots, t);
  }
  return item.title || conversationTitle(item.scope.scope, bots, t);
}

function hydrateCachedScopeConversations(
  cached: readonly CachedScopeConversation[],
  kind?: ScopeKind,
  deletedScopeIds?: ReadonlySet<string>,
): ScopeConversation[] {
  const out: ScopeConversation[] = [];
  for (const entry of cached) {
    if (isScopeDeleted(entry.scope) || deletedScopeIds?.has(entry.scope.scope.scopeId)) continue;
    if (kind && entry.scope.scope.kind !== kind) continue;
    const identity: DesktopIdentity = {
      profileId: entry.identity.profileId,
      targetDeviceId: entry.identity.targetDeviceId,
      generation: 0,
      kind: entry.identity.kind,
    };
    out.push({
      key: entry.key,
      api: createOfflineScopeReadApi(identity),
      identity,
      scope: entry.scope,
      title: entry.title,
      lastPreview: entry.lastPreview,
      lastActivityAt: entry.lastActivityAt,
    });
  }
  return mergeItems(out, deletedScopeIds);
}

function sameConversationList(
  a: readonly ScopeConversation[],
  b: readonly ScopeConversation[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.key !== y.key ||
      x.api !== y.api ||
      x.title !== y.title ||
      x.lastPreview !== y.lastPreview ||
      x.lastActivityAt !== y.lastActivityAt ||
      x.scope.scope.scopeId !== y.scope.scope.scopeId ||
      x.scope.scope.revision !== y.scope.scope.revision ||
      x.scope.scope.title !== y.scope.scope.title ||
      x.scope.isAuthority !== y.scope.isAuthority ||
      x.scope.authorityDeviceId !== y.scope.authorityDeviceId ||
      x.scope.summary?.lastLocalId !== y.scope.summary?.lastLocalId
    ) {
      return false;
    }
    const xm = x.scope.scope.members;
    const ym = y.scope.scope.members;
    if (xm.length !== ym.length) return false;
    for (let j = 0; j < xm.length; j += 1) {
      if (xm[j]!.deviceId !== ym[j]!.deviceId || xm[j]!.botId !== ym[j]!.botId) {
        return false;
      }
    }
  }
  return true;
}

interface SourceSnapshot {
  /** 已按 kind 过滤且排除删除墓碑的活跃 scope 列表。 */
  scopes: ScopeInfo[];
  /** 本次读取观测到的删除墓碑 scopeId 集合。 */
  deletedScopeIds: Set<string>;
  history: Map<string, { preview: string; at: string | null }>;
  error: string | null;
}

/**
 * 汇总一个来源的全部 scope（沿 nextCursor 分页到无游标，不设人为页数上限），
 * 排除已删除墓碑并按 kind 过滤后再逐个 scopeHistory 取最新一条（room 列表不额外读 DM 历史）。
 * history 失败保留该 scope 的上次预览/时间；无上次数据时保持未知。
 * 失效由调用方判定；每个 await 后经 stillValid() 早退。
 */
async function loadSource(
  source: ScopeConversationSource,
  kind: ScopeKind | undefined,
  prevHistory: Map<string, { preview: string; at: string | null }> | undefined,
  knownDeletedIds: ReadonlySet<string>,
  stillValid: () => boolean,
  pageLimit: number = LIST_PAGE_LIMIT,
): Promise<SourceSnapshot> {
  const { api, identity } = source;
  const rawScopes: ScopeInfo[] = [];
  let cursor: ScopeListCursor | null = null;
  do {
    const page: ScopeListPage = await api.call(identity, 'listScopeStates', {
      limit: pageLimit,
      cursor,
    });
    if (!stillValid()) throw new Error('stale');
    rawScopes.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);

  const deletedScopeIds = new Set<string>();
  const activeScopes: ScopeInfo[] = [];
  for (const s of rawScopes) {
    if (isScopeDeleted(s)) {
      deletedScopeIds.add(s.scope.scopeId);
    } else if (!knownDeletedIds.has(s.scope.scopeId)) {
      activeScopes.push(s);
    }
  }

  const filtered = kind ? activeScopes.filter((s) => s.scope.kind === kind) : activeScopes;

  const history = new Map<string, { preview: string; at: string | null }>();
  let firstError: string | null = null;
  // 新 Host 已在 listScopeStates 附带 Bounded ScopeMessageSummary，直接复用，不再逐群拉 scopeHistory 正文；
  // 仅真正缺少 summary 的旧 Host 走有界并发兜底。
  const legacyQueue: ScopeInfo[] = [];
  for (const scope of filtered) {
    const scopeId = scope.scope.scopeId;
    if (hasScopeSummary(scope)) {
      history.set(scopeId, {
        preview: scope.summary.lastPreview,
        at: scope.summary.lastActivityAt,
      });
    } else {
      legacyQueue.push(scope);
    }
  }
  if (legacyQueue.length > 0) {
    const workers = Array.from(
      { length: Math.min(HISTORY_CONCURRENCY, legacyQueue.length) },
      async () => {
        for (;;) {
          const scope = legacyQueue.shift();
          if (!scope || !stillValid()) return;
          const scopeId = scope.scope.scopeId;
          const prev = prevHistory?.get(scopeId);
          try {
            const page: MessageHistoryPage = await api.call(identity, 'scopeHistory', {
              scopeId,
              limit: 1,
              order: 'descending',
            });
            if (!stillValid()) return;
            const last = page.items[0];
            history.set(scopeId, {
              preview: last ? previewOf(last) : '',
              at: last ? last.message.createdAt : null,
            });
          } catch (e) {
            if (!stillValid()) return;
            // 失败保留该 scope 此前预览/时间，避免列表项在时间轴上乱跳。
            if (prev) history.set(scopeId, prev);
            if (firstError === null && !isPeerOfflineError(e)) firstError = errText(e);
          }
        }
      },
    );
    await Promise.all(workers);
  }
  return { scopes: filtered, deletedScopeIds, history, error: firstError };
}

function buildSnapshotFromDirectory(
  source: ScopeConversationSource,
  dir: SourceDirectoryState,
  kind: ScopeKind | undefined,
  deletedScopeIds: ReadonlySet<string>,
  t?: (zh: string, en: string) => string,
): AccountSnapshot {
  const bots = source.bots ?? [];
  const items: ScopeConversation[] = [];
  const history = new Map<string, { preview: string; at: string | null }>();
  for (const entry of dir.entries.values()) {
    const scopeId = entry.scope.scopeId;
    if (deletedScopeIds.has(scopeId) || dir.deletedScopeIds.has(scopeId)) continue;
    if (kind && entry.scope.kind !== kind) continue;
    const scopeInfo = scopeInfoFromDirectoryEntry(entry);
    history.set(scopeId, {
      preview: entry.summary.lastPreview,
      at: entry.summary.lastActivityAt,
    });
    items.push({
      key: sourceKey(source) + ':' + scopeId,
      api: source.api,
      identity: source.identity,
      scope: scopeInfo,
      title: conversationTitle(scopeInfo.scope, bots, t),
      lastPreview: entry.summary.lastPreview,
      lastActivityAt: entry.summary.lastActivityAt,
    });
  }
  return { items, history };
}

function buildSnapshotFromTruncatedOverlay(
  source: ScopeConversationSource,
  existing: AccountSnapshot | undefined,
  frame: ScopeDirectorySnapshotFrame | ScopeDirectoryUpdateFrame,
  kind: ScopeKind | undefined,
  deletedScopeIds: ReadonlySet<string>,
  t?: (zh: string, en: string) => string,
): AccountSnapshot {
  const bots = source.bots ?? [];
  const items = applyTruncatedDirectoryFrameToItems(existing?.items ?? [], frame, {
    kind,
    deletedScopeIds,
    toItem: (entry) => {
      const scopeInfo = scopeInfoFromDirectoryEntry(entry);
      return {
        key: sourceKey(source) + ':' + entry.scope.scopeId,
        api: source.api,
        identity: source.identity,
        scope: scopeInfo,
        title: conversationTitle(scopeInfo.scope, bots, t),
        lastPreview: entry.summary.lastPreview,
        lastActivityAt: entry.summary.lastActivityAt,
      };
    },
  });
  const history = new Map<string, { preview: string; at: string | null }>();
  for (const item of items) {
    const sid = item.scope.scope.scopeId;
    if (hasScopeSummary(item.scope)) {
      history.set(sid, {
        preview: item.scope.summary.lastPreview,
        at: item.scope.summary.lastActivityAt,
      });
    } else if (existing?.history.has(sid)) {
      history.set(sid, existing.history.get(sid)!);
    } else {
      history.set(sid, {
        preview: item.lastPreview,
        at: item.lastActivityAt ?? null,
      });
    }
  }
  return { items, history };
}

function buildItems(
  source: ScopeConversationSource,
  snap: SourceSnapshot,
  t?: (zh: string, en: string) => string,
): ScopeConversation[] {
  const bots = source.bots ?? [];
  return snap.scopes
    .filter((scope) => !isScopeDeleted(scope) && !snap.deletedScopeIds.has(scope.scope.scopeId))
    .map((scope) => {
      const h = snap.history.get(scope.scope.scopeId);
      return {
        key: sourceKey(source) + ':' + scope.scope.scopeId,
        api: source.api,
        identity: source.identity,
        scope,
        title: conversationTitle(scope.scope, bots, t),
        lastPreview: h?.preview ?? '',
        lastActivityAt: h?.at,
      };
    });
}

/**
 * 同全局 scopeId 的多设备副本合并：
 * - 任何来源已确认删除的 scopeId 一律排除，禁止旧副本或离线快照复活；
 * - 更高 revision 优先（确保改名 title 等新 revision 覆盖滞后副本），同 revision 权威来源优先，其次 sources 顺序。
 */
function mergeItems(
  list: ScopeConversation[],
  deletedScopeIds?: ReadonlySet<string>,
): ScopeConversation[] {
  const tagged = list.map((item) => ({
    ...item,
    online: item.api.transportConnected,
  }));
  return mergeScopeDirectoryRecords(tagged, deletedScopeIds).map(({ online: _online, ...rest }) => rest);
}

export function useScopeConversations(
  sources: ScopeConversationSource[],
  pageActive = true,
  kind?: ScopeKind,
  options?: string | UseScopeConversationsOptions | null,
): UseScopeConversationsResult {
  const t = useText();
  const tRef = useRef(t);
  tRef.current = t;

  const rawPartitionKey = typeof options === 'string' ? options : options?.partitionKey;
  const awaitingSources =
    typeof options === 'object' && options !== null ? Boolean(options.awaitingSources) : false;
  const customStorage =
    typeof options === 'object' && options !== null ? options.storage : undefined;

  const storageRef = useRef<ScopeCacheStorage | null | undefined>(customStorage);
  storageRef.current = customStorage;
  const awaitingSourcesRef = useRef(awaitingSources);
  awaitingSourcesRef.current = awaitingSources;

  // 同一分区下 dm 与 room 缓存独立隔离，避免 DM 列表覆写群聊缓存；
  // room 与未指定 kind 直接复用 partitionKey，与 readCachedScopeConversations(partitionKey) 一致。
  const cacheKey = useMemo(() => {
    const trimmed = typeof rawPartitionKey === 'string' ? rawPartitionKey.trim() : '';
    if (!trimmed) return null;
    const normalized = normalizePartitionKey(trimmed);
    return kind === 'dm' ? `${normalized}|dm` : normalized;
  }, [rawPartitionKey, kind]);
  const cacheKeyRef = useRef<string | null>(cacheKey);
  cacheKeyRef.current = cacheKey;

  // sources/bots 数组可能每次渲染重建：稳定键由内容计算（非引用），
  // ref 持有最新值；只有键/kind/分区/可见性变化才重载，避免请求循环。
  const sourcesKey = sources.map(sourceKey).join('\n');
  const resultKey = `${cacheKey ?? ''}\n${kind ?? ''}\n${sourcesKey}`;
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;

  /** 按分区隔离的已确认删除墓碑集：防止滞后副本、轮询失败回退或离线快照复活已删群，也不跨分区串味。 */
  const deletedByPartitionRef = useRef<Map<string, Set<string>>>(new Map());
  const getDeletedSet = useCallback((targetCacheKey: string | null): Set<string> => {
    const bucket = targetCacheKey ?? '__ephemeral__';
    let set = deletedByPartitionRef.current.get(bucket);
    if (!set) {
      set = new Set<string>();
      deletedByPartitionRef.current.set(bucket, set);
    }
    return set;
  }, []);

  /** 按分区隔离的每来源账户级最近数据（离线快照 + history 失败时的旧预览来源）。 */
  const snapshotsByPartitionRef = useRef<Map<string, Map<string, AccountSnapshot>>>(new Map());
  const getSnapshotsMap = useCallback(
    (targetCacheKey: string | null): Map<string, AccountSnapshot> => {
      const bucket = targetCacheKey ?? '__ephemeral__';
      let map = snapshotsByPartitionRef.current.get(bucket);
      if (!map) {
        map = new Map<string, AccountSnapshot>();
        snapshotsByPartitionRef.current.set(bucket, map);
      }
      return map;
    },
    [],
  );

  const readPartitionState = useCallback(
    (targetCacheKey: string | null): PartitionItemsState => {
      if (!targetCacheKey) {
        return { cacheKey: null, items: [], hydrated: false };
      }
      const entry = readScopeConversationsCacheEntry(targetCacheKey, storageRef.current);
      if (!entry.hit) {
        return { cacheKey: targetCacheKey, items: [], hydrated: false };
      }
      const deletedSet = getDeletedSet(targetCacheKey);
      return {
        cacheKey: targetCacheKey,
        items: hydrateCachedScopeConversations(entry.items, kind, deletedSet),
        hydrated: true,
      };
    },
    [kind, getDeletedSet],
  );

  // 首帧同步从 localStorage 读取当前分区缓存（H3 / H5）。
  const [partitionState, setPartitionState] = useState<PartitionItemsState>(() =>
    readPartitionState(cacheKey),
  );
  // 分区切换时当拍同步读取新分区缓存，不经过空白中间帧，也绝不把旧分区写入新分区。
  const activePartitionState = useMemo<PartitionItemsState>(
    () => (partitionState.cacheKey === cacheKey ? partitionState : readPartitionState(cacheKey)),
    [partitionState, cacheKey, readPartitionState],
  );
  const partitionCacheRef = useRef<{ cacheKey: string | null; items: ScopeConversation[] }>({
    cacheKey: partitionState.cacheKey,
    items: partitionState.items,
  });

  useEffect(() => {
    if (partitionState.cacheKey !== cacheKey) {
      partitionCacheRef.current = {
        cacheKey: activePartitionState.cacheKey,
        items: activePartitionState.items,
      };
      setPartitionState(activePartitionState);
    }
  }, [cacheKey, partitionState.cacheKey, activePartitionState]);

  const [loading, setLoading] = useState(false);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 是否有在线来源处于旧端/异常降级轮询态；全部在线来源已接入 live 时不启 5s 定时器。 */
  const [fallbackPollingActive, setFallbackPollingActive] = useState(false);
  /** 在线状态纳入订阅键：对端设备上下线不改变 generation，但必须同步启停 live 观察。 */
  const liveTargetsKey = sources
    .map((s) => `${sourceKey(s)}|${s.api.transportConnected ? '1' : '0'}`)
    .join('\n');
  const botsKey = sources
    .map((s) => (s.bots ?? []).map((b) => `${b.deviceId}:${b.botId}:${b.role ?? ''}`).join(','))
    .join('\n');
  /** 顺序号：每轮开始/作废 +1；旧响应一律抛弃。 */
  const seqRef = useRef(0);
  /** 唯一串行刷新链：在途时所有调用（含首轮）共享同一 Promise，链内末轮结束才 resolve。 */
  const flightRef = useRef<Promise<void> | null>(null);
  /** 唯一待刷新槽：在途被 force/fallback 置位，当前轮结算后链内续一轮；null 表示无待续。 */
  const pendingModeRef = useRef<'all' | 'fallback' | null>(null);
  /** 每在线来源的 live 模式（connecting / live / fallback / revoked）。 */
  const liveModesRef = useRef<Map<string, ScopeLiveMode>>(new Map());
  /** 每在线来源的 live 目录状态（按 sourceKey）。 */
  const liveDirsRef = useRef<Map<string, SourceDirectoryState>>(new Map());
  /** 每在线来源的 live 错误（按 sourceKey）。 */
  const liveErrorsRef = useRef<Map<string, string | null>>(new Map());
  /** 当前 resultKey 下至少完成过首帧快照/回退/终态的在线来源集合。 */
  const settledSourcesRef = useRef<Set<string>>(new Set());
  /** 已完成全量分页同步（且尚未被更新标脏）的截断来源集合（按 sourceKey）。 */
  const truncatedSyncedRef = useRef<Set<string>>(new Set());
  /** 已单点核实过权威删除状态的滞后副本键（分区|权威设备|scopeId），避免重复 getScopeState。 */
  const probedOrphansRef = useRef<Set<string>>(new Set());
  /** 最新单轮读取体：链内每轮经 ref 取最新 kind/pageActive/docVisible/sources/cacheKey。 */
  const readRoundRef = useRef<(mode: 'all' | 'fallback') => Promise<void>>(() => Promise.resolve());
  /** 从内存快照与缓存重新归并提交（不发网络请求；live 增量帧与 bots 更新共用）。 */
  const reconcileRef = useRef<(opts?: { anyOnlineSucceeded?: boolean }) => void>(() => {});
  const mountedRef = useRef(true);
  /** 文档可见性：隐藏时暂停读取、live 订阅与定时，恢复时自动重连。 */
  const [docVisible, setDocVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );
  useEffect(() => {
    const onVisibility = (): void => setDocVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const syncFallbackFlag = useCallback(() => {
    if (!mountedRef.current) return;
    const online = sourcesRef.current.filter((s) => s.api.transportConnected);
    const anyFallback = online.some(
      (s) => liveModesRef.current.get(sourceKey(s)) === 'fallback',
    );
    setFallbackPollingActive((prev) => (prev === anyFallback ? prev : anyFallback));
  }, []);

  reconcileRef.current = ({ anyOnlineSucceeded = false } = {}) => {
    if (!mountedRef.current) return;
    const roundCacheKey = cacheKeyRef.current;
    const roundAwaitingSources = awaitingSourcesRef.current;
    const snapshots = getSnapshotsMap(roundCacheKey);
    const deletedScopeIds = getDeletedSet(roundCacheKey);
    const all = sourcesRef.current;
    const currentKind = kind;
    const translate = tRef.current;

    const cachedItemsForPartition: ScopeConversation[] = roundCacheKey
      ? (partitionCacheRef.current.cacheKey === roundCacheKey
          ? partitionCacheRef.current.items
          : hydrateCachedScopeConversations(
              readScopeConversationsCacheEntry(roundCacheKey, storageRef.current).items,
              currentKind,
              deletedScopeIds,
            ))
      : [];
    const cachedByAccount = new Map<string, ScopeConversation[]>();
    for (const item of cachedItemsForPartition) {
      const scopeId = item.scope.scope.scopeId;
      if (deletedScopeIds.has(scopeId) || isScopeDeleted(item.scope)) continue;
      if (currentKind && item.scope.scope.kind !== currentKind) continue;
      const acc = accountKeyOfIdentity(item.identity);
      const bucket = cachedByAccount.get(acc);
      if (bucket) bucket.push(item);
      else cachedByAccount.set(acc, [item]);
    }
    const fallbackBots: readonly ConversationBot[] =
      all.find((s) => (s.bots?.length ?? 0) > 0)?.bots ?? [];
    const presentAccounts = new Set(all.map(accountKey));
    const online = pageActive && docVisible ? all.filter((s) => s.api.transportConnected) : [];
    const onlineActiveByDevice = new Map<string, { truncated: boolean; activeIds: Set<string> }>();
    for (const s of online) {
      const sk = sourceKey(s);
      const dir = liveDirsRef.current.get(sk);
      if (dir && dir.sequence !== null) {
        const snap = snapshots.get(accountKey(s));
        if (dir.truncated && truncatedSyncedRef.current.has(sk) && snap) {
          onlineActiveByDevice.set(s.identity.targetDeviceId, {
            truncated: false,
            activeIds: new Set(snap.items.map((item) => item.scope.scope.scopeId)),
          });
        } else {
          onlineActiveByDevice.set(s.identity.targetDeviceId, {
            truncated: dir.truncated,
            activeIds: new Set(dir.entries.keys()),
          });
        }
      }
    }

    const pool: ScopeConversation[] = [];
    for (const s of all) {
      const acc = accountKey(s);
      const snap = snapshots.get(acc);
      const bots = s.bots ?? [];
      if (snap) {
        for (const item of snap.items) {
          const scopeId = item.scope.scope.scopeId;
          if (deletedScopeIds.has(scopeId) || isScopeDeleted(item.scope)) continue;
          if (currentKind && item.scope.scope.kind !== currentKind) continue;
          pool.push({
            ...item,
            api: s.api,
            identity: s.identity,
            title: conversationTitle(item.scope.scope, bots, translate),
          });
        }
      } else {
        const cachedAcc = cachedByAccount.get(acc);
        if (cachedAcc) {
          for (const item of cachedAcc) {
            pool.push({
              ...item,
              api: s.api,
              identity: s.identity,
              title: resolveCachedTitle(item, bots, translate),
            });
          }
        }
      }
    }
    if (
      roundCacheKey !== null &&
      (!pageActive || !docVisible || online.length === 0 || roundAwaitingSources || !anyOnlineSucceeded)
    ) {
      for (const [acc, list] of cachedByAccount) {
        if (presentAccounts.has(acc)) continue;
        for (const item of list) {
          const scopeId = item.scope.scope.scopeId;
          if (deletedScopeIds.has(scopeId) || isScopeDeleted(item.scope)) continue;
          const authOnline = item.scope.authorityDeviceId
            ? onlineActiveByDevice.get(item.scope.authorityDeviceId)
            : undefined;
          if (authOnline && !authOnline.truncated && !authOnline.activeIds.has(scopeId)) {
            continue;
          }
          pool.push({
            ...item,
            title: resolveCachedTitle(item, fallbackBots, translate),
          });
        }
      }
    }

    const finalItems = mergeItems(pool, deletedScopeIds);
    const allOnlineSettled =
      online.length > 0 && online.every((s) => settledSourcesRef.current.has(sourceKey(s)));

    if (roundCacheKey !== null) {
      const shouldPersist = anyOnlineSucceeded && (!roundAwaitingSources || finalItems.length > 0);
      if (shouldPersist) {
        partitionCacheRef.current = { cacheKey: roundCacheKey, items: finalItems };
        writeCachedScopeConversations(roundCacheKey, finalItems, storageRef.current);
      } else if (finalItems.length > 0) {
        partitionCacheRef.current = { cacheKey: roundCacheKey, items: finalItems };
      }
      const nextHydrated = finalItems.length > 0 || (allOnlineSettled && !roundAwaitingSources);
      setPartitionState((prev) => {
        const sameKey = prev.cacheKey === roundCacheKey;
        const hydrated = (sameKey && prev.hydrated) || nextHydrated;
        if (sameKey && prev.hydrated === hydrated && sameConversationList(prev.items, finalItems)) {
          return prev;
        }
        return { cacheKey: roundCacheKey, items: finalItems, hydrated };
      });
    } else {
      setPartitionState((prev) => {
        const sameKey = prev.cacheKey === roundCacheKey;
        const hydrated = (sameKey && prev.hydrated) || allOnlineSettled;
        if (sameKey && prev.hydrated === hydrated && sameConversationList(prev.items, finalItems)) {
          return prev;
        }
        return { cacheKey: roundCacheKey, items: finalItems, hydrated };
      });
    }

    let firstErr: string | null = null;
    for (const s of online) {
      const err = liveErrorsRef.current.get(sourceKey(s));
      if (err) {
        firstErr = err;
        break;
      }
    }
    setError(firstErr);
    if (allOnlineSettled) {
      setLoadedKey(resultKey);
      if (!flightRef.current) setLoading(false);
    }
  };

  /**
   * 单轮拉取读取体：
   * - mode='all'：显式 refresh() 调用，拉取全部在线来源（新 Host 经 ScopeInfo.summary 不拉 scopeHistory）；
   * - mode='fallback'：仅拉取处于 fallback 降级态的旧端在线来源，live 来源零 RPC。
   */
  readRoundRef.current = async (mode: 'all' | 'fallback') => {
    if (!mountedRef.current) return;
    const seq = ++seqRef.current;
    const roundCacheKey = cacheKeyRef.current;
    const roundAwaitingSources = awaitingSourcesRef.current;
    const stillValid = () =>
      mountedRef.current && seq === seqRef.current && roundCacheKey === cacheKeyRef.current;
    const snapshots = getSnapshotsMap(roundCacheKey);
    const deletedScopeIds = getDeletedSet(roundCacheKey);
    const all = sourcesRef.current;
    const currentKind = kind;
    const translate = tRef.current;
    const mergedPool: ScopeConversation[] = [];
    const errors: string[] = [];
    let onlineAttempted = false;
    let anyOnlineSucceeded = false;

    const purgeSnapshots = (idsToPurge: ReadonlySet<string>) => {
      if (idsToPurge.size === 0) return;
      for (const snap of snapshots.values()) {
        snap.items = snap.items.filter(
          (item) => !idsToPurge.has(item.scope.scope.scopeId) && !isScopeDeleted(item.scope),
        );
        for (const id of idsToPurge) {
          snap.history.delete(id);
        }
      }
    };

    const cachedItemsForPartition: ScopeConversation[] = roundCacheKey
      ? (partitionCacheRef.current.cacheKey === roundCacheKey
          ? partitionCacheRef.current.items
          : hydrateCachedScopeConversations(
              readScopeConversationsCacheEntry(roundCacheKey, storageRef.current).items,
              currentKind,
              deletedScopeIds,
            ))
      : [];
    const cachedByAccount = new Map<string, ScopeConversation[]>();
    for (const item of cachedItemsForPartition) {
      const scopeId = item.scope.scope.scopeId;
      if (deletedScopeIds.has(scopeId) || isScopeDeleted(item.scope)) continue;
      if (currentKind && item.scope.scope.kind !== currentKind) continue;
      const acc = accountKeyOfIdentity(item.identity);
      const bucket = cachedByAccount.get(acc);
      if (bucket) bucket.push(item);
      else cachedByAccount.set(acc, [item]);
    }
    const fallbackBots: readonly ConversationBot[] =
      all.find((s) => (s.bots?.length ?? 0) > 0)?.bots ?? [];
    const presentAccounts = new Set(all.map(accountKey));
    const online = pageActive && docVisible ? all.filter((s) => s.api.transportConnected) : [];
    const targetsToFetch =
      mode === 'all'
        ? online
        : online.filter((s) => liveModesRef.current.get(sourceKey(s)) === 'fallback');

    if (mode === 'fallback' && targetsToFetch.length === 0) {
      return;
    }

    const snapPool: ScopeConversation[] = [];
    for (const s of all) {
      const acc = accountKey(s);
      const snap = snapshots.get(acc);
      const bots = s.bots ?? [];
      if (snap) {
        for (const item of snap.items) {
          const scopeId = item.scope.scope.scopeId;
          if (deletedScopeIds.has(scopeId) || isScopeDeleted(item.scope)) continue;
          if (currentKind && item.scope.scope.kind !== currentKind) continue;
          snapPool.push({
            ...item,
            title: conversationTitle(item.scope.scope, bots, translate),
          });
        }
      } else {
        const cachedAcc = cachedByAccount.get(acc);
        if (cachedAcc) {
          for (const item of cachedAcc) {
            snapPool.push({
              ...item,
              api: s.api,
              identity: s.identity,
              title: resolveCachedTitle(item, bots, translate),
            });
          }
        }
      }
    }
    if (
      roundCacheKey !== null &&
      (!pageActive || !docVisible || online.length === 0 || roundAwaitingSources)
    ) {
      for (const [acc, list] of cachedByAccount) {
        if (presentAccounts.has(acc)) continue;
        for (const item of list) {
          snapPool.push({
            ...item,
            title: resolveCachedTitle(item, fallbackBots, translate),
          });
        }
      }
    }

    const commitItems = (
      nextItems: ScopeConversation[],
      nextHydratedFlag: boolean,
    ): void => {
      setPartitionState((prev) => {
        const sameKey = prev.cacheKey === roundCacheKey;
        const hydrated = (sameKey && prev.hydrated) || nextHydratedFlag;
        if (sameKey && prev.hydrated === hydrated && sameConversationList(prev.items, nextItems)) {
          return prev;
        }
        return {
          cacheKey: roundCacheKey,
          items: nextItems,
          hydrated,
        };
      });
    };

    if (pageActive && docVisible) {
      if (online.length === 0) {
        mergedPool.push(...snapPool);
      } else {
        onlineAttempted = true;
        if (mode === 'all') setLoading(true);
        const roundRemovedIds = new Set<string>();
        const onlineAuthorityMap = new Map<
          string,
          { source: ScopeConversationSource; activeIds: Set<string> }
        >();
        const fetchSet = new Set(targetsToFetch.map(sourceKey));
        for (const source of online) {
          const sk = sourceKey(source);
          const label = source.label ?? source.identity.targetDeviceId;
          const acc = accountKey(source);
          const prev = snapshots.get(acc);
          const cachedAcc = cachedByAccount.get(acc);
          if (!fetchSet.has(sk)) {
            // Live-managed source: reuse its in-memory live snapshot with zero RPC.
            const liveItems = prev?.items ?? cachedAcc ?? [];
            const activeIds = new Set<string>();
            const bots = source.bots ?? [];
            for (const item of liveItems) {
              const scopeId = item.scope.scope.scopeId;
              if (deletedScopeIds.has(scopeId) || isScopeDeleted(item.scope)) continue;
              if (currentKind && item.scope.scope.kind !== currentKind) continue;
              activeIds.add(scopeId);
              mergedPool.push({
                ...item,
                api: source.api,
                identity: source.identity,
                title: conversationTitle(item.scope.scope, bots, translate),
              });
            }
            const dir = liveDirsRef.current.get(sk);
            if (!dir || !dir.truncated) {
              onlineAuthorityMap.set(source.identity.targetDeviceId, { source, activeIds });
            }
            const liveErr = liveErrorsRef.current.get(sk);
            if (liveErr) errors.push(liveErr);
            else if (liveModesRef.current.get(sk) === 'live') anyOnlineSucceeded = true;
            continue;
          }
          let prevHistory = prev?.history;
          if (!prevHistory && cachedAcc && cachedAcc.length > 0) {
            prevHistory = new Map<string, { preview: string; at: string | null }>();
            for (const item of cachedAcc) {
              if (item.lastActivityAt !== undefined || item.lastPreview) {
                prevHistory.set(item.scope.scope.scopeId, {
                  preview: item.lastPreview,
                  at: item.lastActivityAt ?? null,
                });
              }
            }
          }
          try {
            const snap = await loadSource(
              source,
              currentKind,
              prevHistory,
              deletedScopeIds,
              stillValid,
            );
            if (!stillValid()) return;
            anyOnlineSucceeded = true;
            settledSourcesRef.current.add(sk);
            liveErrorsRef.current.set(sk, snap.error ? label + ': ' + snap.error : null);
            for (const deletedId of snap.deletedScopeIds) {
              deletedScopeIds.add(deletedId);
              roundRemovedIds.add(deletedId);
            }
            const activeIds = new Set(snap.scopes.map((s) => s.scope.scopeId));
            onlineAuthorityMap.set(source.identity.targetDeviceId, { source, activeIds });
            const prevItemsForDiff = prev?.items ?? cachedAcc;
            if (prevItemsForDiff) {
              for (const prevItem of prevItemsForDiff) {
                if (currentKind && prevItem.scope.scope.kind !== currentKind) continue;
                const prevId = prevItem.scope.scope.scopeId;
                if (!activeIds.has(prevId)) {
                  roundRemovedIds.add(prevId);
                  if (
                    prevItem.scope.isAuthority ||
                    prevItem.scope.authorityDeviceId === source.identity.targetDeviceId
                  ) {
                    deletedScopeIds.add(prevId);
                  }
                }
              }
            }
            const produced = buildItems(source, snap, translate);
            snapshots.set(acc, { items: produced, history: snap.history });
            mergedPool.push(...produced);
            if (snap.error) errors.push(label + ': ' + snap.error);
          } catch (e) {
            if (!stillValid()) return;
            const msg = errText(e);
            if (msg === 'stale') return;
            settledSourcesRef.current.add(sk);
            const bots = source.bots ?? [];
            const fallbackItems = prev?.items ?? cachedAcc;
            if (fallbackItems) {
              for (const item of fallbackItems) {
                const scopeId = item.scope.scope.scopeId;
                if (deletedScopeIds.has(scopeId) || isScopeDeleted(item.scope)) continue;
                if (currentKind && item.scope.scope.kind !== currentKind) continue;
                mergedPool.push({
                  ...item,
                  api: source.api,
                  identity: source.identity,
                  title: prev
                    ? conversationTitle(item.scope.scope, bots, translate)
                    : resolveCachedTitle(item, bots, translate),
                });
              }
            }
            if (!isPeerOfflineError(e)) {
              const errStr = label + ': ' + msg;
              liveErrorsRef.current.set(sk, errStr);
              errors.push(errStr);
            }
          }
        }
        // 滞后副本孤儿核实：在线权威节点已不含某群时单点核实 getScopeState，确认墓碑即压制。
        const probedOrphans = new Set<string>();
        for (const item of mergedPool) {
          const scopeId = item.scope.scope.scopeId;
          const authDeviceId = item.scope.authorityDeviceId;
          if (
            item.scope.isAuthority ||
            !authDeviceId ||
            deletedScopeIds.has(scopeId) ||
            probedOrphans.has(scopeId)
          ) {
            continue;
          }
          const authOnline = onlineAuthorityMap.get(authDeviceId);
          if (!authOnline || authOnline.activeIds.has(scopeId)) continue;
          probedOrphans.add(scopeId);
          try {
            const authLatest: ScopeInfo = await authOnline.source.api.call(
              authOnline.source.identity,
              'getScopeState',
              { scopeId },
            );
            if (!stillValid()) return;
            if (isScopeDeleted(authLatest)) {
              deletedScopeIds.add(scopeId);
              roundRemovedIds.add(scopeId);
            }
          } catch (checkErr) {
            if (!stillValid()) return;
            if ((checkErr as { code?: unknown })?.code === 'SCOPE_DELETED') {
              deletedScopeIds.add(scopeId);
              roundRemovedIds.add(scopeId);
            }
          }
        }
        purgeSnapshots(deletedScopeIds);
        for (const s of all) {
          if (s.api.transportConnected) continue;
          const acc = accountKey(s);
          const bots = s.bots ?? [];
          const cached = snapshots.get(acc);
          if (cached) {
            cached.items = cached.items.filter(
              (item) =>
                !deletedScopeIds.has(item.scope.scope.scopeId) &&
                !roundRemovedIds.has(item.scope.scope.scopeId) &&
                !isScopeDeleted(item.scope),
            );
            for (const item of cached.items) {
              if (currentKind && item.scope.scope.kind !== currentKind) continue;
              mergedPool.push({
                ...item,
                title: conversationTitle(item.scope.scope, bots, translate),
              });
            }
          } else {
            const persisted = cachedByAccount.get(acc);
            if (persisted) {
              for (const item of persisted) {
                const scopeId = item.scope.scope.scopeId;
                if (
                  deletedScopeIds.has(scopeId) ||
                  roundRemovedIds.has(scopeId) ||
                  isScopeDeleted(item.scope)
                ) {
                  continue;
                }
                if (currentKind && item.scope.scope.kind !== currentKind) continue;
                mergedPool.push({
                  ...item,
                  api: s.api,
                  identity: s.identity,
                  title: resolveCachedTitle(item, bots, translate),
                });
              }
            }
          }
        }
        if (roundCacheKey !== null && (roundAwaitingSources || !anyOnlineSucceeded)) {
          for (const [acc, list] of cachedByAccount) {
            if (presentAccounts.has(acc)) continue;
            for (const item of list) {
              const scopeId = item.scope.scope.scopeId;
              if (
                deletedScopeIds.has(scopeId) ||
                roundRemovedIds.has(scopeId) ||
                isScopeDeleted(item.scope)
              ) {
                continue;
              }
              const authOnline = item.scope.authorityDeviceId
                ? onlineAuthorityMap.get(item.scope.authorityDeviceId)
                : undefined;
              if (authOnline && !authOnline.activeIds.has(scopeId)) {
                continue;
              }
              mergedPool.push({
                ...item,
                title: resolveCachedTitle(item, fallbackBots, translate),
              });
            }
          }
        }
      }
    }
    if (!stillValid()) return;
    const finalItems = mergeItems(
      onlineAttempted || mergedPool.length > 0 ? mergedPool : snapPool,
      deletedScopeIds,
    );

    if (roundCacheKey !== null) {
      const shouldPersist = anyOnlineSucceeded && (!roundAwaitingSources || finalItems.length > 0);
      if (shouldPersist) {
        partitionCacheRef.current = { cacheKey: roundCacheKey, items: finalItems };
        writeCachedScopeConversations(roundCacheKey, finalItems, storageRef.current);
      } else if (finalItems.length > 0) {
        partitionCacheRef.current = { cacheKey: roundCacheKey, items: finalItems };
      }
      const nextHydrated = finalItems.length > 0 || (onlineAttempted && !roundAwaitingSources);
      commitItems(finalItems, nextHydrated);
    } else {
      commitItems(finalItems, onlineAttempted);
    }

    setError(errors.length > 0 ? errors[0] : null);
    if (onlineAttempted && online.every((s) => settledSourcesRef.current.has(sourceKey(s)))) {
      setLoadedKey(resultKey);
    }
  };

  /**
   * 单一读取通道：任意时刻至多一条串行刷新链（flight）。
   * force=true 强制读全量在线来源（显式 refresh()）；force=false 仅读 fallback 旧端来源。
   */
  const load = useCallback((force: boolean): Promise<void> => {
    if (!mountedRef.current) return Promise.resolve();
    const requestedMode: 'all' | 'fallback' = force ? 'all' : 'fallback';
    const current = flightRef.current;
    if (current) {
      if (force) {
        seqRef.current += 1;
        pendingModeRef.current = 'all';
      } else if (pendingModeRef.current === null) {
        pendingModeRef.current = 'fallback';
      }
      return current;
    }
    pendingModeRef.current = requestedMode;
    const flight = (async () => {
      try {
        while (pendingModeRef.current !== null && mountedRef.current) {
          const nextMode = pendingModeRef.current;
          pendingModeRef.current = null;
          await readRoundRef.current(nextMode);
        }
      } finally {
        flightRef.current = null;
        if (mountedRef.current) setLoading(false);
      }
    })();
    flightRef.current = flight;
    return flight;
  }, []);

  const refresh = useCallback((): Promise<void> => load(true), [load]);

  const markDeleted = useCallback(
    (scopeId: string): void => {
      if (!scopeId) return;
      const activeCacheKey = cacheKeyRef.current;
      getDeletedSet(activeCacheKey).add(scopeId);
      const snapshots = getSnapshotsMap(activeCacheKey);
      for (const snap of snapshots.values()) {
        snap.items = snap.items.filter((item) => item.scope.scope.scopeId !== scopeId);
        snap.history.delete(scopeId);
      }
      for (const dir of liveDirsRef.current.values()) {
        dir.entries.delete(scopeId);
        dir.deletedScopeIds.add(scopeId);
      }
      if (partitionCacheRef.current.cacheKey === activeCacheKey) {
        partitionCacheRef.current = {
          cacheKey: activeCacheKey,
          items: partitionCacheRef.current.items.filter(
            (item) => item.scope.scope.scopeId !== scopeId,
          ),
        };
      }
      if (activeCacheKey !== null) {
        removeCachedScopeConversation(activeCacheKey, scopeId, storageRef.current);
      }
      if (mountedRef.current) {
        setPartitionState((prev) => ({
          ...prev,
          items: prev.items.filter((item) => item.scope.scope.scopeId !== scopeId),
        }));
      }
    },
    [getDeletedSet, getSnapshotsMap],
  );

  // 主实时路径：为每台在线 Host 建立按 kind 过滤的 scope-directory-v1 live 订阅；
  // 隐藏/失活立即停流；新端零 5s 轮询与零每群 scopeHistory；旧端自动转入单源 fallback 降级。
  useEffect(() => {
    liveModesRef.current.clear();
    liveDirsRef.current.clear();
    liveErrorsRef.current.clear();
    settledSourcesRef.current.clear();
    truncatedSyncedRef.current.clear();
    setFallbackPollingActive(false);

    if (!pageActive || !docVisible) {
      setLoading(false);
      reconcileRef.current({ anyOnlineSucceeded: false });
      return;
    }

    const online = sourcesRef.current.filter((s) => s.api.transportConnected);
    if (online.length === 0) {
      setLoading(false);
      reconcileRef.current({ anyOnlineSucceeded: false });
      return;
    }

    let disposed = false;
    const cleanups: Array<() => void> = [];
    const target: LiveTarget = kind ? { kind: 'scopes', scopeKind: kind } : { kind: 'scopes' };
    const activeCacheKey = cacheKeyRef.current;
    const snapshots = getSnapshotsMap(activeCacheKey);
    const deletedScopeIds = getDeletedSet(activeCacheKey);

    setLoading(true);
    reconcileRef.current({ anyOnlineSucceeded: false });

    const purgeAllSnapshots = (idsToPurge: ReadonlySet<string>) => {
      if (idsToPurge.size === 0) return;
      for (const snap of snapshots.values()) {
        snap.items = snap.items.filter(
          (item) => !idsToPurge.has(item.scope.scope.scopeId) && !isScopeDeleted(item.scope),
        );
        for (const id of idsToPurge) snap.history.delete(id);
      }
    };

    const probeOrphansAgainstAuthority = (
      authSource: ScopeConversationSource,
      authActiveIds: ReadonlySet<string>,
    ) => {
      const authDeviceId = authSource.identity.targetDeviceId;
      for (const snap of snapshots.values()) {
        for (const item of snap.items) {
          const sid = item.scope.scope.scopeId;
          if (
            item.scope.isAuthority ||
            item.scope.authorityDeviceId !== authDeviceId ||
            deletedScopeIds.has(sid) ||
            authActiveIds.has(sid)
          ) {
            continue;
          }
          const probeKey = `${activeCacheKey ?? ''}|${authDeviceId}|${sid}`;
          if (probedOrphansRef.current.has(probeKey)) continue;
          probedOrphansRef.current.add(probeKey);
          void authSource.api
            .call(authSource.identity, 'getScopeState', { scopeId: sid })
            .then((latest) => {
              if (disposed || !mountedRef.current || cacheKeyRef.current !== activeCacheKey) return;
              if (isScopeDeleted(latest)) {
                deletedScopeIds.add(sid);
                purgeAllSnapshots(new Set([sid]));
                reconcileRef.current({ anyOnlineSucceeded: true });
              }
            })
            .catch((checkErr) => {
              if (disposed || !mountedRef.current || cacheKeyRef.current !== activeCacheKey) return;
              if ((checkErr as { code?: unknown })?.code === 'SCOPE_DELETED') {
                deletedScopeIds.add(sid);
                purgeAllSnapshots(new Set([sid]));
                reconcileRef.current({ anyOnlineSucceeded: true });
              }
            });
        }
      }
    };

    for (const source of online) {
      const sk = sourceKey(source);
      const acc = accountKey(source);
      const deviceId = source.identity.targetDeviceId;
      const label = source.label ?? deviceId;
      liveModesRef.current.set(sk, 'connecting');
      liveDirsRef.current.set(sk, createSourceDirectoryState(deviceId));
      liveErrorsRef.current.set(sk, null);

      let handle: ObservationHandle | null = null;
      let reconnectTimer: number | null = null;
      let backoffMs = LIVE_RECONNECT_INITIAL_MS;
      let sourceDisposed = false;
      let catchUpState: TruncatedCatchUpState = createTruncatedCatchUpState();
      let catchUpRetryTimer: number | null = null;
      let catchUpGen = 0;

      const closeHandle = () => {
        const current = handle;
        handle = null;
        if (current) void current.close().catch(() => {});
      };

      const clearReconnect = () => {
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
      };

      const clearCatchUpRetry = () => {
        if (catchUpRetryTimer !== null) {
          window.clearTimeout(catchUpRetryTimer);
          catchUpRetryTimer = null;
        }
      };

      const resetCatchUp = () => {
        catchUpGen += 1;
        clearCatchUpRetry();
        catchUpState = resetTruncatedCatchUpState();
        truncatedSyncedRef.current.delete(sk);
      };

      const scheduleReconnect = () => {
        if (disposed || sourceDisposed || !mountedRef.current || !source.api.transportConnected) return;
        if (reconnectTimer !== null) return;
        const delayMs = backoffMs;
        backoffMs = Math.min(backoffMs * 2, LIVE_RECONNECT_MAX_MS);
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          if (!disposed && !sourceDisposed && mountedRef.current && source.api.transportConnected) {
            openWatch();
          }
        }, delayMs);
      };

      const handleFailure = (err: unknown) => {
        if (disposed || sourceDisposed || !mountedRef.current) return;
        closeHandle();
        resetCatchUp();
        if (isScopeLiveRevokedError(err)) {
          liveModesRef.current.set(sk, 'revoked');
          liveErrorsRef.current.set(sk, label + ': ' + errText(err));
          settledSourcesRef.current.add(sk);
          syncFallbackFlag();
          reconcileRef.current({ anyOnlineSucceeded: false });
          return;
        }
        if (isScopeDirectoryUnsupportedError(err)) {
          liveModesRef.current.set(sk, 'fallback');
          liveErrorsRef.current.set(sk, null);
          syncFallbackFlag();
          void load(false);
          return;
        }
        if (!isPeerOfflineError(err)) {
          liveErrorsRef.current.set(sk, label + ': ' + errText(err));
        }
        settledSourcesRef.current.add(sk);
        reconcileRef.current({ anyOnlineSucceeded: false });
        scheduleReconnect();
      };

      const executeTruncatedCatchUp = (fetchVersion: number, gen: number) => {
        const latestSource =
          sourcesRef.current.find((candidate) => sourceKey(candidate) === sk) ?? source;
        const stillValid = () =>
          !disposed &&
          !sourceDisposed &&
          gen === catchUpGen &&
          mountedRef.current &&
          cacheKeyRef.current === activeCacheKey &&
          liveModesRef.current.get(sk) === 'live';
        if (!stillValid()) return;
        const prevHistory = snapshots.get(acc)?.history;
        void loadSource(
          latestSource,
          kind,
          prevHistory,
          deletedScopeIds,
          stillValid,
          TRUNCATED_PAGE_LIMIT,
        )
          .then((snap) => {
            if (!stillValid()) return;
            const stillTruncated = Boolean(liveDirsRef.current.get(sk)?.truncated);
            const settled = onTruncatedCatchUpFinished(catchUpState, {
              fetchedVersion: fetchVersion,
              ok: true,
              stillTruncated,
              initialRetryMs: LIVE_RECONNECT_INITIAL_MS,
              maxRetryMs: LIVE_RECONNECT_MAX_MS,
            });
            catchUpState = settled.state;
            if (settled.action === 'refetch') {
              executeTruncatedCatchUp(settled.fetchVersion, gen);
              return;
            }
            if (!settled.applyItems) return;
            for (const deletedId of snap.deletedScopeIds) deletedScopeIds.add(deletedId);
            purgeAllSnapshots(deletedScopeIds);
            const currentSource =
              sourcesRef.current.find((candidate) => sourceKey(candidate) === sk) ?? latestSource;
            const produced = buildItems(currentSource, snap, tRef.current);
            snapshots.set(acc, { items: produced, history: snap.history });
            truncatedSyncedRef.current.add(sk);
            liveErrorsRef.current.set(
              sk,
              snap.error ? `${currentSource.label ?? deviceId}: ${snap.error}` : null,
            );
            probeOrphansAgainstAuthority(
              currentSource,
              new Set(produced.map((item) => item.scope.scope.scopeId)),
            );
            reconcileRef.current({ anyOnlineSucceeded: true });
          })
          .catch((err) => {
            if (!stillValid()) return;
            if (isScopeLiveRevokedError(err)) {
              handleFailure(err);
              return;
            }
            const stillTruncated = Boolean(liveDirsRef.current.get(sk)?.truncated);
            const settled = onTruncatedCatchUpFinished(catchUpState, {
              fetchedVersion: fetchVersion,
              ok: false,
              stillTruncated,
              initialRetryMs: LIVE_RECONNECT_INITIAL_MS,
              maxRetryMs: LIVE_RECONNECT_MAX_MS,
            });
            catchUpState = settled.state;
            if (settled.action === 'retry') {
              clearCatchUpRetry();
              catchUpRetryTimer = window.setTimeout(() => {
                catchUpRetryTimer = null;
                if (!stillValid() || !liveDirsRef.current.get(sk)?.truncated) return;
                const retry = onTruncatedCatchUpRetryStart(catchUpState);
                catchUpState = retry.state;
                if (retry.startFetch) executeTruncatedCatchUp(retry.fetchVersion, gen);
              }, settled.retryDelayMs);
            }
          });
      };

      const markTruncatedDirty = () => {
        clearCatchUpRetry();
        truncatedSyncedRef.current.delete(sk);
        const next = onTruncatedSourceDirty(catchUpState);
        catchUpState = next.state;
        if (next.startFetch) {
          executeTruncatedCatchUp(next.fetchVersion, catchUpGen);
        }
      };

      const openWatch = () => {
        if (disposed || sourceDisposed || !mountedRef.current || !source.api.transportConnected) return;
        closeHandle();
        resetCatchUp();
        liveModesRef.current.set(sk, 'connecting');
        const onEvent = (ev: DesktopObservationEvent) => {
          if (disposed || sourceDisposed || !mountedRef.current || cacheKeyRef.current !== activeCacheKey) {
            return;
          }
          if ('error' in ev) {
            handleFailure(ev.error);
            return;
          }
          const frame = ev.frame;
          if (frame.type === 'end') {
            closeHandle();
            resetCatchUp();
            if (frame.reason === 'retired') {
              settledSourcesRef.current.add(sk);
              reconcileRef.current({ anyOnlineSucceeded: false });
              return;
            }
            scheduleReconnect();
            return;
          }
          if (frame.type === 'scope-snapshot') {
            backoffMs = LIVE_RECONNECT_INITIAL_MS;
            const prevDir = liveDirsRef.current.get(sk) ?? createSourceDirectoryState(deviceId);
            const applied = applyScopeDirectorySnapshot(prevDir, frame);
            if (!applied.ok) {
              closeHandle();
              scheduleReconnect();
              return;
            }
            liveDirsRef.current.set(sk, applied.next);
            liveModesRef.current.set(sk, 'live');
            liveErrorsRef.current.set(sk, null);
            settledSourcesRef.current.add(sk);
            syncFallbackFlag();
            for (const sid of applied.next.deletedScopeIds) deletedScopeIds.add(sid);
            purgeAllSnapshots(deletedScopeIds);
            const latestSource =
              sourcesRef.current.find((candidate) => sourceKey(candidate) === sk) ?? source;
            if (applied.next.truncated) {
              snapshots.set(
                acc,
                buildSnapshotFromTruncatedOverlay(
                  latestSource,
                  snapshots.get(acc),
                  frame,
                  kind,
                  deletedScopeIds,
                  tRef.current,
                ),
              );
              reconcileRef.current({ anyOnlineSucceeded: true });
              markTruncatedDirty();
            } else {
              resetCatchUp();
              snapshots.set(
                acc,
                buildSnapshotFromDirectory(latestSource, applied.next, kind, deletedScopeIds, tRef.current),
              );
              probeOrphansAgainstAuthority(latestSource, new Set(applied.next.entries.keys()));
              reconcileRef.current({ anyOnlineSucceeded: true });
            }
            return;
          }
          if (frame.type === 'scope-update') {
            const prevDir = liveDirsRef.current.get(sk);
            if (!prevDir) {
              closeHandle();
              scheduleReconnect();
              return;
            }
            const applied = applyScopeDirectoryUpdate(prevDir, frame);
            if (!applied.ok) {
              closeHandle();
              scheduleReconnect();
              return;
            }
            liveDirsRef.current.set(sk, applied.next);
            if (applied.addedDeletedIds.length > 0) {
              for (const sid of applied.addedDeletedIds) deletedScopeIds.add(sid);
              purgeAllSnapshots(deletedScopeIds);
            }
            const latestSource =
              sourcesRef.current.find((candidate) => sourceKey(candidate) === sk) ?? source;
            if (applied.next.truncated) {
              // 截断来源保留已有完整目录并原地叠加前 200 变更/墓碑，再单飞合并补读分页 summary。
              snapshots.set(
                acc,
                buildSnapshotFromTruncatedOverlay(
                  latestSource,
                  snapshots.get(acc),
                  frame,
                  kind,
                  deletedScopeIds,
                  tRef.current,
                ),
              );
              reconcileRef.current({ anyOnlineSucceeded: true });
              markTruncatedDirty();
            } else {
              resetCatchUp();
              snapshots.set(
                acc,
                buildSnapshotFromDirectory(latestSource, applied.next, kind, deletedScopeIds, tRef.current),
              );
              if (prevDir.truncated) {
                probeOrphansAgainstAuthority(latestSource, new Set(applied.next.entries.keys()));
              }
              reconcileRef.current({ anyOnlineSucceeded: true });
            }
          }
        };

        try {
          handle = source.api.observe(source.identity, target, onEvent);
        } catch (err) {
          handleFailure(err);
          return;
        }
        const currentHandle = handle;
        void currentHandle.ready.catch((err) => {
          if (handle === currentHandle) handleFailure(err);
        });
      };

      openWatch();
      cleanups.push(() => {
        sourceDisposed = true;
        clearReconnect();
        clearCatchUpRetry();
        closeHandle();
      });
    }

    return () => {
      disposed = true;
      for (const cleanup of cleanups) cleanup();
    };
  }, [
    pageActive,
    docVisible,
    liveTargetsKey,
    kind,
    cacheKey,
    resultKey,
    awaitingSources,
    getDeletedSet,
    getSnapshotsMap,
    load,
    syncFallbackFlag,
  ]);

  // bots 目录更新时仅重算标题，不重连 live 流也不发网络请求。
  useEffect(() => {
    reconcileRef.current({ anyOnlineSucceeded: false });
  }, [botsKey]);

  // 仅存在旧端 fallback 来源时才启用 5s 降级轮询；所有在线来源均走 live 时零定时器。
  useEffect(() => {
    if (!pageActive || !docVisible || !fallbackPollingActive) return;
    const timer = window.setInterval(() => { void load(false); }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [load, pageActive, docVisible, fallbackPollingActive, liveTargetsKey, kind, cacheKey]);

  // 卸载时作废旧响应；在途链经 mountedRef/while 条件自然终止，不再续网络。
  useEffect(() => () => { seqRef.current += 1; }, []);

  const loaded = loadedKey === resultKey;
  const hasHydrated =
    cacheKey !== null
      ? activePartitionState.hydrated || (loaded && partitionState.cacheKey === cacheKey)
      : loaded || activePartitionState.items.length > 0;

  return {
    items: activePartitionState.items,
    loading,
    loaded,
    hasHydrated,
    hasInitialData: hasHydrated,
    error,
    refresh,
    markDeleted,
  };
}
