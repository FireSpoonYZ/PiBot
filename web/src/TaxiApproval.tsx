import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, AlertTriangle, Car, CheckCircle2, Clock, Loader2, RefreshCw } from 'lucide-react';
import { ActionBar, ActionSlip, Button, InlineNotice, type ActionSlipTone } from './components/ui';
import { createCenterApi } from './center-admin/transport';
import type { CenterTransport, TaxiPending, TaxiPendingSource } from './center-admin/types';
import {
  ACTIVE_SYNC_MS,
  INITIAL_TAXI_SNAPSHOT,
  canApprovePending,
  createTaxiApprovalController,
  describeError,
  flattenVendorData,
  formatRequestSection,
  normalizeTarget,
  targetScopeKey,
  taxiToolsSignature,
  type EntryRow,
  type OutcomeStatus,
  type TaxiApprovalController,
  type TaxiApprovalSnapshot,
  type TaxiApprovalTarget,
  type TaxiLiveSignal,
} from './taxiApprovalState';
import { LanguageOverride, useText } from './ui';
import './taxi-approval.css';

export type { TaxiApprovalTarget, TaxiLiveSignal, TaxiPending, TaxiPendingSource };

export interface TaxiApprovalProps {
  transport: CenterTransport | null | undefined;
  target: TaxiApprovalTarget | null | undefined;
  active?: boolean;
  disabled?: boolean;
  live?: TaxiLiveSignal | null;
  refreshKey?: number | string;
  variant?: 'inline' | 'standalone';
  className?: string;
  onVisibilityChange?: (visible: boolean) => void;
}

