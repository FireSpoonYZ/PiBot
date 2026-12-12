import { useId, useLayoutEffect, useRef, useState } from 'react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import type { VaultUnlockPresentation } from '../../../host-core/index.js';
import { ActionBar, ActionSlip, Button, InlineBanner, type ActionSlipTone } from '../components/ui';
import type { VaultUnlockSubmitPayload } from '../ToolPresentation';
import { useText } from '../ui';
import '../tool-presentation.css';
import './VaultUnlockCard.css';

export interface VaultUnlockCardProps {
  presentation: VaultUnlockPresentation;
  active: boolean;
  disabled?: boolean;
  requesterName?: string;
  onSubmit?: (input: VaultUnlockSubmitPayload) => Promise<unknown>;
}

export function VaultUnlockCard(props: VaultUnlockCardProps) {
  const { presentation, active } = props;
  // The outer tool card keys Host/account scope; this key isolates each live request.
  const key = JSON.stringify([presentation.installationId, presentation.conversationId, presentation.requestId, presentation.mode, presentation.status, active, Boolean(props.onSubmit)]);
  return <VaultUnlockSession key={key} {...props} />;
}

function VaultUnlockSession({ presentation, active, disabled = false, requesterName, onSubmit }: VaultUnlockCardProps) {
  const t = useText();
  const descriptionId = useId();
  const errorId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const mounted = useRef(false);
  const inFlight = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [localStatus, setLocalStatus] = useState<'unlocked' | 'cancelled' | 'interrupted' | null>(null);
  const [error, setError] = useState('');

  // Secrets stay only in uncontrolled password inputs, never React state or chat drafts.
  useLayoutEffect(() => {
    mounted.current = true;
    const form = formRef.current;
    return () => {
      mounted.current = false;
      form?.reset();
    };
  }, []);

  useLayoutEffect(() => { formRef.current?.reset(); }, [disabled]);

  const status = presentation.status !== 'pending'
    ? presentation.status
    : localStatus ?? (active ? 'pending' : 'interrupted');
  const canRespond = status === 'pending' && Boolean(onSubmit);
  const editable = canRespond && !disabled && !submitting;
  const initializing = presentation.mode === 'initialize';

  function failure(code: unknown): string {
    switch (code) {
      case 'VAULT_UNLOCK_FAILED': return t('无法解锁密码库。输入框已为安全自动清空，请核对主密码后重新输入。', 'Could not unlock Vault. The password field was cleared for security — check your master password and enter it again.');
      case 'VAULT_LOGIN_CHALLENGE': return t('账号要求额外登录验证，当前尚不支持该验证方式。', 'This account requires additional login verification that is not supported yet.');
      case 'VAULT_STALE_SESSION': return t('密码库账号或会话已变更，请重新发起解锁。', 'Vault account or session changed. Start a new unlock request.');
      case 'VAULT_REQUEST_EXPIRED': return t('解锁请求已结束或过期，请发起新的请求。', 'This unlock request ended or expired. Start a new request.');
      case 'VAULT_REQUEST_BUSY': return t('该请求正在处理，请等待状态更新后再操作。', 'This request is being processed. Wait for a status update before trying again.');
      case 'VAULT_INVALID_ARGUMENT': return t('输入无效，输入框已清空，请检查并重新输入主密码。', 'Invalid input. The field was cleared — check and re-enter the master password.');
      case 'VAULT_NOT_INITIALIZED': return t('密码库尚未创建，请发起新的解锁请求。', 'Vault is not initialized. Start a new unlock request.');
      case 'VAULT_ALREADY_INITIALIZED': return t('密码库已创建，请发起新的解锁请求。', 'Vault is already initialized. Start a new unlock request.');
      case 'VAULT_FORBIDDEN': return t('密码库访问未获授权，请检查 Bot 授权。', 'Vault access is not permitted. Review Bot permissions.');
      case 'NOT_CONNECTED':
      case 'OFFLINE':
      case 'CONTROL_UNAVAILABLE':
      case 'CENTER_OFFLINE': return t('目标 Host 离线，未排队或自动重试；输入框已清空。', 'Target Host is offline. Nothing was queued or retried, and the field was cleared.');
      case 'RUNTIME_BUSY': return t('Host 正在维护，请稍后再操作；输入框已清空。', 'Host is busy with maintenance. Try again later; the field was cleared.');
      default: return t('操作结果未确认，请等待状态更新；不会自动重试，输入框已清空。', 'Operation unconfirmed. Wait for a status update; there is no automatic retry, and the field was cleared.');
    }
  }

  async function submit(input: VaultUnlockSubmitPayload) {
    formRef.current?.reset();
    if (!editable || !onSubmit || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError('');
    try {
      const result = await onSubmit(input);
      if (!mounted.current) return;
      if (result && typeof result === 'object' &&
          'requestId' in result && result.requestId === presentation.requestId &&
          'status' in result && (result.status === 'unlocked' || result.status === 'cancelled')) {
        setLocalStatus(result.status);
      } else {
        setError(failure(undefined));
      }
    } catch (cause) {
      if (!mounted.current) return;
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
      if (code === 'VAULT_REQUEST_EXPIRED') setLocalStatus('interrupted');
      // Never render a transport exception or any text that could reflect the password.
      setError(failure(code));
    } finally {
      inFlight.current = false;
      if (mounted.current) setSubmitting(false);
    }
  }

  const statusLabel = status === 'unlocked'
    ? t('已完成解锁', 'Unlock completed')
    : status === 'cancelled'
      ? t('已取消', 'Cancelled')
      : status === 'interrupted'
        ? t('已中断 / 过期', 'Interrupted / expired')
        : submitting
          ? t('处理中…', 'Working…')
          : initializing ? t('等待创建', 'Awaiting setup') : t('等待解锁', 'Awaiting unlock');

  const slipTone: ActionSlipTone =
    status === 'unlocked'
      ? 'live'
      : status === 'pending'
        ? 'attention'
        : 'neutral';

  const describedBy = error ? `${descriptionId} ${errorId}` : descriptionId;

  return (
    <ActionSlip
      className={`tp-slip tp-vault-unlock is-${status}`}
      compact={!canRespond}
      tone={slipTone}
      ariaLabel={t('密码库解锁', 'Unlock Vault')}
      icon={
        status === 'unlocked' ? (
          <ShieldCheck size={16} aria-hidden="true" />
        ) : (
          <KeyRound size={16} aria-hidden="true" />
        )
      }
      title={initializing ? t('创建并解锁密码库', 'Create and unlock vault') : t('解锁密码库', 'Unlock vault')}
      status={<span role="status">{statusLabel}</span>}
      meta={requesterName ? t(`请求 Bot · ${requesterName}`, `Requested by ${requesterName}`) : undefined}
    >
      <div className="tp-vault-body" aria-busy={submitting}>
        {!canRespond ? (
          <p className="tp-result-line">
            {status === 'unlocked'
              ? t('此请求已完成解锁，不代表密码库当前仍处于解锁状态。', 'This request completed an unlock. It does not mean Vault is still unlocked now.')
              : status === 'cancelled'
                ? t('此解锁请求已取消。', 'This unlock request was cancelled.')
                : status === 'interrupted'
                  ? t('此解锁请求已中断或过期，不能从历史记录提交。请发起新的请求。', 'This unlock request was interrupted or expired. History cannot be submitted; start a new request.')
                  : t('当前视图只读，无法提交主密码。', 'This view is read-only. The master password cannot be submitted here.')}
          </p>
        ) : null}
        <div id={descriptionId} className="tp-vault-hint">
          {presentation.source === 'vaultwarden' ? (
            <p>
              <strong>{t('来源：Vaultwarden', 'Source: Vaultwarden')}</strong>
              {presentation.serverUrl ? ` · ${presentation.serverUrl}` : ''}
              {t('。首次使用时，本次主密码也用于登录已配置账号。', '. On first use, this master password also signs in to the configured account.')}
            </p>
          ) : null}
          <p>{t('仅作用于当前 Host 的密码库，各 Bot 的条目授权不变。主密码通过专用通道提交，不进入聊天。每次提交或重试后都会清空输入框。', 'This applies to the current Host’s vault. Per-Bot permissions stay the same. The master password goes through a private channel, not chat. Fields clear after each attempt or retry.')}</p>
        </div>
        {canRespond ? (
          <form
            ref={formRef}
            className="tp-vault-form"
            autoComplete="off"
            noValidate
            onSubmit={event => {
              event.preventDefault();
              const form = event.currentTarget;
              const masterPassword = (form.elements.namedItem('masterPassword') as HTMLInputElement).value;
              const confirmation = (form.elements.namedItem('confirmation') as HTMLInputElement | null)?.value;
              form.reset();
              if (!editable || inFlight.current) return;
              if (!masterPassword || masterPassword.length > 1024) {
                setError(t('请输入 1–1024 个字符的主密码（输入框已清空）。', 'Enter a master password of 1–1024 characters (the input was cleared).'));
                return;
              }
              if (initializing && masterPassword !== confirmation) {
                setError(t('两次主密码不一致，输入框已清空，请重新输入。', 'Master passwords do not match. Fields were cleared — enter them again.'));
                return;
              }
              void submit({ requestId: presentation.requestId, masterPassword });
            }}
          >
            <fieldset disabled={!editable}>
              <legend className="sr-only">{initializing ? t('设置主密码', 'Set a master password') : t('输入主密码', 'Enter the master password')}</legend>
              <label>
                <span>{t('主密码', 'Master password')}</span>
                <input
                  className="tp-input"
                  name="masterPassword"
                  type="password"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  maxLength={1024}
                  aria-invalid={Boolean(error) || undefined}
                  aria-describedby={describedBy}
                  onChange={() => setError('')}
                />
              </label>
              {initializing ? (
                <label>
                  <span>{t('确认主密码', 'Confirm master password')}</span>
                  <input
                    className="tp-input"
                    name="confirmation"
                    type="password"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    maxLength={1024}
                    aria-invalid={Boolean(error) || undefined}
                    aria-describedby={describedBy}
                    onChange={() => setError('')}
                  />
                </label>
              ) : null}
              <ActionBar>
                <Button variant="ghost" onClick={() => void submit({ requestId: presentation.requestId, cancelled: true })}>
                  {t('取消', 'Cancel')}
                </Button>
                <Button type="submit" loading={submitting}>
                  {submitting ? t('处理中…', 'Working…') : initializing ? t('创建并解锁', 'Create and unlock') : t('解锁', 'Unlock')}
                </Button>
              </ActionBar>
            </fieldset>
            {disabled ? (
              <InlineBanner
                tone="attention"
                role="status"
                compact
                title={t('当前连接不可操作，请连接目标 Host 后重试。', 'Unavailable on this connection. Connect to the target Host before trying again.')}
              />
            ) : null}
          </form>
        ) : null}
        {error ? (
          <div id={errorId} className="tp-vault-error">
            <InlineBanner tone="danger" role="alert" compact title={error} />
          </div>
        ) : null}
      </div>
    </ActionSlip>
  );
}
