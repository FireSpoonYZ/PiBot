import { createElement, Fragment, memo, useMemo, type ReactNode } from 'react';

export type HighlightTokenType =
  | 'plain'
  | 'comment'
  | 'string'
  | 'keyword'
  | 'number'
  | 'type'
  | 'function'
  | 'property'
  | 'operator'
  | 'punctuation'
  | 'tag'
  | 'attr'
  | 'variable'
  | 'diff-add'
  | 'diff-del'
  | 'diff-hunk';

export type HighlightLanguage =
  | 'ts'
  | 'tsx'
  | 'js'
  | 'jsx'
  | 'json'
  | 'bash'
  | 'python'
  | 'css'
  | 'html'
  | 'yaml'
  | 'sql'
  | 'rust'
  | 'go'
  | 'diff';

export interface HighlightToken {
  type: HighlightTokenType;
  value: string;
}

const LANGUAGE_ALIASES: Record<string, HighlightLanguage> = {
  ts: 'ts',
  typescript: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
  js: 'js',
  javascript: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  bash: 'bash',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  shellsession: 'bash',
  console: 'bash',
  py: 'python',
  python: 'python',
  python3: 'python',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'html',
  htm: 'html',
  xml: 'html',
  svg: 'html',
  xhtml: 'html',
  yaml: 'yaml',
  yml: 'yaml',
  sql: 'sql',
  postgresql: 'sql',
  postgres: 'sql',
  mysql: 'sql',
  sqlite: 'sql',
  rs: 'rust',
  rust: 'rust',
  go: 'go',
  golang: 'go',
  diff: 'diff',
  patch: 'diff',
};

const MAX_CACHE_ENTRIES = 128;
const MAX_CACHEABLE_CODE_LENGTH = 16_384;
const MAX_HIGHLIGHT_CODE_LENGTH = 60_000;

const highlightCache = new Map<string, HighlightToken[][]>();

/** Parse a readable language label from a `language-*` class or raw fence info string; falls back to `'code'`. */
export function parseCodeLanguage(raw?: string | null): string {
  if (!raw) return 'code';
  const trimmed = raw.trim();
  if (!trimmed) return 'code';
  const classMatch = /(?:^|\s)language-([^\s]+)/i.exec(trimmed);
  const candidate = classMatch ? classMatch[1] : trimmed.split(/\s+/, 1)[0];
  const cleaned = candidate.replace(/[^a-zA-Z0-9_+#.-]/g, '').toLowerCase();
  return cleaned || 'code';
}

/** Normalize a raw fence language / className into a supported highlighter profile, or null if unsupported. */
export function normalizeHighlightLanguage(raw?: string | null): HighlightLanguage | null {
  const label = parseCodeLanguage(raw);
  if (label === 'code') return null;
  return LANGUAGE_ALIASES[label] ?? null;
}

export function clearHighlightCache(): void {
  highlightCache.clear();
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  );
}

function isAsciiDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isUpperTypeName(ident: string): boolean {
  if (ident.length < 2) return false;
  const first = ident.charCodeAt(0);
  if (first < 65 || first > 90) return false;
  for (let i = 1; i < ident.length; i += 1) {
    const c = ident.charCodeAt(i);
    if (c >= 97 && c <= 122) return true;
  }
  return false;
}

function pushToken(tokens: HighlightToken[], type: HighlightTokenType, value: string): void {
  if (!value) return;
  const prev = tokens[tokens.length - 1];
  if (prev && prev.type === type) {
    prev.value += value;
  } else {
    tokens.push({ type, value });
  }
}

function splitTokensIntoLines(tokens: HighlightToken[]): HighlightToken[][] {
  const lines: HighlightToken[][] = [[]];
  for (let tIdx = 0; tIdx < tokens.length; tIdx += 1) {
    const token = tokens[tIdx];
    const value = token.value;
    if (!value.includes('\n')) {
      pushToken(lines[lines.length - 1], token.type, value);
      continue;
    }
    const parts = value.split('\n');
    for (let p = 0; p < parts.length; p += 1) {
      if (p > 0) lines.push([]);
      if (parts[p]) {
        pushToken(lines[lines.length - 1], token.type, parts[p]);
      }
    }
  }
  return lines;
}

function readLineEnd(code: string, start: number): number {
  const nl = code.indexOf('\n', start);
  return nl === -1 ? code.length : nl;
}

function readQuotedString(code: string, start: number, quote: string, multiline: boolean): number {
  let i = start + 1;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '\\') {
      i += i + 1 < code.length ? 2 : 1;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    if (!multiline && ch === '\n') {
      return i;
    }
    i += 1;
  }
  return code.length;
}

