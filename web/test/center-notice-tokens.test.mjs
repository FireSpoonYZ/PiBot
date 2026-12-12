import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOTICE_CSS_PATH = path.join(ROOT, 'web', 'src', 'notice', 'notice-layer.css');
const CENTER_CSS_PATH = path.join(ROOT, 'center-web', 'styles.css');

const OPTIONAL_NOTICE_VARS = new Set(['--shadow-float']);
const DARK_MEDIA_RE = /^@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)$/i;

const REQUIRED_SEMANTIC_TOKENS = [
  '--border-default',
  '--ink-primary',
  '--state-info-soft',
  '--state-attention-soft',
  '--state-live-soft',
];

const TONE_SELECTORS = [
  '.notice-layer-card.is-info',
  '.notice-layer-card.is-warning',
  '.notice-layer-card.is-error',
  '.notice-layer-card.is-success',
];

const CARD_AND_CHILD_SELECTORS = [
  '.notice-layer-card',
  '.notice-layer-card:focus-visible',
  '.notice-layer-action',
  '.notice-layer-icon',
  '.notice-layer-title',
  '.notice-layer-detail-toggle',
  '.notice-layer-dismiss',
  '.notice-layer-dismiss:hover',
  '.notice-layer-detail-code',
];

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function splitTopLevel(input, delimiter) {
  const parts = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (ch === delimiter && parenDepth === 0 && bracketDepth === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function findMatchingDelimiter(str, openIdx, openChar, closeChar) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function normalizeSelector(selector) {
  return selector
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/=\s*"([^"]+)"/g, '=$1')
    .replace(/=\s*'([^']+)'/g, '=$1');
}

function parseDeclarations(body) {
  const declarations = [];
  for (const raw of splitTopLevel(body, ';')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) continue;
    const prop = trimmed.slice(0, colonIdx).trim();
    const value = trimmed.slice(colonIdx + 1).trim();
    if (prop) declarations.push({ prop, value });
  }
  return declarations;
}

function parseCssRules(css, atStack = []) {
  const rules = [];
  let i = 0;
  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i])) i += 1;
    if (i >= css.length) break;

    const start = i;
    let quote = null;
    while (i < css.length) {
      const ch = css[i];
      if (quote) {
        if (ch === '\\') {
          i += 1;
        } else if (ch === quote) {
          quote = null;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ';' || ch === '{') {
        break;
      }
      i += 1;
    }

    if (i >= css.length) break;
    if (css[i] === ';') {
      i += 1;
      continue;
    }

    const prelude = css.slice(start, i).trim().replace(/\s+/g, ' ');
    const closeIdx = findMatchingDelimiter(css, i, '{', '}');
    assert.notEqual(closeIdx, -1, `Unclosed CSS block for prelude: ${prelude}`);
    const body = css.slice(i + 1, closeIdx);
    i = closeIdx + 1;

    if (prelude.startsWith('@')) {
      if (!/^@keyframes\b/i.test(prelude)) {
        rules.push(...parseCssRules(body, [...atStack, prelude]));
      }
      continue;
    }

    const selectors = splitTopLevel(prelude, ',')
      .map(normalizeSelector)
      .filter(Boolean);
    rules.push({
      atStack,
      selectors,
      declarations: parseDeclarations(body),
    });
  }
  return rules;
}

function extractTopLevelVarCalls(value) {
  const calls = [];
  let i = 0;
  while (i < value.length) {
    const idx = value.indexOf('var(', i);
    if (idx === -1) break;
    if (idx > 0 && /[A-Za-z0-9_-]/.test(value[idx - 1])) {
      i = idx + 4;
      continue;
    }
    const openIdx = idx + 3;
    const closeIdx = findMatchingDelimiter(value, openIdx, '(', ')');
    assert.notEqual(closeIdx, -1, `Unclosed var() in value: ${value}`);
    calls.push({
      start: idx,
      end: closeIdx + 1,
      raw: value.slice(idx, closeIdx + 1),
      inner: value.slice(openIdx + 1, closeIdx),
    });
    i = closeIdx + 1;
  }
  return calls;
}

function parseVarInner(inner) {
  const commaIdx = inner.indexOf(',');
  if (commaIdx === -1) {
    return { name: inner.trim(), fallback: null };
  }
  return {
    name: inner.slice(0, commaIdx).trim(),
    fallback: inner.slice(commaIdx + 1).trim(),
  };
}

