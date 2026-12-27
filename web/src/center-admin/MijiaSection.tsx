import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { useText } from '../ui';
import { CaChips, CaConfirmDialog, CaNotice } from './primitives';
import { ConnectorError, SectionHead, useConnector } from './connectorShared';
import type { CenterApi } from './transport';
import type {
  MijiaDevice,
  MijiaHome,
  MijiaSelection,
  MijiaStatus,
  MijiaUnavailableReason,
} from './types';

type TranslateFn = (zh: string, en: string) => string;
type DeviceFilter = 'all' | 'selected' | 'shared' | 'split';
type MijiaDeviceExt = MijiaDevice & { readOnly?: boolean; readOnlyReason?: string; controllable?: boolean };

const MAX_SELECTED = 256;
const SEP = '\u0000';
const pairKey = (homeId: string, id: string) => `${homeId}${SEP}${id}`;
const splitKey = (key: string): [string, string] => {
  const i = key.indexOf(SEP);
  return i < 0 ? ['', key] : [key.slice(0, i), key.slice(i + 1)];
};

function readSelections(data: MijiaStatus): MijiaSelection[] {
  if (Array.isArray(data.selections)) {
    const map = new Map<string, Set<string>>();
    for (const s of data.selections) {
      if (!s?.homeId || !Array.isArray(s.deviceIds)) continue;
      const ids = s.deviceIds.filter(Boolean);
      if (!ids.length) continue;
      const set = map.get(s.homeId) ?? new Set<string>();
      for (const id of ids) set.add(id);
      map.set(s.homeId, set);
    }
    return Array.from(map, ([homeId, set]) => ({ homeId, deviceIds: Array.from(set) }));
  }
  if (data.homeId && data.deviceIds?.length) {
    return [{ homeId: data.homeId, deviceIds: Array.from(new Set(data.deviceIds.filter(Boolean))) }];
  }
  return [];
}

function toKeySet(selections: readonly MijiaSelection[]): Set<string> {
  const out = new Set<string>();
  for (const s of selections) for (const id of s.deviceIds) out.add(pairKey(s.homeId, id));
  return out;
}

function serializeSelections(keys: ReadonlySet<string>, homeOrder: readonly string[]): MijiaSelection[] {
  const map = new Map<string, string[]>();
  for (const key of keys) {
    const [homeId, id] = splitKey(key);
    if (!homeId || !id) continue;
    const list = map.get(homeId) ?? [];
    list.push(id);
    map.set(homeId, list);
  }
  const rank = new Map<string, number>(homeOrder.map((id, i): [string, number] => [id, i]));
  return Array.from(map.entries())
    .sort(([a], [b]) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9) || a.localeCompare(b))
    .map(([homeId, deviceIds]) => ({ homeId, deviceIds }));
}

function sameSets(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const k of a) if (!b.has(k)) return false;
  return true;
}

function unavailableReasonOf(data: MijiaStatus): MijiaUnavailableReason {
  if (
    data.reason === 'installing' ||
    data.reason === 'not_installed' ||
    data.reason === 'start_failed' ||
    data.reason === 'service_unavailable'
  ) return data.reason;
  if (data.installed === false) return 'not_installed';
  return data.linked ? 'service_unavailable' : 'not_installed';
}

function homeLabel(home: MijiaHome | undefined, homeId: string, t: TranslateFn): string {
  if (homeId === 'shared' && (!home?.name || home.name === 'Shared devices')) {
    return t('他人共享设备', 'Shared devices');
  }
  return home?.name || homeId;
}

const isShared = (d: MijiaDeviceExt, h: MijiaHome | undefined) => Boolean(d.shared || h?.shared || d.homeId === 'shared');
const isSplit = (d: MijiaDeviceExt) =>
  d.topology === 'channel' || d.topology === 'parent' || Boolean(d.parentId) || typeof d.channelSiid === 'number' || /\.s\d+$/i.test(d.id);
const isReadOnly = (d: MijiaDeviceExt) => Boolean(d.readOnly || d.controllable === false);