function readNumberLiteral(code: string, start: number): number {
  let i = start;
  if (code[i] === '0' && i + 1 < code.length) {
    const next = code[i + 1];
    if (next === 'x' || next === 'X') {
      i += 2;
      while (i < code.length && (isHexDigit(code[i]) || code[i] === '_')) i += 1;
      return consumeNumberSuffix(code, i);
    }
    if (next === 'b' || next === 'B') {
      i += 2;
      while (i < code.length && (code[i] === '0' || code[i] === '1' || code[i] === '_')) i += 1;
      return consumeNumberSuffix(code, i);
    }
    if (next === 'o' || next === 'O') {
      i += 2;
      while (i < code.length && ((code[i] >= '0' && code[i] <= '7') || code[i] === '_')) i += 1;
      return consumeNumberSuffix(code, i);
    }
  }
  while (i < code.length && (isAsciiDigit(code[i]) || code[i] === '_')) i += 1;
  if (code[i] === '.' && i + 1 < code.length && isAsciiDigit(code[i + 1])) {
    i += 1;
    while (i < code.length && (isAsciiDigit(code[i]) || code[i] === '_')) i += 1;
  }
  if ((code[i] === 'e' || code[i] === 'E') && i + 1 < code.length) {
    let exp = i + 1;
    if (code[exp] === '+' || code[exp] === '-') exp += 1;
    if (exp < code.length && isAsciiDigit(code[exp])) {
      i = exp + 1;
      while (i < code.length && (isAsciiDigit(code[i]) || code[i] === '_')) i += 1;
    }
  }
  return consumeNumberSuffix(code, i);
}

function consumeNumberSuffix(code: string, index: number): number {
  let i = index;
  while (i < code.length && ((code[i] >= 'a' && code[i] <= 'z') || (code[i] >= 'A' && code[i] <= 'Z') || isAsciiDigit(code[i]))) {
    i += 1;
  }
  return i;
}

function skipHorizontalSpaces(code: string, start: number): number {
  let i = start;
  while (i < code.length && (code[i] === ' ' || code[i] === '\t')) i += 1;
  return i;
}

function tokenizeDiff(code: string): HighlightToken[][] {
  return code.split('\n').map((line) => {
    if (!line) return [];
    if (line.startsWith('@@')) {
      return [{ type: 'diff-hunk', value: line }];
    }
    if (
      line.startsWith('+++') ||
      line.startsWith('---') ||
      line.startsWith('diff ') ||
      line.startsWith('index ')
    ) {
      return [{ type: 'comment', value: line }];
    }
    if (line[0] === '+') {
      return [{ type: 'diff-add', value: line }];
    }
    if (line[0] === '-') {
      return [{ type: 'diff-del', value: line }];
    }
    return [{ type: 'plain', value: line }];
  });
}

function tokenizeJson(code: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '/' && code[i + 1] === '/') {
      const end = readLineEnd(code, i + 2);
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? code.length : close + 2;
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = readQuotedString(code, i, ch, false);
      const after = skipHorizontalSpaces(code, end);
      const type: HighlightTokenType = code[after] === ':' ? 'property' : 'string';
      pushToken(tokens, type, code.slice(i, end));
      i = end;
      continue;
    }
    if (isAsciiDigit(ch) || (ch === '-' && i + 1 < code.length && isAsciiDigit(code[i + 1]))) {
      const end = readNumberLiteral(code, ch === '-' ? i + 1 : i);
      pushToken(tokens, 'number', code.slice(i, end));
      i = end;
      continue;
    }
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < code.length && isIdentChar(code[end])) end += 1;
      const word = code.slice(i, end);
      if (word === 'true' || word === 'false' || word === 'null') {
        pushToken(tokens, 'keyword', word);
      } else {
        const after = skipHorizontalSpaces(code, end);
        pushToken(tokens, code[after] === ':' ? 'property' : 'plain', word);
      }
      i = end;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ',' || ch === ':') {
      pushToken(tokens, 'punctuation', ch);
      i += 1;
      continue;
    }
    pushToken(tokens, 'plain', ch);
    i += 1;
  }
  return tokens;
}

const YAML_KEYWORDS = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', '~']);