function inspectVarChain(inner) {
  const names = [];
  let current = inner;
  while (true) {
    const { name, fallback } = parseVarInner(current);
    names.push(name);
    if (fallback === null) {
      return { names, literalFallback: null };
    }
    const trimmed = fallback.trim();
    if (trimmed.startsWith('var(')) {
      const closeIdx = findMatchingDelimiter(trimmed, 3, '(', ')');
      if (closeIdx === trimmed.length - 1) {
        current = trimmed.slice(4, closeIdx);
        continue;
      }
    }
    return { names, literalFallback: trimmed };
  }
}

function resolveSingleVar(inner, scopeVars, rootVars, visiting = new Set()) {
  const { name, fallback } = parseVarInner(inner);
  let failureReason = null;

  if (scopeVars.has(name)) {
    if (visiting.has(name)) {
      failureReason = `cycle on ${name}`;
    } else {
      const nextVisiting = new Set(visiting);
      nextVisiting.add(name);
      const sub = resolveCssValue(scopeVars.get(name), scopeVars, rootVars, nextVisiting);
      if (sub.ok) {
        const hitRootVars = rootVars.has(name) ? [name, ...sub.hitRootVars] : sub.hitRootVars;
        return { ok: true, resolved: sub.resolved, hitRootVars };
      }
      failureReason = sub.unresolved;
    }
  }

  if (fallback !== null) {
    return resolveCssValue(fallback, scopeVars, rootVars, visiting);
  }

  return { ok: false, unresolved: failureReason ?? name };
}

function resolveCssValue(value, scopeVars, rootVars, visiting = new Set()) {
  const calls = extractTopLevelVarCalls(value);
  if (calls.length === 0) {
    return { ok: true, resolved: value, hitRootVars: [] };
  }
  let out = '';
  let cursor = 0;
  const hitRootVars = [];
  for (const call of calls) {
    out += value.slice(cursor, call.start);
    const res = resolveSingleVar(call.inner, scopeVars, rootVars, visiting);
    if (!res.ok) {
      return res;
    }
    out += res.resolved;
    hitRootVars.push(...res.hitRootVars);
    cursor = call.end;
  }
  out += value.slice(cursor);
  return { ok: true, resolved: out, hitRootVars };
}

function collectCustomProps(rules, predicate) {
  const map = new Map();
  for (const rule of rules) {
    if (!predicate(rule)) continue;
    for (const decl of rule.declarations) {
      if (decl.prop.startsWith('--')) {
        map.set(decl.prop, decl.value);
      }
    }
  }
  return map;
}

function collectDeclarations(rules, selector) {
  const decls = [];
  for (const rule of rules) {
    if (rule.selectors.includes(selector)) {
      decls.push(...rule.declarations);
    }
  }
  return decls;
}

function loadTokenContexts() {
  const centerCss = stripCssComments(readFileSync(CENTER_CSS_PATH, 'utf8'));
  const tokensPath = '../web/src/design-system/tokens.css';
  const imported = centerCss.match(/^\s*@import\s+['"]([^'"]+)['"]\s*;/);
  assert.equal(imported?.[1], tokensPath, 'Center must import the shared theme before its own rules');
  const tokens = readFileSync(path.resolve(path.dirname(CENTER_CSS_PATH), tokensPath), 'utf8');
  const centerRules = parseCssRules(stripCssComments(tokens) + '\n' + centerCss);
  const noticeRules = parseCssRules(stripCssComments(readFileSync(NOTICE_CSS_PATH, 'utf8')));

  const light = collectCustomProps(
    centerRules,
    (rule) => rule.atStack.length === 0 && rule.selectors.includes(':root'),
  );
  const darkExplicitOverrides = collectCustomProps(
    centerRules,
    (rule) => rule.atStack.length === 0 && rule.selectors.includes(':root[data-theme=dark]'),
  );
  const darkSystemOverrides = collectCustomProps(
    centerRules,
    (rule) =>
      rule.atStack.length === 1 &&
      DARK_MEDIA_RE.test(rule.atStack[0]) &&
      rule.selectors.includes(':root[data-theme=system]'),
  );
  const darkDefaultOverrides = collectCustomProps(
    centerRules,
    (rule) =>
      rule.atStack.length === 1 &&
      DARK_MEDIA_RE.test(rule.atStack[0]) &&
      rule.selectors.includes(':root:not([data-theme])'),
  );

  const themes = {
    light,
    darkExplicit: new Map([...light, ...darkExplicitOverrides]),
    darkSystem: new Map([...light, ...darkSystemOverrides]),
    darkDefault: new Map([...light, ...darkDefaultOverrides]),
  };

  return {
    centerRules,
    noticeRules,
    overrides: {
      darkExplicit: darkExplicitOverrides,
      darkSystem: darkSystemOverrides,
      darkDefault: darkDefaultOverrides,
    },
    themes,
  };
}

