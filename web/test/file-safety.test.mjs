import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatAttachmentRef, uploadAttachment } from '../../host-core/attachments.js';
import {
  ensureSafeSubdirs,
  hashFileOnDisk,
  inspectExplicitWriteTarget,
  isWithinDir,
  resolveReadableHostFile,
  resolveWorkspaceRoot,
  sniffAttachmentImageMime,
  validatePathSegment,
} from '../../host-core/file-safety.js';

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'pibot-file-safety-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  return { root, cwd, ...await resolveWorkspaceRoot(cwd) };
}

test('workspace reads use the canonical root, not a sibling with the same path prefix', async (t) => {
  const { root, cwd, ...context } = await workspace(t);
  const { rawCwd, realCwd } = context;
  assert.equal(rawCwd, cwd);
  assert.equal(realCwd, await realpath(cwd));
  assert.equal(isWithinDir(realCwd, realCwd), false);
  assert.equal(isWithinDir(realCwd, realCwd, { allowEqual: true }), true);
  assert.equal(isWithinDir(realCwd, join(realCwd, 'report.txt')), true);
  assert.equal(isWithinDir(realCwd, `${realCwd}-outside`), false);

  const file = join(cwd, 'report.txt');
  await writeFile(file, 'report');
  const resolved = await resolveReadableHostFile(file, context);
  assert.deepEqual(resolved, {
    realPath: await realpath(file), name: 'report.txt', source: 'workspace', cacheKey: `file:${await realpath(file)}`,
  });
  await assert.rejects(resolveWorkspaceRoot(file), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(resolveWorkspaceRoot(join(root, 'missing')), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(resolveReadableHostFile('../workspace-outside/secret.txt', context), { code: 'FORBIDDEN' });
});

test('reads and explicit writes cannot traverse a link out of the workspace', async (t) => {
  const { root, cwd, ...context } = await workspace(t);
  const outside = join(root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'outside');
  // Junctions exercise the same directory-link boundary without Windows symlink privileges.
  await symlink(outside, join(cwd, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const { rawCwd, realCwd } = context;
  await assert.rejects(resolveReadableHostFile(join('escape', 'secret.txt'), context), { code: 'FORBIDDEN' });
  await assert.rejects(inspectExplicitWriteTarget(rawCwd, realCwd, join('escape', 'new.txt')), { code: 'FORBIDDEN' });
  await assert.rejects(inspectExplicitWriteTarget(rawCwd, realCwd, 'escape'), { code: 'FORBIDDEN' });
  await assert.rejects(ensureSafeSubdirs(realCwd, ['escape', 'new']), { code: 'FORBIDDEN' });
});

test('explicit write targets are new files only and reject unsafe path segments on every platform', async (t) => {
  const { rawCwd, realCwd } = await workspace(t);
  const inspect = out => inspectExplicitWriteTarget(rawCwd, realCwd, out);
  const out = join('reports', '报告.txt');
  const target = await inspect(out);
  assert.deepEqual(target, { candidate: join(realCwd, out), parts: ['reports', '报告.txt'] });
  assert.equal(await ensureSafeSubdirs(realCwd, ['reports']), join(realCwd, 'reports'));
  await writeFile(target.candidate, 'keep original');
  await assert.rejects(inspect(out), { code: 'FILE_EXISTS' });
  assert.equal(await readFile(target.candidate, 'utf8'), 'keep original');
  await assert.rejects(inspect('../outside.txt'), { code: 'FORBIDDEN' });
  await assert.rejects(inspect(join(out, 'child.txt')), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(inspect(join('reports', 'CoM1.txt')), { code: 'INVALID_ARGUMENT' });
  for (const segment of ['', '.', '..', 'NUL.png', 'LPT9', 'tail.', 'tail ', 'a:b', 'a/b', 'a\\b', 'a\0b', '\ud800', '文'.repeat(86)]) {
    assert.throws(() => validatePathSegment(segment), { code: 'INVALID_ARGUMENT' });
  }
  assert.doesNotThrow(() => validatePathSegment('nullable文档.txt'));
});

test('attachment refs require Bot context; image MIME uses magic bytes; disk SHA-256 spans multiple chunks', async (t) => {
  const { root, ...context } = await workspace(t);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m8AAAAASUVORK5CYII=', 'base64',
  );
  assert.equal(sniffAttachmentImageMime(png), 'image/png');
  assert.equal(sniffAttachmentImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffAttachmentImageMime(png.subarray(0, 7)), null);
  assert.equal(sniffAttachmentImageMime(Buffer.from('fake.png')), null);

  const dataRoot = join(root, 'data');
  const botId = 'bot-1';
  const image = await uploadAttachment(dataRoot, botId, { name: 'diagram.png', mimeType: 'image/png', data: png.toString('base64') });
  const ref = formatAttachmentRef(image.id);
  await assert.rejects(resolveReadableHostFile(ref, context), { code: 'INVALID_ARGUMENT' });
  const file = await resolveReadableHostFile(ref, { ...context, dataRoot, botId });
  assert.equal(file.source, 'attachment');
  assert.equal(file.name, 'diagram.png');
  assert.deepEqual(await readFile(file.realPath), png);

  const bytes = Buffer.concat([Buffer.alloc(192 * 1024, 0x5a), Buffer.from('last chunk')]);
  const onDisk = join(context.realCwd, 'hash-me');
  await writeFile(onDisk, bytes);
  assert.equal(await hashFileOnDisk(onDisk), createHash('sha256').update(bytes).digest('hex'));
});
