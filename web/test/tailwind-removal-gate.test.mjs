import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const ENTRY_CSS_FILES = [
  'web/src/styles.css',
  'desktop/web/src/app.css',
  'center-web/styles.css',
];

const VITE_CONFIG_FILES = [
  'vite.mobile.config.ts',
  'vite.desktop.config.ts',
  'center-web/vite.config.ts',
];

const PACKAGE_JSON_FILES = [
  'package.json',
  'center-web/package.json',
];

const readRepoFile = (relPath) => readFileSync(path.join(ROOT, relPath), 'utf8');

test('entry CSS files remove Tailwind imports and keep layered minimal reset with [hidden] guard', () => {
  for (const relPath of ENTRY_CSS_FILES) {
    const css = readRepoFile(relPath);
    assert.doesNotMatch(
      css,
      /@import\s+['"]tailwindcss['"]/i,
      `${relPath} must not import tailwindcss`,
    );
    assert.match(
      css,
      /@layer\s+reset\s*,\s*base\s*;/,
      `${relPath} must declare @layer reset, base; before layered rules`,
    );
    assert.match(
      css,
      /@layer\s+reset\s*\{/,
      `${relPath} must define a minimal @layer reset block`,
    );
    assert.match(
      css,
      /\[hidden\]:where\(:not\(\[hidden=(['"])until-found\1\]\)\)\s*\{\s*display:\s*none\s*!important\s*;\s*\}/,
      `${relPath} must preserve [hidden]:where(:not([hidden="until-found"])) { display: none !important; }`,
    );
    assert.match(
      css,
      /box-sizing:\s*border-box\s*;/,
      `${relPath} must preserve box-sizing: border-box`,
    );
  }
});

test('center-web/styles.css and client entry stylesheets define .sr-only utility', () => {
  for (const relPath of ENTRY_CSS_FILES) {
    const css = readRepoFile(relPath);
    assert.match(
      css,
      /^\.sr-only\s*\{[^}]*position:\s*absolute\s*;[^}]*\}/m,
      `${relPath} must define .sr-only`,
    );
  }
});

test('Vite configs remove @tailwindcss/vite plugin wiring', () => {
  for (const relPath of VITE_CONFIG_FILES) {
    const src = readRepoFile(relPath);
    assert.doesNotMatch(
      src,
      /@tailwindcss\/vite/,
      `${relPath} must not import @tailwindcss/vite`,
    );
    assert.doesNotMatch(
      src,
      /\btailwindcss\s*\(/,
      `${relPath} must not register tailwindcss() plugin`,
    );
  }
});

test('package manifests remove tailwindcss and @tailwindcss/vite dependencies', () => {
  for (const relPath of PACKAGE_JSON_FILES) {
    const pkg = JSON.parse(readRepoFile(relPath));
    const declared = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ]);
    assert.equal(declared.has('tailwindcss'), false, `${relPath} must not declare tailwindcss`);
    assert.equal(declared.has('@tailwindcss/vite'), false, `${relPath} must not declare @tailwindcss/vite`);
  }
});
