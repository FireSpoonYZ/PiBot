// Shared Center Files and File Policy operation descriptors.
// Pure JSON Schema contracts shared by Host Bot tools and the Center MCP server.

import { defineOperation } from './schema.js';

const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const SHA256_PATTERN = '^[0-9a-fA-F]{64}$';

const CENTER_FILE_KINDS = Object.freeze([
  'image',
  'text',
  'pdf',
  'media',
  'archive',
  'other',
]);

const FILE_ID_SCHEMA = {
  type: 'string',
  pattern: UUID_PATTERN,
  description: 'Center file UUID.',
};

const FILE_NAME_SCHEMA = {
  type: 'string',
  minLength: 1,
  maxLength: 255,
  description: 'Display file name (UTF-8 NFC, at most 255 UTF-8 bytes; rejects path separators, control chars, bidi overrides, "." and "..").',
};

/** Operations registered under the `files` domain (`pibot:files:read` / `pibot:files:write`). */
export const operations = Object.freeze([
  defineOperation({
    name: 'files_list',
    description:
      'List files stored in the Center file library ordered by newest upload first, with optional case-insensitive literal substring search, detected file kind filter, and cursor pagination.',
    properties: {
      q: {
        type: 'string',
        maxLength: 255,
        description: 'Optional case-insensitive literal substring filter matched against display file name.',
      },
      kind: {
        type: 'string',
        enum: [...CENTER_FILE_KINDS],
        description: 'Optional filter by server-detected file kind.',
      },
      cursor: {
        anyOf: [
          { type: 'string', minLength: 1, maxLength: 512 },
          { type: 'null' },
        ],
        description: 'Optional opaque pagination cursor returned as nextCursor by a prior files_list call.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        description: 'Maximum number of file records to return (1-100, default 50).',
      },
    },
    required: [],
    readOnly: true,
    destructive: false,
  }),

  defineOperation({
    name: 'files_get',
    description:
      'Fetch metadata for a single Center file by fileId, or resolve a batch of up to 32 file UUIDs via ids (reporting active vs not_found status per fileId).',
    properties: {
      fileId: {
        ...FILE_ID_SCHEMA,
        description: 'Single Center file UUID to fetch metadata for (provide either fileId or ids).',
      },
      ids: {
        type: 'array',
        items: FILE_ID_SCHEMA,
        minItems: 1,
        maxItems: 32,
        description: 'Batch of 1-32 Center file UUIDs to resolve (provide either fileId or ids).',
      },
    },
    required: [],
    readOnly: true,
    destructive: false,
  }),

  defineOperation({
    name: 'files_preview',
    description:
      'Read a safe bounded preview of a Center file. Returns bounded UTF-8 text (up to 64 KiB with truncated flag) for text files, or previewKind metadata without rendering HTML, SVG, XML, PDF, or binary executables.',
    properties: {
      fileId: FILE_ID_SCHEMA,
    },
    required: ['fileId'],
    readOnly: true,
    destructive: false,
  }),

  defineOperation({
    name: 'files_rename',
    description:
      'Rename an existing Center file by fileId without modifying its binary content or breaking existing fileId references.',
    properties: {
      fileId: FILE_ID_SCHEMA,
      name: FILE_NAME_SCHEMA,
    },
    required: ['fileId', 'name'],
    readOnly: false,
    destructive: false,
  }),

  defineOperation({
    name: 'files_delete',
    description:
      'Permanently delete a file from the Center file library and release its storage quota. Existing chat references remain visible as unavailable.',
    properties: {
      fileId: FILE_ID_SCHEMA,
    },
    required: ['fileId'],
    readOnly: false,
    destructive: true,
  }),

  defineOperation({
    name: 'files_upload_part',
    description:
      'Upload a Center file sequentially in bounded base64 parts (external OAuth MCP callers only). Each part carries up to 128 KiB raw bytes, and total file size is capped at min(policy.maxFileBytes, 16 MiB); larger files return MCP_TRANSFER_TOO_LARGE and must use direct client or Web upload. Provide name on the first part (offset 0), pass the returned uploadId on subsequent parts, and set final=true (optionally with expectedSha256) to commit.',
    properties: {
      uploadId: {
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description: 'Upload session identifier returned by the initial part (omit on offset 0; required on continuation parts).',
      },
      name: {
        ...FILE_NAME_SCHEMA,
        description: 'Display file name for the uploaded file (required on offset 0 when starting a new upload session).',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        description: 'Zero-based byte offset for this sequential chunk (must match bytes uploaded so far).',
      },
      dataBase64: {
        type: 'string',
        maxLength: 200000,
        description: 'Base64-encoded chunk bytes (at most 128 KiB raw bytes per part; empty string allowed for 0-byte or final flush).',
      },
      final: {
        type: 'boolean',
        description: 'Set true on the final part to finalize and store the file in Center.',
      },
      expectedSha256: {
        type: 'string',
        pattern: SHA256_PATTERN,
        description: 'Optional 64-character hex SHA-256 checksum of the full file, verified when final is true.',
      },
    },
    required: ['offset', 'dataBase64', 'final'],
    readOnly: false,
    destructive: false,
    audiences: ['oauth'],
  }),

  defineOperation({
    name: 'files_download_part',
    description:
      'Download a bounded byte range of a Center file sequentially (external OAuth MCP callers only). Files larger than min(policy.maxFileBytes, 16 MiB) are rejected with MCP_TRANSFER_TOO_LARGE and must use direct client or Web download. Returns metadata (fileId, name, mime, sizeBytes, sha256, offset, nextOffset, eof) and chunk bytes (up to 128 KiB per call).',
    properties: {
      fileId: FILE_ID_SCHEMA,
      offset: {
        type: 'integer',
        minimum: 0,
        description: 'Zero-based byte offset to start reading from.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 128 * 1024,
        description: 'Optional maximum raw bytes to read in this part (1 to 131072 bytes / 128 KiB, default 131072).',
      },
    },
    required: ['fileId', 'offset'],
    readOnly: true,
    destructive: false,
    audiences: ['oauth'],
  }),
]);

/** Operations registered under the `file-policy` domain (`pibot:file-policy:read` / `pibot:file-policy:write`). */
export const policyOperations = Object.freeze([
  defineOperation({
    name: 'file_policy_get',
    description:
      'Read the Center file library policy and current usage: libraryId, maxFileBytes, quotaBytes, usedBytes, inFlightBytes, and CAS revision.',
    properties: {},
    required: [],
    readOnly: true,
    destructive: false,
  }),

  defineOperation({
    name: 'file_policy_set',
    description:
      'Update the Center file library maxFileBytes and quotaBytes using optimistic CAS (expectedRevision from file_policy_get). Rejects quotaBytes below usedBytes + inFlightBytes or maxFileBytes exceeding quotaBytes. Reducing maxFileBytes does not affect existing stored files.',
    properties: {
      maxFileBytes: {
        type: 'integer',
        minimum: 1,
        description: 'Maximum size in bytes allowed for a single uploaded file (positive integer <= quotaBytes).',
      },
      quotaBytes: {
        type: 'integer',
        minimum: 1,
        description: 'Total storage quota in bytes for the Center file library (positive integer >= maxFileBytes and >= usedBytes + inFlightBytes).',
      },
      expectedRevision: {
        type: 'integer',
        minimum: 0,
        description: 'Expected current policy revision from file_policy_get for optimistic CAS concurrency control.',
      },
    },
    required: ['maxFileBytes', 'quotaBytes', 'expectedRevision'],
    readOnly: false,
    destructive: false,
  }),
]);
