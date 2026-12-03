export type CenterFileKind = 'image' | 'text' | 'pdf' | 'media' | 'archive' | 'other';
export type CenterFilePreviewKind = 'text' | 'image' | 'none';

export type CenterFileErrorCode =
  | 'FILE_NOT_FOUND'
  | 'FILE_TOO_LARGE'
  | 'FILE_QUOTA_EXCEEDED'
  | 'STORAGE_FULL'
  | 'MCP_TRANSFER_TOO_LARGE'
  | 'FILE_CONFLICT'
  | 'FILE_IN_USE'
  | 'FILE_PREVIEW_UNAVAILABLE';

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

export const CENTER_FILE_DEFAULT_MAX_BYTES: 268435456;
export const CENTER_FILE_DEFAULT_QUOTA_BYTES: 10737418240;
export const CENTER_FILE_MCP_MAX_BYTES: 16777216;
export const CENTER_FILE_MCP_PART_MAX_BYTES: 131072;
export const CENTER_FILE_MAX_BODY_PARTS_REFS: 16;
export const CENTER_FILE_MAX_BODY_PARTS: 64;
export const CENTER_FILE_MAX_NAME_BYTES: 255;
export const CENTER_FILE_KINDS: readonly CenterFileKind[];
export const CENTER_FILE_PREVIEW_KINDS: readonly CenterFilePreviewKind[];
export const CENTER_FILE_PRESENTATION_KIND: 'center-file-published';
export const CENTER_FILES_SSE_EVENT: 'files-changed';

export const FILE_NOT_FOUND: 'FILE_NOT_FOUND';
export const FILE_TOO_LARGE: 'FILE_TOO_LARGE';
export const FILE_QUOTA_EXCEEDED: 'FILE_QUOTA_EXCEEDED';
export const STORAGE_FULL: 'STORAGE_FULL';
export const MCP_TRANSFER_TOO_LARGE: 'MCP_TRANSFER_TOO_LARGE';
export const FILE_CONFLICT: 'FILE_CONFLICT';
export const FILE_IN_USE: 'FILE_IN_USE';
export const FILE_PREVIEW_UNAVAILABLE: 'FILE_PREVIEW_UNAVAILABLE';

export const CENTER_FILE_ERROR_CODES: Readonly<{
  FILE_NOT_FOUND: 'FILE_NOT_FOUND';
  FILE_TOO_LARGE: 'FILE_TOO_LARGE';
  FILE_QUOTA_EXCEEDED: 'FILE_QUOTA_EXCEEDED';
  STORAGE_FULL: 'STORAGE_FULL';
  MCP_TRANSFER_TOO_LARGE: 'MCP_TRANSFER_TOO_LARGE';
  FILE_CONFLICT: 'FILE_CONFLICT';
  FILE_IN_USE: 'FILE_IN_USE';
  FILE_PREVIEW_UNAVAILABLE: 'FILE_PREVIEW_UNAVAILABLE';
}>;

export const CENTER_FILE_ERROR_STATUS: Readonly<{
  FILE_NOT_FOUND: 404;
  FILE_TOO_LARGE: 413;
  FILE_QUOTA_EXCEEDED: 507;
  STORAGE_FULL: 507;
  MCP_TRANSFER_TOO_LARGE: 413;
  FILE_CONFLICT: 409;
  FILE_IN_USE: 409;
  FILE_PREVIEW_UNAVAILABLE: 415;
}>;

export function isUuid(value: unknown): value is string;
export function validateCenterFileName(name: unknown): string;
export function safeDownloadFileName(name: string): string;
export function flattenBodyParts(bodyParts: readonly BodyPart[]): string;
export function normalizeBodyParts(bodyParts: unknown, expectedText?: string): BodyPart[];
export function extractCenterFileRefs(bodyParts: readonly BodyPart[] | null | undefined): CenterFileRefPart[];
