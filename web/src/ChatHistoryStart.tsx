import { useEffect, useState } from 'react';
import { useText } from './ui';

export function ChatHistoryStart({ loading }: { loading: boolean }) {
  const t = useText();
  const [showLoading, setShowLoading] = useState(false);

  // 首发回执和重连可能早于消息快照；短请求也不播报加载提示。
  useEffect(() => {
    setShowLoading(false);
    if (!loading) return undefined;
    const timer = window.setTimeout(() => setShowLoading(true), 200);
    return () => window.clearTimeout(timer);
  }, [loading]);

  if (!loading) return null;
  return (
    <div
      role="status"
      data-find-skip="true"
      style={{ margin: 'auto', color: 'var(--muted)', fontSize: 'var(--text-sm, 0.8125rem)' }}
    >
      {showLoading ? t('正在加载历史消息…', 'Loading message history…') : null}
    </div>
  );
}
