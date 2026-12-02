export type CenterFileKind = 'image' | 'text' | 'pdf' | 'media' | 'archive' | 'other';
export type CenterFilePreviewKind = 'text' | 'image' | 'none';

export const CENTER_FILE_DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
export const CENTER_FILE_DEFAULT_QUOTA_BYTES = 10 * 1024 * 1024 * 1024;
export const CENTER_FILE_MCP_MAX_BYTES = 16 * 1024 * 1024;
export const CENTER_FILE_MCP_PART_MAX_BYTES = 128 * 1024;
export const CENTER_FILE_MAX_BODY_PARTS_REFS = 16;
export const CENTER_FILE_MAX_BODY_PARTS = 64;
export const CENTER_FILE_MAX_NAME_BYTES = 255;

export const CENTER_FILE_KINDS: readonly CenterFileKind[] = Object.freeze([
  'image',
  'text',
  'pdf',
  'media',
  'archive',
  'other',
]);

export const CENTER_FILE_PREVIEW_KINDS: readonly CenterFilePreviewKind[] = Object.freeze([
  'text',
  'image',
  'none',
]);

export const CENTER_FILE_PRESENTATION_KIND = 'center-file-published' as const;
export const CENTER_FILES_SSE_EVENT = 'files-changed' as const;

export interface CenterFileRecord {
  fileId: string;
  libraryId: string;
  name: string;
  kind: CenterFileKind;
  mime: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  previewKind: CenterFilePreviewKind;
}

export interface CenterFilePolicy {
  libraryId: string;
  maxFileBytes: number;
  quotaBytes: number;
  usedBytes: number;
  inFlightBytes: number;
  revision: number;
}

export interface CenterFileListResponse {
  libraryId: string;
  items: CenterFileRecord[];
  nextCursor: string | null;
}

export interface CenterFileResolveItem {
  fileId: string;
  status: 'active' | 'not_found';
  file?: CenterFileRecord;
}

export interface CenterFileResolveResponse {
  libraryId: string;
  items: CenterFileResolveItem[];
}

export interface CenterFileTextPart {
  type: 'text';
  text: string;
}

export interface CenterFileRefPart {
  type: 'centerFile';
  libraryId: string;
  fileId: string;
  nameAtInsert: string;
}

export type BodyPart = CenterFileTextPart | CenterFileRefPart;

export interface CenterFilePublishedPresentation {
  kind: 'center-file-published';
  version: 1;
  libraryId: string;
  fileId: string;
  name: string;
  kindCategory: CenterFileKind;
  mime: string;
  sizeBytes: number;
  sha256: string;
  previewKind: CenterFilePreviewKind;
}

export interface CenterFileUploadProgress {
  taskId: string;
  fileName: string;
  loadedBytes: number;
  totalBytes: number | null;
  status: 'uploading' | 'done' | 'error' | 'cancelled';
  file?: CenterFileRecord;
  error?: string;
}

export type CenterFilePreviewResult =
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'image'; dataUrl: string }
  | { kind: 'none' };

export interface CenterFilesTransport {
  list(params?: {
    q?: string;
    kind?: CenterFileKind | 'all';
    cursor?: string | null;
    limit?: number;
  }): Promise<CenterFileListResponse>;
  resolve(ids: string[]): Promise<CenterFileResolveResponse>;
  getPolicy(): Promise<CenterFilePolicy>;
  setPolicy?(input: {
    maxFileBytes: number;
    quotaBytes: number;
    expectedRevision: number;
  }): Promise<CenterFilePolicy>;
  preview(fileId: string): Promise<CenterFilePreviewResult>;
  uploadFiles?(files: File[], onProgress?: (p: CenterFileUploadProgress) => void): Promise<CenterFileRecord[]>;
  pickAndUpload?(onProgress?: (p: CenterFileUploadProgress) => void): Promise<CenterFileRecord[]>;
  cancelUpload?(taskId: string): Promise<void>;
  download(file: CenterFileRecord, options?: { saveAs?: boolean }): Promise<{ savedPath?: string; opened?: boolean }>;
  openDownloaded?(savedPath: string): Promise<void>;
  rename(fileId: string, name: string): Promise<CenterFileRecord>;
  remove(fileId: string): Promise<void>;
  subscribeInvalidation?(cb: () => void): () => void;
}