function reasonHint(d: MijiaDeviceExt, h: MijiaHome | undefined, dup: boolean, t: TranslateFn): string {
  if (dup) return t('同家庭内设备标识重复，已禁止勾选。', 'Duplicate device ID in this home; selection disabled.');
  if (h?.selectable === false) return t('所属家庭不支持独立设备授权。', 'This home does not support individual device grants.');
  const code: string | undefined = d.reason ?? d.readOnlyReason;
  switch (code) {
    case 'multi_channel_parent':
      return t('分路物理主机，不可整机控制；请单独勾选具体分路。', 'Physical parent of split channels; select individual channels instead.');
    case 'unmapped_channel':
      return t('分路通道映射未证实，为防误控其他通道已禁止勾选。', 'Unverified split channel mapping; disabled to prevent controlling another channel.');
    case 'unsupported_virtual':
      return t('群组、场景或虚拟设备，不支持独立授权。', 'Group, scene, or virtual device; cannot be granted individually.');
    case 'duplicate_device_id':
      return t('设备标识在多处重复，为防跨家庭误控已禁止勾选。', 'Duplicate device ID across homes; disabled to prevent ambiguous control.');
    case 'multi_channel_ambiguous':
      return t('未拆分的多路开关/插座，为防误控仅支持只读。', 'Unsplit multi-channel switch/plug; read-only to prevent mis-control.');
    case 'no_writable_controls':
      return t('无可安全控制的写属性，仅支持读取状态。', 'No safely controllable properties; read-only.');
    default:
      if (d.selectable === false) return t('当前不可安全授权控制。', 'Cannot be safely authorized.');
      if (isReadOnly(d)) return t('仅支持查询状态，不会下发控制。', 'Read-only: status queries only.');
      return '';
  }
}

function formatCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}

