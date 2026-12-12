import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useText } from '../ui';
import { CaNotice, useCaTabNotices } from './primitives';
import type { CenterApi } from './transport';
import type { CenterAdminTab } from './types';

interface CaListOptions {
  tab: CenterAdminTab;
  api: CenterApi;
  active: boolean;
  cacheKey: string;
  hasCache: boolean;
  load: (current: () => boolean, warn: (message: string) => void) => Promise<void>;
  loadError: (error: unknown) => string;
}

export function useCaList({ tab, api, active, cacheKey, hasCache, load, loadError }: CaListOptions) {
  const t = useText();
  const notices = useCaTabNotices(tab, active);
  const [hasLoaded, setHasLoaded] = useState(hasCache);
  const [initialError, setInitialError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const loaded = useRef(hasCache);
  const latest = useRef({ load, loadError, t, notices });
  useLayoutEffect(() => {
    latest.current = { load, loadError, t, notices };
  });

  const owner = useMemo(() => ({ tab, api, active, cacheKey }), [tab, api, active, cacheKey]);
  const live = useRef<typeof owner | null>(null);
  const generation = useRef(0);
  const actions = useMemo(() => {
    const showNotice: typeof notices.showNotice = (key, title, options) => {
      if (live.current === owner) latest.current.notices.showNotice(key, title, options);
    };
    const clearNotice = (key: string) => {
      if (live.current === owner) latest.current.notices.clearNotice(key);
    };
    const setError = (msg: string) => showNotice('error', msg, { tone: 'danger' });
    const setNotice = (msg: string) => showNotice('notice', msg, { tone: 'ok' });
    const invalidate = () => {
      if (live.current !== owner) return;
      generation.current++;
      setRefreshing(false);
    };

    async function runLoad() {
      if (live.current !== owner) return;
      const id = ++generation.current;
      const current = () => id === generation.current && live.current === owner;
      setRefreshing(loaded.current);
      setInitialError('');
      let warned = false;
      const warn = (message: string) => {
        if (!current()) return;
        warned = true;
        showNotice('load-error', message, {
          tone: 'danger',
          action: { label: latest.current.t('重试', 'Retry'), onClick: () => void runLoad() },
        });
      };
      try {
        await latest.current.load(current, warn);
        if (!current()) return;
        loaded.current = true;
        setHasLoaded(true);
        if (!warned) clearNotice('load-error');
      } catch (error) {
        if (!current()) return;
        const message = latest.current.loadError(error);
        if (loaded.current) warn(message);
        else setInitialError(message);
      } finally {
        if (current()) setRefreshing(false);
      }
    }
    return { runLoad, invalidate, setError, setNotice, showNotice, clearNotice };
  }, [owner]);

  useLayoutEffect(() => {
    if (!active) {
      setRefreshing(false);
      return;
    }
    live.current = owner;
    void actions.runLoad();
    return () => {
      live.current = null;
      generation.current++;
      latest.current.notices.clearAllNotices();
    };
  }, [active, actions, owner]);

  return { hasLoaded, initialError, refreshing, ...actions };
}

export function CaLoadError({ message, retry }: { message: string; retry: () => Promise<void> }) {
  const t = useText();
  return (
    <section className="ca-section">
      <div className="ca-section-body">
        <CaNotice
          tone="danger"
          action={
            <button type="button" className="ca-btn ca-btn-sm" onClick={() => void retry()}>
              <RefreshCw size={13} aria-hidden="true" />
              <span>{t('重试', 'Retry')}</span>
            </button>
          }
        >
          {message}
        </CaNotice>
      </div>
    </section>
  );
}
