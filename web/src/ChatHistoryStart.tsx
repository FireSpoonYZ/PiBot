import { useEffect, useState, type ReactNode } from 'react';
import { useText } from './ui';

export function ChatHistoryStart({ loading, children }: { loading: boolean; children: ReactNode }) {
  const t = useText();
  const [phase, setPhase] = useState<'loading' | 'empty' | null>(null);

  // 首发回执和重连可能早于消息快照；短请求也不播报加载提示。
  useEffect(() => {
    setPhase(null);
    const timer = window.setTimeout(() => setPhase(loading ? 'loading' : 'empty'), loading ? 200 : 100);
    return () => window.clearTimeout(timer);
  }, [loading]);

  if (!loading) return phase === 'empty' ? children : null;
  return (
    <div
      role="status"
      data-find-skip="true"
      style={{ margin: 'auto', color: 'var(--muted)', fontSize: 'var(--text-sm, 0.8125rem)' }}
    >
      {phase === 'loading' ? t('正在加载历史消息…', 'Loading message history…') : null}
    </div>
  );
}
