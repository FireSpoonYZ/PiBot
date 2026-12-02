import type {
  BodyPart,
  CenterFileKind,
  CenterFilePreviewKind,
  CenterFilePublishedPresentation,
  CenterFileRecord,
  CenterFileRefPart,
  CenterFileResolveItem,
} from './types';

// Keep runtime constants local (type-only import above) so Node 26 native strip-types
// can import this module from `web/src/chatTurnModel.ts` without runtime cross-file extension conflicts.
const MAX_BODY_PARTS_REFS = 16;
const MAX_BODY_PARTS = 64;
const MAX_NAME_BYTES = 255;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const CONTROL_OR_BIDI_RE = /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/;
const CONTROL_OR_BIDI_GLOBAL_RE = /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g;
const WINDOWS_UNSAFE_GLOBAL_RE = /[<>:"/\\|?*]/g;
const WINDOWS_RESERVED_BASE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const VALID_KINDS = new Set<string>(['image', 'text', 'pdf', 'media', 'archive', 'other']);
const VALID_PREVIEW_KINDS = new Set<string>(['text', 'image', 'none']);

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(value: string): number {
  if (textEncoder) return textEncoder.encode(value).byteLength;
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function invalidArgument(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'INVALID_ARGUMENT';
  return err;
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function validateCenterFileName(name: string): string {
  if (typeof name !== 'string') {
    throw invalidArgument('File name must be a string');
  }
  const normalized = name.normalize('NFC');
  if (!normalized || normalized.trim().length === 0) {
    throw invalidArgument('File name cannot be empty');
  }
  if (normalized === '.' || normalized === '..') {
    throw invalidArgument('File name cannot be "." or ".."');
  }
  if (normalized.includes('/') || normalized.includes('\\')) {
    throw invalidArgument('File name cannot contain path separators');
  }
  if (CONTROL_OR_BIDI_RE.test(normalized)) {
    throw invalidArgument('File name contains disallowed control or bidi characters');
  }
  if (utf8ByteLength(normalized) > MAX_NAME_BYTES) {
    throw invalidArgument(`File name exceeds ${MAX_NAME_BYTES} UTF-8 bytes`);
  }
  return normalized;
}

export function safeDownloadFileName(name: string): string {
  const raw = typeof name === 'string' ? name.normalize('NFC') : '';
  let cleaned = raw
    .replace(CONTROL_OR_BIDI_GLOBAL_RE, '_')
    .replace(WINDOWS_UNSAFE_GLOBAL_RE, '_')
    .replace(/[. ]+$/g, '')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = 'file';
  }

  const dotIdx = cleaned.indexOf('.');
  const base = dotIdx >= 0 ? cleaned.slice(0, dotIdx) : cleaned;
  if (WINDOWS_RESERVED_BASE_RE.test(base)) {
    cleaned = `_${cleaned}`;
  }

  while (utf8ByteLength(cleaned) > MAX_NAME_BYTES && cleaned.length > 1) {
    const extIdx = cleaned.lastIndexOf('.');
    if (extIdx > 1 && cleaned.length - extIdx <= 16) {
      cleaned = `${cleaned.slice(0, extIdx - 1)}${cleaned.slice(extIdx)}`;
    } else {
      cleaned = cleaned.slice(0, -1);
    }
  }

  return cleaned || 'file';
}

export function flattenBodyParts(bodyParts: readonly BodyPart[]): string {
  let out = '';
  for (const part of bodyParts) {
    if (part.type === 'text') {
      out += part.text;
    } else if (part.type === 'centerFile') {
      out += `@${part.nameAtInsert}`;
    }
  }
  return out;
}

export function partsToPlainText(bodyParts: readonly BodyPart[] | null | undefined): string {
  if (!Array.isArray(bodyParts) || bodyParts.length === 0) return '';
  return flattenBodyParts(bodyParts);
}

export function normalizeBodyParts(bodyParts: unknown, expectedText?: string): BodyPart[] {
  if (!Array.isArray(bodyParts)) {
    throw invalidArgument('bodyParts must be an array');
  }

  const normalized: BodyPart[] = [];
  let refCount = 0;

  for (const raw of bodyParts) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw invalidArgument('bodyParts entry must be an object');
    }
    const item = raw as Record<string, unknown>;
    if (item.type === 'text') {
      if (typeof item.text !== 'string') {
        throw invalidArgument('text body part must carry a string text field');
      }
      if (item.text.length === 0) continue;
      const prev = normalized[normalized.length - 1];
      if (prev && prev.type === 'text') {
        prev.text += item.text;
      } else {
        normalized.push({ type: 'text', text: item.text });
      }
      continue;
    }
    if (item.type === 'centerFile') {
      if (!isUuid(item.libraryId)) {
        throw invalidArgument('centerFile body part requires a valid UUID libraryId');
      }
      if (!isUuid(item.fileId)) {
        throw invalidArgument('centerFile body part requires a valid UUID fileId');
      }
      const nameAtInsert = validateCenterFileName(
        typeof item.nameAtInsert === 'string' ? item.nameAtInsert : '',
      );
      refCount += 1;
      if (refCount > MAX_BODY_PARTS_REFS) {
        throw invalidArgument(`bodyParts cannot reference more than ${MAX_BODY_PARTS_REFS} center files`);
      }
      normalized.push({
        type: 'centerFile',
        libraryId: item.libraryId,
        fileId: item.fileId,
        nameAtInsert,
      });
      continue;
    }
    throw invalidArgument(`Unsupported body part type: ${String(item.type)}`);
  }

  if (normalized.length > MAX_BODY_PARTS) {
    throw invalidArgument(`bodyParts cannot exceed ${MAX_BODY_PARTS} parts`);
  }

  if (expectedText !== undefined) {
    if (typeof expectedText !== 'string') {
      throw invalidArgument('expectedText must be a string');
    }
    if (flattenBodyParts(normalized) !== expectedText) {
      throw invalidArgument('Flattened bodyParts does not match text');
    }
  }

  return normalized;
}

