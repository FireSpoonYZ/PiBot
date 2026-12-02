import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { chmod, open, rename, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CENTER_FILE_MCP_MAX_BYTES,
  CENTER_FILE_MCP_PART_MAX_BYTES,
  CENTER_FILES_SSE_EVENT,
  isUuid,
  validateCenterFileName,
} from '../center-contract/files.js';

const PREVIEW_TEXT_MAX_BYTES = 64 * 1024;
const SNIFF_CAPTURE_BYTES = PREVIEW_TEXT_MAX_BYTES + 4;
const IMAGE_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;
const IMAGE_PREVIEW_MAX_DIMENSION = 8192;
const IMAGE_PREVIEW_MAX_PIXELS = 25_000_000;

const MCP_UPLOAD_MAX_SESSIONS = 32;
const MCP_UPLOAD_MAX_SESSIONS_PER_GRANT = 4;
const MCP_UPLOAD_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const MCP_UPLOAD_SWEEP_INTERVAL_MS = 60 * 1000;

const OWNER_SSE_HEARTBEAT_MS = 15 * 1000;
const OWNER_SSE_MAX_LIFETIME_MS = 60 * 60 * 1000;
const OWNER_SSE_MAX_TOTAL = 64;
const OWNER_SSE_MAX_PER_SESSION = 16;

const TMP_PART_RE = /^\.tmp-[0-9a-f-]+\.part$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const ACTIVE_DOC_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/xml',
  'text/xml',
]);
const ACTIVE_HTML_EXT_RE = /\.(?:html?|xhtml|shtml|mht|mhtml)$/i;
const ACTIVE_SVG_EXT_RE = /\.svgz?$/i;
const ACTIVE_XML_EXT_RE = /\.(?:xml|xsl|xslt)$/i;
const ACTIVE_DOC_EXT_RE = /\.(?:html?|xhtml|shtml|mht|mhtml|svgz?|xml|xsl|xslt)$/i;

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function mapFsError(err) {
  if (err?.code === 'ENOSPC' || err?.code === 'EDQUOT') {
    return Object.assign(new Error('Server storage is full'), { code: 'STORAGE_FULL' });
  }
  return err;
}

function trimIncompleteUtf8Tail(buf) {
  if (buf.length === 0) return buf;
  const start = Math.max(0, buf.length - 4);
  for (let i = buf.length - 1; i >= start; i -= 1) {
    const byte = buf[i];
    if ((byte & 0xc0) !== 0x80) {
      if ((byte & 0x80) === 0) return buf;
      let expected = 0;
      if ((byte & 0xe0) === 0xc0) expected = 2;
      else if ((byte & 0xf0) === 0xe0) expected = 3;
      else if ((byte & 0xf8) === 0xf0) expected = 4;
      else return buf;
      const available = buf.length - i;
      return available < expected ? buf.subarray(0, i) : buf;
    }
  }
  return buf;
}

function containsBinaryControlBytes(buf) {
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b === 0x00 || b === 0x7f) return true;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d) return true;
  }
  return false;
}

function decodeSafeUtf8(buf, truncated) {
  const candidate = truncated ? trimIncompleteUtf8Tail(buf) : buf;
  if (containsBinaryControlBytes(candidate)) return null;
  try {
    return {
      text: UTF8_DECODER.decode(candidate),
      byteLength: candidate.length,
    };
  } catch {
    return null;
  }
}

function classifyActiveMarkupText(text) {
  const sample = text.replace(/^\uFEFF/, '').trimStart().slice(0, 1024);
  if (/^<svg(?:\s|>|\/|$)/i.test(sample)) return 'image/svg+xml';
  if (/^<\?xml\b/i.test(sample)) {
    return /<svg(?:\s|>|\/)/i.test(sample) ? 'image/svg+xml' : 'application/xml';
  }
  if (/^(?:<!doctype\s+html\b|<html(?:\s|>|$)|<head(?:\s|>|$)|<body(?:\s|>|$)|<script(?:\s|>|$)|<iframe(?:\s|>|$)|<object(?:\s|>|$)|<embed(?:\s|>|$)|<meta(?:\s|>|$)|<title(?:\s|>|$)|<style(?:\s|>|$)|<link(?:\s|>|$)|<form(?:\s|>|$))/i.test(sample)) {
    return 'text/html';
  }
  if (/^<!--[\s\S]*?-->\s*(?:<!doctype\s+html\b|<html(?:\s|>|$)|<head(?:\s|>|$)|<body(?:\s|>|$)|<script(?:\s|>|$)|<svg(?:\s|>|$))/i.test(sample)) {
    return /<svg(?:\s|>|$)/i.test(sample) ? 'image/svg+xml' : 'text/html';
  }
  if (/^<!doctype\b/i.test(sample)) return 'application/xml';
  return null;
}

function classifyActiveMarkupExtension(fileName) {
  if (typeof fileName !== 'string') return null;
  if (ACTIVE_SVG_EXT_RE.test(fileName)) return 'image/svg+xml';
  if (ACTIVE_HTML_EXT_RE.test(fileName)) return 'text/html';
  if (ACTIVE_XML_EXT_RE.test(fileName)) return 'application/xml';
  return null;
}

