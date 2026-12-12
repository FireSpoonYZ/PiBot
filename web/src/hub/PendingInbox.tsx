import { sameBrokerTarget } from '../connection/identity.ts';
// 当前档案的发送记录：合并目标设备，保留卡片与折叠历史。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, ChevronUp, Inbox, MessageSquare, Users, Bot } from 'lucide-react';
import type { PendingRecord } from '../../../host-core/index.js';
import type { DesktopUiIntent } from '../../../host-core/desktop-client.js';
import type { DesktopIdentity, DesktopPanelApi } from '../connection/types.ts';
import {
  pendingActionLabel, pendingIntentInProfile, pendingIntentLabel, pendingIntentPolicy, pendingRecordLabel,
  pendingRecordPolicy, pendingViewStates, readPendingInboxPage, runPendingIntentAction, runPendingRecordAction,
  type PendingInboxPage, type PendingIntentAction, type PendingRecordAction,
} from '../connection/pendingRecords.ts';
import type { DevicesDirectoryItem } from '../../../host-core/index.js';
import type { ScopeConversation } from '../gbot-ui';
import type { UnifiedBotItem } from './shared';
import { GrokBotAvatar, resolveBotAvatarPreset } from '../GrokBotAvatar';
import { botAvatarKey } from '../botAvatarSync';
import { Button, ConfirmDialog, InlineBanner } from '../components/ui';
import { errorText, humanizeError, splitErrorCode, useText } from '../ui';
import './pending.css';

interface Props {
  api: DesktopPanelApi | null;
  identity: DesktopIdentity | null;
  transportConnected: boolean;
  devices: DevicesDirectoryItem[];
  bots: UnifiedBotItem[];
  rooms: ScopeConversation[];
  onOpenSettings(): void;
}

/** 卡片副标题时间：当天时:分、昨天、7 天内星期、其余月/日（沿用 ConversationRow 约定）。 */
function formatWhen(iso: string, yesterday: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const date = new Date(ms);
  const now = new Date();
  const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((dayStart(now) - dayStart(date)) / 86_400_000);
  if (days <= 0) return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (days === 1) return yesterday;
  if (days < 7) return date.toLocaleDateString([], { weekday: 'short' });
  return date.toLocaleDateString([], {
    month: 'numeric',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: '2-digit' as const }),
  });
}

