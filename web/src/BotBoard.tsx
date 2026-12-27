import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, PanelLeft, Search, X } from 'lucide-react';
import type { BotBoardItem } from '../../host-core/index.js';
import { formatWorkingElapsed, GrokBotAvatar } from './GrokBotAvatar';
import { botActivityText, isBotActivityBusy, parseBotActivityStartedAt } from './botActivity';
import { Button, Chips, IconButton, InlineBanner } from './components/ui';
import { registerOverlayBackHandler } from './components/ui/overlayStack';
import { useText } from './ui';
import { botBoardBucket, isBotBoardInterrupted, type BoardBucket, type BotBoardState, type BotBoardTarget } from './useBotBoard';
import './BotBoard.css';

type TaskAwareBoardItem = BotBoardItem & {
  taskId?: string | null;
  taskTitle?: string | null;
  taskStatusLine?: string | null;
};

type BadgeTone = 'working' | 'danger';
type SummaryTone = 'default' | 'muted' | 'danger';

function formatCompactTime(value: string, nowMs: number = Date.now()): string {
  const date = new Date(value);
  const ts = date.getTime();
  if (!Number.isFinite(ts)) return '';
  const now = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return hhmm;
  const mmdd = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
  if (sameYear) return `${mmdd} ${hhmm}`;
  return `${date.getFullYear()}/${mmdd}`;
}

function localizeBoardError(message: string | undefined, t: (zh: string, en: string) => string): string | undefined {
  if (!message) return message;
  if (message === 'Bot 已不存在，请刷新目录。' || message === 'Bot no longer exists. Please refresh the directory.') return t('Bot 已不存在，请刷新目录。', 'Bot no longer exists. Please refresh the directory.');
  if (message === '状态读取失败。' || message === 'Failed to read status.') return t('状态读取失败。', 'Failed to read status.');
  if (message === '看板不可用，请检查连接，或更新中心与 Host。' || message === 'Board unavailable. Check your connection or update Center and Host.') return t('看板不可用，请检查连接，或更新中心与 Host。', 'Board unavailable. Check your connection or update Center and Host.');
  if (message === '无法读取本机查看标记；待查看状态可能不完整。' || message === 'Unable to read local viewed markers; review status may be incomplete.') return t('无法读取本机查看标记；待查看状态可能不完整。', 'Unable to read local viewed markers; review status may be incomplete.');
  if (message === '查看标记未能保存；本次会话仍有效，重启后可能再次显示待查看。' || message === 'Failed to save viewed marker; valid for this session, may reappear after restart.') return t('查看标记未能保存；本次会话仍有效，重启后可能再次显示待查看。', 'Failed to save viewed marker; valid for this session, may reappear after restart.');
  return message;
}

