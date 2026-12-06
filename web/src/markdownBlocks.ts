import { parseCodeLanguage } from './markdownHighlight.ts';

export type MarkdownBlock =
  | { kind: 'markdown'; content: string }
  | { kind: 'code'; language: string; code: string; closed: boolean };

const TOP_LEVEL_FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/;
const NESTED_FENCE_OPEN_RE = /^(?:[ ]{1,3}|[ \t]*>[ \t]*|[ \t]{2,})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const NESTED_FENCE_CLOSE_RE = /^(?:[ \t]*>[ \t]*)*[ \t]*(`{3,}|~{3,})[ \t]*$/;
const REF_DEF_RE = /^[ ]{0,3}\[[^\]]+\]:\s*\S/;
const LIST_ITEM_RE = /^[ ]{0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const BLOCKQUOTE_RE = /^[ ]{0,3}>/;
const INDENTED_CONTINUATION_RE = /^(?:[ ]{2,}|\t)/;
const BLANK_LINE_RE = /^[ \t]*$/;
const DISPLAY_MATH_START_RE = /^[ ]{0,3}\$\$/;

function isFenceOpen(fence: string, info: string): boolean {
  // CommonMark: backtick fence info strings may not contain backticks (prevents matching inline ```code```).
  if (fence[0] === '`' && info.includes('`')) return false;
  return true;
}

function hasReferenceDefinitions(lines: readonly string[]): boolean {
  let activeFence: { char: string; len: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (activeFence) {
      const closeMatch = FENCE_CLOSE_RE.exec(line);
      if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.len) {
        activeFence = null;
      }
      continue;
    }
    const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (openMatch && isFenceOpen(openMatch[1], openMatch[2])) {
      activeFence = { char: openMatch[1][0], len: openMatch[1].length };
      continue;
    }
    if (REF_DEF_RE.test(line)) return true;
  }
  return false;
}

/**
 * Split Markdown into stable top-level blocks (prose/tables vs column-0 fenced code blocks)
 * so streaming updates only re-parse the trailing active block.
 * Preserves reference-style links, footnotes, multi-line `$$` math, loose lists, blockquotes,
 * and unclosed streaming fences cleanly.
 */
export function splitMarkdownBlocks(source: string): MarkdownBlock[] {
  const normalized = source.includes('\r') ? source.replace(/\r\n?/g, '\n') : source;
  if (!normalized) return [];

  const lines = normalized.split('\n');
  if (hasReferenceDefinitions(lines)) {
    return [{ kind: 'markdown', content: normalized }];
  }

  const blocks: MarkdownBlock[] = [];
  let proseLines: string[] = [];
  let inMath = false;
  let inNestedFence: { char: string; len: number } | null = null;
  let lastContentKind: 'none' | 'list' | 'blockquote' | 'other' = 'none';

  const flushProse = () => {
    if (proseLines.length === 0) return;
    const joined = proseLines.join('\n');
    if (joined.trim().length > 0) {
      blocks.push({ kind: 'markdown', content: joined });
    }
    proseLines = [];
    lastContentKind = 'none';
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (inNestedFence) {
      proseLines.push(line);
      const closeMatch = NESTED_FENCE_CLOSE_RE.exec(line);
      if (closeMatch && closeMatch[1][0] === inNestedFence.char && closeMatch[1].length >= inNestedFence.len) {
        inNestedFence = null;
      }
      continue;
    }

    if (inMath) {
      proseLines.push(line);
      if (line.trim().endsWith('$$')) {
        inMath = false;
      }
      continue;
    }

    // Column-0 fenced code block becomes its own memoized code block.
    const topFence = TOP_LEVEL_FENCE_OPEN_RE.exec(line);
    if (topFence && isFenceOpen(topFence[1], topFence[2])) {
      flushProse();
      const fenceChar = topFence[1][0];
      const fenceLen = topFence[1].length;
      const language = parseCodeLanguage(topFence[2]);
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        const closeMatch = FENCE_CLOSE_RE.exec(lines[j]);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          closed = true;
          break;
        }
        j += 1;
      }
      blocks.push({
        kind: 'code',
        language,
        code: lines.slice(i + 1, j).join('\n'),
        closed,
      });
      i = closed ? j : lines.length - 1;
      continue;
    }

    // Indented / blockquote-nested fenced code block stays attached to its prose block.
    const nestedFence = NESTED_FENCE_OPEN_RE.exec(line);
    if (nestedFence && isFenceOpen(nestedFence[1], nestedFence[2])) {
      proseLines.push(line);
      inNestedFence = { char: nestedFence[1][0], len: nestedFence[1].length };
      continue;
    }

    // Multi-line display math `$$ ... $$` must never split across internal blank lines.
    if (DISPLAY_MATH_START_RE.test(line)) {
      proseLines.push(line);
      const afterStart = line.trimStart().slice(2);
      if (!afterStart.includes('$$')) {
        inMath = true;
      }
      lastContentKind = 'other';
      continue;
    }

    if (BLANK_LINE_RE.test(line)) {
      if (proseLines.length === 0) continue;
      let nextIdx = i + 1;
      while (nextIdx < lines.length && BLANK_LINE_RE.test(lines[nextIdx])) {
        nextIdx += 1;
      }
      if (nextIdx >= lines.length) {
        if (lastContentKind === 'list' || lastContentKind === 'blockquote') {
          proseLines.push(line);
        } else {
          flushProse();
        }
        continue;
      }
      const nextLine = lines[nextIdx];
      const keepListTogether =
        lastContentKind === 'list' &&
        (LIST_ITEM_RE.test(nextLine) || INDENTED_CONTINUATION_RE.test(nextLine));
      const keepBlockquoteTogether =
        lastContentKind === 'blockquote' && BLOCKQUOTE_RE.test(nextLine);
      if (keepListTogether || keepBlockquoteTogether) {
        proseLines.push(line);
      } else {
        flushProse();
      }
      continue;
    }

    proseLines.push(line);
    if (LIST_ITEM_RE.test(line)) {
      lastContentKind = 'list';
    } else if (BLOCKQUOTE_RE.test(line)) {
      lastContentKind = 'blockquote';
    } else if (lastContentKind === 'list' && INDENTED_CONTINUATION_RE.test(line)) {
      lastContentKind = 'list';
    } else if (lastContentKind === 'blockquote' && !BLANK_LINE_RE.test(line)) {
      lastContentKind = 'blockquote';
    } else {
      lastContentKind = 'other';
    }
  }

  flushProse();
  if (blocks.length === 0 && normalized.trim().length > 0) {
    return [{ kind: 'markdown', content: normalized }];
  }
  return blocks;
}
