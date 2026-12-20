import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router-dom';
import { ArrowLeft, Inbox, Search, Settings, X } from 'lucide-react';
import type { BotDirectoryEntry } from '../../host-core/index.js';
import { botDirectoryKey } from '../../host-core/bot-directory-sync.js';
import { chatKey, selectChat } from './directory';
import type { CenterAdminTab, CenterTransport } from '../../web/src/center-admin/types';
import type { CenterFilesTransport } from '../../web/src/center-files/types';
import type { BrokerClient } from '../../web/src/connection/brokerClient';
import { BotReadScope } from '../../web/src/botReadScope';
import { botAvatarKey } from '../../web/src/botAvatarSync';
import { GrokBotAvatar } from '../../web/src/GrokBotAvatar';
import { InlineBanner } from '../../web/src/components/ui';
import { ConversationRow } from '../../web/src/gbot-ui/index';
import { useLegacyPins } from '../../web/src/gbot-ui/chatPins';
import { useConversationUnread } from '../../web/src/gbot-ui/useConversationUnread';
import { useText } from '../../web/src/ui';
import { useNotice } from '../../web/src/notice';
import desktopStyles from '../../desktop/web/src/app.css?inline';
import { plainPreview, PrimaryChatPane, SINGLE_COLUMN_QUERY, useCompactLayout, type SendRecordsTarget } from '../../desktop/web/src/BotChats';
import { PendingPanel } from '../../desktop/web/src/PendingPanel';
import { targetApi } from '../../desktop/web/src/targetApi';
import './chat.css';

export interface ChatPageProps {
  api: BrokerClient;
  bots: BotDirectoryEntry[] | null;
  centerTransport: CenterTransport;
  filesTransport: CenterFilesTransport;
  interrupted: boolean;
  directoryError: boolean;
  onRefresh: () => void;
  onAdmin: (tab?: CenterAdminTab) => void;
  actions: ReactNode;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
}

const EMPTY_BOTS: BotDirectoryEntry[] = [];
const CHAT_NAMESPACE = 'center-web';