function tokenizeYaml(code: string): HighlightToken[][] {
  return code.split('\n').map((line) => {
    if (!line) return [];
    const tokens: HighlightToken[] = [];
    const trimmed = line.trim();
    if (trimmed === '---' || trimmed === '...') {
      pushToken(tokens, 'punctuation', line);
      return tokens;
    }
    let i = 0;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
    if (i > 0) pushToken(tokens, 'plain', line.slice(0, i));
    if (line[i] === '#') {
      pushToken(tokens, 'comment', line.slice(i));
      return tokens;
    }
    if (line[i] === '-' && (i + 1 === line.length || line[i + 1] === ' ')) {
      pushToken(tokens, 'punctuation', '-');
      i += 1;
      if (line[i] === ' ') {
        pushToken(tokens, 'plain', ' ');
        i += 1;
      }
    }
    // Check for `key:` mapping at start of item/line.
    const rest = line.slice(i);
    const keyMatch = /^((?:"[^"]*"|'[^']*'|[^:#\s][^:#]*?))(\s*)(:)(?=\s|$)/.exec(rest);
    if (keyMatch) {
      pushToken(tokens, 'property', keyMatch[1]);
      if (keyMatch[2]) pushToken(tokens, 'plain', keyMatch[2]);
      pushToken(tokens, 'punctuation', ':');
      i += keyMatch[0].length;
    }
    while (i < line.length) {
      const ch = line[i];
      if (ch === '#' && (i === 0 || isWhitespace(line[i - 1]))) {
        pushToken(tokens, 'comment', line.slice(i));
        break;
      }
      if (ch === '"' || ch === "'") {
        const end = readQuotedString(line, i, ch, false);
        pushToken(tokens, 'string', line.slice(i, end));
        i = end;
        continue;
      }
      if ((ch === '&' || ch === '*') && i + 1 < line.length && !isWhitespace(line[i + 1])) {
        let end = i + 1;
        while (end < line.length && !isWhitespace(line[end]) && line[end] !== ',') end += 1;
        pushToken(tokens, 'variable', line.slice(i, end));
        i = end;
        continue;
      }
      if (ch === '[' || ch === ']' || ch === '{' || ch === '}' || ch === ',') {
        pushToken(tokens, 'punctuation', ch);
        i += 1;
        continue;
      }
      if (isWhitespace(ch)) {
        let end = i + 1;
        while (end < line.length && isWhitespace(line[end])) end += 1;
        pushToken(tokens, 'plain', line.slice(i, end));
        i = end;
        continue;
      }
      let end = i + 1;
      while (
        end < line.length &&
        !isWhitespace(line[end]) &&
        line[end] !== ',' &&
        line[end] !== ']' &&
        line[end] !== '}' &&
        line[end] !== '#'
      ) {
        end += 1;
      }
      const word = line.slice(i, end);
      const lower = word.toLowerCase();
      if (YAML_KEYWORDS.has(lower)) {
        pushToken(tokens, 'keyword', word);
      } else if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(word)) {
        pushToken(tokens, 'number', word);
      } else {
        pushToken(tokens, 'string', word);
      }
      i = end;
    }
    return tokens;
  });
}

