import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useText } from '../ui';
import './chat-enhancements.css';

export const DEFAULT_COLLAPSE_MAX_CHARS = 420;
export const DEFAULT_COLLAPSE_MAX_LINES = 8;
const DEFAULT_COLLAPSED_MAX_HEIGHT = 176;
const REVEAL_MATCH_EVENT = 'pibot:reveal-match';

/**
 * Return true when user message text exceeds the character or newline threshold
 * and should be wrapped in a collapsible preview with a fade mask.
 */
export function shouldCollapseUserText(
  text: string,
  maxChars = DEFAULT_COLLAPSE_MAX_CHARS,
  maxLines = DEFAULT_COLLAPSE_MAX_LINES,
): boolean {
  if (!text) return false;
  if (text.length > maxChars) return true;
  let lineCount = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lineCount += 1;
      if (lineCount > maxLines) return true;
    }
  }
  return false;
}

export interface CollapsibleUserBubbleProps {
  /** Raw user message text used for length/line-count threshold evaluation. */
  text: string;
  /** Rendered message body (e.g. Markdown or InlineFileBody). */
  children: ReactNode;
  /** Collapse when character count exceeds this threshold (default 420). */
  maxChars?: number;
  /** Collapse when line count exceeds this threshold (default 8). */
  maxLines?: number;
  /** Maximum height in px while collapsed (default 176). */
  collapsedMaxHeight?: number;
  /** Force expanded externally (e.g. active search match). */
  forceExpand?: boolean;
  /** Optional extra CSS class name applied to the wrapper when collapsible. */
  className?: string;
}

/**
 * Wraps long user messages with a smooth bottom fade mask and an expand/collapse toggle.
 * Short messages render directly with zero extra wrapper DOM or visual chrome.
 */
export function CollapsibleUserBubble({
  text,
  children,
  maxChars = DEFAULT_COLLAPSE_MAX_CHARS,
  maxLines = DEFAULT_COLLAPSE_MAX_LINES,
  collapsedMaxHeight = DEFAULT_COLLAPSED_MAX_HEIGHT,
  forceExpand = false,
  className,
}: CollapsibleUserBubbleProps) {
  const t = useText();
  const contentId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);

  const collapsible = shouldCollapseUserText(text, maxChars, maxLines);
  const expanded = userExpanded ?? Boolean(forceExpand);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || !collapsible) return;
    const onRevealMatch = () => {
      setUserExpanded(true);
    };
    el.addEventListener(REVEAL_MATCH_EVENT, onRevealMatch);
    return () => {
      el.removeEventListener(REVEAL_MATCH_EVENT, onRevealMatch);
    };
  }, [collapsible]);

  if (!collapsible) {
    return <>{children}</>;
  }

  const rootClass = [
    'pb-collapsible-bubble',
    expanded ? 'is-expanded' : 'is-collapsed',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={rootRef}
      className={rootClass}
      data-collapsible-bubble="true"
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div
        id={contentId}
        className={`pb-collapsible-bubble-body${expanded ? ' is-expanded' : ' is-collapsed'}`}
        style={expanded ? undefined : { maxHeight: collapsedMaxHeight }}
        onFocusCapture={event => {
          if (!expanded && event.target.matches(':focus-visible')) setUserExpanded(true);
        }}
      >
        {children}
      </div>
      <div className="pb-collapsible-bubble-bar" data-find-skip="true">
        <button
          type="button"
          className="pb-collapse-toggle"
          aria-expanded={expanded}
          aria-controls={contentId}
          data-find-skip="true"
          onClick={() => setUserExpanded(!expanded)}
        >
          <span>{expanded ? t('收起', 'Show less') : t('展开全文', 'Show more')}</span>
          {expanded ? (
            <ChevronUp size={13} aria-hidden="true" />
          ) : (
            <ChevronDown size={13} aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );
}
