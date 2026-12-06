import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { Search, X } from 'lucide-react';
import { useText } from '../ui';
import { useCoarsePointer } from '../useCoarsePointer';
import './chat-enhancements.css';

const DESKTOP_RAIL_MEDIA_QUERY = '(min-width: 760px)';
const LANDED_CLASS = 'pb-turn-landed';
const LANDED_DURATION_MS = 1_400;
const MAX_VISIBLE_TICKS = 36;

const landedTimers = new WeakMap<HTMLElement, number>();

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function findTurnElement(container: HTMLElement | null, turnId: string): HTMLElement | null {
  if (!container || !turnId) return null;
  const escaped = escapeAttrValue(turnId);
  return container.querySelector<HTMLElement>(`[data-turn-id="${escaped}"]`);
}

function flashLandedHighlight(target: HTMLElement): void {
  if (typeof window === 'undefined') return;
  const prevTimer = landedTimers.get(target);
  if (prevTimer !== undefined) {
    window.clearTimeout(prevTimer);
  }
  target.classList.remove(LANDED_CLASS);
  // Trigger reflow so consecutive jumps to the same turn replay the highlight cleanly.
  void target.offsetWidth;
  target.classList.add(LANDED_CLASS);
  const nextTimer = window.setTimeout(() => {
    target.classList.remove(LANDED_CLASS);
    landedTimers.delete(target);
  }, LANDED_DURATION_MS);
  landedTimers.set(target, nextTimer);
}

/**
 * Scroll a transcript turn (`[data-turn-id="<turnId>"]`) into center view and
 * apply a brief landed highlight pulse.
 */
export function jumpToTurnElement(container: HTMLElement | null, turnId: string): boolean {
  const target = findTurnElement(container, turnId);
  if (!target) return false;
  const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';
  const containerHeight = container?.clientHeight ?? 0;
  const block: ScrollLogicalPosition =
    containerHeight > 0 && target.offsetHeight > containerHeight * 0.72 ? 'start' : 'center';
  target.scrollIntoView({ behavior, block, inline: 'nearest' });
  flashLandedHighlight(target);
  return true;
}

/**
 * Smoothly scroll to the top edge of a transcript turn (`[data-turn-id="<turnId>"]`).
 */
export function scrollTurnToTop(container: HTMLElement | null, turnId: string): boolean {
  const target = findTurnElement(container, turnId);
  if (!target) return false;
  const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';
  target.scrollIntoView({ behavior, block: 'start', inline: 'nearest' });
  return true;
}

