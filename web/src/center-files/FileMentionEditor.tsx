import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ClipboardEvent as ReactClipboardEvent,
  type CompositionEvent as ReactCompositionEvent,
  type FocusEventHandler,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type Ref,
} from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Upload } from 'lucide-react';
import { registerTopLayer, type TopLayerCloseOptions } from '../components/ui/overlayStack';
import { useText } from '../ui';
import {
  bodyPartsEqual,
  pendingCompositionParts,
  createCenterFileRefPart,
  extractCenterFileRefs,
  flattenBodyParts,
  formatFileSize,
  getFileBadgeLabel,
  isUuid,
} from './bodyParts';
import { FileKindIcon, FilePreviewModal } from './FilePreviewModal';
import {
  CENTER_FILE_MAX_BODY_PARTS_REFS,
  type BodyPart,
  type CenterFileRecord,
  type CenterFileRefPart,
  type CenterFilesTransport,
} from './types';
import './FileMentionEditor.css';

export interface FileMentionEditorHandle {
  insertFileChips(files: readonly Pick<CenterFileRecord, 'libraryId' | 'fileId' | 'name'>[]): void;
  focus(): void;
  insertText(text: string): void;
  getParts(): BodyPart[];
}

export interface FileMentionEditorProps {
  valueParts: readonly BodyPart[];
  onChange: (nextParts: BodyPart[], plainText: string) => void;
  transport: CenterFilesTransport | null;
  disabled?: boolean;
  placeholder?: string;
  onSubmit?: () => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  /** When true (e.g. `/` slash popover is open), suppresses `@` mention popover. */
  slashActive?: boolean;
  /** Triggered when user selects files from `+ 上传新文件…` browser file input. */
  onUploadFiles?: (files: File[]) => void;
  /** Optional native picker callback (Desktop/Android); overrides hidden file input for `+ 上传新文件…`. */
  onPickUpload?: () => void;
  /** Called when clicking a chip inside the editor; defaults to built-in FilePreviewModal when omitted. */
  onClickFile?: (ref: CenterFileRefPart) => void;
  /** Optional raw paste listener; calling event.preventDefault() overrides default plain-text paste. */
  onPaste?: (event: ReactClipboardEvent<HTMLDivElement>) => void;
  /** Called when pasting image files without plain text (preserves legacy image paste). */
  onPasteImages?: (files: File[]) => void;
  editorRef?: Ref<FileMentionEditorHandle>;
  /** Whether plain Enter (without Shift) calls onSubmit (default true; pass false on coarse mobile). */
  submitOnEnter?: boolean;
  className?: string;
  ariaLabel?: string;
  id?: string;
  onFocus?: FocusEventHandler<HTMLDivElement>;
  onBlur?: FocusEventHandler<HTMLDivElement>;
}

interface MentionTrigger {
  textNode: Text;
  startOffset: number;
  endOffset: number;
  query: string;
  key: string;
  anchorRect: DOMRect;
}

const ASCII_EMAIL_PREFIX_RE = /[A-Za-z0-9._%+-]/;
const MAX_MENTION_QUERY_LEN = 64;
const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const POPOVER_MARGIN = 8;
const POPOVER_GAP = 6;

function isChipElement(node: Node | null | undefined): boolean {
  return Boolean(
    node &&
      node.nodeType === Node.ELEMENT_NODE &&
      (node as HTMLElement).dataset?.cfChip === '1',
  );
}

function isSentinelBr(node: Node | null | undefined): boolean {
  return Boolean(
    node &&
      node.nodeType === Node.ELEMENT_NODE &&
      (node as HTMLElement).dataset?.cfSentinel === '1',
  );
}

function readChipRef(el: HTMLElement): CenterFileRefPart | null {
  const libraryId = el.dataset.libraryId ?? '';
  const fileId = el.dataset.fileId ?? '';
  const nameAtInsert = el.dataset.nameAtInsert ?? '';
  if (!libraryId || !fileId || !nameAtInsert) return null;
  return { type: 'centerFile', libraryId, fileId, nameAtInsert };
}

function buildChipElement(ref: CenterFileRefPart, removeLabel: string): HTMLSpanElement {
  const chip = document.createElement('span');
  chip.className = 'cf-inline-chip';
  chip.contentEditable = 'false';
  chip.dataset.cfChip = '1';
  chip.dataset.libraryId = ref.libraryId;
  chip.dataset.fileId = ref.fileId;
  chip.dataset.nameAtInsert = ref.nameAtInsert;
  chip.title = `@${ref.nameAtInsert}`;

  const atSpan = document.createElement('span');
  atSpan.className = 'cf-inline-chip-at';
  atSpan.setAttribute('aria-hidden', 'true');
  atSpan.textContent = '@';

  const nameSpan = document.createElement('span');
  nameSpan.className = 'cf-inline-chip-name';
  nameSpan.textContent = ref.nameAtInsert;

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'cf-inline-chip-remove';
  removeBtn.dataset.cfRemove = '1';
  removeBtn.tabIndex = -1;
  removeBtn.setAttribute('aria-label', removeLabel);
  removeBtn.title = removeLabel;
  removeBtn.textContent = '×';

  chip.appendChild(atSpan);
  chip.appendChild(nameSpan);
  chip.appendChild(removeBtn);
  return chip;
}

function compactParts(parts: readonly BodyPart[]): BodyPart[] {
  const out: BodyPart[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (!part.text) continue;
      const prev = out[out.length - 1];
      if (prev && prev.type === 'text') {
        prev.text += part.text;
      } else {
        out.push({ type: 'text', text: part.text });
      }
    } else if (part.type === 'centerFile') {
      out.push({
        type: 'centerFile',
        libraryId: part.libraryId,
        fileId: part.fileId,
        nameAtInsert: part.nameAtInsert,
      });
    }
  }
  return out;
}