function detectBinaryMagic(buf, totalSize) {
  const len = buf.length;
  if (len === 0) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    len >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { kind: 'image', mime: 'image/png' };
  }

  // JPEG: FF D8 FF
  if (len >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { kind: 'image', mime: 'image/jpeg' };
  }

  // GIF87a / GIF89a
  if (
    len >= 6
    && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) {
    return { kind: 'image', mime: 'image/gif' };
  }

  // RIFF containers (WebP, WAV, AVI)
  if (len >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) {
    const fourcc = buf.toString('ascii', 8, 12);
    if (fourcc === 'WEBP') return { kind: 'image', mime: 'image/webp' };
    if (fourcc === 'WAVE') return { kind: 'media', mime: 'audio/wav' };
    if (fourcc === 'AVI ') return { kind: 'media', mime: 'video/x-msvideo' };
  }

  // PDF: %PDF-
  if (len >= 5 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46 && buf[4] === 0x2d) {
    return { kind: 'pdf', mime: 'application/pdf' };
  }

  // ZIP: PK\x03\x04, PK\x05\x06, PK\x07\x08
  if (
    len >= 4
    && buf[0] === 0x50 && buf[1] === 0x4b
    && ((buf[2] === 0x03 && buf[3] === 0x04)
      || (buf[2] === 0x05 && buf[3] === 0x06)
      || (buf[2] === 0x07 && buf[3] === 0x08))
  ) {
    return { kind: 'archive', mime: 'application/zip' };
  }

  // GZIP: 1F 8B 08
  if (len >= 3 && buf[0] === 0x1f && buf[1] === 0x8b && buf[2] === 0x08) {
    return { kind: 'archive', mime: 'application/gzip' };
  }

  // 7z: 37 7A BC AF 27 1C
  if (
    len >= 6
    && buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc
    && buf[3] === 0xaf && buf[4] === 0x27 && buf[5] === 0x1c
  ) {
    return { kind: 'archive', mime: 'application/x-7z-compressed' };
  }

  // RAR: Rar!\x1A\x07
  if (
    len >= 6
    && buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72
    && buf[3] === 0x21 && buf[4] === 0x1a && buf[5] === 0x07
  ) {
    return { kind: 'archive', mime: 'application/vnd.rar' };
  }

  // XZ: FD 37 7A 58 5A 00
  if (
    len >= 6
    && buf[0] === 0xfd && buf[1] === 0x37 && buf[2] === 0x7a
    && buf[3] === 0x58 && buf[4] === 0x5a && buf[5] === 0x00
  ) {
    return { kind: 'archive', mime: 'application/x-xz' };
  }

  // ZSTD: 28 B5 2F FD
  if (len >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd) {
    return { kind: 'archive', mime: 'application/zstd' };
  }

  // BZIP2: BZh[1-9] + pi block magic
  if (
    len >= 10
    && buf[0] === 0x42 && buf[1] === 0x5a && buf[2] === 0x68
    && buf[3] >= 0x31 && buf[3] <= 0x39
    && buf[4] === 0x31 && buf[5] === 0x41 && buf[6] === 0x59 && buf[7] === 0x26
    && buf[8] === 0x53 && buf[9] === 0x59
  ) {
    return { kind: 'archive', mime: 'application/x-bzip2' };
  }

  // POSIX ustar TAR
  if (len >= 262 && buf.toString('ascii', 257, 262) === 'ustar') {
    return { kind: 'archive', mime: 'application/x-tar' };
  }

  // ISO BMFF (MP4 / M4A / MOV / AVIF / HEIC)
  if (len >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = buf.toString('ascii', 8, 12);
    if (brand === 'avif' || brand === 'avis') return { kind: 'image', mime: 'image/avif' };
    if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'hevx' || brand === 'mif1' || brand === 'msf1') {
      return { kind: 'image', mime: 'image/heic' };
    }
    if (brand === 'M4A ' || brand === 'M4B ') return { kind: 'media', mime: 'audio/mp4' };
    if (brand === 'qt  ') return { kind: 'media', mime: 'video/quicktime' };
    return { kind: 'media', mime: 'video/mp4' };
  }

  // WebM / Matroska (EBML)
  if (len >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { kind: 'media', mime: 'video/webm' };
  }

  // OGG (version byte 0x00 avoids false positives on plain text)
  if (len >= 5 && buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53 && buf[4] === 0x00) {
    return { kind: 'media', mime: 'audio/ogg' };
  }

  // FLAC (first metadata block is mandatory STREAMINFO type 0)
  if (len >= 8 && buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43 && (buf[4] & 0x7f) === 0x00) {
    return { kind: 'media', mime: 'audio/flac' };
  }

  // MP3 (ID3v2 header with binary version + syncsafe size, or MPEG frame sync)
  if (
    (len >= 10
      && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33
      && (buf[3] === 0x02 || buf[3] === 0x03 || buf[3] === 0x04)
      && buf[4] === 0x00
      && (buf[6] & 0x80) === 0 && (buf[7] & 0x80) === 0 && (buf[8] & 0x80) === 0 && (buf[9] & 0x80) === 0)
    || (len >= 2 && buf[0] === 0xff && (buf[1] === 0xfb || buf[1] === 0xf3 || buf[1] === 0xf2 || buf[1] === 0xfa))
  ) {
    return { kind: 'media', mime: 'audio/mpeg' };
  }

  // AAC ADTS
  if (len >= 2 && buf[0] === 0xff && (buf[1] === 0xf1 || buf[1] === 0xf9)) {
    return { kind: 'media', mime: 'audio/aac' };
  }

  // BMP (exact header size check prevents false positives on ASCII text starting with "BM")
  if (
    len >= 14
    && buf[0] === 0x42 && buf[1] === 0x4d
    && buf.readUInt32LE(2) === totalSize
    && buf.readUInt16LE(6) === 0
    && buf.readUInt16LE(8) === 0
  ) {
    return { kind: 'image', mime: 'image/bmp' };
  }

  return null;
}

