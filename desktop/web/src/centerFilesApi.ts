// Desktop Center Files Tauri transport, event subscriptions, main drop-zone
// coordinator, and bodyParts send-normalization helpers.
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  CenterFileKind,
  CenterFileListResponse,
  CenterFilePolicy,
  CenterFilePreviewResult,
  CenterFileRecord,
  CenterFileResolveResponse,
  CenterFileUploadProgress,
  CenterFilesTransport,
} from '../../../web/src/center-files/types.ts';
import {
  resolveCenterFileBatches,
  uniqueCenterFileIds,
} from '../../../web/src/center-files/resolveBatches.ts';
import { DesktopRemoteError, toError } from './api.ts';

export { decorateBodyPartsForSend, trimBodyPartsForSend } from '../../../web/src/center-files/bodyParts.ts';

export const DESKTOP_FILES_EVENTS = {
  changed: 'pibot:files-changed',
  uploadProgress: 'pibot:files-upload-progress',
  mainFileDrop: 'pibot:main-file-drop',
  petFileDrop: 'pibot:pet-file-drop',
} as const;

export type MainDropTarget = 'chat' | 'files';

export interface MainDropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopMainFileDropEvent {
  phase: 'enter' | 'leave' | 'done' | 'error';
  target?: MainDropTarget;
  files?: CenterFileRecord[];
  skipped?: string[];
  error?: string;
}

type DesktopPreviewWireResult =
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'image'; mime: string; dataBase64: string }
  | { kind: 'none' };

interface DesktopPickUploadResult {
  batchId: string;
  files: CenterFileRecord[];
  skipped: string[];
}

export interface DesktopDownloadResult {
  savedPath: string;
  sha256: string;
  sizeBytes: number;
}

export interface DesktopFilesTransportOptions {
  /** Returns false when running in LAN-direct mode without Center or outside Tauri. */
  isAvailable?: () => boolean;
  /** Optional notification when multi-file picker skips directories/symlinks. */
  onSkipped?: (skipped: string[]) => void;
}

const SAFE_PREVIEW_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

function unavailableError(): DesktopRemoteError {
  return new DesktopRemoteError({
    code: 'CENTER_UNAVAILABLE',
    message: '当前未连接 PiBot 中心（局域网直连模式下中心文件库不可用）。',
    outcome: 'not-sent',
  });
}

function createTauriEventSubscription<T>(eventName: string, cb: (payload: T) => void): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  const unlistenPromise = listen<T>(eventName, ({ payload }) => {
    if (!disposed) cb(payload);
  });
  return () => {
    disposed = true;
    void unlistenPromise.then((stop) => stop()).catch(() => {});
  };
}

export function subscribeDesktopFilesChanged(cb: () => void): () => void {
  return createTauriEventSubscription<Record<string, never>>(DESKTOP_FILES_EVENTS.changed, () => cb());
}

export function subscribeDesktopFileUploadProgress(
  cb: (progress: CenterFileUploadProgress) => void,
): () => void {
  return createTauriEventSubscription<CenterFileUploadProgress>(
    DESKTOP_FILES_EVENTS.uploadProgress,
    cb,
  );
}

export function subscribeDesktopMainFileDrop(
  cb: (event: DesktopMainFileDropEvent) => void,
): () => void {
  return createTauriEventSubscription<DesktopMainFileDropEvent>(
    DESKTOP_FILES_EVENTS.mainFileDrop,
    cb,
  );
}

async function withDesktopFileError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (e) {
    throw toError(e);
  }
}

export async function desktopFilesDownload(
  fileId: string,
  name: string,
  saveAs = false,
): Promise<DesktopDownloadResult> {
  if (!isTauri()) throw unavailableError();
  return withDesktopFileError(() =>
    invoke<DesktopDownloadResult>('desktop_files_download', { fileId, name, saveAs }),
  );
}

/**
 * Create the desktop CenterFilesTransport backed by native Tauri `desktop_files_*`
 * commands and `pibot:files-changed` / `pibot:files-upload-progress` events.
 */