export default function ChatPage({
  api,
  bots,
  centerTransport,
  filesTransport,
  interrupted,
  directoryError,
  onRefresh,
  onAdmin,
  actions,
  selectedKey,
  onSelect,
}: ChatPageProps) {
  const t = useText();
  const notice = useNotice();
  const shell = useRef<HTMLDivElement>(null);

  // Some mobile browsers pan the visual viewport instead of resizing the layout for the keyboard.
  useEffect(() => {
    const viewport = window.visualViewport;
    const element = shell.current;
    if (!viewport || !element) return;
    const resize = () => {
      if (viewport.scale !== 1) return;
      element.style.height = `${viewport.height}px`;
      element.style.top = `${viewport.offsetTop}px`;
    };
    resize();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', resize);
    };
  }, []);

  useEffect(() => api.subscribeErrors(message => {
    notice.notify({ id: 'chat-error', tone: 'error', title: message });
  }), [api, notice]);
  const [query, setQuery] = useState('');
  const [pendingView, setPendingView] = useState<{ deviceId: string; target?: SendRecordsTarget } | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const clearedCutoffsRef = useRef(new Map<string, number>());

  const getApiSnapshot = useCallback(
    () => `${api.transportConnected}|${api.identity?.generation ?? 0}`,
    [api],
  );
  useSyncExternalStore(useCallback((cb) => api.subscribe(cb), [api]), getApiSnapshot, getApiSnapshot);

  const identity = api.identity;
  const profileId = identity?.profileId ?? '';
  const transportConnected = api.transportConnected;
  const online = transportConnected && !interrupted;
  const botList = bots ?? EMPTY_BOTS;
  const singleColumn = useCompactLayout(SINGLE_COLUMN_QUERY);
  const location = useLocation();

  useEffect(() => {
    if (!bots) return;
    const next = selectChat(bots, selectedKey, singleColumn);
    if (next !== selectedKey) onSelect(next);
  }, [bots, singleColumn, selectedKey, onSelect]);

  // A notification can target the current conversation while send records are open.
  useEffect(() => setPendingView(null), [location.key]);

  const devices = useMemo(() => {
    const map = new Map<string, { deviceId: string; name: string; online: boolean }>();
    for (const bot of botList) {
      const prev = map.get(bot.deviceId);
      map.set(bot.deviceId, {
        deviceId: bot.deviceId,
        name: bot.deviceName || prev?.name || bot.deviceId,
        online: Boolean(prev?.online || bot.online),
      });
    }
    return Array.from(map.values());
  }, [botList]);

  const filteredBots = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return botList;
    return botList.filter((b) =>
      `${b.role} ${b.deviceName ?? ''} ${b.description ?? ''} ${b.lastPreview ?? ''}`.toLowerCase().includes(q),
    );
  }, [botList, query]);

  const selectedBot = useMemo(
    () => (selectedKey ? botList.find((b) => chatKey(b) === selectedKey) ?? null : null),
    [botList, selectedKey],
  );

  const selectedDeviceId = selectedBot?.deviceId ?? null;
  const selectedBotOnline = Boolean(selectedBot?.online);
  const scopedApi = useMemo(
    () => (identity && selectedDeviceId ? targetApi(api, selectedDeviceId, selectedBotOnline) : null),
    [api, identity, selectedDeviceId, selectedBotOnline],
  );

  const readScope = useMemo(() => new BotReadScope(), [selectedKey]);

  const pins = useLegacyPins(CHAT_NAMESPACE);
  const unreadRows = useMemo(
    () =>
      botList.map((bot) => ({
        key: chatKey(bot),
        lastMessageAt: bot.lastPreview?.trim() ? bot.lastActivityAt : null,
        primaryConversationId: bot.primaryConversationId,
        lastReply: bot.lastReply,
      })),
    [botList],
  );
  const { unread, unreadAfter, points, confirmed, markViewed } = useConversationUnread(
    CHAT_NAMESPACE,
    unreadRows,
    undefined,
    pins,
  );

  const hasStage = Boolean(pendingView || (selectedBot && scopedApi));
  const listCollapsed = singleColumn && hasStage;
  const stageVisible = !singleColumn || listCollapsed;
  const chatPaneKey = selectedBot
    ? JSON.stringify([selectedBot.deviceId, selectedBot.botId, selectedBot.primaryConversationId])
    : null;
  const viewingKey = stageVisible && !pendingView && scopedApi ? selectedKey : null;

  const pendingDeviceId = pendingView
    ? pendingView.deviceId || selectedBot?.deviceId || devices[0]?.deviceId || ''
    : '';
  const pendingIdentity = useMemo(
    () => (identity && pendingDeviceId ? api.identityForTarget(pendingDeviceId) : null),
    [api, identity, pendingDeviceId],
  );
  const pendingConnected = online && !directoryError &&
    devices.some(d => d.deviceId === pendingDeviceId && d.online);

  const handleExpandSidebar = useCallback(() => {
    setPendingView(null);
    onSelect(null);
  }, [onSelect]);

  const handleBotDeleted = useCallback(() => {
    onSelect(null);
    onRefresh();
  }, [onSelect, onRefresh]);

  const handleOpenSendRecords = useCallback((target: SendRecordsTarget) => {
    setPendingView({ deviceId: target.deviceId, target });
  }, []);

  const handleClearedThrough = useCallback((cutoff: number, confirmedClear?: boolean) => {
    if (!chatPaneKey) return;
    const prev = clearedCutoffsRef.current.get(chatPaneKey) ?? 0;
    if (cutoff > prev) clearedCutoffsRef.current.set(chatPaneKey, cutoff);
    if (cutoff > prev || confirmedClear) onRefresh();
  }, [chatPaneKey, onRefresh]);

  const conversationName = useCallback((target: SendRecordsTarget) => {
    if (!target.botId) return undefined;
    const bot = botList.find((b) => b.deviceId === target.deviceId && b.botId === target.botId);
    return bot ? `${bot.role} · ${bot.deviceName || target.deviceId}` : undefined;
  }, [botList]);

  const handleOpenPendingConversation = useCallback((target: SendRecordsTarget) => {
    if (target.botId) onSelect(botDirectoryKey(target.deviceId, target.botId));
    setPendingView(null);
  }, [onSelect]);

  const statusUnknown = !online || directoryError;

  return (
    <div ref={shell} className="desktop-shell cw-chat-shell">
      {createPortal(<style>{desktopStyles}</style>, document.head)}
      <div className={`bot-chats-layout${listCollapsed ? ' list-collapsed' : ''}`}>
        <aside className="hub-sidebar" aria-label={t('会话列表', 'Conversation list')}>
          <header className="hub-heading">
            <h1>{t('对话', 'Chats')}</h1>
            <button
              type="button"
              className={`icon-button${pendingView ? ' active' : ''}`}
              aria-pressed={Boolean(pendingView)}
              aria-label={t('发送记录', 'Send records')}
              title={t('发送记录', 'Send records')}
              onClick={() =>
                setPendingView((cur) =>
                  cur ? null : { deviceId: selectedBot?.deviceId ?? devices[0]?.deviceId ?? '' },
                )
              }
            >
              <Inbox size={18} aria-hidden="true" />
            </button>
          </header>

          <div className="hub-search-wrap">
            <Search size={18} aria-hidden="true" />
            <input
              ref={searchInputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && query) {
                  e.stopPropagation();
                  setQuery('');
                }
              }}
              placeholder={t('搜索对话', 'Search chats')}
              aria-label={t('搜索 Bot 或设备', 'Search bots or devices')}
            />
            {query ? (
              <button
                type="button"
                className="icon-button"
                onClick={() => { setQuery(''); searchInputRef.current?.focus(); }}
                aria-label={t('清除搜索', 'Clear search')}
              >
                <X size={18} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          {interrupted ? (
            <InlineBanner
              compact
              tone="attention"
              role="status"
              className="hub-sidebar-banner"
              title={t('与中心连接已断开', 'Disconnected from Center')}
              detail={t('恢复连接后可继续发送。', 'You can send again once reconnected.')}
              actions={
                <button type="button" className="secondary-button" onClick={onRefresh}>
                  {t('重试', 'Retry')}
                </button>
              }
            />
          ) : directoryError ? (
            <InlineBanner
              compact
              tone="attention"
              role="alert"
              className="hub-sidebar-banner"
              title={t('Bot 目录读取失败', 'Failed to load bot directory')}
              actions={
                <button type="button" className="secondary-button" onClick={onRefresh}>
                  {t('重试', 'Retry')}
                </button>
              }
            />
          ) : null}

          <div className="hub-list-scroll">
            {bots === null ? (
              !directoryError && !interrupted && <div className="status" role="status">{t('加载中…', 'Loading…')}</div>
            ) : botList.length === 0 ? (
              !directoryError && (
                <div className="empty-state cw-chat-empty">
                  <span className="title">{t('暂无可用 Bot', 'No bots yet')}</span>
                  <button type="button" className="primary-button" onClick={() => onAdmin('devices')}>
                    {t('前往设备管理', 'Manage devices')}
                  </button>
                </div>
              )
            ) : filteredBots.length === 0 ? (
              <div className="empty-state" role="status">{t('没有匹配的 Bot', 'No matching bots')}</div>
            ) : (
              <ul className="hub-bot-list">
                {filteredBots.map((bot) => {
                  const key = chatKey(bot);
                  const device = bot.deviceName || t('未命名设备', 'Unnamed device');
                  const offline = !statusUnknown && !(bot.online && transportConnected);
                  const text = plainPreview(bot.lastPreview, t) || bot.description?.trim();
                  return (
                    <li key={key}>
                      <ConversationRow
                        className="hub-bot-row"
                        title={bot.role}
                        preview={[device, text].filter(Boolean).join(' · ')}
                        timestamp={bot.lastActivityAt || bot.createdAt}
                        selected={!pendingView && key === selectedKey}
                        unread={unread.has(key)}
                        groupLabel={bot.isPrimary ? t('主 Bot', 'Primary bot') : undefined}
                        deviceLabel={device}
                        offline={statusUnknown ? undefined : offline}
                        connectionLabel={
                          statusUnknown ? t('状态待确认', 'Status unknown') : offline ? t('离线', 'Offline') : undefined
                        }
                        avatar={
                          <GrokBotAvatar
                            preset={bot.avatar ?? undefined}
                            botKey={botAvatarKey(bot)}
                            roleName={bot.role}
                            isPrimary={bot.isPrimary}
                            starBadge={bot.isPrimary}
                            platformBadge={bot.platform || 'host'}
                            offline={offline}
                            size={40}
                          />
                        }
                        onOpen={() => {
                          setPendingView(null);
                          onSelect(key);
                        }}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <footer className="cw-chat-footer">
            <button
              type="button"
              className="cw-icon-btn cw-chat-admin-btn"
              onClick={() => onAdmin()}
              aria-label={t('管理设置', 'Admin settings')}
              title={t('管理设置', 'Admin settings')}
            >
              <Settings size={18} aria-hidden="true" />
              <span className="cw-chat-admin-label">{t('管理设置', 'Settings')}</span>
            </button>
            <div className="cw-chat-footer-actions">{actions}</div>
          </footer>
        </aside>

        <section className="main-stage" hidden={!stageVisible}>
          {pendingView ? (
            <div className="cw-chat-pending">
              <div className="cw-chat-pending-bar">
                <button type="button" className="quiet-button" onClick={() => setPendingView(null)}>
                  <ArrowLeft size={16} aria-hidden="true" />
                  <span>{t('返回', 'Back')}</span>
                </button>
                {devices.length > 1 ? (
                  <select
                    className="cw-chat-pending-device"
                    aria-label={t('选择设备', 'Select device')}
                    value={pendingDeviceId}
                    onChange={(e) => setPendingView({ deviceId: e.target.value })}
                  >
                    {devices.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.name}{!d.online ? t(' · 离线', ' · Offline') : ''}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>
              {pendingIdentity ? (
                <PendingPanel
                  key={JSON.stringify([profileId, pendingDeviceId])}
                  api={api}
                  identity={pendingIdentity}
                  transportConnected={pendingConnected}
                  target={pendingView.target}
                  onClearTarget={() => setPendingView((cur) => (cur ? { deviceId: cur.deviceId } : null))}
                  conversationName={conversationName}
                  onOpenConversation={handleOpenPendingConversation}
                />
              ) : (
                <div className="empty-state stage-empty">
                  <span className="title">{t('暂无可用设备', 'No devices available')}</span>
                </div>
              )}
            </div>
          ) : null}

          {selectedBot && scopedApi && chatPaneKey ? (
            <div className={pendingView ? 'chat-stage-host stage-hidden' : 'chat-stage-host'}>
              <PrimaryChatPane
                key={chatPaneKey}
                api={scopedApi}
                directoryUnknown={directoryError}
                centerApi={api}
                bot={selectedBot}
                knownBots={botList}
                readScope={readScope}
                deviceName={selectedBot.deviceName || t('未命名设备', 'Unnamed device')}
                devicePlatform={selectedBot.platform}
                initialClearedThroughEntryId={clearedCutoffsRef.current.get(chatPaneKey) ?? 0}
                onClearedThroughEntryId={handleClearedThrough}
                listCollapsed={listCollapsed}
                onExpandSidebar={handleExpandSidebar}
                onOpenSendRecords={handleOpenSendRecords}
                onOpenCenterAdmin={onAdmin}
                onProfileSaved={onRefresh}
                onBotUpdated={onRefresh}
                onBotDeleted={handleBotDeleted}
                onLiveActivity={onRefresh}
                centerInterrupted={interrupted}
                transcriptVisible={stageVisible && !pendingView}
                readPoint={viewingKey && !confirmed.has(viewingKey) ? points.get(viewingKey) : undefined}
                unreadAfter={viewingKey ? unreadAfter.get(viewingKey) : undefined}
                onRead={markViewed}
                pageActive={!pendingView}
                chatWorkspaceActive={stageVisible && !pendingView}
                centerTransport={centerTransport}
                filesTransport={filesTransport}
                webChat
              />
            </div>
          ) : null}

          {!pendingView && !(selectedBot && scopedApi) ? (
            <div className="empty-state stage-empty">
              <span className="title" role="status">
                {bots === null
                  ? (directoryError ? t('Bot 目录读取失败', 'Failed to load bot directory') : t('加载中…', 'Loading…'))
                  : botList.length === 0 && !directoryError
                    ? t('暂无可用 Bot', 'No bots yet')
                    : t('选择一个 Bot 开始对话', 'Choose a bot to start chatting')}
              </span>
              {bots !== null && botList.length === 0 && !directoryError ? (
                <button type="button" className="primary-button" onClick={() => onAdmin('devices')}>
                  {t('前往设备管理', 'Manage devices')}
                </button>
              ) : directoryError ? (
                <button type="button" className="secondary-button" onClick={onRefresh}>
                  {t('重试', 'Retry')}
                </button>
              ) : null}
            </div>
          ) : null}
        </section>
      </div>
    </div>
  );
}
