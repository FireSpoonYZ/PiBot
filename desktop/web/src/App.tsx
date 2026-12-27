import { pendingIntentInProfile, pendingIntentPolicy } from '../../../web/src/connection/pendingRecords';
// Module 17 desktop 应用装配（core-owned）：连接管理、设备目录、
// 导航与全画布工作区渲染。token/CA 仅输入态存在，连接尝试结束后立即清空。
import { Component, createRef, useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import {
  ArrowLeft,
  ClipboardCheck,
  Download,
  Folder,
  FolderInput,
  LayoutDashboard,
  MessageSquare,
  ServerCog,
  Settings,
} from 'lucide-react';
import { DesktopRemoteError, request, toError } from './api';
import {
  createDesktopFilesTransport,
  type DesktopMainFileDropEvent,
} from './centerFilesApi';
import { useMainDropZone, useUploadProgressStripState } from './useCenterFilesHooks';
import {
  FilePreviewModal,
  FilesPanel,
  UploadProgressStrip,
  type CenterFileRecord,
  type CenterFilesTransport,
} from '../../../web/src/center-files';
import type {
  DesktopClientStatus,
  DesktopConnectionInput,
  DesktopUiProfile,
} from '../../../host-core/desktop-client.js';
import type { BotDirectoryEntry, DevicesDirectoryItem } from '../../../host-core/index.js';
import type { DesktopIdentity, DesktopPanelApi, DesktopViewApi } from './types';
import { PendingPanel } from './PendingPanel';
import { SettingsPanel, type CenterAdminTab, type DevicesSectionState, type SettingsTab } from './SettingsPanel';
import { BotChats, type BotChatsArchiveBridge, type SendRecordsTarget } from './BotChats';
import {
  CenterGate,
  isCenterAccessError,
  openCenterManagement,
  useCenterConnection,
  useDesktopTheme,
} from './CenterGate';
import { targetApi } from './targetApi';
import './DesktopShell.css';
import {
  CenterAdminPanel,
  CenterApiError,
  clearCenterAdminCache,
  createBrokerCenterTransport,
  type CenterTransport,
} from '../../../web/src/center-admin';
import { getCenterAdminScopeKey } from '../../../web/src/center-admin/cache';
import { clearPendingGoogleFlow } from '../../../web/src/center-admin/GoogleTab';
import { humanizeError, useText } from '../../../web/src/ui';
import { InlineBanner, Select, type SelectOption } from '../../../web/src/components/ui';
import { hasOpenFloatingPopover } from '../../../web/src/components/ui/Overlay';
import { ConnectionStatusPopover, type ConnectionPhase } from '../../../web/src/connection';
import { useClientUpdate } from '../../../web/src/ClientUpdateProvider';
import { useNotice, type NoticeContextValue, type NoticeTone } from '../../../web/src/notice';

type PrimaryView = 'chat' | 'tasks' | 'board';
type ReturnableView = PrimaryView | 'files';
type AppView = ReturnableView | 'pending' | 'settings' | 'center-admin';

function sameCenterProfile(a: DesktopIdentity | null, b: DesktopIdentity | null): boolean {
  return a?.profileId === b?.profileId && a?.kind === b?.kind &&
    (a?.kind !== 'local' || a.targetDeviceId === b?.targetDeviceId);
}

function isPrimaryView(view: AppView): view is PrimaryView {
  return view === 'chat' || view === 'tasks' || view === 'board';
}

function isReturnableView(view: AppView): view is ReturnableView {
  return isPrimaryView(view) || view === 'files';
}

export interface QuoteFileRequest {
  seq: number;
  file: CenterFileRecord;
}

interface ProfileFormState {
  title: string;
  kind: 'local' | 'relay';
  url: string;
  expectedDeviceId: string;
  deviceId: string;
}

type BotInspectorPanel = 'profile';

interface PendingBotNavigation {
  deviceId: string;
  botId: string;
  panel?: BotInspectorPanel;
  fromCenterAdminTab?: CenterAdminTab;
}

interface AppState {
  busy: boolean;
  profiles: DesktopUiProfile[];
  profilesError: string | null;
  selectedProfileId: string | null;
  status: DesktopClientStatus | null;
  /** 不可变快照：与 api 可变 getter 分离，供子面板按 props 旧值检测变化。 */
  identity: DesktopIdentity | null;
  transportConnected: boolean;
  view: AppView;
  returnView: ReturnableView;
  token: string;
  ca: string;
  form: ProfileFormState;
  globalError: string | null;
  globalErrorSeq: number;
  /** transport/relay 断开提示（可恢复）；供左栏 ConnectionStatusPopover 呈现。 */
  connectionError: string | null;
  checkingConnection: boolean;
  selectedDeviceId: string;
  pendingTarget?: SendRecordsTarget;
  pendingBotTarget?: PendingBotNavigation;
  pendingAttention: { identity: DesktopIdentity; deviceId: string } | null;
  taskWaitingCount: number;
  settingsTab: SettingsTab;
  centerAdminTab: CenterAdminTab;
  centerAccessDenied: boolean;
  profileTokens: Record<string, string>;
  devices: DevicesSectionState;
  archiveBridge: BotChatsArchiveBridge | null;
  quoteFileRequest: QuoteFileRequest | null;
  pendingFilesPreview: { seq: number; fileId: string } | null;
}

interface AppProps {
  api: DesktopPanelApi;
  /** false = 页面不可见（手机切回本机页）：停止面板观察/只读轮询，不断连、不释放会话。 */
  pageActive?: boolean;
  /** CenterGate hook 桥接：中心会话状态与断开（浏览器标签条目不离开页面）。 */
  centerConnection: ReturnType<typeof useCenterConnection>;
  /** 主题三档（由 useDesktopTheme 注入）。 */
  theme: 'light' | 'dark' | 'system';
  setTheme: (theme: 'light' | 'dark' | 'system') => void;
  /** 全局统一通知层（useNotice / NoticeProvider）。 */
  notice: NoticeContextValue;
  t: (zh: string, en: string) => string;
  /** 桌宠点击主动提醒时由宿主桥接切换到目标 Bot 会话。 */
  onRegisterOpenBot?: (handler: ((deviceId: string, botId: string) => void) | null) => void;
  /** 桌宠点击「查看文件 / 打开文件库」时切换到中心文件视图。 */
  onRegisterOpenFiles?: (handler: ((fileId?: string) => void) | null) => void;
}

function runId(): string {
  return 'p-' + Date.now().toString(36) + '-' + crypto.randomUUID().slice(0, 8);
}

function mapNoticeTone(tone: 'danger' | 'warning' | 'info' | 'success' | 'progress'): NoticeTone {
  if (tone === 'danger') return 'error';
  if (tone === 'warning') return 'warning';
  if (tone === 'success') return 'success';
  return 'info';
}

const emptyDevices: DevicesSectionState = {
  items: [],
  nextCursor: null,
  error: null,
  busy: false,
  loadedAt: null,
  loaded: false,
  stale: false,
};

/** 实际连接状态统一口径：transport 已断开/身份已作废时，缓存的 connected 不得再当在线。
 * connecting 仍是当前正在连接，failed 指上次连接失败；纯展示，不新增 broker 调用、不自动重连。 */
function phaseText(
  status: DesktopClientStatus | null,
  transportConnected: boolean,
  t: (zh: string, en: string) => string,
): string {
  if (!status) return t('未连接', 'Disconnected');
  if (status.phase === 'connecting') return t('连接中', 'Connecting');
  if (status.phase === 'failed') return t('连接失败', 'Connection failed');
  return status.phase === 'connected' && transportConnected ? t('已连接', 'Connected') : t('未连接', 'Disconnected');
}

function ClientUpdateRailButton({ active, onOpen }: { active: boolean; onOpen(): void }) {
  const t = useText();
  const update = useClientUpdate();
  const status = update?.status;
  if (!update?.ready || !status?.release ||
      !['available', 'downloading', 'downloaded', 'waiting-tasks', 'installing'].includes(status.phase)) return null;
  const label = t('客户端更新 · ', 'Client update · ') + status.release.version;
  return (
    <button
      type="button"
      className={'rail-item' + (active ? ' active' : '')}
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={onOpen}
    >
      <span className="rail-icon-wrap"><Download size={20} aria-hidden="true" /></span>
      <span className="rail-label">{t('更新', 'Update')}</span>
    </button>
  );
}

function DesktopFilesWorkspace({
  transport,
  centerAvailable,
  isLocalDirect,
  active,
  onQuoteInChat,
  onOpenConnectionSettings,
  pendingPreview,
  onPreviewConsumed,
  notice,
  t,
}: {
  transport: CenterFilesTransport | null;
  centerAvailable: boolean;
  isLocalDirect: boolean;
  active: boolean;
  onQuoteInChat: (file: CenterFileRecord) => void;
  onOpenConnectionSettings: () => void;
  pendingPreview: { seq: number; fileId: string } | null;
  onPreviewConsumed: (seq: number) => void;
  notice: NoticeContextValue;
  t: (zh: string, en: string) => string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [previewFile, setPreviewFile] = useState<CenterFileRecord | null>(null);
  const uploadStrip = useUploadProgressStripState(active && centerAvailable && Boolean(transport));

  const handleDropEvent = useCallback(
    (ev: DesktopMainFileDropEvent) => {
      if (ev.phase === 'done') {
        setRefreshKey((n) => n + 1);
        const count = ev.files?.length ?? 0;
        const skipped = ev.skipped ?? [];
        if (count > 0) {
          notice.notify({
            id: 'desktop-files-drop-done',
            tone: skipped.length > 0 ? 'warning' : 'success',
            title: t(`已上传 ${count} 个文件到中心文件库`, `Uploaded ${count} file(s) to Center Files`),
            detail:
              skipped.length > 0
                ? t(`已跳过不支持项：${skipped.join('、')}`, `Skipped unsupported items: ${skipped.join(', ')}`)
                : undefined,
          });
        } else if (skipped.length > 0) {
          notice.notify({
            id: 'desktop-files-drop-skipped',
            tone: 'warning',
            title: t('未上传任何文件', 'No files uploaded'),
            detail: t(`已跳过不支持项：${skipped.join('、')}`, `Skipped unsupported items: ${skipped.join(', ')}`),
          });
        }
      } else if (ev.phase === 'error') {
        const count = ev.files?.length ?? 0;
        if (count > 0) setRefreshKey((n) => n + 1);
        notice.notify({
          id: 'desktop-files-drop-error',
          tone: 'error',
          title: t('拖放上传未完成', 'Drag-and-drop upload failed'),
          detail: ev.error || undefined,
        });
      }
    },
    [notice, t],
  );

  const { dropHover } = useMainDropZone({
    containerRef,
    active: active && centerAvailable && Boolean(transport),
    target: 'files',
    onDropEvent: handleDropEvent,
  });

  useEffect(() => {
    if (!pendingPreview || !transport || !centerAvailable) return;
    let cancelled = false;
    const { seq, fileId } = pendingPreview;
    onPreviewConsumed(seq);
    void transport
      .resolve([fileId])
      .then((res) => {
        if (cancelled) return;
        const hit = res.items.find((item) => item.fileId === fileId && item.status === 'active' && item.file);
        if (hit?.file) {
          setPreviewFile(hit.file);
        } else {
          notice.notify({
            id: 'desktop-files-preview-missing',
            tone: 'warning',
            title: t('该文件已从中心移除或暂不可用', 'This file was removed or is unavailable'),
          });
        }
      })
      .catch((e) => {
        if (!cancelled) {
          notice.notify({
            id: 'desktop-files-preview-error',
            tone: 'error',
            title: t('无法加载文件信息', 'Failed to load file details'),
            detail: toError(e).message,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [pendingPreview, transport, centerAvailable, onPreviewConsumed, notice, t]);

  if (!transport) {
    return (
      <div className="desktop-center-view desktop-files-view">
        <div className="desktop-center-inner">
          <div className="settings-empty-card">
            <h4>
              {isLocalDirect
                ? t('局域网直连模式下中心文件库不可用', 'Center Files unavailable in LAN direct mode')
                : t('尚未连接到 PiBot 中心', 'Not connected to PiBot Center')}
            </h4>
            <p className="metadata">
              {t(
                '连接到 PiBot 中心后，无需打开任何智能体即可在此统一浏览、上传、预览、下载并在对话中 @引用文件。',
                'Connect to a PiBot Center to browse, upload, preview, download, and @mention files across chats.',
              )}
            </p>
            <button
              type="button"
              className="primary-button"
              onClick={onOpenConnectionSettings}
            >
              {t('前往连接与本机服务', 'Open Connection & Service')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`desktop-files-view${dropHover ? ' is-drop-hover' : ''}`}
    >
      {uploadStrip.items.length > 0 ? (
        <div className="desktop-files-upload-bar">
          <UploadProgressStrip
            items={uploadStrip.items}
            onCancel={transport.cancelUpload ? (taskId) => void transport.cancelUpload?.(taskId) : undefined}
            onDismiss={uploadStrip.dismiss}
          />
        </div>
      ) : null}
      <div className="desktop-files-panel-host">
        <FilesPanel
          transport={transport}
          canEditPolicy={false}
          onQuoteInChat={onQuoteInChat}
          refreshKey={refreshKey}
        />
      </div>
      {dropHover ? (
        <div className="desktop-drop-overlay" aria-live="polite">
          <div className="desktop-drop-overlay-card">
            <Folder size={22} aria-hidden="true" />
            <span>{t('松手即可上传到中心文件库', 'Drop files to upload to Center Files')}</span>
          </div>
        </div>
      ) : null}
      <FilePreviewModal
        file={previewFile}
        transport={transport}
        open={Boolean(previewFile)}
        onClose={() => setPreviewFile(null)}
        onQuoteInChat={(file) => {
          setPreviewFile(null);
          onQuoteInChat(file);
        }}
        onDeleted={() => {
          setPreviewFile(null);
          setRefreshKey((n) => n + 1);
        }}
        onRenamed={(updated) => {
          setPreviewFile(updated);
          setRefreshKey((n) => n + 1);
        }}
      />
    </div>
  );
}

class App extends Component<AppProps, AppState> {
  private unsub: (() => void) | null = null;
  private unsubErrors: (() => void) | null = null;
  private unsubPending: (() => void) | null = null;
  private pendingRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingRead = 0;
  /** 同步在途标记：state.busy 在重渲染前不能防双击。 */
  private actionInFlight = false;
  private scopedKey = '';
  private scopedApi: DesktopViewApi | null = null;
  private devicesMounted = true;
  private devicesRequestId = 0;
  private refreshingProfiles = false;
  private pendingBotErrorShown = false;
  private lastPendingBotError: string | null = null;
  private centerAdminOpenerRef = createRef<HTMLButtonElement>();
  private settingsOpenerRef = createRef<HTMLButtonElement>();
  private workspaceReturnFocusEl: HTMLElement | null = null;
  private centerTransportCache: {
    api: DesktopPanelApi;
    identity: DesktopIdentity;
    transport: CenterTransport;
  } | null = null;
  private desktopFilesTransport: CenterFilesTransport | null = null;
  private quoteFileSeq = 0;
  private filesPreviewSeq = 0;
  /** 显式断开/connect 进行中不做恢复采纳：不得违背用户意图把 transport 重新置真。 */
  private suppressRecovery = false;
  /** 已应用的 broker generation；变化表示后端已重连，旧 UI 身份代次必须作废。 */
  private lastBrokerGeneration: number | undefined;

  private isTextInputFocused(): boolean {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return false;
    const tag = active.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return active.isContentEditable;
  }

  private hasOpenDialog(): boolean {
    return Boolean(
      document.querySelector(
        '[role="dialog"][data-state="open"], [data-ui-dialog="open"], [role="alertdialog"][data-state="open"]',
      ),
    );
  }

  private handleWorkspaceKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (this.state.view !== 'settings' && this.state.view !== 'center-admin') return;
    if (this.hasOpenDialog() || hasOpenFloatingPopover() || this.isTextInputFocused()) return;
    e.preventDefault();
    this.returnToWorkspace();
  };

  private reportActionError(message: string): void {
    if (this.state.view === 'settings') {
      this.setState((s) => ({
        globalError: message,
        globalErrorSeq: s.globalErrorSeq + 1,
      }));
    } else {
      this.pushErrorNotice('desktop-action-error', message);
    }
  }

  private canRequestCenter(): boolean {
    return this.devicesMounted && !this.suppressRecovery && !this.state.centerAccessDenied &&
      this.props.centerConnection.status?.state === 'ready' && this.props.api.transportConnected;
  }

  private clearCenterTransports(): void {
    if (this.centerTransportCache) {
      const scope = getCenterAdminScopeKey(this.centerTransportCache.transport);
      clearCenterAdminCache(scope);
      clearPendingGoogleFlow(scope);
      this.centerTransportCache = null;
    }
    this.desktopFilesTransport = null;
  }

  private handleCenterFailure(error: unknown, read = true): never {
    if (isCenterAccessError(error, read)) {
      this.clearCenterTransports();
      this.setState({ centerAccessDenied: true });
    } else if (this.canRequestCenter() && this.props.api.identity?.kind === 'relay' &&
        ['CENTER_OFFLINE', 'NOT_CONNECTED'].includes(toError(error).code)) {
      this.props.api.setTransportConnected(false);
      void this.props.centerConnection.checkCenter();
    }
    throw error;
  }

  private getDesktopFilesTransport(): CenterFilesTransport | null {
    if (!isTauri() || this.state.identity?.kind === 'local' || this.suppressRecovery || this.state.centerAccessDenied ||
        this.props.centerConnection.status?.state === 'disconnected') return null;
    if (!this.desktopFilesTransport && this.canRequestCenter()) {
      const files = createDesktopFilesTransport({
        isAvailable: () => this.desktopFilesTransport === transport && this.canRequestCenter(),
        onSkipped: (skipped) => {
          this.props.notice.notify({
            id: 'desktop-files-skipped',
            tone: 'warning',
            title: this.props.t('部分项目已跳过（不支持文件夹或符号链接）', 'Some items were skipped (folders/symlinks unsupported)'),
            detail: skipped.join(this.props.t('、', ', ')),
          });
        },
      });
      const failed = (error: unknown): never => {
        if (this.desktopFilesTransport === transport) this.handleCenterFailure(error);
        throw error;
      };
      const transport: CenterFilesTransport = {
        ...files,
        list: params => files.list(params).catch(failed),
        resolve: ids => files.resolve(ids).catch(failed),
        getPolicy: () => files.getPolicy().catch(failed),
        preview: id => files.preview(id).catch(failed),
        pickAndUpload: progress => files.pickAndUpload!(progress).catch(failed),
        download: (file, options) => files.download(file, options).catch(failed),
        rename: (id, name) => files.rename(id, name).catch(failed),
        remove: id => files.remove(id).catch(failed),
      };
      this.desktopFilesTransport = transport;
    }
    return this.desktopFilesTransport;
  }

  private handleQuoteFileInChat = (file: CenterFileRecord): void => {
    const seq = ++this.quoteFileSeq;
    this.setState({
      view: 'chat',
      returnView: 'chat',
      pendingTarget: undefined,
      globalError: null,
      quoteFileRequest: { seq, file },
    });
  };

  private handleQuoteFileConsumed = (seq: number): void => {
    this.setState((s) =>
      s.quoteFileRequest?.seq === seq ? { quoteFileRequest: null } : null,
    );
  };

  private handleOpenFilesFromPet = (fileId?: string): void => {
    const nextPreview =
      typeof fileId === 'string' && fileId.trim()
        ? { seq: ++this.filesPreviewSeq, fileId: fileId.trim() }
        : null;
    this.setState((s) => ({
      view: 'files',
      returnView: 'files',
      pendingTarget: undefined,
      globalError: null,
      pendingFilesPreview: nextPreview ?? s.pendingFilesPreview,
    }));
  };

  private handleFilesPreviewConsumed = (seq: number): void => {
    this.setState((s) =>
      s.pendingFilesPreview?.seq === seq ? { pendingFilesPreview: null } : null,
    );
  };

  private getCenterTransport(): CenterTransport | null {
    const { api, t } = this.props;
    const identity = this.state.identity;
    if (!identity || this.suppressRecovery || this.state.centerAccessDenied ||
        this.props.centerConnection.status?.state === 'disconnected') return null;
    const cached = this.centerTransportCache;
    if (cached && cached.api === api && sameCenterProfile(cached.identity, identity)) {
      return cached.transport;
    }
    if (!this.canRequestCenter()) return null;
    // Keep the panel's transport stable, but freeze the current generation before
    // entering the broker queue so an old write cannot run on a new connection.
    const transport: CenterTransport = {
      request: async <T,>(...args: Parameters<CenterTransport['request']>) => {
        const current = api.identity;
        const requireConnection = () => {
          if (!this.canRequestCenter() || this.centerTransportCache?.transport !== transport ||
              !current || !sameCenterProfile(identity, current) || current !== api.identity) {
            throw new CenterApiError('CENTER_OFFLINE', t('连接已中断，请恢复连接后重试。', 'Offline. Reconnect and try again.'), 503);
          }
          return current;
        };
        requireConnection();
        const broker = createBrokerCenterTransport((op, params) =>
          (api.broker as (id: DesktopIdentity, op: string, params: Record<string, unknown>) => Promise<unknown>)(
            requireConnection(), op, params,
          ),
        );
        try {
          return await broker.request<T>(...args);
        } catch (error) {
          if (this.centerTransportCache?.transport === transport && current === api.identity) {
            this.handleCenterFailure(error, args[0] === 'GET');
          }
          throw error;
        }
      },
    };
    this.centerTransportCache = { api, identity, transport };
    return transport;
  }

  /**
   * 与 broker transport 快照对齐（来自 Gate 普通轮询或手动检查）：
   * - phase 非 connected → transport 置 false；
   * - generation 变化（含 UI 一直 true 期间的后端重连）→ 先置 false 作废旧身份代次与观察，
   *   再重新置 true 安装新连接观察，组件按新 sess 重建只读观察；
   * - 仅当身份端点与当前 profile 的 relay url/deviceId 一致、且非显式断开/切换中时采纳。
   * 不发起 connect、不重放写入；显式断开（suppressRecovery）保持离线。
   */
  private applyBrokerSnapshot(broker: DesktopClientStatus | null | undefined): void {
    if (!broker || this.props.centerConnection.status?.state !== 'ready' || this.actionInFlight ||
        (this.lastBrokerGeneration !== undefined && broker.generation < this.lastBrokerGeneration)) return;
    const api = this.props.api;
    const identity = api.identity;
    if (!identity) return;
    const genChanged =
      this.lastBrokerGeneration !== undefined && broker.generation !== this.lastBrokerGeneration;
    this.lastBrokerGeneration = broker.generation;
    const conn = broker.connection;
    const profile = api.snapshot?.state.profiles.find((p) => p.id === identity.profileId);
    if (identity.kind === 'local') {
      // 中心可能接管原 transport；本机档案仅由显式连接置为在线。
      if (api.transportConnected && (genChanged || broker.phase !== 'connected' || conn?.kind !== 'local' ||
          conn.deviceId !== identity.targetDeviceId || profile?.url !== conn.url)) {
        api.setTransportConnected(false);
      }
      return;
    }
    if (broker.phase !== 'connected' || conn?.kind !== 'relay' || profile?.kind !== 'relay' ||
        profile.url !== conn.url || profile.deviceId !== conn.deviceId) {
      if (api.transportConnected) api.setTransportConnected(false);
      return;
    }
    if (this.suppressRecovery) return;
    if (genChanged && api.transportConnected) api.setTransportConnected(false);
    if (!api.transportConnected) {
      this.setState({ status: broker });
      api.setTransportConnected(true);
    }
  }

  /** 手动「检查连接」：只读 status 后走同一采纳路径；显式断开明确提示回设置重连。 */
  private checkConnection = async (): Promise<void> => {
    const { api, centerConnection, t } = this.props;
    const identity = api.identity;
    this.setState({ checkingConnection: true });
    try {
      if (centerConnection.status?.state !== 'ready') {
        await centerConnection.checkCenter();
        return;
      }
      if (!identity) {
        await this.refreshProfiles();
        return;
      }
      const st = await request('status', {});
      if (!this.devicesMounted || api.identity !== identity ||
          this.props.centerConnection.status?.state !== 'ready' ||
          this.props.centerConnection.status.broker !== centerConnection.status.broker) return;
      this.setState({ status: st });
      this.applyBrokerSnapshot(st);
      if (this.props.api.transportConnected) return;
      this.setState({
        connectionError:
          st.phase === 'disconnected'
            ? t('连接已断开：请在「设置」中重新连接中心或局域网直连档案。', 'Disconnected: reconnect to the center or a LAN direct profile in Settings.')
            : st.phase === 'connecting'
              ? t('连接已中断，正在恢复中…', 'Connection interrupted, recovering…')
              : t('连接不可用：请检查中心与网络后重试。', 'Connection unavailable: check the center and network, then retry.'),
      });
    } catch (e) {
      if (this.devicesMounted) {
        this.setState({
          connectionError: t('检查连接失败：', 'Connection check failed: ') + toError(e).message,
        });
      }
    } finally {
      if (this.devicesMounted) this.setState({ checkingConnection: false });
    }
  };

  private pushErrorNotice(id: string, message: string | null): void {
    const trimmed = message?.trim() ?? '';
    if (!trimmed) {
      this.props.notice.dismiss(id);
      return;
    }
    const parsed = humanizeError(trimmed, this.props.t);
    const title = parsed?.title || trimmed;
    const detailParts = [parsed?.description, parsed?.detail].filter(
      (part): part is string => Boolean(part && part.trim() && part.trim() !== title),
    );
    this.props.notice.notify({
      id,
      tone: parsed ? mapNoticeTone(parsed.tone) : 'error',
      title,
      detail: detailParts.length > 0 ? detailParts.join('\n') : undefined,
    });
  }

  constructor(props: AppProps) {
    super(props);
    this.state = {
      busy: true,
      profiles: [],
      profilesError: null,
      selectedProfileId: null,
      status: null,
      identity: null,
      transportConnected: false,
      view: 'chat',
      returnView: 'chat',
      token: '',
      ca: '',
      form: { title: '', kind: 'local', url: '', expectedDeviceId: '', deviceId: '' },
      globalError: null,
      globalErrorSeq: 0,
      connectionError: null,
      checkingConnection: false,
      selectedDeviceId: '',
      pendingAttention: null,
      taskWaitingCount: 0,
      settingsTab: 'connection',
      centerAdminTab: 'providers',
      centerAccessDenied: false,
      profileTokens: {},
      devices: emptyDevices,
      archiveBridge: null,
      quoteFileRequest: null,
      pendingFilesPreview: null,
    };
  }

  private handleArchiveBridge = (archiveBridge: BotChatsArchiveBridge | null): void => {
    this.setState({ archiveBridge });
  };

  private handleOpenArchivedBotHistory = (bot: BotDirectoryEntry): void => {
    this.state.archiveBridge?.openBotHistory(bot);
    this.setState({
      view: 'chat',
      returnView: 'chat',
      pendingTarget: undefined,
      pendingBotTarget: undefined,
      globalError: null,
    });
  };

  private captureWorkspaceOpener(fallback: HTMLElement | null): void {
    if (!isReturnableView(this.state.view)) return;
    const active = document.activeElement;
    this.workspaceReturnFocusEl =
      active instanceof HTMLElement && active !== document.body ? active : fallback;
  }

  private openSettingsView = (tab?: SettingsTab): void => {
    this.captureWorkspaceOpener(this.settingsOpenerRef.current);
    this.setState((s) => ({
      view: 'settings',
      settingsTab: tab ?? s.settingsTab,
      returnView: isReturnableView(s.view) ? s.view : s.returnView,
      pendingTarget: undefined,
    }));
  };

  private openCenterAdminSettings = (tab?: CenterAdminTab): void => {
    this.captureWorkspaceOpener(this.centerAdminOpenerRef.current);
    this.props.notice.dismiss('desktop-bot-deeplink');
    this.setState((s) => ({
      view: 'center-admin',
      centerAdminTab: tab ?? 'providers',
      returnView: isReturnableView(s.view) ? s.view : s.returnView,
      pendingTarget: undefined,
      globalError: null,
    }));
  };

  private returnToWorkspace = (): void => {
    const fromView = this.state.view;
    const opener = this.workspaceReturnFocusEl;
    this.workspaceReturnFocusEl = null;
    this.setState(
      (s) => ({
        view: s.returnView,
        pendingTarget: undefined,
        globalError: null,
      }),
      () => {
        if (!this.devicesMounted) return;
        const fallback =
          fromView === 'center-admin'
            ? this.centerAdminOpenerRef.current
            : fromView === 'settings'
              ? this.settingsOpenerRef.current
              : null;
        const target = opener && opener.isConnected ? opener : fallback;
        target?.focus();
      },
    );
  };

  private openBotConversationPanel(
    bridge: BotChatsArchiveBridge,
    target: SendRecordsTarget,
    panel?: BotInspectorPanel,
  ): void {
    (bridge.openConversation as (target: SendRecordsTarget, panel?: BotInspectorPanel) => void)(target, panel);
  }

  private retryPendingBotNavigation = (): void => {
    const pendingTarget = this.state.pendingBotTarget;
    if (!pendingTarget) {
      this.props.notice.dismiss('desktop-bot-deeplink');
      return;
    }
    const bridge = this.state.archiveBridge;
    if (bridge?.conversationName(pendingTarget)) {
      this.openBotConversationPanel(
        bridge,
        { deviceId: pendingTarget.deviceId, botId: pendingTarget.botId },
        pendingTarget.panel,
      );
      this.pendingBotErrorShown = false;
      this.lastPendingBotError = null;
      this.props.notice.dismiss('desktop-bot-deeplink');
      this.setState({ pendingBotTarget: undefined });
      return;
    }
    this.pendingBotErrorShown = false;
    this.lastPendingBotError = null;
    this.props.notice.dismiss('desktop-bot-deeplink');
    if (bridge?.online && this.state.transportConnected) {
      bridge.refresh();
    } else {
      void this.checkConnection().then(() => {
        if (this.devicesMounted && this.state.pendingBotTarget && this.state.archiveBridge?.online) {
          this.state.archiveBridge.refresh();
        }
      });
    }
  };

  private notifyPendingBotError(errorMessage: string | null): void {
    const { t } = this.props;
    const parsed = errorMessage ? humanizeError(errorMessage, t) : null;
    const detail = parsed
      ? [parsed.title, parsed.description, parsed.detail].filter(Boolean).join('\n')
      : (errorMessage || undefined);
    this.props.notice.notify({
      id: 'desktop-bot-deeplink',
      tone: 'warning',
      title: t('无法同步 Bot 目录，请重试以打开该 Bot。', 'Could not sync the bot directory. Retry to open the bot.'),
      detail,
      sticky: true,
      action: {
        label: t('重试', 'Retry'),
        onClick: this.retryPendingBotNavigation,
      },
    });
  }

  private notifyPendingBotMissing(fromCenterAdminTab?: CenterAdminTab): void {
    const { t } = this.props;
    this.props.notice.notify({
      id: 'desktop-bot-deeplink',
      tone: 'warning',
      title: t('找不到该 Bot，可能已删除或尚未同步。', 'Bot not found. It may have been deleted or not yet synced.'),
      sticky: true,
      action: {
        label: t('返回中心管理', 'Back to Center Admin'),
        onClick: () => {
          this.props.notice.dismiss('desktop-bot-deeplink');
          this.openCenterAdminSettings(fromCenterAdminTab ?? this.state.centerAdminTab);
        },
      },
    });
  }

  private handleOpenBotFromPet = (deviceId: string, botId: string): void => {
    this.handleOpenBotConversation(deviceId, botId);
  };

  private handleOpenBotConversation = (
    deviceId: string,
    botId: string,
    panel?: BotInspectorPanel,
  ): void => {
    const target: SendRecordsTarget = { deviceId, botId };
    this.pendingBotErrorShown = false;
    this.lastPendingBotError = null;
    this.props.notice.dismiss('desktop-bot-deeplink');
    if (this.state.archiveBridge?.conversationName(target)) {
      this.openBotConversationPanel(this.state.archiveBridge, target, panel);
      this.setState({
        view: 'chat',
        returnView: 'chat',
        pendingTarget: undefined,
        pendingBotTarget: undefined,
        globalError: null,
      });
    } else {
      const wasAlreadyChat = this.state.view === 'chat';
      const fromCenterAdminTab = this.state.view === 'center-admin' ? this.state.centerAdminTab : undefined;
      this.setState(
        {
          view: 'chat',
          returnView: 'chat',
          pendingTarget: undefined,
          pendingBotTarget: { deviceId, botId, panel, fromCenterAdminTab },
          globalError: null,
        },
        () => {
          if (!this.devicesMounted || !this.state.pendingBotTarget) return;
          const bridge = this.state.archiveBridge;
          if (!this.state.transportConnected || (bridge && !bridge.online)) {
            this.pendingBotErrorShown = true;
            this.lastPendingBotError = bridge?.error ?? null;
            this.notifyPendingBotError(bridge?.error ?? null);
          } else if (wasAlreadyChat && bridge && !bridge.loading) {
            bridge.refresh();
          }
        },
      );
    }
  };

  private sendRecordsNavigation(): { deviceId?: string; needsAttention: boolean } {
    const { identity, snapshot } = this.props.api;
    const message = this.state.pendingAttention;
    if (identity && message?.identity === identity) return { deviceId: message.deviceId, needsAttention: true };
    let receiptDeviceId: string | undefined;
    if (identity && snapshot) {
      for (const intent of snapshot.state.intents) {
        if (!pendingIntentInProfile(intent, identity)) continue;
        const policy = pendingIntentPolicy(intent, snapshot.state.intents);
        if (policy.view === 'attention') return { deviceId: intent.targetDeviceId, needsAttention: true };
        if (policy.action === 'confirm-group') receiptDeviceId ??= intent.targetDeviceId;
      }
    }
    return { deviceId: receiptDeviceId, needsAttention: false };
  }

  private schedulePendingRefresh = (): void => {
    clearTimeout(this.pendingRefreshTimer);
    const identity = this.props.api.identity;
    const read = ++this.pendingRead;
    if (!identity) return;
    this.pendingRefreshTimer = setTimeout(async () => {
      const { api } = this.props;
      if (api.identity !== identity) return;
      try {
        const [unknown, queued] = await Promise.all([
          api.broker(identity, 'pending_list', { options: { state: 'unconfirmed', limit: 1 } }),
          api.broker(identity, 'pending_list', { options: { state: 'pending', limit: 1 } }),
        ]);
        if (!this.devicesMounted || read !== this.pendingRead || api.identity !== identity) return;
        const record = [...unknown.items, ...queued.items].find((item) =>
          identity.kind === 'relay' || item.targetDeviceId === identity.targetDeviceId,
        );
        this.setState({ pendingAttention: record ? { identity, deviceId: record.targetDeviceId } : null });
      } catch {
        if (this.devicesMounted && read === this.pendingRead && api.identity === identity) {
          this.setState({ pendingAttention: null });
        }
      }
    }, 180);
  };

  private openSendRecords = (target?: SendRecordsTarget): void => {
    if (!target && this.state.view === 'pending') return;
    const identity = this.props.api.identity;
    if (!identity || (target && identity.kind === 'local' && target.deviceId !== identity.targetDeviceId)) return;
    const { deviceId } = this.sendRecordsNavigation();
    this.setState((state) => ({
      view: 'pending',
      pendingTarget: target,
      returnView: isReturnableView(state.view) ? state.view : state.returnView,
      selectedDeviceId: target?.deviceId || deviceId || state.selectedDeviceId || identity.targetDeviceId,
      globalError: null,
    }));
  };

  componentDidMount(): void {
    this.unsub = this.props.api.subscribe(() => {
      if (!sameCenterProfile(this.state.identity, this.props.api.identity)) this.clearCenterTransports();
      this.setState({
        profiles: this.props.api.snapshot ? this.props.api.snapshot.state.profiles : [],
        identity: this.props.api.identity,
        transportConnected: this.props.api.transportConnected,
      });
    });
    this.unsubErrors = this.props.api.subscribeErrors((message) => {
      this.pushErrorNotice('desktop-runtime-error', message);
    });
    this.unsubPending = this.props.api.subscribePending(this.schedulePendingRefresh);
    this.props.onRegisterOpenBot?.(this.handleOpenBotFromPet);
    this.props.onRegisterOpenFiles?.(this.handleOpenFilesFromPet);
    window.addEventListener('keydown', this.handleWorkspaceKeyDown);
    void this.refreshProfiles();
    void this.loadDevices();
    this.schedulePendingRefresh();
  }

  componentWillUnmount(): void {
    this.devicesMounted = false;
    this.clearCenterTransports();
    this.workspaceReturnFocusEl = null;
    this.props.onRegisterOpenBot?.(null);
    this.props.onRegisterOpenFiles?.(null);
    if (this.unsub) this.unsub();
    if (this.unsubErrors) this.unsubErrors();
    if (this.unsubPending) this.unsubPending();
    window.removeEventListener('keydown', this.handleWorkspaceKeyDown);
    clearTimeout(this.pendingRefreshTimer);
    this.props.notice.dismiss('desktop-global-error');
    this.props.notice.dismiss('desktop-runtime-error');
    this.props.notice.dismiss('desktop-action-error');
    this.props.notice.dismiss('desktop-bot-deeplink');
  }

  componentDidUpdate(prev: AppProps, prevState: AppState): void {
    if (prev.onRegisterOpenBot !== this.props.onRegisterOpenBot) {
      prev.onRegisterOpenBot?.(null);
      this.props.onRegisterOpenBot?.(this.handleOpenBotFromPet);
    }
    if (prev.onRegisterOpenFiles !== this.props.onRegisterOpenFiles) {
      prev.onRegisterOpenFiles?.(null);
      this.props.onRegisterOpenFiles?.(this.handleOpenFilesFromPet);
    }
    if (
      prevState.globalError !== this.state.globalError ||
      prevState.globalErrorSeq !== this.state.globalErrorSeq
    ) {
      this.pushErrorNotice('desktop-global-error', this.state.globalError);
    }
    const a = prevState.identity;
    const b = this.state.identity;
    if (!sameCenterProfile(a, b)) {
      this.devicesRequestId += 1;
      this.pendingBotErrorShown = false;
      this.lastPendingBotError = null;
      this.props.notice.dismiss('desktop-bot-deeplink');
      this.setState(
        { devices: emptyDevices, pendingTarget: undefined, pendingBotTarget: undefined, centerAccessDenied: false },
        () => void this.loadDevices(),
      );
    } else if (!prevState.transportConnected && this.state.transportConnected) {
      this.setState({ connectionError: null });
      void this.loadDevices();
    } else if (prevState.transportConnected && !this.state.transportConnected) {
      this.setState((s) => ({
        devices: { ...s.devices, busy: false, stale: s.devices.loaded },
        connectionError: s.identity
          ? this.props.t('连接已中断：远程操作暂不可用，目录为只读缓存。', 'Connection interrupted: remote actions are unavailable and the directory is read-only.')
          : s.connectionError,
      }));
    }
    if (a?.generation !== b?.generation || a?.profileId !== b?.profileId || a?.kind !== b?.kind ||
        (!prevState.transportConnected && this.state.transportConnected)) {
      this.schedulePendingRefresh();
    }
    // 从中心管理跳转到新建或尚未刷新的 Bot 会话：待 BotChats 目录刷新到目标后立即打开；
    // 区分目录错误（保留目标并提示重试）与确认缺失（提示未找到并提供返回中心管理入口）。
    if (this.state.pendingBotTarget) {
      const pendingTarget = this.state.pendingBotTarget;
      const bridge = this.state.archiveBridge;
      if (this.state.view !== 'chat') {
        this.pendingBotErrorShown = false;
        this.lastPendingBotError = null;
        this.props.notice.dismiss('desktop-bot-deeplink');
        this.setState({ pendingBotTarget: undefined });
      } else if (bridge?.conversationName(pendingTarget)) {
        const { deviceId, botId, panel } = pendingTarget;
        this.openBotConversationPanel(bridge, { deviceId, botId }, panel);
        this.pendingBotErrorShown = false;
        this.lastPendingBotError = null;
        this.props.notice.dismiss('desktop-bot-deeplink');
        this.setState({ pendingBotTarget: undefined });
      } else if (prevState.archiveBridge?.loading && bridge && !bridge.loading) {
        if (bridge.error) {
          if (!this.pendingBotErrorShown || this.lastPendingBotError !== bridge.error) {
            this.pendingBotErrorShown = true;
            this.lastPendingBotError = bridge.error;
            this.notifyPendingBotError(bridge.error);
          }
        } else {
          this.pendingBotErrorShown = false;
          this.lastPendingBotError = null;
          this.setState({ pendingBotTarget: undefined });
          this.notifyPendingBotMissing(pendingTarget.fromCenterAdminTab);
        }
      } else if (bridge && !bridge.loading && (!bridge.online || !this.state.transportConnected)) {
        const err = bridge.error ?? null;
        if (!this.pendingBotErrorShown || this.lastPendingBotError !== err) {
          this.pendingBotErrorShown = true;
          this.lastPendingBotError = err;
          this.notifyPendingBotError(err);
        }
      }
    }
    // 只采纳新快照，避免观察失败后被同一份过期 connected 快照反复激活。
    const center = this.props.centerConnection.status;
    if (center?.state === 'disconnected' && prev.centerConnection.status?.state !== 'disconnected') {
      this.clearCenterTransports();
    }
    if (prev.centerConnection.status?.state === 'ready' && center?.state !== 'ready') {
      this.lastBrokerGeneration = undefined;
    }
    if (prev.centerConnection.status?.broker !== center?.broker) {
      this.applyBrokerSnapshot(center?.broker);
      if (!this.props.api.identity && !this.actionInFlight && center?.broker?.phase === 'connected') {
        void this.refreshProfiles();
      }
    }
    // 待发送需要目标设备：目录读完后自动选中第一台在线设备；不强行选离线节点。
    if (this.state.identity && !this.state.selectedDeviceId) {
      const firstOnline = this.state.devices.items.find((d) => d.online);
      if (firstOnline) this.setState({ selectedDeviceId: firstOnline.deviceId });
    }
  }

  private async refreshProfiles(): Promise<void> {
    if (this.refreshingProfiles) return;
    this.refreshingProfiles = true;
    try {
      await this.props.api.init();
      const snap = this.props.api.snapshot;
      let profiles = snap ? snap.state.profiles : [];
      let adoptedProfileId: string | null = null;
      let adoptedStatus: DesktopClientStatus | null = null;
      if (!this.props.api.identity && !this.actionInFlight && this.props.centerConnection.status?.state === 'ready') {
        try {
          const st = this.props.centerConnection.status.broker ?? await request('status', {});
          const conn = st?.connection;
          if (st?.phase === 'connected' && conn?.kind === 'relay') {
            let relayProf = profiles.find((p) => p.kind === 'relay' && p.url === conn.url && p.deviceId === conn.deviceId);
            if (!relayProf) {
              const next: DesktopUiProfile = {
                id: runId(),
                title: 'Center Relay',
                kind: 'relay',
                url: conn.url,
                deviceId: conn.deviceId ?? '',
              };
              const updated = await this.props.api.queueWrite((state) => ({ ...state, profiles: [...state.profiles, next] }));
              profiles = updated.state.profiles;
              relayProf = profiles.find((p) => p.id === next.id) ?? next;
            }
            const center = this.props.centerConnection.status;
            const current = center?.broker;
            if (this.devicesMounted && !this.actionInFlight && !this.props.api.identity && center?.state === 'ready' &&
                (!current || (current.generation === st.generation && current.phase === 'connected' &&
                  current.connection?.kind === 'relay' && current.connection.url === conn.url &&
                  current.connection.deviceId === conn.deviceId))) {
              this.lastBrokerGeneration = st.generation;
              this.props.api.setIdentity({ profileId: relayProf.id, targetDeviceId: '', kind: 'relay' });
              this.props.api.setTransportConnected(true);
              adoptedProfileId = relayProf.id;
              adoptedStatus = st;
            }
          }
        } catch {
          /* ignore status read failure on cold init */
        }
      }
      this.setState((s) => ({
        busy: false,
        profiles,
        selectedProfileId: adoptedProfileId ?? (s.selectedProfileId && profiles.some((p) => p.id === s.selectedProfileId) ? s.selectedProfileId : (profiles.find((p) => p.kind === 'relay')?.id ?? profiles[0]?.id ?? null)),
        status: adoptedStatus ?? s.status,
        profilesError: null,
      }));
    } catch (e) {
      this.setState({
        busy: false,
        profilesError: this.props.t('无法读取配置：', 'Failed to read profiles: ') + toError(e).message,
      });
    } finally {
      this.refreshingProfiles = false;
    }
  }

  /* ---------- 设备目录（与连接同生同灭；待发送选择器与设置摘要共享一份读取） ---------- */

  /** 目录只属于一个连接（profile+kind+transport）；generation 变化不影响已读分页。 */
  private sameConnection(profileId: string, kind: 'local' | 'relay', generation: number): boolean {
    const identity = this.state.identity;
    return (
      !!identity &&
      this.state.transportConnected &&
      identity.profileId === profileId &&
      identity.kind === kind &&
      identity.generation === generation
    );
  }

  private async loadDevices(): Promise<void> {
    const identity = this.state.identity;
    if (!identity || !this.state.transportConnected || !this.devicesMounted) return;
    const { profileId, kind, generation } = identity;
    const reqId = ++this.devicesRequestId;
    this.setState((s) => ({ devices: { ...s.devices, busy: true, error: null } }));
    try {
      const page = await this.props.api.broker(identity, 'devices', { limit: 20, cursor: null });
      if (!this.devicesMounted || this.devicesRequestId !== reqId || !this.sameConnection(profileId, kind, generation)) return;
      this.setState({
        devices: {
          items: page.items,
          nextCursor: page.nextCursor,
          busy: false,
          error: null,
          loaded: true,
          loadedAt: new Date().toISOString(),
          stale: false,
        },
      });
    } catch (e) {
      if (!this.devicesMounted || this.devicesRequestId !== reqId || !this.sameConnection(profileId, kind, generation)) return;
      // 同一连接内换目标产生的迟到身份错误不作目录失败展示。
      const err = toError(e);
      this.setState((s) => ({
        devices: {
          ...s.devices,
          error: err.code === 'IDENTITY_CHANGED' ? null : err.message,
          busy: false,
          stale: s.devices.stale || (s.devices.loaded && err.code !== 'IDENTITY_CHANGED'),
        },
      }));
    }
  }

  private onLoadMoreDevices = async (): Promise<void> => {
    const identity = this.state.identity;
    const cursor = this.state.devices.nextCursor;
    if (!identity || !this.state.transportConnected || !this.devicesMounted || this.state.devices.busy || !cursor) {
      return;
    }
    const { profileId, kind, generation } = identity;
    const reqId = ++this.devicesRequestId;
    this.setState((s) => ({ devices: { ...s.devices, busy: true, error: null } }));
    try {
      const page = await this.props.api.broker(identity, 'devices', { limit: 20, cursor });
      if (!this.devicesMounted || this.devicesRequestId !== reqId || !this.sameConnection(profileId, kind, generation)) return;
      this.setState((s) => {
        const merged = new Map(s.devices.items.map((item) => [item.deviceId, item]));
        for (const item of page.items) merged.set(item.deviceId, item);
        return {
          devices: {
            items: Array.from(merged.values()),
            nextCursor: page.nextCursor,
            busy: false,
            error: null,
            loaded: true,
            loadedAt: new Date().toISOString(),
            stale: false,
          },
        };
      });
    } catch (e) {
      if (!this.devicesMounted || this.devicesRequestId !== reqId || !this.sameConnection(profileId, kind, generation)) return;
      const err = toError(e);
      this.setState((s) => ({
        devices: {
          ...s.devices,
          error: err.code === 'IDENTITY_CHANGED' ? null : err.message,
          busy: false,
          stale: s.devices.stale || (s.devices.loaded && err.code !== 'IDENTITY_CHANGED'),
        },
      }));
    }
  };

  /** 切换或断开中心连接：保留 Promise；gate reject 转可见错误而不是被吞。 */
  private async disconnectCenter(): Promise<void> {
    if (this.actionInFlight) return;
    this.actionInFlight = true;
    try {
      await this.props.centerConnection.disconnectCenter();
    } catch (e) {
      this.reportActionError(
        this.props.t('更换中心连接失败：', 'Failed to switch center connection: ') + toError(e).message,
      );
    } finally {
      this.actionInFlight = false;
    }
  }

  /* ---------- 连接档案 ---------- */

  private selectProfile(profile: DesktopUiProfile): void {
    if (profile.id === this.state.selectedProfileId) return;
    this.setState((s) => ({
      selectedProfileId: profile.id,
      token: s.profileTokens[profile.id] ?? '',
      globalError: null,
    }));
  }

  private async connect(): Promise<void> {
    const selected = this.state.profiles.find((p) => p.id === this.state.selectedProfileId);
    const profile = selected?.kind === 'local'
      ? selected
      : this.state.profiles.find((p) => p.kind === 'local') ?? selected;
    const token = profile ? (this.state.profileTokens[profile.id] ?? this.state.token) : this.state.token;
    const previousIdentity = this.state.identity;
    const previousDeviceId = this.state.selectedDeviceId;
    if (this.actionInFlight || !profile) return;
    let input: DesktopConnectionInput;
    if (profile.kind === 'local') {
      input = { kind: 'local', url: profile.url, token };
      if (profile.expectedDeviceId) input.expectedDeviceId = profile.expectedDeviceId;
    } else {
      input = { kind: 'relay', url: profile.url, deviceId: profile.deviceId, token };
      if (this.state.ca.trim()) input.ca = this.state.ca.trim();
    }
    this.actionInFlight = true;
    this.suppressRecovery = false;
    // 连接开始即封住旧身份并标记 transport 断开；迟到旧结果不能覆盖新选择。
    this.props.api.setTransportConnected(false);
    this.props.api.setIdentity(null);
    this.setState({ busy: true, globalError: null });
    try {
      const status = await this.props.api.broker(
        { profileId: profile.id, targetDeviceId: '', generation: 0, kind: profile.kind },
        'connect',
        { connection: input },
      );
      this.lastBrokerGeneration = status.generation;
      let targetDeviceId = '';
      if (status.connection && status.connection.kind === 'local') {
        targetDeviceId = status.connection.deviceId ?? '';
      }
      this.props.api.setIdentity({
        profileId: profile.id,
        targetDeviceId,
        kind: profile.kind,
      });
      // transport 连接以 status.phase === 'connected' 为准；不代表目标 Host 在线。
      this.props.api.setTransportConnected(status.phase === 'connected');
      this.props.notice.dismiss('desktop-runtime-error');
      this.setState({
        busy: false,
        status,
        selectedDeviceId: targetDeviceId || (previousIdentity?.profileId === profile.id ? previousDeviceId : ''),
      });
    } catch (e) {
      this.setState((s) => ({
        busy: false,
        globalError: this.props.t('连接失败：', 'Connection failed: ') + toError(e).message,
        globalErrorSeq: s.globalErrorSeq + 1,
      }));
    } finally {
      // 保留各局域网调试档案输入态令牌，切换/重试不无故清空。
      this.actionInFlight = false;
      this.setState({ ca: '' });
    }
  }

  private async disconnect(): Promise<void> {
    const identity = this.state.identity;
    if (this.actionInFlight || !identity) return;
    this.actionInFlight = true;
    // 显式断开：禁止恢复探测在用户意图之外重新置真 transport。
    this.suppressRecovery = true;
    this.clearCenterTransports();
    // 断开开始即封住旧身份（generation 增）并标记 transport 断开；保留队列 identity/目标。
    this.props.api.setTransportConnected(false);
    this.props.api.setIdentity({
      profileId: identity.profileId,
      targetDeviceId: identity.targetDeviceId,
      kind: identity.kind,
    });
    this.setState({ busy: true });
    try {
      const status = await this.props.api.broker(this.props.api.identity ?? identity, 'disconnect', {});
      this.setState({ busy: false, status });
    } catch (e) {
      this.props.api.reportError(e);
      this.setState({ busy: false });
    } finally {
      this.actionInFlight = false;
    }
  }

  private async saveProfile(e: { preventDefault(): void }): Promise<void> {
    e.preventDefault();
    const { form, profiles } = this.state;
    if (this.actionInFlight) return;
    if (profiles.length >= 16) {
      this.setState((s) => ({
        globalError: this.props.t('直连档案数量已达上限（16）。', 'Profile limit reached (16).'),
        globalErrorSeq: s.globalErrorSeq + 1,
      }));
      return;
    }
    let next: DesktopUiProfile;
    if (form.kind === 'local') {
      next = { id: runId(), title: form.title.trim() || form.url, kind: 'local', url: form.url.trim() };
      if (form.expectedDeviceId.trim()) next.expectedDeviceId = form.expectedDeviceId.trim();
    } else {
      next = {
        id: runId(),
        title: form.title.trim() || form.url,
        kind: 'relay',
        url: form.url.trim(),
        deviceId: form.deviceId.trim(),
      };
    }
    this.actionInFlight = true;
    try {
      await this.props.api.init();
      await this.props.api.queueWrite((s) => ({
        ...s,
        profiles: [...s.profiles, next],
      }));
      this.setState((s) => ({
        form: { title: '', kind: 'local', url: '', expectedDeviceId: '', deviceId: '' },
        selectedProfileId: next.id,
        token: s.profileTokens[next.id] ?? '',
        ca: '',
      }));
    } catch (e) {
      this.setState((s) => ({
        globalError: this.props.t('保存直连档案失败：', 'Failed to save profile: ') + toError(e).message,
        globalErrorSeq: s.globalErrorSeq + 1,
      }));
    } finally {
      this.actionInFlight = false;
    }
  }

  private deriveRailConnectionPhase(centerInterrupted: boolean): {
    phase: ConnectionPhase;
    reason: string | null;
  } {
    const { t } = this.props;
    const center = this.props.centerConnection.status;
    const { status, identity, transportConnected, connectionError } = this.state;
    if (centerInterrupted) {
      if (center?.state === 'connecting') {
        return { phase: 'connecting', reason: t('正在恢复中心连接…', 'Reconnecting to center…') };
      }
      return { phase: 'error', reason: t('中心连接不可用', 'Center connection unavailable') };
    }
    if (status?.phase === 'connecting') {
      return { phase: 'connecting', reason: connectionError ?? t('正在建立连接…', 'Connecting…') };
    }
    const techSuffix = status?.errorCode ? ` (phase=${status.phase} · errorCode=${status.errorCode})` : '';
    if (status?.phase === 'failed' || (connectionError && identity && !transportConnected)) {
      return {
        phase: 'error',
        reason: (connectionError ?? t('连接不可用：请检查中心与设备后重试。', 'Connection unavailable: check the center and devices, then retry.')) + techSuffix,
      };
    }
    if (!identity || !transportConnected) {
      return { phase: 'offline', reason: connectionError ?? null };
    }
    return { phase: 'online', reason: null };
  }

  /* ---------- 渲染 ---------- */

  render(): ReactNode {
    const { t } = this.props;
    const identity = this.state.identity;
    const transportConnected = this.state.transportConnected;
    const status = this.state.status;
    const phaseLabel = phaseText(status, transportConnected, t);
    const center = this.props.centerConnection.status;
    const centerInterrupted = !this.suppressRecovery &&
      (center?.state !== 'ready' || (identity?.kind === 'relay' && !transportConnected));
    const selectedProfile = this.state.profiles.find((p) => p.id === this.state.selectedProfileId) ?? null;
    const showDeviceSelector = this.state.view === 'pending' && !!identity;
    const records = this.sendRecordsNavigation();
    const railConn = this.deriveRailConnectionPhase(centerInterrupted);
    const endpointLabel = this.props.centerConnection.centerUrl || selectedProfile?.url || null;
    return (
      <div className="desktop-shell">
        <nav className="desktop-rail" aria-label={t('主导航', 'Main navigation')}>
          <span className="rail-brand" role="img" aria-label="PiBot" />
          <div className="rail-group">
            {(
              [
                { key: 'chat', label: t('对话', 'Chats'), Icon: MessageSquare },
                { key: 'tasks', label: t('任务', 'Tasks'), Icon: ClipboardCheck },
                { key: 'board', label: t('看板', 'Board'), Icon: LayoutDashboard },
                { key: 'files', label: t('文件', 'Files'), Icon: Folder },
              ] as const
            ).map(({ key, label, Icon }) => (
              <button
                key={key}
                type="button"
                className={'rail-item' + (this.state.view === key ? ' active' : '')}
                onClick={() => {
                  this.workspaceReturnFocusEl = null;
                  this.setState({ view: key, returnView: key, pendingTarget: undefined, globalError: null });
                }}
                aria-pressed={this.state.view === key}
                title={label}
              >
                <span className="rail-icon-wrap">
                  <Icon size={20} aria-hidden="true" />
                  {key === 'tasks' && identity && this.state.taskWaitingCount > 0 && (
                    <span className="rail-count" aria-label={t(`${this.state.taskWaitingCount} 个任务待处理`, this.state.taskWaitingCount === 1 ? '1 task waiting' : `${this.state.taskWaitingCount} tasks waiting`)}>
                      {this.state.taskWaitingCount > 99 ? '99+' : this.state.taskWaitingCount}
                    </span>
                  )}
                </span>
                <span className="rail-label">{label}</span>
              </button>
            ))}
            {(records.deviceId || this.state.view === 'pending') && (
              <button
                type="button"
                className={'rail-item' + (this.state.view === 'pending' ? ' active' : '')}
                onClick={() => this.openSendRecords()}
                aria-pressed={this.state.view === 'pending'}
                title={records.needsAttention ? t('有待处理的发送记录', 'Send records need attention') : t('发送记录', 'Send records')}
              >
                <span className="rail-icon-wrap">
                  <FolderInput size={20} aria-hidden="true" />
                  {records.needsAttention && <span className="rail-count" aria-label={t('待处理', 'Needs attention')}>!</span>}
                </span>
                <span className="rail-label">{t('发送记录', 'Send records')}</span>
              </button>
            )}
          </div>
          <div className="rail-spacer" />
          <div className="rail-group">
            <div className="rail-connection-slot" role="status">
              <ConnectionStatusPopover
                phase={railConn.phase}
                reason={railConn.reason}
                label={centerInterrupted ? t('连接中断', 'Disconnected') : undefined}
                endpointLabel={endpointLabel}
                onRetry={() => this.checkConnection()}
                retrying={this.state.checkingConnection}
                onOpenSettings={() => this.openSettingsView('connection')}
                compact
                align="start"
                side="top"
                className="rail-conn-status"
              />
            </div>
            <ClientUpdateRailButton
              active={this.state.view === 'settings' && this.state.settingsTab === 'updates'}
              onOpen={() => this.openSettingsView('updates')}
            />
            <button
              ref={this.centerAdminOpenerRef}
              type="button"
              className={'rail-item' + (this.state.view === 'center-admin' ? ' active' : '')}
              onClick={() => this.openCenterAdminSettings(this.state.centerAdminTab ?? 'providers')}
              aria-pressed={this.state.view === 'center-admin'}
              title={t('打开中心管理', 'Open Center Admin')}
            >
              <span className="rail-icon-wrap">
                <ServerCog size={20} aria-hidden="true" />
              </span>
              <span className="rail-label">{t('中心管理', 'Center')}</span>
            </button>
            <button
              ref={this.settingsOpenerRef}
              type="button"
              className={'rail-item' + (this.state.view === 'settings' ? ' active' : '')}
              onClick={() => this.openSettingsView()}
              aria-pressed={this.state.view === 'settings'}
              title={identity ? t('当前：', 'Status: ') + phaseLabel : t('打开设置', 'Open Settings')}
            >
              <span className="rail-icon-wrap">
                <Settings size={20} aria-hidden="true" />
              </span>
              <span className="rail-label">{t('设置', 'Settings')}</span>
            </button>
          </div>
        </nav>
        <main className="app-workspace">
          <div className="workspace-body">
            {showDeviceSelector ? this.renderDeviceSelector() : null}
            {this.renderWorkspace(centerInterrupted)}
          </div>
        </main>
      </div>
    );
  }

  /** 发送记录可查看当前档案下已知的离线设备。 */
  private renderDeviceSelector(): ReactNode {
    const { t } = this.props;
    const { devices, pendingTarget, selectedDeviceId, archiveBridge, returnView } = this.state;
    const choiceMap = new Map<string, DevicesDirectoryItem>();
    for (const device of devices.items) {
      choiceMap.set(device.deviceId, device);
    }
    for (const device of archiveBridge?.devices ?? []) {
      if (!choiceMap.has(device.deviceId)) {
        choiceMap.set(device.deviceId, device);
      }
    }
    const choices = Array.from(choiceMap.values());
    const options: SelectOption<string>[] = [
      ...(selectedDeviceId && !choices.some((device) => device.deviceId === selectedDeviceId)
        ? [{ value: selectedDeviceId, label: t('目标设备', 'Target device') }]
        : []),
      ...choices.map((device) => ({
        value: device.deviceId,
        label:
          (device.displayName || t('未命名设备', 'Unnamed device')) +
          (device.online && this.state.transportConnected ? '' : t('（离线）', ' (offline)')),
      })),
    ];
    return (
      <div className="device-selector">
        <button
          type="button"
          className="quiet-button"
          onClick={() => this.setState({ view: returnView, pendingTarget: undefined })}
        >
          <ArrowLeft size={18} aria-hidden="true" /> {pendingTarget ? t('返回原会话', 'Back to chat') : t('返回', 'Back')}
        </button>
        <div className="pending-device-picker">
          <span className="device-selector-label">{t('设备', 'Device')}</span>
          <Select
            size="sm"
            className="pending-device-select"
            value={selectedDeviceId}
            onChange={(next) => this.setState({ selectedDeviceId: next, pendingTarget: undefined })}
            options={options}
            placeholder={devices.busy ? t('正在读取设备…', 'Loading devices…') : t('选择设备', 'Select device')}
            ariaLabel={t('选择设备', 'Select device')}
          />
        </div>
        {devices.nextCursor !== null && (
          <button
            type="button"
            className="secondary-button"
            disabled={devices.busy || !this.state.transportConnected}
            onClick={() => void this.onLoadMoreDevices()}
          >
            {devices.busy ? t('正在加载设备…', 'Loading devices…') : t('加载更多设备', 'Load more devices')}
          </button>
        )}
        {devices.error && (
          <button type="button" className="secondary-button" onClick={() => void this.loadDevices()}>
            {t('刷新设备', 'Refresh devices')}
          </button>
        )}
      </div>
    );
  }

  private renderSettingsView(): ReactNode {
    const identity = this.state.identity;
    const selectedProfile = this.state.profiles.find((p) => p.id === this.state.selectedProfileId) ?? null;
    const localSel = selectedProfile?.kind === 'local'
      ? selectedProfile
      : this.state.profiles.find((p) => p.kind === 'local') ?? selectedProfile;

    return (
      <SettingsPanel
        activeTab={this.state.settingsTab}
        onTabChange={(settingsTab) => this.setState({ settingsTab })}
        onBack={this.returnToWorkspace}
        onOpenCenterAdmin={this.openCenterAdminSettings}
        profiles={this.state.profiles}
        profilesError={this.state.profilesError}
        profilesBusy={this.state.busy}
        selectedProfile={selectedProfile}
        onSelectProfile={(p) => this.selectProfile(p)}
        form={this.state.form}
        onFormChange={(patch) => this.setState((s) => ({ form: { ...s.form, ...patch } }))}
        onSaveProfile={(e) => void this.saveProfile(e)}
        token={localSel ? (this.state.profileTokens[localSel.id] ?? this.state.token) : this.state.token}
        onTokenChange={(token) => this.setState((s) => {
          const curSel = s.profiles.find((p) => p.id === s.selectedProfileId) ?? null;
          const targetLocal = curSel?.kind === 'local'
            ? curSel
            : s.profiles.find((p) => p.kind === 'local') ?? curSel;
          return {
            token,
            profileTokens: targetLocal ? { ...s.profileTokens, [targetLocal.id]: token } : s.profileTokens,
          };
        })}
        onConnect={() => void this.connect()}
        onDisconnect={() => void this.disconnect()}
        identity={identity}
        transportConnected={this.state.transportConnected}
        status={this.state.status}
        centerStatus={this.props.centerConnection.status}
        onDisconnectCenter={() => this.disconnectCenter()}
        onSaveCenterCa={(ca) => this.props.centerConnection.saveCenterCa(ca)}
        devices={this.state.devices}
        currentDeviceId={this.state.status?.connection?.deviceId ?? ''}
        theme={this.props.theme}
        onThemeChange={this.props.setTheme}
        actionError={this.state.globalError}
        onDismissActionError={() => this.setState({ globalError: null })}
        archiveBridge={this.state.archiveBridge}
        onOpenArchivedBotHistory={this.handleOpenArchivedBotHistory}
      />
    );
  }

  private renderCenterAdminView(): ReactNode {
    const { t } = this.props;
    const { centerUrl } = this.props.centerConnection;
    const centerTransport = this.getCenterTransport();

    const headerBar = (
      <header className="desktop-center-header">
        <button type="button" className="quiet-button" onClick={this.returnToWorkspace}>
          <ArrowLeft size={18} aria-hidden />
          <span>{t('返回', 'Back')}</span>
        </button>
        <h2 className="desktop-settings-title">{t('中心管理', 'Center Admin')}</h2>
        <span className="metadata" title={centerUrl}>{centerUrl}</span>
      </header>
    );

    if (!centerTransport) {
      return (
        <div className="desktop-center-view">
          {headerBar}
          <div className="desktop-center-inner">
            <div className="settings-empty-card">
              <h4>{t('尚未连接到 PiBot 中心', 'Not connected to PiBot Center')}</h4>
              <p className="metadata">{t('连接中心后即可管理设备与服务。', 'Connect to manage devices and services.')}</p>
              <button
                type="button"
                className="primary-button"
                onClick={() => this.openSettingsView('connection')}
              >
                {t('前往连接与本机服务', 'Open Connection & Service')}
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="desktop-center-view">
        {headerBar}
        {/* Scope caches by the authenticated transport, not the URL shared by different devices. */}
        <CenterAdminPanel
          transport={centerTransport}
          filesTransport={this.getDesktopFilesTransport()}
          onQuoteFileInChat={this.handleQuoteFileInChat}
          activeTab={this.state.centerAdminTab}
          onTabChange={(centerAdminTab) => this.setState({ centerAdminTab })}
          onOpenExternal={() => void openCenterManagement(centerUrl)}
          onOpenExternalUrl={(url) => openCenterManagement(url)}
          onConfigureBot={(deviceId, botId) => this.handleOpenBotConversation(deviceId, botId, 'profile')}
        />
      </div>
    );
  }

  private renderWorkspace(centerInterrupted: boolean): ReactNode {
    const { t } = this.props;
    const view = this.state.view;
    const api = this.props.api;
    const identity = this.state.identity;
    const transportConnected = this.state.transportConnected;
    const pageActive = this.props.pageActive !== false;
    const snapshot = api.snapshot;

    const isBotChatsView = isPrimaryView(view);
    const primaryView: AppView =
      view === 'settings' || view === 'center-admin' ? this.state.returnView : view;
    const needsArchiveBridge = view === 'settings' && this.state.settingsTab === 'advanced';
    const filesTransport = this.getDesktopFilesTransport();
    const centerFilesAvailable = Boolean(filesTransport) && this.canRequestCenter();
    const centerTransport = this.getCenterTransport();

    let overlayWorkspaceNode: ReactNode = null;
    if (this.state.centerAccessDenied && (view === 'center-admin' || view === 'files')) {
      overlayWorkspaceNode = (
        <div className="settings-empty-card">
          <h4 role="alert">{t('中心访问权限已失效', 'Center access denied')}</h4>
          <button type="button" className="primary-button" disabled={centerInterrupted}
            onClick={() => this.setState({ centerAccessDenied: false })}>
            {t('重试', 'Retry')}
          </button>
          <button type="button" className="quiet-button" onClick={() => this.openSettingsView('connection')}>
            {t('连接设置', 'Connection settings')}
          </button>
        </div>
      );
    } else if (view === 'settings') {
      overlayWorkspaceNode = this.renderSettingsView();
    } else if (view === 'center-admin') {
      overlayWorkspaceNode = this.renderCenterAdminView();
    } else if (view === 'files') {
      overlayWorkspaceNode = (
        <DesktopFilesWorkspace
          key={filesTransport ? identity?.profileId : undefined}
          transport={filesTransport}
          centerAvailable={centerFilesAvailable}
          isLocalDirect={identity?.kind === 'local'}
          active={pageActive}
          onQuoteInChat={this.handleQuoteFileInChat}
          onOpenConnectionSettings={() => this.openSettingsView('connection')}
          pendingPreview={this.state.pendingFilesPreview}
          onPreviewConsumed={this.handleFilesPreviewConsumed}
          notice={this.props.notice}
          t={t}
        />
      );
    } else if (view === 'pending' && identity && snapshot) {
      const deviceId = this.state.selectedDeviceId;
      if (!deviceId || (identity.kind === 'local' && deviceId !== identity.targetDeviceId)) {
        overlayWorkspaceNode = <div className="empty-state">{t('选择设备后查看发送记录。', 'Select a device to view send records.')}</div>;
      } else {
        const viewKey = JSON.stringify([identity.profileId, identity.kind, deviceId]);
        const key = JSON.stringify([viewKey, identity.generation]);
        if (this.scopedKey !== key) {
          this.scopedKey = key;
          this.scopedApi = targetApi(api, deviceId);
        }
        const device = this.state.devices.items.find((item) => item.deviceId === deviceId)
          ?? this.state.archiveBridge?.devices.find((item) => item.deviceId === deviceId);
        overlayWorkspaceNode = (
          <div className="device-view">
            <PendingPanel
              key={viewKey}
              api={api}
              identity={this.scopedApi!.identity}
              transportConnected={transportConnected && device?.online !== false}
              target={this.state.pendingTarget}
              onClearTarget={() => this.setState({ pendingTarget: undefined })}
              conversationName={this.state.archiveBridge?.conversationName}
              onOpenConversation={(target) => {
                this.state.archiveBridge?.openConversation(target);
                this.setState({ view: 'chat', returnView: 'chat', pendingTarget: undefined });
              }}
            />
          </div>
        );
      }
    }

    if (!identity || !snapshot) {
      if (overlayWorkspaceNode) return overlayWorkspaceNode;
      return (
        <div className="settings-empty-card">
          <h4>{t('尚未连接中心或本机服务', 'No center or local service connected')}</h4>
          <button type="button" className="primary-button" onClick={() => this.openSettingsView('connection')}>
            {t('打开连接设置', 'Open connection settings')}
          </button>
        </div>
      );
    }

    return (
      <>
        <div className={isBotChatsView ? 'chat-workspace-host' : 'chat-workspace-host workspace-hidden'}>
          <BotChats
            api={api}
            currentDeviceId={this.state.status?.connection?.deviceId ?? ''}
            pageActive={pageActive && (isBotChatsView || needsArchiveBridge)}
            workspaceActive={pageActive && isBotChatsView}
            boardActive={primaryView === 'board'}
            tasksActive={primaryView === 'tasks'}
            centerInterrupted={centerInterrupted}
            onOpenBoardChat={() => this.setState({ view: 'chat', returnView: 'chat' })}
            onSwitchView={(next) => this.setState({ view: next, returnView: next })}
            onTaskWaitingCountChange={(count) => {
              if (this.state.taskWaitingCount !== count) {
                this.setState({ taskWaitingCount: count });
              }
            }}
            onArchiveBridge={this.handleArchiveBridge}
            onOpenSendRecords={this.openSendRecords}
            onOpenCenterAdmin={this.openCenterAdminSettings}
            centerTransport={centerTransport}
            filesTransport={centerFilesAvailable ? filesTransport : null}
            quoteFileRequest={this.state.quoteFileRequest}
            onQuoteFileConsumed={this.handleQuoteFileConsumed}
          />
        </div>
        {overlayWorkspaceNode}
      </>
    );
  }
}

/** CenterGate 就绪后注入 hook 状态到 class App；App 保持类组件（大量既有生命周期逻辑）。 */
function AppShell({
  api,
  pageActive,
  onRegisterOpenBot,
  onRegisterOpenFiles,
}: {
  api: DesktopPanelApi;
  pageActive?: boolean;
  onRegisterOpenBot?: (handler: ((deviceId: string, botId: string) => void) | null) => void;
  onRegisterOpenFiles?: (handler: ((fileId?: string) => void) | null) => void;
}) {
  const centerConnection = useCenterConnection();
  const { theme, setTheme } = useDesktopTheme();
  const notice = useNotice();
  const t = useText();
  return (
    <App
      api={api}
      pageActive={pageActive}
      centerConnection={centerConnection}
      theme={theme}
      setTheme={setTheme}
      notice={notice}
      t={t}
      onRegisterOpenBot={onRegisterOpenBot}
      onRegisterOpenFiles={onRegisterOpenFiles}
    />
  );
}

function DesktopRetryButton({ onRetry }: { onRetry: () => void }) {
  const t = useText();
  return <button type="button" className="primary-button" onClick={onRetry}>{t('重试', 'Retry')}</button>;
}

/** 应用装配 ErrorBoundary：
 * 加载失败显示明确错误，提供只读重试。 */
export class DesktopApp extends Component<
  {
    api: DesktopPanelApi;
    pageActive?: boolean;
    onRegisterOpenBot?: (handler: ((deviceId: string, botId: string) => void) | null) => void;
    onRegisterOpenFiles?: (handler: ((fileId?: string) => void) | null) => void;
  },
  { failed: string | null }
> {
  state = { failed: null as string | null };

  private centerInterrupted = () => {
    this.props.api.setTransportConnected(false);
  };

  private centerDisconnected = () => {
    this.props.api.setTransportConnected(false);
    this.props.api.setIdentity(null);
  };

  static getDerivedStateFromError(error: unknown): { failed: string } {
    return { failed: error instanceof DesktopRemoteError ? error.message : String(error) };
  }

  render(): ReactNode {
    if (this.state.failed) {
      return (
        <div className="desktop-shell error-shell">
          <InlineBanner
            tone="danger"
            title={this.state.failed}
            actions={<DesktopRetryButton onRetry={() => this.setState({ failed: null })} />}
          />
        </div>
      );
    }
    return (
      <CenterGate onInterrupted={this.centerInterrupted} onDisconnected={this.centerDisconnected}>
        <AppShell
          api={this.props.api}
          pageActive={this.props.pageActive}
          onRegisterOpenBot={this.props.onRegisterOpenBot}
          onRegisterOpenFiles={this.props.onRegisterOpenFiles}
        />
      </CenterGate>
    );
  }
}