function tokenizeHtml(code: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  let i = 0;
  while (i < code.length) {
    if (code.startsWith('<!--', i)) {
      const close = code.indexOf('-->', i + 4);
      const end = close === -1 ? code.length : close + 3;
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (code.startsWith('<!', i) || code.startsWith('<?', i)) {
      const close = code.indexOf('>', i + 2);
      const end = close === -1 ? code.length : close + 1;
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (code[i] === '<' && i + 1 < code.length && (code[i + 1] === '/' || /[A-Za-z]/.test(code[i + 1]))) {
      const isClose = code[i + 1] === '/';
      pushToken(tokens, 'punctuation', isClose ? '</' : '<');
      i += isClose ? 2 : 1;
      let tagEnd = i;
      while (tagEnd < code.length && /[A-Za-z0-9_.:-]/.test(code[tagEnd])) tagEnd += 1;
      if (tagEnd > i) {
        pushToken(tokens, 'tag', code.slice(i, tagEnd));
        i = tagEnd;
      }
      while (i < code.length) {
        const ch = code[i];
        if (ch === '>') {
          pushToken(tokens, 'punctuation', '>');
          i += 1;
          break;
        }
        if (ch === '/' && code[i + 1] === '>') {
          pushToken(tokens, 'punctuation', '/>');
          i += 2;
          break;
        }
        if (isWhitespace(ch)) {
          let wsEnd = i + 1;
          while (wsEnd < code.length && isWhitespace(code[wsEnd])) wsEnd += 1;
          pushToken(tokens, 'plain', code.slice(i, wsEnd));
          i = wsEnd;
          continue;
        }
        if (ch === '=') {
          pushToken(tokens, 'operator', '=');
          i += 1;
          continue;
        }
        if (ch === '"' || ch === "'") {
          const end = readQuotedString(code, i, ch, true);
          pushToken(tokens, 'string', code.slice(i, end));
          i = end;
          continue;
        }
        if (/[A-Za-z0-9_:@.-]/.test(ch)) {
          let attrEnd = i + 1;
          while (attrEnd < code.length && /[A-Za-z0-9_:@.-]/.test(code[attrEnd])) attrEnd += 1;
          pushToken(tokens, 'attr', code.slice(i, attrEnd));
          i = attrEnd;
          continue;
        }
        pushToken(tokens, 'plain', ch);
        i += 1;
      }
      continue;
    }
    if (code[i] === '&') {
      const entity = /^&(?:#x[0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]+);/.exec(code.slice(i, i + 16));
      if (entity) {
        pushToken(tokens, 'variable', entity[0]);
        i += entity[0].length;
        continue;
      }
    }
    pushToken(tokens, 'plain', code[i]);
    i += 1;
  }
  return tokens;
}

function tokenizeCss(code: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  let i = 0;
  let braceDepth = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? code.length : close + 2;
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const end = readLineEnd(code, i + 2);
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = readQuotedString(code, i, ch, false);
      pushToken(tokens, 'string', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '@' && i + 1 < code.length && /[A-Za-z-]/.test(code[i + 1])) {
      let end = i + 1;
      while (end < code.length && /[A-Za-z0-9_-]/.test(code[end])) end += 1;
      pushToken(tokens, 'keyword', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '!' && code.slice(i, i + 10).toLowerCase() === '!important') {
      pushToken(tokens, 'keyword', code.slice(i, i + 10));
      i += 10;
      continue;
    }
    if (ch === '-' && code[i + 1] === '-') {
      let end = i + 2;
      while (end < code.length && /[A-Za-z0-9_-]/.test(code[end])) end += 1;
      pushToken(tokens, 'variable', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '#' && i + 1 < code.length && isHexDigit(code[i + 1])) {
      let end = i + 1;
      while (end < code.length && isHexDigit(code[end])) end += 1;
      pushToken(tokens, braceDepth > 0 ? 'number' : 'tag', code.slice(i, end));
      i = end;
      continue;
    }
    if (
      isAsciiDigit(ch) ||
      (ch === '.' && i + 1 < code.length && isAsciiDigit(code[i + 1]))
    ) {
      let end = i;
      if (code[end] === '.') end += 1;
      while (end < code.length && (isAsciiDigit(code[end]) || code[end] === '.')) end += 1;
      while (end < code.length && (/[A-Za-z%]/.test(code[end]))) end += 1;
      pushToken(tokens, 'number', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      pushToken(tokens, 'punctuation', ch);
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      pushToken(tokens, 'punctuation', ch);
      i += 1;
      continue;
    }
    if (ch === ';' || ch === ':' || ch === '(' || ch === ')' || ch === ',') {
      pushToken(tokens, 'punctuation', ch);
      i += 1;
      continue;
    }
    if ((ch === '.' || ch === ':') && braceDepth === 0 && i + 1 < code.length && /[A-Za-z_-]/.test(code[i + 1])) {
      let end = i + 1;
      while (end < code.length && /[A-Za-z0-9_-]/.test(code[end])) end += 1;
      pushToken(tokens, ch === '.' ? 'tag' : 'attr', code.slice(i, end));
      i = end;
      continue;
    }
    if (/[A-Za-z_-]/.test(ch)) {
      let end = i + 1;
      while (end < code.length && /[A-Za-z0-9_-]/.test(code[end])) end += 1;
      const word = code.slice(i, end);
      const after = skipHorizontalSpaces(code, end);
      if (code[after] === '(') {
        pushToken(tokens, 'function', word);
      } else if (braceDepth > 0 && code[after] === ':') {
        pushToken(tokens, 'property', word);
      } else if (braceDepth === 0) {
        pushToken(tokens, 'tag', word);
      } else {
        pushToken(tokens, 'plain', word);
      }
      i = end;
      continue;
    }
    pushToken(tokens, 'plain', ch);
    i += 1;
  }
  return tokens;
}

const BASH_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until',
  'case', 'esac', 'function', 'return', 'local', 'export', 'unset', 'readonly',
  'declare', 'typeset', 'source', 'exec', 'eval', 'exit', 'trap', 'shift', 'set',
  'true', 'false', 'echo', 'printf', 'cd', 'pwd', 'test', 'sudo', 'select',
]);

function tokenizeBash(code: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '#' && (i === 0 || isWhitespace(code[i - 1]) || code[i - 1] === ';')) {
      const end = readLineEnd(code, i + 1);
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "'") {
      const close = code.indexOf("'", i + 1);
      const end = close === -1 ? code.length : close + 1;
      pushToken(tokens, 'string', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"') {
      const end = readQuotedString(code, i, '"', true);
      pushToken(tokens, 'string', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '$') {
      if (code[i + 1] === '{') {
        const close = code.indexOf('}', i + 2);
        const end = close === -1 ? code.length : close + 1;
        pushToken(tokens, 'variable', code.slice(i, end));
        i = end;
        continue;
      }
      if (code[i + 1] === '(') {
        pushToken(tokens, 'punctuation', '$(');
        i += 2;
        continue;
      }
      let end = i + 1;
      if (end < code.length && /[@*#?$!0-9-]/.test(code[end])) {
        end += 1;
      } else {
        while (end < code.length && /[A-Za-z0-9_]/.test(code[end])) end += 1;
      }
      pushToken(tokens, end > i + 1 ? 'variable' : 'plain', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '-' && (i === 0 || isWhitespace(code[i - 1])) && i + 1 < code.length && /[A-Za-z0-9-]/.test(code[i + 1])) {
      let end = i + 1;
      while (end < code.length && /[A-Za-z0-9_-]/.test(code[end])) end += 1;
      pushToken(tokens, 'attr', code.slice(i, end));
      i = end;
      continue;
    }
    if (isAsciiDigit(ch) && (i === 0 || !isIdentChar(code[i - 1]))) {
      const end = readNumberLiteral(code, i);
      pushToken(tokens, 'number', code.slice(i, end));
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < code.length && /[A-Za-z0-9_-]/.test(code[end])) end += 1;
      const word = code.slice(i, end);
      if (code[end] === '=' && !word.includes('-')) {
        pushToken(tokens, 'variable', word);
      } else if (BASH_KEYWORDS.has(word)) {
        pushToken(tokens, 'keyword', word);
      } else {
        pushToken(tokens, 'plain', word);
      }
      i = end;
      continue;
    }
    if (ch === '|' || ch === '&' || ch === '>' || ch === '<' || ch === '=' || ch === ';') {
      pushToken(tokens, 'operator', ch);
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}' || ch === '[' || ch === ']') {
      pushToken(tokens, 'punctuation', ch);
      i += 1;
      continue;
    }
    pushToken(tokens, 'plain', ch);
    i += 1;
  }
  return tokens;
}

const PYTHON_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
  'case', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
  'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'match',
  'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with',
  'yield', 'self', 'cls',
]);

const PYTHON_TYPES = new Set([
  'int', 'str', 'float', 'bool', 'list', 'dict', 'set', 'tuple', 'bytes',
  'bytearray', 'object', 'type', 'Any', 'Optional', 'Union', 'List', 'Dict',
  'Set', 'Tuple', 'Callable', 'Sequence', 'Mapping', 'Iterable', 'Iterator',
]);

function tokenizePython(code: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '#') {
      const end = readLineEnd(code, i + 1);
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '@' && i + 1 < code.length && /[A-Za-z_]/.test(code[i + 1])) {
      let end = i + 1;
      while (end < code.length && /[A-Za-z0-9_.]/.test(code[end])) end += 1;
      pushToken(tokens, 'attr', code.slice(i, end));
      i = end;
      continue;
    }
    // Optional string prefix (f, r, b, u, fr, rf, br, rb) followed by quote.
    let strPrefixEnd = i;
    if (/[fFrRbBuU]/.test(ch)) {
      if (code[i + 1] === '"' || code[i + 1] === "'") {
        strPrefixEnd = i + 1;
      } else if (/[fFrRbBuU]/.test(code[i + 1] ?? '') && (code[i + 2] === '"' || code[i + 2] === "'")) {
        strPrefixEnd = i + 2;
      }
    }
    const quoteCh = code[strPrefixEnd];
    if (quoteCh === '"' || quoteCh === "'") {
      if (code[strPrefixEnd + 1] === quoteCh && code[strPrefixEnd + 2] === quoteCh) {
        const delim = quoteCh + quoteCh + quoteCh;
        let end = strPrefixEnd + 3;
        while (end < code.length) {
          if (code[end] === '\\') {
            end += end + 1 < code.length ? 2 : 1;
            continue;
          }
          if (code.startsWith(delim, end)) {
            end += 3;
            break;
          }
          end += 1;
        }
        pushToken(tokens, 'string', code.slice(i, end));
        i = end;
        continue;
      }
      const end = readQuotedString(code, strPrefixEnd, quoteCh, false);
      pushToken(tokens, 'string', code.slice(i, end));
      i = end;
      continue;
    }
    if (isAsciiDigit(ch)) {
      const end = readNumberLiteral(code, i);
      pushToken(tokens, 'number', code.slice(i, end));
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < code.length && /[A-Za-z0-9_]/.test(code[end])) end += 1;
      const word = code.slice(i, end);
      if (PYTHON_KEYWORDS.has(word)) {
        pushToken(tokens, 'keyword', word);
      } else if (PYTHON_TYPES.has(word) || isUpperTypeName(word)) {
        pushToken(tokens, 'type', word);
      } else {
        const after = skipHorizontalSpaces(code, end);
        pushToken(tokens, code[after] === '(' ? 'function' : 'plain', word);
      }
      i = end;
      continue;
    }
    if ('+-*/%=<>!&|^~'.includes(ch)) {
      pushToken(tokens, 'operator', ch);
      i += 1;
      continue;
    }
    if ('()[]{}:.,;'.includes(ch)) {
      pushToken(tokens, 'punctuation', ch);
      i += 1;
      continue;
    }
    pushToken(tokens, 'plain', ch);
    i += 1;
  }
  return tokens;
}