function detectFileType(headBuf, totalSize, fileName) {
  if (totalSize === 0 || headBuf.length === 0) {
    return { kind: 'other', mime: 'application/octet-stream' };
  }
  const binary = detectBinaryMagic(headBuf, totalSize);
  if (binary) return binary;

  const decoded = decodeSafeUtf8(headBuf, totalSize > headBuf.length);
  if (!decoded) {
    return { kind: 'other', mime: 'application/octet-stream' };
  }

  const activeByBytes = classifyActiveMarkupText(decoded.text);
  if (activeByBytes) {
    return { kind: 'other', mime: activeByBytes };
  }
  const activeByExt = classifyActiveMarkupExtension(fileName);
  if (activeByExt) {
    return { kind: 'other', mime: activeByExt };
  }
  return { kind: 'text', mime: 'text/plain' };
}

function inspectSafeImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > IMAGE_PREVIEW_MAX_BYTES) return null;

  // PNG: signature + IHDR chunk
  if (
    buf.length >= 24
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    const ihdrLen = buf.readUInt32BE(8);
    if (
      ihdrLen !== 13
      || buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52
    ) {
      return null;
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (
      width < 1 || height < 1
      || width > IMAGE_PREVIEW_MAX_DIMENSION
      || height > IMAGE_PREVIEW_MAX_DIMENSION
      || width * height > IMAGE_PREVIEW_MAX_PIXELS
    ) {
      return null;
    }
    return { mime: 'image/png', width, height };
  }

  // JPEG: SOI + marker walk to SOF
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let pos = 2;
    let segments = 0;
    while (pos < buf.length && segments < 4096) {
      if (buf[pos] !== 0xff) return null;
      while (pos < buf.length && buf[pos] === 0xff) pos += 1;
      if (pos >= buf.length) return null;
      const marker = buf[pos];
      pos += 1;
      segments += 1;
      if (marker === 0xd9 || marker === 0xda) return null;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (pos + 2 > buf.length) return null;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > buf.length) return null;
      const isSof = (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (segLen < 7) return null;
        const height = buf.readUInt16BE(pos + 3);
        const width = buf.readUInt16BE(pos + 5);
        if (
          width < 1 || height < 1
          || width > IMAGE_PREVIEW_MAX_DIMENSION
          || height > IMAGE_PREVIEW_MAX_DIMENSION
          || width * height > IMAGE_PREVIEW_MAX_PIXELS
        ) {
          return null;
        }
        return { mime: 'image/jpeg', width, height };
      }
      pos += segLen;
    }
    return null;
  }

  return null;
}

function derivePreviewKind(row) {
  if (!row) return 'none';
  if ((row.mime === 'image/jpeg' || row.mime === 'image/png') && row.sizeBytes > 0 && row.sizeBytes <= IMAGE_PREVIEW_MAX_BYTES) {
    return 'image';
  }
  if (row.kind === 'text' && row.mime === 'text/plain' && !ACTIVE_DOC_EXT_RE.test(row.name)) {
    return 'text';
  }
  return 'none';
}

function toPublicFile(libraryId, row) {
  return {
    fileId: row.fileId,
    libraryId,
    name: row.name,
    kind: row.kind,
    mime: row.mime,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    createdAt: row.createdAt,
    previewKind: derivePreviewKind(row),
  };
}

function decodeStrictBase64Part(value) {
  if (typeof value !== 'string') fail('INVALID_ARGUMENT', 'dataBase64 must be a string');
  if (value.length === 0) return Buffer.alloc(0);
  if (value.length % 4 !== 0 || !BASE64_RE.test(value)) {
    fail('INVALID_ARGUMENT', 'dataBase64 must be canonical base64');
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const decodedLength = (value.length / 4) * 3 - padding;
  if (decodedLength > CENTER_FILE_MCP_PART_MAX_BYTES) {
    fail('INVALID_ARGUMENT', `Part exceeds maximum ${CENTER_FILE_MCP_PART_MAX_BYTES} bytes`);
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.length !== decodedLength || buf.toString('base64') !== value) {
    fail('INVALID_ARGUMENT', 'dataBase64 must be canonical base64');
  }
  return buf;
}

async function writeFullBuffer(handle, chunk, position) {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(
      chunk,
      offset,
      chunk.length - offset,
      position === undefined ? undefined : position + offset,
    );
    if (bytesWritten <= 0) fail('STORAGE_FULL', 'Failed to write file bytes');
    offset += bytesWritten;
  }
}

async function readUpTo(handle, position, maxBytes) {
  const buf = Buffer.alloc(maxBytes);
  let total = 0;
  while (total < maxBytes) {
    const { bytesRead } = await handle.read(buf, total, maxBytes - total, position + total);
    if (bytesRead <= 0) break;
    total += bytesRead;
  }
  return buf.subarray(0, total);
}

/**
 * Center Files service: authoritative disk storage under <dataRoot>/center-files,
 * single-process in-flight quota accounting, byte-magic classification, safe previews,
 * bounded MCP sequential chunk sessions, and Owner/Host SSE invalidation.
 */