function buildCardScope(noticeRules, rootVars, toneSelector) {
  const baseProps = collectCustomProps(
    noticeRules,
    (rule) => rule.selectors.includes('.notice-layer-card'),
  );
  const toneProps = toneSelector
    ? collectCustomProps(noticeRules, (rule) => rule.selectors.includes(toneSelector))
    : new Map();
  return new Map([...rootVars, ...baseProps, ...toneProps]);
}

test('center-web/styles.css defines the 5 notice semantic tokens on :root for light and dark blocks', () => {
  const { themes, overrides } = loadTokenContexts();

  assert.ok(themes.light.size > 0, 'Expected :root custom properties in center-web/styles.css');
  assert.ok(overrides.darkExplicit.size > 0, 'Expected :root[data-theme=dark] block in center-web/styles.css');
  assert.ok(
    overrides.darkSystem.size > 0,
    'Expected @media (prefers-color-scheme: dark) :root[data-theme=system] block in center-web/styles.css',
  );
  assert.ok(
    overrides.darkDefault.size > 0,
    'Expected @media (prefers-color-scheme: dark) :root:not([data-theme]) block in center-web/styles.css',
  );

  for (const token of REQUIRED_SEMANTIC_TOKENS) {
    assert.ok(themes.light.has(token), `Missing ${token} on :root in center-web/styles.css`);
  }

  for (const [mode, scope] of Object.entries(themes)) {
    if (mode === 'light') continue;
    for (const token of REQUIRED_SEMANTIC_TOKENS) {
      // Soft colors may inherit an rgba() whose channel values change with the theme.
      const light = resolveCssValue(`var(${token})`, themes.light, themes.light);
      const dark = resolveCssValue(`var(${token})`, scope, scope);
      assert.ok(light.ok && dark.ok, `${token} must resolve in light and ${mode}`);
      assert.notEqual(dark.resolved, light.resolved, `${token} must adapt to ${mode}`);
    }
  }
});

test('every var() fallback chain in .notice-layer-card (base + 4 tones) and action/child rules resolves via :root in light and dark themes', () => {
  const { noticeRules, themes } = loadTokenContexts();

  for (const selector of [...CARD_AND_CHILD_SELECTORS, ...TONE_SELECTORS]) {
    assert.ok(
      collectDeclarations(noticeRules, selector).length > 0,
      `Expected declarations for ${selector} in web/src/notice/notice-layer.css`,
    );
  }

  const variants = [
    { label: 'base', toneSelector: null },
    ...TONE_SELECTORS.map((toneSelector) => ({ label: toneSelector, toneSelector })),
  ];

  for (const [themeName, rootVars] of Object.entries(themes)) {
    for (const { label, toneSelector } of variants) {
      const scopeVars = buildCardScope(noticeRules, rootVars, toneSelector);
      const selectorsToCheck = toneSelector
        ? [...CARD_AND_CHILD_SELECTORS, toneSelector]
        : CARD_AND_CHILD_SELECTORS;

      for (const selector of selectorsToCheck) {
        const declarations = collectDeclarations(noticeRules, selector);
        for (const decl of declarations) {
          for (const call of extractTopLevelVarCalls(decl.value)) {
            const { names, literalFallback } = inspectVarChain(call.inner);
            if (
              names.length === 1 &&
              OPTIONAL_NOTICE_VARS.has(names[0]) &&
              literalFallback === null
            ) {
              continue;
            }

            const res = resolveSingleVar(call.inner, scopeVars, rootVars);
            assert.equal(
              res.ok,
              true,
              `[${themeName}/${label}] ${selector} (${decl.prop}): failed to resolve ${call.raw} (unresolved: ${res.unresolved})`,
            );
            assert.equal(
              res.resolved.includes('var('),
              false,
              `[${themeName}/${label}] ${selector} (${decl.prop}): leftover var() in "${res.resolved}"`,
            );

            if (literalFallback === null || selector === '.notice-layer-card') {
              assert.ok(
                res.hitRootVars.length > 0,
                `[${themeName}/${label}] ${selector} (${decl.prop}): ${call.raw} did not resolve through any :root variable in center-web/styles.css`,
              );
            }
          }
        }
      }
    }
  }
});

