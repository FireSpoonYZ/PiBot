import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { splitMarkdownBlocks } from '../src/markdownBlocks.ts';
import {
  clearHighlightCache,
  highlightCodeLines,
  normalizeHighlightLanguage,
  parseCodeLanguage,
} from '../src/markdownHighlight.ts';
import {
  classifyToolName,
  collectRunningTools,
  collectToolsFromBlocks,
  summarizeToolCalls,
} from '../src/chat-enhancements/semanticTools.ts';
import {
  FIND_HIT_ACTIVE_CLASS,
  FIND_HIT_ATTR,
  FIND_HIT_CLASS,
  REVEAL_MATCH_EVENT,
  applyFindHighlights,
  clearFindHighlights,
  revealFindMatch,
  setActiveFindHighlight,
} from '../src/chat-enhancements/findHighlight.ts';
import {
  formatFullTurnTimestamp,
  formatSmartTurnTimestamp,
} from '../src/turnTimestamp.ts';

const read = (relPath) => readFileSync(new URL(relPath, import.meta.url), 'utf8');
const zh = (z) => z;
const en = (_z, e) => e;

function joinHighlightedLines(lines) {
  return lines.map((line) => line.map((tok) => tok.value).join('')).join('\n');
}

function hasHighlightToken(lines, type, value) {
  return lines.some((line) => line.some((tok) => tok.type === type && tok.value === value));
}

function makeTool(id, name, status = 'done', extra = {}) {
  return { id, name, status, ...extra };
}

function createMockDom() {
  class MockNode {
    constructor(nodeType, ownerDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
    }

    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }

    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
        ? this.parentNode.childNodes[idx + 1]
        : null;
    }

    get isConnected() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur === doc.root;
    }

    appendChild(child) {
      return this.insertBefore(child, null);
    }

    insertBefore(child, refNode) {
      if (child.nodeType === 11) {
        const items = [...child.childNodes];
        child.childNodes.length = 0;
        for (const item of items) {
          this.insertBefore(item, refNode);
        }
        return child;
      }
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      if (!refNode) {
        this.childNodes.push(child);
      } else {
        const idx = this.childNodes.indexOf(refNode);
        if (idx === -1) this.childNodes.push(child);
        else this.childNodes.splice(idx, 0, child);
      }
      return child;
    }

    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }

    replaceChild(newChild, oldChild) {
      this.insertBefore(newChild, oldChild);
      this.removeChild(oldChild);
      return oldChild;
    }
  }

  class MockText extends MockNode {
    constructor(data, ownerDocument) {
      super(3, ownerDocument);
      this.data = data;
    }

    get textContent() {
      return this.data;
    }
  }

  class MockElement extends MockNode {
    constructor(tagName, ownerDocument) {
      super(1, ownerDocument);
      this.tagName = tagName.toUpperCase();
      this._attrs = new Map();
      this._classes = new Set();
      this._listeners = new Map();
      this.open = false;
      this.scrollCalls = [];
      this.classList = {
        add: (...names) => {
          for (const n of names) if (n) this._classes.add(n);
        },
        remove: (...names) => {
          for (const n of names) this._classes.delete(n);
        },
        contains: (name) => this._classes.has(name),
      };
    }

    get hidden() {
      return this._attrs.has('hidden');
    }

    set hidden(value) {
      if (value) this._attrs.set('hidden', '');
      else this._attrs.delete('hidden');
    }

    get className() {
      return [...this._classes].join(' ');
    }

    set className(value) {
      this._classes.clear();
      for (const part of String(value).split(/\s+/)) {
        if (part) this._classes.add(part);
      }
    }

    get textContent() {
      return this.childNodes.map((child) => child.textContent).join('');
    }

    set textContent(value) {
      for (const child of this.childNodes) child.parentNode = null;
      this.childNodes = [];
      if (value !== '') {
        this.appendChild(new MockText(String(value), this.ownerDocument));
      }
    }

    hasAttribute(name) {
      return this._attrs.has(name);
    }

    getAttribute(name) {
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }

    setAttribute(name, value) {
      this._attrs.set(name, String(value));
    }

    removeAttribute(name) {
      this._attrs.delete(name);
    }

    addEventListener(type, fn) {
      const list = this._listeners.get(type) ?? [];
      list.push(fn);
      this._listeners.set(type, list);
    }

    dispatchEvent(event) {
      let cur = this;
      while (cur) {
        const list = cur._listeners?.get(event.type) ?? [];
        for (const fn of list) fn(event);
        if (!event.bubbles) break;
        cur = cur.parentElement;
      }
      return true;
    }

    scrollIntoView(opts) {
      this.scrollCalls.push(opts);
    }

    matches(selectorList) {
      const parts = selectorList.split(',').map((s) => s.trim()).filter(Boolean);
      for (const sel of parts) {
        if (sel.startsWith('.')) {
          if (this._classes.has(sel.slice(1))) return true;
        } else if (sel.startsWith('[') && sel.endsWith(']')) {
          const inner = sel.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq === -1) {
            if (this.hasAttribute(inner)) return true;
          } else {
            const attrName = inner.slice(0, eq).trim();
            const attrVal = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
            if (this.getAttribute(attrName) === attrVal) return true;
          }
        } else if (this.tagName === sel.toUpperCase()) {
          return true;
        }
      }
      return false;
    }

    querySelectorAll(selector) {
      const found = [];
      const visit = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            const matched =
              selector === `mark[${FIND_HIT_ATTR}="true"]`
                ? child.tagName === 'MARK' && child.getAttribute(FIND_HIT_ATTR) === 'true'
                : child.matches(selector);
            if (matched) found.push(child);
            visit(child);
          }
        }
      };
      visit(this);
      return found;
    }

    normalize() {}
  }

  const doc = {
    root: null,
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    createTextNode(data) {
      return new MockText(data, doc);
    },
    createDocumentFragment() {
      return new MockNode(11, doc);
    },
    createTreeWalker(rootNode, filter) {
      const nodes = [];
      const collect = (node) => {
        for (const child of node.childNodes) {
          if (filter === 4) {
            if (child.nodeType === 3) nodes.push(child);
          } else {
            nodes.push(child);
          }
          collect(child);
        }
      };
      collect(rootNode);
      let idx = -1;
      return {
        nextNode() {
          idx += 1;
          return idx < nodes.length ? nodes[idx] : null;
        },
      };
    },
  };
  doc.root = doc.createElement('div');
  return doc;
}

// ============================================================================
// 1. splitMarkdownBlocks (web/src/markdownBlocks.ts)
// ============================================================================

