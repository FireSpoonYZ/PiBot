// Shared Google & Bot Browser interactive chat cards rendered inside ToolPresentationCard.
// Reused by both Desktop (ChatTranscript) and Android/Mobile (ChatScreen).
// Security invariants:
// - Never treat model plain text as proof of Google OAuth completion.
// - Never accept Client Secret, OAuth codes, or callback URLs via chat messages.
// - Account selection determines only the target shared account for this request, never per-Bot authorization.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Globe,
  Hand,
  RefreshCw,
  UserCheck,
} from 'lucide-react';
import { googleOAuthClientsUrl } from '../../../center-contract/google-workspace.js';
import { openExternalUrl } from '../center-admin/openExternalUrl';
import { ActionSlip, InlineBanner, type ActionSlipTone } from '../components/ui';
import { useText } from '../ui';
import { checkGoogleAccount, classifyGoogleError, fetchGoogleStatus } from './googleClient';
import {
  googleAdminTrustRequestText,
  googleFixLabel,
  googleInvalidClientGuidance,
  googleReadinessFace,
  googleServiceLabel,
} from './googleCopy';
import { GoogleSignInFlow } from './GoogleSignInFlow';
export { GoogleSetupCard, type GoogleSetupCardProps } from './GoogleSetupCard';
import type {
  GoogleAccountSelectPresentation,
  GoogleBrowserTakeoverPresentation,
  GoogleChatCardContext,
  GoogleReadinessPresentation,
  GoogleStatusSnapshot,
} from './types';
import './google-ui.css';

