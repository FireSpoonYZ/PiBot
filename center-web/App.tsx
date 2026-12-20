import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Loader2, LogOut, MessagesSquare, Monitor, Moon, RefreshCw, Sun, WifiOff } from 'lucide-react';
import { CenterAdminPanel, clearCenterAdminCache, type CenterAdminTab, type CenterTransport } from '../web/src/center-admin';
import { getCenterAdminScopeKey } from '../web/src/center-admin/cache';
import { clearPendingGoogleFlow } from '../web/src/center-admin/GoogleTab';
import { NoticeProvider } from '../web/src/notice';
import type { CenterFilesTransport } from '../web/src/center-files/types';
import { CenterFilesHttpError, createWebFilesTransport } from '../web/src/center-files/webTransport';
import { useText } from '../web/src/ui';
import { api, CenterApiError, createFetchCenterTransport, webTransport } from './api';
import type { SetupStatus } from './api';
import { QrCode } from './components/QrCode';
import Login from './pages/Login';
import Setup from './pages/Setup';
import { createChatClient, type WebChatClient } from './chat/transport';
import { useChatDirectory } from './chat/useChatDirectory';
import { useReplyNotifications } from './chat/ReplyNotifications';

const ChatPage = lazy(() => import('./chat/ChatPage'));
const RideApproval = lazy(() => import('./pages/RideApproval'));

type ThemeMode = 'system' | 'light' | 'dark';

function getInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem('center-theme');
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  } catch {
    // ignore storage errors
  }
  return 'system';
}

function pathToTab(pathname: string): CenterAdminTab {
  if (pathname.startsWith('/devices')) return 'devices';
  if (pathname.startsWith('/capabilities')) return 'capabilities';
  if (pathname.startsWith('/connectors')) return 'connectors';
  if (pathname.startsWith('/google')) return 'google';
  if (pathname.startsWith('/vault')) return 'vault';
  if (pathname.startsWith('/webhooks') || pathname.startsWith('/ops')) return 'webhooks';
  if (pathname.startsWith('/files')) return 'files';
  if (pathname.startsWith('/releases')) return 'releases';
  return 'providers';
}

interface Workspace {
  key: number;
  version?: string;
  transport: CenterTransport;
  chat: WebChatClient | null;
  filesTransport: CenterFilesTransport;
}

type Screen = 'loading' | 'offline' | 'anonymous' | 'setup' | 'denied' | 'logout-failed'
  | { workspace: Workspace; interrupted: boolean };

