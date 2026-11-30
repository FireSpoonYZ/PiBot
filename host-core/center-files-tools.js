// Host-side Bot local Center Files tools:
// - center_file_upload_workspace: streams a regular file inside canonical bot.cwd (or the Bot's
//   own attachment:// store) directly to POST /api/host/bots/:botId/files after privacy checks,
//   returning the Center file receipt plus a whitelisted center-file-published presentation.
// - center_file_download_to_workspace: streams GET /api/host/bots/:botId/files/:fileId/content
//   into a safe non-overwriting path inside canonical bot.cwd and verifies SHA-256.
// - center_file_read_image: checks active model vision capability, fetches bounded JPEG/PNG bytes
//   (<= 16 MiB), validates magic bytes and image dimensions, and returns a real image content block.

import { randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { link, lstat, open, unlink } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-durable';
import {
  CENTER_FILE_KINDS,
  CENTER_FILE_PRESENTATION_KIND,
  CENTER_FILE_PREVIEW_KINDS,
  isUuid,
  safeDownloadFileName,
  validateCenterFileName,
} from '../center-contract/files.js';
import { resolveBotIdentity } from './bot-identity.js';
import { ATTACHMENT_LIMITS, assertModelSupportsAttachments } from './attachments.js';
import { frameSize } from './shower-tools.js';
import {
  ensureSafeSubdirs,
  hashFileOnDisk,
  inspectExplicitWriteTarget,
  isWithinDir,
  resolveReadableHostFile,
  resolveWorkspaceRoot,
  sniffAttachmentImageMime,
  validatePathSegment,
} from './google-file-transfer.js';

const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
const CENTER_DOWNLOAD_DIR_NAME = '.center-downloads';
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const CENTER_FILE_KINDS_SET = new Set(CENTER_FILE_KINDS);
const CENTER_FILE_PREVIEW_KINDS_SET = new Set(CENTER_FILE_PREVIEW_KINDS);
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_DEDUP_SUFFIX_ATTEMPTS = 256;

const IMAGE_TOOL_RESULT_SCHEMA = Type.Object({
  content: Type.Array(Type.Union([
    Type.Object({ type: Type.Literal('text'), text: Type.String() }),
    Type.Object({ type: Type.Literal('image'), data: Type.String(), mimeType: Type.String() }),
  ])),
  isError: Type.Boolean(),
});

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function formatToolError(error) {
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)
    ? error.code
    : 'CENTER_FILE_ERROR';
  const message = typeof error?.message === 'string' && error.message.trim() !== ''
    ? error.message.slice(0, 500)
    : 'Center file operation failed.';
  return {
    isError: true,
    output: [{ type: 'text', text: JSON.stringify({ code, message }) }],
  };
}

function requireActiveBot(host, botId) {
  const bot = host.getBot(botId);
  if (!bot) throw fail('BOT_NOT_FOUND', `Bot not found: ${botId}`);
  if (bot.archivedAt !== null && bot.archivedAt !== undefined) {
    throw fail('BOT_ARCHIVED', 'Bot is archived and read-only.');
  }
  return bot;
}

function requireCenter(getCenterClient) {
  const center = typeof getCenterClient === 'function' ? getCenterClient() : null;
  if (!center) throw fail('CENTER_OFFLINE', 'Center is offline.');
  return center;
}

function validatePublishedFileReceipt(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw fail('BAD_RESPONSE', 'Center file upload returned an invalid response.');
  }
  const { libraryId, file } = result;
  if (!isUuid(libraryId)) {
    throw fail('BAD_RESPONSE', 'Center file upload response has invalid libraryId.');
  }
  if (!file || typeof file !== 'object' || Array.isArray(file)) {
    throw fail('BAD_RESPONSE', 'Center file upload response is missing file metadata.');
  }
  if (!isUuid(file.fileId)) {
    throw fail('BAD_RESPONSE', 'Center file upload response has invalid fileId.');
  }
  const safeName = validateCenterFileName(file.name);
  if (!CENTER_FILE_KINDS_SET.has(file.kind)) {
    throw fail('BAD_RESPONSE', 'Center file upload response has invalid kind.');
  }
  if (typeof file.mime !== 'string' || file.mime.trim() === '' || file.mime.length > 255) {
    throw fail('BAD_RESPONSE', 'Center file upload response has invalid mime.');
  }
  if (!Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0) {
    throw fail('BAD_RESPONSE', 'Center file upload response has invalid sizeBytes.');
  }
  if (typeof file.sha256 !== 'string' || !SHA256_HEX_RE.test(file.sha256)) {
    throw fail('BAD_RESPONSE', 'Center file upload response has invalid sha256.');
  }
  if (!CENTER_FILE_PREVIEW_KINDS_SET.has(file.previewKind)) {
    throw fail('BAD_RESPONSE', 'Center file upload response has invalid previewKind.');
  }
  return {
    libraryId,
    file,
    presentation: {
      kind: CENTER_FILE_PRESENTATION_KIND,
      version: 1,
      libraryId,
      fileId: file.fileId,
      name: safeName,
      kindCategory: file.kind,
      mime: file.mime,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
      previewKind: file.previewKind,
    },
  };
}