function readPartsFromDom(root: HTMLElement): BodyPart[] {
  const raw: BodyPart[] = [];
  let emittedAny = false;

  const pushText = (text: string) => {
    if (!text) return;
    emittedAny = true;
    raw.push({ type: 'text', text });
  };

  const endsWithNewline = (): boolean => {
    const last = raw[raw.length - 1];
    return Boolean(last && last.type === 'text' && last.text.endsWith('\n'));
  };

  const walk = (container: Node) => {
    const children = Array.from(container.childNodes);
    for (let i = 0; i < children.length; i += 1) {
      const node = children[i];
      if (node.nodeType === Node.TEXT_NODE) {
        const cleaned = (node.textContent ?? '').replace(/\u200B/g, '');
        if (cleaned) pushText(cleaned);
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as HTMLElement;
      if (isSentinelBr(el)) continue;
      if (isChipElement(el)) {
        const ref = readChipRef(el);
        if (ref) {
          emittedAny = true;
          raw.push(ref);
        }
        continue;
      }
      if (el.tagName === 'BR') {
        // Ignore a lone browser-inserted trailing BR when nothing follows inside an empty root.
        const isOnlyChildInRoot = container === root && children.length === 1;
        if (!isOnlyChildInRoot) {
          pushText('\n');
        }
        continue;
      }
      if (BLOCK_TAGS.has(el.tagName)) {
        if (emittedAny && !endsWithNewline()) {
          pushText('\n');
        }
        const blockKids = Array.from(el.childNodes);
        const isEmptyLineBlock =
          blockKids.length === 1 &&
          blockKids[0].nodeType === Node.ELEMENT_NODE &&
          (blockKids[0] as HTMLElement).tagName === 'BR';
        if (!isEmptyLineBlock) {
          walk(el);
        }
        continue;
      }
      walk(el);
    }
  };

  walk(root);
  return compactParts(raw);
}

function ensureTrailingSentinel(root: HTMLElement): void {
  const existing = root.querySelectorAll('[data-cf-sentinel="1"]');
  existing.forEach(node => node.remove());
  const text = flattenBodyParts(readPartsFromDom(root));
  if (text.endsWith('\n')) {
    const br = document.createElement('br');
    br.dataset.cfSentinel = '1';
    root.appendChild(br);
  }
}

function renderPartsToDom(root: HTMLElement, parts: readonly BodyPart[], removeLabel: string): void {
  while (root.firstChild) {
    root.removeChild(root.firstChild);
  }
  const normalized = compactParts(parts);
  for (let i = 0; i < normalized.length; i += 1) {
    const part = normalized[i];
    if (part.type === 'text') {
      root.appendChild(document.createTextNode(part.text));
    } else {
      if (!root.lastChild || root.lastChild.nodeType !== Node.TEXT_NODE) {
        root.appendChild(document.createTextNode(''));
      }
      root.appendChild(buildChipElement(part, removeLabel));
      const next = normalized[i + 1];
      if (!next || next.type !== 'text') {
        root.appendChild(document.createTextNode(''));
      }
    }
  }
  const plain = flattenBodyParts(normalized);
  if (plain.endsWith('\n')) {
    const br = document.createElement('br');
    br.dataset.cfSentinel = '1';
    root.appendChild(br);
  }
}

function placeCaretAtEnd(root: HTMLElement): void {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  const last = root.lastChild;
  if (last && isSentinelBr(last)) {
    const prev = last.previousSibling;
    if (prev && prev.nodeType === Node.TEXT_NODE) {
      range.setStart(prev, (prev.textContent ?? '').length);
    } else {
      const idx = Array.prototype.indexOf.call(root.childNodes, last);
      range.setStart(root, Math.max(0, idx));
    }
  } else if (last && last.nodeType === Node.TEXT_NODE) {
    range.setStart(last, (last.textContent ?? '').length);
  } else {
    range.selectNodeContents(root);
    range.collapse(false);
  }
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function setCollapsedCaretAfterNode(node: Node): void {
  const parent = node.parentNode;
  if (!parent) return;
  const selection = window.getSelection();
  if (!selection) return;
  let next = node.nextSibling;
  if (!next || next.nodeType !== Node.TEXT_NODE) {
    const textNode = document.createTextNode('');
    parent.insertBefore(textNode, next);
    next = textNode;
  }
  const range = document.createRange();
  range.setStart(next, 0);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function findEnclosingChip(root: HTMLElement, node: Node | null): HTMLSpanElement | null {
  let curr: Node | null = node;
  while (curr && curr !== root) {
    if (isChipElement(curr)) return curr as HTMLSpanElement;
    curr = curr.parentNode;
  }
  return null;
}

function findAdjacentChip(
  root: HTMLElement,
  range: Range,
  direction: 'backward' | 'forward',
): HTMLSpanElement | null {
  if (!range.collapsed) return null;
  const { startContainer, startOffset } = range;
  if (!root.contains(startContainer)) return null;
  const insideChip = findEnclosingChip(root, startContainer);
  if (insideChip) return insideChip;

  const scanSiblings = (start: Node | null, dir: 'backward' | 'forward'): HTMLSpanElement | null => {
    let cursor = start;
    while (cursor) {
      if (isChipElement(cursor)) return cursor as HTMLSpanElement;
      if (isSentinelBr(cursor)) {
        cursor = dir === 'backward' ? cursor.previousSibling : cursor.nextSibling;
        continue;
      }
      if (cursor.nodeType === Node.TEXT_NODE && (cursor.textContent ?? '').length === 0) {
        cursor = dir === 'backward' ? cursor.previousSibling : cursor.nextSibling;
        continue;
      }
      return null;
    }
    return null;
  };

  if (startContainer.nodeType === Node.TEXT_NODE) {
    const text = startContainer.textContent ?? '';
    if (direction === 'backward' && startOffset === 0) {
      return scanSiblings(startContainer.previousSibling, 'backward');
    }
    if (direction === 'forward' && startOffset === text.length) {
      return scanSiblings(startContainer.nextSibling, 'forward');
    }
    return null;
  }

  if (startContainer === root || startContainer.nodeType === Node.ELEMENT_NODE) {
    const children = startContainer.childNodes;
    if (direction === 'backward') {
      return scanSiblings(children[startOffset - 1] ?? null, 'backward');
    }
    return scanSiblings(children[startOffset] ?? null, 'forward');
  }

  return null;
}

function deleteRangeWithChips(root: HTMLElement, range: Range): void {
  if (!root.contains(range.commonAncestorContainer)) return;
  const chips = Array.from(root.querySelectorAll<HTMLSpanElement>('[data-cf-chip="1"]'));
  for (const chip of chips) {
    try {
      if (range.intersectsNode(chip)) {
        chip.remove();
      }
    } catch {
      // Ignore detached nodes.
    }
  }
  range.deleteContents();
}

function detectMentionTrigger(root: HTMLElement): MentionTrigger | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!range.collapsed) return null;
  const container = range.startContainer;
  if (!root.contains(container)) return null;
  if (findEnclosingChip(root, container)) return null;

  let textNode: Text | null = null;
  let caretOffset = range.startOffset;

  if (container.nodeType === Node.TEXT_NODE) {
    textNode = container as Text;
  } else if (container === root && caretOffset > 0) {
    const prev = root.childNodes[caretOffset - 1];
    if (prev && prev.nodeType === Node.TEXT_NODE) {
      textNode = prev as Text;
      caretOffset = textNode.data.length;
    }
  }

  if (!textNode) return null;
  const before = textNode.data.slice(0, caretOffset);
  if (!before) return null;

  let triggerIdx = -1;
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const ch = before[i];
    if (ch === '\n' || ch === '\r') break;
    if (before.length - 1 - i > MAX_MENTION_QUERY_LEN) break;
    if (ch === '@' || ch === '＠') {
      triggerIdx = i;
      break;
    }
  }

  if (triggerIdx < 0) return null;

  // Skip ASCII email/identifier prefixes like `foo@bar`, while allowing CJK prefixes like `分析一下@Q3`.
  if (triggerIdx > 0 && ASCII_EMAIL_PREFIX_RE.test(before[triggerIdx - 1])) {
    return null;
  }

  const query = before.slice(triggerIdx + 1);
  if (query.includes('\n') || query.includes('\r')) return null;

  let anchorRect = root.getBoundingClientRect();
  try {
    const measure = document.createRange();
    measure.setStart(textNode, triggerIdx);
    measure.setEnd(textNode, caretOffset);
    const rect = measure.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      anchorRect = rect;
    }
  } catch {
    // Fallback to editor rect.
  }

  return {
    textNode,
    startOffset: triggerIdx,
    endOffset: caretOffset,
    query,
    key: `${triggerIdx}:${before.slice(0, triggerIdx)}`,
    anchorRect,
  };
}