test('splitMarkdownBlocks handles empty input, CRLF normalization, and plain prose paragraphs', () => {
  assert.deepEqual(splitMarkdownBlocks(''), []);
  assert.deepEqual(splitMarkdownBlocks('   \n\t \r\n'), []);

  assert.deepEqual(splitMarkdownBlocks('First line\r\nSecond line'), [
    { kind: 'markdown', content: 'First line\nSecond line' },
  ]);

  assert.deepEqual(splitMarkdownBlocks('Para 1\n\nPara 2\n\n\nPara 3'), [
    { kind: 'markdown', content: 'Para 1' },
    { kind: 'markdown', content: 'Para 2' },
    { kind: 'markdown', content: 'Para 3' },
  ]);
});

test('splitMarkdownBlocks splits column-0 backtick/tilde fences, info strings, longer fences, and unclosed streaming fences', () => {
  const source = [
    'Intro paragraph.',
    '',
    '```TypeScript title="demo.ts"',
    'const x = 1;',
    '```',
    '',
    'Middle text.',
    '',
    '~~~python',
    'print("ok")',
    '~~~',
    '',
    '```sh',
    'echo streaming',
  ].join('\n');

  assert.deepEqual(splitMarkdownBlocks(source), [
    { kind: 'markdown', content: 'Intro paragraph.' },
    { kind: 'code', language: 'typescript', code: 'const x = 1;', closed: true },
    { kind: 'markdown', content: 'Middle text.' },
    { kind: 'code', language: 'python', code: 'print("ok")', closed: true },
    { kind: 'code', language: 'sh', code: 'echo streaming', closed: false },
  ]);

  // Longer opening fence must not close on shorter inner fence.
  const nestedOuter = [
    '````markdown',
    '```js',
    'console.log(1);',
    '```',
    '````',
  ].join('\n');
  assert.deepEqual(splitMarkdownBlocks(nestedOuter), [
    {
      kind: 'code',
      language: 'markdown',
      code: '```js\nconsole.log(1);\n```',
      closed: true,
    },
  ]);

  // Mismatched fence delimiter stays inside code block; default language falls back to 'code'.
  const mismatched = ['```', '~~~', '```'].join('\n');
  assert.deepEqual(splitMarkdownBlocks(mismatched), [
    { kind: 'code', language: 'code', code: '~~~', closed: true },
  ]);

  // CommonMark rule: backtick info strings containing backticks are inline code, not a fence.
  assert.deepEqual(splitMarkdownBlocks('```inline``` text'), [
    { kind: 'markdown', content: '```inline``` text' },
  ]);
});

test('splitMarkdownBlocks keeps nested/indented fences inside lists and blockquotes without falsely splitting', () => {
  const orderedLooseList = [
    '1. First step',
    '',
    '   ```ts',
    '   const a = 1;',
    '',
    '   const b = 2;',
    '   ```',
    '',
    '2. Second step',
  ].join('\n');

  const orderedBlocks = splitMarkdownBlocks(orderedLooseList);
  assert.deepEqual(orderedBlocks, [{ kind: 'markdown', content: orderedLooseList }]);

  const bulletList = [
    '- Run setup:',
    '  ```bash',
    '  npm ci',
    '  ```',
    '- Done',
  ].join('\n');
  assert.deepEqual(splitMarkdownBlocks(bulletList), [{ kind: 'markdown', content: bulletList }]);

  const blockquote = [
    '> Quoted intro',
    '>',
    '> ```js',
    '> console.log("quoted");',
    '> ```',
    '> Quoted outro',
  ].join('\n');
  assert.deepEqual(splitMarkdownBlocks(blockquote), [{ kind: 'markdown', content: blockquote }]);
});

test('splitMarkdownBlocks preserves multi-line $$ display math and GFM tables', () => {
  const mathDoc = [
    '$$',
    'a = b + c',
    '',
    'd = e + f',
    '$$',
    '',
    'Following paragraph.',
  ].join('\n');

  assert.deepEqual(splitMarkdownBlocks(mathDoc), [
    { kind: 'markdown', content: '$$\na = b + c\n\nd = e + f\n$$' },
    { kind: 'markdown', content: 'Following paragraph.' },
  ]);

  // Single-line display math closes on the same line and still allows subsequent paragraph splitting.
  assert.deepEqual(splitMarkdownBlocks('$$ E = mc^2 $$\n\nNext note.'), [
    { kind: 'markdown', content: '$$ E = mc^2 $$' },
    { kind: 'markdown', content: 'Next note.' },
  ]);

  const tableAndCode = [
    '| Key | Value |',
    '| --- | --- |',
    '| mode | fast |',
    '| retries | 3 |',
    '',
    '```json',
    '{"mode":"fast"}',
    '```',
  ].join('\n');

  assert.deepEqual(splitMarkdownBlocks(tableAndCode), [
    {
      kind: 'markdown',
      content: '| Key | Value |\n| --- | --- |\n| mode | fast |\n| retries | 3 |',
    },
    { kind: 'code', language: 'json', code: '{"mode":"fast"}', closed: true },
  ]);
});

test('splitMarkdownBlocks preserves reference-link and footnote definitions while ignoring ref-like lines in fences', () => {
  const withRefLink = [
    'Read the [guide][docs].',
    '',
    '```ts',
    'export const ok = true;',
    '```',
    '',
    '[docs]: https://example.com/docs',
  ].join('\n');
  assert.deepEqual(splitMarkdownBlocks(withRefLink), [
    { kind: 'markdown', content: withRefLink },
  ]);

  const withFootnote = [
    'Verified claim[^1].',
    '',
    '```bash',
    'echo ok',
    '```',
    '',
    '[^1]: Reference footnote body.',
  ].join('\n');
  assert.deepEqual(splitMarkdownBlocks(withFootnote), [
    { kind: 'markdown', content: withFootnote },
  ]);

  const refOnlyInsideFence = [
    'Example syntax:',
    '',
    '```markdown',
    '[docs]: https://example.com/inside-fence',
    '```',
  ].join('\n');
  assert.deepEqual(splitMarkdownBlocks(refOnlyInsideFence), [
    { kind: 'markdown', content: 'Example syntax:' },
    {
      kind: 'code',
      language: 'markdown',
      code: '[docs]: https://example.com/inside-fence',
      closed: true,
    },
  ]);
});

// ============================================================================
// 2. markdownHighlight.ts
// ============================================================================