export function createDesktopFilesTransport(
  options: DesktopFilesTransportOptions = {},
): CenterFilesTransport {
  const ensureAvailable = (): void => {
    if (!isTauri() || (options.isAvailable && !options.isAvailable())) {
      throw unavailableError();
    }
  };

  return {
    async list(params?: {
      q?: string;
      kind?: CenterFileKind | 'all';
      cursor?: string | null;
      limit?: number;
    }): Promise<CenterFileListResponse> {
      ensureAvailable();
      return withDesktopFileError(() =>
        invoke<CenterFileListResponse>('desktop_files_list', {
          ...(params?.q !== undefined ? { q: params.q } : {}),
          ...(params?.kind && params.kind !== 'all' ? { kind: params.kind } : {}),
          ...(params?.cursor ? { cursor: params.cursor } : {}),
          ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        }),
      );
    },

    async resolve(ids: string[]): Promise<CenterFileResolveResponse> {
      ensureAvailable();
      const uniqueIds = uniqueCenterFileIds(
        ids.filter(id => typeof id === 'string' && id.length > 0),
      );
      return withDesktopFileError(() =>
        resolveCenterFileBatches(uniqueIds, chunk =>
          invoke<CenterFileResolveResponse>('desktop_files_resolve', { ids: chunk }),
        ),
      );
    },

    async getPolicy(): Promise<CenterFilePolicy> {
      ensureAvailable();
      return withDesktopFileError(() => invoke<CenterFilePolicy>('desktop_files_policy'));
    },

    async preview(fileId: string) {
      ensureAvailable();
      return withDesktopFileError<CenterFilePreviewResult>(async () => {
        const res = await invoke<DesktopPreviewWireResult>('desktop_files_preview', { fileId });
        if (res.kind === 'image') {
          const mime = typeof res.mime === 'string' ? res.mime.trim().toLowerCase() : '';
          if (!SAFE_PREVIEW_IMAGE_MIMES.has(mime) || typeof res.dataBase64 !== 'string' || !res.dataBase64) {
            return { kind: 'none' };
          }
          return {
            kind: 'image',
            dataUrl: `data:${mime};base64,${res.dataBase64}`,
          };
        }
        return res;
      });
    },

    async pickAndUpload(
      onProgress?: (p: CenterFileUploadProgress) => void,
    ): Promise<CenterFileRecord[]> {
      ensureAvailable();
      let stopProgress: (() => void) | null = null;
      if (onProgress) {
        let disposed = false;
        const unlisten = await listen<CenterFileUploadProgress>(
          DESKTOP_FILES_EVENTS.uploadProgress,
          ({ payload }) => {
            if (!disposed) onProgress(payload);
          },
        );
        stopProgress = () => {
          disposed = true;
          unlisten();
        };
      }
      try {
        const res = await invoke<DesktopPickUploadResult>('desktop_files_pick_and_upload');
        if (Array.isArray(res?.skipped) && res.skipped.length > 0) {
          options.onSkipped?.(res.skipped);
        }
        return Array.isArray(res?.files) ? res.files : [];
      } catch (e) {
        throw toError(e);
      } finally {
        stopProgress?.();
      }
    },

    async cancelUpload(taskId: string): Promise<void> {
      if (!isTauri()) return;
      await withDesktopFileError(() => invoke('desktop_files_cancel', { taskId }));
    },

    async download(
      file: CenterFileRecord,
      downloadOptions?: { saveAs?: boolean },
    ): Promise<{ savedPath?: string; opened?: boolean }> {
      ensureAvailable();
      const res = await desktopFilesDownload(
        file.fileId,
        file.name,
        Boolean(downloadOptions?.saveAs),
      );
      return { savedPath: res.savedPath };
    },

    async rename(fileId: string, name: string): Promise<CenterFileRecord> {
      ensureAvailable();
      return withDesktopFileError(() =>
        invoke<CenterFileRecord>('desktop_files_rename', { fileId, name }),
      );
    },

    async remove(fileId: string): Promise<void> {
      ensureAvailable();
      await withDesktopFileError(() => invoke('desktop_files_delete', { fileId }));
    },

    subscribeInvalidation(cb: () => void): () => void {
      return subscribeDesktopFilesChanged(cb);
    },
  };
}

/* ---------- Owner-keyed Main Window Drop Zone Coordinator ---------- */

interface RegisteredDropZone {
  target: MainDropTarget;
  rects: MainDropRect[];
  order: number;
}

const dropZones = new Map<string, RegisteredDropZone>();
let dropZoneOrder = 0;
let lastDropZoneSignature = '';

function syncMainDropZone(): void {
  if (!isTauri()) return;
  let winner: RegisteredDropZone | null = null;
  for (const entry of dropZones.values()) {
    if (entry.rects.length === 0) continue;
    if (!winner || entry.order >= winner.order) {
      winner = entry;
    }
  }
  const payload = winner
    ? { active: true, target: winner.target, rects: winner.rects }
    : { active: false, rects: [] as MainDropRect[] };
  const sig = JSON.stringify(payload);
  if (sig === lastDropZoneSignature) return;
  lastDropZoneSignature = sig;
  void invoke('desktop_files_set_main_drop_zone', payload).catch(() => {
    // Ignore transient command errors while window is initializing/closing.
  });
}

export function registerMainDropZone(
  ownerId: string,
  target: MainDropTarget,
  rects: readonly MainDropRect[],
): void {
  const validRects = rects
    .filter((r) => Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 1 && r.height > 1)
    .map((r) => ({
      x: Math.max(0, Math.round(r.x)),
      y: Math.max(0, Math.round(r.y)),
      width: Math.round(r.width),
      height: Math.round(r.height),
    }));
  if (validRects.length === 0) {
    dropZones.delete(ownerId);
  } else {
    dropZones.set(ownerId, { target, rects: validRects, order: ++dropZoneOrder });
  }
  syncMainDropZone();
}

export function unregisterMainDropZone(ownerId: string): void {
  if (!dropZones.has(ownerId)) return;
  dropZones.delete(ownerId);
  syncMainDropZone();
}
