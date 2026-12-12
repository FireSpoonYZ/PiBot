import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, Clock, Copy, MoreHorizontal, Pencil, Quote, X } from 'lucide-react';
import { formatTurnDuration } from './chatTurnModel';
import { copyToClipboard } from './center-admin/primitives';
import './components/ui/components.css';
import { LabelStack } from './layout';
import { formatSmartTurnTimestamp } from './turnTimestamp.ts';
import { useText } from './ui';
import { useCoarsePointer } from './useCoarsePointer';

export {
  formatFullTurnTimestamp,
  formatSmartTurnTimestamp,
  type FormattedTurnTimestamp,
} from './turnTimestamp.ts';

export interface ChatTurnMetaProps {
  timestamp?: number;
  durationMs?: number;
  copyText?: string;
  onEdit?: () => void;
  /** Open the same action sheet offered by long press. */
  onMore?: () => void;
  /** Quote this turn into the composer reply banner. */
  onQuoteReply?: () => void;
  /** Scroll the viewport smoothly to the top of this turn. */
  onScrollToTop?: () => void;
  /** 轮次角色；assistant 始终预留固定最小高度，避免首个 token 到达时行高从 0 跳变。 */
  role?: 'user' | 'assistant';
  /** 显式控制是否预留最小高度；默认在 role === 'assistant' 时为 true。 */
  reserveHeight?: boolean;
  /** 是否在非粗指针端展示「复制 / 已复制」固定宽度文案栈（默认沿用纯图标按钮）。 */
  showCopyLabel?: boolean;
}

export function ChatTurnMeta({
  timestamp,
  durationMs,
  copyText,
  onEdit,
  onMore,
  onQuoteReply,
  onScrollToTop,
  role,
  reserveHeight,
  showCopyLabel = false,
}: ChatTurnMetaProps) {
  const t = useText();
  const isCoarse = useCoarsePointer();
  const mountedRef = useRef(true);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (copyState === 'idle') return;
    const timeout = window.setTimeout(() => setCopyState('idle'), 1_400);
    return () => window.clearTimeout(timeout);
  }, [copyState]);

  const date = new Date(timestamp ?? NaN);
  const hasDate = Number.isFinite(date.getTime());
  const textToCopy = copyText && copyText.trim().length > 0 ? copyText : '';
  const shouldReserve = reserveHeight ?? (role === 'assistant');
  const reservedMinHeight = isCoarse ? 44 : 28;

  if (!hasDate && durationMs === undefined && !textToCopy && !onEdit && !onMore && !onQuoteReply && !onScrollToTop) {
    if (!shouldReserve) return null;
    return (
      <div
        className="bot-chat-turn-meta is-empty"
        style={{ minHeight: reservedMinHeight }}
        data-find-skip="true"
        aria-hidden="true"
      />
    );
  }

  const formattedTime = hasDate ? formatSmartTurnTimestamp(date, t) : null;
  const idleCopyText = t('复制', 'Copy');
  const editLabel = t('编辑消息', 'Edit message');
  const quoteLabel = t('引用回复', 'Quote reply');
  const scrollTopLabel = t('回到本条顶部', 'Scroll to top of message');
  const copiedText = t('已复制', 'Copied');
  const errorShortText = t('失败', 'Failed');
  const copyLabel =
    copyState === 'copied'
      ? copiedText
      : copyState === 'error'
        ? t('复制失败', 'Copy failed')
        : idleCopyText;

  const handleCopy = () => {
    if (!textToCopy) {
      setCopyState('error');
      return;
    }
    void copyToClipboard(textToCopy).then((ok) => {
      if (mountedRef.current) setCopyState(ok ? 'copied' : 'error');
    });
  };

  const copyIcon = copyState === 'copied' ? (
    <Check className="bot-chat-turn-action-icon" aria-hidden />
  ) : copyState === 'error' ? (
    <X className="bot-chat-turn-action-icon" aria-hidden />
  ) : (
    <Copy className="bot-chat-turn-action-icon" aria-hidden />
  );

  const actionClassName = isCoarse
    ? 'ui-icon-btn is-ghost is-sm bot-chat-turn-action'
    : 'bot-chat-turn-action';

  return (
    <div
      className="bot-chat-turn-meta tabular-nums"
      data-find-skip="true"
      style={{
        fontFamily: 'var(--font-sans)',
        fontVariantNumeric: 'tabular-nums',
        ...(shouldReserve ? { minHeight: reservedMinHeight } : undefined),
      }}
    >
      {formattedTime ? (
        <time
          className="tabular-nums"
          dateTime={date.toISOString()}
          title={formattedTime.full}
        >
          {formattedTime.display}
        </time>
      ) : null}
      {durationMs !== undefined && (
        <span className="bot-chat-turn-duration tabular-nums">
          <Clock className="bot-chat-turn-clock" aria-hidden />
          {formatTurnDuration(durationMs, t)}
        </span>
      )}
      {textToCopy && (!showCopyLabel || isCoarse) ? (
        <span role="status" className={copyState === 'error' ? 'bot-chat-copy-status is-error' : 'sr-only'}>
          {copyState === 'idle' ? null : copyLabel}
        </span>
      ) : null}
      {textToCopy ? (
        <button
          type="button"
          className={`${actionClassName} bot-chat-turn-copy`}
          aria-label={copyLabel}
          title={isCoarse ? undefined : copyLabel}
          data-copied={copyState === 'copied' || undefined}
          data-copy-error={copyState === 'error' || undefined}
          onClick={handleCopy}
        >
          {copyIcon}
          {showCopyLabel && !isCoarse ? (
            <LabelStack
              className="bot-chat-turn-copy-label"
              active={copyState === 'error' ? errorShortText : copyLabel}
              labels={[idleCopyText, copiedText, errorShortText]}
            />
          ) : null}
        </button>
      ) : null}
      {onQuoteReply ? (
        <button
          type="button"
          className={actionClassName}
          aria-label={quoteLabel}
          title={isCoarse ? undefined : quoteLabel}
          onClick={onQuoteReply}
        >
          <Quote className="bot-chat-turn-action-icon" aria-hidden />
        </button>
      ) : null}
      {onEdit ? (
        <button
          type="button"
          className={actionClassName}
          aria-label={editLabel}
          title={isCoarse ? undefined : editLabel}
          onClick={onEdit}
        >
          <Pencil className="bot-chat-turn-action-icon" aria-hidden />
        </button>
      ) : null}
      {onMore ? (
        <button
          type="button"
          className={actionClassName}
          aria-label={t('消息操作', 'Message actions')}
          aria-haspopup="dialog"
          onClick={onMore}
        >
          <MoreHorizontal className="bot-chat-turn-action-icon" aria-hidden />
        </button>
      ) : null}
      {onScrollToTop ? (
        <button
          type="button"
          className={actionClassName}
          aria-label={scrollTopLabel}
          title={isCoarse ? undefined : scrollTopLabel}
          onClick={onScrollToTop}
        >
          <ArrowUp className="bot-chat-turn-action-icon" aria-hidden />
        </button>
      ) : null}
    </div>
  );
}
