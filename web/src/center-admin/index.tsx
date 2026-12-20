import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type * as React from 'react';
import { Boxes, ChevronDown, Cloud, Cpu, ExternalLink, Folder, KeyRound, MonitorSmartphone, Package, Plug, Webhook } from 'lucide-react';
import { useText } from '../ui';
import './center-admin.css';
import { clearCenterAdminCache, getCenterAdminScopeKey } from './cache';
import { CapabilitiesTab } from './CapabilitiesTab';
import { ConnectorsTab } from './ConnectorsTab';
import { DevicesTab } from './DevicesTab';
import { FilesTab } from './FilesTab';
import { GoogleTab, clearPendingGoogleFlow } from './GoogleTab';
import { ProvidersTab } from './ProvidersTab';
import { ReleasesTab } from './ReleasesTab';
import { VaultTab } from './VaultTab';
import { WebhooksTab } from './WebhooksTab';
import {
  CenterApiError,
  createBrokerCenterTransport,
  createCenterApi,
  createFetchCenterTransport,
  errorMessage,
} from './transport';
import type { CenterAdminPanelProps, CenterAdminTab } from './types';
import { QrSvg } from './qrSvg';

export {
  CenterApiError,
  QrSvg,
  clearCenterAdminCache,
  createBrokerCenterTransport,
  createCenterApi,
  createFetchCenterTransport,
  errorMessage,
};

export { openExternalUrl } from './openExternalUrl';

export type { FetchCenterTransport, FetchCenterTransportOptions } from './transport';
export type {
  CenterAdminPanelProps,
  CenterAdminTab,
  CenterTransport,
  GoogleAccountStatus,
  GoogleAuthorizeRequest,
  GoogleAuthorizeResponse,
  GoogleCancelRequest,
  GoogleCheckRequest,
  GoogleCheckResponse,
  GoogleClientStatus,
  GoogleConfigureRequest,
  GoogleFlowRequest,
  GoogleFlowResponse,
  GoogleRemoveRequest,
  GoogleRemoveResponse,
  GoogleRule,
  GoogleRuleRemoveRequest,
  GoogleRulesListResponse,
  GoogleServiceChoice,
  GoogleServiceId,
  GoogleServiceReadiness,
  GoogleServiceState,
  GoogleStatusResponse,
  QrLoginChallengeResponse,
  QrLoginClaimResponse,
  SessionInfo,
  SetupRequest,
  SetupStatus,
} from './types';

const TAB_ICONS = {
  providers: Cpu,
  devices: MonitorSmartphone,
  capabilities: Boxes,
  connectors: Plug,
  google: Cloud,
  vault: KeyRound,
  webhooks: Webhook,
  files: Folder,
  releases: Package,
} satisfies Record<CenterAdminTab, typeof Cpu>;

function normalizeCenterAdminTab(tab: CenterAdminTab | string | undefined): CenterAdminTab {
  if (tab && Object.prototype.hasOwnProperty.call(TAB_ICONS, tab)) {
    return tab as CenterAdminTab;
  }
  return 'providers';
}

