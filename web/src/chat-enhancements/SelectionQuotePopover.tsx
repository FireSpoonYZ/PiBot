import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Quote } from 'lucide-react';
import { useText } from '../ui';
import { useCoarsePointer } from '../useCoarsePointer';
import './chat-enhancements.css';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const SKIP_SELECTION_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [data-no-quote="true"], .pb-quote-popover, .pb-find-bar, .pb-user-rail';

export interface SelectionQuotePayload {
  turnId: string;
  text: string;
}

export interface SelectionQuotePopoverProps {
  /** Transcript container ref within which `[data-quotable-turn]` text selections are observed. */
  containerRef: RefObject<HTMLElement | null>;
  /** Called when the user clicks the floating quote button. */
  onQuote: (payload: SelectionQuotePayload) => void;
  /** Disable the popover (e.g. read-only or archived conversations). */
  disabled?: boolean;
  /** Minimum selected character count required to reveal the popover (default 2). */
  minLength?: number;
  /** Maximum characters passed to `onQuote` (default 2000). */
  maxLength?: number;
}

interface ActiveQuoteSelection {
  turnEl: HTMLElement;
  text: string;
  anchorTop: number;
  anchorBottom: number;
  anchorCenterX: number;
}

function nodeToElement(node: Node | null): Element | null {
  if (!node) return null;
  if (typeof Element !== 'undefined' && node instanceof Element) return node;
  return node.parentElement;
}

function findQuotableTurn(node: Node | null, container: HTMLElement): HTMLElement | null {
  const el = nodeToElement(node);
  if (!el || !container.contains(el)) return null;
  if (el.closest(SKIP_SELECTION_SELECTOR)) return null;
  const turnEl = el.closest<HTMLElement>('[data-quotable-turn]');
  if (!turnEl || !container.contains(turnEl)) return null;
  return turnEl;
}

function resolveTurnId(turnEl: HTMLElement): string {
  const attr = turnEl.getAttribute('data-quotable-turn')?.trim() ?? '';
  if (attr && attr !== 'true' && attr !== '1') return attr;
  const ownTurnId = turnEl.getAttribute('data-turn-id')?.trim();
  if (ownTurnId) return ownTurnId;
  return turnEl.closest<HTMLElement>('[data-turn-id]')?.getAttribute('data-turn-id')?.trim() ?? '';
}

function getSelectionRect(range: Range): DOMRect | null {
  const rect = range.getBoundingClientRect();
  if (rect.width > 0 || rect.height > 0) return rect;
  const rects = range.getClientRects();
  return rects.length > 0 ? rects[0] : null;
}

/**
 * Floating "Quote in reply" popover triggered by non-collapsed fine-pointer text
 * selections inside `[data-quotable-turn]` within `containerRef`.
 */