function MijiaDevices({
  data,
  savedSelections,
  busy,
  onSave,
}: {
  data: MijiaStatus;
  savedSelections: MijiaSelection[];
  busy: boolean;
  onSave: (selections: MijiaSelection[], multiHome: boolean) => void;
}) {
  const t = useText();
  const baseId = useId();
  const multiHome = Array.isArray(data.selections);
  const devices: readonly MijiaDeviceExt[] = data.devices;

  const { homes, homeMap, homeOrder, dupKeys, selectableKeys } = useMemo(() => {
    const map = new Map<string, MijiaHome>();
    const list: MijiaHome[] = [];
    for (const h of data.homes) {
      if (h?.id && !map.has(h.id)) {
        map.set(h.id, h);
        list.push(h);
      }
    }
    const addFallback = (homeId: string) => {
      if (!homeId || map.has(homeId)) return;
      const fallback: MijiaHome = { id: homeId, name: '', selectable: false, ...(homeId === 'shared' ? { shared: true } : {}) };
      map.set(homeId, fallback);
      list.push(fallback);
    };
    for (const d of devices) addFallback(d.homeId);
    for (const s of savedSelections) addFallback(s.homeId);

    const counts = new Map<string, number>();
    for (const d of devices) counts.set(pairKey(d.homeId, d.id), (counts.get(pairKey(d.homeId, d.id)) ?? 0) + 1);
    const dups = new Set(Array.from(counts).filter(([, n]) => n > 1).map(([k]) => k));
    const sel = new Set<string>();
    for (const d of devices) {
      const k = pairKey(d.homeId, d.id);
      if (!dups.has(k) && d.selectable !== false && map.get(d.homeId)?.selectable !== false) sel.add(k);
    }
    return { homes: list, homeMap: map, homeOrder: list.map(h => h.id), dupKeys: dups, selectableKeys: sel };
  }, [data.homes, devices, savedSelections]);

  const savedKeys = useMemo(() => toKeySet(savedSelections), [savedSelections]);
  const [draft, setDraft] = useState<Set<string>>(() => new Set(savedKeys));
  const [homeFilter, setHomeFilter] = useState('all');
  const [filter, setFilter] = useState<DeviceFilter>('all');
  const [search, setSearch] = useState('');

  const activeHome = homeFilter !== 'all' && homeMap.has(homeFilter) ? homeFilter : 'all';
  const draftSelections = useMemo(() => serializeSelections(draft, homeOrder), [draft, homeOrder]);
  const dirty = !sameSets(draft, savedKeys);
  const staleKeys = useMemo(() => Array.from(draft).filter(k => !selectableKeys.has(k)), [draft, selectableKeys]);
  const legacyBlocked = !multiHome && draftSelections.length > 1;
  const atLimit = draft.size >= MAX_SELECTED;

  const scoped = useMemo(
    () => (activeHome === 'all' ? devices : devices.filter(d => d.homeId === activeHome)),
    [devices, activeHome],
  );
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return scoped.filter(d => {
      const h = homeMap.get(d.homeId);
      const k = pairKey(d.homeId, d.id);
      if (filter === 'selected' && !draft.has(k)) return false;
      if (filter === 'shared' && !isShared(d, h)) return false;
      if (filter === 'split' && !isSplit(d) && selectableKeys.has(k) && !isReadOnly(d)) return false;
      if (!q) return true;
      return `${d.name} ${d.room} ${d.model} ${d.id} ${homeLabel(h, d.homeId, t)}`.toLowerCase().includes(q);
    });
  }, [scoped, homeMap, draft, filter, selectableKeys, search, t]);

  const groups = useMemo(() => {
    const byHome = new Map<string, MijiaDeviceExt[]>();
    for (const d of filtered) {
      const list = byHome.get(d.homeId) ?? [];
      list.push(d);
      byHome.set(d.homeId, list);
    }
    return homeOrder.filter(id => byHome.has(id)).map(homeId => ({
      homeId,
      home: homeMap.get(homeId),
      items: byHome.get(homeId)!,
    }));
  }, [filtered, homeOrder, homeMap]);

  const toggle = (homeId: string, id: string) => {
    const k = pairKey(homeId, id);
    setDraft(prev => {
      const next = new Set(prev);
      if (next.has(k)) { next.delete(k); return next; }
      if (!selectableKeys.has(k) || next.size >= MAX_SELECTED) return prev;
      next.add(k);
      return next;
    });
  };
  const clearHome = (homeId: string) =>
    setDraft(prev => new Set(Array.from(prev).filter(k => splitKey(k)[0] !== homeId)));

  const filterCounts = useMemo(() => {
    let selected = 0; let shared = 0; let split = 0;
    for (const d of scoped) {
      const h = homeMap.get(d.homeId);
      const k = pairKey(d.homeId, d.id);
      if (draft.has(k)) selected += 1;
      if (isShared(d, h)) shared += 1;
      if (isSplit(d) || !selectableKeys.has(k) || isReadOnly(d)) split += 1;
    }
    return { all: scoped.length, selected, shared, split };
  }, [scoped, homeMap, draft, selectableKeys]);

  const visibleSelectable = filtered.map(d => pairKey(d.homeId, d.id)).filter(k => selectableKeys.has(k));
  const visibleSelected = filtered.map(d => pairKey(d.homeId, d.id)).filter(k => draft.has(k));

  return (
    <div className="ca-form-stack">
      <div className="ca-field">
        <div className="ca-inline-between">
          <span className="ca-field-label ca-num">
            {t(`已选跨家庭范围：${draft.size} / ${MAX_SELECTED} 台 · ${draftSelections.length} 个家庭`,
              `Selected scope: ${draft.size} / ${MAX_SELECTED} devices · ${draftSelections.length} ${draftSelections.length === 1 ? 'home' : 'homes'}`)}
          </span>
          {draft.size > 0 && (
            <button type="button" className="ca-btn ca-btn-ghost ca-btn-sm" disabled={busy} onClick={() => setDraft(new Set())}>
              {t('清空全部', 'Clear all')}
            </button>
          )}
        </div>
        {draftSelections.length > 0 && (
          <div className="ca-tag-list">
            {draftSelections.map(sel => {
              const name = homeLabel(homeMap.get(sel.homeId), sel.homeId, t);
              return (
                <span className="ca-tag" key={sel.homeId}>
                  <span>{`${name} · ${sel.deviceIds.length}`}</span>
                  <button
                    type="button"
                    className="ca-tag-remove"
                    disabled={busy}
                    aria-label={t(`移除「${name}」已选设备`, `Remove selected devices in ${name}`)}
                    onClick={() => clearHome(sel.homeId)}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </span>
              );
            })}
          </div>
        )}
      </div>

      {staleKeys.length > 0 && (
        <CaNotice
          tone="warn"
          action={
            <button
              type="button"
              className="ca-btn ca-btn-sm"
              disabled={busy}
              onClick={() => setDraft(prev => new Set(Array.from(prev).filter(k => selectableKeys.has(k))))}
            >
              {t('移除不可用项', 'Remove unavailable')}
            </button>
          }
        >
          {t(`已选范围中有 ${staleKeys.length} 台设备当前不可授权，请先移除再保存。`,
            `${staleKeys.length} selected device(s) are no longer eligible. Remove them before saving.`)}
        </CaNotice>
      )}

      {legacyBlocked && (
        <CaNotice tone="warn">
          {t('当前中心版本仅支持单家庭授权，请升级中心或缩减到单个家庭后再保存（未修改原有授权）。',
            'This Center version only supports single-home grants. Upgrade Center or select devices from one home only.')}
        </CaNotice>
      )}

      {devices.length > 0 ? (
        <>
          <div className="ca-grid-2">
            <select
              id={`${baseId}-home`}
              className="ca-select"
              aria-label={t('家庭筛选', 'Home filter')}
              disabled={busy}
              value={activeHome}
              onChange={e => setHomeFilter(e.target.value)}
            >
              <option value="all">{t(`全部家庭（${homes.length} 个 · ${devices.length} 台）`, `All homes (${homes.length} · ${devices.length})`)}</option>
              {homes.map(h => {
                const name = homeLabel(h, h.id, t);
                const selCount = draftSelections.find(s => s.homeId === h.id)?.deviceIds.length ?? 0;
                return (
                  <option key={h.id} value={h.id}>
                    {selCount > 0 ? `${name} (${t(`已选 ${selCount}`, `${selCount} selected`)})` : name}
                  </option>
                );
              })}
            </select>
            <input
              type="search"
              className="ca-input"
              aria-label={t('搜索米家设备', 'Search Xiaomi Home devices')}
              placeholder={t('搜索名称、房间或型号', 'Search name, room, or model')}
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </div>

          <div className="ca-inline-between">
            <CaChips
              value={filter}
              ariaLabel={t('按共享或分路状态筛选', 'Filter by shared or split status')}
              onChange={setFilter}
              options={[
                { value: 'all', label: t(`全部 (${filterCounts.all})`, `All (${filterCounts.all})`) },
                { value: 'selected', label: t(`已选 (${filterCounts.selected})`, `Selected (${filterCounts.selected})`) },
                { value: 'shared', label: t(`共享 (${filterCounts.shared})`, `Shared (${filterCounts.shared})`) },
                { value: 'split', label: t(`分路/受限 (${filterCounts.split})`, `Split / Restricted (${filterCounts.split})`) },
              ]}
            />
            <div className="ca-inline-row">
              <button
                type="button"
                className="ca-btn ca-btn-ghost ca-btn-sm"
                disabled={busy || atLimit || !visibleSelectable.some(k => !draft.has(k))}
                onClick={() => setDraft(prev => {
                  const next = new Set(prev);
                  for (const k of visibleSelectable) { if (next.size >= MAX_SELECTED) break; next.add(k); }
                  return next;
                })}
              >
                {t('全选当前', 'Select visible')}
              </button>
              <button
                type="button"
                className="ca-btn ca-btn-ghost ca-btn-sm"
                disabled={busy || visibleSelected.length === 0}
                onClick={() => setDraft(prev => {
                  const next = new Set(prev);
                  for (const k of visibleSelected) next.delete(k);
                  return next;
                })}
              >
                {t('取消当前', 'Deselect visible')}
              </button>
            </div>
          </div>

          {groups.length > 0 ? (
            <div className="ca-form-stack">
              {groups.map(group => {
                const name = homeLabel(group.home, group.homeId, t);
                const showHead = activeHome === 'all' && (homes.length > 1 || group.home?.shared || group.homeId === 'shared');
                return (
                  <div className="ca-field" key={group.homeId}>
                    {showHead && (
                      <div className="ca-inline-row">
                        <span className="ca-field-label">{name}</span>
                        {(group.home?.shared || group.homeId === 'shared') && (
                          <span className="ca-pill ca-pill-info">{t('共享', 'Shared')}</span>
                        )}
                      </div>
                    )}
                    <div className="ca-list">
                      {group.items.map((d, i) => {
                        const k = pairKey(d.homeId, d.id);
                        const checked = draft.has(k);
                        const selectable = selectableKeys.has(k);
                        const readOnly = isReadOnly(d);
                        const hint = reasonHint(d, group.home, dupKeys.has(k), t);
                        const id = `${baseId}-d-${group.homeId}-${i}`;
                        const meta = [
                          d.room,
                          d.model,
                          typeof d.channelSiid === 'number' ? `SIID ${d.channelSiid}` : '',
                          d.online === false ? t('离线', 'Offline') : d.online === null ? t('在线未知', 'Unknown') : '',
                        ].filter(Boolean).join(' · ');

                        return (
                          <div className="ca-row" key={`${k}#${i}`}>
                            <label className="ca-check-label ca-row-main" htmlFor={id}>
                              <input
                                id={id}
                                type="checkbox"
                                checked={checked}
                                disabled={busy || (!checked && (!selectable || atLimit))}
                                onChange={() => toggle(d.homeId, d.id)}
                              />
                              <span className="ca-row-main">
                                <span className="ca-row-title">
                                  <span>{d.name || d.id}</span>
                                  {d.online === true && <span className="ca-dot is-online" aria-hidden="true" />}
                                  {isShared(d, group.home) && <span className="ca-pill ca-pill-info">{t('共享', 'Shared')}</span>}
                                  {d.topology === 'parent'
                                    ? <span className="ca-pill ca-pill-warn">{t('多路主机', 'Parent')}</span>
                                    : isSplit(d) ? <span className="ca-pill ca-pill-warn">{t('分路', 'Split')}</span> : null}
                                  {!selectable
                                    ? <span className="ca-pill ca-pill-danger">{t('不可授权', 'Blocked')}</span>
                                    : readOnly ? <span className="ca-pill ca-pill-warn">{t('只读', 'Read-only')}</span> : null}
                                </span>
                                <span className="ca-row-sub">
                                  {meta || d.id}
                                  {hint ? ` — ${hint}` : ''}
                                </span>
                              </span>
                            </label>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="ca-empty-hint">{t('当前筛选无匹配设备。', 'No devices match this filter.')}</p>
          )}
        </>
      ) : (
        <p className="ca-empty-hint">{t('米家账号下暂无可展示设备。', 'No devices found in this Xiaomi Home account.')}</p>
      )}

      <div className="ca-inline-row">
        <button
          type="button"
          className="ca-btn ca-btn-primary"
          disabled={busy || !dirty || staleKeys.length > 0 || legacyBlocked || draft.size > MAX_SELECTED}
          onClick={() => onSave(draftSelections, multiHome)}
        >
          {t('保存设备范围', 'Save devices')}
        </button>
        {dirty && (
          <button type="button" className="ca-btn" disabled={busy} onClick={() => setDraft(new Set(savedKeys))}>
            {t('还原', 'Reset')}
          </button>
        )}
      </div>
    </div>
  );
}

function stripQr(status: MijiaStatus): MijiaStatus {
  if (!status.qr) return status;
  const next: MijiaStatus = { ...status };
  delete next.qr;
  return next;
}

// Identify a pending QR only by revision + server expiry (legacy Centers use revision);
// never embed the secret QR base64 payload in keys, refs, or hidden state.
function qrKeyOf(status: MijiaStatus | undefined): string {
  if (status?.state !== 'pending') return '';
  return `${status.revision ?? 'none'}:${typeof status.qrExpiresAt === 'number' ? status.qrExpiresAt : 'none'}`;
}

export function MijiaSection({ api }: { api: CenterApi }) {
  const t = useText();
  const [unlink, setUnlink] = useState(false);
  const [hiddenQrKey, setHiddenQrKey] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hiddenQrKeyRef = useRef('');
  const expiryPolledRef = useRef('');
  const maxNowRef = useRef(nowMs);

  const monotonicNow = useCallback(() => {
    const next = Math.max(maxNowRef.current, Date.now());
    maxNowRef.current = next;
    return next;
  }, []);

  const sanitize = useCallback((next: MijiaStatus): MijiaStatus => {
    if (!next.qr) return next;
    if (next.state !== 'pending') return stripQr(next);
    const key = qrKeyOf(next);
    if (hiddenQrKeyRef.current && key === hiddenQrKeyRef.current) return stripQr(next);
    if (typeof next.qrExpiresAt === 'number' && monotonicNow() >= next.qrExpiresAt) return stripQr(next);
    return next;
  }, [monotonicNow]);

  const readMijia = useCallback(() => api.getMijia().then(sanitize), [api, sanitize]);
  const { data, busy, error, run, setData } = useConnector(readMijia);

  const runMijia = useCallback((request?: () => Promise<MijiaStatus>) => {
    if (request) void run(() => request().then(sanitize));
    else void run();
  }, [run, sanitize]);

  useEffect(() => {
    setUnlink(false);
    hiddenQrKeyRef.current = '';
    setHiddenQrKey('');
    expiryPolledRef.current = '';
  }, [api]);

  const pending = data?.state === 'pending';
  const qrExpiresAt = pending && typeof data?.qrExpiresAt === 'number' ? data.qrExpiresAt : null;
  const qrKey = qrKeyOf(data);
  const currentNow = Math.max(nowMs, maxNowRef.current, Date.now());
  const qrExpired = Boolean(qrExpiresAt !== null && currentNow >= qrExpiresAt);
  const qrSuppressed = Boolean(qrKey && qrKey === hiddenQrKey);
  const unavailableReason = data?.state === 'unavailable' ? unavailableReasonOf(data) : null;
  const installing = unavailableReason === 'installing';

  useEffect(() => {
    if (hiddenQrKey && hiddenQrKey !== qrKey) {
      hiddenQrKeyRef.current = '';
      setHiddenQrKey('');
    }
    if (expiryPolledRef.current && expiryPolledRef.current !== qrKey) {
      expiryPolledRef.current = '';
    }
  }, [hiddenQrKey, qrKey]);

  useEffect(() => {
    if (qrExpired && qrExpiresAt !== null && maxNowRef.current < qrExpiresAt) {
      maxNowRef.current = qrExpiresAt;
    }
    if ((qrExpired || qrSuppressed || !pending) && data?.qr) {
      setData(prev => (prev?.qr ? stripQr(prev) : prev));
    }
  }, [qrExpired, qrExpiresAt, qrSuppressed, pending, data?.qr, setData]);

  useEffect(() => {
    if (qrExpiresAt === null || qrExpired) return;
    setNowMs(monotonicNow());
    const timer = window.setInterval(() => setNowMs(monotonicNow()), 1000);
    return () => window.clearInterval(timer);
  }, [qrExpiresAt, qrExpired, monotonicNow]);

  useEffect(() => {
    if (!pending || !qrExpired || !qrKey || busy || qrSuppressed || expiryPolledRef.current === qrKey) return;
    expiryPolledRef.current = qrKey;
    runMijia();
  }, [pending, qrExpired, qrKey, busy, qrSuppressed, runMijia]);

  useEffect(() => {
    if (pending && !qrExpired && !qrSuppressed) {
      const timer = window.setInterval(() => runMijia(), 2000);
      return () => window.clearInterval(timer);
    }
    if (installing) {
      const timer = window.setInterval(() => runMijia(), 4000);
      return () => window.clearInterval(timer);
    }
    return undefined;
  }, [pending, qrExpired, qrSuppressed, installing, runMijia]);

  const savedSelections = useMemo(() => (data ? readSelections(data) : []), [data]);
  const savedTotal = savedSelections.reduce((n, s) => n + s.deviceIds.length, 0);
  const scopeKey = data
    ? `${data.revision ?? 'none'}:${savedSelections.map(s => `${s.homeId}:${s.deviceIds.join(',')}`).join('|')}`
    : 'none';

  const statusText = (() => {
    if (!data) return '';
    if (data.state === 'connected') {
      return savedTotal > 0
        ? t(`已关联 · 已共享 ${savedTotal} 台设备（${savedSelections.length} 个家庭）`, `Linked · ${savedTotal} devices shared across ${savedSelections.length} ${savedSelections.length === 1 ? 'home' : 'homes'}`)
        : t('已关联 · 尚未共享任何设备，勾选并保存后才会开放控制。', 'Linked · 0 devices shared. Select devices and save to grant access.');
    }
    if (data.state === 'disconnected') {
      return t('运行环境已就绪，尚未关联。请由本人扫码登录，随后手动勾选设备并保存。', 'Runtime is ready, not linked yet. Scan personally with QR code, then select and save devices.');
    }
    if (data.state === 'expired') {
      return t('授权已失效，请由本人重新扫码关联并核对设备范围。', 'Authorization expired. Scan again personally and review devices.');
    }
    if (data.state === 'pending') {
      return qrExpired
        ? t('二维码已过期且已清除，请重新生成或取消。', 'QR code expired and cleared. Generate a new code or cancel.')
        : t('请用本人手机上的米家 App 扫码并确认，切勿转发。扫码后还需勾选设备并保存。', 'Scan and confirm in the Xiaomi Home app on your own phone. Keep this QR code private.');
    }
    if (unavailableReason === 'installing') {
      return t('米家运行环境正在后台初始化，主服务不受影响；就绪后仍需您本人扫码并勾选设备。', 'Installing Xiaomi Home runtime in the background; Center stays available. You will still scan and select devices once ready.');
    }
    if (unavailableReason === 'start_failed') {
      return t('已检测到运行环境，但启动 miot-mcp 失败，请检查 Python 依赖或 PIBOT_MIJIA_PYTHON 及中心日志后刷新。', 'Runtime found, but miot-mcp failed to start. Check Python dependencies, PIBOT_MIJIA_PYTHON, and Center logs.');
    }
    if (unavailableReason === 'service_unavailable') {
      return data.linked
        ? t('暂时无法访问米家云服务，请检查网络并刷新。原有授权未丢失，也可撤销关联。', 'Xiaomi Home cloud is unreachable. Check connectivity and refresh; you can still unlink.')
        : t('米家服务暂时不可达，请检查网络或运行状态后刷新。', 'Xiaomi Home is temporarily unreachable. Check connectivity and refresh.');
    }
    return t('尚未安装米家运行依赖（可能设置了 PIBOT_MIJIA_INSTALL=false 或首次联网失败）。恢复网络后重启中心或配置 PIBOT_MIJIA_PYTHON，再刷新；安装不会自动授权设备。', 'Xiaomi Home runtime dependencies are not installed (opted out via PIBOT_MIJIA_INSTALL=false or offline on first start). Restore network and restart Center or set PIBOT_MIJIA_PYTHON, then refresh.');
  })();

  const clearQrAndRun = (request: () => Promise<MijiaStatus>) => {
    if (qrKey) {
      hiddenQrKeyRef.current = qrKey;
      setHiddenQrKey(qrKey);
    }
    setData(prev => (prev?.qr ? stripQr(prev) : prev));
    runMijia(request);
  };

  return (
    <section className="ca-section">
      <SectionHead
        title={t('米家', 'Xiaomi Home')}
        busy={busy}
        refresh={() => {
          hiddenQrKeyRef.current = '';
          setHiddenQrKey('');
          runMijia();
        }}
        status={data?.state === 'connected' ? (
          <span className={`ca-pill ca-num ${savedTotal > 0 ? 'ca-pill-ok' : 'ca-pill-info'}`}>
            {savedTotal > 0 ? t(`已共享 ${savedTotal} 台`, `${savedTotal} shared`) : t('已关联', 'Linked')}
          </span>
        ) : unavailableReason === 'installing' ? (
          <span className="ca-pill ca-pill-info">{t('初始化中', 'Setting up')}</span>
        ) : undefined}
      />

      {error === 'RUNTIME_BUSY' ? (
        <CaNotice tone="danger">{t('米家正在处理另一项操作，请稍候刷新。', 'Xiaomi Home is busy. Refresh in a moment.')}</CaNotice>
      ) : error === 'MIJIA_UNAVAILABLE' ? (
        <CaNotice tone="danger">{t('米家服务暂不可用，请点击刷新查看具体原因。', 'Xiaomi Home is unavailable. Refresh to inspect the reason.')}</CaNotice>
      ) : (
        <ConnectorError code={error} />
      )}

      {data && (
        <div className="ca-form-stack">
          <p role="status" className="ca-field-help ca-inline-row">
            {installing && <Loader2 size={14} className="ca-spin" aria-hidden="true" />}
            <span>
              {statusText}
              {pending && !qrSuppressed && !qrExpired && qrExpiresAt !== null && (
                <span className="ca-num">{` (${formatCountdown(qrExpiresAt - currentNow)})`}</span>
              )}
            </span>
          </p>

          {pending && !qrSuppressed && !qrExpired && data.qr?.startsWith('data:image/png;base64,') && (
            <div className="ca-qr-box">
              <img className="ca-qr-frame" src={data.qr} alt={t('米家本人扫码关联二维码', 'Xiaomi Home linking QR code')} />
            </div>
          )}

          {data.state === 'connected' && (
            <MijiaDevices
              key={scopeKey}
              data={data}
              savedSelections={savedSelections}
              busy={busy}
              onSave={(selections, multiHome) =>
                runMijia(() =>
                  multiHome
                    ? api.selectMijia(data.revision, selections)
                    : api.selectMijia(data.revision, selections[0]?.homeId ?? '', selections[0]?.deviceIds ?? []),
                )
              }
            />
          )}

          <div className="ca-inline-row">
            {(data.state === 'disconnected' || data.state === 'expired') && (
              <button
                type="button"
                className="ca-btn ca-btn-primary"
                disabled={busy}
                onClick={() => clearQrAndRun(() => api.loginMijia(data.revision))}
              >
                {data.state === 'expired' ? t('重新扫码关联', 'Link again') : t('扫码关联', 'Link with QR code')}
              </button>
            )}
            {pending && qrExpired && (
              <button
                type="button"
                className="ca-btn ca-btn-primary"
                disabled={busy}
                onClick={() => clearQrAndRun(() => api.loginMijia(data.revision))}
              >
                {t('重新生成二维码', 'New QR code')}
              </button>
            )}
            {pending ? (
              <button
                type="button"
                className="ca-btn"
                disabled={busy}
                onClick={() => clearQrAndRun(() => api.disconnectMijia(data.revision))}
              >
                {t('取消扫码', 'Cancel linking')}
              </button>
            ) : (data.state === 'connected' || data.state === 'expired' || data.linked) && (
              <button type="button" className="ca-btn ca-btn-danger" disabled={busy} onClick={() => setUnlink(true)}>
                {t('撤销关联', 'Unlink')}
              </button>
            )}
          </div>

          <CaConfirmDialog
            open={unlink}
            danger
            busy={busy}
            title={t('撤销米家关联？', 'Unlink Xiaomi Home?')}
            confirmLabel={t('确认撤销', 'Unlink')}
            description={t('中心将清除本次关联及全部跨家庭设备共享范围。已发出的控制指令不会撤回。',
              'Center will remove this link and all device grants across homes. Commands already sent cannot be recalled.')}
            onCancel={() => setUnlink(false)}
            onConfirm={() => {
              setUnlink(false);
              clearQrAndRun(() => api.disconnectMijia(data.revision));
            }}
          />
        </div>
      )}
    </section>
  );
}