test('parseCodeLanguage and normalizeHighlightLanguage normalize aliases, classNames, and fallbacks', () => {
  assert.equal(parseCodeLanguage(undefined), 'code');
  assert.equal(parseCodeLanguage(null), 'code');
  assert.equal(parseCodeLanguage(''), 'code');
  assert.equal(parseCodeLanguage('   '), 'code');
  assert.equal(parseCodeLanguage('!!!'), 'code');
  assert.equal(parseCodeLanguage('language-TypeScript'), 'typescript');
  assert.equal(parseCodeLanguage('hljs language-py extra'), 'py');
  assert.equal(parseCodeLanguage('ts title="app.ts"'), 'ts');
  assert.equal(parseCodeLanguage('C++'), 'c++');

  assert.equal(normalizeHighlightLanguage('TypeScript'), 'ts');
  assert.equal(normalizeHighlightLanguage('mts'), 'ts');
  assert.equal(normalizeHighlightLanguage('language-tsx'), 'tsx');
  assert.equal(normalizeHighlightLanguage('mjs'), 'js');
  assert.equal(normalizeHighlightLanguage('jsonc'), 'json');
  assert.equal(normalizeHighlightLanguage('zsh'), 'bash');
  assert.equal(normalizeHighlightLanguage('py'), 'python');
  assert.equal(normalizeHighlightLanguage('scss'), 'css');
  assert.equal(normalizeHighlightLanguage('svg'), 'html');
  assert.equal(normalizeHighlightLanguage('yml'), 'yaml');
  assert.equal(normalizeHighlightLanguage('postgres'), 'sql');
  assert.equal(normalizeHighlightLanguage('rs'), 'rust');
  assert.equal(normalizeHighlightLanguage('golang'), 'go');
  assert.equal(normalizeHighlightLanguage('patch'), 'diff');
  assert.equal(normalizeHighlightLanguage('unknown-lang'), null);
  assert.equal(normalizeHighlightLanguage(''), null);
  assert.equal(normalizeHighlightLanguage(null), null);
});

test('highlightCodeLines tokenizes TypeScript, Bash, JSON, Python, Diff, and falls back to plain lines', () => {
  clearHighlightCache();
  assert.deepEqual(highlightCodeLines('', 'ts'), []);

  const tsCode = [
    '// greeting',
    '@Memo',
    'export const count: number = 42;',
    'function greet(user: UserProfile): Promise<string> {',
    '  return format("hi");',
    '}',
  ].join('\n');
  const tsLines = highlightCodeLines(tsCode, 'typescript');
  assert.equal(joinHighlightedLines(tsLines), tsCode);
  assert.equal(hasHighlightToken(tsLines, 'comment', '// greeting'), true);
  assert.equal(hasHighlightToken(tsLines, 'attr', '@Memo'), true);
  assert.equal(hasHighlightToken(tsLines, 'keyword', 'export'), true);
  assert.equal(hasHighlightToken(tsLines, 'keyword', 'const'), true);
  assert.equal(hasHighlightToken(tsLines, 'property', 'count'), true);
  assert.equal(hasHighlightToken(tsLines, 'type', 'number'), true);
  assert.equal(hasHighlightToken(tsLines, 'number', '42'), true);
  assert.equal(hasHighlightToken(tsLines, 'keyword', 'function'), true);
  assert.equal(hasHighlightToken(tsLines, 'function', 'greet'), true);
  assert.equal(hasHighlightToken(tsLines, 'type', 'UserProfile'), true);
  assert.equal(hasHighlightToken(tsLines, 'type', 'Promise'), true);
  assert.equal(hasHighlightToken(tsLines, 'type', 'string'), true);
  assert.equal(hasHighlightToken(tsLines, 'keyword', 'return'), true);
  assert.equal(hasHighlightToken(tsLines, 'function', 'format'), true);
  assert.equal(hasHighlightToken(tsLines, 'string', '"hi"'), true);

  const bashCode = [
    '# deploy',
    'export ENV="prod"',
    'echo --verbose $ENV ${HOME} | grep 200',
  ].join('\n');
  const bashLines = highlightCodeLines(bashCode, 'sh');
  assert.equal(joinHighlightedLines(bashLines), bashCode);
  assert.equal(hasHighlightToken(bashLines, 'comment', '# deploy'), true);
  assert.equal(hasHighlightToken(bashLines, 'keyword', 'export'), true);
  assert.equal(hasHighlightToken(bashLines, 'variable', 'ENV'), true);
  assert.equal(hasHighlightToken(bashLines, 'string', '"prod"'), true);
  assert.equal(hasHighlightToken(bashLines, 'keyword', 'echo'), true);
  assert.equal(hasHighlightToken(bashLines, 'attr', '--verbose'), true);
  assert.equal(hasHighlightToken(bashLines, 'variable', '$ENV'), true);
  assert.equal(hasHighlightToken(bashLines, 'variable', '${HOME}'), true);
  assert.equal(hasHighlightToken(bashLines, 'operator', '|'), true);
  assert.equal(hasHighlightToken(bashLines, 'number', '200'), true);

  const jsonCode = [
    '{',
    '  // note',
    '  "name": "pibot",',
    '  "count": -3.5,',
    '  "ok": true,',
    '  "extra": null',
    '}',
  ].join('\n');
  const jsonLines = highlightCodeLines(jsonCode, 'jsonc');
  assert.equal(joinHighlightedLines(jsonLines), jsonCode);
  assert.equal(hasHighlightToken(jsonLines, 'comment', '// note'), true);
  assert.equal(hasHighlightToken(jsonLines, 'property', '"name"'), true);
  assert.equal(hasHighlightToken(jsonLines, 'string', '"pibot"'), true);
  assert.equal(hasHighlightToken(jsonLines, 'property', '"count"'), true);
  assert.equal(hasHighlightToken(jsonLines, 'number', '-3.5'), true);
  assert.equal(hasHighlightToken(jsonLines, 'keyword', 'true'), true);
  assert.equal(hasHighlightToken(jsonLines, 'keyword', 'null'), true);
  assert.equal(hasHighlightToken(jsonLines, 'punctuation', '{'), true);

  const pyCode = [
    '# compute',
    '@dataclass',
    'def calc(items: list[int]) -> bool:',
    '    msg = f"n={len(items)}"',
    '    return True',
  ].join('\n');
  const pyLines = highlightCodeLines(pyCode, 'py');
  assert.equal(joinHighlightedLines(pyLines), pyCode);
  assert.equal(hasHighlightToken(pyLines, 'comment', '# compute'), true);
  assert.equal(hasHighlightToken(pyLines, 'attr', '@dataclass'), true);
  assert.equal(hasHighlightToken(pyLines, 'keyword', 'def'), true);
  assert.equal(hasHighlightToken(pyLines, 'function', 'calc'), true);
  assert.equal(hasHighlightToken(pyLines, 'type', 'list'), true);
  assert.equal(hasHighlightToken(pyLines, 'type', 'int'), true);
  assert.equal(hasHighlightToken(pyLines, 'type', 'bool'), true);
  assert.equal(hasHighlightToken(pyLines, 'string', 'f"n={len(items)}"'), true);
  assert.equal(hasHighlightToken(pyLines, 'keyword', 'return'), true);
  assert.equal(hasHighlightToken(pyLines, 'keyword', 'True'), true);

  const diffCode = [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,2 +1,2 @@',
    '-const oldVal = 1;',
    '+const newVal = 2;',
    ' const unchanged = 3;',
  ].join('\n');
  assert.deepEqual(highlightCodeLines(diffCode, 'patch'), [
    [{ type: 'comment', value: 'diff --git a/a.ts b/a.ts' }],
    [{ type: 'comment', value: '--- a/a.ts' }],
    [{ type: 'comment', value: '+++ b/a.ts' }],
    [{ type: 'diff-hunk', value: '@@ -1,2 +1,2 @@' }],
    [{ type: 'diff-del', value: '-const oldVal = 1;' }],
    [{ type: 'diff-add', value: '+const newVal = 2;' }],
    [{ type: 'plain', value: ' const unchanged = 3;' }],
  ]);

  assert.deepEqual(highlightCodeLines('line1\r\n\r\nline2', 'unknown-lang'), [
    [{ type: 'plain', value: 'line1' }],
    [],
    [{ type: 'plain', value: 'line2' }],
  ]);
  assert.deepEqual(highlightCodeLines('const x = 1;', null), [
    [{ type: 'plain', value: 'const x = 1;' }],
  ]);
});