const SQL_KEYWORDS = new Set([
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER',
  'CROSS', 'ON', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'TRUE', 'FALSE',
  'LIKE', 'ILIKE', 'BETWEEN', 'EXISTS', 'INSERT', 'INTO', 'VALUES', 'UPDATE',
  'SET', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'TABLE', 'INDEX', 'VIEW',
  'DATABASE', 'SCHEMA', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'UNIQUE',
  'DEFAULT', 'CHECK', 'CONSTRAINT', 'GROUP', 'BY', 'ORDER', 'ASC', 'DESC',
  'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'ALL', 'DISTINCT', 'CASE', 'WHEN',
  'THEN', 'ELSE', 'END', 'WITH', 'RECURSIVE', 'RETURNING', 'CONFLICT', 'DO',
  'NOTHING', 'BEGIN', 'COMMIT', 'ROLLBACK', 'TRANSACTION', 'EXPLAIN', 'ANALYZE',
  'IF', 'REPLACE', 'CASCADE', 'RESTRICT', 'USING', 'OVER', 'PARTITION',
]);

const SQL_TYPES = new Set([
  'INTEGER', 'INT', 'BIGINT', 'SMALLINT', 'TEXT', 'VARCHAR', 'CHAR', 'BOOLEAN',
  'BOOL', 'TIMESTAMP', 'TIMESTAMPTZ', 'DATE', 'TIME', 'NUMERIC', 'DECIMAL',
  'FLOAT', 'REAL', 'DOUBLE', 'JSON', 'JSONB', 'UUID', 'BYTEA', 'SERIAL', 'BIGSERIAL',
]);

