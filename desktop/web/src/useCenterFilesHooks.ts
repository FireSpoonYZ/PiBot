import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { isTauri } from '@tauri-apps/api/core';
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
    if (!active || !isTauri()) {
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

function hasDraggedFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt) return false;
  return Array.from(dt.types ?? []).includes('Files');
}

function extractDroppedFiles(dt: DataTransfer | null | undefined): { files: File[]; skipped: string[] } {
  if (!dt) return { files: [], skipped: [] };
  const files: File[] = [];
  const skipped: string[] = [];
  const items = dt.items ? Array.from(dt.items) : [];
  if (items.length > 0) {
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry = (
        item as DataTransferItem & {
          webkitGetAsEntry?: () => { isDirectory?: boolean; name?: string } | null;
        }
      ).webkitGetAsEntry?.();
      if (entry?.isDirectory) {
        if (entry.name) skipped.push(entry.name);
        continue;
      }
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length > 0 || skipped.length > 0) {
      return { files, skipped };
    }
  }
  return { files: Array.from(dt.files ?? []), skipped: [] };
}

/**
 * Browser-native HTML5 drag-and-drop zone for web chat mode.
 * Uses DOM drag events only (zero Tauri IPC/listeners/polling) and keeps a
 * bubble-phase window guard while active so unhandled file drops never navigate away.
 */
export function useWebFileDropZone(options: {
  container: HTMLElement | null;
  active: boolean;
  preventWindowNavigation?: boolean;
  onDropFiles?: (files: File[], skipped: string[]) => void;
}): { dropHover: boolean } {
  const { container, active, preventWindowNavigation = false, onDropFiles } = options;
  const [dropHover, setDropHover] = useState(false);
  const onDropFilesRef = useRef(onDropFiles);
  onDropFilesRef.current = onDropFiles;

  useEffect(() => {
    if (!preventWindowNavigation || typeof window === 'undefined') return;
    const onWindowDragOver = (event: DragEvent) => {
      if (event.defaultPrevented || !hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
    };
    const onWindowDrop = (event: DragEvent) => {
      if (event.defaultPrevented || !hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
    };
    window.addEventListener('dragover', onWindowDragOver);
    window.addEventListener('drop', onWindowDrop);
    return () => {
      window.removeEventListener('dragover', onWindowDragOver);
      window.removeEventListener('drop', onWindowDrop);
    };
  }, [preventWindowNavigation]);

  useEffect(() => {
    if (!active || !container || typeof window === 'undefined') {
      setDropHover(false);
      return;
    }

    let dragDepth = 0;
    const resetHover = () => {
      dragDepth = 0;
      setDropHover(false);
    };
    const onDragEnter = (event: DragEvent) => {
      if (event.defaultPrevented || !hasDraggedFiles(event.dataTransfer) || hasBlockingModal()) return;
      event.preventDefault();
      dragDepth += 1;
      setDropHover(true);
    };
    const onDragOver = (event: DragEvent) => {
      if (event.defaultPrevented || !hasDraggedFiles(event.dataTransfer)) return;
      if (hasBlockingModal()) {
        resetHover();
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      if (dragDepth === 0) {
        dragDepth = 1;
        setDropHover(true);
      }
    };
    const onDragLeave = (event: DragEvent) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      const nextTarget = event.relatedTarget;
      if (nextTarget === null || (nextTarget instanceof Node && !container.contains(nextTarget))) {
        resetHover();
        return;
      }
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDropHover(false);
    };
    const onDrop = (event: DragEvent) => {
      if (event.defaultPrevented || !hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      resetHover();
      if (hasBlockingModal()) return;
      const { files, skipped } = extractDroppedFiles(event.dataTransfer);
      if (files.length > 0 || skipped.length > 0) {
        onDropFilesRef.current?.(files, skipped);
      }
    };

    container.addEventListener('dragenter', onDragEnter);
    container.addEventListener('dragover', onDragOver);
    container.addEventListener('dragleave', onDragLeave);
    container.addEventListener('drop', onDrop);
    window.addEventListener('dragend', resetHover);
    window.addEventListener('blur', resetHover);

    return () => {
      resetHover();
      container.removeEventListener('dragenter', onDragEnter);
      container.removeEventListener('dragover', onDragOver);
      container.removeEventListener('dragleave', onDragLeave);
      container.removeEventListener('drop', onDrop);
      window.removeEventListener('dragend', resetHover);
      window.removeEventListener('blur', resetHover);
    };
  }, [active, container]);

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
  const mountedRef = useRef(true);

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
      if (!mountedRef.current) return;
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
    if (!active || !isTauri()) return;
    return subscribeDesktopFileUploadProgress(upsert);
  }, [active, upsert]);

  useEffect(() => {
    mountedRef.current = true;
    const timers = timersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  return { items, upsert, dismiss };
}