function buildSuffixedFileName(baseName, suffix) {
  const ext = extname(baseName);
  const stem = ext && ext.length < baseName.length ? baseName.slice(0, -ext.length) : baseName;
  return safeDownloadFileName(`${stem}-${suffix}${ext}`);
}

/**
 * Places a staged .part file into targetPath without overwriting any existing entry,
 * streaming on fallback filesystems where hard links are unsupported.
 */
async function commitStagedFileNoOverwrite(tmpPath, targetPath, signal) {
  try {
    await link(tmpPath, targetPath);
    await unlink(tmpPath).catch(() => {});
    return;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      throw fail('FILE_EXISTS', 'Destination already exists; refusing to overwrite.');
    }
    if (!['EPERM', 'EXDEV', 'ENOTSUP', 'ENOSYS', 'EACCES'].includes(err?.code)) {
      throw err;
    }
  }
  let targetHandle = null;
  let created = false;
  try {
    targetHandle = await open(
      targetPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG,
      0o600,
    );
    created = true;
    const readStream = createReadStream(tmpPath);
    const writeStream = targetHandle.createWriteStream({ autoClose: true });
    targetHandle = null;
    await pipeline(readStream, writeStream, { signal });
    await unlink(tmpPath).catch(() => {});
  } catch (err) {
    if (targetHandle) await targetHandle.close().catch(() => {});
    if (created) await unlink(targetPath).catch(() => {});
    if (err?.code === 'EEXIST') {
      throw fail('FILE_EXISTS', 'Destination already exists; refusing to overwrite.');
    }
    throw err;
  }
}

/**
 * Bounded Writable sink that accumulates up to maxBytes into memory for image inspection only.
 */
function createBoundedMemorySink(maxBytes) {
  const chunks = [];
  let total = 0;
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        callback(fail('FILE_TOO_LARGE', `Image exceeds the ${maxBytes} byte vision read limit.`));
        return;
      }
      chunks.push(buf);
      callback();
    },
  });
  return {
    sink,
    toBuffer() {
      return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
    },
  };
}

