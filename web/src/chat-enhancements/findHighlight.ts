export const FIND_HIT_CLASS = 'pb-find-hit';
export const FIND_HIT_ACTIVE_CLASS = 'is-active';
export const FIND_HIT_ATTR = 'data-pb-find-hit';
export const REVEAL_MATCH_EVENT = 'pibot:reveal-match';

const DEFAULT_MAX_MATCHES = 500;

const DEFAULT_SKIP_SELECTOR = [
  'button',
  'input',
  'textarea',
  'select',
  'option',
  'script',
  'style',
  'noscript',
  'svg',
  'math',
  'canvas',
  'iframe',
  'summary',
  '.bot-chat-turn-meta',
  '.pb-find-bar',
  '.pb-user-rail',
  '.pb-quote-popover',
  '.pb-collapse-toggle',
  '.tool-call-copy-btn',
  '.turn-process-trigger',
  '.turn-process-step-toggle',
  '.turn-process-footer',
  '.bot-chat-tools-group-bar',
  '.bot-dm-fold-trigger',
  '.bot-chat-empty-overlay',
  '.desktop-transcript-pager',
  '.desktop-transcript-empty',
  '.sand-activity-slot',
  '[data-find-skip="true"]',
].join(', ');

export interface FindHighlightOptions {
  /** Enable case-sensitive matching (default false). */
  caseSensitive?: boolean;
  /** Maximum number of `<mark>` nodes inserted (default 500). */
  maxMatches?: number;
  /** Optional extra CSS selector(s) to exclude from highlighting. */
  extraSkipSelector?: string;
}

export interface FindHighlightResult {
  /** Ordered list of inserted `<mark class="pb-find-hit">` elements. */
  marks: HTMLElement[];
  /** Number of highlighted matches (`marks.length`). */
  count: number;
  /** True when matching stopped early because `maxMatches` was reached. */
  truncated: boolean;
}

interface HighlightRecord {
  anchor: Text;
  originalData: string;
  prefixData: string;
  inserted: Node[];
}

interface TextMatchSpan {
  start: number;
  end: number;
}

const recordsByContainer = new WeakMap<HTMLElement, HighlightRecord[]>();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function findMatchSpans(
  source: string,
  query: string,
  caseSensitive: boolean,
  remainingBudget: number,
): { spans: TextMatchSpan[]; hitLimit: boolean } {
  const spans: TextMatchSpan[] = [];
  if (!source || !query || remainingBudget <= 0) {
    return { spans, hitLimit: false };
  }

  if (caseSensitive) {
    let from = 0;
    while (from < source.length) {
      const idx = source.indexOf(query, from);
      if (idx === -1) break;
      if (spans.length >= remainingBudget) {
        return { spans, hitLimit: true };
      }
      spans.push({ start: idx, end: idx + query.length });
      from = idx + query.length;
    }
    return { spans, hitLimit: false };
  }

  const lowerSource = source.toLowerCase();
  const lowerQuery = query.toLowerCase();

  // Fast path when UTF-16 lengths are preserved under case folding.
  if (lowerSource.length === source.length && lowerQuery.length === query.length) {
    let from = 0;
    while (from < lowerSource.length) {
      const idx = lowerSource.indexOf(lowerQuery, from);
      if (idx === -1) break;
      if (spans.length >= remainingBudget) {
        return { spans, hitLimit: true };
      }
      spans.push({ start: idx, end: idx + lowerQuery.length });
      from = idx + lowerQuery.length;
    }
    return { spans, hitLimit: false };
  }

  // Fallback for rare Unicode case-folding length changes (e.g. dotted capital I).
  const re = new RegExp(escapeRegExp(query), 'gi');
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    if (spans.length >= remainingBudget) {
      return { spans, hitLimit: true };
    }
    spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return { spans, hitLimit: false };
}

