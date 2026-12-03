import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const devicesTabTsx = readFileSync(new URL('../src/center-admin/DevicesTab.tsx', import.meta.url), 'utf8');
const schemaConfigFormTsx = readFileSync(new URL('../src/center-admin/SchemaConfigForm.tsx', import.meta.url), 'utf8');
const filesPanelTsx = readFileSync(new URL('../src/center-files/FilesPanel.tsx', import.meta.url), 'utf8');
const hubPartsTsx = readFileSync(new URL('../src/screens/HubParts.tsx', import.meta.url), 'utf8');
const libraryScreensTsx = readFileSync(new URL('../src/screens/LibraryScreens.tsx', import.meta.url), 'utf8');

function extractJsxHandler(source, anchor, propName = 'onKeyDown') {
  const anchorIndex = source.indexOf(anchor);
  assert.notEqual(anchorIndex, -1, `Expected anchor ${JSON.stringify(anchor)}`);
  const propToken = `${propName}={`;
  const propIndex = source.indexOf(propToken, anchorIndex);
  assert.notEqual(propIndex, -1, `Expected ${propToken} after ${JSON.stringify(anchor)}`);
  const exprStart = propIndex + propToken.length;
  let depth = 1;
  let quote = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = exprStart; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(exprStart, i).trim();
      }
    }
  }
  assert.fail(`Unbalanced braces while extracting ${propToken} after ${JSON.stringify(anchor)}`);
}

function compileHandler(expr, bindings) {
  const names = Object.keys(bindings);
  const values = Object.values(bindings);
  return new Function(...names, `'use strict'; return (${expr});`)(...values);
}

function makeKeyEvent({
  key,
  keyCode = 0,
  isComposing = false,
  shiftKey = false,
  target = null,
  currentTarget = null,
} = {}) {
  let defaultPrevented = false;
  return {
    key,
    keyCode,
    shiftKey,
    target,
    currentTarget,
    nativeEvent: { isComposing, keyCode },
    preventDefault() {
      defaultPrevented = true;
    },
    get defaultPrevented() {
      return defaultPrevented;
    },
  };
}

test('DevicesTab rename input guards IME Enter/Escape (isComposing and WebKit keyCode 229) and has accessible name', () => {
  const renameStart = devicesTabTsx.indexOf('ca-rename-row');
  assert.notEqual(renameStart, -1);
  const renameEnd = devicesTabTsx.indexOf('</div>', renameStart);
  assert.notEqual(renameEnd, -1);
  const renameBlock = devicesTabTsx.slice(renameStart, renameEnd);
  const renameInputMatch = renameBlock.match(/<input\b[\s\S]*?\/>/);
  assert.ok(renameInputMatch, 'Expected rename <input> inside ca-rename-row');
  assert.match(renameInputMatch[0], /aria-label=\{t\('[^']+',\s*'[^']+'\)\}/, 'rename input must define a bilingual aria-label');
  assert.match(renameBlock, /aria-label=\{t\('保存名称',\s*'Save name'\)\}/, 'explicit Save button must remain');
  assert.match(renameBlock, /aria-label=\{t\('取消',\s*'Cancel'\)\}/, 'explicit Cancel button must remain');

  const expr = extractJsxHandler(devicesTabTsx, 'ca-rename-row', 'onKeyDown');
  const device = { deviceId: 'dev-1', name: 'Workstation' };
  const saved = [];
  const renameStates = [];

  const runHandler = (event, { renamingBusy = false } = {}) => {
    const handler = compileHandler(expr, {
      device,
      renamingBusy,
      handleSaveDeviceRename: d => saved.push(d),
      setRenamingDeviceId: id => renameStates.push(id),
    });
    handler(event);
  };

  // IME composition (standard isComposing: true) must suppress both Enter and Escape.
  const imeEnter = makeKeyEvent({ key: 'Enter', keyCode: 13, isComposing: true });
  runHandler(imeEnter);
  assert.equal(saved.length, 0);
  assert.equal(imeEnter.defaultPrevented, false);

  const imeEscape = makeKeyEvent({ key: 'Escape', keyCode: 27, isComposing: true });
  runHandler(imeEscape);
  assert.equal(renameStates.length, 0);
  assert.equal(imeEscape.defaultPrevented, false);

  // WebKit keyCode 229 quirk (even when isComposing is false) must also suppress Enter and Escape.
  const webkitEnter = makeKeyEvent({ key: 'Enter', keyCode: 229, isComposing: false });
  runHandler(webkitEnter);
  assert.equal(saved.length, 0);
  assert.equal(webkitEnter.defaultPrevented, false);

  const webkitEscape = makeKeyEvent({ key: 'Escape', keyCode: 229, isComposing: false });
  runHandler(webkitEscape);
  assert.equal(renameStates.length, 0);
  assert.equal(webkitEscape.defaultPrevented, false);

  // Non-composing Enter saves; non-composing Escape cancels only when not busy.
  const normalEnter = makeKeyEvent({ key: 'Enter', keyCode: 13, isComposing: false });
  runHandler(normalEnter);
  assert.deepEqual(saved, [device]);
  assert.equal(normalEnter.defaultPrevented, true);

  const busyEscape = makeKeyEvent({ key: 'Escape', keyCode: 27, isComposing: false });
  runHandler(busyEscape, { renamingBusy: true });
  assert.equal(renameStates.length, 0);
  assert.equal(busyEscape.defaultPrevented, false);

  const normalEscape = makeKeyEvent({ key: 'Escape', keyCode: 27, isComposing: false });
  runHandler(normalEscape, { renamingBusy: false });
  assert.deepEqual(renameStates, [null]);
  assert.equal(normalEscape.defaultPrevented, true);
});