export function readBodyParts(value: unknown, expectedText?: string): BodyPart[] | undefined {
  if (!Array.isArray(value)) return undefined;
  try {
    return normalizeBodyParts(value, expectedText);
  } catch {
    return undefined;
  }
}

export function extractCenterFileRefs(bodyParts: readonly BodyPart[] | null | undefined): CenterFileRefPart[] {
  if (!Array.isArray(bodyParts) || bodyParts.length === 0) return [];
  const refs: CenterFileRefPart[] = [];
  for (const part of bodyParts) {
    if (part.type === 'centerFile') refs.push(part);
  }
  return refs;
}

export function hasCenterFileRefs(bodyParts: readonly BodyPart[] | null | undefined): boolean {
  if (!Array.isArray(bodyParts) || bodyParts.length === 0) return false;
  for (const part of bodyParts) {
    if (part.type === 'centerFile') return true;
  }
  return false;
}

export function plainTextToBodyParts(text: string): BodyPart[] {
  return text.length > 0 ? [{ type: 'text', text }] : [];
}

export function createCenterFileRefPart(
  file: Pick<CenterFileRecord, 'libraryId' | 'fileId' | 'name'>,
): CenterFileRefPart {
  return {
    type: 'centerFile',
    libraryId: file.libraryId,
    fileId: file.fileId,
    nameAtInsert: file.name,
  };
}

