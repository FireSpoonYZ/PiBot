// plugins/rtk/binary.js
// Pinned upstream rtk-oss v1.3.0 archive metadata and per-platform extraction.
// The plugin bundles unmodified official Windows/Linux archives under packageRoot/vendor/
// and extracts only the current host's binary into dataDir with SHA-256 verification.
// Android is explicitly excluded and never falls back to a Linux binary.

import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';

export const RTK_VERSION = '1.3.0';
export const RTK_RELEASE_TAG = 'v1.3.0';
export const RTK_RELEASE_BASE_URL = `https://github.com/rtk-ai/rtk/releases/download/${RTK_RELEASE_TAG}`;

export const RTK_PLATFORM_TARGETS = Object.freeze({
  'win32-x64': Object.freeze({
    target: 'win32-x64',
    platform: 'windows',
    archiveName: 'rtk-oss-x86_64-pc-windows-msvc.zip',
    archiveFormat: 'zip',
    sha256: 'dafffdafcaf7213a5ce125e5d1ffe17207ce93bbb7b69214199b0bef11dc1341',
    binaryName: 'rtk.exe',
    vendorRelativePath: 'vendor/rtk-oss-x86_64-pc-windows-msvc.zip',
  }),
  'linux-x64': Object.freeze({
    target: 'linux-x64',
    platform: 'linux',
    archiveName: 'rtk-oss-x86_64-unknown-linux-musl.tar.gz',
    archiveFormat: 'tar.gz',
    sha256: 'e24a74d05cc66fe7e4eaa31421198314bbb68ad434570141808c58ee2bf4035a',
    binaryName: 'rtk',
    vendorRelativePath: 'vendor/rtk-oss-x86_64-unknown-linux-musl.tar.gz',
  }),
  'linux-arm64': Object.freeze({
    target: 'linux-arm64',
    platform: 'linux',
    archiveName: 'rtk-oss-aarch64-unknown-linux-musl.tar.gz',
    archiveFormat: 'tar.gz',
    sha256: '432098dc93120f5645c6e69c7b2b5bbd50f754fd0139fcac4faa35dcdd71b68e',
    binaryName: 'rtk',
    vendorRelativePath: 'vendor/rtk-oss-aarch64-unknown-linux-musl.tar.gz',
  }),
});

export function isAndroidRuntime(env = process.env, platform = process.platform) {
  return platform === 'android' || Boolean(env?.ANDROID_ROOT);
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** Pure-Node single-entry ZIP extractor (stored or deflate). */
export function extractZipEntry(zipBuffer, predicate) {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP archive: missing EOCD');
  const cdCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  for (let i = 0; i < cdCount; i += 1) {
    if (zipBuffer.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error('Invalid ZIP archive: corrupt central directory');
    }
    const method = zipBuffer.readUInt16LE(cdOffset + 10);
    const compressedSize = zipBuffer.readUInt32LE(cdOffset + 20);
    const nameLen = zipBuffer.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuffer.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuffer.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cdOffset + 42);
    const entryName = zipBuffer.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');
    cdOffset += 46 + nameLen + extraLen + commentLen;
    if (!predicate(entryName)) continue;

    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP archive: corrupt local header for ${entryName}`);
    }
    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const raw = zipBuffer.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) return Buffer.from(raw);
    if (method === 8) return inflateRawSync(raw);
    throw new Error(`Unsupported ZIP compression method ${method} for ${entryName}`);
  }
  return null;
}

/** Pure-Node single-entry tar.gz extractor for regular files. */
export function extractTarGzEntry(tarGzBuffer, predicate) {
  const tarBuffer = gunzipSync(tarGzBuffer);
  let offset = 0;
  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end of archive.
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const entryName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const typeFlag = header[156];
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    const dataStart = offset + 512;
    const paddedSize = Math.ceil(size / 512) * 512;

    if ((typeFlag === 0 || typeFlag === 48) && predicate(entryName)) {
      return Buffer.from(tarBuffer.subarray(dataStart, dataStart + size));
    }
    offset = dataStart + paddedSize;
  }
  return null;
}

function getPlatformSpec({ platform = process.platform, arch = process.arch, env = process.env } = {}) {
  if (isAndroidRuntime(env, platform)) return null;
  return RTK_PLATFORM_TARGETS[`${platform}-${arch}`] ?? null;
}

export function resolveBundledRtkArchive(
  packageRoot,
  { platform = process.platform, arch = process.arch, env = process.env } = {},
) {
  if (!packageRoot || typeof packageRoot !== 'string') return null;
  const spec = getPlatformSpec({ platform, arch, env });
  if (!spec) return null;

  const candidate = path.resolve(packageRoot, spec.vendorRelativePath);
  const rootWithSep = path.resolve(packageRoot) + path.sep;
  if (!candidate.startsWith(rootWithSep)) return null;

  try {
    return statSync(candidate).isFile() ? { spec, archivePath: candidate } : null;
  } catch {
    return null;
  }
}

/**
 * Ensure the current platform's pinned rtk-oss binary is extracted into `dataDir`
 * (or returns null on unsupported platforms including Android).
 */
export function resolveBundledRtkBinary(
  packageRoot,
  { dataDir, platform = process.platform, arch = process.arch, env = process.env } = {},
) {
  const found = resolveBundledRtkArchive(packageRoot, { platform, arch, env });
  if (!found) return null;

  const { spec, archivePath } = found;
  const targetRoot = dataDir && typeof dataDir === 'string'
    ? path.join(dataDir, 'bin', RTK_VERSION, spec.target)
    : path.join(packageRoot, 'bin', spec.target);
  const binaryPath = path.join(targetRoot, spec.binaryName);

  try {
    const existing = statSync(binaryPath);
    if (existing.isFile() && existing.size > 0) {
      if (platform !== 'win32' && (existing.mode & 0o111) === 0) {
        try {
          chmodSync(binaryPath, 0o755);
        } catch {
          // Best effort if already executable or read-only.
        }
      }
      return binaryPath;
    }
  } catch {
    // Extract below.
  }

  try {
    const archiveBytes = readFileSync(archivePath);
    if (sha256Hex(archiveBytes) !== spec.sha256) {
      return null;
    }
    const binBytes = spec.archiveFormat === 'zip'
      ? extractZipEntry(archiveBytes, (entry) => path.posix.basename(entry) === spec.binaryName)
      : extractTarGzEntry(archiveBytes, (entry) => path.posix.basename(entry) === spec.binaryName);
    if (!binBytes || binBytes.length === 0) return null;

    mkdirSync(targetRoot, { recursive: true });
    const tempPath = `${binaryPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tempPath, binBytes);
      if (platform !== 'win32') {
        chmodSync(tempPath, 0o755);
      }
      renameSync(tempPath, binaryPath);
    } catch (err) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
      // Another concurrent prepare may have raced to place the exact same binary.
      try {
        if (statSync(binaryPath).isFile()) return binaryPath;
      } catch {
        // Fall through.
      }
      throw err;
    }
    return binaryPath;
  } catch {
    return null;
  }
}