export function BotBoard({ targets, board, onOpen, onOpenTask, onBack, onOpenMobileDrawer, onRetry, hasUpdate = false, loading, error, variant = 'mobile' }: {
  targets: BotBoardTarget[];
  board: BotBoardState;
  onOpen: (target: BotBoardTarget, questionnaire?: { conversationId: string; requestId: string }) => void;
  onOpenTask?: (taskId: string) => void;
  onBack?: () => void;
  onOpenMobileDrawer?: () => void;
  onRetry?: () => void;
  hasUpdate?: boolean;
  loading?: boolean;
  error?: string | null;
  variant?: 'desktop' | 'mobile';
}) {
  const t = useText();
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const filtersRef = useRef<HTMLDivElement>(null);
  const didMountFilterRef = useRef(false);
  const [filter, setFilter] = useState<BoardBucket | 'all'>('all');
  const desktop = variant === 'desktop';
  const firstTarget = targets[0];
  const sharedDevice = firstTarget && targets.every(target => target.hostKey === firstTarget.hostKey)
    ? firstTarget.deviceName
    : '';
  const nowMs = Date.now();

  const hasActiveSearchOrFilter = !desktop && (query.trim().length > 0 || filter !== 'all');
  const backActionRef = useRef<() => void>(() => {});
  backActionRef.current = () => {
    if (query.trim().length > 0) {
      setQuery('');
    } else if (filter !== 'all') {
      setFilter('all');
    }
  };

  useEffect(() => {
    if (!hasActiveSearchOrFilter) return;
    return registerOverlayBackHandler(() => {
      backActionRef.current();
    });
  }, [hasActiveSearchOrFilter]);

  useEffect(() => {
    if (!didMountFilterRef.current) {
      didMountFilterRef.current = true;
      return;
    }
    const container = filtersRef.current;
    const active = container?.querySelector<HTMLButtonElement>('.ui-chip.is-active');
    if (!container || !active) return;
    const cRect = container.getBoundingClientRect();
    const aRect = active.getBoundingClientRect();
    const style = getComputedStyle(container);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    const deltaLeft = aRect.left - (cRect.left + padLeft);
    const deltaRight = aRect.right - (cRect.right - padRight);
    if (deltaLeft < 0) {
      container.scrollLeft += deltaLeft;
    } else if (deltaRight > 0) {
      container.scrollLeft += deltaRight;
    }
  }, [filter]);

  const columns: { key: BoardBucket; label: string }[] = [
    { key: 'attention', label: t('需要你', 'Needs you') },
    { key: 'working', label: t('工作中', 'Working') },
    { key: 'review', label: t('待查看', 'Ready to review') },
    { key: 'idle', label: t('空闲', 'Idle') },
    { key: 'offline', label: t('离线', 'Offline') },
  ];

  const rows = targets.map(target => {
    const record = board.records.get(target.key);
    const item = record?.item;
    const bucket = !target.online ? 'offline' : item ? botBoardBucket(item, board.seen.get(target.key)) : null;
    const stale = !target.online || !!record?.error || record?.generation !== target.generation;
    return { target, record, item, bucket, stale };
  });

  const q = query.trim().toLocaleLowerCase();
  const filtered = rows.filter(({ target, item, bucket }) => {
    if (!(filter === 'all' || bucket === filter || bucket === null)) return false;
    if (!q) return true;
    const taskItem = item as TaskAwareBoardItem | undefined;
    return [
      target.name,
      target.deviceName,
      item?.attention?.summary,
      item?.lastResult?.summary,
      item?.progress?.current,
      item?.activity.error?.message,
      taskItem?.taskTitle,
      taskItem?.taskStatusLine,
    ].join(' ').toLocaleLowerCase().includes(q);
  });

  const renderRow = ({ target, record, item, bucket, stale }: typeof rows[number]) => {
    const startedAt = item ? parseBotActivityStartedAt(item.activity) : null;
    // A disconnected clock freezes at the last successful snapshot.
    const parsedUpdatedAt = stale && record?.updatedAt ? Date.parse(record.updatedAt) : NaN;
    const clock = Number.isFinite(parsedUpdatedAt) ? parsedUpdatedAt : nowMs;
    const controlling = item?.activity.phase === 'stopping' || item?.activity.phase === 'interrupting';
    const questionnaire = desktop && !stale && !controlling && item?.attention &&
      (item.activity.source === 'primary' || item.activity.source === 'background')
      ? { conversationId: item.conversationId, requestId: item.attention.requestId }
      : undefined;
    const interrupted = isBotBoardInterrupted(item?.activity);
    const statusText = item ? (interrupted ? t('回复已中断', 'Reply interrupted') : botActivityText(item.activity, t)) : '';
    const failureMessage = interrupted ? t('Host 停止，回复已中断', 'Host stopped; reply interrupted') : item?.activity.error?.message;
    const recordError = localizeBoardError(record?.error, t);
    const review = desktop && !stale && bucket === 'review';
    const failed = desktop && !stale && item?.activity.phase === 'failed' && !interrupted;
    const action = questionnaire
      ? t('回答问题', 'Answer')
      : review
        ? t('查看结果', 'View result')
        : failed
          ? t('查看失败原因', 'View failure')
          : t('进入聊天', 'Open chat');
    const taskItem = item as TaskAwareBoardItem | undefined;
    const taskId = taskItem?.taskId ?? null;
    const taskTitle = taskItem?.taskTitle ?? null;
    const taskStatusLine = taskItem?.taskStatusLine ?? null;
    const openChat = () => onOpen(target, questionnaire);
    const busy = Boolean(item && isBotActivityBusy(item.activity));
    const elapsedSeconds = startedAt !== null ? Math.max(0, Math.floor((clock - startedAt) / 1000)) : 0;

    // The section already names the status. Only add more specific information here.
    const badge: { label: string; tone: BadgeTone } | null = (() => {
      if (!target.online) return null;
      if (item?.activity.phase === 'failed' && !interrupted) return { label: t('失败', 'Failed'), tone: 'danger' };
      if (item?.attention && !controlling) return null;
      if (item && (item.activity.phase === 'queued' || (!busy && item.queuedCount > 0))) {
        const count = Math.max(1, item.queuedCount);
        return { label: t(`排队 ${count}`, `${count} queued`), tone: 'working' };
      }
      if (bucket === 'working' || busy) {
        if (item?.activity.phase === 'stopping') return { label: t('停止中', 'Stopping'), tone: 'working' };
        if (item?.activity.phase === 'interrupting') return { label: t('让位中', 'Yielding'), tone: 'working' };
        if (item && item.queuedCount > 0) {
          return { label: t(`排队 ${item.queuedCount}`, `${item.queuedCount} queued`), tone: 'working' };
        }
      }
      return null;
    })();

    const compactTime = busy && startedAt !== null
      ? formatWorkingElapsed(elapsedSeconds)
      : item?.lastResult?.completedAt
        ? formatCompactTime(item.lastResult.completedAt, nowMs)
        : '';

    const summary: { text: string; tone: SummaryTone } | null = (() => {
      if (recordError) return { text: recordError, tone: 'danger' };
      if (!target.online) return null;
      if (!item) {
        return { text: t('正在读取状态…', 'Loading status…'), tone: 'muted' };
      }
      if (item.attention && !controlling) {
        const prefix = t(`待回答 · ${item.attention.count} 题`, `Needs answer · ${item.attention.count}`);
        const detail = item.attention.summary?.trim();
        return {
          text: detail ? t(`${prefix}：${detail}`, `${prefix}: ${detail}`) : prefix,
          tone: 'default',
        };
      }
      if (item.activity.phase === 'failed') {
        return {
          text: failureMessage || t('执行失败，请进入聊天处理。', 'Run failed. Open chat to handle it.'),
          tone: interrupted ? 'muted' : 'danger',
        };
      }
      if (item.progress) {
        const progressHead = t(`已完成 ${item.progress.completed}/${item.progress.total}`, `${item.progress.completed}/${item.progress.total} done`);
        const current = item.progress.current?.trim();
        return {
          text: current ? `${progressHead} · ${current}` : progressHead,
          tone: 'default',
        };
      }
      if (item.lastResult) {
        return {
          text: item.lastResult.summary || t('已完成，进入聊天查看结果。', 'Completed. Open chat to view results.'),
          tone: 'default',
        };
      }
      if (taskTitle || taskStatusLine) {
        return { text: taskTitle || taskStatusLine || '', tone: 'default' };
      }
      if (bucket === 'idle' && item.activity.phase === 'idle' && !item.activity.webhookStopPending) {
        return null;
      }
      return statusText ? { text: statusText, tone: 'muted' } : null;
    })();

    const staleTime = stale && record?.updatedAt ? formatCompactTime(record.updatedAt, nowMs) : '';
    const staleNote = staleTime
      ? t(`上次同步 ${staleTime}`, `Last synced ${staleTime}`)
      : stale && target.online && !recordError && item
        ? t('正在同步…', 'Syncing…')
        : '';

    const showAction = Boolean((taskId && onOpenTask) || questionnaire || review || failed);
    return (
      <li className="bot-board-row" key={target.key}>
        <button type="button" className="bot-board-row-main" onClick={openChat}>
          <GrokBotAvatar botKey={target.avatarKey} roleName={target.name} isPrimary={target.isPrimary} offline={!target.online} size={36} />
          <span className="bot-board-content">
            <span className="bot-board-identity">
              <strong>{target.name}</strong>
              {!sharedDevice && <small>{target.deviceName}</small>}
              {badge && <span className={`bot-board-badge is-${badge.tone}`}>{badge.label}</span>}
              {compactTime && <span className="bot-board-time">{compactTime}</span>}
            </span>
            {summary && (
              <span className={`bot-board-summary${summary.tone !== 'default' ? ` is-${summary.tone}` : ''}`}>
                {summary.text}
              </span>
            )}
            {staleNote && <small>{staleNote}</small>}
            <span className={showAction ? 'bot-board-action' : 'sr-only'}>{action}</span>
          </span>
          {!showAction && <ChevronRight size={18} aria-hidden="true" />}
        </button>
        {taskId && onOpenTask && (
          <Button size="sm" variant="ghost" onClick={() => onOpenTask(taskId)}>
            {t('查看任务', 'View task')}
            <span className="sr-only">{target.name} · {target.deviceName}</span>
          </Button>
        )}
      </li>
    );
  };

  const renderGroup = (column: typeof columns[number], cards: typeof rows) => (
    <section className={`bot-board-group is-${column.key}`} key={column.key}>
      <h2 className="bot-board-group-head">
        <span className={`bot-board-dot is-${column.key}`} aria-hidden="true" />
        <span>{column.label}</span>{' '}
        <small className="bot-board-group-count">{cards.length}</small>
      </h2>
      <ul className="bot-board-list" role="list">{cards.map(renderRow)}</ul>
    </section>
  );

  const cardsByBucket = new Map<BoardBucket, typeof rows>();
  for (const column of columns) {
    cardsByBucket.set(column.key, filtered.filter(row => row.bucket === column.key));
  }

  const activeColumns = columns.filter(column =>
    (column.key === 'attention' || column.key === 'working' || column.key === 'review') &&
    (cardsByBucket.get(column.key)?.length ?? 0) > 0,
  );
  const otherColumns = columns.filter(column =>
    (column.key === 'idle' || column.key === 'offline') &&
    (cardsByBucket.get(column.key)?.length ?? 0) > 0,
  );
  const hasActiveCards = activeColumns.length > 0;
  const collapseOtherOnDesktop = desktop && filter === 'all' && hasActiveCards && otherColumns.length > 0 &&
    !filtered.some(row => (row.bucket === 'idle' || row.bucket === 'offline') && row.record?.error);

  const visibleGroups = filter === 'all'
    ? (collapseOtherOnDesktop ? activeColumns : [...activeColumns, ...otherColumns])
    : columns.filter(column => column.key === filter && (cardsByBucket.get(column.key)?.length ?? 0) > 0);

  const unknown = filtered.filter(row => row.bucket === null);
  const unknownSection = unknown.length > 0 && (
    <section className="bot-board-group bot-board-unknown">
      <h2 className="bot-board-group-head">
        <span className="bot-board-dot is-offline" aria-hidden="true" />
        <span>{t('状态未确认', 'Status unconfirmed')}</span>{' '}
        <small className="bot-board-group-count">{unknown.length}</small>
      </h2>
      <ul className="bot-board-list" role="list">{unknown.map(renderRow)}</ul>
    </section>
  );

  const storageErrorText = localizeBoardError(board.storageError || undefined, t);
  const offlineTotal = rows.filter(row => row.bucket === 'offline').length;
  const filterChips = [
    { value: 'all' as const, label: `${t('全部', 'All')} ${rows.length}` },
    ...columns
      .filter(column => column.key !== 'offline' || offlineTotal > 0 || filter === 'offline')
      .map(column => ({
        value: column.key,
        label: `${column.key === 'review' ? t('待查看', 'Review') : column.label} ${rows.filter(row => row.bucket === column.key).length}`,
      })),
  ];

  const idleCount = cardsByBucket.get('idle')?.length ?? 0;
  const offlineCount = cardsByBucket.get('offline')?.length ?? 0;
  const otherSummary = [
    idleCount > 0 ? t(`空闲 ${idleCount}`, `Idle ${idleCount}`) : '',
    offlineCount > 0 ? t(`离线 ${offlineCount}`, `Offline ${offlineCount}`) : '',
  ].filter(Boolean).join(' · ');

  const filterEmptyText = (() => {
    if (q) return t('没有符合筛选条件的 Bot。', 'No Bots match the current filter.');
    switch (filter) {
      case 'attention':
        return t('当前没有需要你处理的 Bot。', 'No bots need your attention right now.');
      case 'working':
        return t('当前没有正在工作的 Bot。', 'No bots are working right now.');
      case 'review':
        return t('当前没有待查看的结果。', 'No results ready to review.');
      case 'idle':
        return t('当前没有空闲的 Bot。', 'No idle bots right now.');
      case 'offline':
        return t('当前没有离线的 Bot。', 'No offline bots right now.');
      default:
        return t('没有符合筛选条件的 Bot。', 'No Bots match the current filter.');
    }
  })();

  const showFilterEmpty = targets.length > 0 && visibleGroups.length === 0 && !collapseOtherOnDesktop && (filter !== 'all' || unknown.length === 0);

  return (
    <section className={`bot-board${desktop ? ' bot-board-desktop' : ''}`} aria-label={t('Bot 看板', 'Bot Board')}>
      <div className="bot-board-inner">
        <header className="bot-board-header">
          <div className="bot-board-header-left">
            {onOpenMobileDrawer ? (
              <IconButton
                className="bot-board-drawer-btn"
                onClick={onOpenMobileDrawer}
                label={hasUpdate ? t('打开侧边栏（有可用更新）', 'Open sidebar (update available)') : t('打开侧边栏', 'Open sidebar')}
              >
                <PanelLeft size={20} aria-hidden="true" />
                {hasUpdate ? <span className="hub-drawer-update-dot" aria-hidden="true" /> : null}
              </IconButton>
            ) : onBack ? (
              <IconButton onClick={onBack} label={t('返回', 'Back')}>
                <ArrowLeft size={20} aria-hidden="true" />
              </IconButton>
            ) : null}
            <h1>{t('Bot 看板', 'Bot Board')}</h1>
            {sharedDevice && <small title={sharedDevice}>{sharedDevice}</small>}
          </div>
        </header>

        <div className="bot-board-body">
          <div className="bot-board-toolbar">
            <div className="bot-board-search">
              <Search size={18} aria-hidden="true" />
              <input
                type="search"
                ref={searchRef}
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder={t('搜索 Bot、设备或摘要', 'Search bots, devices, or text')}
                aria-label={t('搜索 Bot、设备或摘要', 'Search bots, devices, or text')}
              />
              {query && (
                <IconButton onClick={() => {
                  setQuery('');
                  searchRef.current?.focus();
                }} label={t('清空搜索', 'Clear search')}>
                  <X aria-hidden="true" />
                </IconButton>
              )}
            </div>
            <Chips<BoardBucket | 'all'>
              ref={filtersRef}
              className="bot-board-filters"
              aria-label={t('状态筛选', 'Filter by status')}
              value={filter}
              options={filterChips}
              onChange={setFilter}
            />
          </div>

          {error && (
            <InlineBanner
              tone="danger"
              role="alert"
              className="bot-board-banner"
              title={t('目录读取失败', 'Failed to load directory')}
              detail={error}
              actions={
                onRetry ? (
                  <Button variant="secondary" size="sm" onClick={onRetry}>
                    {t('重试', 'Retry')}
                  </Button>
                ) : undefined
              }
            />
          )}
          {storageErrorText && storageErrorText !== error && (
            <InlineBanner
              tone="attention"
              role="status"
              compact
              className="bot-board-banner"
              title={storageErrorText}
              actions={
                onRetry ? (
                  <Button variant="secondary" size="sm" onClick={onRetry}>
                    {t('重试', 'Retry')}
                  </Button>
                ) : undefined
              }
            />
          )}
          {filtered.some(r => r.stale && r.item) && (
            <InlineBanner
              tone="neutral"
              role="status"
              compact
              className="bot-board-banner"
              title={t('部分状态为上次同步结果。', 'Some statuses are from the last sync.')}
            />
          )}

          {!targets.length && (
            <p className="bot-board-empty-state" role="status">
              {loading
                ? t('正在加载 Bot 目录…', 'Loading Bot directory…')
                : error
                  ? t('目录暂不可用，请恢复连接后重试。', 'Directory unavailable. Restore connection and retry.')
                  : t('还没有 Bot，请先在对话页创建。', 'No Bots yet. Create one in chat first.')}
            </p>
          )}

          {showFilterEmpty && (
            <p className="bot-board-empty-state" role="status">{filterEmptyText}</p>
          )}

          {!desktop && unknownSection}

          {visibleGroups.length > 0 && (
            <div className="bot-board-groups">
              {visibleGroups.map(column => renderGroup(column, cardsByBucket.get(column.key) ?? []))}
            </div>
          )}

          {desktop && unknownSection}

          {collapseOtherOnDesktop && (
            <details className="bot-board-other" open={q ? true : undefined}>
              <summary>
                <ChevronRight size={15} className="bot-board-other-chevron" aria-hidden="true" />
                <span>{otherSummary}</span>
              </summary>
              <div className="bot-board-groups">
                {otherColumns.map(column => renderGroup(column, cardsByBucket.get(column.key) ?? []))}
              </div>
            </details>
          )}
        </div>
      </div>
    </section>
  );
}
