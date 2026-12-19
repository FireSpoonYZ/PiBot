import { useEffect, useMemo, useRef, type RefObject, type TouchEvent } from 'react';
import { ChevronDown, FolderPlus, PanelLeft, Plus, RefreshCw, ScanLine, Search, Sparkles, Users, X } from 'lucide-react';
import { ConnectionStatusPopover, type ConnectionPhase } from '../connection';
import { PopoverMenu } from '../components/ui';
import { useNotice } from '../notice';
import { Skeleton, SkeletonRow, useBottomChromeMeasure } from '../layout';
import {
  ConversationGroupAvatar,
  ConversationRow,
  type ConversationBot,
  type ScopeConversation,
} from '../gbot-ui';
import { BotGroupList } from '../gbot-ui/BotGroupList';
import { botChatKey, roomChatKey } from '../gbot-ui/botGroups';
import type { BotGroups } from '../gbot-ui/useBotGroups';
import {
  GrokBotAvatar,
  JARVIS_AVATAR_PRESET,
  resolveBotAvatarPreset,
  type GrokAvatarPreset,
} from '../GrokBotAvatar';
import { botAvatarKey } from '../botAvatarSync';
import { humanizeError, useText } from '../ui';
import { PlatformLogoIcon, type UnifiedBotItem } from '../hub/shared';
import type { HubContextMenuState } from './types';

const HUB_LIST_ERROR_NOTICE_ID = 'hub-list-error';
const HUB_ACTION_ERROR_NOTICE_ID = 'hub-action-error';

export interface HubScreenProps {
  visible: boolean;
  anyDrawerOpen: boolean;
  leftDrawerOpen: boolean;
  navigationTriggerRef: RefObject<HTMLButtonElement | null>;
  onOpenLeftDrawer(): void;
  connectionPhase: ConnectionPhase;
  connectionDetail: string;
  ipcReconnecting: boolean;
  hubRefreshing: boolean;
  pullDistance: number;
  pullThreshold: number;
  hubAddMenuOpen: boolean;
  onToggleHubAddMenu(): void;
  onCloseHubAddMenu(): void;
  onOpenCreateBot(forcePrimary: boolean): void;
  onOpenCreateGroup(): void;
  hubScrollRef: RefObject<HTMLDivElement | null>;
  onTouchStart: (e: TouchEvent<HTMLDivElement>) => void;
  onTouchMove: (e: TouchEvent<HTMLDivElement>) => void;
  onTouchEnd: () => void;
  onTouchCancel: () => void;
  primaryBot?: UnifiedBotItem | null;
  primaryPreset: GrokAvatarPreset;
  onOpenPrimaryCreate(): void;
  botIsOffline(bot: UnifiedBotItem): boolean;
  onOpenBotChat(bot: UnifiedBotItem): void;
  onOpenContextMenu(menu: HubContextMenuState): void;
  hubFilter: 'all' | 'bots' | 'rooms';
  onChangeHubFilter(next: 'all' | 'bots' | 'rooms'): void;
  actionError: string;
  onOpenCenterSettings(): void;
  onTriggerRefresh(): void;
  remoteConnected: boolean;
  hasLocalHost: boolean;
  hasConfiguredCenter: boolean;
  needsPairing: boolean;
  botsHydrated: boolean;
  roomConversationsHydrated: boolean;
  roomConversationsError: string | null;
  directoryError: string;
  botGroups: BotGroups;
  visibleBots: UnifiedBotItem[];
  visibleRooms: ScopeConversation[];
  unreadConversationKeys: ReadonlySet<string>;
  knownBots: ConversationBot[];
  onOpenScopeConversation(room: ScopeConversation, openSettings: boolean): void;
  searchQuery: string;
  onChangeSearchQuery(next: string): void;
  hasUpdate?: boolean;
}