function tokenizeSql(code: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '-' && code[i + 1] === '-') {
      const end = readLineEnd(code, i + 2);
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? code.length : close + 2;
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "'") {
      let end = i + 1;
      while (end < code.length) {
        if (code[end] === "'" && code[end + 1] === "'") {
          end += 2;
          continue;
        }
        if (code[end] === "'") {
          end += 1;
          break;
        }
        end += 1;
      }
      pushToken(tokens, 'string', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === '`') {
      const end = readQuotedString(code, i, ch, false);
      pushToken(tokens, 'property', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '$' && i + 1 < code.length && isAsciiDigit(code[i + 1])) {
      let end = i + 1;
      while (end < code.length && isAsciiDigit(code[end])) end += 1;
      pushToken(tokens, 'variable', code.slice(i, end));
      i = end;
      continue;
    }
    if (isAsciiDigit(ch)) {
      const end = readNumberLiteral(code, i);
      pushToken(tokens, 'number', code.slice(i, end));
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < code.length && /[A-Za-z0-9_]/.test(code[end])) end += 1;
      const word = code.slice(i, end);
      const upper = word.toUpperCase();
      if (SQL_KEYWORDS.has(upper)) {
        pushToken(tokens, 'keyword', word);
      } else if (SQL_TYPES.has(upper)) {
        pushToken(tokens, 'type', word);
      } else {
        const after = skipHorizontalSpaces(code, end);
        pushToken(tokens, code[after] === '(' ? 'function' : 'plain', word);
      }
      i = end;
      continue;
    }
    if ('=<>!+-*/|'.includes(ch)) {
      pushToken(tokens, 'operator', ch);
      i += 1;
      continue;
    }
    if ('(),.;'.includes(ch)) {
      pushToken(tokens, 'punctuation', ch);
      i += 1;
      continue;
    }
    pushToken(tokens, 'plain', ch);
    i += 1;
  }
  return tokens;
}

const JS_TS_KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'debugger', 'declare', 'default', 'delete', 'do', 'else', 'enum', 'export',
  'extends', 'false', 'finally', 'for', 'from', 'function', 'get', 'if',
  'implements', 'import', 'in', 'infer', 'instanceof', 'interface', 'is',
  'keyof', 'let', 'module', 'namespace', 'new', 'null', 'of', 'override',
  'private', 'protected', 'public', 'readonly', 'return', 'satisfies', 'set',
  'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof',
  'undefined', 'var', 'void', 'while', 'with', 'yield',
]);

const JS_TS_TYPES = new Set([
  'any', 'bigint', 'boolean', 'never', 'number', 'object', 'string', 'symbol',
  'unknown', 'void', 'Array', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise',
  'Record', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Exclude',
  'Extract', 'ReturnType', 'Parameters', 'Awaited', 'Date', 'RegExp', 'Error',
  'Uint8Array', 'Buffer',
]);

const RUST_KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else',
  'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop',
  'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self',
  'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use',
  'where', 'while', 'yield',
]);

const RUST_TYPES = new Set([
  'bool', 'char', 'str', 'i8', 'i16', 'i32', 'i64', 'i128', 'isize',
  'u8', 'u16', 'u32', 'u64', 'u128', 'usize', 'f32', 'f64',
  'String', 'Vec', 'Option', 'Result', 'Box', 'Rc', 'Arc', 'HashMap', 'HashSet',
  'BTreeMap', 'BTreeSet', 'Cow', 'Pin', 'Future', 'Some', 'None', 'Ok', 'Err',
]);

const GO_KEYWORDS = new Set([
  'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else',
  'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface',
  'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type',
  'var', 'true', 'false', 'nil', 'iota',
]);