function shouldSkipTextNode(
  textNode: Text,
  container: HTMLElement,
  skipSelector: string,
): boolean {
  let el = textNode.parentElement;
  while (el && el !== container) {
    if (el.hasAttribute(FIND_HIT_ATTR)) return true;
    if (el.hidden && el.getAttribute('hidden') !== 'until-found') return true;
    if (
      el.getAttribute('aria-hidden') === 'true' &&
      !el.classList.contains('turn-process-collapse') &&
      !el.classList.contains('turn-process-step-collapse')
    ) {
      return true;
    }
    if (el.matches(skipSelector)) return true;
    el = el.parentElement;
  }
  return false;
}

/**
 * Remove all `<mark class="pb-find-hit">` elements previously inserted inside `container`,
 * restoring original Text nodes safely without detaching React-owned Text node references.
 */
export function clearFindHighlights(container: HTMLElement | null): void {
  if (!container) return;

  const records = recordsByContainer.get(container);
  if (records) {
    recordsByContainer.delete(container);
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      for (const node of rec.inserted) {
        if (node.parentNode) {
          node.parentNode.removeChild(node);
        }
      }
      // Restore original data only if React did not mutate the anchor text node in the meantime.
      if (rec.anchor.isConnected && rec.anchor.data === rec.prefixData) {
        rec.anchor.data = rec.originalData;
      }
    }
  }

  // Safety sweep for any untracked mark nodes.
  const strayMarks = container.querySelectorAll<HTMLElement>(`mark[${FIND_HIT_ATTR}="true"]`);
  if (strayMarks.length > 0) {
    const parents = new Set<Node>();
    for (const mark of strayMarks) {
      const parent = mark.parentNode;
      if (!parent) continue;
      const replacement = (mark.ownerDocument ?? document).createTextNode(mark.textContent ?? '');
      parent.replaceChild(replacement, mark);
      parents.add(parent);
    }
    for (const parent of parents) {
      if (typeof (parent as Element).normalize === 'function') {
        (parent as Element).normalize();
      }
    }
  }
}

/**
 * Highlight all text-node occurrences of `query` inside `container` using `<mark class="pb-find-hit">`.
 * Works uniformly across Android WebView, macOS 13.5 WKWebView, Linux WebKitGTK 4.1, and Windows WebView2
 * without depending on the CSS Custom Highlight API.
 */
export function applyFindHighlights(
  container: HTMLElement | null,
  query: string,
  options?: FindHighlightOptions,
): FindHighlightResult {
  if (!container) {
    return { marks: [], count: 0, truncated: false };
  }

  clearFindHighlights(container);

  const trimmed = query.trim();
  if (!trimmed) {
    return { marks: [], count: 0, truncated: false };
  }

  const doc = container.ownerDocument;
  if (!doc || typeof doc.createTreeWalker !== 'function') {
    return { marks: [], count: 0, truncated: false };
  }

  const caseSensitive = options?.caseSensitive === true;
  const maxMatches = Math.max(1, options?.maxMatches ?? DEFAULT_MAX_MATCHES);
  const skipSelector = options?.extraSkipSelector
    ? `${DEFAULT_SKIP_SELECTOR}, ${options.extraSkipSelector}`
    : DEFAULT_SKIP_SELECTOR;

  const showTextFilter = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
  const walker = doc.createTreeWalker(container, showTextFilter);
  const targets: Array<{ node: Text; spans: TextMatchSpan[] }> = [];
  let totalCount = 0;
  let truncated = false;

  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    if (textNode.data && !shouldSkipTextNode(textNode, container, skipSelector)) {
      const remaining = maxMatches - totalCount;
      if (remaining <= 0) {
        const probe = findMatchSpans(textNode.data, trimmed, caseSensitive, 1);
        if (probe.spans.length > 0 || probe.hitLimit) {
          truncated = true;
          break;
        }
      } else {
        const { spans, hitLimit } = findMatchSpans(textNode.data, trimmed, caseSensitive, remaining);
        if (spans.length > 0) {
          targets.push({ node: textNode, spans });
          totalCount += spans.length;
        }
        if (hitLimit) {
          truncated = true;
          break;
        }
      }
    }
    current = walker.nextNode();
  }

  const marks: HTMLElement[] = [];
  const records: HighlightRecord[] = [];

  for (const { node, spans } of targets) {
    const parent = node.parentNode;
    if (!parent) continue;

    const originalData = node.data;
    const prefixData = originalData.slice(0, spans[0].start);
    node.data = prefixData;

    const frag = doc.createDocumentFragment();
    const inserted: Node[] = [];

    for (let i = 0; i < spans.length; i += 1) {
      const span = spans[i];
      const mark = doc.createElement('mark');
      mark.className = FIND_HIT_CLASS;
      mark.setAttribute(FIND_HIT_ATTR, 'true');
      mark.textContent = originalData.slice(span.start, span.end);
      frag.appendChild(mark);
      inserted.push(mark);
      marks.push(mark);

      const nextStart = i + 1 < spans.length ? spans[i + 1].start : originalData.length;
      if (span.end < nextStart) {
        const tailText = doc.createTextNode(originalData.slice(span.end, nextStart));
        frag.appendChild(tailText);
        inserted.push(tailText);
      }
    }

    parent.insertBefore(frag, node.nextSibling);
    records.push({
      anchor: node,
      originalData,
      prefixData,
      inserted,
    });
  }

  if (records.length > 0) {
    recordsByContainer.set(container, records);
  }

  return {
    marks,
    count: marks.length,
    truncated,
  };
}

