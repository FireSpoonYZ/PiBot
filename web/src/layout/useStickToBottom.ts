import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

// scrollTop can be fractional while scrollHeight and clientHeight are rounded.
export const DEFAULT_STICK_THRESHOLD_PX = 2;

const SMOOTH_PROGRAMMATIC_GUARD_MS = 600;

export interface UseStickToBottomOptions {
  thresholdPx?: number;
  enabled?: boolean;
  initialStuck?: boolean;
  onStickChange?: (stuck: boolean) => void;
}

export interface ScrollToBottomOptions {
  behavior?: ScrollBehavior;
  forceStick?: boolean;
}

export interface UseStickToBottomResult {
  isStuckRef: RefObject<boolean>;
  isStuck: boolean;
  scrollToBottom: (options?: ScrollToBottomOptions | ScrollBehavior) => void;
  setStuck: (stuck: boolean) => void;
  handleScroll: () => void;
}

export function isScrollNearBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  thresholdPx = DEFAULT_STICK_THRESHOLD_PX,
): boolean {
  if (clientHeight <= 0) return true;
  const distance = Math.max(0, scrollHeight - scrollTop - clientHeight);
  return distance <= thresholdPx;
}

function readBottom(el: HTMLElement, content?: HTMLElement | null) {
  const { scrollHeight, clientHeight } = el;
  return {
    top: Math.max(0, scrollHeight - clientHeight),
    width: (content ?? el).clientWidth,
    clientHeight,
    scrollHeight,
  };
}

