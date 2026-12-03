import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isCoarsePointer, useCoarsePointer } from '../src/useCoarsePointer.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

function collectSourceFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      results.push(...collectSourceFiles(fullPath));
    } else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

test('useCoarsePointer module is Node-import safe and isCoarsePointer guards window.matchMedia', () => {
  assert.equal(typeof useCoarsePointer, 'function');
  assert.equal(typeof isCoarsePointer, 'function');
  if (typeof globalThis.window === 'undefined') {
    assert.equal(isCoarsePointer(), false);
  }

  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const setWindow = (value) => {
    Object.defineProperty(globalThis, 'window', {
      value,
      configurable: true,
      writable: true,
    });
  };

  try {
    setWindow(undefined);
    assert.equal(isCoarsePointer(), false);

    setWindow({});
    assert.equal(isCoarsePointer(), false);

    const queries = [];
    setWindow({
      matchMedia(query) {
        queries.push(query);
        return { matches: false };
      },
    });
    assert.equal(isCoarsePointer(), false);

    setWindow({
      matchMedia(query) {
        queries.push(query);
        return { matches: query === '(pointer: coarse)' };
      },
    });
    assert.equal(isCoarsePointer(), true);
    assert.deepEqual(queries, ['(pointer: coarse)', '(pointer: coarse)']);
  } finally {
    if (hadWindow && originalDescriptor) {
      Object.defineProperty(globalThis, 'window', originalDescriptor);
    } else {
      delete globalThis.window;
    }
  }
});

test('web/src/useCoarsePointer.ts uses standard MediaQueryList change events without deprecated addListener', () => {
  const src = readFileSync(new URL('../src/useCoarsePointer.ts', import.meta.url), 'utf8');
  assert.match(src, /export\s+function\s+useCoarsePointer\s*\(\s*\)\s*:\s*boolean/);
  assert.match(
    src,
    /typeof\s+window\s*!==\s*['"]undefined['"]\s*&&[\s\S]*?typeof\s+window\.matchMedia\s*===\s*['"]function['"]/,
  );
  assert.match(
    src,
    /typeof\s+window\s*===\s*['"]undefined['"]\s*\|\|\s*typeof\s+window\.matchMedia\s*!==\s*['"]function['"]/,
  );
  assert.match(src, /mql\.addEventListener\(\s*['"]change['"]\s*,\s*onChange\s*\)/);
  assert.match(src, /mql\.removeEventListener\(\s*['"]change['"]\s*,\s*onChange\s*\)/);
  assert.doesNotMatch(src, /\baddListener\b|\bremoveListener\b/);
  assert.doesNotMatch(src, /\bcreateContext\b/);
});

test('web/src and desktop/web/src have only one canonical useCoarsePointer implementation', () => {
  const roots = [
    path.join(repoRoot, 'web', 'src'),
    path.join(repoRoot, 'desktop', 'web', 'src'),
  ];
  const files = roots.flatMap(collectSourceFiles);
  assert.ok(files.length > 0, 'Expected TypeScript source files under web/src and desktop/web/src');

  const hookDefinitions = [];
  const coarseQuerySites = [];

  for (const file of files) {
    const rel = path.relative(repoRoot, file).split(path.sep).join('/');
    const src = readFileSync(file, 'utf8');
    if (/\bfunction\s+use(?:Is)?CoarsePointer\b|\bconst\s+use(?:Is)?CoarsePointer\s*=/.test(src)) {
      hookDefinitions.push(rel);
    }
    if (/['"]\(pointer:\s*coarse\)['"]/.test(src)) {
      coarseQuerySites.push(rel);
    }
  }

  hookDefinitions.sort();
  coarseQuerySites.sort();

  assert.deepEqual(
    hookDefinitions,
    ['web/src/useCoarsePointer.ts'],
    'Only web/src/useCoarsePointer.ts may define useCoarsePointer / useIsCoarsePointer',
  );
  assert.deepEqual(
    coarseQuerySites,
    ['web/src/native/tauri-host.ts', 'web/src/useCoarsePointer.ts'],
    'Only web/src/useCoarsePointer.ts (and non-React native haptic guard in tauri-host.ts) may query (pointer: coarse)',
  );

  const screensTypes = readFileSync(new URL('../src/screens/types.ts', import.meta.url), 'utf8');
  assert.match(
    screensTypes,
    /export\s*\{[\s\S]*?\bisCoarsePointer\b[\s\S]*?\buseCoarsePointer\b[\s\S]*?\buseCoarsePointer\s+as\s+useIsCoarsePointer\b[\s\S]*?\}\s*from\s*['"]\.\.\/useCoarsePointer['"]\s*;/,
  );

  const expectedImports = [
    ['../src/ChatTurnMeta.tsx', './useCoarsePointer'],
    ['../src/ComposerFlowStrips.tsx', './useCoarsePointer'],
    ['../src/ToolCallCard.tsx', './useCoarsePointer'],
    ['../src/gbot-ui/ConversationContextMenu.tsx', '../useCoarsePointer'],
    ['../src/tasks/TaskCreateView.tsx', '../useCoarsePointer'],
    ['../src/tasks/TaskDetailView.tsx', '../useCoarsePointer'],
    ['../../desktop/web/src/Scopes.tsx', '../../../web/src/useCoarsePointer'],
  ];
  for (const [relPath, specifier] of expectedImports) {
    const src = readFileSync(new URL(relPath, import.meta.url), 'utf8');
    const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      src,
      new RegExp(`import\\s*\\{[^}]*\\buseCoarsePointer\\b[^}]*\\}\\s*from\\s*['"]${escaped}['"]\\s*;`),
      `Expected ${relPath} to import useCoarsePointer from ${specifier}`,
    );
  }
});
