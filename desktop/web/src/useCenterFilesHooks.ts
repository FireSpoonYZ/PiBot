import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import type {
  CenterFileResolveItem,
  CenterFileUploadProgress,
  CenterFilesTransport,
} from '../../../web/src/center-files';
import {
  registerMainDropZone,
  subscribeDesktopFileUploadProgress,
  subscribeDesktopMainFileDrop,
  unregisterMainDropZone,
  type DesktopMainFileDropEvent,
  type MainDropTarget,
} from './centerFilesApi';

function hasBlockingModal(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '[role="dialog"][aria-modal="true"], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [data-ui-dialog="open"], [data-browser-overlay="true"], [data-shower-overlay]',
    ),
  );
}

/**
 * Register a visible DOM container as an active main-window Tauri drop zone.
 * Automatically tracks resizes, modal overlays, and unregisters cleanly on hide/unmount.
 */
export function useMainDropZone(options: {
  containerRef: RefObject<HTMLElement | null>;
  active: boolean;
  target: MainDropTarget;
  onDropEvent?: (event: DesktopMainFileDropEvent) => void;
}): { dropHover: boolean } {
  const { containerRef, active, target, onDropEvent } = options;
  const ownerId = useId();
  const [dropHover, setDropHover] = useState(false);
  const onDropEventRef = useRef(onDropEvent);
  onDropEventRef.current = onDropEvent;

  useEffect(() => {
    if (!active) {
      setDropHover(false);
      unregisterMainDropZone(ownerId);
      return;
    }

    const syncRect = () => {
      const el = containerRef.current;
      if (!el || !el.isConnected || hasBlockingModal()) {
        unregisterMainDropZone(ownerId);
        return;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) {
        unregisterMainDropZone(ownerId);
        return;
      }
      registerMainDropZone(ownerId, target, [
        { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      ]);
    };

    syncRect();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function' && containerRef.current) {
      ro = new ResizeObserver(syncRect);
      ro.observe(containerRef.current);
    }
    window.addEventListener('resize', syncRect);
    const modalTimer = window.setInterval(syncRect, 500);

    const stopDrop = subscribeDesktopMainFileDrop((ev) => {
      if (ev.target && ev.target !== target) return;
      if (ev.phase === 'enter') {
        if (!hasBlockingModal()) setDropHover(true);
      } else {
        setDropHover(false);
      }
      onDropEventRef.current?.(ev);
    });

    return () => {
      setDropHover(false);
      stopDrop();
      window.clearInterval(modalTimer);
      window.removeEventListener('resize', syncRect);
      ro?.disconnect();
      unregisterMainDropZone(ownerId);
    };
  }, [active, containerRef, ownerId, target]);

  return { dropHover };
}

/**
 * Resolve onscreen Center file IDs on load and re-resolve on `pibot:files-changed`.
 * Preserves existing resolutions on transient offline/auth failures (never fakes `not_found`).
 */
export function useCenterFileResolutions(
  transport: CenterFilesTransport | null | undefined,
  fileIds: readonly string[],
): {
  libraryId: string | null;
  resolvedMap: Record<string, CenterFileResolveItem>;
  refresh: () => void;
} {
  const [libraryId, setLibraryId] = useState<string | null>(null);
  const [resolvedMap, setResolvedMap] = useState<Record<string, CenterFileResolveItem>>({});
  const [refreshTick, setRefreshTick] = useState(0);
  const libraryIdRef = useRef<string | null>(null);
  const resolvedRef = useRef(resolvedMap);
  resolvedRef.current = resolvedMap;
  const lastRefreshTickRef = useRef(0);

  const sortedKey = Array.from(new Set(fileIds.filter(Boolean))).sort().join(',');

  const refresh = useCallback(() => {
    setRefreshTick((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!transport) {
      libraryIdRef.current = null;
      resolvedRef.current = {};
      setLibraryId(null);
      setResolvedMap({});
      return;
    }
    if (!transport.subscribeInvalidation) return;
    return transport.subscribeInvalidation(() => {
      setRefreshTick((n) => n + 1);
    });
  }, [transport]);

  useEffect(() => {
    if (!transport || !sortedKey) return;
    const allIds = sortedKey.split(',').filter(Boolean);
    if (allIds.length === 0) return;

    const forceReverify = refreshTick !== lastRefreshTickRef.current;
    lastRefreshTickRef.current = refreshTick;
    const toFetch = forceReverify
      ? allIds
      : allIds.filter((id) => !(id in resolvedRef.current));
    if (toFetch.length === 0) return;

    let cancelled = false;
    void transport
      .resolve(toFetch)
      .then((res) => {
        if (cancelled) return;
        const nextLibraryId =
          typeof res.libraryId === 'string' && res.libraryId.length > 0 ? res.libraryId : null;
        const libraryChanged = Boolean(
          nextLibraryId && libraryIdRef.current && nextLibraryId !== libraryIdRef.current,
        );
        if (nextLibraryId) {
          libraryIdRef.current = nextLibraryId;
          setLibraryId(nextLibraryId);
        }
        if (libraryChanged || (Array.isArray(res.items) && res.items.length > 0)) {
          setResolvedMap((prev) => {
            const next = libraryChanged ? {} : { ...prev };
            if (Array.isArray(res.items)) {
              for (const item of res.items) {
                next[item.fileId] = item;
              }
            }
            resolvedRef.current = next;
            return next;
          });
        }
        if (libraryChanged && toFetch.length < allIds.length) {
          setRefreshTick((n) => n + 1);
        }
      })
      .catch(() => {
        // Offline / 401 / transient error: keep prior resolved entries intact, never fake deleted.
      });

    return () => {
      cancelled = true;
    };
  }, [transport, sortedKey, refreshTick]);

  return { libraryId, resolvedMap, refresh };
}

/**
 * Track external upload progress items (for UploadProgressStrip outside FileMentionEditor).
 * Automatically listens to `pibot:files-upload-progress` while `active` is true.
 */
export function useUploadProgressStripState(active: boolean): {
  items: CenterFileUploadProgress[];
  upsert: (progress: CenterFileUploadProgress) => void;
  dismiss: (taskId: string) => void;
} {
  const [items, setItems] = useState<CenterFileUploadProgress[]>([]);
  const timersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const clearTimer = useCallback((taskId: string) => {
    const t = timersRef.current.get(taskId);
    if (t !== undefined) {
      clearTimeout(t);
      timersRef.current.delete(taskId);
    }
  }, []);

  const dismiss = useCallback(
    (taskId: string) => {
      clearTimer(taskId);
      setItems((prev) => prev.filter((item) => item.taskId !== taskId));
    },
    [clearTimer],
  );

  const upsert = useCallback(
    (progress: CenterFileUploadProgress) => {
      setItems((prev) => {
        const idx = prev.findIndex((item) => item.taskId === progress.taskId);
        if (idx === -1) return [...prev, progress];
        const next = [...prev];
        next[idx] = progress;
        return next;
      });
      if (progress.status === 'done' || progress.status === 'cancelled') {
        clearTimer(progress.taskId);
        const timer = setTimeout(() => {
          timersRef.current.delete(progress.taskId);
          setItems((prev) => prev.filter((item) => item.taskId !== progress.taskId));
        }, 2500);
        timersRef.current.set(progress.taskId, timer);
      } else {
        clearTimer(progress.taskId);
      }
    },
    [clearTimer],
  );

  useEffect(() => {
    if (!active) return;
    return subscribeDesktopFileUploadProgress(upsert);
  }, [active, upsert]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  return { items, upsert, dismiss };
}