test('highlightCodeLines caches with bounded LRU, resets on clearHighlightCache, and degrades gracefully above 60KB', () => {
  clearHighlightCache();

  const first = highlightCodeLines('const cached = 1;', 'ts');
  const second = highlightCodeLines('const cached = 1;', 'typescript');
  assert.strictEqual(second, first, 'equivalent normalized languages should hit the same cache entry');

  clearHighlightCache();
  const afterClear = highlightCodeLines('const cached = 1;', 'ts');
  assert.notStrictEqual(afterClear, first);
  assert.deepEqual(afterClear, first);

  // Verify LRU refresh & 128-entry eviction bound.
  clearHighlightCache();
  const ref0 = highlightCodeLines('const item0 = 0;', 'ts');
  const ref1 = highlightCodeLines('const item1 = 1;', 'ts');
  assert.strictEqual(highlightCodeLines('const item0 = 0;', 'ts'), ref0);
  for (let i = 2; i <= 128; i += 1) {
    highlightCodeLines(`const item${i} = ${i};`, 'ts');
  }
  assert.strictEqual(highlightCodeLines('const item0 = 0;', 'ts'), ref0);
  assert.notStrictEqual(highlightCodeLines('const item1 = 1;', 'ts'), ref1);

  // Code >16KB and <=60KB is still highlighted, just not retained in cache.
  const medium = 'const n = 1;\n'.repeat(1400); // 18,200 chars
  const med1 = highlightCodeLines(medium, 'ts');
  const med2 = highlightCodeLines(medium, 'ts');
  assert.notStrictEqual(med1, med2);
  assert.deepEqual(med1[0][0], { type: 'keyword', value: 'const' });

  // Oversized (>60KB) code degrades cleanly to plain lines without crashing.
  const huge = 'const x = 1;\n'.repeat(5000); // 65,000 chars
  const hugeLines = highlightCodeLines(huge, 'ts');
  assert.equal(hugeLines.length, 5001);
  assert.deepEqual(hugeLines[0], [{ type: 'plain', value: 'const x = 1;' }]);
  assert.deepEqual(hugeLines[4999], [{ type: 'plain', value: 'const x = 1;' }]);
  assert.deepEqual(hugeLines[5000], []);
  assert.equal(
    hugeLines.every((line) => line.every((tok) => tok.type === 'plain')),
    true,
  );
  clearHighlightCache();
});

// ============================================================================
// 3. semanticTools.ts (web/src/chat-enhancements/semanticTools.ts)
// ============================================================================

test('classifyToolName maps built-in, MCP-prefixed, and unknown tool names to semantic categories', () => {
  assert.equal(classifyToolName('send_to'), 'send_to');
  assert.equal(classifyToolName('mcp__pibot__send_to'), 'send_to');
  assert.equal(classifyToolName('ensure_dm'), 'send_to');
  assert.equal(classifyToolName('gmail_send_email'), 'send_to');

  assert.equal(classifyToolName('create_schedule'), 'schedule');
  assert.equal(classifyToolName('cron_update'), 'schedule');
  assert.equal(classifyToolName('set_reminder'), 'schedule');
  assert.equal(classifyToolName('start_timer'), 'schedule');

  assert.equal(classifyToolName('browser'), 'browser');
  assert.equal(classifyToolName('browser_click'), 'browser');
  assert.equal(classifyToolName('bot_browser_open'), 'browser');
  assert.equal(classifyToolName('playwright_goto'), 'browser');
  assert.equal(classifyToolName('shower_tap'), 'browser');
  assert.equal(classifyToolName('take_screenshot'), 'browser');
  assert.equal(classifyToolName('mcp:navigate'), 'browser');

  assert.equal(classifyToolName('web_search'), 'web');
  assert.equal(classifyToolName('webSearch'), 'web');
  assert.equal(classifyToolName('web_fetch'), 'web');
  assert.equal(classifyToolName('mcp__net__fetch'), 'web');
  assert.equal(classifyToolName('http_request'), 'web');
  assert.equal(classifyToolName('curl'), 'web');
  assert.equal(classifyToolName('search_web'), 'web');

  assert.equal(classifyToolName('read'), 'read');
  assert.equal(classifyToolName('read_file'), 'read');
  assert.equal(classifyToolName('fs:view_file'), 'read');
  assert.equal(classifyToolName('cat'), 'read');
  assert.equal(classifyToolName('mcp__docs__get_file_content'), 'read');

  assert.equal(classifyToolName('edit'), 'edit');
  assert.equal(classifyToolName('write'), 'edit');
  assert.equal(classifyToolName('edit_file'), 'edit');
  assert.equal(classifyToolName('apply_patch'), 'edit');
  assert.equal(classifyToolName('lsp_fix'), 'edit');
  assert.equal(classifyToolName('fs/write_text'), 'edit');

  assert.equal(classifyToolName('ls'), 'list');
  assert.equal(classifyToolName('list_dir'), 'list');
  assert.equal(classifyToolName('tree'), 'list');
  assert.equal(classifyToolName('mcp.list_items'), 'list');

  assert.equal(classifyToolName('grep'), 'search');
  assert.equal(classifyToolName('rg'), 'search');
  assert.equal(classifyToolName('find'), 'search');
  assert.equal(classifyToolName('glob'), 'search');
  assert.equal(classifyToolName('find_by_name'), 'search');
  assert.equal(classifyToolName('code.grep'), 'search');

  assert.equal(classifyToolName('bash'), 'exec');
  assert.equal(classifyToolName('host_bash'), 'exec');
  assert.equal(classifyToolName('shell'), 'exec');
  assert.equal(classifyToolName('run_command'), 'exec');
  assert.equal(classifyToolName('codemode'), 'exec');
  assert.equal(classifyToolName('local:exec'), 'exec');

  assert.equal(classifyToolName(''), 'generic');
  assert.equal(classifyToolName('   '), 'generic');
  assert.equal(classifyToolName('ask_user_question'), 'generic');
  assert.equal(classifyToolName('custom_plugin_op'), 'generic');
});