const GO_TYPES = new Set([
  'any', 'bool', 'byte', 'comparable', 'complex64', 'complex128', 'error',
  'float32', 'float64', 'int', 'int8', 'int16', 'int32', 'int64', 'rune',
  'string', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'uintptr',
]);

function readRustBlockComment(code: string, start: number): number {
  let depth = 1;
  let i = start + 2;
  while (i < code.length && depth > 0) {
    if (code[i] === '/' && code[i + 1] === '*') {
      depth += 1;
      i += 2;
      continue;
    }
    if (code[i] === '*' && code[i + 1] === '/') {
      depth -= 1;
      i += 2;
      continue;
    }
    i += 1;
  }
  return i;
}

function readRustRawString(code: string, start: number): number | null {
  let hashes = 0;
  let i = start + 1;
  while (i < code.length && code[i] === '#') {
    hashes += 1;
    i += 1;
  }
  if (code[i] !== '"') return null;
  i += 1;
  const closing = '"' + '#'.repeat(hashes);
  const closeIdx = code.indexOf(closing, i);
  return closeIdx === -1 ? code.length : closeIdx + closing.length;
}

function tokenizeCLike(code: string, lang: 'ts' | 'tsx' | 'js' | 'jsx' | 'rust' | 'go'): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  const keywords = lang === 'rust' ? RUST_KEYWORDS : lang === 'go' ? GO_KEYWORDS : JS_TS_KEYWORDS;
  const builtinTypes = lang === 'rust' ? RUST_TYPES : lang === 'go' ? GO_TYPES : JS_TS_TYPES;
  const isJsx = lang === 'tsx' || lang === 'jsx';
  let i = 0;

  while (i < code.length) {
    const ch = code[i];
    if (ch === '/' && code[i + 1] === '/') {
      const end = readLineEnd(code, i + 2);
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const end = lang === 'rust'
        ? readRustBlockComment(code, i)
        : (() => {
            const close = code.indexOf('*/', i + 2);
            return close === -1 ? code.length : close + 2;
          })();
      pushToken(tokens, 'comment', code.slice(i, end));
      i = end;
      continue;
    }
    // Rust attributes #[...] / #![...]
    if (lang === 'rust' && ch === '#' && (code[i + 1] === '[' || (code[i + 1] === '!' && code[i + 2] === '['))) {
      const close = code.indexOf(']', i + 2);
      const end = close === -1 ? readLineEnd(code, i + 2) : close + 1;
      pushToken(tokens, 'attr', code.slice(i, end));
      i = end;
      continue;
    }
    // TS/JS decorator @Name
    if (lang !== 'rust' && lang !== 'go' && ch === '@' && i + 1 < code.length && isIdentStart(code[i + 1])) {
      let end = i + 1;
      while (end < code.length && isIdentChar(code[end])) end += 1;
      pushToken(tokens, 'attr', code.slice(i, end));
      i = end;
      continue;
    }
    // Rust raw strings r#"..."#
    if (lang === 'rust' && ch === 'r' && (code[i + 1] === '"' || code[i + 1] === '#')) {
      const rawEnd = readRustRawString(code, i);
      if (rawEnd !== null) {
        pushToken(tokens, 'string', code.slice(i, rawEnd));
        i = rawEnd;
        continue;
      }
    }
    // Rust lifetimes `'a` vs char literals `'x'`
    if (lang === 'rust' && ch === "'") {
      if (code[i + 1] === '\\') {
        const end = readQuotedString(code, i, "'", false);
        pushToken(tokens, 'string', code.slice(i, end));
        i = end;
        continue;
      }
      if (i + 2 < code.length && code[i + 2] === "'") {
        pushToken(tokens, 'string', code.slice(i, i + 3));
        i += 3;
        continue;
      }
      if (i + 1 < code.length && /[A-Za-z_]/.test(code[i + 1])) {
        let end = i + 1;
        while (end < code.length && /[A-Za-z0-9_]/.test(code[end])) end += 1;
        pushToken(tokens, 'variable', code.slice(i, end));
        i = end;
        continue;
      }
    }
    if (lang === 'go' && ch === '`') {
      const close = code.indexOf('`', i + 1);
      const end = close === -1 ? code.length : close + 1;
      pushToken(tokens, 'string', code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = readQuotedString(code, i, ch, ch === '`');
      pushToken(tokens, 'string', code.slice(i, end));
      i = end;
      continue;
    }
    // JSX closing tags `</Tag>`
    if (isJsx && ch === '<' && code[i + 1] === '/' && i + 2 < code.length && /[A-Za-z]/.test(code[i + 2])) {
      pushToken(tokens, 'punctuation', '</');
      i += 2;
      let tagEnd = i;
      while (tagEnd < code.length && /[A-Za-z0-9_.-]/.test(code[tagEnd])) tagEnd += 1;
      pushToken(tokens, 'tag', code.slice(i, tagEnd));
      i = tagEnd;
      continue;
    }
    if (isAsciiDigit(ch)) {
      const end = readNumberLiteral(code, i);
      pushToken(tokens, 'number', code.slice(i, end));
      i = end;
      continue;
    }
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < code.length && isIdentChar(code[end])) end += 1;
      const word = code.slice(i, end);
      if (lang === 'rust' && code[end] === '!') {
        pushToken(tokens, 'function', word + '!');
        i = end + 1;
        continue;
      }
      if (keywords.has(word)) {
        pushToken(tokens, 'keyword', word);
      } else if (builtinTypes.has(word) || isUpperTypeName(word)) {
        pushToken(tokens, 'type', word);
      } else {
        const after = skipHorizontalSpaces(code, end);
        if (code[after] === '(') {
          pushToken(tokens, 'function', word);
        } else if (code[after] === ':' && code[after + 1] !== ':' && i > 0 && (code[i - 1] === ' ' || code[i - 1] === '\t' || code[i - 1] === '{' || code[i - 1] === ',' || code[i - 1] === '\n')) {
          pushToken(tokens, 'property', word);
        } else {
          pushToken(tokens, 'plain', word);
        }
      }
      i = end;
      continue;
    }
    if ('+-*/%=<>!&|^~?:'.includes(ch)) {
      pushToken(tokens, 'operator', ch);
      i += 1;
      continue;
    }
    if ('()[]{}.,;'.includes(ch)) {
      pushToken(tokens, 'punctuation', ch);
      i += 1;
      continue;
    }
    pushToken(tokens, 'plain', ch);
    i += 1;
  }
  return tokens;
}