function ReadyShell({
  workspace,
  interrupted,
  onRetry,
  actions,
}: {
  workspace: Workspace;
  interrupted: boolean;
  onRetry: () => void;
  actions: ReactNode;
}) {
  const t = useText();
  const location = useLocation();
  const navigate = useNavigate();
  const currentTab = pathToTab(location.pathname);
  const handleTabChange = useCallback(
    (tab: CenterAdminTab) => {
      const targetPath = `/${tab}`;
      if (location.pathname !== targetPath) {
        navigate(targetPath);
      }
    },
    [location.pathname, navigate],
  );

  const directory = useChatDirectory(workspace.chat, workspace.transport, interrupted, onRetry);
  const notificationButton = useReplyNotifications(directory.bots, directory.onSelect);
  const backLabel = t('返回聊天', 'Back to chats');

  if (location.pathname === '/') {
    const openAdmin = (tab: CenterAdminTab = 'providers') => handleTabChange(tab);
    if (!workspace.chat) {
      return (
        <main className="cw-auth-page">
          <div className="cw-auth-card cw-auth-card--centered">
            <p role="alert">{t('请使用支持 HTTPS 的新版浏览器打开聊天。', 'Open chat over HTTPS in a current browser.')}</p>
            <button className="cw-btn cw-btn--primary" type="button" onClick={() => openAdmin()}>
              {t('管理设置', 'Admin settings')}
            </button>
            {actions}
          </div>
        </main>
      );
    }
    return (
      <Suspense fallback={<main className="cw-auth-page" role="status">{t('加载对话…', 'Loading chats…')}</main>}>
        <ChatPage
          {...directory}
          api={workspace.chat.api}
          centerTransport={workspace.transport}
          filesTransport={workspace.filesTransport}
          interrupted={interrupted}
          onAdmin={openAdmin}
          actions={<>{notificationButton}{actions}</>}
        />
      </Suspense>
    );
  }

  return (
    <div className="cw-shell">
      <header className="cw-topbar">
        <div className="cw-topbar-inner">
          <div className="cw-brand" role="status">
            <img src="/icon.png" width="32" height="32" alt="" />
            {interrupted ? (
              <button type="button" className="cw-icon-btn cw-retry" onClick={onRetry}>
                <WifiOff size={16} aria-hidden="true" />
                <span>{t('离线，暂停保存', 'Offline · Saving paused')}</span>
                <span>{t('重试', 'Retry')}</span>
              </button>
            ) : <span>{t('PiBot 中心管理', 'PiBot Center Admin')}</span>}
          </div>
          <div className="cw-topbar-actions">
            <button type="button" className="cw-icon-btn" onClick={() => navigate('/')}
              aria-label={backLabel} title={backLabel}>
              <MessagesSquare size={19} aria-hidden="true" />
              <span className="cw-topbar-label">{backLabel}</span>
            </button>
            {actions}
          </div>
        </div>
      </header>

      <div className="cw-shell-main">
        <CenterAdminPanel
          transport={workspace.transport}
          filesTransport={workspace.filesTransport}
          canEditFilePolicy
          activeTab={currentTab}
          onTabChange={handleTabChange}
          onOpenExternalUrl={url => {
            window.open(url, '_blank', 'noopener,noreferrer');
          }}
          renderQr={(value, label) => <QrCode value={value} label={label} />}
        />
      </div>
    </div>
  );
}