test('collectToolsFromBlocks and collectRunningTools gather tools and prefer running codemode children', () => {
  const t1 = makeTool('t1', 'read', 'done');
  const t2 = makeTool('t2', 'grep', 'running');
  const childDone = makeTool('cm1/c0', 'read', 'done');
  const childRunning = makeTool('cm1/c1', 'edit', 'running');
  const cmWithRunningChild = makeTool('cm1', 'codemode', 'running', {
    children: [childDone, childRunning],
  });
  const cmRunningNoRunningChild = makeTool('cm2', 'codemode', 'running', {
    children: [makeTool('cm2/c0', 'ls', 'done')],
  });
  const cmDone = makeTool('cm3', 'codemode', 'done', {
    children: [makeTool('cm3/c0', 'bash', 'done')],
  });

  const blocks = [
    { id: 'b0', kind: 'text', text: 'Inspecting files', interim: true },
    { id: 'b1', kind: 'thinking', text: 'Plan' },
    { id: 'b2', kind: 'tools', tools: [t1, t2] },
    { id: 'b3', kind: 'tools', tools: [] },
    { id: 'b4', kind: 'tools', tools: [cmWithRunningChild, cmRunningNoRunningChild, cmDone] },
  ];

  const allTools = collectToolsFromBlocks(blocks);
  assert.deepEqual(allTools, [t1, t2, cmWithRunningChild, cmRunningNoRunningChild, cmDone]);
  assert.deepEqual(collectToolsFromBlocks([]), []);

  const running = collectRunningTools(allTools);
  assert.deepEqual(running, [t2, childRunning, cmRunningNoRunningChild]);
});

test('summarizeToolCalls formats live and settled zh/en phrases, handles multi-category overflow, expands codemode, and falls back cleanly', () => {
  // Empty input
  assert.deepEqual(summarizeToolCalls([], zh), {
    phrase: null,
    totalCount: 0,
    counts: {},
    genericOnly: false,
    hasRunning: false,
    errorCount: 0,
  });

  // Two categories: live vs settled, zh vs en, singular vs plural
  const pairTools = [
    makeTool('1', 'read', 'done'),
    makeTool('2', 'read_file', 'done'),
    makeTool('3', 'bash', 'running'),
  ];
  const liveZh = summarizeToolCalls(pairTools, zh, { isLive: true });
  assert.equal(liveZh.phrase, '正在读取 2 个文件、运行 1 条命令');
  assert.equal(liveZh.totalCount, 3);
  assert.deepEqual(liveZh.counts, { read: 2, exec: 1 });
  assert.equal(liveZh.genericOnly, false);
  assert.equal(liveZh.hasRunning, true);
  assert.equal(liveZh.errorCount, 0);

  assert.equal(
    summarizeToolCalls(pairTools, en, { isLive: true }).phrase,
    'Reading 2 files and running 1 command',
  );
  assert.equal(
    summarizeToolCalls(pairTools, zh, { isLive: false }).phrase,
    '读取了 2 个文件，运行了 1 条命令',
  );
  assert.equal(
    summarizeToolCalls(pairTools, en, { isLive: false }).phrase,
    'Read 2 files and ran 1 command',
  );

  // Three categories (exact maxClauses=3 with Oxford comma in English)
  const threeCats = [
    makeTool('a1', 'read', 'done'),
    makeTool('a2', 'read', 'done'),
    makeTool('a3', 'grep', 'done'),
    makeTool('a4', 'rg', 'done'),
    makeTool('a5', 'edit', 'done'),
  ];
  assert.equal(
    summarizeToolCalls(threeCats, zh, { isLive: false }).phrase,
    '读取了 2 个文件，搜索了 2 次，修改了 1 个文件',
  );
  assert.equal(
    summarizeToolCalls(threeCats, en, { isLive: false }).phrase,
    'Read 2 files, searched 2 times, and edited 1 file',
  );
  assert.equal(
    summarizeToolCalls(threeCats, zh, { isLive: true }).phrase,
    '正在读取 2 个文件、搜索 2 次、修改 1 个文件',
  );
  assert.equal(
    summarizeToolCalls(threeCats, en, { isLive: true }).phrase,
    'Reading 2 files, searching 2 times, and editing 1 file',
  );

  // Four categories exceeding maxClauses=3 roll overflow into tail clause
  const fourCats = [
    makeTool('f1', 'read', 'done'),
    makeTool('f2', 'read', 'done'),
    makeTool('f3', 'read', 'done'),
    makeTool('f4', 'edit', 'done'),
    makeTool('f5', 'write', 'done'),
    makeTool('f6', 'bash', 'done'),
    makeTool('f7', 'web_search', 'done'),
  ];
  assert.equal(
    summarizeToolCalls(fourCats, zh, { isLive: false }).phrase,
    '读取了 3 个文件，修改了 2 个文件，执行了其他 2 项操作',
  );
  assert.equal(
    summarizeToolCalls(fourCats, en, { isLive: false }).phrase,
    'Read 3 files, edited 2 files, and ran 2 other actions',
  );
  assert.equal(
    summarizeToolCalls(fourCats, zh, { isLive: true }).phrase,
    '正在读取 3 个文件、修改 2 个文件、其他 2 项操作',
  );
  assert.equal(
    summarizeToolCalls(fourCats, en, { isLive: true }).phrase,
    'Reading 3 files, editing 2 files, and 2 other actions',
  );

  // Generic-only fallback vs specialized-before-generic ordering
  const genericOnlyTools = [makeTool('g1', 'custom_a'), makeTool('g2', 'custom_b')];
  const genericSummary = summarizeToolCalls(genericOnlyTools, en, { isLive: false });
  assert.equal(genericSummary.genericOnly, true);
  assert.equal(genericSummary.phrase, 'Used 2 tools');
  assert.equal(summarizeToolCalls(genericOnlyTools, zh, { isLive: false }).phrase, '调用了 2 个工具');
  assert.equal(summarizeToolCalls(genericOnlyTools, en, { isLive: true }).phrase, 'Running 2 tools');
  assert.equal(summarizeToolCalls(genericOnlyTools, zh, { isLive: true }).phrase, '正在调用 2 个工具');

  const mixedGeneric = [
    makeTool('m1', 'custom_a'),
    makeTool('m2', 'custom_b'),
    makeTool('m3', 'custom_c'),
    makeTool('m4', 'read'),
  ];
  const mixedSummary = summarizeToolCalls(mixedGeneric, en, { isLive: false });
  assert.equal(mixedSummary.genericOnly, false);
  assert.equal(mixedSummary.phrase, 'Read 1 file and used 3 tools');
  assert.equal(
    summarizeToolCalls(mixedGeneric, zh, { isLive: false }).phrase,
    '读取了 1 个文件，调用了 3 个工具',
  );

  // codemode nested children expansion (default true vs disabled vs empty children)
  const codemodeWithChildren = makeTool('cm', 'codemode', 'done', {
    children: [
      makeTool('cm/c0', 'read', 'done'),
      makeTool('cm/c1', 'grep', 'error'),
      makeTool('cm/c2', 'edit', 'running'),
    ],
  });
  const expanded = summarizeToolCalls([codemodeWithChildren], en, { isLive: true });
  assert.equal(expanded.totalCount, 3);
  assert.deepEqual(expanded.counts, { read: 1, search: 1, edit: 1 });
  assert.equal(expanded.hasRunning, true);
  assert.equal(expanded.errorCount, 1);
  assert.equal(expanded.phrase, 'Reading 1 file, searching 1 time, and editing 1 file');
  assert.equal(
    summarizeToolCalls([codemodeWithChildren], zh, { isLive: true }).phrase,
    '正在读取 1 个文件、搜索 1 次、修改 1 个文件',
  );

  const unexpanded = summarizeToolCalls([codemodeWithChildren], en, {
    isLive: false,
    expandCodemodeChildren: false,
  });
  assert.equal(unexpanded.totalCount, 1);
  assert.deepEqual(unexpanded.counts, { exec: 1 });
  assert.equal(unexpanded.hasRunning, false);
  assert.equal(unexpanded.errorCount, 0);
  assert.equal(unexpanded.phrase, 'Ran 1 command');

  const emptyCodemode = summarizeToolCalls([makeTool('cm-empty', 'codemode', 'done', { children: [] })], en);
  assert.deepEqual(emptyCodemode.counts, { exec: 1 });
  assert.equal(emptyCodemode.phrase, 'Ran 1 command');
});

