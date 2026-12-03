// Browser-safe Center Files constants, error codes, and pure validation/normalization helpers.
// Keep in sync with center-contract/files.d.ts (re-exported by center-contract/index.d.ts).

export const CENTER_FILE_DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
export const CENTER_FILE_DEFAULT_QUOTA_BYTES = 10 * 1024 * 1024 * 1024;
export const CENTER_FILE_MCP_MAX_BYTES = 16 * 1024 * 1024;
export const CENTER_FILE_MCP_PART_MAX_BYTES = 128 * 1024;
export const CENTER_FILE_MAX_BODY_PARTS_REFS = 16;
export const CENTER_FILE_MAX_BODY_PARTS = 64;
export const CENTER_FILE_MAX_NAME_BYTES = 255;

export const CENTER_FILE_KINDS = Object.freeze([
  'image',
  'text',
  'pdf',
  'media',
  'archive',
  'other',
]);

export const CENTER_FILE_PREVIEW_KINDS = Object.freeze([
  'text',
  'image',
  'none',
]);

export const CENTER_FILE_PRESENTATION_KIND = 'center-file-published';
export const CENTER_FILES_SSE_EVENT = 'files-changed';

export const FILE_NOT_FOUND = 'FILE_NOT_FOUND';
export const FILE_TOO_LARGE = 'FILE_TOO_LARGE';
export const FILE_QUOTA_EXCEEDED = 'FILE_QUOTA_EXCEEDED';
export const STORAGE_FULL = 'STORAGE_FULL';
export const MCP_TRANSFER_TOO_LARGE = 'MCP_TRANSFER_TOO_LARGE';
export const FILE_CONFLICT = 'FILE_CONFLICT';
export const FILE_IN_USE = 'FILE_IN_USE';
export const FILE_PREVIEW_UNAVAILABLE = 'FILE_PREVIEW_UNAVAILABLE';

export const CENTER_FILE_ERROR_CODES = Object.freeze({
  FILE_NOT_FOUND,
  FILE_TOO_LARGE,
  FILE_QUOTA_EXCEEDED,
  STORAGE_FULL,
  MCP_TRANSFER_TOO_LARGE,
  FILE_CONFLICT,
  FILE_IN_USE,
  FILE_PREVIEW_UNAVAILABLE,
});

export const CENTER_FILE_ERROR_STATUS = Object.freeze({
  [FILE_NOT_FOUND]: 404,
  [FILE_TOO_LARGE]: 413,
  [FILE_QUOTA_EXCEEDED]: 507,
  [STORAGE_FULL]: 507,
  [MCP_TRANSFER_TOO_LARGE]: 413,
  [FILE_CONFLICT]: 409,
  [FILE_IN_USE]: 409,
  [FILE_PREVIEW_UNAVAILABLE]: 415,
});

