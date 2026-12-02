import { randomUUID } from 'node:crypto';
import {
  CENTER_FILE_DEFAULT_MAX_BYTES,
  CENTER_FILE_DEFAULT_QUOTA_BYTES,
  CENTER_FILE_KINDS,
  isUuid,
  validateCenterFileName,
} from '../../center-contract/files.js';

const MAX_POLICY_BYTES = Number.MAX_SAFE_INTEGER - 1;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_RESOLVE_IDS = 32;
const MAX_SEARCH_LENGTH = 256;
const MAX_CURSOR_LENGTH = 512;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const KIND_SET = new Set(CENTER_FILE_KINDS);

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function mapFileRow(row) {
  if (!row) return null;
  return {
    fileId: row.file_id,
    name: row.name,
    kind: row.kind,
    mime: row.mime,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    createdAt: row.created_at,
  };
}

function mapPolicyRow(row) {
  return {
    libraryId: row.library_id,
    maxFileBytes: Number(row.max_file_bytes),
    quotaBytes: Number(row.quota_bytes),
    revision: Number(row.revision),
  };
}

function encodeCursor(item) {
  return Buffer.from(
    JSON.stringify({ createdAt: item.createdAt, fileId: item.fileId }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    fail('INVALID_ARGUMENT', 'Invalid cursor');
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    fail('INVALID_ARGUMENT', 'Invalid cursor');
  }
  if (!isPlainObject(parsed)) fail('INVALID_ARGUMENT', 'Invalid cursor');
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || !keys.includes('createdAt') || !keys.includes('fileId')) {
    fail('INVALID_ARGUMENT', 'Invalid cursor');
  }
  if (typeof parsed.createdAt !== 'string' || parsed.createdAt.length === 0 || parsed.createdAt.length > 64) {
    fail('INVALID_ARGUMENT', 'Invalid cursor');
  }
  if (!isUuid(parsed.fileId)) {
    fail('INVALID_ARGUMENT', 'Invalid cursor');
  }
  return { createdAt: parsed.createdAt, fileId: parsed.fileId };
}

/**
 * SQLite store for Center Files metadata and storage policy.
 * None of these operations bump metadata.config_revision, so device execution
 * snapshots and Bot runtimes are never invalidated by file mutations.
 */
