// Shared Host file safety helpers for Bot workspaces and attachment stores.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { attachmentPath, botAttachmentDirectory, loadAttachmentMeta, parseAttachmentRef } from './attachments.js';
import { safeBotFileName } from './bot-file-protocol.js';

const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const BAD_PATH_SEGMENT = /[<>:"/\\|?*\x00-\x1f]/;
const CONTROL_CHAR_RE = /[\x00-\x1f]/;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function normalizeForCompare(targetPath) {
  const normalized = resolve(targetPath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isWithinDir(baseReal, candidate, { allowEqual = false } = {}) {
  const base = normalizeForCompare(baseReal);
  const target = normalizeForCompare(candidate);
  const rel = relative(base, target);
  if (rel === '') return allowEqual;
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return false;
  return true;
}

async function resolveWorkspaceRoot(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '' || CONTROL_CHAR_RE.test(cwd)) {
    throw fail('INVALID_ARGUMENT', 'Bot workspace cwd must be a valid directory path.');
  }
  const rawCwd = resolve(cwd);
  let realCwd;
  try {
    realCwd = await realpath(rawCwd);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw fail('INVALID_ARGUMENT', 'Bot workspace cwd does not exist.');
    }
    throw err;
  }
  const info = await lstat(realCwd);
  if (!info.isDirectory()) {
    throw fail('INVALID_ARGUMENT', 'Bot workspace cwd is not a directory.');
  }
  return { rawCwd, realCwd };
}

function rebaseAbsoluteIntoReal(rawBase, realBase, rawInput) {
  if (!isAbsolute(rawInput)) return resolve(realBase, rawInput);
  const abs = resolve(rawInput);
  if (isWithinDir(realBase, abs, { allowEqual: false })) return abs;
  if (isWithinDir(rawBase, abs, { allowEqual: false })) {
    return join(realBase, relative(rawBase, abs));
  }
  return abs;
}

function validatePathSegment(segment) {
  if (
    typeof segment !== 'string' ||
    segment.length === 0 ||
    segment === '.' ||
    segment === '..' ||
    !segment.isWellFormed() ||
    BAD_PATH_SEGMENT.test(segment) ||
    /[. ]$/.test(segment) ||
    RESERVED_WINDOWS_NAME.test(segment) ||
    Buffer.byteLength(segment, 'utf8') > 255
  ) {
    throw fail('INVALID_ARGUMENT', `Unsafe destination path segment: ${segment}`);
  }
}

/**
 * Resolves a local file path or attachment://<sha256> reference strictly within the Bot's
 * canonical workspace (or the Bot's own attachment store when dataRoot & botId are provided).
 */
async function resolveReadableHostFile(rawPath, { rawCwd, realCwd, dataRoot, botId }) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || CONTROL_CHAR_RE.test(rawPath)) {
    throw fail('INVALID_ARGUMENT', 'File path must be a non-empty string without control characters.');
  }
  const attachmentId = parseAttachmentRef(rawPath);
  if (attachmentId !== null) {
    if (typeof dataRoot !== 'string' || !dataRoot || typeof botId !== 'string' || !botId) {
      throw fail('INVALID_ARGUMENT', 'attachment:// references require Host bot attachment context (dataRoot and botId).');
    }
    const meta = await loadAttachmentMeta(dataRoot, botId, attachmentId);
    const attDir = await realpath(botAttachmentDirectory(dataRoot, botId));
    const file = attachmentPath(dataRoot, botId, attachmentId);
    const linkInfo = await lstat(file);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
      throw fail('FORBIDDEN', 'Attachment target must be a regular non-symlink file.');
    }
    const realFile = await realpath(file);
    if (!isWithinDir(attDir, realFile, { allowEqual: false })) {
      throw fail('FORBIDDEN', 'Attachment path escapes Bot attachment directory.');
    }
    return {
      realPath: realFile,
      name: safeBotFileName(meta.name),
      source: 'attachment',
      cacheKey: `att:${attachmentId}`,
    };
  }

  let candidate = rebaseAbsoluteIntoReal(rawCwd, realCwd, rawPath);
  let allowedRoot = null;
  if (isWithinDir(realCwd, candidate, { allowEqual: false })) {
    allowedRoot = realCwd;
  } else if (typeof dataRoot === 'string' && dataRoot && typeof botId === 'string' && botId) {
    const botFilesDir = join(botAttachmentDirectory(dataRoot, botId), 'files');
    const realBotFilesDir = await realpath(botFilesDir).catch(() => null);
    if (realBotFilesDir) {
      const rebased = rebaseAbsoluteIntoReal(botFilesDir, realBotFilesDir, rawPath);
      if (isWithinDir(realBotFilesDir, rebased, { allowEqual: false })) {
        candidate = rebased;
        allowedRoot = realBotFilesDir;
      }
    }
  }
  if (!allowedRoot) {
    throw fail('FORBIDDEN', `File path escapes Bot workspace: ${rawPath}`);
  }

  let candidateInfo;
  try {
    candidateInfo = await lstat(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw fail('INVALID_ARGUMENT', `File does not exist: ${rawPath}`);
    }
    throw err;
  }
  if (candidateInfo.isDirectory()) {
    throw fail('INVALID_ARGUMENT', `Path is a directory, not a regular file: ${rawPath}`);
  }

  let realTarget;
  try {
    realTarget = await realpath(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      throw fail('INVALID_ARGUMENT', `File target does not exist: ${rawPath}`);
    }
    throw err;
  }
  if (!isWithinDir(allowedRoot, realTarget, { allowEqual: false })) {
    throw fail('FORBIDDEN', `Symbolic link target escapes allowed Bot directory: ${rawPath}`);
  }
  const targetInfo = await lstat(realTarget);
  if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
    throw fail('INVALID_ARGUMENT', `Only regular files can be transferred: ${rawPath}`);
  }
  return {
    realPath: realTarget,
    name: safeBotFileName(basename(candidate)),
    source: allowedRoot === realCwd ? 'workspace' : 'bot-files',
    cacheKey: `file:${realTarget}`,
  };
}