const UTF8_ENCODER = new TextEncoder();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORBIDDEN_FILE_NAME_CHAR_RE = /[/\\\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;
const UNSAFE_DOWNLOAD_CHAR_RE = /[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;
const WINDOWS_RESERVED_BASE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const DEFAULT_DOWNLOAD_FILE_NAME = 'file';
const MAX_PRESERVED_EXT_BYTES = 32;

function invalidArgument(message) {
  const error = new Error(message);
  error.code = 'INVALID_ARGUMENT';
  return error;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isWellFormedString(value) {
  if (typeof value !== 'string') return false;
  if (typeof value.isWellFormed === 'function') return value.isWellFormed();
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return false;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function toWellFormedString(value) {
  if (typeof value.toWellFormed === 'function') return value.toWellFormed();
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += value[i] + value[i + 1];
          i += 1;
          continue;
        }
      }
      out += '\ufffd';
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else {
      out += value[i];
    }
  }
  return out;
}

function utf8ByteLength(value) {
  return UTF8_ENCODER.encode(value).byteLength;
}

function truncateUtf8(value, maxBytes) {
  if (utf8ByteLength(value) <= maxBytes) return value;
  let out = '';
  let used = 0;
  for (const ch of value) {
    const size = utf8ByteLength(ch);
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

function guardWindowsReservedName(value) {
  const dotIndex = value.indexOf('.');
  const stem = (dotIndex === -1 ? value : value.slice(0, dotIndex)).trim();
  if (WINDOWS_RESERVED_BASE_RE.test(stem)) {
    return `_${value}`;
  }
  return value;
}

/**
 * Returns true if value is a canonical 36-character UUID string (case-insensitive hex).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Validates and NFC-normalizes a Center file display name.
 * Rejects empty names, ".", "..", path separators, ASCII control chars, bidi overrides,
 * invalid UTF-16 surrogates, and names exceeding 255 UTF-8 bytes.
 * @param {string} name
 * @returns {string}
 */
export function validateCenterFileName(name) {
  if (typeof name !== 'string' || !isWellFormedString(name)) {
    throw invalidArgument('File name must be a valid UTF-8 string');
  }
  if (FORBIDDEN_FILE_NAME_CHAR_RE.test(name)) {
    throw invalidArgument('File name contains disallowed path, control, or bidi characters');
  }
  const normalized = name.normalize('NFC').trim();
  if (!normalized) {
    throw invalidArgument('File name must not be empty');
  }
  if (normalized === '.' || normalized === '..') {
    throw invalidArgument('File name cannot be "." or ".."');
  }
  if (FORBIDDEN_FILE_NAME_CHAR_RE.test(normalized)) {
    throw invalidArgument('File name contains disallowed path, control, or bidi characters');
  }
  if (utf8ByteLength(normalized) > CENTER_FILE_MAX_NAME_BYTES) {
    throw invalidArgument(`File name must be at most ${CENTER_FILE_MAX_NAME_BYTES} UTF-8 bytes`);
  }
  return normalized;
}

/**
 * Produces a cross-platform safe download filename from a display name.
 * Sanitizes unsafe OS characters, trailing dots/spaces, and Windows reserved device names
 * (CON, PRN, AUX, NUL, COM1-9, LPT1-9) while bounding UTF-8 length to 255 bytes.
 * @param {string} name
 * @returns {string}
 */
export function safeDownloadFileName(name) {
  if (typeof name !== 'string') {
    throw invalidArgument('File name must be a string');
  }
  let sanitized = toWellFormedString(name)
    .normalize('NFC')
    .replace(UNSAFE_DOWNLOAD_CHAR_RE, '_')
    .replace(/^[\s]+/, '')
    .replace(/[\s.]+$/, '');

  if (!sanitized || sanitized === '.' || sanitized === '..') {
    return DEFAULT_DOWNLOAD_FILE_NAME;
  }

  sanitized = guardWindowsReservedName(sanitized);

  if (utf8ByteLength(sanitized) > CENTER_FILE_MAX_NAME_BYTES) {
    const lastDot = sanitized.lastIndexOf('.');
    const ext = lastDot > 0 ? sanitized.slice(lastDot) : '';
    const extBytes = ext.length > 1 ? utf8ByteLength(ext) : 0;
    if (extBytes > 0 && extBytes <= MAX_PRESERVED_EXT_BYTES && extBytes < CENTER_FILE_MAX_NAME_BYTES) {
      const stem = truncateUtf8(sanitized.slice(0, lastDot), CENTER_FILE_MAX_NAME_BYTES - extBytes)
        .replace(/[\s.]+$/, '');
      sanitized = stem ? `${stem}${ext}` : truncateUtf8(sanitized, CENTER_FILE_MAX_NAME_BYTES);
    } else {
      sanitized = truncateUtf8(sanitized, CENTER_FILE_MAX_NAME_BYTES);
    }
    sanitized = sanitized.replace(/[\s.]+$/, '');
    if (!sanitized || sanitized === '.' || sanitized === '..') {
      return DEFAULT_DOWNLOAD_FILE_NAME;
    }
    sanitized = guardWindowsReservedName(sanitized);
    if (utf8ByteLength(sanitized) > CENTER_FILE_MAX_NAME_BYTES) {
      sanitized = truncateUtf8(sanitized, CENTER_FILE_MAX_NAME_BYTES).replace(/[\s.]+$/, '') || DEFAULT_DOWNLOAD_FILE_NAME;
    }
  }

  return sanitized;
}

/**
 * Flattens structured message bodyParts into canonical plain text:
 * text -> part.text, centerFile -> '@' + part.nameAtInsert.
 * @param {Array<{ type: 'text', text: string } | { type: 'centerFile', libraryId: string, fileId: string, nameAtInsert: string }>} bodyParts
 * @returns {string}
 */
export function flattenBodyParts(bodyParts) {
  if (!Array.isArray(bodyParts)) {
    throw invalidArgument('bodyParts must be an array');
  }
  let out = '';
  for (const part of bodyParts) {
    if (!isPlainObject(part)) {
      throw invalidArgument('Each bodyPart must be a plain object');
    }
    if (part.type === 'text') {
      if (typeof part.text !== 'string' || !isWellFormedString(part.text)) {
        throw invalidArgument('Text bodyPart must have a valid string text field');
      }
      out += part.text;
    } else if (part.type === 'centerFile') {
      if (typeof part.nameAtInsert !== 'string' || !isWellFormedString(part.nameAtInsert)) {
        throw invalidArgument('centerFile bodyPart must have a valid string nameAtInsert field');
      }
      out += `@${part.nameAtInsert}`;
    } else {
      throw invalidArgument('Unsupported bodyPart type');
    }
  }
  return out;
}

/**
 * Validates and normalizes structured message bodyParts:
 * merges adjacent text parts, strips empty text parts, validates UUIDs and nameAtInsert,
 * enforces reference (<= 16) and part (<= 64) caps, and optionally asserts exact match
 * against expectedText.
 * @param {Array<{ type: 'text', text: string } | { type: 'centerFile', libraryId: string, fileId: string, nameAtInsert: string }>} bodyParts
 * @param {string} [expectedText]
 * @returns {Array<{ type: 'text', text: string } | { type: 'centerFile', libraryId: string, fileId: string, nameAtInsert: string }>}
 */
export function normalizeBodyParts(bodyParts, expectedText) {
  if (!Array.isArray(bodyParts)) {
    throw invalidArgument('bodyParts must be an array');
  }
  if (bodyParts.length > CENTER_FILE_MAX_BODY_PARTS) {
    throw invalidArgument(`bodyParts must contain at most ${CENTER_FILE_MAX_BODY_PARTS} parts`);
  }
  if (expectedText !== undefined && (typeof expectedText !== 'string' || !isWellFormedString(expectedText))) {
    throw invalidArgument('expectedText must be a valid UTF-8 string');
  }

  const normalized = [];
  let refCount = 0;

  for (const part of bodyParts) {
    if (!isPlainObject(part)) {
      throw invalidArgument('Each bodyPart must be a plain object');
    }
    if (part.type === 'text') {
      for (const key of Object.keys(part)) {
        if (key !== 'type' && key !== 'text') {
          throw invalidArgument(`Unexpected property "${key}" on text bodyPart`);
        }
      }
      if (typeof part.text !== 'string' || !isWellFormedString(part.text)) {
        throw invalidArgument('Text bodyPart must have a valid string text field');
      }
      if (part.text.length === 0) {
        continue;
      }
      const prev = normalized[normalized.length - 1];
      if (prev && prev.type === 'text') {
        prev.text += part.text;
      } else {
        normalized.push({ type: 'text', text: part.text });
      }
    } else if (part.type === 'centerFile') {
      for (const key of Object.keys(part)) {
        if (key !== 'type' && key !== 'libraryId' && key !== 'fileId' && key !== 'nameAtInsert') {
          throw invalidArgument(`Unexpected property "${key}" on centerFile bodyPart`);
        }
      }
      if (!isUuid(part.libraryId)) {
        throw invalidArgument('centerFile.libraryId must be a valid UUID');
      }
      if (!isUuid(part.fileId)) {
        throw invalidArgument('centerFile.fileId must be a valid UUID');
      }
      const nameAtInsert = validateCenterFileName(part.nameAtInsert);
      refCount += 1;
      if (refCount > CENTER_FILE_MAX_BODY_PARTS_REFS) {
        throw invalidArgument(`bodyParts must contain at most ${CENTER_FILE_MAX_BODY_PARTS_REFS} centerFile references`);
      }
      normalized.push({
        type: 'centerFile',
        libraryId: part.libraryId,
        fileId: part.fileId,
        nameAtInsert,
      });
    } else {
      throw invalidArgument('Unsupported bodyPart type');
    }
  }

  if (normalized.length > CENTER_FILE_MAX_BODY_PARTS) {
    throw invalidArgument(`bodyParts must contain at most ${CENTER_FILE_MAX_BODY_PARTS} parts`);
  }

  if (expectedText !== undefined && flattenBodyParts(normalized) !== expectedText) {
    throw invalidArgument('Flattened bodyParts text does not match expected text');
  }

  return normalized;
}

/**
 * Extracts validated centerFile reference parts from bodyParts in order.
 * Returns an empty array when bodyParts is null or undefined.
 * @param {Array<{ type: 'text', text: string } | { type: 'centerFile', libraryId: string, fileId: string, nameAtInsert: string }> | null | undefined} bodyParts
 * @returns {Array<{ type: 'centerFile', libraryId: string, fileId: string, nameAtInsert: string }>}
 */
export function extractCenterFileRefs(bodyParts) {
  if (bodyParts === undefined || bodyParts === null) {
    return [];
  }
  if (!Array.isArray(bodyParts)) {
    throw invalidArgument('bodyParts must be an array');
  }
  const refs = [];
  for (const part of bodyParts) {
    if (!isPlainObject(part)) {
      throw invalidArgument('Each bodyPart must be a plain object');
    }
    if (part.type === 'text') {
      if (typeof part.text !== 'string' || !isWellFormedString(part.text)) {
        throw invalidArgument('Text bodyPart must have a valid string text field');
      }
      continue;
    }
    if (part.type === 'centerFile') {
      if (!isUuid(part.libraryId)) {
        throw invalidArgument('centerFile.libraryId must be a valid UUID');
      }
      if (!isUuid(part.fileId)) {
        throw invalidArgument('centerFile.fileId must be a valid UUID');
      }
      const nameAtInsert = validateCenterFileName(part.nameAtInsert);
      refs.push({
        type: 'centerFile',
        libraryId: part.libraryId,
        fileId: part.fileId,
        nameAtInsert,
      });
      continue;
    }
    throw invalidArgument('Unsupported bodyPart type');
  }
  return refs;
}
