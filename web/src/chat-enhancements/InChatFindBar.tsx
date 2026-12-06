import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { registerTopLayer, type TopLayerCloseOptions } from '../components/ui/overlayStack';
import { useText } from '../ui';
import {
  applyFindHighlights,
  clearFindHighlights,
  setActiveFindHighlight,
} from './findHighlight';
import './chat-enhancements.css';

export interface InChatFindMatchState {
  count: number;
  activeIndex: number;
  truncated: boolean;
}

export interface InChatFindBarProps {
  /** Whether the in-chat find bar is currently visible. */
  open: boolean;
  /** Controlled search query string. */
  query: string;
  /** Invoked whenever the user edits or clears the search query. */
  onQueryChange: (next: string) => void;
  /** Invoked when the user closes the find bar (Close button, Escape, or back gesture). */
  onClose: () => void;
  /** Scrollable transcript container ref within which matches are highlighted. */
  containerRef: RefObject<HTMLElement | null>;
  /** Optional version key (e.g. turn count or last message revision) to refresh highlights when content updates. */
  contentVersion?: string | number;
  /** Case-sensitive search toggle (default false). */
  caseSensitive?: boolean;
  /** Optional placeholder text override. */
  placeholder?: string;
  /** Optional extra CSS class name on the bar container. */
  className?: string;
  /** Optional callback receiving updated match count / active match index. */
  onMatchStateChange?: (state: InChatFindMatchState) => void;
}

export interface UseInChatFindShortcutOptions {
  /** Enable Ctrl/Cmd+F interception when true. */
  enabled: boolean;
  /** Callback to open (or focus) the in-chat find bar. */
  onOpen: () => void;
}

/**
 * Intercepts Ctrl+F / Cmd+F while a chat view is active and invokes `onOpen`.
 */
export function useInChatFindShortcut({ enabled, onOpen }: UseInChatFindShortcutOptions): void {
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const isFindCombo =
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'f';
      if (!isFindCombo) return;
      event.preventDefault();
      onOpenRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}

/**
 * Context-preserving in-chat find bar: highlights matches inside `containerRef`
 * with `<mark class="pb-find-hit">` without filtering out surrounding conversation
 * turns, tracks `i / N` match navigation, and auto-expands closed `<details>` or
 * folded containers around the active match.
 */