export function createCenterFilesTools({ host, getHarness, getCenterClient, models, dataPrivacy = null }) {
  const uploadWorkspaceTool = defineTool({
    name: 'center_file_upload_workspace',
    description:
      'Upload a regular file from this Bot\'s workspace (or a Bot attachment:// reference) to the Center shared file library and publish a file card in the conversation.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          minLength: 1,
          description: 'Path to a regular file inside this Bot\'s workspace (absolute or relative to cwd) or a Bot attachment reference (attachment://<sha256>).',
        },
        name: {
          type: 'string',
          minLength: 1,
          description: 'Optional display filename in the Center file library (defaults to the source filename).',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    deferred: true,
    replay: 'unsafe',
    outputLimits: { maxBytes: MAX_OUTPUT_BYTES },
    async execute(args, api, context) {
      try {
        context.abortSignal?.throwIfAborted();
        const { botId } = await resolveBotIdentity(host, getHarness(), api.conversationId, context);
        const bot = requireActiveBot(host, botId);
        const center = requireCenter(getCenterClient);
        if (typeof center.uploadBotCenterFile !== 'function') {
          throw fail('CENTER_OFFLINE', 'Center file upload streaming is not available.');
        }

        // Enforce Google Workspace privacy boundary BEFORE reading/exporting to Center shared files.
        await dataPrivacy?.assertExportAllowed(api.conversationId, {
          operation: 'center_file_upload_workspace',
          callContext: context,
          botId,
        });

        const { rawCwd, realCwd } = await resolveWorkspaceRoot(bot.cwd);
        const resolved = await resolveReadableHostFile(args?.path, {
          rawCwd,
          realCwd,
          dataRoot: host.dataRoot,
          botId,
        });
        const displayName = args?.name !== undefined
          ? validateCenterFileName(args.name)
          : validateCenterFileName(resolved.name);

        let handle = null;
        let readStream = null;
        try {
          handle = await open(resolved.realPath, constants.O_RDONLY | NOFOLLOW_FLAG);
          const info = await handle.stat();
          if (!info.isFile()) {
            throw fail('INVALID_ARGUMENT', 'Only regular files can be uploaded to Center.');
          }
          readStream = handle.createReadStream({ autoClose: true });
          handle = null;
          // Omit Content-Length so live workspace files stream via chunked transfer without size-race failures.
          const uploaded = await center.uploadBotCenterFile(botId, readStream, {
            name: displayName,
            signal: context.abortSignal,
          });
          const { libraryId, file, presentation } = validatePublishedFileReceipt(uploaded);
          return {
            output: [{ type: 'text', text: JSON.stringify({ libraryId, file }) }],
            details: { presentation },
          };
        } catch (err) {
          if (readStream) readStream.destroy();
          if (handle) await handle.close().catch(() => {});
          if (err?.code === 'ELOOP') {
            throw fail('FORBIDDEN', 'Refusing to follow symbolic link while uploading file.');
          }
          throw err;
        }
      } catch (error) {
        context.abortSignal?.throwIfAborted();
        return formatToolError(error);
      }
    },
  });

  const downloadToWorkspaceTool = defineTool({
    name: 'center_file_download_to_workspace',
    description:
      'Stream a Center file into a safe, non-overwriting path inside this Bot\'s workspace and verify its SHA-256 checksum.',
    parameters: {
      type: 'object',
      properties: {
        fileId: {
          type: 'string',
          minLength: 1,
          description: 'UUID of the Center file to download.',
        },
        out: {
          type: 'string',
          minLength: 1,
          description: 'Optional workspace-contained destination path. Existing files are never overwritten.',
        },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
    deferred: true,
    replay: 'unsafe',
    outputLimits: { maxBytes: MAX_OUTPUT_BYTES },
    async execute(args, api, context) {
      try {
        context.abortSignal?.throwIfAborted();
        if (!isUuid(args?.fileId)) {
          throw fail('INVALID_ARGUMENT', 'fileId must be a valid UUID.');
        }
        const { botId } = await resolveBotIdentity(host, getHarness(), api.conversationId, context);
        const bot = requireActiveBot(host, botId);
        const center = requireCenter(getCenterClient);
        if (typeof center.downloadBotCenterFile !== 'function') {
          throw fail('CENTER_OFFLINE', 'Center file download streaming is not available.');
        }

        const { rawCwd, realCwd } = await resolveWorkspaceRoot(bot.cwd);
        let parentDir;
        let explicitTargetPath = null;
        if (args?.out !== undefined) {
          const { parts } = await inspectExplicitWriteTarget(rawCwd, realCwd, args.out);
          parentDir = await ensureSafeSubdirs(realCwd, parts.slice(0, -1));
          explicitTargetPath = join(parentDir, parts[parts.length - 1]);
          if (!isWithinDir(realCwd, explicitTargetPath, { allowEqual: false })) {
            throw fail('FORBIDDEN', 'Resolved destination path escapes Bot workspace.');
          }
        } else {
          parentDir = await ensureSafeSubdirs(realCwd, [CENTER_DOWNLOAD_DIR_NAME, args.fileId]);
        }

        const tmpPath = join(parentDir, `.pibot-center-${process.pid}-${randomUUID()}.part`);
        let tmpHandle = null;
        let tmpCreated = false;
        try {
          tmpHandle = await open(
            tmpPath,
            constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG,
            0o600,
          );
          tmpCreated = true;
          const destStream = tmpHandle.createWriteStream({ autoClose: true });
          tmpHandle = null;
          let downloadResult;
          try {
            downloadResult = await center.downloadBotCenterFile(botId, args.fileId, destStream, {
              signal: context.abortSignal,
            });
          } finally {
            if (!destStream.destroyed) destStream.destroy();
          }

          let expectedSha256 = downloadResult.expectedSha256;
          let displayName = downloadResult.filename;

          // When server ETag is absent or filename is needed for default placement, verify via files_get.
          if ((!expectedSha256 || (explicitTargetPath === null && !displayName)) && typeof center.callOperation === 'function') {
            const metaResp = await center.callOperation(
              { botId, name: 'files_get', args: { fileId: args.fileId } },
              context.abortSignal,
            );
            const record = metaResp?.file ?? metaResp;
            if (!expectedSha256 && typeof record?.sha256 === 'string' && SHA256_HEX_RE.test(record.sha256)) {
              expectedSha256 = record.sha256;
            }
            if (!displayName && typeof record?.name === 'string' && record.name.trim() !== '') {
              displayName = record.name;
            }
          }

          if (!expectedSha256 || !SHA256_HEX_RE.test(expectedSha256)) {
            throw fail('BAD_RESPONSE', 'Center did not provide a verifiable SHA-256 digest for downloaded file.');
          }
          if (downloadResult.sha256 !== expectedSha256) {
            throw fail('BAD_RESPONSE', 'Downloaded file SHA-256 verification failed.');
          }

          let finalPath = explicitTargetPath;
          let deduplicated = false;
          const safeName = safeDownloadFileName(
            displayName || (explicitTargetPath ? basename(explicitTargetPath) : args.fileId),
          );

          if (finalPath !== null) {
            await commitStagedFileNoOverwrite(tmpPath, finalPath, context.abortSignal);
            tmpCreated = false;
          } else {
            validatePathSegment(safeName);
            const preferredPath = join(parentDir, safeName);
            if (!isWithinDir(realCwd, preferredPath, { allowEqual: false })) {
              throw fail('FORBIDDEN', 'Resolved destination path escapes Bot workspace.');
            }
            const existing = await lstat(preferredPath).catch(() => null);
            if (existing) {
              if (!existing.isSymbolicLink() && existing.isFile() && existing.size === downloadResult.sizeBytes) {
                const existingHash = await hashFileOnDisk(preferredPath);
                if (existingHash === downloadResult.sha256) {
                  await unlink(tmpPath).catch(() => {});
                  tmpCreated = false;
                  finalPath = preferredPath;
                  deduplicated = true;
                }
              }
              if (!deduplicated) {
                let placed = false;
                for (let n = 2; n <= MAX_DEDUP_SUFFIX_ATTEMPTS + 1; n += 1) {
                  const candidateName = buildSuffixedFileName(safeName, n);
                  validatePathSegment(candidateName);
                  const candidatePath = join(parentDir, candidateName);
                  if (!isWithinDir(realCwd, candidatePath, { allowEqual: false })) {
                    throw fail('FORBIDDEN', 'Resolved destination path escapes Bot workspace.');
                  }
                  try {
                    await commitStagedFileNoOverwrite(tmpPath, candidatePath, context.abortSignal);
                    tmpCreated = false;
                    finalPath = candidatePath;
                    placed = true;
                    break;
                  } catch (placeErr) {
                    if (placeErr?.code === 'FILE_EXISTS') continue;
                    throw placeErr;
                  }
                }
                if (!placed) {
                  throw fail('FILE_EXISTS', 'Could not allocate a unique non-overwriting destination filename.');
                }
              }
            } else {
              await commitStagedFileNoOverwrite(tmpPath, preferredPath, context.abortSignal);
              tmpCreated = false;
              finalPath = preferredPath;
            }
          }

          return {
            output: [{
              type: 'text',
              text: JSON.stringify({
                fileId: args.fileId,
                name: safeName,
                savedTo: finalPath,
                relativePath: relative(realCwd, finalPath),
                sizeBytes: downloadResult.sizeBytes,
                sha256: downloadResult.sha256,
                deduplicated,
              }),
            }],
          };
        } finally {
          if (tmpHandle) await tmpHandle.close().catch(() => {});
          if (tmpCreated) await unlink(tmpPath).catch(() => {});
        }
      } catch (error) {
        context.abortSignal?.throwIfAborted();
        return formatToolError(error);
      }
    },
  });

  const readImageTool = defineTool({
    name: 'center_file_read_image',
    description:
      'Read a Center library JPEG or PNG image (up to 16 MiB) as a vision image block for the active model.',
    parameters: {
      type: 'object',
      properties: {
        fileId: {
          type: 'string',
          minLength: 1,
          description: 'UUID of the Center image file to inspect.',
        },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
    structuredOutputSchema: IMAGE_TOOL_RESULT_SCHEMA,
    deferred: true,
    replay: 'safe',
    async execute(args, api, context) {
      try {
        context.abortSignal?.throwIfAborted();
        if (!isUuid(args?.fileId)) {
          throw fail('INVALID_ARGUMENT', 'fileId must be a valid UUID.');
        }
        const { botId } = await resolveBotIdentity(host, getHarness(), api.conversationId, context);
        requireActiveBot(host, botId);
        const center = requireCenter(getCenterClient);
        if (typeof center.downloadBotCenterFile !== 'function') {
          throw fail('CENTER_OFFLINE', 'Center file download streaming is not available.');
        }

        // Verify model vision capability before fetching image bytes.
        const agent = await api.agent(context);
        const modelRef = agent?.model;
        const modelRecord =
          modelRef && typeof modelRef.provider === 'string' && typeof modelRef.modelId === 'string'
            ? (api.models?.getModel(modelRef.provider, modelRef.modelId) ?? models?.getModel(modelRef.provider, modelRef.modelId))
            : null;
        if (!modelRecord) {
          throw fail('MODEL_REQUIRED', 'model is required');
        }
        const modalities = Array.isArray(modelRecord.input) ? modelRecord.input : ['text'];
        if (!modalities.includes('image')) {
          throw fail('MODEL_NO_VISION', 'model does not accept image input');
        }

        const bounded = createBoundedMemorySink(ATTACHMENT_LIMITS.maxImageBytes);
        const downloadResult = await center.downloadBotCenterFile(botId, args.fileId, bounded.sink, {
          maxBytes: ATTACHMENT_LIMITS.maxImageBytes,
          signal: context.abortSignal,
        });
        if (downloadResult.expectedSha256 && downloadResult.sha256 !== downloadResult.expectedSha256) {
          throw fail('BAD_RESPONSE', 'Downloaded image SHA-256 verification failed.');
        }
        const bytes = bounded.toBuffer();
        if (bytes.length === 0) {
          throw fail('FILE_PREVIEW_UNAVAILABLE', 'Center file is empty and cannot be read as an image.');
        }
        const mimeType = sniffAttachmentImageMime(bytes);
        if (!mimeType) {
          throw fail('FILE_PREVIEW_UNAVAILABLE', 'Only JPEG and PNG images can be read with center_file_read_image.');
        }
        let dims;
        try {
          dims = frameSize(bytes, mimeType);
        } catch {
          throw fail('FILE_PREVIEW_UNAVAILABLE', `Center file is not a valid ${mimeType} image.`);
        }
        const { width, height } = dims;
        if (
          !Number.isSafeInteger(width) ||
          !Number.isSafeInteger(height) ||
          width <= 0 ||
          height <= 0 ||
          Math.max(width, height) > ATTACHMENT_LIMITS.maxImageDimension
        ) {
          throw fail('FILE_PREVIEW_UNAVAILABLE', `Image dimensions exceed ${ATTACHMENT_LIMITS.maxImageDimension}px limit.`);
        }
        assertModelSupportsAttachments(modelRecord, [{ size: bytes.length, width, height, mimeType }]);

        const label = downloadResult.filename || args.fileId;
        const metaBlock = {
          type: 'text',
          text: JSON.stringify({
            fileId: args.fileId,
            name: label,
            mimeType,
            width,
            height,
            sizeBytes: bytes.length,
            sha256: downloadResult.sha256,
          }),
        };
        const imageBlock = { type: 'image', data: bytes.toString('base64'), mimeType };
        const blocks = [metaBlock, imageBlock];
        return {
          output: blocks,
          structuredOutput: { content: blocks, isError: false },
          diagnostics: [{
            severity: 'info',
            code: 'image',
            message: `Read Center image ${label} [${mimeType}] (${width}x${height}, ${bytes.length} bytes).`,
          }],
        };
      } catch (error) {
        context.abortSignal?.throwIfAborted();
        return formatToolError(error);
      }
    },
  });

  return [uploadWorkspaceTool, downloadToWorkspaceTool, readImageTool];
}