function formatExpiryClock(expiresAt: number, locale?: string): string {
  const date = new Date(expiresAt);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function DataRows({ rows }: { rows: EntryRow[] }) {
  if (!rows.length) return null;
  return (
    <dl className="taxi-approval-dl">
      {rows.map((row, idx) => (
        <div key={`${row.label}-${idx}`}><dt>{row.label}</dt><dd>{row.value}</dd></div>
      ))}
    </dl>
  );
}

export function TaxiApproval({
  transport,
  target,
  active = true,
  disabled = false,
  live = null,
  refreshKey,
  variant = 'inline',
  className = '',
  onVisibilityChange,
}: TaxiApprovalProps) {
  const t = useText();
  const language = useContext(LanguageOverride);
  const locale = language === 'en' ? 'en-US' : language === 'zh' ? 'zh-CN' : typeof navigator !== 'undefined' ? navigator.language : undefined;

  const targetKind = target?.kind ?? null;
  const deviceId = target?.kind === 'bot' ? target.deviceId : '';
  const botId = target?.kind === 'bot' ? target.botId : '';
  const conversationId = target?.kind === 'bot' ? target.conversationId : '';
  const proposalId = target?.kind === 'proposal' ? target.proposalId : '';

  const stableTarget = useMemo<TaxiApprovalTarget | null>(() => {
    if (targetKind === 'bot') return normalizeTarget({ kind: 'bot', deviceId, botId, conversationId });
    return targetKind === 'proposal' ? normalizeTarget({ kind: 'proposal', proposalId }) : null;
  }, [targetKind, deviceId, botId, conversationId, proposalId]);

  const targetKey = targetScopeKey(stableTarget);
  const api = useMemo(() => (transport ? createCenterApi(transport) : null), [transport]);

  const [snap, setSnap] = useState<TaxiApprovalSnapshot>(INITIAL_TAXI_SNAPSHOT);
  const controllerRef = useRef<TaxiApprovalController | null>(null);
  const latestRef = useRef({ active, disabled, t, onVisibilityChange });
  latestRef.current = { active, disabled, t, onVisibilityChange };

  // Create and dispose one monotonic-sequence controller per (api, targetKey) — safe under StrictMode.
  useEffect(() => {
    const ctrl = api && stableTarget
      ? createTaxiApprovalController({
          api,
          target: stableTarget,
          getT: () => latestRef.current.t,
          isActive: () => latestRef.current.active,
          isDisabled: () => latestRef.current.disabled,
          onChange: setSnap,
        })
      : null;
    controllerRef.current = ctrl;
    setSnap(INITIAL_TAXI_SNAPSHOT);
    return () => {
      ctrl?.dispose();
      if (controllerRef.current === ctrl) controllerRef.current = null;
    };
  }, [api, stableTarget, targetKey]);

  useEffect(() => () => latestRef.current.onVisibilityChange?.(false), []);

  // Trigger reads on mount, scope change, active/disabled recovery, refreshKey, and bot live signals.
  const liveSeen = Boolean(live);
  const liveBusy = Boolean(live?.busy);
  const liveLastEntryId = typeof live?.lastEntryId === 'number' && Number.isFinite(live.lastEntryId) ? live.lastEntryId : null;
  const taxiSig = taxiToolsSignature(live?.tools);

  const syncRef = useRef({
    ctrl: null as TaxiApprovalController | null,
    initialized: false,
    active,
    disabled,
    refreshKey,
    liveSeen: false,
    liveBusy: false,
    liveLastEntryId: null as number | null,
    taxiSig: '',
  });

  useEffect(() => {
    const ctrl = controllerRef.current;
    const prev = syncRef.current;
    const scopeChanged = prev.ctrl !== ctrl;
    if (taxiSig) ctrl?.markSeenTaxiSignal();

    const shouldFetch = scopeChanged
      ? true
      : !prev.initialized ||
        (!prev.active && active) ||
        (prev.disabled && !disabled) ||
        prev.refreshKey !== refreshKey ||
        (targetKind === 'bot' && (
          (Boolean(taxiSig) && taxiSig !== prev.taxiSig) ||
          (!prev.liveSeen && liveSeen && !liveBusy) ||
          (prev.liveBusy && !liveBusy) ||
          (prev.liveSeen && liveSeen && !liveBusy && liveLastEntryId !== null && liveLastEntryId !== prev.liveLastEntryId)
        ));

    const canFetch = Boolean(active && !disabled && ctrl);
    syncRef.current = {
      ctrl,
      initialized: scopeChanged ? canFetch : prev.initialized || canFetch,
      active,
      disabled,
      refreshKey,
      liveSeen: scopeChanged ? liveSeen : prev.liveSeen || liveSeen,
      liveBusy,
      liveLastEntryId,
      taxiSig,
    };

    if (canFetch && shouldFetch) void ctrl?.fetchPending();
  }, [api, stableTarget, targetKind, targetKey, active, disabled, refreshKey, liveSeen, liveBusy, liveLastEntryId, taxiSig]);

  // Foreground resume & reconnect listener while active.
  useEffect(() => {
    if (!active || disabled || !api || !stableTarget || typeof window === 'undefined') return;
    const onVisible = () => { if (typeof document === 'undefined' || document.visibilityState === 'visible') void controllerRef.current?.fetchPending(); };
    const onOnline = () => void controllerRef.current?.fetchPending();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [active, disabled, api, stableTarget]);

  // Single exact expiry timer + bounded 10s cross-device sync ONLY while an unexpired pending card is visible.
  const activePendingId = snap.pending?.id ?? null;
  const activeExpiresAt = snap.pending?.expiresAt ?? 0;

  useEffect(() => {
    if (!active || !activePendingId) return;
    const remaining = activeExpiresAt - Date.now();
    if (remaining <= 0) {
      controllerRef.current?.markExpired();
      if (!disabled) void controllerRef.current?.fetchPending();
      return;
    }
    const deadline = setTimeout(() => {
      controllerRef.current?.markExpired();
      if (latestRef.current.active && !latestRef.current.disabled) void controllerRef.current?.fetchPending();
    }, remaining);
    const sync = !disabled && snap.submitting === null
      ? setInterval(() => { if (Date.now() < activeExpiresAt) void controllerRef.current?.fetchPending(); }, ACTIVE_SYNC_MS)
      : null;
    return () => {
      clearTimeout(deadline);
      if (sync !== null) clearInterval(sync);
    };
  }, [active, disabled, activePendingId, activeExpiresAt, snap.submitting]);

  const { pending, outcome, notice, readError, loaded, reading, submitting, seenTaxiSignal, expired, armed } = snap;
  const requestView = useMemo(() => (pending?.action === 'create' ? formatRequestSection(pending.request, t) : { rows: [] }), [pending, t]);
  const detailView = useMemo(
    () => flattenVendorData(pending?.details, t, { cancelFeeContext: pending?.action === 'confirmCancel' }),
    [pending, t],
  );
  const orderView = useMemo(
    () => (pending?.action === 'confirmCancel' ? flattenVendorData(pending.order, t) : { rows: [], hasValue: false }),
    [pending, t],
  );
  const cancelOrderView = useMemo(
    () => (pending?.action === 'cancel' ? flattenVendorData(pending.order ?? pending.details, t) : { rows: [], hasValue: false }),
    [pending, t],
  );
  const canApprove = useMemo(() => canApprovePending(pending, t), [pending, t]);

  const showError = Boolean(readError) && (variant === 'standalone' || seenTaxiSignal || pending !== null || outcome !== null);
  const visible = variant === 'standalone' || pending !== null || outcome !== null || showError;
  useEffect(() => { latestRef.current.onVisibilityChange?.(visible); }, [visible]);
  if (!visible) return null;

  const isStandalone = variant === 'standalone';
  const rootClass = ['taxi-approval', isStandalone ? 'is-standalone' : 'is-inline', className].filter(Boolean).join(' ');
  const refreshButton = api && stableTarget ? (
    <Button
      variant="ghost"
      size="sm"
      className={`taxi-approval-refresh${reading ? ' is-spinning' : ''}`}
      disabled={!active || disabled || reading || submitting !== null}
      aria-label={t('刷新打车确认状态', 'Refresh ride confirmation')}
      leadingIcon={<RefreshCw aria-hidden="true" />}
      onClick={() => void controllerRef.current?.fetchPending()}
    >
      {t('刷新', 'Refresh')}
    </Button>
  ) : null;

  if (pending) {
    const isConfirmCancel = pending.action === 'confirmCancel';
    const isCancel = pending.action === 'cancel' || isConfirmCancel;
    const title = pending.action === 'create'
      ? t('确认高德叫车', 'Confirm Amap ride')
      : pending.action === 'cancel'
        ? t('确认取消打车订单', 'Confirm ride cancellation')
        : t('再次确认取消订单', 'Confirm cancellation again');
    const meta = pending.source.kind === 'oauth'
      ? t(`外部授权客户端（${pending.source.clientId}）发起 · 点击确认将直接提交，可能产生费用`, `Requested by external client (${pending.source.clientId}) · Confirming submits directly and may incur charges`)
      : t('本人核对后单次提交给高德，可能产生费用', 'Submitted once to Amap upon confirmation; charges may apply');
    const confirmLabel = pending.action === 'create'
      ? t('确认下单', 'Confirm ride')
      : pending.action === 'cancel'
        ? t('确认取消', 'Confirm cancel')
        : t('接受并继续取消', 'Accept & confirm cancel');
    const locked = !active || disabled || submitting !== null || expired || !armed;

    return (
      <ActionSlip
        tone={isConfirmCancel ? 'danger' : 'attention'}
        compact={!isStandalone}
        className={rootClass}
        role="region"
        ariaLabel={title}
        icon={isConfirmCancel ? <AlertTriangle aria-hidden="true" /> : <Car aria-hidden="true" />}
        title={title}
        status={
          <span className="taxi-approval-expiry">
            {expired ? t('已过期', 'Expired') : <><Clock aria-hidden="true" />{t(`有效至 ${formatExpiryClock(pending.expiresAt, locale)}`, `Valid until ${formatExpiryClock(pending.expiresAt, locale)}`)}</>}
          </span>
        }
        meta={meta}
        headerExtra={refreshButton}
        footer={
          <ActionBar key={pending.id} align="end" className="taxi-approval-footer">
            {!armed ? <span className="taxi-approval-guard" role="status">{t('方案已更新，请核对后操作', 'Updated — review before confirming')}</span> : null}
            <Button variant="secondary" size={isStandalone ? 'md' : 'sm'} disabled={locked} loading={submitting === 'reject'} onClick={() => void controllerRef.current?.decide(pending, false)}>
              {submitting === 'reject' ? t('处理中…', 'Declining…') : isCancel ? t('不取消', 'Keep ride') : t('拒绝', 'Decline')}
            </Button>
            <Button variant={isCancel ? 'danger' : 'primary'} size={isStandalone ? 'md' : 'sm'} disabled={locked || !canApprove} loading={submitting === 'approve'} onClick={() => void controllerRef.current?.decide(pending, true)}>
              {submitting === 'approve' ? t('提交中…', 'Submitting…') : confirmLabel}
            </Button>
          </ActionBar>
        }
      >
        <div className="taxi-approval-body">
          {disabled ? <InlineNotice tone="warning" description={t('中心连接暂时中断，恢复后可继续核对与操作。', 'Center connection interrupted. Actions resume once reconnected.')} /> : null}
          {readError ? <InlineNotice tone="error" description={describeError(readError, t)} /> : null}
          {notice ? <InlineNotice tone={notice.tone} description={notice.text} /> : null}
          {expired ? <InlineNotice tone="warning" description={t('此方案已超过确认时限，请点击刷新核对或重新发起。', 'This proposal has expired. Refresh to check or request a new quote.')} /> : null}
          {!canApprove ? <InlineNotice tone="warning" description={t('高德未返回可核对的方案或确认内容，无法确认提交，请拒绝或在高德 App 核实。', 'Amap returned no verifiable plan or confirmation details. Decline or verify in the Amap app.')} /> : null}

          {pending.action === 'create' && (requestView.route || requestView.rows.length > 0) ? (
            <div className="taxi-approval-block">
              <span className="taxi-approval-block-title">{t('本次行程条件', 'Ride request')}</span>
              {requestView.route ? <p className="taxi-approval-route">{requestView.route}</p> : null}
              <DataRows rows={requestView.rows} />
            </div>
          ) : null}
          {pending.action === 'create' && detailView.rows.length > 0 ? (
            <div className="taxi-approval-block">
              <span className="taxi-approval-block-title">{t('高德返回方案与报价', 'Amap quote & plan details')}</span>
              <DataRows rows={detailView.rows} />
            </div>
          ) : null}
          {pending.action === 'cancel' && cancelOrderView.rows.length > 0 ? (
            <div className="taxi-approval-block">
              <span className="taxi-approval-block-title">{t('待取消订单', 'Order to cancel')}</span>
              <DataRows rows={cancelOrderView.rows} />
            </div>
          ) : null}
          {isConfirmCancel && detailView.rows.length > 0 ? (
            <div className="taxi-approval-block is-danger" role="status">
              <span className="taxi-approval-block-title">{t('高德二次确认内容', 'Amap cancellation confirmation')}</span>
              <DataRows rows={detailView.rows} />
            </div>
          ) : null}
          {isConfirmCancel && orderView.rows.length > 0 ? (
            <div className="taxi-approval-block">
              <span className="taxi-approval-block-title">{t('目标订单', 'Order')}</span>
              <DataRows rows={orderView.rows} />
            </div>
          ) : null}
        </div>
      </ActionSlip>
    );
  }

  if (outcome) {
    const isCancelAction = outcome.action === 'cancel' || outcome.action === 'confirmCancel';
    const receipts: Record<OutcomeStatus, { tone: ActionSlipTone; title: string; message: string; icon: ReactNode }> = {
      submitted: {
        tone: 'live',
        title: isCancelAction ? t('已提交取消请求', 'Cancellation submitted') : t('已提交给高德', 'Submitted to Amap'),
        message: isCancelAction
          ? t('取消请求已发送给高德，请在高德 App 或通过 Bot 查单核实最终状态。', 'Cancellation sent to Amap. Verify final status in Amap or via Bot order lookup.')
          : t('叫车请求已提交给高德，请在高德 App 或通过 Bot 查询接单与行程状态。', 'Ride request submitted to Amap. Check driver and trip status in Amap or ask your Bot.'),
        icon: <CheckCircle2 aria-hidden="true" />,
      },
      rejected: {
        tone: 'neutral',
        title: isCancelAction ? t('已保留订单', 'Cancellation declined') : t('已拒绝打车请求', 'Ride request declined'),
        message: t('本次请求已拒绝，未向高德提交。', 'This request was declined and nothing was submitted to Amap.'),
        icon: <AlertCircle aria-hidden="true" />,
      },
      unknown: {
        tone: 'attention',
        title: t('提交结果不确定', 'Submission outcome uncertain'),
        message: t('无法确认高德是否已受理此次请求。请先在高德 App 核实订单状态，切勿重复下单或重复提交。', 'Could not confirm whether Amap processed this request. Verify in Amap first and do not resubmit.'),
        icon: <AlertTriangle aria-hidden="true" />,
      },
      failed: {
        tone: 'danger',
        title: t('请求未提交成功', 'Request failed'),
        message: t('高德未受理此次请求（请确认已在高德 App 开通安全录音录像与免密支付），请在高德 App 核实订单状态。', 'Amap did not accept the request (verify safety recording and payment authorizations in Amap). Check order status in Amap.'),
        icon: <AlertCircle aria-hidden="true" />,
      },
      gone: {
        tone: 'neutral',
        title: t('待确认请求已失效', 'Request no longer pending'),
        message: t('此请求已过期、已更新或已在其他端处理。请在高德 App 或查单核实，切勿重复提交。', 'This request expired, was updated, or was handled elsewhere. Verify in Amap before taking action.'),
        icon: <AlertCircle aria-hidden="true" />,
      },
    };
    const item = receipts[outcome.status];
    return (
      <ActionSlip
        tone={item.tone}
        compact={!isStandalone}
        className={rootClass}
        role="status"
        ariaLabel={item.title}
        icon={item.icon}
        title={item.title}
        headerExtra={isStandalone ? refreshButton : undefined}
        footer={!isStandalone ? (
          <ActionBar align="end" className="taxi-approval-footer">
            <Button variant="secondary" size="sm" onClick={() => controllerRef.current?.clearOutcome()}>{t('知道了', 'Dismiss')}</Button>
          </ActionBar>
        ) : undefined}
      >
        <p className="taxi-approval-text">{item.message}</p>
      </ActionSlip>
    );
  }

  if (showError) {
    return (
      <ActionSlip
        tone="danger"
        compact={!isStandalone}
        className={rootClass}
        role="alert"
        ariaLabel={t('打车确认状态异常', 'Ride confirmation error')}
        icon={<AlertCircle aria-hidden="true" />}
        title={t('无法核对打车确认', 'Unable to verify ride request')}
        footer={
          <ActionBar align="end" className="taxi-approval-footer">
            {!isStandalone ? <Button variant="ghost" size="sm" onClick={() => controllerRef.current?.clearReadError()}>{t('关闭', 'Dismiss')}</Button> : null}
            {api && stableTarget ? (
              <Button variant="secondary" size={isStandalone ? 'md' : 'sm'} disabled={!active || disabled || reading} loading={reading} onClick={() => void controllerRef.current?.fetchPending()}>
                {t('刷新核对', 'Refresh')}
              </Button>
            ) : null}
          </ActionBar>
        }
      >
        <p className="taxi-approval-text">{describeError(readError, t)}</p>
      </ActionSlip>
    );
  }

  const standaloneTitle = !stableTarget || !api
    ? t('无效的打车确认链接', 'Invalid ride confirmation link')
    : !loaded && (reading || disabled)
      ? t('高德打车确认', 'Amap ride confirmation')
      : t('未找到待确认的打车请求', 'No pending ride request');

  return (
    <ActionSlip
      tone="neutral"
      className={rootClass}
      role="status"
      icon={<Car aria-hidden="true" />}
      title={standaloneTitle}
      headerExtra={stableTarget && api && (loaded || (!reading && !disabled)) ? refreshButton : undefined}
    >
      <div className="taxi-approval-body">
        {!stableTarget || !api ? (
          <p className="taxi-approval-text">{t('缺少有效的请求标识或中心连接，请返回发起端重新获取确认链接。', 'Missing a valid request identifier or Center connection. Request a fresh link from the client.')}</p>
        ) : !loaded && reading ? (
          <p className="taxi-approval-loading"><Loader2 className="taxi-approval-spin" aria-hidden="true" /><span>{t('正在核对本次打车请求…', 'Loading ride request details…')}</span></p>
        ) : (
          <>
            {disabled ? <InlineNotice tone="warning" description={t('中心连接暂时中断，恢复后可核对本次打车请求。', 'Center connection interrupted. Ride details will refresh once reconnected.')} /> : null}
            {loaded ? <p className="taxi-approval-text">{t('该确认请求可能已超过 5 分钟有效期、已被更新或已在其他端处理。请在高德 App 或发起端核实订单状态，勿重复提交。', 'This confirmation may have expired (5-minute limit), been replaced, or been handled elsewhere. Check Amap or your client before retrying.')}</p> : null}
          </>
        )}
      </div>
    </ActionSlip>
  );
}
