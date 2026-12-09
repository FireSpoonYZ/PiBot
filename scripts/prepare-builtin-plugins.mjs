#!/usr/bin/env node
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runNpm } from '../host-core/managed-install/index.js';
import { BOT_PRESET_SKILLS } from '../center-contract/bot-presets.js';
import {
  extractZipEntry,
  RTK_PLATFORM_TARGETS,
  RTK_RELEASE_BASE_URL,
  RTK_RELEASE_TAG,
  sha256Hex,
} from '../plugins/rtk/binary.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(new URL('../host-core/package.json', import.meta.url));
const tar = require('tar');
const npmPath = path.join(path.dirname(require.resolve('npm/package.json')), 'bin/npm-cli.js');
const output = path.join(root, 'build/builtin-plugins');
await mkdir(output, { recursive: true });

async function fetchPinnedRtkArchive(spec, cacheDir) {
  await mkdir(cacheDir, { recursive: true });
  const archivePath = path.join(cacheDir, spec.archiveName);
  try {
    const existing = await readFile(archivePath);
    if (sha256Hex(existing) === spec.sha256) {
      return { archivePath, bytes: existing };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const url = `${RTK_RELEASE_BASE_URL}/${spec.archiveName}`;
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const actual = sha256Hex(bytes);
  if (actual !== spec.sha256) {
    throw new Error(`SHA-256 mismatch for ${spec.archiveName}: expected ${spec.sha256}, got ${actual}`);
  }
  await writeFile(archivePath, bytes);
  return { archivePath, bytes };
}

async function prepareRtkBinaries(stage) {
  const cacheDir = process.env.PIBOT_RTK_CACHE_DIR || path.join(root, 'build/rtk-cache', RTK_RELEASE_TAG);
  let licenseWritten = false;
  for (const spec of Object.values(RTK_PLATFORM_TARGETS)) {
    const { bytes } = await fetchPinnedRtkArchive(spec, cacheDir);
    const destPath = path.join(stage, spec.vendorRelativePath);
    await mkdir(path.dirname(destPath), { recursive: true });
    await writeFile(destPath, bytes);
    if (!licenseWritten && spec.archiveFormat === 'zip') {
      const licenseBytes = extractZipEntry(bytes, (entry) => path.posix.basename(entry).toUpperCase() === 'LICENSE');
      if (licenseBytes) {
        await writeFile(path.join(stage, 'LICENSE-RTK-APACHE-2.0.txt'), licenseBytes);
        licenseWritten = true;
      }
    }
  }
}

const plugins = [
  ['ask-user-question', '用户问卷', true],
  ['tasks', '全局任务', true],
  ['vault', 'Vault', true],
  ['billion-context', 'Billion Context', true],
  ['hindsight', 'Hindsight（需配置服务地址）', true],
  ['webfox', 'Webfox（需配置搜索服务）', false],
  ['file-memory', '文件记忆', true],
  ['rtk', 'RTK 命令输出压缩', true],
];
const manifest = [];
for (const [name, displayName, enabled] of plugins) {
  const stage = path.join(root, 'build/builtin-plugin-source', name);
  await rm(stage, { recursive: true, force: true });
  await cp(path.join(root, 'plugins', name), stage, {
    recursive: true,
    filter: source => !source.split(path.sep).some(part => ['node_modules', 'build', '.git'].includes(part)),
  });
  if (name === 'rtk') {
    await prepareRtkBinaries(stage);
  }
  await runNpm(npmPath, ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps'], stage);
  const capability = JSON.parse(await readFile(path.join(stage, 'capability.json'), 'utf8'));
  const file = name + '.tgz';
  await tar.create({ cwd: stage, file: path.join(output, file), gzip: true, portable: true }, await readdir(stage));
  manifest.push({ id: capability.id, kind: 'plugin', version: capability.version, displayName, enabled, file });
}
const PRESET_SKILL_VERSION = '1.1.0';
for (const item of BOT_PRESET_SKILLS) {
  const stage = path.join(root, 'build/builtin-plugin-source', 'skill-' + item.dir);
  await rm(stage, { recursive: true, force: true });
  await cp(path.join(root, 'preset-skills', item.dir), stage, { recursive: true });
  await writeFile(
    path.join(stage, 'package.json'),
    JSON.stringify({ name: item.packageId, version: PRESET_SKILL_VERSION }, null, 2) + '\n',
  );
  const file = 'skill-' + item.dir + '.tgz';
  await tar.create({ cwd: stage, file: path.join(output, file), gzip: true, portable: true }, await readdir(stage));
  manifest.push({ id: item.packageId, kind: 'skill', version: PRESET_SKILL_VERSION, displayName: item.displayName, enabled: true, file });
}
await writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('Prepared ' + manifest.length + ' built-in plugin and preset skill archives');
