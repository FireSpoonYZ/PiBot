import { safeDownloadFileName } from './bodyParts';
import {
  CENTER_FILES_SSE_EVENT,
  type CenterFileListResponse,
  type CenterFilePolicy,
  type CenterFilePreviewResult,
  type CenterFileRecord,
  type CenterFileResolveItem,
  type CenterFileResolveResponse,
  type CenterFilesTransport,
  type CenterFileUploadProgress,
} from './types';

export interface WebFilesTransportOptions {
  baseUrl?: string;
  getCsrfToken: () => string | null;
  onUnauthorized?: () => void;
  onOffline?: () => void;
}

export class CenterFilesHttpError extends Error {
  code: string;
  status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'CenterFilesHttpError';
    this.code = code;
    this.status = status;
  }
}

const MAX_PREVIEW_IMAGE_BYTES = 16 * 1024 * 1024;
const RESOLVE_BATCH_LIMIT = 32;

function translate(zh: string, en: string): string {
  return typeof navigator !== 'undefined' && navigator.language.startsWith('en') ? en : zh;
}

function parseErrorPayload(raw: unknown): { code?: string; message?: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const errObj = rec.error && typeof rec.error === 'object' ? (rec.error as Record<string, unknown>) : rec;
  const code = typeof errObj.code === 'string' ? errObj.code : undefined;
  const message = typeof errObj.message === 'string' ? errObj.message : undefined;
  return code || message ? { code, message } : null;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x4000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

let uploadTaskSeq = 0;
function nextUploadTaskId(): string {
  uploadTaskSeq += 1;
  return `cf-web-${Date.now()}-${uploadTaskSeq}`;
}

export function createWebFilesTransport(options: WebFilesTransportOptions): CenterFilesTransport {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const activeUploads = new Map<string, XMLHttpRequest>();

  const notifyUnauthorized = () => {
    if (options.onUnauthorized) options.onUnauthorized();
    else if (typeof window !== 'undefined') window.dispatchEvent(new Event('center-unauthenticated'));
  };

  const notifyOffline = () => {
    if (options.onOffline) options.onOffline();
    else if (typeof window !== 'undefined') window.dispatchEvent(new Event('center-offline'));
  };

  const requireCsrf = (): string => {
    const token = options.getCsrfToken();
    if (!token) {
      throw new CenterFilesHttpError(
        'CSRF_INVALID',
        translate('会话令牌不可用，请刷新页面或重新登录。', 'Session token unavailable. Please reload or sign in again.'),
        403,
      );
    }
    return token;
  };

  const requestJson = async <T,>(
    method: 'GET' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const headers = new Headers();
    if (method !== 'GET') {
      headers.set('x-csrf-token', requireCsrf());
    }
    if (body !== undefined) {
      headers.set('content-type', 'application/json');
    }

    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      notifyOffline();
      throw new CenterFilesHttpError(
        'CENTER_OFFLINE',
        translate('无法连接中心服务', 'Unable to connect to center'),
        503,
      );
    }

    if (!response.ok) {
      if (response.status === 401) notifyUnauthorized();
      const parsed = parseErrorPayload(await response.json().catch(() => null));
      if (parsed?.code === 'CENTER_OFFLINE') notifyOffline();
      throw new CenterFilesHttpError(
        parsed?.code || 'HTTP_ERROR',
        parsed?.message || translate(`请求失败 (${response.status})`, `Request failed (${response.status})`),
        response.status,
      );
    }

    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  };

  const uploadSingleFile = (
    file: File,
    onProgress?: (p: CenterFileUploadProgress) => void,
  ): Promise<CenterFileRecord> =>
    new Promise<CenterFileRecord>((resolve, reject) => {
      let csrfToken: string;
      try {
        csrfToken = requireCsrf();
      } catch (err) {
        reject(err);
        return;
      }

      const taskId = nextUploadTaskId();
      const totalBytes = Number.isFinite(file.size) ? file.size : null;
      const emit = (patch: Partial<CenterFileUploadProgress>) => {
        onProgress?.({
          taskId,
          fileName: file.name,
          loadedBytes: 0,
          totalBytes,
          status: 'uploading',
          ...patch,
        });
      };

      emit({ loadedBytes: 0, status: 'uploading' });

      const xhr = new XMLHttpRequest();
      activeUploads.set(taskId, xhr);

      const uploadUrl = file.name
        ? `${baseUrl}/api/files?name=${encodeURIComponent(file.name)}`
        : `${baseUrl}/api/files`;
      xhr.open('POST', uploadUrl, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('x-csrf-token', csrfToken);

      xhr.upload.onprogress = event => {
        emit({
          loadedBytes: event.loaded,
          totalBytes: event.lengthComputable ? event.total : totalBytes,
          status: 'uploading',
        });
      };

      xhr.onabort = () => {
        activeUploads.delete(taskId);
        emit({ status: 'cancelled' });
        reject(
          new CenterFilesHttpError(
            'UPLOAD_CANCELLED',
            translate('已取消上传', 'Upload cancelled'),
            0,
          ),
        );
      };

      xhr.onerror = () => {
        activeUploads.delete(taskId);
        notifyOffline();
        const message = translate('网络错误，上传未能完成', 'Network error during upload');
        emit({ status: 'error', error: message });
        reject(new CenterFilesHttpError('CENTER_OFFLINE', message, 503));
      };

      xhr.onload = () => {
        activeUploads.delete(taskId);
        let parsed: unknown = null;
        try {
          parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch {
          parsed = null;
        }

        if (xhr.status >= 200 && xhr.status < 300 && parsed && typeof parsed === 'object') {
          const rec = parsed as { file?: CenterFileRecord };
          if (rec.file) {
            emit({
              loadedBytes: totalBytes ?? rec.file.sizeBytes,
              totalBytes: totalBytes ?? rec.file.sizeBytes,
              status: 'done',
              file: rec.file,
            });
            resolve(rec.file);
            return;
          }
        }

        if (xhr.status === 401) notifyUnauthorized();
        const errPayload = parseErrorPayload(parsed);
        const code = errPayload?.code || 'HTTP_ERROR';
        const message =
          errPayload?.message ||
          translate(`上传失败 (${xhr.status})`, `Upload failed (${xhr.status})`);
        emit({ status: 'error', error: message });
        reject(new CenterFilesHttpError(code, message, xhr.status));
      };

      const formData = new FormData();
      formData.append('file', file, file.name);
      xhr.send(formData);
    });

  return {
    async list(params = {}): Promise<CenterFileListResponse> {
      const qs = new URLSearchParams();
      if (params.q && params.q.trim()) qs.set('q', params.q.trim());
      if (params.kind && params.kind !== 'all') qs.set('kind', params.kind);
      if (params.cursor) qs.set('cursor', params.cursor);
      if (typeof params.limit === 'number' && Number.isFinite(params.limit) && params.limit > 0) {
        qs.set('limit', String(Math.round(params.limit)));
      }
      const query = qs.toString();
      return requestJson<CenterFileListResponse>('GET', `/api/files${query ? `?${query}` : ''}`);
    },

    async resolve(ids: string[]): Promise<CenterFileResolveResponse> {
      const unique = Array.from(new Set(ids.filter(Boolean)));
      if (unique.length === 0) {
        return { libraryId: '', items: [] };
      }
      let libraryId = '';
      const items: CenterFileResolveItem[] = [];
      for (let i = 0; i < unique.length; i += RESOLVE_BATCH_LIMIT) {
        const chunk = unique.slice(i, i + RESOLVE_BATCH_LIMIT);
        const qs = new URLSearchParams({ ids: chunk.join(',') });
        const res = await requestJson<CenterFileResolveResponse>('GET', `/api/files/resolve?${qs.toString()}`);
        if (!libraryId && res.libraryId) libraryId = res.libraryId;
        if (Array.isArray(res.items)) items.push(...res.items);
      }
      return { libraryId, items };
    },

    getPolicy(): Promise<CenterFilePolicy> {
      return requestJson<CenterFilePolicy>('GET', '/api/files/policy');
    },

    setPolicy(input: {
      maxFileBytes: number;
      quotaBytes: number;
      expectedRevision: number;
    }): Promise<CenterFilePolicy> {
      return requestJson<CenterFilePolicy>('PATCH', '/api/files/policy', input);
    },

    async preview(fileId: string): Promise<CenterFilePreviewResult> {
      let response: Response;
      try {
        response = await fetch(`${baseUrl}/api/files/${encodeURIComponent(fileId)}/preview`, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        });
      } catch {
        notifyOffline();
        throw new CenterFilesHttpError(
          'CENTER_OFFLINE',
          translate('无法连接中心服务', 'Unable to connect to center'),
          503,
        );
      }

      if (response.status === 415) {
        return { kind: 'none' };
      }

      if (!response.ok) {
        if (response.status === 401) notifyUnauthorized();
        const parsed = parseErrorPayload(await response.json().catch(() => null));
        if (parsed?.code === 'FILE_PREVIEW_UNAVAILABLE') {
          return { kind: 'none' };
        }
        throw new CenterFilesHttpError(
          parsed?.code || 'HTTP_ERROR',
          parsed?.message || translate(`预览失败 (${response.status})`, `Preview failed (${response.status})`),
          response.status,
        );
      }

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('application/json')) {
        const payload = (await response.json()) as {
          previewKind?: string;
          text?: string;
          truncated?: boolean;
        };
        if (payload.previewKind === 'text' && typeof payload.text === 'string') {
          return {
            kind: 'text',
            text: payload.text,
            truncated: payload.truncated === true,
          };
        }
        return { kind: 'none' };
      }

      if (contentType.startsWith('image/jpeg') || contentType.startsWith('image/png')) {
        const mime = contentType.startsWith('image/png') ? 'image/png' : 'image/jpeg';
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength === 0 || buffer.byteLength > MAX_PREVIEW_IMAGE_BYTES) {
          return { kind: 'none' };
        }
        return {
          kind: 'image',
          dataUrl: `data:${mime};base64,${arrayBufferToBase64(buffer)}`,
        };
      }

      return { kind: 'none' };
    },

    async uploadFiles(
      files: File[],
      onProgress?: (p: CenterFileUploadProgress) => void,
    ): Promise<CenterFileRecord[]> {
      const uploaded: CenterFileRecord[] = [];
      let firstError: unknown = null;
      for (const file of files) {
        try {
          const rec = await uploadSingleFile(file, onProgress);
          uploaded.push(rec);
        } catch (err) {
          if (firstError === null) firstError = err;
          if (files.length === 1) throw err;
        }
      }
      if (uploaded.length === 0 && firstError !== null) {
        throw firstError;
      }
      return uploaded;
    },

    async cancelUpload(taskId: string): Promise<void> {
      const xhr = activeUploads.get(taskId);
      if (xhr) {
        xhr.abort();
        activeUploads.delete(taskId);
      }
    },

    async download(file: CenterFileRecord): Promise<{ savedPath?: string; opened?: boolean }> {
      if (typeof document === 'undefined') {
        return {};
      }
      // Direct authenticated browser download: streams straight to disk via same-origin cookie
      // and Content-Disposition: attachment without buffering the file in JS memory.
      const url = `${baseUrl}/api/files/${encodeURIComponent(file.fileId)}/content`;
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = safeDownloadFileName(file.name);
      anchor.rel = 'noopener noreferrer';
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      try {
        anchor.click();
      } finally {
        document.body.removeChild(anchor);
      }
      return {};
    },

    async rename(fileId: string, name: string): Promise<CenterFileRecord> {
      const res = await requestJson<{ libraryId: string; file: CenterFileRecord }>(
        'PATCH',
        `/api/files/${encodeURIComponent(fileId)}`,
        { name },
      );
      return res.file;
    },

    async remove(fileId: string): Promise<void> {
      await requestJson<{ libraryId: string; fileId: string; deleted: boolean }>(
        'DELETE',
        `/api/files/${encodeURIComponent(fileId)}`,
      );
    },

    subscribeInvalidation(cb: () => void): () => void {
      if (typeof EventSource === 'undefined') {
        return () => {};
      }
      const source = new EventSource(`${baseUrl}/api/files/events`, { withCredentials: true });
      const onChanged = () => {
        cb();
      };
      source.addEventListener(CENTER_FILES_SSE_EVENT, onChanged);
      return () => {
        source.removeEventListener(CENTER_FILES_SSE_EVENT, onChanged);
        source.close();
      };
    },
  };
}