export function InChatFindBar({
  open,
  query,
  onQueryChange,
  onClose,
  containerRef,
  contentVersion,
  caseSensitive = false,
  placeholder,
  className,
  onMatchStateChange,
}: InChatFindBarProps) {
  const t = useText();
  const barRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const marksRef = useRef<HTMLElement[]>([]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onMatchStateChangeRef = useRef(onMatchStateChange);
  onMatchStateChangeRef.current = onMatchStateChange;

  const [matchState, setMatchState] = useState<InChatFindMatchState>({
    count: 0,
    activeIndex: -1,
    truncated: false,
  });
  const activeIndexRef = useRef(-1);
  activeIndexRef.current = matchState.activeIndex;
  const wasOpenRef = useRef(false);
  const lastAppliedQueryRef = useRef<string | null>(null);

  const topLayerRef = useRef<TopLayerCloseOptions>({
    kind: 'floating',
    getElement: () => barRef.current,
    onClose: () => onCloseRef.current(),
  });
  topLayerRef.current = {
    kind: 'floating',
    getElement: () => barRef.current,
    onClose: () => onCloseRef.current(),
  };

  useEffect(() => {
    if (!open) return;
    return registerTopLayer(topLayerRef);
  }, [open]);

  // Focus & select query when opened.
  useEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [open]);

  const runHighlight = useCallback(
    (rawQuery: string, preserveIndex?: number, scroll = true) => {
      const container = containerRef.current;
      if (!container || !rawQuery.trim()) {
        clearFindHighlights(container);
        marksRef.current = [];
        const emptyState: InChatFindMatchState = { count: 0, activeIndex: -1, truncated: false };
        setMatchState(emptyState);
        onMatchStateChangeRef.current?.(emptyState);
        return;
      }

      const result = applyFindHighlights(container, rawQuery, { caseSensitive });
      marksRef.current = result.marks;

      const nextIndex =
        result.count === 0
          ? -1
          : preserveIndex !== undefined && preserveIndex >= 0 && preserveIndex < result.count
            ? preserveIndex
            : 0;

      if (nextIndex >= 0) {
        setActiveFindHighlight(result.marks, nextIndex, container, { scroll });
      }

      const nextState: InChatFindMatchState = {
        count: result.count,
        activeIndex: nextIndex,
        truncated: result.truncated,
      };
      setMatchState(nextState);
      onMatchStateChangeRef.current?.(nextState);
    },
    [caseSensitive, containerRef],
  );

  // Re-apply highlights when open, query, or transcript content changes; clean up on close/unmount.
  useEffect(() => {
    if (!open) {
      if (!wasOpenRef.current) return;
      wasOpenRef.current = false;
      lastAppliedQueryRef.current = null;
      clearFindHighlights(containerRef.current);
      marksRef.current = [];
      const emptyState: InChatFindMatchState = { count: 0, activeIndex: -1, truncated: false };
      setMatchState(emptyState);
      onMatchStateChangeRef.current?.(emptyState);
      return;
    }

    wasOpenRef.current = true;
    const trimmed = query.trim();
    if (!trimmed) {
      if (lastAppliedQueryRef.current === '') return;
      lastAppliedQueryRef.current = '';
      runHighlight('', undefined, false);
      return;
    }

    const isContentOnlyRefresh = lastAppliedQueryRef.current === trimmed;
    const timer = window.setTimeout(() => {
      lastAppliedQueryRef.current = trimmed;
      runHighlight(
        query,
        isContentOnlyRefresh ? activeIndexRef.current : undefined,
        !isContentOnlyRefresh,
      );
    }, isContentOnlyRefresh ? 120 : 75);

    return () => {
      window.clearTimeout(timer);
    };
  }, [open, query, contentVersion, containerRef, runHighlight]);

  // Reliable cleanup on unmount even if `open` was still true.
  useEffect(() => {
    const containerSnapshot = containerRef;
    return () => {
      clearFindHighlights(containerSnapshot.current);
      marksRef.current = [];
    };
  }, [containerRef]);

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      const container = containerRef.current;
      if (!container || !query.trim()) return;

      let marks = marksRef.current;
      let truncated = matchState.truncated;
      // If React re-rendered and detached prior marks, refresh transparently before navigating.
      if (marks.length === 0 || !marks[0]?.isConnected) {
        const refreshed = applyFindHighlights(container, query, { caseSensitive });
        marks = refreshed.marks;
        truncated = refreshed.truncated;
        marksRef.current = marks;
        if (marks.length === 0) {
          const emptyState: InChatFindMatchState = {
            count: 0,
            activeIndex: -1,
            truncated,
          };
          setMatchState(emptyState);
          onMatchStateChangeRef.current?.(emptyState);
          return;
        }
      }

      const total = marks.length;
      const currentIdx = matchState.activeIndex >= 0 && matchState.activeIndex < total ? matchState.activeIndex : 0;
      const nextIdx = (currentIdx + delta + total) % total;
      setActiveFindHighlight(marks, nextIdx, container, { scroll: true });
      const nextState: InChatFindMatchState = {
        count: total,
        activeIndex: nextIdx,
        truncated,
      };
      setMatchState(nextState);
      onMatchStateChangeRef.current?.(nextState);
    },
    [caseSensitive, containerRef, matchState.activeIndex, matchState.truncated, query],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      stepMatch(event.shiftKey ? -1 : 1);
    }
  };

  if (!open) return null;

  const hasQuery = query.trim().length > 0;
  const hasMatches = matchState.count > 0;
  const countLabel = !hasQuery
    ? ''
    : hasMatches
      ? `${matchState.activeIndex + 1} / ${matchState.count}${matchState.truncated ? '+' : ''}`
      : t('无匹配', '0 / 0');

  const resolvedPlaceholder = placeholder ?? t('在当前对话中查找…', 'Find in conversation…');
  const rootClass = ['pb-find-bar', className ?? ''].filter(Boolean).join(' ');

  return (
    <div
      ref={barRef}
      className={rootClass}
      role="search"
      aria-label={t('对话内查找', 'Find in conversation')}
      data-find-skip="true"
      data-floating-ui="true"
    >
      <div className="pb-find-input-wrap">
        <Search size={14} className="pb-find-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          className="pb-find-input"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={resolvedPlaceholder}
          aria-label={t('查找关键词', 'Search query')}
          spellCheck={false}
          autoComplete="off"
        />
        {hasQuery ? (
          <span
            className={`pb-find-count tabular-nums${!hasMatches ? ' is-empty' : ''}`}
            aria-live="polite"
          >
            {countLabel}
          </span>
        ) : null}
      </div>

      <div className="pb-find-actions">
        <button
          type="button"
          className="pb-find-btn"
          disabled={!hasMatches}
          aria-label={t('上一个匹配', 'Previous match')}
          title={t('上一个 (Shift+Enter)', 'Previous (Shift+Enter)')}
          onClick={() => stepMatch(-1)}
        >
          <ChevronUp size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="pb-find-btn"
          disabled={!hasMatches}
          aria-label={t('下一个匹配', 'Next match')}
          title={t('下一个 (Enter)', 'Next (Enter)')}
          onClick={() => stepMatch(1)}
        >
          <ChevronDown size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="pb-find-btn"
          aria-label={t('关闭查找', 'Close find')}
          title={t('关闭 (Esc)', 'Close (Esc)')}
          onClick={onClose}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
