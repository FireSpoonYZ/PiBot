import { useEffect, useMemo, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { MessagesSquare, WifiOff } from 'lucide-react';
import type { CenterTransport } from '../../web/src/center-admin/types';
import { TaxiApproval } from '../../web/src/TaxiApproval';
import { useText } from '../../web/src/ui';
import './RideApproval.css';

const PROPOSAL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface RideApprovalProps {
  transport: CenterTransport;
  interrupted: boolean;
  onRetry: () => void;
  actions: ReactNode;
}

export default function RideApproval({
  transport,
  interrupted,
  onRetry,
  actions,
}: RideApprovalProps) {
  const t = useText();
  const navigate = useNavigate();
  const { proposalId = '' } = useParams<{ proposalId: string }>();
  const validProposalId = PROPOSAL_ID_RE.test(proposalId) ? proposalId : null;

  const target = useMemo(
    () => (validProposalId ? ({ kind: 'proposal', proposalId: validProposalId } as const) : null),
    [validProposalId],
  );

  const pageTitle = t('打车确认 · PiBot 中心', 'Ride Approval · PiBot Center');
  useEffect(() => {
    const prev = document.title;
    document.title = pageTitle;
    return () => {
      document.title = prev;
    };
  }, [pageTitle]);

  const backLabel = t('返回聊天', 'Back to chats');

  return (
    <div className="cw-shell">
      <header className="cw-topbar">
        <div className="cw-topbar-inner">
          <div className="cw-brand" role="status">
            <img src="/icon.png" width="32" height="32" alt="" />
            {interrupted ? (
              <button type="button" className="cw-icon-btn cw-retry" onClick={onRetry}>
                <WifiOff size={16} aria-hidden="true" />
                <span>{t('离线，暂停操作', 'Offline · Actions paused')}</span>
                <span>{t('重试', 'Retry')}</span>
              </button>
            ) : (
              <span>{t('PiBot 打车确认', 'PiBot Ride Approval')}</span>
            )}
          </div>
          <div className="cw-topbar-actions">
            <button
              type="button"
              className="cw-icon-btn"
              onClick={() => navigate('/')}
              aria-label={backLabel}
              title={backLabel}
            >
              <MessagesSquare size={19} aria-hidden="true" />
              <span className="cw-topbar-label">{backLabel}</span>
            </button>
            {actions}
          </div>
        </div>
      </header>

      <main className="cw-ride-main">
        <div className="cw-auth-card cw-auth-card--wide cw-ride-container">
          <div className="cw-auth-header cw-ride-header">
            <h1 className="cw-auth-title">{t('核对并确认打车请求', 'Review ride request')}</h1>
            <p className="cw-auth-desc">
              {t(
                '打开链接不会自动提交；仅在本人点击确认后执行。',
                'Opening this link submits nothing until you confirm.',
              )}
            </p>
          </div>

          <TaxiApproval
            key={validProposalId ?? 'invalid'}
            transport={transport}
            target={target}
            variant="standalone"
            active={!interrupted}
            disabled={interrupted}
          />
        </div>
      </main>
    </div>
  );
}
