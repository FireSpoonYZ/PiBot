import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CSS_ROOTS = [
  path.join(ROOT, 'web', 'src'),
  path.join(ROOT, 'desktop', 'web', 'src'),
  path.join(ROOT, 'center-web'),
];

function collectCssFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'build') continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) collectCssFiles(fullPath, out);
    else if (entry.name.endsWith('.css')) out.push(fullPath);
  }
  return out;
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractLayerBaseBlocks(css) {
  const blocks = [];
  const re = /@layer\s+base\s*\{/g;
  let match;
  while ((match = re.exec(css)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    blocks.push(css.slice(match.index, i));
  }
  return blocks;
}

function removeLayerBaseBlocks(css) {
  let out = css;
  for (const block of extractLayerBaseBlocks(css)) {
    out = out.replace(block, '');
  }
  return out;
}

test('design tokens define shared focus ring variables', () => {
  const tokens = readFileSync(path.join(ROOT, 'web', 'src', 'design-system', 'tokens.css'), 'utf8');
  assert.match(tokens, /--focus-field-ring\s*:/);
  assert.match(tokens, /--focus-ring-color\s*:/);
});

test('embedded editors and search inputs explicitly suppress focus outlines', () => {
  const editorCss = stripComments(readFileSync(path.join(ROOT, 'web', 'src', 'center-files', 'FileMentionEditor.css'), 'utf8'));
  assert.match(editorCss, /\.cf-editor-input:focus-visible[^{]*\{[^}]*outline\s*:\s*none/);

  const filesPanelCss = stripComments(readFileSync(path.join(ROOT, 'web', 'src', 'center-files', 'FilesPanel.css'), 'utf8'));
  assert.match(filesPanelCss, /\.cf-search-box\s+input\[type="search"\]:focus-visible[^{]*\{[^}]*outline\s*:\s*none/);
});

test('global focus rules stay inside @layer base so Vite chunk order cannot override component styles', () => {
  for (const rel of ['desktop/web/src/app.css', 'web/src/styles.css']) {
    const css = stripComments(readFileSync(path.join(ROOT, rel), 'utf8'));
    const baseText = extractLayerBaseBlocks(css).join('\n');
    const unlayeredText = removeLayerBaseBlocks(css);
    assert.match(baseText, /:focus-visible/, `${rel} should define base :focus-visible inside @layer base`);
    assert.match(baseText, /\[contenteditable="true"\]\)?:focus-visible/, `${rel} should suppress contenteditable focus outline in @layer base`);
    assert.doesNotMatch(
      unlayeredText,
      /:where\([^)]*(?:button|input|textarea|tabindex)[^)]*\):focus-visible/,
      `${rel} must not keep broad :where(...):focus-visible rules outside @layer base`,
    );
  }
});

test('no CSS rule targets bare [tabindex]:focus-visible or uses raw primary color for 2px focus outlines', () => {
  const violations = [];
  const harshOutlineRe = /outline\s*:\s*2px\s+solid\s+var\(--(?:signal-primary|color-primary|accent|bs-accent)(?:\)|,)/i;

  for (const root of CSS_ROOTS) {
    for (const file of collectCssFiles(root)) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      const css = stripComments(readFileSync(file, 'utf8'));
      if (/\[tabindex\][^\n{]*:focus-visible|:is\([^)]*\[tabindex\][^)]*\):focus-visible|:where\([^)]*\[tabindex\][^)]*\):focus-visible/.test(css)) {
        violations.push(`${rel}: uses bare [tabindex] with :focus-visible`);
      }
      // Scan simple CSS rule blocks (selector { declarations })
      const blockRe = /([^{}@]+)\{([^{}]*)\}/g;
      let match;
      while ((match = blockRe.exec(css)) !== null) {
        const selector = match[1].replace(/\s+/g, ' ').trim();
        const body = match[2];
        if (!/:focus(?:-visible|-within)?\b/.test(selector)) continue;
        if (harshOutlineRe.test(body)) {
          violations.push(`${rel}: harsh focus outline on "${selector}"`);
        }
      }
    }
  }

  assert.deepEqual(violations, []);
});