async function hashFileOnDisk(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function sniffAttachmentImageMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  return null;
}

/**
 * Validates an explicit destination path inside realCwd, refusing escapes, symlinks,
 * reserved filenames, and existing targets (no silent overwrite).
 */
async function inspectExplicitWriteTarget(rawCwd, realCwd, rawOut) {
  if (typeof rawOut !== 'string' || rawOut.trim() === '' || CONTROL_CHAR_RE.test(rawOut)) {
    throw fail('INVALID_ARGUMENT', 'out path must be a non-empty string without control characters.');
  }
  if (rawOut.length > 1_024) {
    throw fail('INVALID_ARGUMENT', 'out path exceeds 1,024 characters.');
  }
  const candidate = rebaseAbsoluteIntoReal(rawCwd, realCwd, rawOut);
  if (!isWithinDir(realCwd, candidate, { allowEqual: false })) {
    throw fail('FORBIDDEN', `Destination path escapes Bot workspace: ${rawOut}`);
  }
  const rel = relative(realCwd, candidate);
  const parts = rel.split(sep).filter(Boolean);
  if (parts.length === 0) {
    throw fail('INVALID_ARGUMENT', 'Destination path must name a file inside the workspace.');
  }
  for (const part of parts) {
    validatePathSegment(part);
  }
  let current = realCwd;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    const isLast = i === parts.length - 1;
    let info;
    try {
      info = await lstat(current);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { candidate, parts };
      }
      throw err;
    }
    if (info.isSymbolicLink()) {
      throw fail('FORBIDDEN', 'Refusing to write through or onto a symbolic link.');
    }
    if (isLast) {
      throw fail('FILE_EXISTS', `Destination already exists: ${rawOut}; choose a new path without overwriting.`);
    }
    if (!info.isDirectory()) {
      throw fail('INVALID_ARGUMENT', `Parent component is not a directory: ${parts[i]}`);
    }
  }
  return { candidate, parts };
}

/**
 * Ensures a chain of subdirectories under realCwd exists without traversing any symlink.
 */
async function ensureSafeSubdirs(realCwd, dirParts, mode = 0o700) {
  let current = realCwd;
  for (const part of dirParts) {
    validatePathSegment(part);
    current = join(current, part);
    try {
      await mkdir(current, { mode });
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
    const info = await lstat(current);
    if (info.isSymbolicLink()) {
      throw fail('FORBIDDEN', `Refusing to traverse symbolic link directory: ${part}`);
    }
    if (!info.isDirectory()) {
      throw fail('INVALID_ARGUMENT', `Path component is not a directory: ${part}`);
    }
  }
  const realDir = await realpath(current);
  if (!isWithinDir(realCwd, realDir, { allowEqual: true })) {
    throw fail('FORBIDDEN', 'Resolved destination directory escapes Bot workspace.');
  }
  return realDir;
}

export {
  isWithinDir,
  resolveWorkspaceRoot,
  resolveReadableHostFile,
  inspectExplicitWriteTarget,
  ensureSafeSubdirs,
  sniffAttachmentImageMime,
  validatePathSegment,
  hashFileOnDisk,
};
