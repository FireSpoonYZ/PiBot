// Desktop Center Files Tauri transport, event subscriptions, main drop-zone
// coordinator, and bodyParts send-normalization helpers.
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  BodyPart,
  CenterFileKind,
  CenterFileListResponse,
  CenterFilePolicy,
  CenterFileRecord,
  CenterFileResolveItem,
  CenterFileResolveResponse,
  CenterFileUploadProgress,
  CenterFilesTransport,
} from '../../../web/src/center-files';
import { extractCenterFileRefs, flattenBodyParts } from '../../../web/src/center-files';
import { DesktopRemoteError, toError } from './api';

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

export async function desktopFilesDownload(
  fileId: string,
  name: string,
  saveAs = false,
): Promise<DesktopDownloadResult> {
  if (!isTauri()) throw unavailableError();
  try {
    return await invoke<DesktopDownloadResult>('desktop_files_download', {
      fileId,
      name,
      saveAs,
    });
  } catch (e) {
    throw toError(e);
  }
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
      try {
        return await invoke<CenterFileListResponse>('desktop_files_list', {
          ...(params?.q !== undefined ? { q: params.q } : {}),
          ...(params?.kind && params.kind !== 'all' ? { kind: params.kind } : {}),
          ...(params?.cursor ? { cursor: params.cursor } : {}),
          ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        });
      } catch (e) {
        throw toError(e);
      }
    },

    async resolve(ids: string[]): Promise<CenterFileResolveResponse> {
      ensureAvailable();
      const uniqueIds = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)));
      if (uniqueIds.length === 0) {
        return { libraryId: '', items: [] };
      }
      try {
        let libraryId = '';
        const items: CenterFileResolveItem[] = [];
        for (let offset = 0; offset < uniqueIds.length; offset += 32) {
          const chunk = uniqueIds.slice(offset, offset + 32);
          const res = await invoke<CenterFileResolveResponse>('desktop_files_resolve', {
            ids: chunk,
          });
          if (!libraryId && res.libraryId) libraryId = res.libraryId;
          if (Array.isArray(res.items)) items.push(...res.items);
        }
        return { libraryId, items };
      } catch (e) {
        throw toError(e);
      }
    },

    async getPolicy(): Promise<CenterFilePolicy> {
      ensureAvailable();
      try {
        return await invoke<CenterFilePolicy>('desktop_files_policy');
      } catch (e) {
        throw toError(e);
      }
    },

    async preview(
      fileId: string,
    ): Promise<
      | { kind: 'text'; text: string; truncated: boolean }
      | { kind: 'image'; dataUrl: string }
      | { kind: 'none' }
    > {
      ensureAvailable();
      try {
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
      } catch (e) {
        throw toError(e);
      }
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
      try {
        await invoke('desktop_files_cancel', { taskId });
      } catch (e) {
        throw toError(e);
      }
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
      try {
        return await invoke<CenterFileRecord>('desktop_files_rename', { fileId, name });
      } catch (e) {
        throw toError(e);
      }
    },

    async remove(fileId: string): Promise<void> {
      ensureAvailable();
      try {
        await invoke('desktop_files_delete', { fileId });
      } catch (e) {
        throw toError(e);
      }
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

/* ---------- Send-Time BodyParts Normalization Helpers ---------- */

function compactBodyParts(parts: readonly BodyPart[]): BodyPart[] {
  const out: BodyPart[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (!part.text) continue;
      const prev = out[out.length - 1];
      if (prev && prev.type === 'text') prev.text += part.text;
      else out.push({ type: 'text', text: part.text });
    } else if (part.type === 'centerFile') {
      out.push({
        type: 'centerFile',
        libraryId: part.libraryId,
        fileId: part.fileId,
        nameAtInsert: part.nameAtInsert,
      });
    }
  }
  return out;
}

/**
 * Trim leading/trailing whitespace on outer text parts while keeping
 * `flattenBodyParts(bodyParts) === text` strictly true.
 * Returns `bodyParts: undefined` when there are no `centerFile` refs so
 * plain-text messages remain byte-identical with legacy digests.
 */
export function trimBodyPartsForSend(parts: readonly BodyPart[]): {
  text: string;
  bodyParts?: BodyPart[];
} {
  const compacted = compactBodyParts(parts);
  if (extractCenterFileRefs(compacted).length === 0) {
    return { text: flattenBodyParts(compacted).trim() };
  }
  const next = compacted.map((part) => (part.type === 'text' ? { ...part } : { ...part }));
  if (next[0]?.type === 'text') {
    next[0] = { type: 'text', text: next[0].text.trimStart() };
  }
  const lastIdx = next.length - 1;
  if (lastIdx >= 0 && next[lastIdx]?.type === 'text') {
    next[lastIdx] = { type: 'text', text: next[lastIdx].text.trimEnd() };
  }
  const finalParts = compactBodyParts(next);
  return {
    text: flattenBodyParts(finalParts),
    bodyParts: finalParts,
  };
}

/**
 * Prepend/append non-chip text (e.g., task context prefix or legacy local path
 * lines) while preserving `flattenBodyParts(bodyParts) === text`.
 */
export function decorateBodyPartsForSend(
  base: { text: string; bodyParts?: BodyPart[] },
  options: { prefix?: string; suffix?: string } = {},
): { text: string; bodyParts?: BodyPart[] } {
  const { prefix = '', suffix = '' } = options;
  if (!base.bodyParts || extractCenterFileRefs(base.bodyParts).length === 0) {
    const withPrefix = prefix ? (base.text ? `${prefix}${base.text}` : prefix.trimEnd()) : base.text;
    const composed = suffix ? (withPrefix ? `${withPrefix}${suffix}` : suffix.trimStart()) : withPrefix;
    return { text: composed };
  }
  const combined: BodyPart[] = [];
  if (prefix) combined.push({ type: 'text', text: prefix });
  combined.push(...base.bodyParts);
  if (suffix) combined.push({ type: 'text', text: suffix });
  const finalParts = compactBodyParts(combined);
  return {
    text: flattenBodyParts(finalParts),
    bodyParts: finalParts,
  };
}