export function openCenterFiles({ dataRoot, store, notifyAll }) {
  if (typeof dataRoot !== 'string' || !dataRoot) throw new Error('dataRoot is required');
  if (!store) throw new Error('store is required');

  const storageDir = join(dataRoot, 'center-files');
  mkdirSync(storageDir, { recursive: true, mode: 0o700 });
  try { chmodSync(storageDir, 0o700); } catch { /* Best-effort POSIX permission tightening. */ }

  // Sweep leftover staging files from any prior crash before serving traffic.
  for (const entry of readdirSync(storageDir)) {
    if (TMP_PART_RE.test(entry)) {
      rmSync(join(storageDir, entry), { force: true });
    }
  }

  let closed = false;
  let inFlightBytes = 0;
  const mcpUploads = new Map();
  const ownerStreams = new Map();
  let totalOwnerStreams = 0;

  function assertOpen() {
    if (closed) fail('INVALID_STATE', 'Center files service is closed');
  }

  function filePathFor(fileId) {
    if (typeof fileId !== 'string' || !isUuid(fileId)) {
      fail('FILE_NOT_FOUND', 'File not found');
    }
    return join(storageDir, fileId);
  }

  function emitFilesChanged() {
    const payload = `event: ${CENTER_FILES_SSE_EVENT}\ndata: {}\n\n`;
    for (const set of ownerStreams.values()) {
      for (const stream of [...set]) {
        try {
          if (!stream.raw.writableEnded && !stream.raw.destroyed) {
            stream.raw.write(payload);
          }
        } catch {
          stream.teardown(true);
        }
      }
    }
    try {
      notifyAll?.(CENTER_FILES_SSE_EVENT);
    } catch { /* Best-effort host SSE notification. */ }
  }

  async function abortMcpSession(session) {
    if (!session) return;
    mcpUploads.delete(session.uploadId);
    if (session.reservedBytes > 0) {
      inFlightBytes = Math.max(0, inFlightBytes - session.reservedBytes);
      session.reservedBytes = 0;
    }
    const handle = session.handle;
    session.handle = null;
    if (handle) {
      await handle.close().catch(() => {});
    }
    if (session.tmpPath) {
      const pathToRemove = session.tmpPath;
      session.tmpPath = null;
      await rm(pathToRemove, { force: true }).catch(() => {});
    }
  }

  function sweepExpiredMcpUploads(now = Date.now()) {
    for (const session of [...mcpUploads.values()]) {
      if (!session.busy && now - session.lastActiveAt > MCP_UPLOAD_IDLE_TIMEOUT_MS) {
        void abortMcpSession(session);
      }
    }
  }

  const sweepTimer = setInterval(() => sweepExpiredMcpUploads(), MCP_UPLOAD_SWEEP_INTERVAL_MS);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

  function getPolicy() {
    assertOpen();
    const policy = store.getFilePolicy();
    const usedBytes = store.sumCenterFileBytes();
    return {
      libraryId: policy.libraryId,
      maxFileBytes: policy.maxFileBytes,
      quotaBytes: policy.quotaBytes,
      usedBytes,
      inFlightBytes,
      revision: policy.revision,
    };
  }

  function setPolicy(input) {
    assertOpen();
    const updated = store.setFilePolicy(input, { inFlightBytes });
    emitFilesChanged();
    return {
      libraryId: updated.libraryId,
      maxFileBytes: updated.maxFileBytes,
      quotaBytes: updated.quotaBytes,
      usedBytes: updated.usedBytes,
      inFlightBytes,
      revision: updated.revision,
    };
  }

  function listFiles(params = {}) {
    assertOpen();
    const result = store.listCenterFiles(params);
    return {
      libraryId: result.libraryId,
      items: result.items.map((row) => toPublicFile(result.libraryId, row)),
      nextCursor: result.nextCursor,
    };
  }

  function getFile(fileId) {
    assertOpen();
    if (typeof fileId !== 'string' || !isUuid(fileId)) {
      fail('FILE_NOT_FOUND', 'File not found');
    }
    const row = store.getCenterFile(fileId);
    if (!row) fail('FILE_NOT_FOUND', 'File not found');
    const { libraryId } = store.getFilePolicy();
    return { libraryId, file: toPublicFile(libraryId, row) };
  }

  function resolveFiles(ids) {
    assertOpen();
    const result = store.resolveCenterFiles(ids);
    return {
      libraryId: result.libraryId,
      items: result.items.map(({ fileId, file }) => (
        file
          ? { fileId, status: 'active', file: toPublicFile(result.libraryId, file) }
          : { fileId, status: 'not_found' }
      )),
    };
  }

  async function uploadStream({ name, stream, wasTruncated, signal, assertStillAuthorized }) {
    assertOpen();
    const normalizedName = validateCenterFileName(name);
    if (signal?.aborted) fail('CANCELLED', 'Upload cancelled');

    const tmpPath = join(storageDir, `.tmp-${randomUUID()}.part`);
    let handle = null;
    let activeTmpPath = tmpPath;
    let reservedBytes = 0;
    let released = false;
    let written = 0;
    const hash = createHash('sha256');
    const headChunks = [];
    let headLen = 0;

    function releaseReserved() {
      if (!released) {
        inFlightBytes = Math.max(0, inFlightBytes - reservedBytes);
        reservedBytes = 0;
        released = true;
      }
    }

    try {
      handle = await open(tmpPath, 'wx', 0o600);
      for await (const rawChunk of stream) {
        if (signal?.aborted || closed) fail('CANCELLED', 'Upload cancelled');
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (chunk.length === 0) continue;

        // Synchronous quota & size admission before any async write.
        const currentPolicy = store.getFilePolicy();
        const usedBytes = store.sumCenterFileBytes();
        if (written + chunk.length > currentPolicy.maxFileBytes) {
          fail('FILE_TOO_LARGE', 'File exceeds maximum allowed size');
        }
        if (usedBytes + inFlightBytes + chunk.length > currentPolicy.quotaBytes) {
          fail('FILE_QUOTA_EXCEEDED', 'File storage quota exceeded');
        }
        inFlightBytes += chunk.length;
        reservedBytes += chunk.length;
        written += chunk.length;

        hash.update(chunk);
        if (headLen < SNIFF_CAPTURE_BYTES) {
          const take = Math.min(chunk.length, SNIFF_CAPTURE_BYTES - headLen);
          headChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
          headLen += take;
        }
        await writeFullBuffer(handle, chunk);
      }

      if (signal?.aborted || closed) fail('CANCELLED', 'Upload cancelled');
      if (wasTruncated?.()) {
        fail('FILE_TOO_LARGE', 'File exceeds maximum allowed size');
      }

      await handle.close();
      handle = null;

      if (typeof assertStillAuthorized === 'function') {
        await assertStillAuthorized();
      }
      if (signal?.aborted || closed) fail('CANCELLED', 'Upload cancelled');

      const headBuf = headChunks.length > 0 ? Buffer.concat(headChunks) : Buffer.alloc(0);
      const { kind, mime } = detectFileType(headBuf, written, normalizedName);
      const fileId = randomUUID();
      const finalPath = join(storageDir, fileId);

      await rename(activeTmpPath, finalPath);
      activeTmpPath = null;
      await chmod(finalPath, 0o600).catch(() => {});

      const otherInFlightBytes = Math.max(0, inFlightBytes - reservedBytes);
      let inserted;
      try {
        inserted = store.insertCenterFile(
          {
            fileId,
            name: normalizedName,
            kind,
            mime,
            sizeBytes: written,
            sha256: hash.digest('hex'),
            createdAt: new Date().toISOString(),
          },
          { checkQuota: true, otherInFlightBytes },
        );
      } catch (dbErr) {
        await rm(finalPath, { force: true }).catch(() => {});
        throw dbErr;
      }

      releaseReserved();
      emitFilesChanged();
      return {
        libraryId: inserted.libraryId,
        file: toPublicFile(inserted.libraryId, inserted.file),
      };
    } catch (err) {
      releaseReserved();
      if (handle) {
        await handle.close().catch(() => {});
        handle = null;
      }
      if (activeTmpPath) {
        await rm(activeTmpPath, { force: true }).catch(() => {});
        activeTmpPath = null;
      }
      throw mapFsError(err);
    }
  }

  async function openContent(fileId, { headOnly = false } = {}) {
    assertOpen();
    if (typeof fileId !== 'string' || !isUuid(fileId)) {
      fail('FILE_NOT_FOUND', 'File not found');
    }
    const row = store.getCenterFile(fileId);
    if (!row) fail('FILE_NOT_FOUND', 'File not found');
    const filePath = filePathFor(row.fileId);

    let handle;
    try {
      handle = await open(filePath, 'r');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        // Row exists in SQLite while blob is missing on disk: do NOT pretend deleted (404).
        fail('INTERNAL_ERROR', 'File content is unavailable');
      }
      throw err;
    }

    let info;
    try {
      info = await handle.stat();
      if (!info.isFile()) {
        fail('INTERNAL_ERROR', 'File content is unavailable');
      }
    } catch (err) {
      await handle.close().catch(() => {});
      throw err;
    }

    const { libraryId } = store.getFilePolicy();
    const contentType = ACTIVE_DOC_MIMES.has(row.mime) ? 'application/octet-stream' : row.mime;
    const result = {
      libraryId,
      file: toPublicFile(libraryId, row),
      sizeBytes: info.size,
      etag: `"${row.sha256}"`,
      contentType,
    };

    if (headOnly) {
      await handle.close().catch(() => {});
      return result;
    }

    const stream = handle.createReadStream({ autoClose: true });
    return { ...result, stream };
  }

  async function previewFile(fileId) {
    assertOpen();
    if (typeof fileId !== 'string' || !isUuid(fileId)) {
      fail('FILE_NOT_FOUND', 'File not found');
    }
    const row = store.getCenterFile(fileId);
    if (!row) fail('FILE_NOT_FOUND', 'File not found');
    const { libraryId } = store.getFilePolicy();
    const expectedKind = derivePreviewKind(row);
    if (expectedKind === 'none') {
      return { libraryId, fileId: row.fileId, previewKind: 'none' };
    }

    const filePath = filePathFor(row.fileId);
    let handle;
    try {
      handle = await open(filePath, 'r');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        fail('INTERNAL_ERROR', 'File content is unavailable');
      }
      throw err;
    }

    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        return { libraryId, fileId: row.fileId, previewKind: 'none' };
      }

      if (expectedKind === 'text') {
        if (info.size === 0) {
          return { libraryId, fileId: row.fileId, previewKind: 'none' };
        }
        const readCap = Math.min(info.size, PREVIEW_TEXT_MAX_BYTES);
        const sample = await readUpTo(handle, 0, readCap);
        if (detectBinaryMagic(sample, info.size)) {
          return { libraryId, fileId: row.fileId, previewKind: 'none' };
        }
        const decoded = decodeSafeUtf8(sample, info.size > sample.length);
        if (!decoded) {
          return { libraryId, fileId: row.fileId, previewKind: 'none' };
        }
        if (classifyActiveMarkupText(decoded.text) || classifyActiveMarkupExtension(row.name)) {
          return { libraryId, fileId: row.fileId, previewKind: 'none' };
        }
        return {
          libraryId,
          fileId: row.fileId,
          previewKind: 'text',
          text: decoded.text,
          truncated: info.size > decoded.byteLength,
        };
      }

      if (expectedKind === 'image') {
        if (info.size <= 0 || info.size > IMAGE_PREVIEW_MAX_BYTES) {
          return { libraryId, fileId: row.fileId, previewKind: 'none' };
        }
        const buffer = await readUpTo(handle, 0, info.size);
        if (buffer.length !== info.size) {
          return { libraryId, fileId: row.fileId, previewKind: 'none' };
        }
        const verified = inspectSafeImage(buffer);
        if (!verified) {
          return { libraryId, fileId: row.fileId, previewKind: 'none' };
        }
        return {
          libraryId,
          fileId: row.fileId,
          previewKind: 'image',
          mime: verified.mime,
          width: verified.width,
          height: verified.height,
          sizeBytes: buffer.length,
          buffer,
        };
      }

      return { libraryId, fileId: row.fileId, previewKind: 'none' };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  function renameFile(fileId, newName) {
    assertOpen();
    const renamed = store.renameCenterFile(fileId, newName);
    emitFilesChanged();
    return {
      libraryId: renamed.libraryId,
      file: toPublicFile(renamed.libraryId, renamed.file),
    };
  }

  async function deleteFile(fileId) {
    assertOpen();
    if (typeof fileId !== 'string' || !isUuid(fileId)) {
      fail('FILE_NOT_FOUND', 'File not found');
    }
    const existing = store.getCenterFile(fileId);
    if (!existing) fail('FILE_NOT_FOUND', 'File not found');

    const filePath = filePathFor(existing.fileId);
    try {
      await unlink(filePath);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        // Retry path when a previous unlink succeeded before the DB delete completed.
      } else if (
        err?.code === 'EBUSY'
        || err?.code === 'EPERM'
        || err?.code === 'EACCES'
        || err?.code === 'ETXTBSY'
      ) {
        fail('FILE_IN_USE', 'File is currently in use');
      } else {
        throw err;
      }
    }

    const deleted = store.deleteCenterFile(existing.fileId);
    emitFilesChanged();
    return {
      libraryId: deleted.libraryId,
      fileId: deleted.file.fileId,
      deleted: true,
    };
  }

  async function uploadPart(actor, input) {
    assertOpen();
    if (
      !actor
      || actor.kind !== 'oauth'
      || typeof actor.clientId !== 'string' || !actor.clientId
      || typeof actor.grantId !== 'string' || !actor.grantId
    ) {
      fail('UNAUTHENTICATED', 'Verified OAuth grant identity is required');
    }
    if (!isPlainObject(input)) fail('INVALID_ARGUMENT', 'Expected upload part input object');

    const { uploadId, name, offset, dataBase64, final, expectedSha256 } = input;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      fail('INVALID_ARGUMENT', 'offset must be a non-negative integer');
    }
    if (typeof final !== 'boolean') {
      fail('INVALID_ARGUMENT', 'final must be a boolean');
    }
    if (expectedSha256 !== undefined) {
      if (typeof expectedSha256 !== 'string' || !SHA256_HEX_RE.test(expectedSha256)) {
        fail('INVALID_ARGUMENT', 'expectedSha256 must be a 64-character hex SHA-256');
      }
      if (!final) {
        fail('INVALID_ARGUMENT', 'expectedSha256 is only allowed when final is true');
      }
    }

    const chunk = decodeStrictBase64Part(dataBase64);
    sweepExpiredMcpUploads();

    let session;
    let isNewSession = false;

    if (uploadId === undefined) {
      if (offset !== 0) {
        fail('FILE_CONFLICT', 'Initial upload part must start at offset 0');
      }
      const normalizedName = validateCenterFileName(name);
      if (mcpUploads.size >= MCP_UPLOAD_MAX_SESSIONS) {
        fail('RATE_LIMITED', 'Too many concurrent MCP file uploads');
      }
      let grantSessions = 0;
      for (const existing of mcpUploads.values()) {
        if (existing.clientId === actor.clientId && existing.grantId === actor.grantId) {
          grantSessions += 1;
        }
      }
      if (grantSessions >= MCP_UPLOAD_MAX_SESSIONS_PER_GRANT) {
        fail('RATE_LIMITED', 'Too many concurrent MCP file uploads for this authorization');
      }
      const newUploadId = randomUUID();
      const tmpPath = join(storageDir, `.tmp-${randomUUID()}.part`);
      let handle;
      try {
        handle = await open(tmpPath, 'wx', 0o600);
      } catch (err) {
        throw mapFsError(err);
      }
      session = {
        uploadId: newUploadId,
        clientId: actor.clientId,
        grantId: actor.grantId,
        name: normalizedName,
        tmpPath,
        handle,
        written: 0,
        reservedBytes: 0,
        hash: createHash('sha256'),
        headChunks: [],
        headLen: 0,
        lastActiveAt: Date.now(),
        busy: false,
      };
      mcpUploads.set(newUploadId, session);
      isNewSession = true;
    } else {
      if (typeof uploadId !== 'string' || !isUuid(uploadId)) {
        fail('FILE_NOT_FOUND', 'Upload session not found');
      }
      session = mcpUploads.get(uploadId);
      if (!session) fail('FILE_NOT_FOUND', 'Upload session not found or expired');
      if (session.clientId !== actor.clientId || session.grantId !== actor.grantId) {
        fail('FORBIDDEN', 'Upload session belongs to another OAuth authorization');
      }
      if (name !== undefined && validateCenterFileName(name) !== session.name) {
        fail('FILE_CONFLICT', 'Upload file name does not match session');
      }
      if (session.busy) {
        fail('FILE_CONFLICT', 'Upload session is busy');
      }
      if (offset !== session.written) {
        fail('FILE_CONFLICT', 'Upload offset must equal received bytes');
      }
    }

    session.busy = true;
    try {
      // Synchronous admission checks before async write.
      const policy = store.getFilePolicy();
      const nextTotal = session.written + chunk.length;
      if (nextTotal > policy.maxFileBytes) {
        await abortMcpSession(session);
        fail('FILE_TOO_LARGE', 'File exceeds maximum allowed size');
      }
      if (nextTotal > CENTER_FILE_MCP_MAX_BYTES) {
        await abortMcpSession(session);
        fail('MCP_TRANSFER_TOO_LARGE', 'File exceeds MCP transfer size limit');
      }
      const usedBytes = store.sumCenterFileBytes();
      if (usedBytes + inFlightBytes + chunk.length > policy.quotaBytes) {
        await abortMcpSession(session);
        fail('FILE_QUOTA_EXCEEDED', 'File storage quota exceeded');
      }

      if (chunk.length > 0) {
        inFlightBytes += chunk.length;
        session.reservedBytes += chunk.length;
        try {
          await writeFullBuffer(session.handle, chunk, session.written);
        } catch (err) {
          await abortMcpSession(session);
          throw mapFsError(err);
        }
        session.written += chunk.length;
        session.hash.update(chunk);
        if (session.headLen < SNIFF_CAPTURE_BYTES) {
          const take = Math.min(chunk.length, SNIFF_CAPTURE_BYTES - session.headLen);
          session.headChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
          session.headLen += take;
        }
      }

      session.lastActiveAt = Date.now();

      if (!final) {
        session.busy = false;
        return {
          uploadId: session.uploadId,
          receivedBytes: session.written,
          nextOffset: session.written,
          complete: false,
        };
      }

      // Finalize upload: verify sha256, rename to authoritative fileId, commit SQLite row.
      mcpUploads.delete(session.uploadId);
      let finalPath = null;
      try {
        if (closed) fail('INVALID_STATE', 'Center files service is closed');
        const handle = session.handle;
        session.handle = null;
        if (handle) await handle.close();

        const actualSha256 = session.hash.digest('hex');
        if (expectedSha256 !== undefined && expectedSha256.toLowerCase() !== actualSha256) {
          fail('VALIDATION_FAILED', 'Uploaded file SHA-256 does not match expectedSha256');
        }

        const headBuf = session.headChunks.length > 0 ? Buffer.concat(session.headChunks) : Buffer.alloc(0);
        const { kind, mime } = detectFileType(headBuf, session.written, session.name);
        const fileId = randomUUID();
        finalPath = join(storageDir, fileId);
        const stagingPath = session.tmpPath;
        session.tmpPath = null;

        try {
          await rename(stagingPath, finalPath);
        } catch (err) {
          await rm(stagingPath, { force: true }).catch(() => {});
          finalPath = null;
          throw mapFsError(err);
        }
        await chmod(finalPath, 0o600).catch(() => {});

        const otherInFlightBytes = Math.max(0, inFlightBytes - session.reservedBytes);
        const inserted = store.insertCenterFile(
          {
            fileId,
            name: session.name,
            kind,
            mime,
            sizeBytes: session.written,
            sha256: actualSha256,
            createdAt: new Date().toISOString(),
          },
          { checkQuota: true, otherInFlightBytes },
        );

        inFlightBytes = Math.max(0, inFlightBytes - session.reservedBytes);
        session.reservedBytes = 0;
        emitFilesChanged();
        return {
          uploadId: session.uploadId,
          complete: true,
          libraryId: inserted.libraryId,
          file: toPublicFile(inserted.libraryId, inserted.file),
        };
      } catch (err) {
        if (finalPath) await rm(finalPath, { force: true }).catch(() => {});
        await abortMcpSession(session);
        throw err;
      }
    } catch (err) {
      if (isNewSession && mcpUploads.has(session.uploadId)) {
        await abortMcpSession(session);
      } else if (mcpUploads.has(session.uploadId)) {
        session.busy = false;
      }
      throw err;
    }
  }

  async function downloadPart(input) {
    assertOpen();
    if (!isPlainObject(input)) fail('INVALID_ARGUMENT', 'Expected download part input object');
    const { fileId, offset, limit } = input;
    if (typeof fileId !== 'string' || !isUuid(fileId)) {
      fail('FILE_NOT_FOUND', 'File not found');
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      fail('INVALID_ARGUMENT', 'offset must be a non-negative integer');
    }
    let chunkLimit = CENTER_FILE_MCP_PART_MAX_BYTES;
    if (limit !== undefined) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > CENTER_FILE_MCP_PART_MAX_BYTES) {
        fail('INVALID_ARGUMENT', `limit must be an integer between 1 and ${CENTER_FILE_MCP_PART_MAX_BYTES}`);
      }
      chunkLimit = limit;
    }

    const row = store.getCenterFile(fileId);
    if (!row) fail('FILE_NOT_FOUND', 'File not found');

    const policy = store.getFilePolicy();
    const effectiveMax = Math.min(policy.maxFileBytes, CENTER_FILE_MCP_MAX_BYTES);
    if (row.sizeBytes > effectiveMax) {
      fail('MCP_TRANSFER_TOO_LARGE', 'File exceeds MCP transfer size limit');
    }
    if (offset > row.sizeBytes) {
      fail('INVALID_ARGUMENT', 'offset exceeds file size');
    }

    const filePath = filePathFor(row.fileId);
    let handle;
    try {
      handle = await open(filePath, 'r');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        fail('INTERNAL_ERROR', 'File content is unavailable');
      }
      throw err;
    }

    try {
      const info = await handle.stat();
      if (!info.isFile()) fail('INTERNAL_ERROR', 'File content is unavailable');
      if (info.size > effectiveMax) {
        fail('MCP_TRANSFER_TOO_LARGE', 'File exceeds MCP transfer size limit');
      }
      if (offset > info.size) {
        fail('INVALID_ARGUMENT', 'offset exceeds file size');
      }
      const remaining = Math.max(0, info.size - offset);
      const toRead = Math.min(chunkLimit, remaining);
      const data = toRead > 0 ? await readUpTo(handle, offset, toRead) : Buffer.alloc(0);
      const nextOffset = offset + data.length;
      const eof = nextOffset >= info.size;
      return {
        libraryId: policy.libraryId,
        fileId: row.fileId,
        name: row.name,
        mime: row.mime,
        sizeBytes: info.size,
        sha256: row.sha256,
        offset,
        nextOffset,
        eof,
        dataBase64: data.toString('base64'),
      };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  function canAcceptOwnerEventStream(ownerSessionId) {
    if (closed || typeof ownerSessionId !== 'string' || !ownerSessionId) return false;
    if (totalOwnerStreams >= OWNER_SSE_MAX_TOTAL) return false;
    const existing = ownerStreams.get(ownerSessionId);
    if (existing && existing.size >= OWNER_SSE_MAX_PER_SESSION) return false;
    return true;
  }

  function subscribeOwnerEvents(ownerSessionId, rawResponse) {
    assertOpen();
    if (typeof ownerSessionId !== 'string' || !ownerSessionId) {
      fail('UNAUTHENTICATED', 'Owner session is required');
    }
    if (!canAcceptOwnerEventStream(ownerSessionId)) {
      fail('RATE_LIMITED', 'Too many open file event streams');
    }

    rawResponse.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'private, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    rawResponse.write('event: heartbeat\ndata: {}\n\n');

    let set = ownerStreams.get(ownerSessionId);
    if (!set) {
      set = new Set();
      ownerStreams.set(ownerSessionId, set);
    }

    let cleaned = false;
    const stream = {
      raw: rawResponse,
      heartbeatTimer: null,
      lifetimeTimer: null,
      teardown(endResponse) {
        if (cleaned) return;
        cleaned = true;
        if (stream.heartbeatTimer) clearInterval(stream.heartbeatTimer);
        if (stream.lifetimeTimer) clearTimeout(stream.lifetimeTimer);
        if (set.delete(stream)) {
          totalOwnerStreams = Math.max(0, totalOwnerStreams - 1);
          if (set.size === 0) ownerStreams.delete(ownerSessionId);
        }
        if (endResponse && !rawResponse.writableEnded && !rawResponse.destroyed) {
          try { rawResponse.end(); } catch { /* ignore */ }
        }
      },
    };

    set.add(stream);
    totalOwnerStreams += 1;

    stream.heartbeatTimer = setInterval(() => {
      if (closed || rawResponse.writableEnded || rawResponse.destroyed) {
        stream.teardown(true);
        return;
      }
      try {
        rawResponse.write('event: heartbeat\ndata: {}\n\n');
      } catch {
        stream.teardown(true);
      }
    }, OWNER_SSE_HEARTBEAT_MS);
    if (typeof stream.heartbeatTimer.unref === 'function') stream.heartbeatTimer.unref();

    stream.lifetimeTimer = setTimeout(() => {
      stream.teardown(true);
    }, OWNER_SSE_MAX_LIFETIME_MS);
    if (typeof stream.lifetimeTimer.unref === 'function') stream.lifetimeTimer.unref();

    rawResponse.on('error', () => {
      stream.teardown(false);
      if (!rawResponse.destroyed) rawResponse.destroy();
    });
    rawResponse.on('close', () => {
      stream.teardown(false);
    });
  }

  function closeOwnerSession(ownerSessionId) {
    if (typeof ownerSessionId !== 'string' || !ownerSessionId) return;
    const set = ownerStreams.get(ownerSessionId);
    if (!set) return;
    for (const stream of [...set]) {
      stream.teardown(true);
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(sweepTimer);
    for (const set of [...ownerStreams.values()]) {
      for (const stream of [...set]) {
        stream.teardown(true);
      }
    }
    ownerStreams.clear();
    totalOwnerStreams = 0;

    const pending = [...mcpUploads.values()];
    for (const session of pending) {
      await abortMcpSession(session);
    }
    mcpUploads.clear();
  }

  return {
    storageDir,
    getInFlightBytes: () => inFlightBytes,
    getPolicy,
    setPolicy,
    listFiles,
    getFile,
    resolveFiles,
    uploadStream,
    openContent,
    previewFile,
    renameFile,
    deleteFile,
    uploadPart,
    downloadPart,
    canAcceptOwnerEventStream,
    subscribeOwnerEvents,
    closeOwnerSession,
    close,
  };
}