// ============================================================================
// 4. formatSmartTurnTimestamp & formatFullTurnTimestamp (web/src/turnTimestamp.ts)
// ============================================================================

test('formatSmartTurnTimestamp formats today, yesterday, year boundary, same year, prior year, and invalid dates', () => {
  const now = new Date(2026, 5, 15, 14, 30, 0); // 2026-06-15 14:30:00 local

  // Today -> HH:mm
  const todayDate = new Date(2026, 5, 15, 9, 5, 12);
  const todayZh = formatSmartTurnTimestamp(todayDate, zh, now);
  const todayEn = formatSmartTurnTimestamp(todayDate, en, now);
  assert.equal(todayZh.display, '09:05');
  assert.equal(todayEn.display, '09:05');
  assert.equal(todayZh.full, formatFullTurnTimestamp(todayDate));
  assert.ok(todayZh.full.length > 0);

  // Yesterday -> 昨天 HH:mm / Yesterday HH:mm
  const yesterdayDate = new Date(2026, 5, 14, 23, 59, 0);
  assert.equal(formatSmartTurnTimestamp(yesterdayDate, zh, now).display, '昨天 23:59');
  assert.equal(formatSmartTurnTimestamp(yesterdayDate, en, now).display, 'Yesterday 23:59');
  assert.equal(
    formatSmartTurnTimestamp(yesterdayDate, en, now).full,
    formatFullTurnTimestamp(yesterdayDate),
  );

  // Yesterday across calendar year boundary (Jan 1 -> Dec 31 of prior year)
  const jan1 = new Date(2026, 0, 1, 8, 0, 0);
  const dec31 = new Date(2025, 11, 31, 22, 15, 0);
  assert.equal(formatSmartTurnTimestamp(dec31, zh, jan1).display, '昨天 22:15');
  assert.equal(formatSmartTurnTimestamp(dec31, en, jan1).display, 'Yesterday 22:15');

  // Earlier in the same calendar year -> MM/DD HH:mm
  const earlierThisYear = new Date(2026, 2, 7, 8, 4, 0);
  assert.equal(formatSmartTurnTimestamp(earlierThisYear, zh, now).display, '03/07 08:04');
  assert.equal(formatSmartTurnTimestamp(earlierThisYear, en, now).display, '03/07 08:04');

  // Previous calendar year -> YYYY/MM/DD HH:mm
  assert.equal(formatSmartTurnTimestamp(dec31, zh, now).display, '2025/12/31 22:15');
  assert.equal(formatSmartTurnTimestamp(dec31, en, now).display, '2025/12/31 22:15');
  const jan2 = new Date(2026, 0, 2, 8, 0, 0);
  assert.equal(formatSmartTurnTimestamp(dec31, en, jan2).display, '2025/12/31 22:15');

  // Invalid date handling (never throws RangeError)
  assert.equal(formatFullTurnTimestamp(new Date(NaN)), '');
  assert.equal(formatFullTurnTimestamp(new Date('not-a-date')), '');
  assert.deepEqual(formatSmartTurnTimestamp(new Date(NaN), zh, now), { display: '', full: '' });
  assert.deepEqual(formatSmartTurnTimestamp(new Date('invalid'), en, now), { display: '', full: '' });

  // Valid date with invalid reference `now` degrades deterministically to YYYY/MM/DD HH:mm
  const withInvalidNow = formatSmartTurnTimestamp(todayDate, en, new Date(NaN));
  assert.equal(withInvalidNow.display, '2026/06/15 09:05');
  assert.equal(withInvalidNow.full, formatFullTurnTimestamp(todayDate));
});

// ============================================================================
// 5. findHighlight.ts behavior & key source/contract guards
// ============================================================================