function useWideDesktopViewport(): boolean {
  const [wide, setWide] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(DESKTOP_RAIL_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(DESKTOP_RAIL_MEDIA_QUERY);
    setWide(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setWide(event.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return wide;
}

function compactRailPreview(raw: string, maxLen = 92): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function formatShortClock(timestamp?: number): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return '';
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export interface UserMessageRailItem {
  /** Stable turn identifier matching `[data-turn-id]` in the transcript DOM. */
  id: string;
  /** Plain user prompt text used for preview and quick filtering. */
  text: string;
  /** Optional message timestamp in ms. */
  timestamp?: number;
}

export interface UserMessageRailProps {
  /** Ordered list of user messages in the active conversation. */
  items: readonly UserMessageRailItem[];
  /** Scrollable transcript container ref holding `[data-turn-id]` nodes. */
  containerRef: RefObject<HTMLElement | null>;
  /** Optional custom jump handler (defaults to `jumpToTurnElement`). */
  onJumpToTurn?: (turnId: string) => void;
  /** Minimum number of user messages before rendering the rail (default 2). */
  minItems?: number;
  /** Extra CSS class name on the rail root. */
  className?: string;
}

/**
 * Desktop-only slim right-edge minimap rail for user turns.
 * Hover or keyboard focus reveals a filterable index panel with click-to-jump and
 * landed highlight feedback. Automatically hidden on coarse pointer or < 760px viewports.
 */
export function UserMessageRail({
  items,
  containerRef,
  onJumpToTurn,
  minItems = 2,
  className,
}: UserMessageRailProps) {
  const t = useText();
  const isCoarse = useCoarsePointer();
  const isWide = useWideDesktopViewport();
  const visible = !isCoarse && isWide && items.length >= minItems;

  const railRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);

  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);

  const panelOpen = hovered || focused || filterQuery.trim().length > 0;

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearCloseTimer();
      if (scrollRafRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [clearCloseTimer]);

  // Track the user turn nearest to the upper viewport band while scrolling.
  useEffect(() => {
    if (!visible) return;
    const container = containerRef.current;
    if (!container || typeof window === 'undefined') return;

    const itemIds = new Set(items.map((item) => item.id));

    const updateActive = () => {
      const containerRect = container.getBoundingClientRect();
      const targetY = containerRect.top + containerRect.height * 0.34;
      let bestId: string | null = null;
      let bestDist = Infinity;

      const nodes = container.querySelectorAll<HTMLElement>('[data-turn-id]');
      for (const node of nodes) {
        const id = node.getAttribute('data-turn-id');
        if (!id || !itemIds.has(id)) continue;
        const rect = node.getBoundingClientRect();
        const midY = rect.top + Math.min(rect.height, 120) * 0.5;
        const dist = Math.abs(midY - targetY);
        if (dist < bestDist) {
          bestDist = dist;
          bestId = id;
        }
      }
      if (bestId !== null) {
        setActiveTurnId(bestId);
      }
    };

    updateActive();

    const onScroll = () => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        updateActive();
      });
    };

    container.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', onScroll);
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [visible, containerRef, items]);

  const indexedItems = useMemo(
    () =>
      items.map((item, idx) => ({
        ...item,
        ordinal: idx + 1,
        preview: compactRailPreview(item.text),
      })),
    [items],
  );

  const filteredItems = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    if (!q) return indexedItems;
    return indexedItems.filter(
      (item) =>
        item.text.toLowerCase().includes(q) ||
        String(item.ordinal) === q,
    );
  }, [indexedItems, filterQuery]);

  // Sample ticks smoothly if conversation has dozens of user turns so the strip never overflows.
  const tickItems = useMemo(() => {
    if (indexedItems.length <= MAX_VISIBLE_TICKS) return indexedItems;
    const sampled: typeof indexedItems = [];
    const step = (indexedItems.length - 1) / (MAX_VISIBLE_TICKS - 1);
    for (let i = 0; i < MAX_VISIBLE_TICKS; i += 1) {
      sampled.push(indexedItems[Math.round(i * step)]);
    }
    return sampled;
  }, [indexedItems]);

  const handleJump = useCallback(
    (turnId: string) => {
      setActiveTurnId(turnId);
      if (onJumpToTurn) {
        onJumpToTurn(turnId);
      } else {
        jumpToTurnElement(containerRef.current, turnId);
      }
    },
    [containerRef, onJumpToTurn],
  );

  const handleMouseEnter = () => {
    clearCloseTimer();
    setHovered(true);
  };

  const handleMouseLeave = () => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setHovered(false);
    }, 180);
  };

  const handleFocus = () => {
    clearCloseTimer();
    setFocused(true);
  };

  const handleBlur = (event: FocusEvent<HTMLElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && railRef.current?.contains(nextTarget)) return;
    setFocused(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      setFilterQuery('');
      setHovered(false);
      setFocused(false);
      if (document.activeElement instanceof HTMLElement && railRef.current?.contains(document.activeElement)) {
        document.activeElement.blur();
      }
    }
  };

  if (!visible) return null;

  const railLabel = t('我的提问导航', 'My messages navigator');
  const rootClass = ['pb-user-rail', panelOpen ? 'is-open' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <aside
      ref={railRef}
      className={rootClass}
      aria-label={railLabel}
      data-find-skip="true"
      data-floating-ui="true"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
    >
      <div className="pb-user-rail-ticks" role="group" aria-label={t('提问刻度', 'Question markers')}>
        {tickItems.map((item) => {
          const isActive = item.id === activeTurnId;
          const fallbackPreview = item.preview || t('（图片或附件消息）', '(Image or attachment)');
          return (
            <button
              key={item.id}
              type="button"
              className={`pb-user-rail-tick${isActive ? ' is-active' : ''}`}
              aria-current={isActive ? 'location' : undefined}
              aria-label={`#${item.ordinal} ${fallbackPreview}`}
              title={`#${item.ordinal} ${fallbackPreview}`}
              onClick={() => handleJump(item.id)}
            >
              <span className="pb-user-rail-tick-bar" aria-hidden="true" />
            </button>
          );
        })}
      </div>

      {panelOpen ? (
        <div className="pb-user-rail-panel" role="region" aria-label={t('提问目录', 'Questions index')}>
          <div className="pb-user-rail-panel-head">
            <span className="pb-user-rail-panel-title">{t('我的提问', 'My messages')}</span>
            <span className="pb-user-rail-panel-count tabular-nums">
              {filterQuery.trim() ? `${filteredItems.length} / ${items.length}` : items.length}
            </span>
          </div>

          <div className="pb-user-rail-search">
            <Search size={13} className="pb-user-rail-search-icon" aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder={t('筛选我的提问…', 'Filter my messages…')}
              aria-label={t('筛选我的提问', 'Filter my messages')}
            />
            {filterQuery ? (
              <button
                type="button"
                className="pb-user-rail-search-clear"
                aria-label={t('清空筛选', 'Clear filter')}
                onClick={() => {
                  setFilterQuery('');
                  inputRef.current?.focus();
                }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <div className="pb-user-rail-list" role="listbox" aria-label={t('提问列表', 'Messages list')}>
            {filteredItems.length === 0 ? (
              <div className="pb-user-rail-empty">{t('没有匹配的提问', 'No matching messages')}</div>
            ) : (
              filteredItems.map((item) => {
                const isActive = item.id === activeTurnId;
                const clock = formatShortClock(item.timestamp);
                const label = item.preview || t('（图片或附件消息）', '(Image or attachment)');
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className={`pb-user-rail-item${isActive ? ' is-active' : ''}`}
                    onClick={() => handleJump(item.id)}
                  >
                    <span className="pb-user-rail-item-head">
                      <span className="pb-user-rail-item-idx tabular-nums">#{item.ordinal}</span>
                      {clock ? (
                        <span className="pb-user-rail-item-time tabular-nums">{clock}</span>
                      ) : null}
                    </span>
                    <span className="pb-user-rail-item-text">{label}</span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </aside>
  );
}