export function CenterAdminPanel({
  transport,
  filesTransport,
  canEditFilePolicy,
  onQuoteFileInChat,
  embedded = false,
  initialTab = 'providers',
  activeTab,
  onTabChange,
  centerUrl,
  onOpenExternal,
  onOpenExternalUrl,
  hideTopbarExternal = false,
  onConfigureBot,
  onStartGoogleSetupWizard,
  renderQr,
  backHandlerRef,
}: CenterAdminPanelProps): React.JSX.Element {
  const t = useText();
  const [internalTab, setInternalTab] = useState<CenterAdminTab>(() =>
    normalizeCenterAdminTab(initialTab),
  );

  useEffect(() => {
    setInternalTab(normalizeCenterAdminTab(initialTab));
  }, [initialTab]);

  const currentTab: CenterAdminTab = normalizeCenterAdminTab(activeTab ?? internalTab);

  const shellRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Switching from a scrolled sticky rail must not land halfway through the new page.
    const shell = shellRef.current;
    if (shell && shell.getBoundingClientRect().top < 0) shell.scrollIntoView({ block: 'start' });
  }, [currentTab]);

  const navId = useId();
  const [navOpen, setNavOpen] = useState(false);
  const navButton = useRef<HTMLButtonElement>(null);
  const closeNav = useCallback(() => {
    if (!navOpen) return false;
    const toggle = navButton.current;
    setNavOpen(false);
    if (!toggle?.offsetWidth) return false;
    toggle.focus();
    return true;
  }, [navOpen]);

  const navGuardRef = useRef<((nextTab: CenterAdminTab) => boolean) | null>(null);
  const subviewBackHandlerRef = useRef<(() => boolean) | null>(null);

  const registerNavGuard = useCallback(
    (guard: ((nextTab: CenterAdminTab) => boolean) | null) => {
      navGuardRef.current = guard;
    },
    [],
  );

  const registerBackHandler = useCallback(
    (handler: () => boolean) => {
      subviewBackHandlerRef.current = handler;
      return () => {
        if (subviewBackHandlerRef.current === handler) {
          subviewBackHandlerRef.current = null;
        }
      };
    },
    [],
  );

  useEffect(() => {
    if (!backHandlerRef) return;
    backHandlerRef.current = () => closeNav() || Boolean(subviewBackHandlerRef.current?.());
    return () => {
      backHandlerRef.current = null;
    };
  }, [backHandlerRef, closeNav]);

  const commitTabChange = useCallback(
    (next: CenterAdminTab) => {
      if (activeTab === undefined) {
        setInternalTab(next);
      }
      onTabChange?.(next);
    },
    [activeTab, onTabChange],
  );

  const selectTab = useCallback(
    (next: CenterAdminTab) => {
      if (next === currentTab) return;
      if (navGuardRef.current && !navGuardRef.current(next)) {
        return;
      }
      commitTabChange(next);
    },
    [commitTabChange, currentTab],
  );

  const labels: Record<CenterAdminTab, string> = {
    providers: t('模型', 'Models'),
    devices: t('设备', 'Devices'),
    capabilities: t('能力', 'Capabilities'),
    connectors: t('连接器', 'Connectors'),
    google: 'Google',
    vault: t('密码库', 'Vault'),
    webhooks: 'Webhook',
    files: t('文件', 'Files'),
    releases: t('客户端发布', 'Releases'),
  };
  const CurrentIcon = TAB_ICONS[currentTab];

  const api = useMemo(() => createCenterApi(transport), [transport]);
  const scopeKey = useMemo(() => getCenterAdminScopeKey(transport, centerUrl), [transport, centerUrl]);

  const prevScopeRef = useRef(scopeKey);

  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev !== scopeKey) {
      clearCenterAdminCache(prev);
      clearPendingGoogleFlow(prev);
      prevScopeRef.current = scopeKey;
    }
  }, [scopeKey]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleUnauth = () => {
      clearCenterAdminCache(scopeKey);
      clearPendingGoogleFlow(scopeKey);
    };
    window.addEventListener('center-unauthenticated', handleUnauth);
    return () => window.removeEventListener('center-unauthenticated', handleUnauth);
  }, [scopeKey]);

  const renderActiveTab = (): React.JSX.Element => {
    switch (currentTab) {
      case 'providers':
        return (
          <ProvidersTab
            api={api}
            active
            cacheKey={scopeKey}
            onOpenExternalUrl={onOpenExternalUrl}
            onRegisterBackHandler={registerBackHandler}
          />
        );
      case 'devices':
        return (
          <DevicesTab
            api={api}
            active
            cacheKey={scopeKey}
            onConfigureBot={onConfigureBot}
            renderQr={renderQr}
            onRegisterBackHandler={registerBackHandler}
          />
        );
      case 'capabilities':
        return (
          <CapabilitiesTab
            api={api}
            active
            cacheKey={scopeKey}
            onOpenExternal={onOpenExternal}
            onOpenExternalUrl={onOpenExternalUrl}
            onRegisterBackHandler={registerBackHandler}
          />
        );
      case 'connectors':
        return <ConnectorsTab key={getCenterAdminScopeKey(transport)} api={api} />;
      case 'google':
        return (
          <GoogleTab
            api={api}
            active
            cacheKey={scopeKey}
            centerUrl={centerUrl}
            onOpenExternalUrl={onOpenExternalUrl}
            onConfigureBot={onConfigureBot}
            onStartGoogleSetupWizard={onStartGoogleSetupWizard}
          />
        );
      case 'vault':
        return <VaultTab api={api} active cacheKey={scopeKey} />;
      case 'webhooks':
        return (
          <WebhooksTab
            api={api}
            active
            cacheKey={scopeKey}
            onRegisterNavGuard={registerNavGuard}
            onNavigateTab={commitTabChange}
            onRegisterBackHandler={registerBackHandler}
          />
        );
      case 'files':
        return (
          <FilesTab
            transport={transport}
            filesTransport={filesTransport}
            canEditPolicy={canEditFilePolicy}
            embedded={embedded}
            onQuoteInChat={onQuoteFileInChat}
            onOpenExternal={onOpenExternal}
          />
        );
      case 'releases':
        return (
          <ReleasesTab
            api={api}
            active
            cacheKey={scopeKey}
            onOpenExternal={onOpenExternal}
          />
        );
    }
  };

  return (
    <div className={`ca-root${embedded ? ' is-embedded' : ''}`}>
      <div className="ca-shell" ref={shellRef}>
        <div
          className="ca-topbar"
          onKeyDown={event => {
            if (event.key === 'Escape' && navOpen) {
              event.stopPropagation();
              closeNav();
            }
          }}
        >
          <button
            type="button"
            ref={navButton}
            className="ca-nav-toggle"
            aria-controls={navId}
            aria-expanded={navOpen}
            onClick={() => setNavOpen(open => !open)}
          >
            <CurrentIcon size={20} aria-hidden="true" />
            {labels[currentTab]}
            <span className="ca-muted">{t('切换页面', 'Switch page')}</span>
            <ChevronDown size={18} aria-hidden="true" />
          </button>
          <nav id={navId} className="ca-nav" aria-label={t('中心管理导航', 'Center admin navigation')}>
            {(Object.keys(TAB_ICONS) as CenterAdminTab[]).map(id => {
              const Icon = TAB_ICONS[id];
              return (
                <button
                  key={id}
                  type="button"
                  aria-current={currentTab === id ? 'page' : undefined}
                  className={`ca-nav-btn ${currentTab === id ? 'is-active' : ''}`}
                  onClick={() => {
                    closeNav();
                    selectTab(id);
                  }}
                >
                  <Icon size={20} aria-hidden="true" />
                  {labels[id]}
                </button>
              );
            })}
          </nav>

          {onOpenExternal && !hideTopbarExternal && (
            <button
              type="button"
              className="ca-btn ca-btn-ghost ca-btn-sm ca-open-external"
              title={centerUrl ? t(`在浏览器打开 ${centerUrl}`, `Open ${centerUrl} in browser`) : t('在浏览器打开', 'Open in browser')}
              onClick={onOpenExternal}
            >
              <ExternalLink size={18} aria-hidden="true" />
              <span>{t('在浏览器打开', 'Open in browser')}</span>
            </button>
          )}
        </div>

        <main key={scopeKey} className="ca-workspace" aria-label={labels[currentTab]}>
          <div key={currentTab} className="ca-tab-pane">
            {renderActiveTab()}
          </div>
        </main>
      </div>
    </div>
  );
}