test('dark theme blocks adapt all NoticeLayer card tone tokens and action text consistently', () => {
  const { noticeRules, themes } = loadTokenContexts();
  const variants = [
    { label: 'base', toneSelector: null },
    ...TONE_SELECTORS.map((toneSelector) => ({ label: toneSelector, toneSelector })),
  ];
  const cardTokenExprs = [
    ['--notice-accent', 'var(--notice-accent)'],
    ['--notice-soft', 'var(--notice-soft)'],
    ['--notice-border', 'var(--notice-border)'],
    ['--notice-ink', 'var(--notice-ink)'],
    ['--notice-surface', 'var(--notice-surface)'],
  ];

  for (const { label, toneSelector } of variants) {
    const lightScope = buildCardScope(noticeRules, themes.light, toneSelector);
    const darkExplicitScope = buildCardScope(noticeRules, themes.darkExplicit, toneSelector);
    const darkSystemScope = buildCardScope(noticeRules, themes.darkSystem, toneSelector);
    const darkDefaultScope = buildCardScope(noticeRules, themes.darkDefault, toneSelector);

    for (const [tokenName, expr] of cardTokenExprs) {
      const lightRes = resolveCssValue(expr, lightScope, themes.light);
      const darkExplicitRes = resolveCssValue(expr, darkExplicitScope, themes.darkExplicit);
      const darkSystemRes = resolveCssValue(expr, darkSystemScope, themes.darkSystem);
      const darkDefaultRes = resolveCssValue(expr, darkDefaultScope, themes.darkDefault);

      assert.equal(lightRes.ok, true, `[light/${label}] ${tokenName} failed to resolve`);
      assert.equal(darkExplicitRes.ok, true, `[darkExplicit/${label}] ${tokenName} failed to resolve`);
      assert.equal(darkSystemRes.ok, true, `[darkSystem/${label}] ${tokenName} failed to resolve`);
      assert.equal(darkDefaultRes.ok, true, `[darkDefault/${label}] ${tokenName} failed to resolve`);

      assert.notEqual(
        darkExplicitRes.resolved,
        lightRes.resolved,
        `[${label}] ${tokenName} should adapt in dark theme (got "${darkExplicitRes.resolved}" in both light and dark)`,
      );
      assert.equal(
        darkSystemRes.resolved,
        darkExplicitRes.resolved,
        `[${label}] ${tokenName} differs between :root[data-theme=dark] and @media (prefers-color-scheme: dark) :root[data-theme=system]`,
      );
      assert.equal(
        darkDefaultRes.resolved,
        darkExplicitRes.resolved,
        `[${label}] ${tokenName} differs between :root[data-theme=dark] and @media (prefers-color-scheme: dark) :root:not([data-theme])`,
      );
    }
  }
});

test('notice tones use the shared semantic tokens and retain border and ink fallbacks', () => {
  const { noticeRules, themes } = loadTokenContexts();
  const cases = [
    { token: '--border-default', preferred: '--state-info-border', toneSelector: '.notice-layer-card.is-info', expr: 'var(--notice-border)' },
    { token: '--ink-primary', preferred: '--state-info-ink', toneSelector: '.notice-layer-card.is-info', expr: 'var(--notice-ink)' },
    { token: '--state-info-soft', toneSelector: '.notice-layer-card.is-info', expr: 'var(--notice-soft)' },
    { token: '--state-attention-soft', toneSelector: '.notice-layer-card.is-warning', expr: 'var(--notice-soft)' },
    { token: '--state-live-soft', toneSelector: '.notice-layer-card.is-success', expr: 'var(--notice-soft)' },
  ];

  for (const { token, preferred, toneSelector, expr } of cases) {
    const scope = buildCardScope(noticeRules, themes.light, toneSelector);
    if (preferred) {
      assert.ok(resolveCssValue(expr, scope, themes.light).hitRootVars.includes(preferred));
      scope.delete(preferred);
    }
    assert.ok(resolveCssValue(expr, scope, themes.light).hitRootVars.includes(token));
    scope.delete(token);
    assert.equal(resolveCssValue(expr, scope, themes.light).ok, false, `${expr} must depend on ${token}`);
  }
});