export function HubScreen({
  visible,
  anyDrawerOpen,
  leftDrawerOpen,
  navigationTriggerRef,
  onOpenLeftDrawer,
  connectionPhase,
  connectionDetail,
  ipcReconnecting,
  hubRefreshing,
  pullDistance,
  pullThreshold,
  hubAddMenuOpen,
  onToggleHubAddMenu,
  onCloseHubAddMenu,
  onOpenCreateBot,
  onOpenCreateGroup,
  hubScrollRef,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
  onTouchCancel,
  primaryBot,
  primaryPreset,
  onOpenPrimaryCreate,
  botIsOffline,
  onOpenBotChat,
  onOpenContextMenu,
  hubFilter,
  onChangeHubFilter,
  actionError,
  onOpenCenterSettings,
  onTriggerRefresh,
  remoteConnected,
  hasLocalHost,
  hasConfiguredCenter,
  needsPairing,
  botsHydrated,
  roomConversationsHydrated,
  roomConversationsError,
  directoryError,
  botGroups,
  visibleBots,
  visibleRooms,
  unreadConversationKeys,
  knownBots,
  onOpenScopeConversation,
  searchQuery,
  onChangeSearchQuery,
  hasUpdate = false,
}: HubScreenProps) {
  const t = useText();
  const { notify, dismiss } = useNotice();

  const bottomBarRef = useRef<HTMLElement | null>(null);
  useBottomChromeMeasure(bottomBarRef, visible);

  const tRef = useRef(t);
  tRef.current = t;
  const syncError = (hubFilter !== 'rooms' && directoryError) ||
    (hubFilter !== 'bots' && roomConversationsError) || '';
  const showSyncIssue = Boolean(syncError && connectionPhase === 'online');

  useEffect(() => {
    const err = visible ? botGroups.error?.trim() : '';
    if (!err) {
      dismiss(HUB_LIST_ERROR_NOTICE_ID);
      return;
    }
    const t = tRef.current;
    notify({
      id: HUB_LIST_ERROR_NOTICE_ID,
      tone: 'warning',
      title: t('会话列表存储异常', 'Conversation list storage issue'),
      detail: err,
    });
  }, [visible, botGroups.error, notify, dismiss]);

  useEffect(() => {
    const err = visible ? actionError.trim() : '';
    if (!err) {
      dismiss(HUB_ACTION_ERROR_NOTICE_ID);
      return;
    }
    const humanized = humanizeError(err, tRef.current);
    const title = humanized?.title || err;
    const detailParts = [humanized?.description, humanized?.detail].filter(Boolean);
    notify({
      id: HUB_ACTION_ERROR_NOTICE_ID,
      tone: 'error',
      title,
      detail: detailParts.length > 0 ? detailParts.join('\n') : undefined,
    });
  }, [visible, actionError, notify, dismiss]);

  useEffect(() => () => {
    dismiss(HUB_LIST_ERROR_NOTICE_ID);
    dismiss(HUB_ACTION_ERROR_NOTICE_ID);
  }, [dismiss]);

  useEffect(() => {
    if (!visible || hubFilter === 'rooms' || searchQuery.trim()) botGroups.setEditing(false);
  }, [visible, hubFilter, searchQuery, botGroups.setEditing]);

  const titleObscured = hubRefreshing || pullDistance > 4;
  const hubHydrated =
    hubFilter === 'rooms'
      ? roomConversationsHydrated
      : hubFilter === 'bots'
        ? botsHydrated
        : botsHydrated && (roomConversationsHydrated || (!hasConfiguredCenter && !hasLocalHost));

  const addMenuItems = useMemo(
    () => [
      {
        key: 'new-bot',
        label: t('新建 Bot', 'New Bot'),
        icon: <Sparkles size={18} aria-hidden="true" />,
        onSelect: () => onOpenCreateBot(false),
      },
      {
        key: 'new-bot-group',
        label: t('新建分组', 'New bot group'),
        icon: <FolderPlus size={18} aria-hidden="true" />,
        disabled: !botGroups.scope,
        onSelect: () => {
          onChangeSearchQuery('');
          if (hubFilter === 'rooms') onChangeHubFilter('all');
          botGroups.setPanel({ kind: 'edit' });
        },
      },
      {
        key: 'new-group',
        label: t('创建群聊', 'Create Group Chat'),
        icon: <Users size={18} aria-hidden="true" />,
        onSelect: () => onOpenCreateGroup(),
      },
    ],
    [t, onOpenCreateBot, onOpenCreateGroup, botGroups.scope, botGroups.setPanel, onChangeSearchQuery, hubFilter, onChangeHubFilter],
  );

  const filters = useMemo(() => ([
    { key: 'all', label: t('全部', 'All') },
    { key: 'bots', label: t('Bot', 'Bots') },
    { key: 'rooms', label: t('群聊', 'Group chats') },
  ] as const).map(({ key, label }) => ({
    key, label, checked: hubFilter === key, onSelect: () => onChangeHubFilter(key),
  })), [hubFilter, onChangeHubFilter, t]);
  const filterLabel = filters.find(filter => filter.checked)!.label;
  const filterTitle = t('按类型筛选', 'Filter by type');
  const searching = Boolean(searchQuery.trim());
  const primaryUnread = Boolean(primaryBot && unreadConversationKeys.has(botChatKey(primaryBot)));
  const unreadCount = visibleBots.filter(bot => unreadConversationKeys.has(botChatKey(bot))).length +
    visibleRooms.filter(room => unreadConversationKeys.has(roomChatKey(room.scope.scope.scopeId))).length +
    (primaryUnread ? 1 : 0);
  const empty = !visibleBots.length && !visibleRooms.length;
  const showGroups = !searching && hubFilter !== 'rooms' && Boolean(botGroups.scope) && botsHydrated;
  const multipleDevices = knownBots.some(bot => bot.deviceId !== knownBots[0].deviceId);
  const renderBotRow = (bot: UnifiedBotItem) => {
    const fixed = bot.key === primaryBot?.key;
    const unknown = bot.hostKind === 'local' ? !hasLocalHost : connectionPhase === 'connecting' || !remoteConnected;
    const offline = unknown ? undefined : botIsOffline(bot);
    const preview = bot.lastPreview?.trim() || bot.description?.trim();
    const showDevice = multipleDevices || fixed || !preview || unknown || offline;
    return (
      <ConversationRow
        className={fixed ? 'hub-primary-row' : 'hub-bot-row'}
        title={bot.role}
        preview={preview}
        timestamp={bot.lastActivityAt || (fixed ? undefined : bot.createdAt)}
        groupLabel={bot.isPrimary ? t('主 Bot', 'Primary Bot') : undefined}
        deviceLabel={showDevice ? bot.hostLabel : undefined}
        offline={offline}
        connectionLabel={unknown ? t('状态未知', 'Unknown') : offline ? t('离线', 'Offline') : t('在线', 'Online')}
        unread={unreadConversationKeys.has(botChatKey(bot))}
        avatar={
          <GrokBotAvatar
            preset={fixed ? primaryPreset : resolveBotAvatarPreset(botAvatarKey(bot), bot.role, Boolean(bot.isPrimary))}
            isPrimary={bot.isPrimary}
            starBadge={bot.isPrimary}
            offline={offline}
            platformBadge={showDevice ? <PlatformLogoIcon platform={bot.platform} size={11} /> : undefined}
            size={fixed ? 52 : 44}
          />
        }
        onOpen={() => onOpenBotChat(bot)}
        onOpenMenu={position => onOpenContextMenu({ ...position, bot })}
      />
    );
  };

  return (
    <main
      className={`hub-main grok-page-enter${anyDrawerOpen ? ' is-scaled' : ''}${visible ? '' : ' hub-hidden'}`}
      aria-label={t('Bot 主页', 'Bot Hub')}
      aria-hidden={!visible || undefined}
    >
      <header className="hub-top-bar">
        <button
          type="button"
          ref={navigationTriggerRef}
          className="hub-circle-btn hub-left-trigger"
          aria-label={hasUpdate ? t('打开侧边栏（有可用更新）', 'Open sidebar (update available)') : t('打开侧边栏', 'Open sidebar')}
          aria-haspopup="dialog"
          aria-expanded={leftDrawerOpen}
          onClick={onOpenLeftDrawer}
        >
          <PanelLeft size={20} strokeWidth={2} aria-hidden="true" />
          {hasUpdate ? <span className="hub-drawer-update-dot" aria-hidden="true" /> : null}
        </button>

        <div className={`hub-top-center${titleObscured ? ' is-obscured' : ''}`}>
          {connectionPhase === 'online' && !showSyncIssue ? (
            <h1 className="hub-top-title">PiBot</h1>
          ) : (
            <>
              <h1 className="sr-only">PiBot</h1>
              <ConnectionStatusPopover
                phase={showSyncIssue ? 'error' : connectionPhase}
                reason={showSyncIssue ? syncError : connectionDetail.trim() || null}
                label={showSyncIssue ? t('同步异常', 'Sync issue') : connectionPhase === 'connecting' && ipcReconnecting ? t('恢复服务中', 'Reconnecting') : undefined}
                onRetry={onTriggerRefresh}
                retrying={hubRefreshing}
                onOpenSettings={onOpenCenterSettings}
                align="end"
                side="bottom"
                compact
              />
            </>
          )}
        </div>

        {(() => {
          const isSpinning = hubRefreshing;
          const isVisible = isSpinning || pullDistance > 4;
          const progress = Math.min(1, pullDistance / pullThreshold);
          return (
            <div
              className={`hub-top-spinner-indicator${isVisible ? ' visible' : ''}${isSpinning ? ' is-refreshing' : ''}${pullDistance >= pullThreshold ? ' ready' : ''}`}
              style={
                !isSpinning && pullDistance > 0
                  ? {
                      transform: `translateX(-50%) translateY(${Math.min(26, Math.round(pullDistance * 0.36))}px) scale(${0.75 + progress * 0.25})`,
                      opacity: Math.min(1, 0.25 + progress * 0.85),
                    }
                  : undefined
              }
              role="status"
              aria-live="polite"
              aria-label={
                hubRefreshing
                  ? t('正在刷新节点与 Bot…', 'Refreshing nodes and bots…')
                  : pullDistance >= pullThreshold
                    ? t('松手立即刷新', 'Release to refresh')
                    : t('下拉刷新', 'Pull down to refresh')
              }
            >
              <RefreshCw
                size={17}
                strokeWidth={2.3}
                aria-hidden="true"
                style={
                  !isSpinning && pullDistance > 0
                    ? { transform: `rotate(${Math.round(pullDistance * 3.8)}deg)` }
                    : undefined
                }
              />
            </div>
          );
        })()}

        <PopoverMenu
          open={hubAddMenuOpen}
          onOpenChange={next => {
            if (next) {
              if (!hubAddMenuOpen) onToggleHubAddMenu();
            } else if (hubAddMenuOpen) {
              onCloseHubAddMenu();
            }
          }}
          align="end"
          side="bottom"
          ariaLabel={t('新建', 'New')}
          items={addMenuItems}
          trigger={({ triggerProps }) => (
            <button
              type="button"
              className="hub-circle-btn hub-add-btn"
              aria-label={t('新建', 'New')}
              {...triggerProps}
            >
              <Plus size={22} strokeWidth={2.2} aria-hidden="true" />
            </button>
          )}
        />
      </header>

      <div
        className="hub-scroll-area"
        ref={hubScrollRef}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchCancel}
      >
        {!searching && hubFilter !== 'rooms' && <section className="hub-primary" aria-label={t('主 Bot', 'Primary Bot')}>
          {primaryBot ? renderBotRow(primaryBot) : !botsHydrated && syncError ? null : !botsHydrated ? (
            <div className="hub-primary-row" role="status" aria-busy="true" aria-label={t('正在加载主 Bot…', 'Loading primary Bot…')}>
              <Skeleton variant="circle" width={52} height={52} />
              <Skeleton variant="text" width="44%" height={16} />
            </div>
          ) : (
            <ConversationRow
              className="hub-primary-row"
              title={t('创建主 Bot', 'Create primary Bot')}
              preview={t('本机', 'Local')}
              avatar={<GrokBotAvatar preset={JARVIS_AVATAR_PRESET} isPrimary starBadge size={52} />}
              onOpen={onOpenPrimaryCreate}
            />
          )}
        </section>}

        <section className="hub-bot-list" aria-label={t('会话', 'Conversations')}>
          <div className="hub-list-header">
            <h2>{searching ? t('搜索结果', 'Search results') : t('会话', 'Conversations')}</h2>
            {unreadCount > 0 && <span>{t(`${unreadCount} 未读`, `${unreadCount} unread`)}</span>}
            {showGroups && <button type="button" className="bot-group-arrange" aria-pressed={botGroups.editing}
              onClick={() => botGroups.setEditing(!botGroups.editing)}>
              {botGroups.editing ? t('完成', 'Done') : t('整理', 'Organize')}
            </button>}
          </div>
          {searching && primaryBot && renderBotRow(primaryBot)}
          {empty && !(searching && primaryBot) && (
            !searching && syncError ? (
              <div className="hub-empty-list">
                <div role="status">{t('会话列表暂时无法加载', 'Conversation list unavailable')}</div>
                <button type="button" className="quiet-button" onClick={onTriggerRefresh} disabled={hubRefreshing}>
                  {t('重试', 'Retry')}
                </button>
              </div>
            ) : !searching && needsPairing ? (
              <div className="hub-empty-list hub-pairing">
                <p>{t('扫码或粘贴配对码，即可在这里查看中心里的会话。', 'Scan a QR code or paste a pairing code to see your conversations here.')}</p>
                <button type="button" className="button" onClick={onOpenCenterSettings}>
                  <ScanLine size={18} aria-hidden="true" />
                  {t('连接中心', 'Connect to Center')}
                </button>
              </div>
            ) : !searching && !hubHydrated ? (
              <SkeletonRow
                variant="hub"
                count={3}
                label={t('正在加载列表…', 'Loading list…')}
              />
            ) : (
              <div className="hub-empty-list" role="status">
                {searching ? t('没有匹配的会话', 'No matching conversations') : (
                  <button type="button" className="quiet-button" onClick={hubFilter === 'rooms' ? onOpenCreateGroup : () => onOpenCreateBot(false)}>
                    <Plus aria-hidden="true" />
                    {hubFilter === 'rooms' ? t('创建群聊', 'Create group chat') : t('新建 Bot', 'New Bot')}
                  </button>
                )}
              </div>
            )
          )}
          {(!empty || showGroups) && (
            <BotGroupList
              model={botGroups}
              bots={visibleBots}
              rooms={visibleRooms}
              showBots={hubFilter !== 'rooms'}
              unread={unreadConversationKeys}
              searching={searching}
              active={visible && !anyDrawerOpen}
              renderBot={renderBotRow}
              renderRoom={room => (
                <ConversationRow
                  className="hub-bot-row"
                  title={room.title}
                  preview={room.lastPreview}
                  timestamp={room.lastActivityAt}
                  groupLabel={t('群聊', 'Group chat')}
                  unread={unreadConversationKeys.has(roomChatKey(room.scope.scope.scopeId))}
                  avatar={<ConversationGroupAvatar members={room.scope.scope.members} bots={knownBots} size={44} />}
                  onOpen={() => onOpenScopeConversation(room, false)}
                  onOpenMenu={position => onOpenContextMenu({ ...position, room })}
                />
              )}
            />
          )}
        </section>
      </div>

      <footer ref={bottomBarRef} className="hub-bottom-bar">
        <div className="hub-search-box" role="search">
          <Search size={18} className="hub-search-icon" aria-hidden="true" />
          <input
            type="search"
            value={searchQuery}
            onChange={e => onChangeSearchQuery(e.target.value)}
            placeholder={t('搜索对话或分组', 'Search chats or groups')}
            aria-label={t('搜索 Bot、分组或群聊', 'Search bots, groups, or group chats')}
          />
          {searchQuery && (
            <button
              type="button"
              className="hub-search-clear"
              onClick={() => onChangeSearchQuery('')}
              aria-label={t('清除搜索', 'Clear search')}
            >
              <X size={16} aria-hidden="true" />
            </button>
          )}
        </div>
        {visible && (
          <PopoverMenu
            align="end"
            side="top"
            ariaLabel={filterTitle}
            items={filters}
            trigger={({ triggerProps }) => (
              <button
                type="button"
                className="hub-filter"
                data-filtered={hubFilter !== 'all' || undefined}
                aria-label={`${filterTitle}: ${filterLabel}`}
                {...triggerProps}
              >
                {filterLabel}<ChevronDown size={18} aria-hidden="true" />
              </button>
            )}
          />
        )}
      </footer>
    </main>
  );
}
