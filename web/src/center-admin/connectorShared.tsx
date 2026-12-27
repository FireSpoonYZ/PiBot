import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { useText } from '../ui';
import { CaNotice } from './primitives';
import { CenterApiError } from './transport';

// Keep QR codes and transient state out of the tab cache. Serialize reads and writes per resource,
// and clear data on error, cancel, unmount, or scope change so Mijia never retains stale QR/login/scope.
export function useConnector<T>(read: () => Promise<T>) {
  const [data, setData] = useState<T>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const running = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(true);

  const run = useCallback(async (request: () => Promise<T> = read) => {
    if (running.current) return;
    const gen = generation.current;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      const next = await request();
      if (!mounted.current || generation.current !== gen) return;
      setData(next);
    } catch (e) {
      if (!mounted.current || generation.current !== gen) return;
      setData(undefined);
      setError(e instanceof CenterApiError ? e.code || 'FAILED' : 'FAILED');
    } finally {
      if (mounted.current && generation.current === gen) {
        running.current = false;
        setBusy(false);
      }
    }
  }, [read]);

  useEffect(() => {
    mounted.current = true;
    generation.current += 1;
    running.current = false;
    setData(undefined);
    setError('');
    void run();
    return () => {
      mounted.current = false;
      generation.current += 1;
      running.current = false;
    };
  }, [run]);

  return { data, busy, error, run, setData };
}

export function SectionHead({
  title,
  busy,
  refresh,
  refreshing,
  status,
}: {
  title: string;
  busy: boolean;
  refresh(): void;
  refreshing?: boolean;
  status?: ReactNode;
}) {
  const t = useText();
  const spinning = Boolean(refreshing);
  return (
    <div className="ca-section-head">
      <div className="ca-inline-row">
        <h2 className="ca-section-title">{title}</h2>
        {status}
      </div>
      <button
        type="button"
        className="ca-btn ca-btn-ghost ca-btn-sm"
        disabled={busy}
        aria-label={t(`刷新${title}`, `Refresh ${title}`)}
        onClick={refresh}
      >
        <RefreshCw className={spinning ? 'ca-spin' : undefined} aria-hidden="true" />
        <span>{spinning ? t('刷新中…', 'Refreshing…') : t('刷新', 'Refresh')}</span>
      </button>
    </div>
  );
}

export function ConnectorError({ code, action }: { code: string; action?: ReactNode }) {
  const t = useText();
  if (!code) return null;
  let message: string;
  if (code === 'CONFLICT' || code === 'REVISION_CONFLICT') {
    message = t('设置已变更，请刷新后核对。', 'Settings have changed. Refresh to review them.');
  } else if (code === 'CSRF_INVALID') {
    message = t('会话令牌已失效，请刷新页面或重新连接中心。', 'Session token expired. Refresh the page or reconnect to Center.');
  } else if (
    code === 'FORBIDDEN' ||
    code === 'UNAUTHORIZED' ||
    code === 'UNAUTHENTICATED' ||
    code === 'CONTROL_UNAUTHORIZED'
  ) {
    message = t('请用有中心管理权限的账号或设备重新连接。', 'Reconnect with an account or device with Center admin access.');
  } else if (code === 'TIMEOUT') {
    message = t('请求超时，请检查中心连接并刷新核对状态。', 'Request timed out. Check your Center connection and refresh to verify status.');
  } else {
    message = t('无法确认连接器状态，请检查中心连接并刷新。', 'Could not confirm connector status. Check your Center connection and refresh.');
  }
  return <CaNotice tone="danger" action={action}>{message}</CaNotice>;
}