test('SchemaConfigForm array draft input ignores IME Enter (isComposing and WebKit keyCode 229)', () => {
  const expr = extractJsxHandler(schemaConfigFormTsx, 'const addDraft = () => {', 'onKeyDown');
  let addCalls = 0;
  const handler = compileHandler(expr, {
    addDraft: () => {
      addCalls += 1;
    },
  });

  const imeEnter = makeKeyEvent({ key: 'Enter', keyCode: 13, isComposing: true });
  handler(imeEnter);
  assert.equal(addCalls, 0);
  assert.equal(imeEnter.defaultPrevented, false);

  const webkitEnter = makeKeyEvent({ key: 'Enter', keyCode: 229, isComposing: false });
  handler(webkitEnter);
  assert.equal(addCalls, 0);
  assert.equal(webkitEnter.defaultPrevented, false);

  const letterKey = makeKeyEvent({ key: 'a', keyCode: 65, isComposing: false });
  handler(letterKey);
  assert.equal(addCalls, 0);
  assert.equal(letterKey.defaultPrevented, false);

  const normalEnter = makeKeyEvent({ key: 'Enter', keyCode: 13, isComposing: false });
  handler(normalEnter);
  assert.equal(addCalls, 1);
  assert.equal(normalEnter.defaultPrevented, true);
});

