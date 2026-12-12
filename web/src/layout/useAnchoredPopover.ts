import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import {
  getViewportSafeBounds,
  useTopLayerClose,
  useViewportInsetEffect,
} from '../components/ui/Overlay';

const VIEWPORT_MARGIN = 10;
const POPOVER_GAP = 8;
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface AnchoredPopoverOptions {
  open: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  popoverRef: RefObject<HTMLElement | null>;
  align: 'start' | 'end';
  side: 'top' | 'bottom';
  minHeight: number;
  sideHeightLimit: number | 'viewport';
  onOpenFocus?: () => void;
  onClose: (restoreFocus: boolean) => void;
}

export function useAnchoredPopover({
  open, triggerRef, popoverRef, align, side, minHeight, sideHeightLimit,
  onOpenFocus, onClose,
}: AnchoredPopoverOptions): CSSProperties {
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden' });

  const computePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover || typeof window === 'undefined') return;

    const anchor = trigger.getBoundingClientRect();
    // The entrance animation scales the painted box; anchor the final layout size.
    const width = popover.offsetWidth;
    const height = popover.offsetHeight;
    const bounds = getViewportSafeBounds(VIEWPORT_MARGIN);
    const bottom = window.innerHeight - bounds.bottom;
    const right = window.innerWidth - bounds.right;
    const spaceBelow = bottom - anchor.bottom;
    const spaceAbove = anchor.top - bounds.top;

    let resolvedSide = side;
    if (side === 'top' && height + POPOVER_GAP > spaceAbove && spaceBelow > spaceAbove) {
      resolvedSide = 'bottom';
    } else if (side === 'bottom' && height + POPOVER_GAP > spaceBelow && spaceAbove > spaceBelow) {
      resolvedSide = 'top';
    }

    const viewportHeight = bounds.height - POPOVER_GAP;
    const sideHeight = Math.max(spaceAbove, spaceBelow) - POPOVER_GAP;
    const maxHeight = sideHeightLimit === 'viewport'
      ? Math.min(bounds.height, Math.max(minHeight, viewportHeight))
      : Math.min(bounds.height, sideHeightLimit, Math.max(minHeight, Math.min(viewportHeight, sideHeight)));
    const renderedHeight = Math.min(height, maxHeight);
    const rawTop = resolvedSide === 'bottom'
      ? anchor.bottom + POPOVER_GAP
      : anchor.top - POPOVER_GAP - renderedHeight;
    const rawLeft = align === 'end' ? anchor.right - width : anchor.left;
    const top = Math.max(bounds.top, Math.min(rawTop, bottom - renderedHeight));
    const left = Math.max(bounds.left, Math.min(rawLeft, right - width));

    setStyle({
      position: 'fixed',
      top: `${Math.round(top)}px`,
      left: `${Math.round(left)}px`,
      maxWidth: `${Math.round(bounds.width)}px`,
      maxHeight: `${Math.round(maxHeight)}px`,
      transformOrigin: `${resolvedSide === 'bottom' ? 'top' : 'bottom'} ${align === 'end' ? 'right' : 'left'}`,
      visibility: 'visible',
    });
  }, [triggerRef, popoverRef, align, side, minHeight, sideHeightLimit]);

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    computePosition();
    const frame = requestAnimationFrame(() => {
      computePosition();
      onOpenFocus?.();
    });
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(computePosition) : null;
    if (popoverRef.current) observer?.observe(popoverRef.current);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [open, computePosition, onOpenFocus, popoverRef]);

  useTopLayerClose(open, {
    kind: 'floating',
    getElement: () => popoverRef.current,
    onClose: () => onClose(true),
  });
  useViewportInsetEffect(computePosition, open);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      onClose(false);
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    return () => window.removeEventListener('pointerdown', handlePointerDown, true);
  }, [open, triggerRef, popoverRef, onClose]);

  return style;
}