function compactPartsUnchecked(parts: readonly BodyPart[]): BodyPart[] {
  const out: BodyPart[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (!part.text) continue;
      const prev = out[out.length - 1];
      if (prev && prev.type === 'text') {
        prev.text += part.text;
      } else {
        out.push({ type: 'text', text: part.text });
      }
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

export function transformBodyPartsWithPrefix(
  prefix: string,
  bodyParts: readonly BodyPart[] | null | undefined,
  fallbackText = '',
): BodyPart[] {
  const base: BodyPart[] =
    Array.isArray(bodyParts) && bodyParts.length > 0
      ? [...bodyParts]
      : fallbackText.length > 0
        ? [{ type: 'text', text: fallbackText }]
        : [];
  const combined: BodyPart[] = prefix.length > 0 ? [{ type: 'text', text: prefix }, ...base] : base;
  return compactPartsUnchecked(combined);
}

export function mergeBodyPartsList(
  partsList: ReadonlyArray<readonly BodyPart[] | null | undefined>,
  separator = '',
): BodyPart[] {
  const combined: BodyPart[] = [];
  let hasPrior = false;
  for (const list of partsList) {
    if (!Array.isArray(list) || list.length === 0) continue;
    const compacted = compactPartsUnchecked(list);
    if (compacted.length === 0) continue;
    if (hasPrior && separator.length > 0) {
      combined.push({ type: 'text', text: separator });
    }
    combined.push(...compacted);
    hasPrior = true;
  }
  return compactPartsUnchecked(combined);
}

export function bodyPartsEqual(
  a: readonly BodyPart[] | null | undefined,
  b: readonly BodyPart[] | null | undefined,
): boolean {
  const left = Array.isArray(a) ? compactPartsUnchecked(a) : [];
  const right = Array.isArray(b) ? compactPartsUnchecked(b) : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const l = left[i];
    const r = right[i];
    if (l.type !== r.type) return false;
    if (l.type === 'text' && r.type === 'text') {
      if (l.text !== r.text) return false;
    } else if (l.type === 'centerFile' && r.type === 'centerFile') {
      if (
        l.libraryId !== r.libraryId ||
        l.fileId !== r.fileId ||
        l.nameAtInsert !== r.nameAtInsert
      ) {
        return false;
      }
    }
  }
  return true;
}

/** Preedit is not committed text. Only a changed parent value may replace the IME commit. */
export function pendingCompositionParts(incoming: BodyPart[], lastCommitted: BodyPart[], pending: BodyPart[] | null): BodyPart[] | null {
  return bodyPartsEqual(incoming, pending ?? lastCommitted) ? pending : incoming;
}

export function readCenterFilePublishedPresentation(value: unknown): CenterFilePublishedPresentation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (rec.kind !== 'center-file-published' || rec.version !== 1) return null;
  if (!isUuid(rec.libraryId) || !isUuid(rec.fileId)) return null;
  if (typeof rec.name !== 'string' || rec.name.length === 0) return null;
  if (typeof rec.kindCategory !== 'string' || !VALID_KINDS.has(rec.kindCategory)) return null;
  if (typeof rec.mime !== 'string' || rec.mime.length === 0) return null;
  if (typeof rec.sizeBytes !== 'number' || !Number.isSafeInteger(rec.sizeBytes) || rec.sizeBytes < 0) return null;
  if (typeof rec.sha256 !== 'string' || !SHA256_RE.test(rec.sha256)) return null;
  if (typeof rec.previewKind !== 'string' || !VALID_PREVIEW_KINDS.has(rec.previewKind)) return null;
  return {
    kind: 'center-file-published',
    version: 1,
    libraryId: rec.libraryId,
    fileId: rec.fileId,
    name: rec.name,
    kindCategory: rec.kindCategory as CenterFileKind,
    mime: rec.mime,
    sizeBytes: rec.sizeBytes,
    sha256: rec.sha256,
    previewKind: rec.previewKind as CenterFilePreviewKind,
  };
}

export function publishedPresentationToRecord(
  presentation: CenterFilePublishedPresentation,
  resolved?: CenterFileResolveItem | null,
): CenterFileRecord {
  if (resolved?.status === 'active' && resolved.file) {
    return resolved.file;
  }
  return {
    fileId: presentation.fileId,
    libraryId: presentation.libraryId,
    name: presentation.name,
    kind: presentation.kindCategory,
    mime: presentation.mime,
    sizeBytes: presentation.sizeBytes,
    sha256: presentation.sha256,
    createdAt: '',
    previewKind: presentation.previewKind,
  };
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib < 10 ? kib.toFixed(1) : Math.round(kib)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib < 10 ? mib.toFixed(1) : Math.round(mib)} MiB`;
  const gib = mib / 1024;
  return `${gib < 10 ? gib.toFixed(2) : gib.toFixed(1)} GiB`;
}

export function getFileExtension(name: string): string {
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot >= trimmed.length - 1) return '';
  const ext = trimmed.slice(dot + 1).toLowerCase();
  return ext.length <= 10 ? ext : '';
}

export function getFileBadgeLabel(file: { name: string; kind: CenterFileKind; mime?: string }): string {
  const ext = getFileExtension(file.name);
  if (ext) return ext.toUpperCase();
  switch (file.kind) {
    case 'image':
      return 'IMG';
    case 'pdf':
      return 'PDF';
    case 'text':
      return 'TXT';
    case 'media':
      return 'MEDIA';
    case 'archive':
      return 'ZIP';
    default:
      return 'FILE';
  }
}