export default function App() {
  const t = useText();
  const [state, setState] = useState<Screen>('loading');
  const stateRef = useRef(state);
  const [setupStatus, setSetupStatus] = useState<SetupStatus | null>(null);
  const probeRef = useRef<AbortController | null>(null);
  const workspaceSeq = useRef(0);
  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('center-theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const cycleTheme = useCallback(() => {
    setTheme(prev => (prev === 'system' ? 'light' : prev === 'light' ? 'dark' : 'system'));
  }, []);

  const themeLabel =
    theme === 'system'
      ? t('主题：自动，跟随系统（点击切换浅色）', 'Theme: System (click for Light)')
      : theme === 'light'
        ? t('主题：浅色（点击切换深色）', 'Theme: Light (click for Dark)')
        : t('主题：深色（点击跟随系统）', 'Theme: Dark (click for System)');

  const themeShortLabel =
    theme === 'system'
      ? t('自动', 'Auto')
      : theme === 'light'
        ? t('浅色', 'Light')
        : t('深色', 'Dark');

  const show = useCallback((next: Screen) => {
    const previous = stateRef.current;
    if (typeof previous === 'object' && (typeof next !== 'object' || previous.workspace !== next.workspace)) {
      previous.workspace.chat?.dispose();
      const scope = getCenterAdminScopeKey(previous.workspace.transport);
      clearCenterAdminCache(scope);
      clearPendingGoogleFlow(scope);
    }
    stateRef.current = next;
    setState(next);
  }, []);

  const cancelProbe = useCallback(() => {
    probeRef.current?.abort();
    probeRef.current = null;
  }, []);

  const interrupt = useCallback(() => {
    const current = stateRef.current;
    if (typeof current !== 'object' || current.interrupted) return;
    cancelProbe();
    current.workspace.chat?.api.setTransportConnected(false);
    show({ ...current, interrupted: true });
  }, [cancelProbe, show]);

  const revoke = useCallback((reason: 'anonymous' | 'denied') => {
    cancelProbe();
    webTransport.setCsrfToken(null);
    show(reason);
  }, [cancelProbe, show]);

  const openWorkspace = useCallback((version?: string): Workspace => {
    const key = ++workspaceSeq.current;
    const current = () => {
      const screen = stateRef.current;
      return typeof screen === 'object' && screen.workspace.key === key;
    };
    const requireConnection = () => {
      const screen = stateRef.current;
      if (typeof screen !== 'object' || screen.workspace.key !== key || screen.interrupted) {
        throw new CenterApiError('CENTER_OFFLINE', t('连接中断时未提交此操作，请在恢复连接后重试。', 'This action was not submitted while offline. Retry once connected.'), 503);
      }
      return webTransport.getCsrfToken();
    };
    const callbacks = {
      onUnauthorized: () => { if (current()) revoke('anonymous'); },
      onOffline: () => { if (current()) interrupt(); },
    };
    const client = createFetchCenterTransport(callbacks);
    const files = createWebFilesTransport({ ...callbacks, getCsrfToken: requireConnection });
    const request = async <T,>(run: () => Promise<T>, read = true): Promise<T> => {
      requireConnection();
      try {
        return await run();
      } catch (error) {
        // A refused operation (e.g. vault policy) is not a lost session.
        if (current() && (error instanceof CenterApiError || error instanceof CenterFilesHttpError) &&
            error.status === 403 && (error.code === 'CSRF_INVALID' || error instanceof CenterFilesHttpError ||
              (read && (error.code === 'FORBIDDEN' || error.code === 'HTTP_ERROR')))) {
          revoke('denied');
        }
        throw error;
      }
    };
    const transport: CenterTransport = {
      request: <T,>(...args: Parameters<CenterTransport['request']>) => request(() => {
        client.setCsrfToken(webTransport.getCsrfToken());
        return client.request<T>(...args);
      }, args[0] === 'GET'),
    };
    return {
      key,
      version,
      transport,
      chat: typeof globalThis.crypto?.randomUUID === 'function'
        ? createChatClient(transport, requireConnection, reason => { if (current()) revoke(reason); })
        : null,
      filesTransport: {
        ...files,
        list: params => request(() => files.list(params)),
        resolve: ids => request(() => files.resolve(ids)),
        getPolicy: () => request(() => files.getPolicy()),
        setPolicy: input => request(() => files.setPolicy!(input)),
        preview: id => request(() => files.preview(id)),
        uploadFiles: (items, progress) => request(() => files.uploadFiles!(items, progress)),
        download: file => request(() => files.download(file)),
        rename: (id, name) => request(() => files.rename(id, name)),
        remove: id => request(() => files.remove(id)),
      },
    };
  }, [interrupt, revoke, t]);

  const refresh = useCallback(async (checkSetup = false) => {
    if (probeRef.current) return;
    const probe = new AbortController();
    probeRef.current = probe;
    try {
      if (checkSetup) {
        const setup = await api.getSetup(probe.signal);
        if (probe.signal.aborted) return;
        if (setup.required) {
          setSetupStatus(setup);
          show('setup');
          return;
        }
      }
      const session = await api.probeSession(probe.signal);
      if (probe.signal.aborted) return;
      if (session.authenticated !== true) {
        webTransport.setCsrfToken(session.csrfToken);
        show('anonymous');
        return;
      }
      if (!session.csrfToken || (session.sessionVersion !== undefined &&
          (typeof session.sessionVersion !== 'string' || !session.sessionVersion))) {
        revoke('denied');
        return;
      }
      webTransport.setCsrfToken(session.csrfToken);
      // CSRF tokens rotate on every probe. Older single-owner centers lack a session version.
      const current = stateRef.current;
      if (typeof current === 'object' && current.workspace.version === session.sessionVersion) {
        if (current.interrupted) show({ ...current, interrupted: false });
      } else {
        show({ workspace: openWorkspace(session.sessionVersion), interrupted: false });
      }
    } catch (error) {
      if (probe.signal.aborted) return;
      if (error instanceof CenterApiError && (error.status === 401 || error.status === 403)) {
        revoke(error.status === 401 ? 'anonymous' : 'denied');
      } else if (error instanceof CenterApiError && error.status === 404) {
        // A new, unconfigured Center only exposes setup. Re-bootstrap without old data.
        webTransport.setCsrfToken(null);
        show('offline');
      } else if (typeof stateRef.current === 'object') {
        interrupt();
      } else if (stateRef.current !== 'anonymous') {
        show('offline');
      }
    } finally {
      if (probeRef.current === probe) probeRef.current = null;
    }
  }, [interrupt, openWorkspace, revoke, show]);

  useEffect(() => {
    void refresh(true);
    const unauthenticated = () => {
      if (typeof stateRef.current === 'object') revoke('anonymous');
    };
    window.addEventListener('center-offline', interrupt);
    window.addEventListener('center-unauthenticated', unauthenticated);
    const timer = window.setInterval(() => {
      const screen = stateRef.current;
      if (screen === 'offline') void refresh(true);
      else if (screen === 'anonymous' || typeof screen === 'object') void refresh();
    }, 5000);
    return () => {
      cancelProbe();
      window.clearInterval(timer);
      window.removeEventListener('center-offline', interrupt);
      window.removeEventListener('center-unauthenticated', unauthenticated);
    };
  }, [cancelProbe, interrupt, refresh, revoke]);

  const retry = useCallback(() => void refresh(), [refresh]);

  const handleLogout = useCallback(async () => {
    cancelProbe();
    show('loading');
    try {
      await api.logout();
    } catch (error) {
      // A failed sign-out must not silently reopen the still-valid cookie session.
      if (!(error instanceof CenterApiError && error.status === 401)) {
        show('logout-failed');
        return;
      }
    }
    revoke('anonymous');
  }, [cancelProbe, revoke, show]);

  if (state === 'setup' && setupStatus) {
    return (
      <Setup
        status={setupStatus}
        onComplete={() => {
          show('loading');
          void refresh(true);
        }}
      />
    );
  }

  if (state === 'loading' || state === 'setup') {
    return (
      <main className="cw-auth-page">
        <div className="cw-auth-card cw-auth-card--centered" role="status" aria-live="polite">
          <img src="/icon.png" width="48" height="48" alt="PiBot" />
          <div className="cw-auth-loading">
            <Loader2 size={18} className="cw-spin" aria-hidden="true" />
            <span>{t('正在连接中心…', 'Connecting to center…')}</span>
          </div>
        </div>
      </main>
    );
  }

  if (state === 'logout-failed' || state === 'denied') {
    const signingOut = state === 'logout-failed';
    return (
      <main className="cw-auth-page">
        <section className="cw-auth-card cw-auth-card--centered">
          <p role="alert">{signingOut
            ? t('无法确认已退出登录，请检查连接后重试。', 'Sign-out could not be confirmed. Check your connection and try again.')
            : t('当前会话没有访问权限，请重新检查会话。', 'Access denied. Check your session again.')}</p>
          <button className="cw-btn cw-btn--primary" type="button" onClick={() => signingOut ? void handleLogout() : void refresh()}>
            {signingOut ? t('重试退出', 'Retry sign-out') : t('重新检查', 'Check again')}
          </button>
        </section>
      </main>
    );
  }

  if (state === 'offline') {
    return (
      <main className="cw-auth-page">
        <section className="cw-auth-card cw-auth-card--centered">
          <div className="cw-auth-header">
            <WifiOff className="cw-auth-alert-title" size={32} aria-hidden="true" />
            <h1 className="cw-auth-title">{t('中心不可用', 'Center unavailable')}</h1>
            <p className="cw-auth-desc" role="alert">
              {t(
                '无法连接中心服务，请确认服务已启动或检查网络连接后重试。',
                'Unable to reach the center service. Verify it is running and check your network connection, then retry.',
              )}
            </p>
          </div>
          <div className="cw-auth-actions">
            <button type="button" className="cw-btn cw-btn--primary" onClick={() => void refresh(true)}>
              <RefreshCw size={15} aria-hidden="true" />
              <span>{t('重试连接', 'Retry connection')}</span>
            </button>
          </div>
        </section>
      </main>
    );
  }

  const logoutLabel = t('退出登录', 'Sign out');
  const shellActions = (
    <>
      <button
        type="button"
        className="cw-icon-btn"
        onClick={cycleTheme}
        aria-label={themeLabel}
        title={themeLabel}
      >
        {theme === 'system' ? (
          <Monitor size={19} aria-hidden="true" />
        ) : theme === 'dark' ? (
          <Moon size={19} aria-hidden="true" />
        ) : (
          <Sun size={19} aria-hidden="true" />
        )}
        <span className="cw-topbar-label">{themeShortLabel}</span>
      </button>
      <button
        type="button"
        className="cw-icon-btn"
        aria-label={logoutLabel}
        title={logoutLabel}
        onClick={handleLogout}
      >
        <LogOut size={19} aria-hidden="true" />
        <span className="cw-topbar-label">{logoutLabel}</span>
      </button>
    </>
  );

  const loginElement = (
    <Login
      onSuccess={() => {
        if (stateRef.current !== 'anonymous') return;
        cancelProbe();
        void refresh();
      }}
    />
  );

  const readyElement = state === 'anonymous' ? null : (
    <NoticeProvider key={state.workspace.key}>
      <ReadyShell
        workspace={state.workspace}
        interrupted={state.interrupted}
        onRetry={retry}
        actions={shellActions}
      />
    </NoticeProvider>
  );

  const rideElement = state === 'anonymous' ? null : (
    <NoticeProvider key={state.workspace.key}>
      <Suspense fallback={<main className="cw-auth-page" role="status">{t('加载打车确认…', 'Loading ride approval…')}</main>}>
        <RideApproval
          transport={state.workspace.transport}
          interrupted={state.interrupted}
          onRetry={retry}
          actions={shellActions}
        />
      </Suspense>
    </NoticeProvider>
  );

  return (
    <BrowserRouter>
      {state === 'anonymous' ? (
        <Routes>
          <Route path="/login" element={loginElement} />
          <Route path="/ride/:proposalId" element={loginElement} />
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      ) : (
        <Routes>
          <Route path="/" element={readyElement} />
          <Route path="/ride/:proposalId" element={rideElement} />
          <Route path="/login" element={<Navigate to="/" replace />} />
          <Route path="/models" element={<Navigate to="/providers" replace />} />
          <Route path="/providers/:providerId/models" element={<Navigate to="/providers" replace />} />
          <Route path="/capabilities/:installationId" element={<Navigate to="/capabilities" replace />} />
          <Route path="/devices/:deviceId/bots/:botId/capabilities" element={<Navigate to="/devices" replace />} />
          <Route path="/ops" element={<Navigate to="/webhooks" replace />} />
          <Route path="/providers" element={readyElement} />
          <Route path="/devices" element={readyElement} />
          <Route path="/capabilities" element={readyElement} />
          <Route path="/connectors" element={readyElement} />
          <Route path="/google" element={readyElement} />
          <Route path="/google/*" element={<Navigate to="/google" replace />} />
          <Route path="/vault" element={readyElement} />
          <Route path="/webhooks" element={readyElement} />
          <Route path="/files" element={readyElement} />
          <Route path="/releases" element={readyElement} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      )}
    </BrowserRouter>
  );
}