test('findHighlight applies marks, skips chrome nodes, reveals hidden/details ancestors, and restores Text nodes cleanly', () => {
  assert.deepEqual(applyFindHighlights(null, 'alpha'), { marks: [], count: 0, truncated: false });
  assert.doesNotThrow(() => clearFindHighlights(null));
  assert.equal(revealFindMatch(null, null), false);
  assert.equal(setActiveFindHighlight([], 0, null), null);

  const doc = createMockDom();
  const para = doc.createElement('p');
  const anchorText = doc.createTextNode('Alpha beta alpha');
  para.appendChild(anchorText);
  doc.root.appendChild(para);

  const btn = doc.createElement('button');
  btn.appendChild(doc.createTextNode('alpha button'));
  doc.root.appendChild(btn);

  const skipped = doc.createElement('div');
  skipped.setAttribute('data-find-skip', 'true');
  skipped.appendChild(doc.createTextNode('alpha skipped'));
  doc.root.appendChild(skipped);

  const details = doc.createElement('details');
  details.open = false;
  const untilFound = doc.createElement('div');
  untilFound.setAttribute('hidden', 'until-found');
  untilFound.appendChild(doc.createTextNode('hidden ALPHA inside'));
  details.appendChild(untilFound);
  doc.root.appendChild(details);

  const result = applyFindHighlights(doc.root, 'alpha');
  assert.equal(result.count, 3);
  assert.equal(result.truncated, false);
  assert.deepEqual(
    result.marks.map((m) => m.textContent),
    ['Alpha', 'alpha', 'ALPHA'],
  );
  for (const mark of result.marks) {
    assert.equal(mark.className, FIND_HIT_CLASS);
    assert.equal(mark.getAttribute(FIND_HIT_ATTR), 'true');
  }

  let revealEvents = 0;
  doc.root.addEventListener(REVEAL_MATCH_EVENT, () => {
    revealEvents += 1;
  });
  const active = setActiveFindHighlight(result.marks, 2, doc.root);
  assert.strictEqual(active, result.marks[2]);
  assert.equal(result.marks[2].classList.contains(FIND_HIT_ACTIVE_CLASS), true);
  assert.equal(result.marks[0].classList.contains(FIND_HIT_ACTIVE_CLASS), false);
  assert.equal(details.open, true);
  assert.equal(untilFound.getAttribute('hidden'), null);
  assert.equal(untilFound.hidden, false);
  assert.equal(revealEvents, 1);
  assert.equal(result.marks[2].scrollCalls.length, 1);

  clearFindHighlights(doc.root);
  assert.equal(para.childNodes.length, 1);
  assert.strictEqual(para.childNodes[0], anchorText);
  assert.equal(anchorText.data, 'Alpha beta alpha');
  assert.equal(doc.root.querySelectorAll(`mark[${FIND_HIT_ATTR}="true"]`).length, 0);

  // Case-sensitive and maxMatches truncation
  const sensitive = applyFindHighlights(doc.root, 'alpha', { caseSensitive: true });
  assert.equal(sensitive.count, 1);
  assert.equal(sensitive.truncated, false);
  assert.equal(sensitive.marks[0].textContent, 'alpha');

  const truncated = applyFindHighlights(doc.root, 'alpha', { maxMatches: 1 });
  assert.equal(truncated.count, 1);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.marks[0].textContent, 'Alpha');

  clearFindHighlights(doc.root);
});

