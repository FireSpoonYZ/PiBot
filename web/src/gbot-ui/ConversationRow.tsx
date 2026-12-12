// gbot-ui lane：通用会话行（主语义 button，不嵌套按钮）。
// JSX 结构复制自 lenML/gbot-ui（MIT，仓库 licenses/gbot-ui-MIT.txt）：
// 上游 src/components/grok-bot/MobileChatList.tsx 的 ConversationRow 默认实现
// （title/preview 两行结构、选中/未读/时间槽位、pointer hook 展开到 button）。
// 差异：agent 模型替换为合同 props；Tailwind utility 由 gbot-ui.css 中同名结构类替代。
import { useId, type ReactNode } from 'react';
import { MoreHorizontal, Pin } from 'lucide-react';
import { useText } from '../ui';
import { useConversationRowInteractions } from './useConversationRowInteractions';
import type { ConversationMenuPosition } from './useConversationRowInteractions';

export interface ConversationRowProps {
  title: string;
  preview?: string;
  timestamp?: string | number | null;
  avatar: ReactNode;
  groupLabel?: string;
  connectionLabel?: string;
  deviceLabel?: string;
  offline?: boolean;
  selected?: boolean;
  unread?: boolean;
  pinned?: boolean;
  onOpen: () => void;
  onOpenMenu?: (position: ConversationMenuPosition) => void;
  className?: string;
}

const dayStart = (date: Date) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** 上游 formatAgentTime：今天时:分，昨天 "昨天"，7 天内星期，其余 月/日（跨年带年）。 */
function formatConversationTime(
  timestamp: string | number | null | undefined,
  t: (zh: string, en: string) => string,
): string {
  if (timestamp === null || timestamp === undefined || timestamp === '') return '';
  const ms = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const date = new Date(ms);
  const now = new Date();
  const days = Math.round((dayStart(now) - dayStart(date)) / 86_400_000);
  if (days <= 0) {
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  if (days === 1) return t('昨天', 'Yesterday');
  if (days < 7) return date.toLocaleDateString([], { weekday: 'short' });
  return date.toLocaleDateString([], {
    month: 'numeric',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear()
      ? {}
      : { year: '2-digit' as const }),
  });
}

const cn = (...values: Array<string | false | null | undefined>) =>
  values.filter(Boolean).join(' ');

export function ConversationRow({
  title,
  preview,
  timestamp,
  avatar,
  groupLabel,
  connectionLabel,
  deviceLabel,
  offline,
  selected = false,
  unread = false,
  pinned = false,
  onOpen,
  onOpenMenu,
  className,
}: ConversationRowProps) {
  const t = useText();
  const interactions = useConversationRowInteractions({ onOpen, onOpenMenu });
  const descriptionId = useId();
  const time = formatConversationTime(timestamp, t);
  const category = groupLabel === title ? undefined : groupLabel;
  const subtitle = preview?.trim() || (deviceLabel ? undefined : category);
  const status = offline === false ? undefined : connectionLabel;
  const summary = [deviceLabel, subtitle].filter(Boolean).join(' · ');
  const description = [
    pinned && t('已置顶', 'Pinned'),
    unread && t('未读', 'Unread'),
    category !== subtitle && category,
    !status && connectionLabel,
  ].filter(Boolean).join(t('，', ', '));

  const row = (
    <button
      aria-current={selected ? 'page' : undefined}
      aria-label={[title, time, status, summary].filter(Boolean).join(' ')}
      aria-keyshortcuts={onOpenMenu ? 'Shift+F10' : undefined}
      aria-describedby={description ? descriptionId : undefined}
      className={cn(
        'baby-grok-bot-conversation-row gbot-conversation-row',
        className,
      )}
      data-active={selected || undefined}
      data-pinned={pinned || undefined}
      data-offline={offline || undefined}
      data-unread={unread || undefined}
      {...interactions}
      type="button"
    >
      {description ? <span id={descriptionId} hidden>{description}</span> : null}
      <span className="gbot-conversation-row__avatar" aria-hidden="true">
        {avatar}
        {unread ? <span className="gbot-conversation-row__unread-dot" /> : null}
      </span>

      <span className="gbot-conversation-row__body">
        <span className="gbot-conversation-row__head">
          {pinned ? <Pin size={14} aria-hidden="true" /> : null}
          <span className="gbot-conversation-row__title" title={title}>{title}</span>
          {time ? <span className="gbot-conversation-row__time tabular-nums">{time}</span> : null}
        </span>
        {summary || status ? (
          <span className="gbot-conversation-row__summary">
            {status ? <span className="gbot-conversation-row__status" title={status}>{status}</span> : null}
            {deviceLabel ? <span className="gbot-conversation-row__device" title={deviceLabel}>{deviceLabel}</span> : null}
            {deviceLabel && subtitle ? <span aria-hidden="true">·</span> : null}
            {subtitle ? <span className="gbot-conversation-row__preview">{subtitle}</span> : null}
          </span>
        ) : null}
      </span>
    </button>
  );
  if (!onOpenMenu) return row;
  const identity = deviceLabel ? `${title} · ${deviceLabel}` : title;
  return (
    <div className="gbot-conversation-item">
      {row}
      <button
        type="button"
        className="gbot-conversation-more"
        aria-label={t(`${identity} 的会话操作`, `Conversation actions for ${identity}`)}
        aria-haspopup="menu"
        onPointerDown={event => event.stopPropagation()}
        onKeyDown={event => {
          // Arrow keys reorder only when the conversation itself has focus.
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') event.stopPropagation();
        }}
        onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          event.currentTarget.focus({ preventScroll: true });
          onOpenMenu({ x: rect.left, y: rect.bottom });
        }}
      >
        <MoreHorizontal size={18} aria-hidden="true" />
      </button>
    </div>
  );
}
