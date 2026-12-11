import {
  CENTER_FILE_KINDS,
  CENTER_FILE_MAX_BODY_PARTS_REFS,
  CENTER_FILE_PRESENTATION_KIND,
  CENTER_FILE_PREVIEW_KINDS,
  extractCenterFileRefs,
  flattenBodyParts,
  isUuid,
  normalizeBodyParts,
  safeDownloadFileName,
  validateCenterFileName,
} from '../../../center-contract/files.js';
import type {
  BodyPart,
  CenterFileKind,
  CenterFilePreviewKind,
  CenterFilePublishedPresentation,
  CenterFileRecord,
  CenterFileRefPart,
  CenterFileResolveItem,
} from '../../../center-contract/files.js';

export {
  extractCenterFileRefs,
  flattenBodyParts,
  isUuid,
  normalizeBodyParts,
  safeDownloadFileName,
  validateCenterFileName,
};

const SHA256_RE = /^[0-9a-f]{64}$/i;
const VALID_KINDS = new Set<string>(CENTER_FILE_KINDS);
const VALID_PREVIEW_KINDS = new Set<string>(CENTER_FILE_PREVIEW_KINDS);

export function partsToPlainText(bodyParts: readonly BodyPart[] | null | undefined): string {
  if (!Array.isArray(bodyParts) || bodyParts.length === 0) return '';
  return flattenBodyParts(bodyParts);
}

export function readBodyParts(value: unknown, expectedText?: string): BodyPart[] | undefined {
  if (!Array.isArray(value)) return undefined;
  try {
    return normalizeBodyParts(value, expectedText);
  } catch {
    return undefined;
  }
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

function compactPartsUnchecked(parts: readonly BodyPart[], maxRefs = Infinity): BodyPart[] {
  const out: BodyPart[] = [];
  let refs = 0;
  for (const part of parts) {
    if (part.type === 'text' || (part.type === 'centerFile' && ++refs > maxRefs)) {
      const text = part.type === 'text' ? part.text : `@${part.nameAtInsert}`;
      if (!text) continue;
      const prev = out[out.length - 1];
      if (prev && prev.type === 'text') {
        prev.text += text;
      } else {
        out.push({ type: 'text', text });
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

/** An editable draft demotes excess file chips to text; it never silently drops their names. */
export function compactComposerParts(parts: readonly BodyPart[]): BodyPart[] {
  return compactPartsUnchecked(parts, CENTER_FILE_MAX_BODY_PARTS_REFS);
}

export function trimBodyParts(parts: readonly BodyPart[]): BodyPart[] {
  const compacted = compactPartsUnchecked(parts);
  const first = compacted[0];
  const last = compacted[compacted.length - 1];
  if (first?.type === 'text') first.text = first.text.trimStart();
  if (last?.type === 'text') last.text = last.text.trimEnd();
  return compacted.filter(part => part.type !== 'text' || part.text.length > 0);
}

type SendBody = { text: string; bodyParts?: BodyPart[] };

/** Plain-text sends omit bodyParts so legacy message digests stay byte-identical. */
export function trimBodyPartsForSend(parts: readonly BodyPart[]): SendBody {
  const trimmed = trimBodyParts(parts);
  const text = flattenBodyParts(trimmed);
  return extractCenterFileRefs(trimmed).length ? { text, bodyParts: trimmed } : { text };
}

export function decorateBodyPartsForSend(
  base: SendBody,
  { prefix = '', suffix = '' }: { prefix?: string; suffix?: string } = {},
): SendBody {
  if (!base.bodyParts || extractCenterFileRefs(base.bodyParts).length === 0) {
    const withPrefix = base.text ? prefix + base.text : prefix.trimEnd();
    return { text: withPrefix ? withPrefix + suffix : suffix.trimStart() };
  }
  const bodyParts = normalizeBodyParts([
    ...plainTextToBodyParts(prefix), ...base.bodyParts, ...plainTextToBodyParts(suffix),
  ]);
  return { text: flattenBodyParts(bodyParts), bodyParts };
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
  if (rec.kind !== CENTER_FILE_PRESENTATION_KIND || rec.version !== 1) return null;
  if (!isUuid(rec.libraryId) || !isUuid(rec.fileId)) return null;
  if (typeof rec.name !== 'string' || rec.name.length === 0) return null;
  if (typeof rec.kindCategory !== 'string' || !VALID_KINDS.has(rec.kindCategory)) return null;
  if (typeof rec.mime !== 'string' || rec.mime.length === 0) return null;
  if (typeof rec.sizeBytes !== 'number' || !Number.isSafeInteger(rec.sizeBytes) || rec.sizeBytes < 0) return null;
  if (typeof rec.sha256 !== 'string' || !SHA256_RE.test(rec.sha256)) return null;
  if (typeof rec.previewKind !== 'string' || !VALID_PREVIEW_KINDS.has(rec.previewKind)) return null;
  return {
    kind: CENTER_FILE_PRESENTATION_KIND,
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