/** Observe both viewport and content so keyboard, composer and message growth pin before paint. */
export function useStickToBottom(
  scrollRef: RefObject<HTMLElement | null>,
  contentRef?: RefObject<HTMLElement | null>,
  options: UseStickToBottomOptions = {},
): UseStickToBottomResult {
  const {
    thresholdPx = DEFAULT_STICK_THRESHOLD_PX,
    enabled = true,
    initialStuck = true,
    onStickChange,
  } = options;

  const isStuckRef = useRef<boolean>(initialStuck);
  const [isStuck, setIsStuckState] = useState<boolean>(initialStuck);

  const enabledRef = useRef<boolean>(enabled);
  enabledRef.current = enabled;

  const thresholdRef = useRef<number>(thresholdPx);
  thresholdRef.current = thresholdPx;

  const onStickChangeRef = useRef<((stuck: boolean) => void) | undefined>(onStickChange);
  onStickChangeRef.current = onStickChange;

  const pinnedRef = useRef<ReturnType<typeof readBottom> | null>(null);
  const smoothRef = useRef<{ lastTop: number; expiresAt: number } | null>(null);

  const setStuck = useCallback((next: boolean) => {
    if (!next) {
      pinnedRef.current = null;
      smoothRef.current = null;
    }
    if (isStuckRef.current === next) return;
    isStuckRef.current = next;
    setIsStuckState(next);
    onStickChangeRef.current?.(next);
  }, []);

  const pinToBottom = useCallback((
    scrollEl: HTMLElement,
    bottom: ReturnType<typeof readBottom>,
    behavior: ScrollBehavior,
  ) => {
    pinnedRef.current = bottom;
    if (behavior === 'smooth' && typeof scrollEl.scrollTo === 'function' &&
        !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      smoothRef.current = {
        lastTop: scrollEl.scrollTop,
        expiresAt: Date.now() + SMOOTH_PROGRAMMATIC_GUARD_MS,
      };
      scrollEl.scrollTo({ top: bottom.scrollHeight, behavior: 'smooth' });
    } else {
      smoothRef.current = null;
      scrollEl.scrollTop = bottom.scrollHeight;
    }
  }, []);

  const scrollToBottom = useCallback(
    (arg?: ScrollToBottomOptions | ScrollBehavior) => {
      const opts: ScrollToBottomOptions =
        typeof arg === 'string' ? { behavior: arg } : (arg ?? {});
      if (opts.forceStick ?? true) setStuck(true);
      const scrollEl = scrollRef.current;
      if (!scrollEl) return;
      const bottom = readBottom(scrollEl, contentRef?.current);
      if (bottom.clientHeight <= 0) return;
      pinToBottom(scrollEl, bottom, opts.behavior ?? 'auto');
    },
    [contentRef, pinToBottom, scrollRef, setStuck],
  );

  const syncPosition = useCallback((resized: boolean) => {
    if (!enabledRef.current || (resized && !isStuckRef.current)) return;
    const el = scrollRef.current;
    if (!el) return;
    const bottom = readBottom(el, contentRef?.current);
    if (bottom.clientHeight <= 0) return;

    const scrollTop = el.scrollTop;
    const threshold = thresholdRef.current;
    if (isScrollNearBottom(bottom.scrollHeight, scrollTop, bottom.clientHeight, threshold)) {
      pinnedRef.current = bottom;
      smoothRef.current = null;
      setStuck(true);
      return;
    }

    // A queued scroll may arrive after growth, or a resize before the user's scroll event.
    // Compare with the last bottom, not the new one, to distinguish the two.
    const pinned = pinnedRef.current;
    const smooth = smoothRef.current;
    if (smooth && Date.now() <= smooth.expiresAt) {
      if (scrollTop < smooth.lastTop - threshold) {
        setStuck(false);
        return;
      }
      smooth.lastTop = Math.max(smooth.lastTop, scrollTop);
      if (!resized || bottom.top === pinned?.top) return;
    } else if (pinned && scrollTop < pinned.top - threshold) {
      // A wider layout or taller viewport can clamp scrollTop before same-frame growth hides the shrink.
      const expanded = bottom.width > pinned.width || bottom.clientHeight > pinned.clientHeight;
      if (bottom.top < pinned.top - threshold || (isStuckRef.current && expanded)) {
        pinToBottom(el, bottom, 'auto');
      } else {
        setStuck(false);
      }
      return;
    }

    if (resized) {
      pinToBottom(el, bottom, 'auto');
    } else if (pinned === null) {
      setStuck(false);
    }
  }, [contentRef, pinToBottom, scrollRef, setStuck]);

  const handleScroll = useCallback(() => syncPosition(false), [syncPosition]);

  const observerStateRef = useRef<{
    observer: ResizeObserver | null;
    scrollEl: HTMLElement | null;
    contentEl: HTMLElement | null;
  }>({
    observer: null,
    scrollEl: null,
    contentEl: null,
  });

  const teardownObserver = useCallback(() => {
    const state = observerStateRef.current;
    state.observer?.disconnect();
    state.observer = null;
    state.scrollEl = null;
    state.contentEl = null;
    pinnedRef.current = null;
    smoothRef.current = null;
  }, []);

  // Reconcile after every commit for late-mounting or swapped refs.
  useIsomorphicLayoutEffect(() => {
    const scrollEl = enabled ? scrollRef.current : null;
    const contentEl = enabled ? (contentRef?.current ?? null) : null;
    const state = observerStateRef.current;
    if (state.scrollEl !== scrollEl || state.contentEl !== contentEl) {
      teardownObserver();
      state.scrollEl = scrollEl;
      state.contentEl = contentEl;
    }
    if (!scrollEl || state.observer) return;
    if (typeof ResizeObserver === 'undefined') {
      // Older WebViews: check after commits, but only write when the bottom moved.
      syncPosition(true);
      return;
    }

    const observer = new ResizeObserver(() => syncPosition(true));
    observer.observe(scrollEl);
    if (contentEl && contentEl !== scrollEl) observer.observe(contentEl);
    state.observer = observer;
  });

  useIsomorphicLayoutEffect(() => teardownObserver, [teardownObserver]);

  return {
    isStuckRef,
    isStuck,
    scrollToBottom,
    setStuck,
    handleScroll,
  };
}