test('findHighlight skips .turn-process-step-toggle, searches closed .turn-process-step-collapse, and reveals both step and outer rail', () => {
  const doc = createMockDom();

  const rail = doc.createElement('div');
  rail.className = 'turn-process-rail';

  const outerTrigger = doc.createElement('button');
  outerTrigger.className = 'turn-process-trigger';
  outerTrigger.appendChild(doc.createTextNode('needle in outer trigger'));
  rail.appendChild(outerTrigger);

  const outerCollapse = doc.createElement('div');
  outerCollapse.className = 'turn-process-collapse';
  outerCollapse.setAttribute('aria-hidden', 'true');
  outerCollapse.setAttribute('inert', '');

  // Non-button node with .turn-process-step-toggle proves the class selector itself is skipped.
  const stepToggleDiv = doc.createElement('div');
  stepToggleDiv.className = 'turn-process-step-toggle';
  stepToggleDiv.appendChild(doc.createTextNode('needle in step toggle chrome'));
  outerCollapse.appendChild(stepToggleDiv);

  const stepToggleBtn = doc.createElement('button');
  stepToggleBtn.className = 'turn-process-step-toggle';
  stepToggleBtn.appendChild(doc.createTextNode('needle in step toggle button'));
  outerCollapse.appendChild(stepToggleBtn);

  // Generic aria-hidden="true" chrome inside the rail must still be skipped.
  const hiddenChrome = doc.createElement('span');
  hiddenChrome.setAttribute('aria-hidden', 'true');
  hiddenChrome.appendChild(doc.createTextNode('needle in generic aria-hidden'));
  outerCollapse.appendChild(hiddenChrome);

  // Closed per-step process collapse (aria-hidden="true" + inert, without .is-open).
  const stepCollapse = doc.createElement('div');
  stepCollapse.className = 'turn-process-step-collapse';
  stepCollapse.setAttribute('aria-hidden', 'true');
  stepCollapse.setAttribute('inert', '');

  const stepInner = doc.createElement('div');
  stepInner.className = 'turn-process-step-collapse-inner';
  const stepBody = doc.createElement('div');
  stepBody.className = 'turn-process-step-body';
  const toolPre = doc.createElement('pre');
  const toolText = doc.createTextNode('output with NEEDLE inside step');
  toolPre.appendChild(toolText);
  stepBody.appendChild(toolPre);
  stepInner.appendChild(stepBody);
  stepCollapse.appendChild(stepInner);
  outerCollapse.appendChild(stepCollapse);

  rail.appendChild(outerCollapse);
  doc.root.appendChild(rail);

  const result = applyFindHighlights(doc.root, 'needle');
  assert.equal(result.count, 1);
  assert.equal(result.truncated, false);
  assert.equal(result.marks[0].textContent, 'NEEDLE');
  assert.strictEqual(result.marks[0].parentElement, toolPre);

  const opened = [];
  stepCollapse.addEventListener(REVEAL_MATCH_EVENT, () => {
    opened.push('step');
    stepCollapse.classList.add('is-open');
    stepCollapse.removeAttribute('aria-hidden');
    stepCollapse.removeAttribute('inert');
  });
  outerCollapse.addEventListener(REVEAL_MATCH_EVENT, () => {
    opened.push('rail');
    outerCollapse.classList.add('is-open');
    outerCollapse.removeAttribute('aria-hidden');
    outerCollapse.removeAttribute('inert');
  });

  // Both step collapse and outer rail collapse are closed -> bubbling event opens both.
  assert.equal(revealFindMatch(result.marks[0], doc.root), true);
  assert.deepEqual(opened, ['step', 'rail']);
  assert.equal(stepCollapse.classList.contains('is-open'), true);
  assert.equal(outerCollapse.classList.contains('is-open'), true);
  assert.equal(result.marks[0].scrollCalls.length, 1);

  // Outer rail already open, only inner step collapse closed -> didExpand defers scroll via 2x rAF.
  opened.length = 0;
  stepCollapse.classList.remove('is-open');
  stepCollapse.setAttribute('aria-hidden', 'true');
  stepCollapse.setAttribute('inert', '');
  result.marks[0].scrollCalls.length = 0;

  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const rafQueue = [];
  Object.defineProperty(globalThis, 'window', {
    value: {
      requestAnimationFrame(cb) {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    },
    configurable: true,
    writable: true,
  });

  try {
    assert.equal(revealFindMatch(result.marks[0], doc.root), true);
    assert.deepEqual(opened, ['step', 'rail']);
    assert.equal(stepCollapse.classList.contains('is-open'), true);
    assert.equal(result.marks[0].scrollCalls.length, 0);
    assert.equal(rafQueue.length, 1);

    rafQueue.shift()();
    assert.equal(result.marks[0].scrollCalls.length, 0);
    assert.equal(rafQueue.length, 1);

    rafQueue.shift()();
    assert.equal(result.marks[0].scrollCalls.length, 1);
    assert.equal(rafQueue.length, 0);
  } finally {
    if (hadWindow && originalWindowDescriptor) {
      Object.defineProperty(globalThis, 'window', originalWindowDescriptor);
    } else {
      delete globalThis.window;
    }
  }

  clearFindHighlights(doc.root);
  assert.equal(toolPre.childNodes.length, 1);
  assert.strictEqual(toolPre.childNodes[0], toolText);
  assert.equal(toolText.data, 'output with NEEDLE inside step');
});

test('imageAttachments uses shared WeakMap cache, retry controls, gallery keyboard nav, and non-duplicated shared CSS', () => {
  const src = read('../src/imageAttachments.tsx');

  // Shared CSS ownership
  assert.match(src, /import\s+['"]\.\/image-attachments\.css['"]\s*;/);

  // Shared per-fetcher WeakMap cache (never writes image payloads to localStorage)
  assert.match(
    src,
    /const\s+SHARED_FETCHER_CACHE\s*=\s*new\s+WeakMap<AttachmentFetcher,\s*FetcherCacheStore>\(\)\s*;/,
  );
  assert.doesNotMatch(src, /\blocalStorage\.(?:setItem|getItem|removeItem)\b/);

  // Retry support in cache API, thumbnail error state, and gallery lightbox
  assert.match(src, /retry\s*\(\s*attachmentId:\s*string\s*\):\s*void\s*;/);
  assert.match(src, /cache\.retry\s*\(\s*current\.id\s*\)/);
  assert.match(src, /cache\.retry\s*\(\s*attachment\.id\s*\)/);

  // Gallery keyboard navigation & unified top-layer close handling
  assert.match(src, /event\.key\s*===\s*['"]ArrowLeft['"]/);
  assert.match(src, /event\.key\s*===\s*['"]ArrowRight['"]/);
  assert.match(src, /event\.key\s*===\s*['"]\+['"]\s*\|\|\s*event\.key\s*===\s*['"]=['"]/);
  assert.match(src, /event\.key\s*===\s*['"]-['"]\s*\|\|\s*event\.key\s*===\s*['"]_['"]/);
  assert.match(src, /event\.key\s*===\s*['"]0['"]/);
  assert.match(src, /useTopLayerClose\s*\(\s*isOpen\s*,/);

  // Shared gallery/retry stylesheet owns .pb-lightbox-* and .pb-image-*-* without duplication
  const attachmentCss = read('../src/image-attachments.css');
  for (const selector of [
    /\.pb-lightbox-overlay\b/,
    /\.pb-lightbox-content\b/,
    /\.pb-lightbox-nav\b/,
    /\.pb-image-error-box\b/,
    /\.pb-image-retry-btn\b/,
  ]) {
    assert.match(attachmentCss, selector, `Expected ${selector} in web/src/image-attachments.css`);
  }

  for (const legacyCssPath of ['../src/styles.css', '../../desktop/web/src/app.css']) {
    const legacyCss = read(legacyCssPath);
    assert.doesNotMatch(
      legacyCss,
      /\.pb-lightbox-/,
      `${legacyCssPath} must not duplicate .pb-lightbox-* rules from image-attachments.css`,
    );
    assert.doesNotMatch(
      legacyCss,
      /\.pb-image-(?:retry|error)-/,
      `${legacyCssPath} must not duplicate .pb-image-retry/error-* rules from image-attachments.css`,
    );
  }
});

test('InChatFindBar guards closed and empty state against streaming churn and integrates with CollapsibleUserBubble', () => {
  const findBarSrc = read('../src/chat-enhancements/InChatFindBar.tsx');

  // Guard closed bar against repeated clearing/state churn when contentVersion ticks while streaming
  assert.match(
    findBarSrc,
    /if\s*\(\s*!open\s*\)\s*\{\s*if\s*\(\s*!wasOpenRef\.current\s*\)\s*return\s*;/,
  );
  // Guard open bar with empty query against repeated highlight sweeps while streaming
  assert.match(
    findBarSrc,
    /if\s*\(\s*!trimmed\s*\)\s*\{\s*if\s*\(\s*lastAppliedQueryRef\.current\s*===\s*''\s*\)\s*return\s*;/,
  );
  // Content-only streaming refresh preserves activeIndex and avoids auto-scrolling away from user
  assert.match(
    findBarSrc,
    /const\s+isContentOnlyRefresh\s*=\s*lastAppliedQueryRef\.current\s*===\s*trimmed\s*;/,
  );
  assert.match(
    findBarSrc,
    /isContentOnlyRefresh\s*\?\s*activeIndexRef\.current\s*:\s*undefined\s*,\s*!isContentOnlyRefresh/,
  );
  // Always clean up injected marks on unmount
  assert.match(
    findBarSrc,
    /return\s*\(\)\s*=>\s*\{\s*clearFindHighlights\s*\(\s*containerSnapshot\.current\s*\)\s*;/,
  );

  // CollapsibleUserBubble listens for reveal-match so InChatFindBar expands collapsed user bubbles
  const bubbleSrc = read('../src/chat-enhancements/CollapsibleUserBubble.tsx');
  assert.match(bubbleSrc, /const\s+REVEAL_MATCH_EVENT\s*=\s*['"]pibot:reveal-match['"]\s*;/);
  assert.match(bubbleSrc, /el\.addEventListener\s*\(\s*REVEAL_MATCH_EVENT\s*,\s*onRevealMatch\s*\)/);
});

test('Markdown.tsx and ChatTurnMeta.tsx re-export pure extracted helpers cleanly', () => {
  const markdownSrc = read('../src/Markdown.tsx');
  assert.match(markdownSrc, /export\s*\{[^}]*\bsplitMarkdownBlocks\b[^}]*\btype\s+MarkdownBlock\b[^}]*\}\s*from\s*['"]\.\/markdownBlocks\.ts['"]\s*;/);
  assert.doesNotMatch(markdownSrc, /\bfunction\s+splitMarkdownBlocks\b/);

  const turnMetaSrc = read('../src/ChatTurnMeta.tsx');
  assert.match(turnMetaSrc, /export\s*\{[\s\S]*?\bformatSmartTurnTimestamp\b[\s\S]*?\btype\s+FormattedTurnTimestamp\b[\s\S]*?\}\s*from\s*['"]\.\/turnTimestamp\.ts['"]\s*;/);
  assert.doesNotMatch(turnMetaSrc, /\bfunction\s+formatSmartTurnTimestamp\b/);

  const highlightSrc = read('../src/markdownHighlight.ts');
  assert.doesNotMatch(highlightSrc, /\.css['"]\s*;/);
});