/**
 * Expand any closed `<details>`, `[hidden="until-found"]`, collapsed `TurnProcessRail`
 * (including per-step `.turn-process-step-collapse` containers), or collapsed
 * `CollapsibleUserBubble` ancestors wrapping `mark`, then scroll `mark` into view.
 */
export function revealFindMatch(
  mark: HTMLElement | null,
  container: HTMLElement | null,
  options?: { scroll?: boolean },
): boolean {
  if (!mark || !mark.isConnected) return false;

  let didExpand = false;
  let el: HTMLElement | null = mark.parentElement;
  while (el && el !== container) {
    if (el.tagName === 'DETAILS' && !(el as HTMLDetailsElement).open) {
      (el as HTMLDetailsElement).open = true;
      didExpand = true;
    }
    if (el.getAttribute('hidden') === 'until-found') {
      el.removeAttribute('hidden');
      didExpand = true;
    }
    if (
      (el.classList.contains('turn-process-collapse') && !el.classList.contains('is-open')) ||
      (el.classList.contains('turn-process-step-collapse') && !el.classList.contains('is-open')) ||
      (el.getAttribute('data-collapsible-bubble') === 'true' && el.getAttribute('data-expanded') !== 'true')
    ) {
      didExpand = true;
    }
    el = el.parentElement;
  }

  // Notify React-controlled folded containers (TurnProcessRail, per-step process blocks, CollapsibleUserBubble, etc.) to open.
  try {
    mark.dispatchEvent(new CustomEvent(REVEAL_MATCH_EVENT, { bubbles: true }));
  } catch {
    // Ignore if CustomEvent dispatch is unavailable in a minimal DOM mock.
  }

  if (options?.scroll !== false) {
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';
    const scrollNow = () => {
      if (!mark.isConnected) return;
      mark.scrollIntoView({ behavior, block: 'center', inline: 'nearest' });
    };
    if (didExpand && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(scrollNow);
      });
    } else {
      scrollNow();
    }
  }

  return true;
}

/**
 * Toggle `.is-active` on the specified match index and reveal/scroll it into view.
 */
export function setActiveFindHighlight(
  marks: readonly HTMLElement[],
  activeIndex: number,
  container: HTMLElement | null,
  options?: { scroll?: boolean },
): HTMLElement | null {
  for (let i = 0; i < marks.length; i += 1) {
    if (i === activeIndex) {
      marks[i].classList.add(FIND_HIT_ACTIVE_CLASS);
    } else {
      marks[i].classList.remove(FIND_HIT_ACTIVE_CLASS);
    }
  }
  const activeMark = activeIndex >= 0 && activeIndex < marks.length ? marks[activeIndex] : null;
  if (activeMark) {
    revealFindMatch(activeMark, container, options);
  }
  return activeMark;
}