test('FilesPanel grid cards and list rows do not intercept Enter/Space from nested action buttons', () => {
  for (const anchor of ['cf-file-card', 'cf-file-row']) {
    const expr = extractJsxHandler(filesPanelTsx, anchor, 'onKeyDown');
    const file = { fileId: 'file-1', name: 'report.pdf' };
    const selected = [];
    const handler = compileHandler(expr, {
      file,
      handleSelectFile: f => selected.push(f),
    });

    const rowEl = { tagName: 'DIV', className: anchor };
    const childBtn = { tagName: 'BUTTON' };

    // Bubbled Enter/Space from inner Quote/Download button must NOT preventDefault or select row.
    for (const key of ['Enter', ' ']) {
      const bubbled = makeKeyEvent({ key, target: childBtn, currentTarget: rowEl });
      handler(bubbled);
      assert.equal(bubbled.defaultPrevented, false, `${anchor} must not preventDefault bubbled ${JSON.stringify(key)}`);
      assert.equal(selected.length, 0, `${anchor} must not call handleSelectFile on bubbled ${JSON.stringify(key)}`);
    }

    // Direct Enter/Space on the focused listitem itself still selects the file.
    for (const key of ['Enter', ' ']) {
      const direct = makeKeyEvent({ key, target: rowEl, currentTarget: rowEl });
      handler(direct);
      assert.equal(direct.defaultPrevented, true, `${anchor} must preventDefault direct ${JSON.stringify(key)}`);
    }
    assert.deepEqual(selected, [file, file]);
  }

  // Outer containers remain role="listitem" divs (never nested <button>) with click stopPropagation on action buttons.
  assert.match(filesPanelTsx, /role="listitem"\s+className=\{`cf-file-card/);
  assert.match(filesPanelTsx, /role="listitem"\s+className=\{`cf-file-row/);
  assert.match(filesPanelTsx, /onClick=\{e => \{\s*e\.stopPropagation\(\);\s*onQuoteInChat\(file\);/);
  assert.match(filesPanelTsx, /onClick=\{e => \{\s*e\.stopPropagation\(\);\s*void handleQuickDownload\(file\);/);
});

test('HubArchivedRow lets nested restore/delete buttons handle Enter/Space and avoids button-in-button roles', () => {
  assert.match(hubPartsTsx, /className=\{`hub-bot-row is-archived[\s\S]*?role="listitem"/);
  assert.doesNotMatch(hubPartsTsx, /className=\{`hub-bot-row is-archived[\s\S]*?role="button"/);
  assert.match(
    libraryScreensTsx,
    /className="grok-card-group grok-archived-list-group"\s+role="list"\s+aria-label=\{t\(/,
  );
  assert.match(libraryScreensTsx, /onClick=\{e => \{\s*e\.stopPropagation\(\);\s*onUnarchive\(item\);/);
  assert.match(libraryScreensTsx, /onClick=\{e => \{\s*e\.stopPropagation\(\);\s*onRequestDelete\(item\);/);

  const expr = extractJsxHandler(hubPartsTsx, 'export function HubArchivedRow', 'onKeyDown');
  let openCalls = 0;
  const forwardedMenuKeys = [];
  const handler = compileHandler(expr, {
    onOpen: () => {
      openCalls += 1;
    },
    interactions: {
      onKeyDown: e => forwardedMenuKeys.push(e.key),
    },
  });

  const rowEl = { tagName: 'DIV', className: 'hub-bot-row is-archived' };
  const restoreBtn = { tagName: 'BUTTON' };

  // Enter/Space/ContextMenu from nested Restore or Delete button must not be intercepted by the row.
  for (const key of ['Enter', ' ', 'ContextMenu']) {
    const bubbled = makeKeyEvent({ key, target: restoreBtn, currentTarget: rowEl });
    handler(bubbled);
    assert.equal(bubbled.defaultPrevented, false);
    assert.equal(openCalls, 0);
    assert.equal(forwardedMenuKeys.length, 0);
  }

  // Enter and Space directly on the focused row open read-only history.
  for (const key of ['Enter', ' ']) {
    const direct = makeKeyEvent({ key, target: rowEl, currentTarget: rowEl });
    handler(direct);
    assert.equal(direct.defaultPrevented, true);
  }
  assert.equal(openCalls, 2);
  assert.equal(forwardedMenuKeys.length, 0);

  // Shift+F10 and ContextMenu directly on the row still forward to interactions.onKeyDown.
  handler(makeKeyEvent({ key: 'F10', shiftKey: true, target: rowEl, currentTarget: rowEl }));
  handler(makeKeyEvent({ key: 'ContextMenu', target: rowEl, currentTarget: rowEl }));
  assert.deepEqual(forwardedMenuKeys, ['F10', 'ContextMenu']);
  assert.equal(openCalls, 2);
});