export function centerFilesStore(db, transaction) {
  function ensurePolicyRow() {
    const row = db
      .prepare('SELECT library_id, max_file_bytes, quota_bytes, revision FROM center_file_policy WHERE id = 1')
      .get();
    if (row) return mapPolicyRow(row);
    return transaction(() => {
      const existing = db
        .prepare('SELECT library_id, max_file_bytes, quota_bytes, revision FROM center_file_policy WHERE id = 1')
        .get();
      if (existing) return mapPolicyRow(existing);
      const libraryId = randomUUID();
      db.prepare(
        'INSERT INTO center_file_policy (id, library_id, max_file_bytes, quota_bytes, revision) VALUES (1, ?, ?, ?, 0)',
      ).run(libraryId, CENTER_FILE_DEFAULT_MAX_BYTES, CENTER_FILE_DEFAULT_QUOTA_BYTES);
      return {
        libraryId,
        maxFileBytes: CENTER_FILE_DEFAULT_MAX_BYTES,
        quotaBytes: CENTER_FILE_DEFAULT_QUOTA_BYTES,
        revision: 0,
      };
    });
  }

  function sumBytes() {
    const row = db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM center_files').get();
    return Number(row?.total ?? 0);
  }

  return {
    getFilePolicy() {
      return ensurePolicyRow();
    },

    setFilePolicy(input, { inFlightBytes = 0 } = {}) {
      if (!isPlainObject(input)) fail('INVALID_ARGUMENT', 'Policy input must be an object');
      const { maxFileBytes, quotaBytes, expectedRevision } = input;
      if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1 || maxFileBytes > MAX_POLICY_BYTES) {
        fail('INVALID_ARGUMENT', 'maxFileBytes must be a positive safe integer');
      }
      if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1 || quotaBytes > MAX_POLICY_BYTES) {
        fail('INVALID_ARGUMENT', 'quotaBytes must be a positive safe integer');
      }
      if (maxFileBytes > quotaBytes) {
        fail('INVALID_ARGUMENT', 'maxFileBytes cannot exceed quotaBytes');
      }
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        fail('INVALID_ARGUMENT', 'expectedRevision must be a non-negative integer');
      }
      if (!Number.isSafeInteger(inFlightBytes) || inFlightBytes < 0) {
        fail('INVALID_ARGUMENT', 'inFlightBytes must be a non-negative integer');
      }
      return transaction(() => {
        const current = ensurePolicyRow();
        if (current.revision !== expectedRevision) {
          fail('REVISION_CONFLICT', 'File policy revision does not match');
        }
        const usedBytes = sumBytes();
        if (quotaBytes < usedBytes + inFlightBytes) {
          fail('FILE_CONFLICT', 'quotaBytes cannot be lower than currently used plus in-flight bytes');
        }
        const nextRevision = current.revision + 1;
        db.prepare(
          'UPDATE center_file_policy SET max_file_bytes = ?, quota_bytes = ?, revision = ? WHERE id = 1',
        ).run(maxFileBytes, quotaBytes, nextRevision);
        return {
          libraryId: current.libraryId,
          maxFileBytes,
          quotaBytes,
          usedBytes,
          revision: nextRevision,
        };
      });
    },

    sumCenterFileBytes() {
      return sumBytes();
    },

    listCenterFiles({ q, kind, cursor, limit } = {}) {
      let foldedQuery = '';
      if (q !== undefined && q !== null && q !== '') {
        if (typeof q !== 'string' || !q.isWellFormed() || q.length > MAX_SEARCH_LENGTH) {
          fail('INVALID_ARGUMENT', 'Invalid search query');
        }
        foldedQuery = q.trim().toLowerCase();
      }
      let normalizedKind = null;
      if (kind !== undefined && kind !== null && kind !== '' && kind !== 'all') {
        if (typeof kind !== 'string' || !KIND_SET.has(kind)) {
          fail('INVALID_ARGUMENT', 'Invalid file kind filter');
        }
        normalizedKind = kind;
      }
      let decodedCursor = null;
      if (cursor !== undefined && cursor !== null && cursor !== '') {
        decodedCursor = decodeCursor(cursor);
      }
      let resolvedLimit = DEFAULT_LIST_LIMIT;
      if (limit !== undefined && limit !== null && limit !== '') {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
          fail('INVALID_ARGUMENT', `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`);
        }
        resolvedLimit = limit;
      }

      return transaction(() => {
        const policy = ensurePolicyRow();
        const clauses = [];
        const params = [];
        if (normalizedKind !== null) {
          clauses.push('kind = ?');
          params.push(normalizedKind);
        }
        if (foldedQuery.length > 0) {
          clauses.push('instr(lower(name), ?) > 0');
          params.push(foldedQuery);
        }
        if (decodedCursor !== null) {
          clauses.push('(created_at, file_id) < (?, ?)');
          params.push(decodedCursor.createdAt, decodedCursor.fileId);
        }
        const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
        params.push(resolvedLimit + 1);
        const rows = db.prepare(
          `SELECT file_id, name, kind, mime, size_bytes, sha256, created_at
           FROM center_files
           ${whereSql}
           ORDER BY created_at DESC, file_id DESC
           LIMIT ?`,
        ).all(...params);
        const hasMore = rows.length > resolvedLimit;
        const pageRows = hasMore ? rows.slice(0, resolvedLimit) : rows;
        const items = pageRows.map(mapFileRow);
        const nextCursor = hasMore && items.length > 0 ? encodeCursor(items[items.length - 1]) : null;
        return { libraryId: policy.libraryId, items, nextCursor };
      }, 'DEFERRED');
    },

    getCenterFile(fileId) {
      if (typeof fileId !== 'string' || !isUuid(fileId)) return null;
      const row = db
        .prepare('SELECT file_id, name, kind, mime, size_bytes, sha256, created_at FROM center_files WHERE file_id = ?')
        .get(fileId);
      return mapFileRow(row);
    },

    resolveCenterFiles(ids) {
      if (!Array.isArray(ids)) fail('INVALID_ARGUMENT', 'ids must be an array');
      if (ids.length > MAX_RESOLVE_IDS) {
        fail('INVALID_ARGUMENT', `Cannot resolve more than ${MAX_RESOLVE_IDS} file IDs at once`);
      }
      const normalizedIds = [];
      const seen = new Set();
      for (const id of ids) {
        if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
          fail('INVALID_ARGUMENT', 'Each fileId must be a non-empty string');
        }
        if (!seen.has(id)) {
          seen.add(id);
          normalizedIds.push(id);
        }
      }
      return transaction(() => {
        const policy = ensurePolicyRow();
        if (normalizedIds.length === 0) {
          return { libraryId: policy.libraryId, items: [] };
        }
        const validUuids = normalizedIds.filter((id) => isUuid(id));
        const byId = new Map();
        if (validUuids.length > 0) {
          const placeholders = validUuids.map(() => '?').join(', ');
          const rows = db.prepare(
            `SELECT file_id, name, kind, mime, size_bytes, sha256, created_at
             FROM center_files
             WHERE file_id IN (${placeholders})`,
          ).all(...validUuids);
          for (const row of rows) {
            const mapped = mapFileRow(row);
            byId.set(mapped.fileId, mapped);
          }
        }
        return {
          libraryId: policy.libraryId,
          items: normalizedIds.map((fileId) => ({
            fileId,
            file: byId.get(fileId) ?? null,
          })),
        };
      }, 'DEFERRED');
    },

    insertCenterFile(record, { checkQuota = true, otherInFlightBytes = 0 } = {}) {
      if (!isPlainObject(record)) fail('INVALID_ARGUMENT', 'File record must be an object');
      if (!isUuid(record.fileId)) fail('INVALID_ARGUMENT', 'Invalid fileId');
      const name = validateCenterFileName(record.name);
      if (typeof record.kind !== 'string' || !KIND_SET.has(record.kind)) {
        fail('INVALID_ARGUMENT', 'Invalid file kind');
      }
      if (typeof record.mime !== 'string' || record.mime.length === 0 || record.mime.length > 128) {
        fail('INVALID_ARGUMENT', 'Invalid file mime');
      }
      if (!Number.isSafeInteger(record.sizeBytes) || record.sizeBytes < 0) {
        fail('INVALID_ARGUMENT', 'Invalid sizeBytes');
      }
      if (typeof record.sha256 !== 'string' || !SHA256_HEX_RE.test(record.sha256)) {
        fail('INVALID_ARGUMENT', 'Invalid sha256');
      }
      if (typeof record.createdAt !== 'string' || record.createdAt.length === 0 || record.createdAt.length > 64) {
        fail('INVALID_ARGUMENT', 'Invalid createdAt');
      }
      if (!Number.isSafeInteger(otherInFlightBytes) || otherInFlightBytes < 0) {
        fail('INVALID_ARGUMENT', 'Invalid otherInFlightBytes');
      }

      return transaction(() => {
        const policy = ensurePolicyRow();
        if (record.sizeBytes > policy.maxFileBytes) {
          fail('FILE_TOO_LARGE', 'File exceeds maximum allowed size');
        }
        if (checkQuota) {
          const usedBytes = sumBytes();
          if (usedBytes + otherInFlightBytes + record.sizeBytes > policy.quotaBytes) {
            fail('FILE_QUOTA_EXCEEDED', 'File storage quota exceeded');
          }
        }
        db.prepare(
          `INSERT INTO center_files (file_id, name, kind, mime, size_bytes, sha256, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(record.fileId, name, record.kind, record.mime, record.sizeBytes, record.sha256, record.createdAt);
        return {
          libraryId: policy.libraryId,
          file: {
            fileId: record.fileId,
            name,
            kind: record.kind,
            mime: record.mime,
            sizeBytes: record.sizeBytes,
            sha256: record.sha256,
            createdAt: record.createdAt,
          },
        };
      });
    },

    renameCenterFile(fileId, rawName) {
      const name = validateCenterFileName(rawName);
      if (typeof fileId !== 'string' || !isUuid(fileId)) {
        fail('FILE_NOT_FOUND', 'File not found');
      }
      return transaction(() => {
        const policy = ensurePolicyRow();
        const existing = mapFileRow(
          db.prepare('SELECT file_id, name, kind, mime, size_bytes, sha256, created_at FROM center_files WHERE file_id = ?').get(fileId),
        );
        if (!existing) fail('FILE_NOT_FOUND', 'File not found');
        db.prepare('UPDATE center_files SET name = ? WHERE file_id = ?').run(name, fileId);
        return {
          libraryId: policy.libraryId,
          file: { ...existing, name },
        };
      });
    },

    deleteCenterFile(fileId) {
      if (typeof fileId !== 'string' || !isUuid(fileId)) {
        fail('FILE_NOT_FOUND', 'File not found');
      }
      return transaction(() => {
        const policy = ensurePolicyRow();
        const existing = mapFileRow(
          db.prepare('SELECT file_id, name, kind, mime, size_bytes, sha256, created_at FROM center_files WHERE file_id = ?').get(fileId),
        );
        if (!existing) fail('FILE_NOT_FOUND', 'File not found');
        db.prepare('DELETE FROM center_files WHERE file_id = ?').run(fileId);
        return {
          libraryId: policy.libraryId,
          file: existing,
        };
      });
    },
  };
}