export function PendingInbox({ api, identity, transportConnected, devices, bots, rooms, onOpenSettings }: Props): ReactNode {
  const t = useText();
  const [errors, setErrors] = useState(() => new Map<string | null, string>());
  const [reloadTick, setReloadTick] = useState(0);
  const [loaded, setLoaded] = useState<{ api: DesktopPanelApi; key: string; page: PendingInboxPage } | null>(null);
  const [busy, setBusy] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  const [cancelTarget, setCancelTarget] = useState<PendingRecord | null>(null);
  const epochRef = useRef(0);
  const inFlightRef = useRef(false);
  const intents = useSyncExternalStore(
    useCallback((listener: () => void) => api?.subscribe(listener) ?? (() => {}), [api]),
    () => api?.snapshot?.state.intents ?? null,
  );
  const deviceIds = devices.map(d => d.deviceId);
  const fetchKey = api && identity && sameBrokerTarget(api.identity, identity)
    ? JSON.stringify([identity.profileId, identity.kind, identity.targetDeviceId, identity.generation,
        identity.kind === 'relay' ? deviceIds : [], reloadTick]) : '';
  const page = fetchKey && loaded && loaded.api === api && loaded.key === fetchKey ? loaded.page : null;
  const loading = !!fetchKey && !page;
  const viewRef = useRef<{ api: Props['api']; key: string; online: boolean; historyOpen: boolean; page: PendingInboxPage | null } | null>(null);
  useLayoutEffect(() => {
    viewRef.current = { api, key: fetchKey, online: transportConnected, historyOpen: doneOpen, page };
    return () => { viewRef.current = null; };
  }, [api, fetchKey, transportConnected, doneOpen, page]);
  const currentView = () => {
    const view = viewRef.current;
    return !!fetchKey && !!view && view.api === api && view.key === fetchKey && sameBrokerTarget(api?.identity ?? null, identity);
  };

  async function loadPage(current: () => boolean, previous?: PendingInboxPage): Promise<void> {
    if (!api || !identity || !current()) return;
    const next = await readPendingInboxPage(api, identity, deviceIds, previous);
    if (next && current()) setLoaded({ api, key: fetchKey, page: next });
  }
  useEffect(() => {
    const epoch = ++epochRef.current;
    setLoaded(null);
    setErrors(new Map());
    setCancelTarget(null);
    void loadPage(() => epochRef.current === epoch && currentView());
    return () => { epochRef.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, fetchKey]);

  async function runExclusive(id: string | null, action: (current: () => boolean) => Promise<void>): Promise<void> {
    if (!viewRef.current?.page || !currentView() || inFlightRef.current) return;
    const epoch = epochRef.current;
    const current = () => epochRef.current === epoch && currentView();
    inFlightRef.current = true;
    setBusy(true);
    setErrors(prev => { const next = new Map(prev); next.delete(id); return next; });
    try {
      await action(current);
    } catch (e) {
      if (current()) setErrors(prev => new Map(prev).set(id, errorText(e)));
    } finally {
      inFlightRef.current = false;
      if (viewRef.current) setBusy(false);
    }
  }

  function run(item: PendingRecord, op: PendingRecordAction): Promise<void> {
    return runExclusive(item.id, async current => {
      if (!api || !viewRef.current?.page?.items.includes(item)) return;
      const target = api.identityForTarget(item.targetDeviceId);
      const updated = await runPendingRecordAction(api, target, item, op,
        () => current() && (op === 'pending_cancel' || viewRef.current?.online === true));
      if (updated === undefined || !current()) return;
      setLoaded(prev => {
        if (!prev || prev.api !== api || prev.key !== fetchKey) return prev;
        const items = updated === null ? prev.page.items.filter(it => it.id !== item.id)
          : prev.page.items.map(it => it.id === item.id ? updated : it);
        return { ...prev, page: { ...prev.page, items } };
      });
    });
  }

  function runIntent(intent: DesktopUiIntent, action: PendingIntentAction): Promise<void> {
    return runExclusive(intent.id, async current => {
      if (!api || !identity || !pendingIntentInProfile(intent, identity)) return;
      const target = api.identityForTarget(intent.targetDeviceId);
      const result = await runPendingIntentAction(api, target, intent, action, row => current() && pendingIntentInProfile(row, identity) &&
        (action !== 'confirm' || viewRef.current?.online === true) &&
        (pendingIntentPolicy(row, api.snapshot?.state.intents).view === 'attention' || viewRef.current?.historyOpen === true));
      if (result === 'not-found' && current()) {
        setErrors(prev => new Map(prev).set(intent.id, t('暂时无法确认创建结果。', 'Could not confirm creation result yet.')));
      }
    });
  }

  const deviceName = (deviceId: string): string => devices.find(d => d.deviceId === deviceId)?.displayName ||
    (identity?.kind === 'local' ? t('本机', 'Local') : deviceId);
  const retry = () => setReloadTick(v => v + 1);
  const offline = !transportConnected;
  const profileIntents = fetchKey && identity ? intents?.filter(it => pendingIntentInProfile(it, identity)) ?? [] : [];
  const needIntents = profileIntents.filter(it => pendingIntentPolicy(it, profileIntents).view === 'attention');
  const doneIntents = profileIntents.filter(it => pendingIntentPolicy(it, profileIntents).view === 'history');
  const needItems = page?.items.filter(it => pendingViewStates.attention.includes(it.state)) ?? [];
  const doneItems = page?.items.filter(it => pendingViewStates.history.includes(it.state)) ?? [];
  const doneCount = doneItems.length + doneIntents.length;
  const hasMore = !!page?.cursors.size;
  const isEmpty = !hasMore && needItems.length === 0 && needIntents.length === 0 && doneCount === 0;
  let loadError = page ? errors.get(null) ?? '' : '';
  if (page?.failures.size) {
    const parsed = splitErrorCode(page.failures.values().next().value);
    loadError = [parsed.code, parsed.message].filter(Boolean).join(': ') || t('加载待发送消息失败', 'Failed to load pending messages');
  }

  const renderError = (id: string): ReactNode => {
    const raw = errors.get(id);
    if (!raw) return null;
    const parsed = humanizeError(raw, t);
    return <p className="pending-card-error" role="alert">{parsed?.title ?? raw}</p>;
  };

  const renderRecord = (item: PendingRecord): ReactNode => {
    const bot = item.kind === 'primary'
      ? bots.find(b => b.deviceId === item.targetDeviceId && b.botId === item.botId && (b.hostKind === 'local' ||
          (b.remoteIdentity?.profileId === identity?.profileId && b.remoteIdentity?.kind === identity?.kind)))
      : undefined;
    const room = item.kind === 'room'
      ? rooms.find(r => r.scope.scope.scopeId === item.scopeId && r.identity.profileId === identity?.profileId && r.identity.kind === identity?.kind)
      : undefined;
    const title = item.kind === 'primary'
      ? (bot?.role || t('已删除的 Bot', 'Deleted Bot'))
      : (room?.title || t('群聊', 'Group chat'));
    const time = formatWhen(item.updatedAt || item.createdAt, t('昨天', 'Yesterday'));
    const message = Array.from(item.text ?? '');

    const { status, primary, canCancel } = pendingRecordPolicy(item);
    let statusLine = pendingRecordLabel(item, t);
    if (status === 'rejected' && item.lastError) {
      const parsed = humanizeError(item.lastError.code + ': ' + item.lastError.outcome, t);
      if (parsed?.title) statusLine += t('：', ': ') + parsed.title;
    }
    const tone = status === 'rejected' ? 'error' : status === 'accepted' ? 'ok' : status === 'pending' ? 'todo'
      : status === 'cancelled' ? 'cancelled' : 'warn';
    const primaryBtn = primary && (
      <button type="button" className="grok-done-pill-btn" disabled={busy || offline}
        onClick={() => void run(item, primary)}>
        {pendingActionLabel(primary, item, t)}
      </button>
    );
    const secondaryBtn = canCancel && (
      <button type="button" className="hub-outline-btn" disabled={busy} onClick={() => setCancelTarget(item)}>
        {t('取消发送', 'Cancel send')}
      </button>
    );

    return (
      <div key={item.id} className="pending-card">
        <div className="pending-card-avatar">
          {item.kind === 'primary' ? (
            bot ? (
              <GrokBotAvatar
                preset={resolveBotAvatarPreset(botAvatarKey(bot), bot.role, bot.isPrimary)}
                roleName={bot.role}
                isPrimary={bot.isPrimary}
                size={44}
              />
            ) : (
              <span className="pending-card-fallback-icon" aria-hidden="true"><MessageSquare size={22} /></span>
            )
          ) : (
            <span className="pending-card-fallback-icon" aria-hidden="true"><Users size={22} /></span>
          )}
        </div>
        <div className="pending-card-main">
          <div className="pending-card-head">
            <span className="pending-card-title">{title}</span>
            {time && <span className="pending-card-time tabular-nums">{time}</span>}
          </div>
          <span className="pending-card-subtitle">{deviceName(item.targetDeviceId)}</span>
          {message.length > 80 ? (
            <details className="pending-message">
              <summary>
                <span className="pending-preview">{message.slice(0, 80).join('')}…</span>
                <span className="pending-expand">{t('查看全文', 'Show more')}</span>
                <span className="pending-collapse">{t('收起', 'Show less')}</span>
              </summary>
              <p className="pending-card-text">{item.text}</p>
            </details>
          ) : item.text && <p className="pending-card-text">{item.text}</p>}
          <div className="pending-card-foot">
            <span className={'pending-card-status is-' + tone} role={tone === 'error' ? 'alert' : 'status'}>{statusLine}</span>
            {(primaryBtn || secondaryBtn) && <div className="pending-card-actions">{secondaryBtn}{primaryBtn}</div>}
          </div>
          {renderError(item.id)}
        </div>
      </div>
    );
  };

  const renderIntent = (intent: DesktopUiIntent): ReactNode => {
    const params = intent.params as { role?: string; title?: string; input?: { title?: string } };
    const name =
      intent.method === 'createBot' ? (params.role || t('Bot', 'Bot'))
      : intent.method === 'deleteScope' ? t('群聊', 'Group chat')
      : (params.title || params.input?.title || t('群聊', 'Group chat'));
    const title =
      intent.method === 'createBot' ? t('创建 Bot「' + name + '」', 'Create Bot "' + name + '"')
      : intent.method === 'createScope' ? t('创建群聊「' + name + '」', 'Create group "' + name + '"')
      : intent.method === 'updateScope' ? t('更新群聊「' + name + '」', 'Update group "' + name + '"')
      : t('解散群聊', 'Dissolve group');

    const { status, action } = pendingIntentPolicy(intent, profileIntents);
    const tone = status === 'responded' || status === 'verified-retry' || status === 'retry-proof' ? 'ok' : status === 'unconfirmed' ? 'warn' : 'error';
    const hint = status === 'unconfirmed' && !action && (
      <span className="pending-card-hint">{t('稍后到群聊里看看', 'Check the group later')}</span>
    );
    const primaryBtn = action && (
      <button type="button" className={action === 'confirm' ? 'grok-done-pill-btn' : 'hub-outline-btn'}
        disabled={busy || (action === 'confirm' && offline)} onClick={() => void runIntent(intent, action)}>
        {action === 'confirm-group' ? t('用建群回执确认', 'Confirm from group receipt') : action === 'confirm' ? t('检查是否完成', 'Check if done') : t('移除', 'Remove')}
      </button>
    );
    return (
      <div key={intent.id} className="pending-card">
        <div className="pending-card-avatar">
          <span className="pending-card-fallback-icon" aria-hidden="true">{intent.method === 'createBot' ? <Bot size={22} /> : <Users size={22} />}</span>
        </div>
        <div className="pending-card-main">
          <div className="pending-card-head">
            <span className="pending-card-title">{title}</span>
          </div>
          <span className="pending-card-subtitle">{deviceName(intent.targetDeviceId)}</span>
          <div className="pending-card-foot">
            <span
              className={'pending-card-status is-' + tone}
              role={tone === 'error' ? 'alert' : 'status'}
            >
              {pendingIntentLabel(status, t)}
            </span>
            {hint}
            {primaryBtn && <div className="pending-card-actions">{primaryBtn}</div>}
          </div>
          {renderError(intent.id)}
        </div>
      </div>
    );
  };

  if (loading) {
    return (
      <div
        className="pending-inbox"
        role="status"
        aria-busy="true"
        aria-label={t('正在加载待发送消息…', 'Loading pending messages…')}
      >
        {[0, 1, 2].map(idx => (
          <div key={idx} className="pending-card is-skeleton" aria-hidden="true">
            <div className="pending-card-avatar">
              <span className="pending-skeleton-avatar" />
            </div>
            <div className="pending-card-main">
              <span className="pending-skeleton-line is-title" />
              <span className="pending-skeleton-line is-body" />
              <span className="pending-skeleton-line is-foot" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (api && loadError && isEmpty) {
    const parsedLoadError = humanizeError(loadError, t);
    return (
      <div className="pending-inbox">
        <InlineBanner
          tone="danger"
          role="alert"
          title={t('加载待发送消息失败', 'Failed to load pending messages')}
          detail={parsedLoadError?.title ?? loadError}
          actions={
            <Button variant="secondary" size="sm" onClick={retry}>
              {t('重试', 'Retry')}
            </Button>
          }
        />
      </div>
    );
  }

  if (!api || isEmpty) {
    return (
      <section className="pending-inbox-empty grok-card-group grok-schedule-empty" role="status">
        <Inbox size={36} className="grok-row-icon" aria-hidden="true" />
        <h4>{api ? t('暂无待发消息', 'No pending messages') : t('连接中心后查看待发消息', 'Connect to Center to view pending messages')}</h4>
        {!api && (
          <button type="button" className="grok-done-pill-btn" onClick={onOpenSettings}>
            {t('去设置', 'Open Settings')}
          </button>
        )}
      </section>
    );
  }

  const parsedLoadError = loadError ? humanizeError(loadError, t) : null;
  const activeCancelTarget = cancelTarget && needItems.includes(cancelTarget) ? cancelTarget : null;
  const cancelPreview = (() => {
    const raw = activeCancelTarget?.text?.trim().replace(/\s+/g, ' ') ?? '';
    if (!raw) return '';
    const chars = Array.from(raw);
    return chars.length > 40 ? `${chars.slice(0, 40).join('')}…` : raw;
  })();

  return (
    <div className="pending-inbox">
      {loadError && (
        <InlineBanner
          tone="danger"
          role="alert"
          compact
          title={t('部分待发送消息加载失败', 'Some pending messages failed to load')}
          detail={parsedLoadError?.title ?? loadError}
          actions={
            <Button variant="secondary" size="sm" onClick={retry}>
              {t('重试', 'Retry')}
            </Button>
          }
        />
      )}
      {offline && (
        <InlineBanner
          tone="attention"
          role="status"
          compact
          title={t('当前未联网', 'Offline')}
          detail={t('可以取消待发消息，联网后才能发送或核对。', 'You can cancel queued messages now, and send or check delivery once back online.')}
        />
      )}
      {(needItems.length > 0 || needIntents.length > 0) && (
        <h3 className="grok-section-label">{t(`待处理 · ${needItems.length + needIntents.length}`, `Needs attention · ${needItems.length + needIntents.length}`)}</h3>
      )}
      {needItems.map(renderRecord)}
      {needIntents.map(renderIntent)}
      {doneCount > 0 && (
        <section className="pending-done">
          <button type="button" className="pending-done-toggle" onClick={() => setDoneOpen(o => !o)}
            aria-expanded={doneOpen}>
            {doneOpen ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
            <span>{t(`历史记录（${doneCount}）`, `History (${doneCount})`)}</span>
          </button>
          {doneOpen && (
            <>
              {doneItems.map(renderRecord)}
              {doneIntents.map(renderIntent)}
            </>
          )}
        </section>
      )}
      {page && hasMore && (
        <button type="button" className="hub-outline-btn" disabled={busy}
          onClick={() => void runExclusive(null, current => loadPage(current, page))}>
          {t('加载更多', 'Load more')}
        </button>
      )}
      <ConfirmDialog
        open={activeCancelTarget !== null}
        title={t('取消发送这条消息？', 'Cancel this message?')}
        description={
          cancelPreview
            ? t(`「${cancelPreview}」将不会发送。此操作无法撤销。`, `"${cancelPreview}" will not be sent. This cannot be undone.`)
            : t('这条消息将不会发送。此操作无法撤销。', 'This message will not be sent. This cannot be undone.')
        }
        danger
        busy={busy}
        confirmLabel={t('取消发送', 'Cancel send')}
        cancelLabel={t('保留消息', 'Keep message')}
        onCancel={() => {
          if (!busy) setCancelTarget(null);
        }}
        onConfirm={() => {
          if (!activeCancelTarget || busy) return;
          const target = activeCancelTarget;
          setCancelTarget(null);
          void run(target, 'pending_cancel');
        }}
      />
    </div>
  );
}