function readCssPxVar(style: CSSStyleDeclaration, ...names: string[]): number {
  for (const name of names) {
    const raw = style.getPropertyValue(name).trim();
    if (!raw) continue;
    if (/^-?\d+(?:\.\d+)?(?:px)?$/.test(raw)) {
      const parsed = Number.parseFloat(raw);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  return 0;
}

function computeMentionPopoverStyle(
  anchorRect: DOMRect,
  editorEl: HTMLElement,
  popoverEl: HTMLElement,
): CSSProperties {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const rootStyle = window.getComputedStyle(document.documentElement);
  const safeTop = readCssPxVar(rootStyle, '--top', '--safe-area-inset-top');
  const safeBottom = readCssPxVar(rootStyle, '--safe-area-inset-bottom', '--bottom');
  const imeBottom = readCssPxVar(rootStyle, '--ime-bottom');
  const vv = window.visualViewport;
  const vvBottomInset = vv ? Math.max(0, vh - (vv.offsetTop + vv.height)) : 0;
  const bottomInset = Math.max(safeBottom, imeBottom, vvBottomInset) + POPOVER_MARGIN;
  const topInset = safeTop + POPOVER_MARGIN;

  const editorRect = editorEl.getBoundingClientRect();
  const popoverRect = popoverEl.getBoundingClientRect();
  const popoverWidth = popoverRect.width || Math.min(360, vw - POPOVER_MARGIN * 2);
  const popoverHeight = popoverRect.height || 220;

  const spaceAbove = Math.max(0, editorRect.top - topInset);
  const spaceBelow = Math.max(0, vh - bottomInset - editorRect.bottom);
  const side: 'top' | 'bottom' =
    popoverHeight + POPOVER_GAP > spaceAbove && spaceBelow > spaceAbove ? 'bottom' : 'top';

  const maxHeight = Math.max(
    130,
    Math.min(300, (side === 'top' ? spaceAbove : spaceBelow) - POPOVER_GAP),
  );
  const effectiveHeight = Math.min(popoverHeight, maxHeight);
  const rawTop =
    side === 'top'
      ? editorRect.top - POPOVER_GAP - effectiveHeight
      : editorRect.bottom + POPOVER_GAP;
  const clampedTop = Math.min(
    Math.max(topInset, rawTop),
    Math.max(topInset, vh - bottomInset - effectiveHeight),
  );

  const preferredLeft = anchorRect.left || editorRect.left;
  const clampedLeft = Math.min(
    Math.max(POPOVER_MARGIN, preferredLeft),
    Math.max(POPOVER_MARGIN, vw - POPOVER_MARGIN - popoverWidth),
  );

  return {
    position: 'fixed',
    top: `${Math.round(clampedTop)}px`,
    left: `${Math.round(clampedLeft)}px`,
    maxHeight: `${Math.round(maxHeight)}px`,
    zIndex: 430,
    visibility: 'visible',
  };
}

export function FileMentionEditor({
  valueParts,
  onChange,
  transport,
  disabled = false,
  placeholder,
  onSubmit,
  onKeyDown,
  slashActive = false,
  onUploadFiles,
  onPickUpload,
  onClickFile,
  onPaste,
  onPasteImages,
  editorRef,
  submitOnEnter = true,
  className,
  ariaLabel,
  id,
  onFocus,
  onBlur,
}: FileMentionEditorProps) {
  const t = useText();
  const listboxId = useId();
  const editorDomRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const composingRef = useRef(false);
  const lastEmittedPartsRef = useRef<BodyPart[]>(compactParts(valueParts));
  const pendingExternalPartsRef = useRef<BodyPart[] | null>(null);
  const savedRangeRef = useRef<Range | null>(null);
  const dismissedTriggerKeyRef = useRef<string | null>(null);
  const searchGenRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const [isEmpty, setIsEmpty] = useState(() => compactParts(valueParts).length === 0);
  const [mention, setMention] = useState<MentionTrigger | null>(null);
  const [items, setItems] = useState<CenterFileRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({
    position: 'fixed',
    visibility: 'hidden',
    zIndex: 430,
  });

  // Built-in preview modal fallback when caller does not supply `onClickFile`.
  const [fallbackPreviewFile, setFallbackPreviewFile] = useState<CenterFileRecord | null>(null);

  const removeChipLabel = t('移除文件引用', 'Remove file reference');
  const removeChipLabelRef = useRef(removeChipLabel);
  removeChipLabelRef.current = removeChipLabel;

  const currentRefCount = useCallback((): number => {
    const root = editorDomRef.current;
    if (!root) return extractCenterFileRefs(lastEmittedPartsRef.current).length;
    return extractCenterFileRefs(readPartsFromDom(root)).length;
  }, []);

  const saveCurrentRange = useCallback(() => {
    const root = editorDomRef.current;
    if (!root || typeof window === 'undefined') return;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    if (root.contains(range.startContainer) && root.contains(range.endContainer)) {
      savedRangeRef.current = range.cloneRange();
    }
  }, []);

  const syncFromDom = useCallback((): BodyPart[] => {
    const root = editorDomRef.current;
    if (!root) return lastEmittedPartsRef.current;
    const nextParts = readPartsFromDom(root);
    setIsEmpty(nextParts.length === 0);
    if (!bodyPartsEqual(nextParts, lastEmittedPartsRef.current)) {
      lastEmittedPartsRef.current = nextParts;
      onChangeRef.current(nextParts, flattenBodyParts(nextParts));
    }
    return nextParts;
  }, []);

  const refreshMention = useCallback(() => {
    const root = editorDomRef.current;
    if (!root || disabled || composingRef.current || slashActive || !transport) {
      setMention(null);
      return;
    }
    const detected = detectMentionTrigger(root);
    if (!detected) {
      dismissedTriggerKeyRef.current = null;
      setMention(null);
      return;
    }
    if (dismissedTriggerKeyRef.current === detected.key) {
      setMention(null);
      return;
    }
    setMention(detected);
  }, [disabled, slashActive, transport]);

  // Initial DOM mount & controlled `valueParts` sync.
  useLayoutEffect(() => {
    const root = editorDomRef.current;
    if (!root) return;
    const incoming = compactParts(valueParts);
    if (composingRef.current) {
      pendingExternalPartsRef.current = pendingCompositionParts(incoming, lastEmittedPartsRef.current, pendingExternalPartsRef.current);
      return;
    }
    if (root.childNodes.length === 0 && incoming.length === 0) {
      lastEmittedPartsRef.current = [];
      setIsEmpty(true);
      return;
    }
    const domParts = readPartsFromDom(root);
    if (bodyPartsEqual(incoming, domParts)) {
      lastEmittedPartsRef.current = incoming;
      setIsEmpty(incoming.length === 0);
      return;
    }
    const hadFocus = document.activeElement === root;
    renderPartsToDom(root, incoming, removeChipLabelRef.current);
    lastEmittedPartsRef.current = incoming;
    setIsEmpty(incoming.length === 0);
    if (hadFocus) {
      placeCaretAtEnd(root);
      saveCurrentRange();
    }
  }, [valueParts, saveCurrentRange]);

  // Close `@` popover immediately when slash popover becomes active or editor disables.
  useEffect(() => {
    if (slashActive || disabled || !transport) {
      setMention(null);
    }
  }, [slashActive, disabled, transport]);

  const popoverOpen = Boolean(mention && !slashActive && !disabled && transport);
  const canUpload = Boolean(
    onPickUpload || onUploadFiles || transport?.pickAndUpload || transport?.uploadFiles,
  );
  const totalOptions = items.length + (canUpload ? 1 : 0);
  const clampedActiveIndex = totalOptions > 0 ? Math.min(activeIndex, totalOptions - 1) : 0;
  const atRefLimit = currentRefCount() >= CENTER_FILE_MAX_BODY_PARTS_REFS;

  // Debounced Center file search with AbortController + generation drop.
  useEffect(() => {
    if (!popoverOpen || !transport || !mention) {
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
      return;
    }

    const query = mention.query.trim();
    const gen = ++searchGenRef.current;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    const run = () => {
      if (controller.signal.aborted || gen !== searchGenRef.current) return;
      setLoading(true);
      setSearchError('');
      void transport
        .list({ q: query || undefined, limit: 20 })
        .then(res => {
          if (controller.signal.aborted || gen !== searchGenRef.current) return;
          setItems(Array.isArray(res.items) ? res.items : []);
          setActiveIndex(0);
        })
        .catch(err => {
          if (controller.signal.aborted || gen !== searchGenRef.current) return;
          setItems([]);
          setSearchError(
            err instanceof Error && err.message
              ? err.message
              : t('加载中心文件失败', 'Failed to load Center files'),
          );
        })
        .finally(() => {
          if (!controller.signal.aborted && gen === searchGenRef.current) {
            setLoading(false);
          }
        });
    };

    if (query.length === 0) {
      run();
      return () => {
        controller.abort();
      };
    }

    const timer = window.setTimeout(run, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [popoverOpen, mention?.query, transport, t]);

  // Position anchored `@` popover and react to viewport/keyboard inset changes.
  const updatePopoverPosition = useCallback(() => {
    const editorEl = editorDomRef.current;
    const popEl = popoverRef.current;
    if (!editorEl || !popEl || !mention || typeof window === 'undefined') return;
    setPopoverStyle(computeMentionPopoverStyle(mention.anchorRect, editorEl, popEl));
  }, [mention]);

  useLayoutEffect(() => {
    if (!popoverOpen) return;
    updatePopoverPosition();
    const raf = requestAnimationFrame(updatePopoverPosition);
    return () => cancelAnimationFrame(raf);
  }, [popoverOpen, items.length, loading, updatePopoverPosition]);

  useEffect(() => {
    if (!popoverOpen || typeof window === 'undefined') return;
    const handle = () => updatePopoverPosition();
    window.addEventListener('resize', handle);
    window.addEventListener('scroll', handle, true);
    window.visualViewport?.addEventListener('resize', handle);
    window.visualViewport?.addEventListener('scroll', handle);
    return () => {
      window.removeEventListener('resize', handle);
      window.removeEventListener('scroll', handle, true);
      window.visualViewport?.removeEventListener('resize', handle);
      window.visualViewport?.removeEventListener('scroll', handle);
    };
  }, [popoverOpen, updatePopoverPosition]);

  // Register floating popover in top-layer LIFO Escape / Android back stack.
  const topLayerOptsRef = useRef<TopLayerCloseOptions>({
    kind: 'floating',
    getElement: () => popoverRef.current,
    onClose: () => {
      if (mention) dismissedTriggerKeyRef.current = mention.key;
      setMention(null);
      requestAnimationFrame(() => editorDomRef.current?.focus());
    },
  });
  topLayerOptsRef.current.onClose = () => {
    if (mention) dismissedTriggerKeyRef.current = mention.key;
    setMention(null);
    requestAnimationFrame(() => editorDomRef.current?.focus());
  };

  useEffect(() => {
    if (!popoverOpen) return;
    return registerTopLayer(topLayerOptsRef);
  }, [popoverOpen]);

  // Outside pointer click closes `@` popover cleanly.
  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || editorDomRef.current?.contains(target)) {
        return;
      }
      if (mention) dismissedTriggerKeyRef.current = mention.key;
      setMention(null);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [popoverOpen, mention]);

  useEffect(() => {
    if (!popoverOpen) return;
    optionRefs.current[clampedActiveIndex]?.scrollIntoView({ block: 'nearest' });
  }, [popoverOpen, clampedActiveIndex]);

  const insertPlainTextAtSelection = useCallback(
    (rawText: string) => {
      const root = editorDomRef.current;
      if (!root || !rawText) return;
      const text = rawText.replace(/\r\n?/g, '\n');
      const selection = window.getSelection();
      let range: Range | null = null;
      if (selection && selection.rangeCount > 0 && root.contains(selection.getRangeAt(0).startContainer)) {
        range = selection.getRangeAt(0);
      } else if (savedRangeRef.current && root.contains(savedRangeRef.current.startContainer)) {
        range = savedRangeRef.current.cloneRange();
      }

      if (range && findEnclosingChip(root, range.startContainer)) {
        const chip = findEnclosingChip(root, range.startContainer)!;
        setCollapsedCaretAfterNode(chip);
        range = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : null;
      }

      if (!range) {
        const textNode = document.createTextNode(text);
        root.appendChild(textNode);
        ensureTrailingSentinel(root);
        placeCaretAtEnd(root);
        saveCurrentRange();
        syncFromDom();
        return;
      }

      if (!range.collapsed) {
        deleteRangeWithChips(root, range);
      }

      const textNode = document.createTextNode(text);
      range.insertNode(textNode);
      const nextRange = document.createRange();
      nextRange.setStart(textNode, textNode.data.length);
      nextRange.collapse(true);
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(nextRange);
      }
      ensureTrailingSentinel(root);
      saveCurrentRange();
      syncFromDom();
    },
    [saveCurrentRange, syncFromDom],
  );

  const insertChipsAtCaret = useCallback(
    (
      files: readonly Pick<CenterFileRecord, 'libraryId' | 'fileId' | 'name'>[],
      replaceRange?: { textNode: Text; startOffset: number; endOffset: number },
    ) => {
      const root = editorDomRef.current;
      if (!root || files.length === 0) return;

      const existingCount = extractCenterFileRefs(readPartsFromDom(root)).length;
      const available = Math.max(0, CENTER_FILE_MAX_BODY_PARTS_REFS - existingCount);
      const validFiles = files
        .filter(f => isUuid(f.libraryId) && isUuid(f.fileId) && Boolean(f.name))
        .slice(0, available);
      if (validFiles.length === 0) return;

      let range: Range | null = null;
      const selection = window.getSelection();

      if (replaceRange && root.contains(replaceRange.textNode)) {
        range = document.createRange();
        const maxLen = replaceRange.textNode.data.length;
        range.setStart(replaceRange.textNode, Math.min(replaceRange.startOffset, maxLen));
        range.setEnd(replaceRange.textNode, Math.min(replaceRange.endOffset, maxLen));
      } else if (
        selection &&
        selection.rangeCount > 0 &&
        root.contains(selection.getRangeAt(0).startContainer)
      ) {
        range = selection.getRangeAt(0).cloneRange();
      } else if (savedRangeRef.current && root.contains(savedRangeRef.current.startContainer)) {
        range = savedRangeRef.current.cloneRange();
      }

      if (range && findEnclosingChip(root, range.startContainer)) {
        const chip = findEnclosingChip(root, range.startContainer)!;
        const afterRange = document.createRange();
        afterRange.setStartAfter(chip);
        afterRange.collapse(true);
        range = afterRange;
      }

      const frag = document.createDocumentFragment();
      let lastInsertedText: Text | null = null;

      for (let idx = 0; idx < validFiles.length; idx += 1) {
        const ref = createCenterFileRefPart(validFiles[idx]);
        if (idx === 0) {
          frag.appendChild(document.createTextNode(''));
        }
        frag.appendChild(buildChipElement(ref, removeChipLabelRef.current));
        const spaceNode = document.createTextNode(' ');
        frag.appendChild(spaceNode);
        lastInsertedText = spaceNode;
      }

      if (range) {
        if (!range.collapsed) {
          deleteRangeWithChips(root, range);
        }
        range.insertNode(frag);
      } else {
        const existingText = flattenBodyParts(readPartsFromDom(root));
        if (existingText.length > 0 && !/\s$/.test(existingText)) {
          root.appendChild(document.createTextNode(' '));
        }
        root.appendChild(frag);
      }

      if (lastInsertedText && selection) {
        const caret = document.createRange();
        caret.setStart(lastInsertedText, lastInsertedText.data.length);
        caret.collapse(true);
        selection.removeAllRanges();
        selection.addRange(caret);
      } else if (document.activeElement === root) {
        placeCaretAtEnd(root);
      }

      ensureTrailingSentinel(root);
      saveCurrentRange();
      syncFromDom();
    },
    [saveCurrentRange, syncFromDom],
  );

  const selectMentionFile = useCallback(
    (file: CenterFileRecord) => {
      if (!mention) return;
      const targetRange = {
        textNode: mention.textNode,
        startOffset: mention.startOffset,
        endOffset: mention.endOffset,
      };
      setMention(null);
      dismissedTriggerKeyRef.current = null;
      insertChipsAtCaret([file], targetRange);
      editorDomRef.current?.focus();
    },
    [insertChipsAtCaret, mention],
  );

  const triggerMentionUpload = useCallback(() => {
    const root = editorDomRef.current;
    if (mention && root && root.contains(mention.textNode)) {
      const range = document.createRange();
      const maxLen = mention.textNode.data.length;
      range.setStart(mention.textNode, Math.min(mention.startOffset, maxLen));
      range.setEnd(mention.textNode, Math.min(mention.endOffset, maxLen));
      range.deleteContents();
      const selection = window.getSelection();
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
      saveCurrentRange();
      syncFromDom();
    }
    setMention(null);
    dismissedTriggerKeyRef.current = null;

    if (onPickUpload) {
      onPickUpload();
      return;
    }
    if (onUploadFiles) {
      fileInputRef.current?.click();
      return;
    }
    if (transport?.pickAndUpload) {
      void transport.pickAndUpload().then(uploaded => {
        if (uploaded.length > 0) {
          insertChipsAtCaret(uploaded);
        }
      }).catch(() => {});
      return;
    }
    if (transport?.uploadFiles) {
      fileInputRef.current?.click();
    }
  }, [insertChipsAtCaret, mention, onPickUpload, onUploadFiles, saveCurrentRange, syncFromDom, transport]);

  const handleHiddenFilePick = useCallback(
    (files: FileList | null) => {
      if (!files || files.length === 0) return;
      const picked = Array.from(files);
      if (onUploadFiles) {
        onUploadFiles(picked);
        return;
      }
      if (transport?.uploadFiles) {
        void transport.uploadFiles(picked).then(uploaded => {
          if (uploaded.length > 0) {
            insertChipsAtCaret(uploaded);
          }
        }).catch(() => {});
      }
    },
    [insertChipsAtCaret, onUploadFiles, transport],
  );

  const deleteChipIfAdjacent = useCallback(
    (direction: 'backward' | 'forward'): boolean => {
      const root = editorDomRef.current;
      if (!root) return false;
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return false;
      const range = selection.getRangeAt(0);
      if (!root.contains(range.startContainer)) return false;

      if (!range.collapsed) {
        const chips = Array.from(root.querySelectorAll<HTMLSpanElement>('[data-cf-chip="1"]'));
        const hitsChip = chips.some(chip => {
          try {
            return range.intersectsNode(chip);
          } catch {
            return false;
          }
        });
        if (!hitsChip) return false;
        deleteRangeWithChips(root, range);
        ensureTrailingSentinel(root);
        saveCurrentRange();
        syncFromDom();
        refreshMention();
        return true;
      }

      const chip = findAdjacentChip(root, range, direction);
      if (!chip) return false;

      const parent = chip.parentNode;
      if (!parent) return false;
      const prev = chip.previousSibling;
      const next = chip.nextSibling;
      parent.removeChild(chip);

      const nextRange = document.createRange();
      if (prev && prev.nodeType === Node.TEXT_NODE) {
        nextRange.setStart(prev, (prev.textContent ?? '').length);
      } else if (next && next.nodeType === Node.TEXT_NODE) {
        nextRange.setStart(next, 0);
      } else {
        const anchor = document.createTextNode('');
        parent.insertBefore(anchor, next);
        nextRange.setStart(anchor, 0);
      }
      nextRange.collapse(true);
      selection.removeAllRanges();
      selection.addRange(nextRange);

      ensureTrailingSentinel(root);
      saveCurrentRange();
      syncFromDom();
      refreshMention();
      return true;
    },
    [refreshMention, saveCurrentRange, syncFromDom],
  );

  // Attach native `beforeinput` listener so Android/WebView soft keyboards get atomic 1-keystroke chip deletion.
  useEffect(() => {
    const root = editorDomRef.current;
    if (!root) return;
    const handleBeforeInput = (event: Event) => {
      const inputEvent = event as InputEvent;
      if (disabled || composingRef.current || inputEvent.isComposing) return;
      if (inputEvent.inputType === 'deleteContentBackward') {
        if (deleteChipIfAdjacent('backward')) {
          inputEvent.preventDefault();
        }
      } else if (inputEvent.inputType === 'deleteContentForward') {
        if (deleteChipIfAdjacent('forward')) {
          inputEvent.preventDefault();
        }
      }
    };
    root.addEventListener('beforeinput', handleBeforeInput);
    return () => root.removeEventListener('beforeinput', handleBeforeInput);
  }, [deleteChipIfAdjacent, disabled]);

  useImperativeHandle(
    editorRef,
    () => ({
      insertFileChips(files) {
        insertChipsAtCaret(files);
      },
      focus() {
        const root = editorDomRef.current;
        if (!root) return;
        root.focus();
        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0 || !root.contains(selection.getRangeAt(0).startContainer)) {
          placeCaretAtEnd(root);
        }
        saveCurrentRange();
      },
      insertText(text) {
        insertPlainTextAtSelection(text);
      },
      getParts() {
        const root = editorDomRef.current;
        return root ? readPartsFromDom(root) : [...lastEmittedPartsRef.current];
      },
    }),
    [insertChipsAtCaret, insertPlainTextAtSelection, saveCurrentRange],
  );

  const handleCompositionStart = useCallback((_event: ReactCompositionEvent<HTMLDivElement>) => {
    composingRef.current = true;
    setMention(null);
    // Inline preedit (fcitx5 on WebKitGTK, etc.) lands in the DOM while `input` sync is paused;
    // hide the absolutely-positioned placeholder now so it never overlaps the preedit text.
    // `compositionend` re-syncs and restores it if the composition was cancelled empty.
    setIsEmpty(false);
  }, []);

  const handleCompositionEnd = useCallback((_event: ReactCompositionEvent<HTMLDivElement>) => {
    composingRef.current = false;
    const root = editorDomRef.current;
    if (pendingExternalPartsRef.current && root) {
      const pending = pendingExternalPartsRef.current;
      pendingExternalPartsRef.current = null;
      renderPartsToDom(root, pending, removeChipLabelRef.current);
      lastEmittedPartsRef.current = pending;
      setIsEmpty(pending.length === 0);
      placeCaretAtEnd(root);
    } else {
      syncFromDom();
    }
    saveCurrentRange();
    // Re-run `@` / full-width `＠` detection immediately after IME commits.
    requestAnimationFrame(() => refreshMention());
  }, [refreshMention, saveCurrentRange, syncFromDom]);

  const handleInput = useCallback(() => {
    if (composingRef.current) return;
    syncFromDom();
    saveCurrentRange();
    refreshMention();
  }, [refreshMention, saveCurrentRange, syncFromDom]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      // Strictly never interfere with active IME composition (Windows MS Pinyin / Android Gboard).
      const native = event.nativeEvent;
      if (composingRef.current || native.isComposing || native.keyCode === 229) {
        return;
      }

      if (popoverOpen) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          event.stopPropagation();
          if (totalOptions > 0) {
            setActiveIndex(prev => (prev + 1) % totalOptions);
          }
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopPropagation();
          if (totalOptions > 0) {
            setActiveIndex(prev => (prev - 1 + totalOptions) % totalOptions);
          }
          return;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          event.stopPropagation();
          if (clampedActiveIndex < items.length && !atRefLimit) {
            selectMentionFile(items[clampedActiveIndex]);
          } else if (canUpload && clampedActiveIndex === items.length) {
            triggerMentionUpload();
          }
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (mention) dismissedTriggerKeyRef.current = mention.key;
          setMention(null);
          return;
        }
      }

      // Let parent inspect first (e.g. `/` slash popover, Ctrl+Enter steer).
      onKeyDown?.(event);
      if (event.defaultPrevented) return;

      if (
        event.key === 'Backspace' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        if (deleteChipIfAdjacent('backward')) {
          event.preventDefault();
          return;
        }
      }

      if (
        event.key === 'Delete' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        if (deleteChipIfAdjacent('forward')) {
          event.preventDefault();
          return;
        }
      }

      if (event.key === 'Enter') {
        if (event.shiftKey || !submitOnEnter) {
          event.preventDefault();
          insertPlainTextAtSelection('\n');
          return;
        }
        if (!event.ctrlKey && !event.metaKey && !event.altKey && onSubmit) {
          event.preventDefault();
          onSubmit();
        }
      }
    },
    [
      atRefLimit,
      canUpload,
      clampedActiveIndex,
      deleteChipIfAdjacent,
      insertPlainTextAtSelection,
      items,
      mention,
      onKeyDown,
      onSubmit,
      popoverOpen,
      selectMentionFile,
      submitOnEnter,
      totalOptions,
      triggerMentionUpload,
    ],
  );

  const handlePaste = useCallback(
    (event: ReactClipboardEvent<HTMLDivElement>) => {
      onPaste?.(event);
      if (event.defaultPrevented) return;

      const dt = event.clipboardData;
      const plain = dt?.getData('text/plain') ?? '';

      if (dt && onPasteImages && !plain) {
        const imageFiles: File[] = [];
        if (dt.items) {
          for (let i = 0; i < dt.items.length; i += 1) {
            const item = dt.items[i];
            if (item.kind === 'file' && item.type.startsWith('image/')) {
              const f = item.getAsFile();
              if (f) imageFiles.push(f);
            }
          }
        }
        if (imageFiles.length === 0 && dt.files) {
          for (let i = 0; i < dt.files.length; i += 1) {
            const f = dt.files[i];
            if (f.type.startsWith('image/')) imageFiles.push(f);
          }
        }
        if (imageFiles.length > 0) {
          event.preventDefault();
          onPasteImages(imageFiles);
          return;
        }
      }

      // Strictly plain-text paste: never paste HTML or auto-convert `@name` into chips.
      event.preventDefault();
      if (plain) {
        insertPlainTextAtSelection(plain);
      }
    },
    [insertPlainTextAtSelection, onPaste, onPasteImages],
  );

  const handleEditorClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const root = editorDomRef.current;
      const target = event.target as HTMLElement | null;
      if (!root || !target) return;

      const removeBtn = target.closest<HTMLElement>('[data-cf-remove="1"]');
      if (removeBtn && root.contains(removeBtn)) {
        event.preventDefault();
        event.stopPropagation();
        const chip = removeBtn.closest<HTMLElement>('[data-cf-chip="1"]');
        if (chip && root.contains(chip)) {
          const prev = chip.previousSibling;
          const next = chip.nextSibling;
          chip.remove();
          root.focus();
          const selection = window.getSelection();
          if (selection) {
            const range = document.createRange();
            if (prev && prev.nodeType === Node.TEXT_NODE) {
              range.setStart(prev, (prev.textContent ?? '').length);
            } else if (next && next.nodeType === Node.TEXT_NODE) {
              range.setStart(next, 0);
            } else {
              range.selectNodeContents(root);
              range.collapse(false);
            }
            range.collapse(true);
            selection.removeAllRanges();
            selection.addRange(range);
          }
          ensureTrailingSentinel(root);
          saveCurrentRange();
          syncFromDom();
        }
        return;
      }

      const chipEl = target.closest<HTMLElement>('[data-cf-chip="1"]');
      if (chipEl && root.contains(chipEl)) {
        event.preventDefault();
        event.stopPropagation();
        const ref = readChipRef(chipEl);
        if (!ref) return;
        if (onClickFile) {
          onClickFile(ref);
          return;
        }
        if (transport) {
          void transport
            .resolve([ref.fileId])
            .then(res => {
              const found = res.items.find(i => i.fileId === ref.fileId && i.status === 'active')?.file;
              setFallbackPreviewFile(
                found ?? {
                  fileId: ref.fileId,
                  libraryId: ref.libraryId,
                  name: ref.nameAtInsert,
                  kind: 'other',
                  mime: 'application/octet-stream',
                  sizeBytes: 0,
                  sha256: '',
                  createdAt: '',
                  previewKind: 'none',
                },
              );
            })
            .catch(() => {
              setFallbackPreviewFile({
                fileId: ref.fileId,
                libraryId: ref.libraryId,
                name: ref.nameAtInsert,
                kind: 'other',
                mime: 'application/octet-stream',
                sizeBytes: 0,
                sha256: '',
                createdAt: '',
                previewKind: 'none',
              });
            });
        }
        return;
      }

      saveCurrentRange();
      refreshMention();
    },
    [onClickFile, refreshMention, saveCurrentRange, syncFromDom, transport],
  );

  const handleKeyUp = useCallback(() => {
    if (composingRef.current) return;
    saveCurrentRange();
    refreshMention();
  }, [refreshMention, saveCurrentRange]);

  const portalTarget = typeof document !== 'undefined' ? document.body : null;

  return (
    <div className={['cf-editor-root', className].filter(Boolean).join(' ')}>
      <div
        ref={editorDomRef}
        id={id}
        className="cf-editor-input"
        role="textbox"
        aria-multiline="true"
        aria-label={ariaLabel ?? placeholder ?? t('输入消息，输入 @ 引用中心文件', 'Type a message, or @ to reference a Center file')}
        aria-disabled={disabled || undefined}
        aria-expanded={popoverOpen || undefined}
        aria-controls={popoverOpen ? listboxId : undefined}
        aria-autocomplete={popoverOpen ? 'list' : undefined}
        contentEditable={!disabled}
        suppressContentEditableWarning
        spellCheck
        data-empty={isEmpty ? 'true' : undefined}
        data-placeholder={placeholder ?? ''}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onPaste={handlePaste}
        onClick={handleEditorClick}
        onFocus={event => {
          saveCurrentRange();
          onFocus?.(event);
        }}
        onBlur={event => {
          saveCurrentRange();
          onBlur?.(event);
        }}
      />

      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="cf-hidden-input"
        tabIndex={-1}
        aria-hidden="true"
        onChange={event => {
          handleHiddenFilePick(event.target.files);
          event.target.value = '';
        }}
      />

      {popoverOpen && portalTarget
        ? createPortal(
            <div
              ref={popoverRef}
              id={listboxId}
              className="cf-mention-popover composer-popover"
              role="listbox"
              aria-label={t('选择中心文件', 'Choose Center file')}
              data-ui-dialog="open"
              data-floating-ui="true"
              style={popoverStyle}
              onMouseDown={event => {
                // Keep caret & selection in editor while clicking popover items.
                event.preventDefault();
              }}
            >
              <div className="cf-mention-head">
                <span>{t('中心文件', 'Center files')}</span>
                {mention?.query ? (
                  <span className="cf-mention-head-query">@{mention.query}</span>
                ) : (
                  <span>{t('最近上传', 'Recent')}</span>
                )}
              </div>

              {atRefLimit ? (
                <div className="cf-mention-limit-note">
                  {t(`每条消息最多引用 ${CENTER_FILE_MAX_BODY_PARTS_REFS} 个中心文件`, `Up to ${CENTER_FILE_MAX_BODY_PARTS_REFS} file references per message`)}
                </div>
              ) : null}

              <div className="cf-mention-list">
                {loading && items.length === 0 ? (
                  <div className="cf-mention-status">
                    <Loader2 size={14} className="cf-spin" aria-hidden="true" />
                    <span>{t('正在加载文件…', 'Loading files…')}</span>
                  </div>
                ) : searchError ? (
                  <div className="cf-mention-status is-error">{searchError}</div>
                ) : items.length === 0 ? (
                  <div className="cf-mention-status">
                    {mention?.query
                      ? t(`未找到匹配「${mention.query}」的文件`, `No files matching "${mention.query}"`)
                      : t('文件库为空，点击下方上传首个文件', 'No files yet. Upload one below.')}
                  </div>
                ) : (
                  items.map((file, idx) => {
                    const isActive = idx === clampedActiveIndex;
                    return (
                      <button
                        key={file.fileId}
                        ref={el => {
                          optionRefs.current[idx] = el;
                        }}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        disabled={atRefLimit}
                        className={`cf-mention-item${isActive ? ' is-active' : ''}`}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={() => {
                          if (!atRefLimit) selectMentionFile(file);
                        }}
                      >
                        <span className="cf-mention-item-icon" aria-hidden="true">
                          <FileKindIcon kind={file.kind} size={15} />
                        </span>
                        <span className="cf-mention-item-main">
                          <span className="cf-mention-item-name">{file.name}</span>
                          <span className="cf-mention-item-meta">
                            {formatFileSize(file.sizeBytes)}
                          </span>
                        </span>
                        <span className="cf-mention-badge">{getFileBadgeLabel(file)}</span>
                      </button>
                    );
                  })
                )}
              </div>

              {canUpload ? (
                <div className="cf-mention-footer">
                  <button
                    ref={el => {
                      optionRefs.current[items.length] = el;
                    }}
                    type="button"
                    role="option"
                    aria-selected={clampedActiveIndex === items.length}
                    className={`cf-mention-upload-btn${clampedActiveIndex === items.length ? ' is-active' : ''}`}
                    onMouseEnter={() => setActiveIndex(items.length)}
                    onClick={triggerMentionUpload}
                  >
                    <Upload size={14} aria-hidden="true" />
                    <span>{t('+ 上传新文件…', '+ Upload new file…')}</span>
                  </button>
                </div>
              ) : null}
            </div>,
            portalTarget,
          )
        : null}

      {!onClickFile ? (
        <FilePreviewModal
          file={fallbackPreviewFile}
          transport={transport}
          open={fallbackPreviewFile !== null}
          onClose={() => setFallbackPreviewFile(null)}
        />
      ) : null}
    </div>
  );
}