function tokenizeToLines(code: string, lang: HighlightLanguage): HighlightToken[][] {
  if (lang === 'diff') return tokenizeDiff(code);
  if (lang === 'yaml') return tokenizeYaml(code);
  let tokens: HighlightToken[];
  switch (lang) {
    case 'json':
      tokens = tokenizeJson(code);
      break;
    case 'html':
      tokens = tokenizeHtml(code);
      break;
    case 'css':
      tokens = tokenizeCss(code);
      break;
    case 'bash':
      tokens = tokenizeBash(code);
      break;
    case 'python':
      tokens = tokenizePython(code);
      break;
    case 'sql':
      tokens = tokenizeSql(code);
      break;
    case 'ts':
    case 'tsx':
    case 'js':
    case 'jsx':
    case 'rust':
    case 'go':
      tokens = tokenizeCLike(code, lang);
      break;
  }
  return splitTokensIntoLines(tokens);
}

function plainLines(code: string): HighlightToken[][] {
  if (!code) return [];
  return code.split('\n').map((line) => (line ? [{ type: 'plain', value: line }] : []));
}

/**
 * Synchronously tokenize source code into per-line highlight tokens with a bounded LRU cache.
 * Falls back cleanly to plain tokens for unknown languages or oversized (>60KB) code blocks.
 */
export function highlightCodeLines(code: string, language?: string | null): HighlightToken[][] {
  const normalized = code.includes('\r') ? code.replace(/\r\n?/g, '\n') : code;
  if (!normalized) return [];
  const lang = normalizeHighlightLanguage(language);
  if (!lang || normalized.length > MAX_HIGHLIGHT_CODE_LENGTH) {
    return plainLines(normalized);
  }
  const cacheable = normalized.length <= MAX_CACHEABLE_CODE_LENGTH;
  const cacheKey = cacheable ? `${lang}\0${normalized}` : '';
  if (cacheable) {
    const hit = highlightCache.get(cacheKey);
    if (hit) {
      highlightCache.delete(cacheKey);
      highlightCache.set(cacheKey, hit);
      return hit;
    }
  }
  const lines = tokenizeToLines(normalized, lang);
  if (cacheable) {
    if (highlightCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = highlightCache.keys().next().value;
      if (oldest !== undefined) highlightCache.delete(oldest);
    }
    highlightCache.set(cacheKey, lines);
  }
  return lines;
}

export interface HighlightedCodeProps {
  code: string;
  language?: string | null;
  className?: string;
}

/** Reusable syntax-highlighted code content renderer (token-styled `.pb-hl-*` spans). */
export const HighlightedCode = memo(function HighlightedCode({
  code,
  language,
  className,
}: HighlightedCodeProps) {
  const lines = useMemo(() => highlightCodeLines(code, language), [code, language]);
  const children: ReactNode[] = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    if (lineIdx > 0) children.push('\n');
    const line = lines[lineIdx];
    for (let tokIdx = 0; tokIdx < line.length; tokIdx += 1) {
      const tok = line[tokIdx];
      if (tok.type === 'plain') {
        children.push(tok.value);
      } else {
        children.push(
          createElement(
            'span',
            { key: `${lineIdx}-${tokIdx}`, className: `pb-hl-${tok.type}` },
            tok.value,
          ),
        );
      }
    }
  }

  if (className) {
    return createElement('span', { className }, ...children);
  }
  return createElement(Fragment, null, ...children);
});