export function GoogleAccountSelectCard({
  presentation,
  active,
  disabled,
  googleContext,
}: {
  presentation: GoogleAccountSelectPresentation;
  active: boolean;
  disabled?: boolean;
  googleContext?: GoogleChatCardContext;
}) {
  const t = useText();
  const mountedRef = useRef(true);
  const [localSelection, setSelectedEmail] = useState<string | null>(null);
  const [localCancellation, setCancelled] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const selectedEmail = presentation.selectedEmail ?? localSelection;
  const cancelled = localCancellation || presentation.status === 'cancelled';
  const canInteract = active && !disabled && !selectedEmail && !cancelled &&
    presentation.status !== 'selected' && Boolean(googleContext?.onSelectGoogleAccount);
  const accounts = presentation.accounts ?? [];

  const handleChoose = async (email: string) => {
    if (!canInteract || submitting || !googleContext?.onSelectGoogleAccount) return;
    setSubmitting(true);
    setError('');
    try {
      await googleContext.onSelectGoogleAccount({
        email,
        requestId: presentation.requestId,
        installationId: presentation.installationId,
        conversationId: presentation.conversationId,
      });
      if (mountedRef.current) setSelectedEmail(email);
    } catch (cause) {
      if (mountedRef.current) setError(classifyGoogleError(cause).message);
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (!canInteract || submitting || !googleContext?.onSelectGoogleAccount) return;
    setSubmitting(true);
    setError('');
    try {
      await googleContext.onSelectGoogleAccount({
        email: '',
        requestId: presentation.requestId,
        installationId: presentation.installationId,
        conversationId: presentation.conversationId,
        cancelled: true,
      });
      if (mountedRef.current) setCancelled(true);
    } catch (cause) {
      if (mountedRef.current) setError(classifyGoogleError(cause).message);
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const statusText = selectedEmail
    ? (presentation.requestId ? t(`已选择 ${selectedEmail}`, `Selected ${selectedEmail}`) : t('已填入草稿，发送后继续', 'Draft ready — send to continue'))
    : cancelled
      ? t('已取消', 'Cancelled')
      : canInteract
        ? t('请选择本次账号', 'Choose account')
        : t('历史记录（只读）', 'Read-only');

  const slipTone: ActionSlipTone = selectedEmail
    ? 'live'
    : cancelled
      ? 'neutral'
      : canInteract
        ? 'info'
        : 'neutral';

  return (
    <ActionSlip
      className="gws-slip"
      tone={slipTone}
      ariaLabel={t('选择本次使用的 Google 账号', 'Choose Google account')}
      icon={<UserCheck size={16} aria-hidden="true" />}
      title={t('这次用哪个 Google 账号？', 'Which Google account for this request?')}
      status={<span role="status">{statusText}</span>}
      footer={
        canInteract ? (
          <button
            type="button"
            className="gws-btn is-ghost is-xs"
            disabled={submitting}
            onClick={() => void handleCancel()}
          >
            {t('取消本次操作', 'Cancel')}
          </button>
        ) : undefined
      }
    >
      <div className="gws-slip-body">
        <p className="gws-muted">
          {presentation.reason || t('Center 已连接多个 Google 账号且本次请求未指明目标账号。此选择仅用于本次操作，不是逐 Bot 授权。', 'Multiple shared Google accounts are connected and this request did not specify one. This choice applies to this action only — it is not per-Bot authorization.')}
        </p>

        {presentation.actionLabel || presentation.service ? (
          <p className="gws-hint-line">
            {t('请求操作：', 'Requested action: ')}
            <strong>{presentation.actionLabel || googleServiceLabel(presentation.service || '', t)}</strong>
          </p>
        ) : null}

        <div className="gws-account-pick-list" role="list">
          {accounts.map(acc => {
            const isReconnect = acc.status === 'reconnect';
            const isPicked = selectedEmail === acc.email;
            return (
              <div key={acc.id || acc.email} className={`gws-account-pick-row${isPicked ? ' is-selected' : ''}`} role="listitem">
                <div className="gws-account-id">
                  <strong className="gws-account-email">{acc.email}</strong>
                  {isReconnect ? <span className="gws-pill is-warn">{t('需重连', 'Reconnect required')}</span> : null}
                  {isPicked ? <span className="gws-pill is-ok"><Check size={11} aria-hidden="true" /> {t('已选', 'Chosen')}</span> : null}
                </div>
                {isReconnect ? (
                  canInteract && googleContext?.onOpenCenterAdmin ? (
                    <button
                      type="button"
                      className="gws-btn is-warn is-xs"
                      disabled={submitting}
                      onClick={googleContext.onOpenCenterAdmin}
                    >
                      {t('重新连接', 'Reconnect')}
                    </button>
                  ) : null
                ) : canInteract ? (
                  <button
                    type="button"
                    className="gws-btn is-primary is-xs"
                    disabled={submitting}
                    onClick={() => void handleChoose(acc.email)}
                  >
                    {submitting ? t('处理中…', 'Working…') : t('用此账号', 'Use account')}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>

        {error ? (
          <InlineBanner tone="danger" role="alert" compact title={error} />
        ) : null}
      </div>
    </ActionSlip>
  );
}

export function GoogleBrowserTakeoverCard({
  presentation,
  active,
  disabled,
  googleContext,
}: {
  presentation: GoogleBrowserTakeoverPresentation;
  active: boolean;
  disabled?: boolean;
  googleContext?: GoogleChatCardContext;
}) {
  const t = useText();
  const canInteract = Boolean(active && !disabled);
  const canStream = presentation.canStreamInteract !== false && !googleContext?.isLocalAndroid;
  const statusText = !canInteract
    ? t('历史记录（只读）', 'Read-only')
    : canStream
      ? t('已停手 · 待接管', 'Paused · Ready')
      : t('不可实时投屏', 'Stream unavailable');

  return (
    <ActionSlip
      className="gws-slip"
      tone={canInteract && canStream ? 'attention' : 'neutral'}
      ariaLabel={t('Bot 浏览器请求接管', 'Bot browser takeover requested')}
      icon={<Hand size={16} aria-hidden="true" />}
      title={t('Bot 请求你接管当前页面', 'Bot paused — take over this page')}
      status={<span role="status">{statusText}</span>}
      footer={canInteract && googleContext?.onOpenBrowser ? (
        <button
          type="button"
          className={`gws-btn is-sm ${canStream ? 'is-warn' : 'is-ghost'}`}
          onClick={googleContext.onOpenBrowser}
        >
          <Globe size={14} aria-hidden="true" />
          <span>{canStream ? t('接管当前页面', 'Take over page') : t('查看浏览器状态', 'View browser status')}</span>
        </button>
      ) : undefined}
    >
      <div className="gws-slip-body">
        <p className="gws-muted">
          {presentation.reason || t('当前页面到达登录、政策条款或敏感凭据步骤。Bot 已停止操作，请在原页面完成并点击「交还给 Bot」。', 'Reached sign-in, policy agreement, or a sensitive credential step. Bot has stopped — complete the step on the same page, then hand back.')}
        </p>

        {presentation.url ? (
          <div className="gws-url-pill" title={presentation.url}>
            <Globe size={13} aria-hidden="true" />
            <span>{presentation.url}</span>
          </div>
        ) : null}

      </div>
    </ActionSlip>
  );
}

export function GoogleReadinessCard({
  presentation,
  active = false,
  disabled,
  googleContext,
}: {
  presentation: GoogleReadinessPresentation;
  active?: boolean;
  disabled?: boolean;
  googleContext?: GoogleChatCardContext;
}) {
  const t = useText();
  const mountedRef = useRef(true);
  const [liveStatus, setLiveStatus] = useState<GoogleStatusSnapshot | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const canInteract = Boolean(active && !disabled);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!canInteract) setSigningIn(false);
  }, [canInteract]);

  const refresh = useCallback(async () => {
    if (!active || !googleContext?.api || !googleContext?.identity) return;
    try {
      const snap = await fetchGoogleStatus(googleContext.api, googleContext.identity);
      if (mountedRef.current) setLiveStatus(snap);
    } catch {
      // Keep fallback presentation info if Center is offline.
    }
  }, [active, googleContext?.api, googleContext?.identity]);

  useEffect(() => {
    if (!active) return;
    void refresh();
  }, [active, refresh]);

  const targetAccountObj = liveStatus?.accounts.find(a =>
    presentation.account ? a.email === presentation.account : true,
  );
  const liveServiceReadiness =
    targetAccountObj && presentation.service
      ? targetAccountObj.services.find(s => s.service === presentation.service)
      : undefined;

  // Prefer live Center verification over older chat card snapshot when active.
  const resolvedState = active && liveStatus
    ? !liveStatus.client.configured
      ? 'unconfigured'
      : liveStatus.client.invalid || liveStatus.client.status === 'invalid'
        ? 'invalid-client'
        : liveStatus.accounts.length === 0
          ? 'disconnected'
          : targetAccountObj?.status === 'reconnect'
            ? 'reconnect'
            : liveServiceReadiness?.state ?? presentation.state ?? 'ready'
    : presentation.state ?? 'error';

  const serviceName = presentation.service ? googleServiceLabel(presentation.service, t) : 'Google Workspace';

  const handleRecheck = async () => {
    if (!canInteract || !googleContext?.api || !googleContext?.identity) return;
    setChecking(true);
    setError('');
    setNotice('');
    try {
      const targetEmail = presentation.account || targetAccountObj?.email;
      if (targetEmail) {
        await checkGoogleAccount(googleContext.api, googleContext.identity, targetEmail);
      }
      await refresh();
      if (mountedRef.current) setNotice(t('已向 Center 重新核验最新状态。', 'Verified latest status with Center.'));
    } catch (cause) {
      if (mountedRef.current) setError(classifyGoogleError(cause).message);
    } finally {
      if (mountedRef.current) setChecking(false);
    }
  };

  const handleCopyAdmin = async () => {
    if (!canInteract) return;
    try {
      await navigator.clipboard.writeText(googleAdminTrustRequestText(liveStatus?.client.clientId, t));
      setNotice(t('已复制管理员配置/信任指引。', 'Copied administrator instructions.'));
    } catch {
      setError(t('无法复制到剪贴板。', 'Could not copy to clipboard.'));
    }
  };

  const face =
    resolvedState === 'unconfigured'
      ? { label: t('未配置中心应用', 'Center app not configured'), tone: 'muted' as const }
      : resolvedState === 'disconnected'
        ? { label: t('未连接账号', 'No account connected'), tone: 'warn' as const }
        : resolvedState === 'reconnect'
          ? { label: t('需重连', 'Reconnect required'), tone: 'warn' as const }
          : resolvedState === 'ambiguous-account'
            ? { label: t('需明确账号', 'Specify account'), tone: 'accent' as const }
            : resolvedState === 'invalid-client'
              ? { label: t('客户端未启用 AI-powered agent', 'Client missing AI-powered agent'), tone: 'danger' as const }
              : googleReadinessFace(
                {
                  service: (presentation.service as 'gmail') || 'gmail',
                  state: resolvedState,
                  detail: liveServiceReadiness?.detail ?? presentation.detail,
                  enableUrl: liveServiceReadiness?.enableUrl ?? presentation.enableUrl,
                },
                t,
              );

  const slipTone: ActionSlipTone = !canInteract
    ? 'neutral'
    : face.tone === 'ok'
      ? 'live'
      : face.tone === 'danger'
        ? 'danger'
        : face.tone === 'warn'
          ? 'attention'
          : face.tone === 'accent'
            ? 'info'
            : 'neutral';

  const canUseBroker = Boolean(canInteract && googleContext?.api && googleContext?.identity);
  const statusLabel = canInteract ? face.label : `${face.label}${t(' · 只读', ' · Read-only')}`;

  return (
    <ActionSlip
      className="gws-slip"
      tone={slipTone}
      ariaLabel={t('Google 服务状态', 'Google service readiness')}
      icon={
        face.tone === 'ok' ? (
          <Check size={16} aria-hidden="true" />
        ) : face.tone === 'warn' || face.tone === 'danger' ? (
          <AlertTriangle size={16} aria-hidden="true" />
        ) : (
          <Globe size={16} aria-hidden="true" />
        )
      }
      title={serviceName}
      meta={presentation.account || undefined}
      status={<span role="status">{statusLabel}</span>}
    >
      <div className="gws-slip-body">
        <p className="gws-muted">
          {resolvedState === 'ready'
            ? t('Center 已核验该服务就绪，所有 Bot 可直接使用。', 'Verified ready in Center — available to all Bots.')
            : resolvedState === 'unconfigured'
              ? t('当前 Center 尚未配置 Google Web OAuth 应用。管理员配置一次后，所有 Bot 自动可用。', 'Center has no Google Web OAuth app configured yet. Once configured by an admin, all Bots share it.')
              : resolvedState === 'disconnected'
                ? t('尚未连接 Google 账号。在系统浏览器登录授权后，所有 Bot 即可使用已选服务。', 'No Google account connected yet. Sign in via your system browser to enable approved services for all Bots.')
                : resolvedState === 'reconnect'
                  ? t('该 Google 账号的授权已失效，需要账号本人通过系统浏览器重新连接。', 'Authorization for this Google account ended. Reconnect in your system browser.')
                  : resolvedState === 'needs-permission'
                    ? t('当前账号尚未批准此服务所需权限；补充授权后所有 Bot 立即生效。', 'This service has not been granted permission yet. Grant permission to enable it for all Bots.')
                    : resolvedState === 'api-disabled'
                      ? t('Google Cloud 项目中尚未启用对应 API。前往控制台启用后再点重新检查。', 'The corresponding Google Cloud API is disabled. Enable it in Cloud Console, then check again.')
                      : resolvedState === 'blocked-by-admin'
                        ? t('所在 Google Workspace 组织管理员禁止了此应用访问该服务。', 'Your Google Workspace administrator blocked access to this service.')
                        : resolvedState === 'invalid-client'
                          ? googleInvalidClientGuidance(t)
                          : presentation.detail || t('无法确认此服务状态，请重试检查。', 'Could not verify service status. Retry checking.')}
        </p>

        {notice ? (
          <InlineBanner
            tone="live"
            role="status"
            compact
            title={notice}
            onDismiss={() => setNotice('')}
          />
        ) : null}
        {error ? (
          <InlineBanner
            tone="danger"
            role="alert"
            compact
            title={error}
            onDismiss={() => setError('')}
          />
        ) : null}

        {canInteract ? (
          <div className="gws-actions">
            {resolvedState === 'unconfigured' && googleContext?.onOpenCenterAdmin ? (
              <button type="button" className="gws-btn is-primary is-sm" onClick={googleContext.onOpenCenterAdmin}>
                {t('前往中心配置 Google', 'Set up Google in Center')}
              </button>
            ) : null}

            {(resolvedState === 'disconnected' || resolvedState === 'reconnect' || resolvedState === 'needs-permission') && canUseBroker ? (
              <button
                type="button"
                className="gws-btn is-primary is-sm"
                onClick={() => setSigningIn(open => !open)}
              >
                <ExternalLink size={14} aria-hidden="true" />
                <span>
                  {resolvedState === 'reconnect'
                    ? t('重新连接 Google', 'Reconnect Google')
                    : resolvedState === 'needs-permission'
                      ? googleFixLabel('allow-again', t)
                      : t('在系统浏览器连接 Google', 'Connect Google in system browser')}
                </span>
              </button>
            ) : null}

            {resolvedState === 'api-disabled' ? (
              <>
                <button
                  type="button"
                  className="gws-btn is-primary is-sm"
                  onClick={() =>
                    void openExternalUrl(
                      liveServiceReadiness?.enableUrl ||
                        presentation.enableUrl ||
                        'https://console.cloud.google.com/apis/library',
                    )
                  }
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  <span>{googleFixLabel('turn-on', t)}</span>
                </button>
                {canUseBroker ? (
                  <button type="button" className="gws-btn is-ghost is-sm" disabled={checking} onClick={() => void handleRecheck()}>
                    <RefreshCw size={13} className={checking ? 'gws-spin' : undefined} aria-hidden="true" />
                    <span>{checking ? t('检查中…', 'Checking…') : googleFixLabel('check-again', t)}</span>
                  </button>
                ) : null}
              </>
            ) : null}

            {resolvedState === 'blocked-by-admin' ? (
              <button type="button" className="gws-btn is-ghost is-sm" onClick={() => void handleCopyAdmin()}>
                <Copy size={13} aria-hidden="true" />
                <span>{googleFixLabel('copy-for-admin', t)}</span>
              </button>
            ) : null}

            {resolvedState === 'invalid-client' ? (
              <>
                {googleContext?.onOpenCenterAdmin ? (
                  <button type="button" className="gws-btn is-primary is-sm" onClick={googleContext.onOpenCenterAdmin}>
                    {t('前往中心替换客户端', 'Replace client in Center')}
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`gws-btn ${googleContext?.onOpenCenterAdmin ? 'is-ghost' : 'is-primary'} is-sm`}
                  onClick={() =>
                    void openExternalUrl(googleOAuthClientsUrl(liveStatus?.client.projectId))
                  }
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  <span>{t('新建 AI-powered agent 客户端', 'Create AI-powered agent client')}</span>
                </button>
                {canUseBroker ? (
                  <button type="button" className="gws-btn is-ghost is-sm" disabled={checking} onClick={() => void handleRecheck()}>
                    <RefreshCw size={13} className={checking ? 'gws-spin' : undefined} aria-hidden="true" />
                    <span>{checking ? t('检查中…', 'Checking…') : googleFixLabel('check-again', t)}</span>
                  </button>
                ) : null}
              </>
            ) : null}

            {resolvedState === 'error' && canUseBroker ? (
              <button type="button" className="gws-btn is-ghost is-sm" disabled={checking} onClick={() => void handleRecheck()}>
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{checking ? t('检查中…', 'Checking…') : googleFixLabel('check-again', t)}</span>
              </button>
            ) : null}

            {googleContext?.onOpenCapabilities ? (
              <button type="button" className="gws-btn is-ghost is-sm" onClick={googleContext.onOpenCapabilities}>
                {t('查看能力设置', 'Open capabilities')}
              </button>
            ) : null}
          </div>
        ) : null}

        {canInteract && signingIn && googleContext?.api && googleContext?.identity ? (
          <GoogleSignInFlow
            api={googleContext.api}
            identity={googleContext.identity}
            mode={resolvedState === 'reconnect' ? 'reconnect' : resolvedState === 'needs-permission' ? 'expand' : 'connect'}
            targetAccount={presentation.account || targetAccountObj?.email}
            existingChoices={targetAccountObj?.choices}
            initialChoices={
              presentation.service === 'gmail' || presentation.service === 'calendar' || presentation.service === 'contacts'
                ? [presentation.service]
                : presentation.service === 'drive' || presentation.service === 'docs' || presentation.service === 'sheets' || presentation.service === 'files'
                  ? ['files']
                  : undefined
            }
            onCancel={() => setSigningIn(false)}
            onCompleted={(_acc, snap) => {
              if (snap) setLiveStatus(snap);
              else void refresh();
              setSigningIn(false);
            }}
          />
        ) : null}
      </div>
    </ActionSlip>
  );
}