export function SelectionQuotePopover({
  containerRef,
  onQuote,
  disabled = false,
  minLength = 2,
  maxLength = 2000,
}: SelectionQuotePopoverProps) {
  const t = useText();
  const isCoarse = useCoarsePointer();
  const active = !disabled && !isCoarse;

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const mouseDownRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const onQuoteRef = useRef(onQuote);
  onQuoteRef.current = onQuote;

  const [selection, setSelection] = useState<ActiveQuoteSelection | null>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; placement: 'top' | 'bottom' } | null>(null);

  const dismiss = useCallback(() => {
    setSelection(null);
    setCoords(null);
  }, []);

  const evaluateSelection = useCallback(() => {
    if (!active || typeof window === 'undefined' || typeof document === 'undefined') {
      dismiss();
      return;
    }
    const container = containerRef.current;
    if (!container) {
      dismiss();
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      dismiss();
      return;
    }
    const text = sel.toString().trim();
    if (text.length < minLength) {
      dismiss();
      return;
    }

    let range: Range;
    try {
      range = sel.getRangeAt(0);
    } catch {
      dismiss();
      return;
    }

    const startTurn = findQuotableTurn(range.startContainer, container);
    const endTurn = findQuotableTurn(range.endContainer, container);

    // Reject selections outside quotable turns or spanning two distinct turns.
    if (!startTurn && !endTurn) {
      dismiss();
      return;
    }
    if (startTurn && endTurn && startTurn !== endTurn) {
      dismiss();
      return;
    }
    const turnEl = startTurn ?? endTurn;
    if (!turnEl) {
      dismiss();
      return;
    }

    const rect = getSelectionRect(range);
    if (!rect) {
      dismiss();
      return;
    }

    const containerRect = container.getBoundingClientRect();
    if (rect.bottom < containerRect.top || rect.top > containerRect.bottom) {
      dismiss();
      return;
    }

    setSelection({
      turnEl,
      text,
      anchorTop: rect.top,
      anchorBottom: rect.bottom,
      anchorCenterX: rect.left + rect.width / 2,
    });
  }, [active, containerRef, dismiss, minLength]);

  const scheduleEvaluate = useCallback(() => {
    if (typeof window === 'undefined') return;
    if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      evaluateSelection();
    });
  }, [evaluateSelection]);

  useEffect(() => {
    if (!active || typeof window === 'undefined' || typeof document === 'undefined') {
      dismiss();
      return;
    }

    const onMouseDown = (event: MouseEvent) => {
      mouseDownRef.current = true;
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) {
        return;
      }
      dismiss();
    };

    const onMouseUp = (event: MouseEvent) => {
      mouseDownRef.current = false;
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) {
        return;
      }
      scheduleEvaluate();
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        dismiss();
        return;
      }
      if (event.shiftKey || event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        scheduleEvaluate();
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        dismiss();
      }
    };

    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.toString().trim().length < minLength) {
        dismiss();
        return;
      }
      if (!mouseDownRef.current) {
        scheduleEvaluate();
      }
    };

    const onScrollOrResize = (event?: Event) => {
      const target = event?.target as Node | null | undefined;
      if (target && popoverRef.current?.contains(target)) return;
      dismiss();
    };

    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('keyup', onKeyUp, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('scroll', onScrollOrResize, { capture: true, passive: true });
    window.addEventListener('resize', onScrollOrResize, { passive: true });

    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('mouseup', onMouseUp, true);
      document.removeEventListener('keyup', onKeyUp, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [active, dismiss, minLength, scheduleEvaluate]);

  useIsomorphicLayoutEffect(() => {
    if (!selection || typeof window === 'undefined') {
      setCoords(null);
      return;
    }
    const el = popoverRef.current;
    const popW = el ? el.offsetWidth : 148;
    const popH = el ? el.offsetHeight : 34;
    const gap = 8;
    const pad = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const preferredLeft = selection.anchorCenterX - popW / 2;
    const maxLeft = Math.max(pad, vw - popW - pad);
    const left = Math.min(Math.max(preferredLeft, pad), maxLeft);

    const canPlaceAbove = selection.anchorTop - popH - gap >= pad;
    let top: number;
    let placement: 'top' | 'bottom';
    if (canPlaceAbove) {
      top = selection.anchorTop - popH - gap;
      placement = 'top';
    } else {
      const maxTop = Math.max(pad, vh - popH - pad);
      top = Math.min(selection.anchorBottom + gap, maxTop);
      placement = 'bottom';
    }

    setCoords({
      top: Math.round(top),
      left: Math.round(left),
      placement,
    });
  }, [selection]);

  if (!active || !selection || typeof document === 'undefined') {
    return null;
  }

  const handleClick = () => {
    const trimmed =
      selection.text.length > maxLength
        ? `${selection.text.slice(0, Math.max(1, maxLength - 1))}…`
        : selection.text;
    // The same reply can acquire a persisted ID while its selection stays open.
    if (containerRef.current?.contains(selection.turnEl)) {
      onQuoteRef.current({ turnId: resolveTurnId(selection.turnEl), text: trimmed });
    }
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // Ignore selection clear errors in restricted WebViews.
    }
    dismiss();
  };

  const label = t('引用到输入框', 'Quote in reply');

  return createPortal(
    <div
      ref={popoverRef}
      className={`pb-quote-popover${coords ? ` is-placed is-${coords.placement}` : ''}`}
      role="toolbar"
      aria-label={label}
      data-floating-ui="true"
      data-find-skip="true"
      style={
        coords
          ? { top: coords.top, left: coords.left }
          : { top: -9999, left: -9999, visibility: 'hidden' }
      }
    >
      <button
        type="button"
        className="pb-quote-popover-btn"
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleClick}
      >
        <Quote size={13} aria-hidden="true" />
        <span>{label}</span>
      </button>
    </div>,
    document.body,
  );
}
