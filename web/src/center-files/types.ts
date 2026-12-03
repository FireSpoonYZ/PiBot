import type {
  BodyPart,
  CenterFileErrorCode,
  CenterFileKind,
  CenterFileListResponse,
  CenterFilePolicy,
  CenterFilePreviewKind,
  CenterFilePublishedPresentation,
  CenterFileRecord,
  CenterFileRefPart,
  CenterFileResolveItem,
  CenterFileResolveResponse,
  CenterFileTextPart,
} from '../../../center-contract/files.js';

export {
  CENTER_FILES_SSE_EVENT,
  CENTER_FILE_DEFAULT_MAX_BYTES,
  CENTER_FILE_DEFAULT_QUOTA_BYTES,
  CENTER_FILE_KINDS,
  CENTER_FILE_MAX_BODY_PARTS,
  CENTER_FILE_MAX_BODY_PARTS_REFS,
  CENTER_FILE_MAX_NAME_BYTES,
  CENTER_FILE_MCP_MAX_BYTES,
  CENTER_FILE_MCP_PART_MAX_BYTES,
  CENTER_FILE_PRESENTATION_KIND,
  CENTER_FILE_PREVIEW_KINDS,
} from '../../../center-contract/files.js';

export type {
  BodyPart,
  CenterFileErrorCode,
  CenterFileKind,
  CenterFileListResponse,
  CenterFilePolicy,
  CenterFilePreviewKind,
  CenterFilePublishedPresentation,
  CenterFileRecord,
  CenterFileRefPart,
  CenterFileResolveItem,
  CenterFileResolveResponse,
  CenterFileTextPart,
};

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
