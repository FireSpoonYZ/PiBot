import { useEffect, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import { Lock, RefreshCw, Settings2, Unlock } from 'lucide-react';
import { LabelStack, ReservedSlot } from '../layout';
import { useText } from '../ui';
import { useCaList, CaLoadError } from './useCaList';
import { errorMessage } from './transport';
import type { CenterApi } from './transport';
import {
  BotTreeSelector,
  CaCardSkeleton,
  CaConfirmDialog,
  CaModal,
  CaNotice,
  CaRefreshBar,
  CaSectionSkeleton,
  CaSegmented,
  botKey,
  formatTime,
  useUiLocale,
} from './primitives';
import type {
  BotCapabilityConfig,
  CenterBotRef,
  CenterDevice,
  ExternalVaultCheckResult,
  ExternalVaultGrant,
  ExternalVaultItemMeta,
  ExternalVaultListResult,
  ExternalVaultStatus,
  Installation,
  VaultSource,
} from './types';

type VaultModal =
  | null
  | { kind: 'settings' }
  | { kind: 'unlock' }
  | { kind: 'grant'; secretRef: string }
  | { kind: 'confirm-logout' };

function StatusDot({ tone }: { tone: 'ok' | 'warn' | 'muted' }): React.JSX.Element {
  const bg =
    tone === 'ok'
      ? 'var(--ca-ok)'
      : tone === 'warn'
        ? 'var(--ca-warn)'
        : 'var(--ca-text-subtle)';
  return <span className="ca-dot" style={{ background: bg }} aria-hidden="true" />;
}

export function VaultTab({
  api,
  active = true,
  cacheKey = 'default',
}: {
  api: CenterApi;
  active?: boolean;
  cacheKey?: string;
}): React.JSX.Element {
  const t = useText();
  const locale = useUiLocale();

  // Never display credential metadata from a previous visit before verifying the current session.
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const [status, setStatus] = useState<ExternalVaultStatus | null>(null);
  const [items, setItems] = useState<ExternalVaultItemMeta[]>([]);
  const [listRevision, setListRevision] = useState(0);
  const [query, setQuery] = useState('');

  const [devices, setDevices] = useState<CenterDevice[]>([]);
  const [bots, setBots] = useState<CenterBotRef[]>([]);

  // Local vault capability (`e-launcher.vault`) if installed
  const [vaultInstall, setVaultInstall] = useState<Installation | null>(null);
  const [vaultCapBindings, setVaultCapBindings] = useState<Map<string, BotCapabilityConfig>>(new Map());
  const [capBusyKeys, setCapBusyKeys] = useState<Set<string>>(new Set());

  // Mutually exclusive modal state
  const [modal, setModal] = useState<VaultModal>(null);

  // Unlock modal state
  const [masterPassword, setMasterPassword] = useState('');
  const [unlockError, setUnlockError] = useState('');

  // Settings modal state
  const [sourceDraft, setSourceDraft] = useState<VaultSource>('local');
  const [serverUrlDraft, setServerUrlDraft] = useState('');
  const [emailDraft, setEmailDraft] = useState('');
  const [settingsError, setSettingsError] = useState('');
  const [checkFeedback, setCheckFeedback] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);

  // Grant modal state
  const [grantBusyKeys, setGrantBusyKeys] = useState<Set<string>>(new Set());
  const [grantError, setGrantError] = useState('');

  // Grant and sync requests can outlive the session that started them.
  const access = useRef({ status, vaultInstall });
  const applyStatus = (next: ExternalVaultStatus, grant?: { secretRef: string; allowedBots: ExternalVaultGrant[] }) => {
    const previous = access.current.status;
    access.current.status = next;
    setStatus(next);
    if (next.source !== 'vaultwarden' || next.locked || (!grant && previous?.epoch !== next.epoch)) {
      setItems([]);
      setListRevision(0);
      setModal(m => m?.kind === 'grant' ? null : m);
    } else if (grant) {
      // setGrants returns a status, not a replacement catalog.
      setItems(prev => prev.map(i => i.secretRef === grant.secretRef ? { ...i, allowedBots: grant.allowedBots } : i));
      setListRevision(next.revision);
    }
    if (next.source !== 'vaultwarden' || !next.locked || previous?.epoch !== next.epoch) {
      setMasterPassword('');
      setModal(m => m?.kind === 'unlock' ? null : m);
    }
  };

  const { hasLoaded, initialError, refreshing, runLoad, invalidate, setError, setNotice } = useCaList({
    tab: 'vault',
    api,
    active,
    cacheKey,
    hasCache: false,
    load: async (current, warn) => {
      let warning = '';
      const unavailable = (message: string) => () => {
        warning ||= message;
        return null;
      };
      const [st, sync, caps] = await Promise.all([
        api.vaultControl<ExternalVaultStatus>({ action: 'status' }),
        api.getBotSync().catch(unavailable(t('加载 Bot 列表失败', 'Failed to load Bots'))),
        api.listCapabilities().catch(unavailable(t('加载密码库能力失败', 'Failed to load vault capabilities'))),
      ]);
      if (!current()) return;
      applyStatus(st);
      const activeBots = (sync?.bots ?? []).filter(b => !b.archivedAt);
      const vCap = caps?.find(c => c.packageId === 'e-launcher.vault') ?? null;
      const [list, bindings] = await Promise.all([
        st.source === 'vaultwarden' && !st.locked
          ? api.vaultControl<ExternalVaultListResult>({ action: 'list' })
              .catch(unavailable(t('加载凭据目录失败', 'Failed to load credentials')))
          : null,
        vCap && sync
          ? api.getInstallationBotBindings(vCap.installationId, activeBots)
              .catch(unavailable(t('加载本地密码库授权失败', 'Failed to load local vault access')))
          : null,
      ]);
      if (!current()) return;
      if (warning) warn(warning);
      setItems(list?.items ?? []);
      setListRevision(list?.revision ?? 0);
      setModal(m => m?.kind === 'grant' && !list?.items.some(i => i.secretRef === m.secretRef) ? null : m);
      setDevices(sync?.devices ?? []);
      setBots(sync?.bots ?? []);
      const map = new Map<string, BotCapabilityConfig>();
      if (bindings) {
        for (const b of activeBots) {
          const key = botKey(b.deviceId, b.botId);
          const cfg = bindings[key] ?? bindings[`${b.deviceId}:${b.botId}`];
          if (cfg) map.set(key, cfg);
        }
      }
      access.current.vaultInstall = bindings ? vCap : null;
      setVaultInstall(access.current.vaultInstall);
      setVaultCapBindings(map);
    },
    loadError: err => errorMessage(err, t('加载密码库状态失败，请检查中心连接后重试', 'Failed to load vault status. Check center connectivity and try again.')),
  });

  useEffect(() => () => {
    access.current = { status: null, vaultInstall: null };
    setMasterPassword('');
  }, []);

  const openSettingsModal = () => {
    if (status) {
      setSourceDraft(status.source);
      setServerUrlDraft(status.serverUrl ?? '');
      setEmailDraft(status.email ?? '');
    }
    setSettingsError('');
    setCheckFeedback(null);
    setModal({ kind: 'settings' });
  };

  const openUnlockModal = () => {
    setMasterPassword('');
    setUnlockError('');
    setModal({ kind: 'unlock' });
  };

  const openGrantModal = (secretRef: string) => {
    setGrantError('');
    setModal({ kind: 'grant', secretRef });
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!status || busy) return;
    if (sourceDraft === 'vaultwarden' && (!serverUrlDraft.trim() || !emailDraft.trim())) {
      setSettingsError(t('请填写 Vaultwarden 服务器地址与登录邮箱后重试', 'Enter both the Vaultwarden server URL and login email, then try again.'));
      return;
    }
    setBusy(true);
    setSettingsError('');
    setCheckFeedback(null);
    try {
      const next = await api.vaultControl<ExternalVaultStatus>({
        action: 'configure',
        expectedRevision: status.revision,
        source: sourceDraft,
        ...(sourceDraft === 'vaultwarden'
          ? { serverUrl: serverUrlDraft.trim(), email: emailDraft.trim() }
          : {}),
      });
      invalidate();
      applyStatus(next);
      setModal(null);
      await runLoad();
      setNotice(
        sourceDraft === 'local'
          ? t('已切换为本地密码库', 'Switched to Local Vault')
          : t('Vaultwarden 数据源设置已保存', 'Vaultwarden source settings saved'),
      );
    } catch (err) {
      const detail = errorMessage(err, t('中心拒绝了配置变更', 'Center rejected the configuration'));
      setSettingsError(t(`保存数据源设置失败：${detail}。请检查地址与网络后重试。`, `Failed to save source settings: ${detail}. Verify the URL and try again.`));
    } finally {
      setBusy(false);
    }
  };

  const handleCheckServer = async () => {
    if (busy) return;
    setBusy(true);
    setSettingsError('');
    setCheckFeedback(null);
    try {
      const res = await api.vaultControl<ExternalVaultCheckResult>({ action: 'check' });
      if (access.current.status?.epoch !== status?.epoch) return;
      invalidate();
      applyStatus(res.status);
      if (res.reachable) {
        setCheckFeedback({
          tone: 'ok',
          text: t('Vaultwarden 服务器连接正常', 'Vaultwarden server is reachable'),
        });
      } else {
        setCheckFeedback({
          tone: 'danger',
          text: t('无法连接到 Vaultwarden 服务器，请确认地址与 TLS 证书配置后重试', 'Cannot reach Vaultwarden server. Verify the server URL and TLS settings, then try again.'),
        });
      }
    } catch (err) {
      const detail = errorMessage(err, t('连接检测失败', 'Connection check failed'));
      setCheckFeedback({
        tone: 'danger',
        text: t(`检测连接失败：${detail}`, `Connection check failed: ${detail}`),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!status || !masterPassword || busy) return;
    setBusy(true);
    setUnlockError('');
    setError('');
    try {
      const unlocked = await api.vaultControl<ExternalVaultStatus>({
        action: 'unlock',
        masterPassword,
        expectedEpoch: status.epoch,
      });
      setMasterPassword('');
      invalidate();
      applyStatus(unlocked);
      setModal(null);
      const synced = await api.vaultControl<ExternalVaultStatus>({ action: 'sync' }).catch(() => null);
      if (synced) setNotice(t('Vaultwarden 已解锁并同步凭据目录', 'Vaultwarden unlocked and credentials synced'));
      else setError(t('Vaultwarden 已解锁，但同步凭据目录失败', 'Vaultwarden unlocked, but credential sync failed'));
      await runLoad();
    } catch (err) {
      const detail = errorMessage(err, t('主密码验证未通过', 'Master password verification failed'));
      setUnlockError(
        t(`解锁失败：${detail}。请核对主密码并确认服务可达后重试。`, `Unlock failed: ${detail}. Check your master password and server connectivity, then try again.`),
      );
    } finally {
      setBusy(false);
    }
  };

  const sameSession = () => access.current.status?.source === 'vaultwarden' &&
    !access.current.status.locked && access.current.status.epoch === status?.epoch;

  const handleSync = async () => {
    if (busy || syncing) return;
    setSyncing(true);
    setError('');
    try {
      const next = await api.vaultControl<ExternalVaultStatus>({ action: 'sync' });
      if (!sameSession()) return;
      invalidate();
      applyStatus(next);
      setNotice(t('凭据目录已同步', 'Credential catalog synced'));
      await runLoad();
    } catch (err) {
      if (!sameSession()) return;
      const detail = errorMessage(err, t('同步请求失败', 'Sync request failed'));
      setError(t(`同步凭据失败：${detail}。请稍后重试。`, `Failed to sync credentials: ${detail}. Try again in a moment.`));
    } finally {
      setSyncing(false);
    }
  };

  const handleLock = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await api.vaultControl<ExternalVaultStatus>({ action: 'lock' });
      invalidate();
      applyStatus(next);
      setModal(null);
      setNotice(t('Vaultwarden 已锁定', 'Vaultwarden locked'));
    } catch (err) {
      const detail = errorMessage(err, t('锁定请求失败', 'Lock request failed'));
      setError(t(`锁定密码库失败：${detail}。请重试。`, `Failed to lock vault: ${detail}. Please try again.`));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmLogoutVaultwarden = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await api.vaultControl<ExternalVaultStatus>({ action: 'logout' });
      invalidate();
      applyStatus(next);
      setModal(null);
      setNotice(t('已清除 Vaultwarden 登录会话', 'Vaultwarden login session cleared'));
    } catch (err) {
      setModal({ kind: 'settings' });
      setSettingsError(errorMessage(err, t('清除登录会话失败，请重试', 'Failed to clear login session. Try again.')));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleItemGrant = async (
    item: ExternalVaultItemMeta,
    deviceId: string,
    botId: string,
    checked: boolean,
  ) => {
    if (!sameSession() || busy || syncing) return;
    const key = botKey(deviceId, botId);
    setGrantBusyKeys(prev => new Set(prev).add(key));
    setGrantError('');
    try {
      const filtered = item.allowedBots.filter(
        g => !(g.deviceId === deviceId && g.botId === botId),
      );
      const nextGrants: ExternalVaultGrant[] = checked
        ? [...filtered, { deviceId, botId }]
        : filtered;

      const updated = await api.vaultControl<ExternalVaultStatus>({
        action: 'setGrants',
        expectedRevision: listRevision,
        secretRef: item.secretRef,
        allowedBots: nextGrants,
      });
      if (!sameSession()) return;
      invalidate();
      applyStatus(updated, { secretRef: item.secretRef, allowedBots: nextGrants });
      await runLoad();
    } catch (err) {
      if (!sameSession()) return;
      const detail = errorMessage(err, t('中心未接受授权变更', 'Center rejected grant update'));
      setGrantError(t(`更新凭据授权失败：${detail}。请刷新后重试。`, `Failed to update access: ${detail}. Refresh and try again.`));
    } finally {
      setGrantBusyKeys(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const handleToggleLocalVaultBot = async (deviceId: string, botId: string, checked: boolean) => {
    if (!vaultInstall || busy) return;
    const current = () => access.current.status?.source === 'local' &&
      access.current.status.epoch === status?.epoch &&
      access.current.vaultInstall?.installationId === vaultInstall.installationId;
    const key = botKey(deviceId, botId);
    setCapBusyKeys(prev => new Set(prev).add(key));
    setError('');
    try {
      const cur =
        vaultCapBindings.get(key) ??
        (await api.getBotCapability(deviceId, botId, vaultInstall.installationId));
      if (!current()) return;
      const updated = await api.putBotCapability(deviceId, botId, vaultInstall.installationId, {
        expectedRevision: cur.revision,
        enabled: checked,
        overrides: cur.overrides ?? {},
      });
      if (!current()) return;
      invalidate();
      setVaultCapBindings(prev => new Map(prev).set(key, updated));
      await runLoad();
    } catch (err) {
      if (!current()) return;
      const detail = errorMessage(err, t('更新授权失败', 'Failed to update access'));
      setError(t(`更新本地密码库访问权限失败：${detail}。请重试。`, `Failed to update local vault access: ${detail}. Please try again.`));
    } finally {
      setCapBusyKeys(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      item =>
        item.label.toLowerCase().includes(q) ||
        item.username.toLowerCase().includes(q) ||
        item.secretRef.toLowerCase().includes(q),
    );
  }, [items, query]);

  const grantItem = useMemo(
    () => (modal?.kind === 'grant' ? items.find(i => i.secretRef === modal.secretRef) ?? null : null),
    [items, modal],
  );

  const grantSelectedKeys = useMemo(() => {
    const set = new Set<string>();
    if (!grantItem) return set;
    for (const g of grantItem.allowedBots) {
      set.add(botKey(g.deviceId, g.botId));
    }
    return set;
  }, [grantItem]);

  const localVaultSelectedKeys = useMemo(() => {
    const set = new Set<string>();
    for (const [key, cfg] of vaultCapBindings.entries()) {
      if (cfg.enabled) set.add(key);
    }
    return set;
  }, [vaultCapBindings]);

  if (!hasLoaded && !initialError) {
    return (
      <div className="ca-form-stack">
        <CaCardSkeleton height={58} label={t('正在加载密码库…', 'Loading vault…')} />
        <CaSectionSkeleton rows={4} headWidth={148} trailingWidth={132} />
      </div>
    );
  }

  if (!status || !hasLoaded) return <CaLoadError message={initialError} retry={runLoad} />;

  const isVaultwarden = status.source === 'vaultwarden';
  const statusDotTone: 'ok' | 'warn' | 'muted' = !isVaultwarden
    ? 'ok'
    : status.configured && !status.locked
      ? 'ok'
      : 'warn';

  const readinessSummary = isVaultwarden
    ? status.configured
      ? `${status.serverUrl || t('未配置地址', 'URL unset')} · ${status.email || t('未配置账号', 'Account unset')}${
          status.lastSyncAt
            ? t(` · 最近同步 ${formatTime(status.lastSyncAt, locale)}`, ` · Synced ${formatTime(status.lastSyncAt, locale)}`)
            : ''
        }`
      : t('尚未配置服务器地址与登录邮箱，请先完成数据源设置', 'Server URL and login email are not set. Open Source Settings to configure.')
    : vaultInstall
      ? t(`凭据加密保存在各设备本地 · 已授权 ${localVaultSelectedKeys.size} 个 Bot`, `Encrypted on each device · ${localVaultSelectedKeys.size} ${localVaultSelectedKeys.size === 1 ? 'Bot' : 'Bots'} authorized`)
      : t('凭据加密保存在各设备本地（请在桌面或手机端「密码凭据」页面管理条目）', 'Encrypted locally on each device (manage entries in the desktop or mobile Vault page)');

  return (
    <div>
      <CaRefreshBar active={refreshing} />

      {/* Live Readiness Card */}
      <section className="ca-section" aria-label={t('密码库状态', 'Vault readiness')}>
        <div className="ca-default-card ca-wrap">
          <div className="ca-row-main">
            <div className="ca-row-title">
              <StatusDot tone={statusDotTone} />
              <span>{isVaultwarden ? 'Vaultwarden' : t('本地密码库', 'Local')}</span>
              {isVaultwarden ? (
                !status.configured ? (
                  <span className="ca-pill ca-pill-warn">{t('未配置', 'Unconfigured')}</span>
                ) : status.locked ? (
                  <span className="ca-pill ca-pill-warn">{t('已锁定', 'Locked')}</span>
                ) : (
                  <span className="ca-pill ca-pill-ok">{t('已解锁', 'Unlocked')}</span>
                )
              ) : (
                <span className="ca-pill ca-pill-ok">{t('本地加密', 'On-device')}</span>
              )}
            </div>
            <span className="ca-row-sub">{readinessSummary}</span>
          </div>

          <div className="ca-row-actions">
            {isVaultwarden && status.configured && status.locked && (
              <button
                type="button"
                className="ca-btn ca-btn-primary ca-btn-sm"
                disabled={busy}
                onClick={openUnlockModal}
              >
                <Unlock size={13} aria-hidden="true" />
                <span>{t('解锁密码库', 'Unlock')}</span>
              </button>
            )}
            {isVaultwarden && status.configured && !status.locked && (
              <button
                type="button"
                className="ca-btn ca-btn-primary ca-btn-sm"
                disabled={busy}
                onClick={() => void handleLock()}
              >
                <Lock size={13} aria-hidden="true" />
                <span>{t('锁定', 'Lock')}</span>
              </button>
            )}
            <button
              type="button"
              className={`ca-btn ca-btn-sm${isVaultwarden && !status.configured ? ' ca-btn-primary' : ''}`}
              disabled={busy}
              onClick={openSettingsModal}
            >
              <Settings2 size={13} aria-hidden="true" />
              <span>{t('数据源设置', 'Source Settings')}</span>
            </button>
          </div>
        </div>
      </section>

      {isVaultwarden ? (
        status.locked ? (
          <section className="ca-section">
            <div className="ca-empty">
              <div className="ca-google-empty-stack">
                <p style={{ margin: 0 }}>
                  {status.configured
                    ? t('Vaultwarden 当前已锁定。输入主密码解锁后即可同步目录并为 Bot 分配凭据访问权限。', 'Vaultwarden is locked. Unlock with your master password to view credentials and manage Bot access.')
                    : t('请先在数据源设置中填写 Vaultwarden 服务器地址与账号邮箱。', 'Configure your Vaultwarden server URL and email in Source Settings first.')}
                </p>
                <button
                  type="button"
                  className="ca-btn ca-btn-primary ca-btn-sm"
                  disabled={busy}
                  onClick={status.configured ? openUnlockModal : openSettingsModal}
                >
                  {status.configured ? (
                    <>
                      <Unlock size={13} aria-hidden="true" />
                      <span>{t('解锁密码库', 'Unlock')}</span>
                    </>
                  ) : (
                    <>
                      <Settings2 size={13} aria-hidden="true" />
                      <span>{t('数据源设置', 'Source Settings')}</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </section>
        ) : (
          <section className="ca-section">
            <div className="ca-section-head">
              <h3 className="ca-section-title">
                {t(`凭据条目 (${items.length})`, `Credentials (${items.length})`)}
              </h3>
              <div className="ca-toolbar-group">
                <input
                  type="search"
                  className="ca-input ca-search-compact"
                  placeholder={t('筛选凭据标题或账号…', 'Filter by title or username…')}
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                />
                <button
                  type="button"
                  className="ca-btn ca-btn-sm"
                  disabled={busy || syncing || grantBusyKeys.size > 0}
                  onClick={() => void handleSync()}
                >
                  <RefreshCw size={13} className={syncing ? 'ca-spin' : undefined} aria-hidden="true" />
                  <LabelStack
                    active={syncing ? t('同步中…', 'Syncing…') : t('同步目录', 'Sync')}
                    labels={[t('同步目录', 'Sync'), t('同步中…', 'Syncing…')]}
                  />
                </button>
              </div>
            </div>

            <div className="ca-list">
              {filteredItems.length === 0 ? (
                <div className="ca-empty">
                  {items.length === 0
                    ? t('Vaultwarden 暂无同步条目，点击上方「同步目录」拉取最新凭据。', 'No synced Vaultwarden entries yet. Click "Sync" above to fetch credentials.')
                    : t('没有匹配的凭据条目', 'No matching credentials')}
                </div>
              ) : (
                filteredItems.map(item => (
                  <div key={item.secretRef} className="ca-row">
                    <div className="ca-row-main">
                      <div className="ca-row-title">
                        <StatusDot tone={item.allowedBots.length > 0 ? 'ok' : 'muted'} />
                        <span>{item.label || item.secretRef}</span>
                        <span
                          className={`ca-pill ${
                            item.allowedBots.length > 0 ? 'ca-pill-ok' : 'ca-pill-muted'
                          } ca-num`}
                        >
                          {t(`${item.allowedBots.length} 个 Bot`, `${item.allowedBots.length} ${item.allowedBots.length === 1 ? 'Bot' : 'Bots'}`)}
                        </span>
                      </div>
                      <span className="ca-row-sub">
                        {item.username ? `${item.username} · ` : ''}
                        <span className="ca-mono">{item.secretRef}</span>
                      </span>
                    </div>
                    <div className="ca-row-actions">
                      <button
                        type="button"
                        className="ca-btn ca-btn-sm"
                        disabled={busy || syncing}
                        onClick={() => openGrantModal(item.secretRef)}
                      >
                        {t('管理授权', 'Manage Access')}
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        )
      ) : (
        <section className="ca-section">
          <div className="ca-section-head">
            <h3 className="ca-section-title">{t('本地密码库 Bot 访问权限', 'Local Vault Bot Access')}</h3>
            {vaultInstall && (
              <span className="ca-muted ca-num">
                {t(`已授权 ${localVaultSelectedKeys.size} 个 Bot`, `${localVaultSelectedKeys.size} authorized`)}
              </span>
            )}
          </div>
          <div className="ca-section-body">
            {vaultInstall ? (
              <BotTreeSelector
                devices={devices}
                bots={bots}
                selectedKeys={localVaultSelectedKeys}
                busyKeys={capBusyKeys}
                disabled={busy}
                onToggleBot={(devId, bId, checked) =>
                  void handleToggleLocalVaultBot(devId, bId, checked)
                }
              />
            ) : (
              <div className="ca-empty-hint">
                {t('如需由中心统一托管凭据并跨设备授权给 Bot，请点击上方「数据源设置」切换为 Vaultwarden。', 'To manage credentials centrally across devices, click "Source Settings" above and switch to Vaultwarden.')}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Modal 1: Unlock Vaultwarden */}
      <CaModal
        open={modal?.kind === 'unlock'}
        onOpenChange={open => {
          if (!open && !busy) {
            setMasterPassword('');
            setUnlockError('');
            setModal(null);
          }
        }}
        title={t('解锁 Vaultwarden', 'Unlock Vaultwarden')}
        description={t('主密码仅用于解密当前中心内存会话，明文秘密不会写入磁盘。', 'Used only to decrypt the active center session in memory; plaintext secrets are never written to disk.')}
        variant="modal"
      >
        <form className="ca-form-stack" onSubmit={e => void handleUnlock(e)}>
          <div className="ca-field">
            <label className="ca-field-label" htmlFor="ca-vault-master-password">
              {t('主密码', 'Master Password')} <span className="ca-req">*</span>
            </label>
            <input
              id="ca-vault-master-password"
              type="password"
              className="ca-input"
              required
              autoFocus
              autoComplete="current-password"
              disabled={busy}
              placeholder={t('输入 Vaultwarden 主密码', 'Enter Vaultwarden master password')}
              value={masterPassword}
              onChange={e => {
                setMasterPassword(e.target.value);
                if (unlockError) setUnlockError('');
              }}
            />
          </div>

          <ReservedSlot minHeight={20} align="start" className="ca-inline-error-slot">
            {unlockError ? (
              <p className="ca-error-text" role="alert">
                {unlockError}
              </p>
            ) : null}
          </ReservedSlot>

          <div className="ca-form-actions" style={{ flexWrap: 'nowrap' }}>
            <button
              type="button"
              className="ca-btn"
              disabled={busy}
              onClick={() => {
                setMasterPassword('');
                setUnlockError('');
                setModal(null);
              }}
            >
              {t('取消', 'Cancel')}
            </button>
            <button
              type="submit"
              className="ca-btn ca-btn-primary"
              disabled={busy || !masterPassword}
              aria-busy={busy}
            >
              <Unlock size={13} aria-hidden="true" />
              <LabelStack
                active={busy ? t('解锁中…', 'Unlocking…') : t('解锁密码库', 'Unlock')}
                labels={[t('解锁密码库', 'Unlock'), t('解锁中…', 'Unlocking…')]}
              />
            </button>
          </div>
        </form>
      </CaModal>

      {/* Modal 2: Source Settings */}
      <CaModal
        open={modal?.kind === 'settings'}
        onOpenChange={open => {
          if (!open && !busy) {
            setSettingsError('');
            setCheckFeedback(null);
            setModal(null);
          }
        }}
        title={t('密码库数据源设置', 'Vault Source Settings')}
        description={t('选择中心使用的密码库后端', 'Choose the vault backend managed by this center')}
        variant="drawer"
      >
        <form className="ca-form-stack" onSubmit={e => void handleSaveSettings(e)}>
          <div className="ca-field">
            <label className="ca-field-label">{t('密码库数据源', 'Vault Source')}</label>
            <CaSegmented
              ariaLabel={t('密码库数据源', 'Vault Source')}
              value={sourceDraft}
              options={[
                { value: 'local', label: t('本地密码库', 'Local') },
                { value: 'vaultwarden', label: 'Vaultwarden' },
              ]}
              onChange={next => {
                setSourceDraft(next);
                setSettingsError('');
                setCheckFeedback(null);
              }}
            />
          </div>

          {sourceDraft === 'vaultwarden' && (
            <>
              <div className="ca-field">
                <label className="ca-field-label" htmlFor="ca-vault-server-url">
                  {t('服务器地址', 'Server URL')} <span className="ca-req">*</span>
                </label>
                <input
                  id="ca-vault-server-url"
                  type="url"
                  className="ca-input"
                  required
                  disabled={busy}
                  placeholder="https://vault.example.com"
                  value={serverUrlDraft}
                  onChange={e => setServerUrlDraft(e.target.value)}
                />
              </div>
              <div className="ca-field">
                <label className="ca-field-label" htmlFor="ca-vault-email">
                  {t('登录邮箱', 'Login Email')} <span className="ca-req">*</span>
                </label>
                <input
                  id="ca-vault-email"
                  type="email"
                  className="ca-input"
                  required
                  disabled={busy}
                  placeholder="admin@example.com"
                  value={emailDraft}
                  onChange={e => setEmailDraft(e.target.value)}
                />
              </div>

              <div className="ca-inline-row ca-wrap">
                <button
                  type="button"
                  className="ca-btn ca-btn-sm"
                  disabled={busy || !status.configured}
                  onClick={() => void handleCheckServer()}
                >
                  {t('检测连接', 'Check Connection')}
                </button>
                {status.authenticated && (
                  <button
                    type="button"
                    className="ca-btn ca-btn-danger ca-btn-sm"
                    disabled={busy}
                    onClick={() => setModal({ kind: 'confirm-logout' })}
                  >
                    {t('清除登录会话', 'Clear Session')}
                  </button>
                )}
              </div>

              {checkFeedback && (
                <CaNotice tone={checkFeedback.tone}>{checkFeedback.text}</CaNotice>
              )}
            </>
          )}

          <ReservedSlot minHeight={20} align="start" className="ca-inline-error-slot">
            {settingsError ? (
              <p className="ca-error-text" role="alert">
                {settingsError}
              </p>
            ) : null}
          </ReservedSlot>

          <div className="ca-form-actions" style={{ flexWrap: 'nowrap' }}>
            <button
              type="button"
              className="ca-btn"
              disabled={busy}
              onClick={() => setModal(null)}
            >
              {t('取消', 'Cancel')}
            </button>
            <button type="submit" className="ca-btn ca-btn-primary" disabled={busy} aria-busy={busy}>
              <LabelStack
                active={busy ? t('保存中…', 'Saving…') : t('保存数据源设置', 'Save Settings')}
                labels={[t('保存数据源设置', 'Save Settings'), t('保存中…', 'Saving…')]}
              />
            </button>
          </div>
        </form>
      </CaModal>

      {/* Modal 3: Manage Access for a Vaultwarden item */}
      <CaModal
        open={modal?.kind === 'grant' && Boolean(grantItem)}
        onOpenChange={open => {
          if (!open) {
            setGrantError('');
            setModal(null);
          }
        }}
        title={t(`管理授权 · ${grantItem?.label || grantItem?.secretRef || ''}`, `Manage Access · ${grantItem?.label || grantItem?.secretRef || ''}`)}
        description={t('勾选即刻生效，仅授权的 Bot 可在运行时读取此凭据。', 'Changes apply immediately. Only authorized Bots can read this credential at runtime.')}
        variant="drawer"
      >
        {grantItem && (
          <div className="ca-form-stack">
            <div className="ca-cred-box">
              <div className="ca-muted">
                {t(`账号：${grantItem.username || '（无）'}`, `Account: ${grantItem.username || '(none)'}`)}
              </div>
              <div className="ca-muted ca-mono">
                {t(`引用 ID：${grantItem.secretRef}`, `Ref ID: ${grantItem.secretRef}`)}
              </div>
            </div>

            {grantError && (
              <p className="ca-error-text" role="alert" style={{ margin: 0 }}>
                {grantError}
              </p>
            )}

            <BotTreeSelector
              devices={devices}
              bots={bots}
              selectedKeys={grantSelectedKeys}
              busyKeys={grantBusyKeys}
              disabled={busy || syncing || grantBusyKeys.size > 0}
              onToggleBot={(devId, bId, checked) =>
                void handleToggleItemGrant(grantItem, devId, bId, checked)
              }
            />

            <div className="ca-form-actions" style={{ flexWrap: 'nowrap' }}>
              <button type="button" className="ca-btn" onClick={() => setModal(null)}>
                {t('完成', 'Done')}
              </button>
            </div>
          </div>
        )}
      </CaModal>

      {/* Modal 4: Confirm Clear Vaultwarden Session */}
      <CaConfirmDialog
        open={modal?.kind === 'confirm-logout'}
        title={t('清除 Vaultwarden 登录会话', 'Clear Vaultwarden Session')}
        description={t('清除后中心将锁定并断开当前 Vaultwarden 会话，Bot 将无法读取凭据，直到重新输入主密码解锁。', 'Clearing the session locks and disconnects Vaultwarden. Bots cannot read credentials until you unlock with your master password again.')}
        confirmLabel={t('清除会话', 'Clear Session')}
        cancelLabel={t('返回设置', 'Back to Settings')}
        danger
        busy={busy}
        onCancel={() => {
          if (!busy) setModal({ kind: 'settings' });
        }}
        onConfirm={() => void handleConfirmLogoutVaultwarden()}
      />
    </div>
  );
}
