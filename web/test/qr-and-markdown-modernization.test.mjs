import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { encodeQrMatrix } from '../src/center-admin/qrMatrix.ts';

const read = (relPath) => readFileSync(new URL(relPath, import.meta.url), 'utf8');

test('QrSvg memoizes QR encoding and SVG path locally via useMemo without a module-level cache', () => {
  const src = read('../src/center-admin/qrSvg.tsx');
  assert.match(src, /import\s+\{[^}]*\buseMemo\b[^}]*\}\s+from\s+['"]react['"]\s*;/);

  const qrStart = src.indexOf('export const QrSvg');
  assert.notEqual(qrStart, -1, 'Expected QrSvg export in qrSvg.tsx');
  const qrBody = src.slice(qrStart);
  assert.match(
    qrBody,
    /useMemo\s*\(\s*\(\)\s*=>\s*\{[\s\S]*?encodeQrMatrix\s*\(\s*value\s*\)[\s\S]*?\}\s*,\s*\[\s*value\s*\]\s*\)/,
  );

  // Security guard: never retain pairing codes or invite secrets in module-level caches.
  assert.doesNotMatch(src + read('../src/center-admin/qrMatrix.ts'), /\bnew\s+(?:Map|WeakMap|Set)\s*\(/);
});

test('encodeQrMatrix uses byte mode and caps version 25-L at 1,273 UTF-8 bytes', () => {
  // 18 digits fit version 1 in numeric mode, but need version 2 in byte mode.
  const digits = encodeQrMatrix('1'.repeat(18));
  assert.equal(digits.size, 25);
  assert.ok(digits.modules instanceof Uint8Array);
  assert.equal(digits.modules.length, 25 * 25);

  const full = '界'.repeat(424) + 'a';
  assert.equal(encodeQrMatrix(full).size, 117);
  assert.equal(encodeQrMatrix(full + 'a'), null);
});

test('Markdown.css owns shared Markdown/KaTeX baseline without duplicates in styles.css or app.css', () => {
  const markdownTsx = read('../src/Markdown.tsx');
  assert.match(markdownTsx, /import\s+['"]\.\/Markdown\.css['"]\s*;/);

  const markdownCss = read('../src/Markdown.css');
  for (const selector of [
    /^\.markdown\s*\{/m,
    /^\.markdown\s+p\s*\{/m,
    /^\.markdown\s+:is\(h1,\s*h2,\s*h3\)\s*\{/m,
    /^\.markdown\s+h1\s*\{/m,
    /^\.markdown\s+h2\s*\{/m,
    /^\.markdown\s+h3\s*\{/m,
    /^\.markdown\s+ul\s*\{/m,
    /^\.markdown\s+ol\s*\{/m,
    /^\.markdown\s+li\s*\{/m,
    /^\.markdown\s+blockquote\s*\{/m,
    /^\.markdown\s+pre\s*\{/m,
    /^\.markdown\s+code\s*\{/m,
    /^\.markdown\s+:not\(pre\)\s*>\s*code\s*\{/m,
    /^\.katex-display\s*\{/m,
    /^\.markdown\s*>\s*:first-child\s*\{/m,
    /^\.markdown\s*>\s*:last-child\s*\{/m,
  ]) {
    assert.match(markdownCss, selector, `Expected shared rule ${selector} in web/src/Markdown.css`);
  }

  for (const relPath of ['../src/styles.css', '../../desktop/web/src/app.css']) {
    const css = read(relPath);
    for (const dup of [
      /^\.markdown\s+p\s*\{/m,
      /^\.markdown\s+h1\b/m,
      /^\.markdown\s+ul\b/m,
      /^\.markdown\s+ol\b/m,
      /^\.markdown\s+blockquote\s*\{/m,
      /^\.markdown\s+pre\b/m,
      /^\.markdown\s+code\s*\{/m,
      /^\.markdown\s+:not\(pre\)\s*>\s*code\s*\{/m,
      /^\.katex-display\s*\{/m,
    ]) {
      assert.doesNotMatch(css, dup, `${relPath} must not duplicate ${dup} from Markdown.css`);
    }
    assert.match(css, /^\.tool\s+pre\s*\{/m, `${relPath} must preserve .tool pre styling`);
  }

  const appCss = read('../../desktop/web/src/app.css');
  assert.match(
    appCss,
    /^\.markdown\s*\{\s*font-size:\s*15px;\s*line-height:\s*1\.65;\s*\}/m,
    'desktop/web/src/app.css should keep its desktop .markdown body typography override',
  );
});

test('dead FloatingPillToast component and toast CSS selectors are removed', () => {
  const uiTsx = read('../src/ui.tsx');
  const sharedTsx = read('../src/hub/shared.tsx');
  const stylesCss = read('../src/styles.css');
  const appCss = read('../../desktop/web/src/app.css');

  assert.doesNotMatch(uiTsx, /\bFloatingPillToast\b/);
  assert.doesNotMatch(sharedTsx, /\bFloatingPillToast\b/);
  assert.doesNotMatch(stylesCss, /\.bot-chat-toast\b|\.grok-pill-toast\b|\.grok-toast-icon\b/);
  assert.doesNotMatch(appCss, /\.bot-chat-toast\b|\.grok-pill-toast\b|\.grok-toast-icon\b/);
});
