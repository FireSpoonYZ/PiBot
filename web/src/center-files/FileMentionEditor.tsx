import { Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { EditorState, Selection } from '@tiptap/pm/state';
import { docToParts, mentionExtensions, mentionSlice, partsToDoc } from './fileMentionDocument';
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
import { Loader2, Upload, X } from 'lucide-react';
import { getViewportSafeBounds, useTopLayerClose, useViewportInsetEffect } from '../components/ui/Overlay';
import { useText } from '../ui';
import {
  bodyPartsEqual,
  compactComposerParts,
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
  from: number;
  to: number;
  query: string;
  key: string;
  anchorRect: DOMRect;
}

const ASCII_EMAIL_PREFIX_RE = /[A-Za-z0-9._%+-]/;
const MAX_MENTION_QUERY_LEN = 64;
const POPOVER_MARGIN = 8;
const POPOVER_GAP = 6;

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

  const previewBtn = document.createElement('button');
  previewBtn.type = 'button';
  previewBtn.className = 'cf-inline-chip-preview';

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
  removeBtn.setAttribute('aria-label', `${removeLabel}: ${ref.nameAtInsert}`);
  removeBtn.title = removeLabel;
  removeBtn.textContent = '×';

  previewBtn.append(atSpan, nameSpan);
  chip.append(previewBtn, removeBtn);
  return chip;
}

function detectMentionTrigger(editor: Editor): MentionTrigger | null {
  const { empty, $from } = editor.state.selection;
  if (!empty) return null;
  const before = $from.nodeBefore?.text;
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

  const from = $from.pos - query.length - 1;
  const { left, top, bottom } = editor.view.coordsAtPos(from);
  return {
    from, to: $from.pos, query, key: String(from),
    anchorRect: new DOMRect(left, top, 0, bottom - top),
  };
}

function computeMentionPopoverStyle(
  anchorRect: DOMRect,
  editorEl: HTMLElement,
  popoverEl: HTMLElement,
): CSSProperties {
  const bounds = getViewportSafeBounds(POPOVER_MARGIN);
  const vv = window.visualViewport;
  const top = Math.max(bounds.top, (vv?.offsetTop ?? 0) + POPOVER_MARGIN);
  const bottom = window.innerHeight - bounds.bottom;
  const left = Math.max(bounds.left, (vv?.offsetLeft ?? 0) + POPOVER_MARGIN);
  const right = Math.min(window.innerWidth - bounds.right, vv ? vv.offsetLeft + vv.width - POPOVER_MARGIN : window.innerWidth);
  const width = Math.min(360, right - left);
  const editorRect = editorEl.getBoundingClientRect();
  const above = editorRect.top - top - POPOVER_GAP;
  const below = bottom - editorRect.bottom - POPOVER_GAP;
  const maxHeight = Math.min(320, bottom - top, Math.max(144, above, below));
  const height = Math.min(popoverEl.getBoundingClientRect().height, maxHeight);
  const preferredTop = height > above && below > above
    ? editorRect.bottom + POPOVER_GAP
    : editorRect.top - POPOVER_GAP - height;

  return {
    position: 'fixed',
    top: Math.round(Math.max(top, Math.min(preferredTop, bottom - height))),
    left: Math.round(Math.max(left, Math.min(anchorRect.left, right - width))),
    width,
    maxHeight,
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
  const lastEmittedPartsRef = useRef<BodyPart[]>(compactComposerParts(valueParts));
  const pendingExternalPartsRef = useRef<BodyPart[] | null>(null);
  const editorInstance = useRef<Editor | null>(null);
  const dismissedTriggerKeyRef = useRef<string | null>(null);
  const searchGenRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const [isEmpty, setIsEmpty] = useState(() => compactComposerParts(valueParts).length === 0);
  const [mention, setMention] = useState<MentionTrigger | null>(null);
  const [items, setItems] = useState<CenterFileRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({
    position: 'fixed',
    visibility: 'hidden',
  });

  // Built-in preview modal fallback when caller does not supply `onClickFile`.
  const [fallbackPreviewFile, setFallbackPreviewFile] = useState<CenterFileRecord | null>(null);

  const removeChipLabel = t('移除文件引用', 'Remove file reference');
  const removeChipLabelRef = useRef(removeChipLabel);
  removeChipLabelRef.current = removeChipLabel;

  const publish = useCallback((editor: Editor) => {
    if (composingRef.current) return;
    const nextParts = docToParts(editor.state.doc);
    setIsEmpty(nextParts.length === 0);
    if (!bodyPartsEqual(nextParts, lastEmittedPartsRef.current)) {
      lastEmittedPartsRef.current = nextParts;
      onChangeRef.current(nextParts, flattenBodyParts(nextParts));
    }
  }, []);

  const refreshMention = useCallback(() => {
    const editor = editorInstance.current;
    if (!editor || disabled || composingRef.current || slashActive || !transport) {
      setMention(null);
      return;
    }
    const detected = detectMentionTrigger(editor);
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

  const refreshRef = useRef(refreshMention);
  refreshRef.current = refreshMention;

  useLayoutEffect(() => {
    const editor = new Editor({
      element: { mount: editorDomRef.current! },
      extensions: mentionExtensions(ref => buildChipElement(ref, removeChipLabelRef.current)),
      content: partsToDoc(lastEmittedPartsRef.current),
      injectCSS: false,
      coreExtensionOptions: { clipboardTextSerializer: { blockSeparator: '\n' } },
      enablePasteRules: false,
      enableInputRules: false,
      onUpdate: ({ editor }) => {
        publish(editor);
        refreshRef.current();
      },
    });
    editorInstance.current = editor;
    editor.commands.setTextSelection(Selection.atEnd(editor.state.doc).from);
    return () => {
      editorInstance.current = null;
      editor.destroy();
    };
  }, [publish]);

  useLayoutEffect(() => {
    editorInstance.current?.setEditable(!disabled, false);
  }, [disabled]);

  const replaceDraft = useCallback((parts: BodyPart[]) => {
    const editor = editorInstance.current;
    if (!editor) return;
    const doc = editor.schema.nodeFromJSON(partsToDoc(parts));
    // A sent or replaced draft must not be recoverable through another chat's undo stack.
    editor.view.updateState(EditorState.create({
      doc, plugins: editor.state.plugins, selection: Selection.atEnd(doc),
    }));
    lastEmittedPartsRef.current = parts;
    setIsEmpty(parts.length === 0);
    setMention(null);
  }, []);

  useLayoutEffect(() => {
    const incoming = compactComposerParts(valueParts);
    if (composingRef.current) {
      pendingExternalPartsRef.current = pendingCompositionParts(incoming, lastEmittedPartsRef.current, pendingExternalPartsRef.current);
    } else if (!bodyPartsEqual(incoming, lastEmittedPartsRef.current)) {
      replaceDraft(incoming);
    }
  }, [valueParts, replaceDraft]);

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
  const atRefLimit = extractCenterFileRefs(valueParts).length >= CENTER_FILE_MAX_BODY_PARTS_REFS;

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

  useViewportInsetEffect(updatePopoverPosition, popoverOpen);

  const dismissMention = useCallback(() => {
    if (mention) dismissedTriggerKeyRef.current = mention.key;
    setMention(null);
  }, [mention]);

  useTopLayerClose(popoverOpen, {
    kind: 'floating',
    getElement: () => popoverRef.current,
    onClose: () => {
      dismissMention();
      requestAnimationFrame(() => editorInstance.current?.view.focus());
    },
  });

  // Outside pointer click closes `@` popover cleanly.
  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || editorDomRef.current?.contains(target)) {
        return;
      }
      dismissMention();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [popoverOpen, dismissMention]);

  useEffect(() => {
    if (!popoverOpen) return;
    optionRefs.current[clampedActiveIndex]?.scrollIntoView({ block: 'nearest' });
  }, [popoverOpen, clampedActiveIndex, items]);

  const insertPlainTextAtSelection = useCallback((text: string) => {
    const editor = editorInstance.current;
    if (!editor || !text) return;
    const slice = mentionSlice(editor.schema, [{ type: 'text', text }]);
    editor.view.dispatch(closeHistory(editor.state.tr).replaceSelection(slice).scrollIntoView());
  }, []);

  const insertChipsAtCaret = useCallback(
    (
      files: readonly Pick<CenterFileRecord, 'libraryId' | 'fileId' | 'name'>[],
      replaceRange?: MentionTrigger,
    ) => {
      const editor = editorInstance.current;
      if (!editor || !files.length) return;
      const existingCount = extractCenterFileRefs(lastEmittedPartsRef.current).length;
      const available = Math.max(0, CENTER_FILE_MAX_BODY_PARTS_REFS - existingCount);
      const validFiles = files
        .filter(f => isUuid(f.libraryId) && isUuid(f.fileId) && Boolean(f.name))
        .slice(0, available);
      if (validFiles.length === 0) return;
      const parts = validFiles.flatMap<BodyPart>(file => [
        createCenterFileRefPart(file), { type: 'text', text: ' ' },
      ]);
      const { from, to } = replaceRange ?? editor.state.selection;
      const slice = mentionSlice(editor.schema, parts);
      editor.view.dispatch(closeHistory(editor.state.tr).replaceRange(from, to, slice).scrollIntoView());
      editor.view.dispatch(closeHistory(editor.state.tr));
    },
    [],
  );

  const selectMentionFile = useCallback(
    (file: CenterFileRecord) => {
      if (!mention) return;
      setMention(null);
      dismissedTriggerKeyRef.current = null;
      insertChipsAtCaret([file], mention);
      editorInstance.current?.view.focus();
    },
    [insertChipsAtCaret, mention],
  );

  const triggerMentionUpload = useCallback(() => {
    if (mention) editorInstance.current?.commands.deleteRange(mention);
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
  }, [insertChipsAtCaret, mention, onPickUpload, onUploadFiles, transport]);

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

  const deleteChipIfAdjacent = useCallback((direction: 'backward' | 'forward') => {
    const editor = editorInstance.current;
    if (!editor) return false;
    const { empty, $from, from } = editor.state.selection;
    const backward = direction === 'backward';
    const node = backward ? $from.nodeBefore : $from.nodeAfter;
    if (!empty || node?.type.name !== 'centerFile') return false;
    const start = backward ? from - node.nodeSize : from;
    return editor.commands.deleteRange({ from: start, to: start + node.nodeSize });
  }, []);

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

  useImperativeHandle(editorRef, () => ({
    insertFileChips: insertChipsAtCaret,
    focus: () => editorInstance.current?.view.focus(),
    insertText: insertPlainTextAtSelection,
    getParts: () => {
      const editor = editorInstance.current;
      return editor ? docToParts(editor.state.doc) : [...lastEmittedPartsRef.current];
    },
  }), [insertChipsAtCaret, insertPlainTextAtSelection]);

  const handleCompositionStart = useCallback((_event: ReactCompositionEvent<HTMLDivElement>) => {
    composingRef.current = true;
    setMention(null);
    // Inline preedit (fcitx5 on WebKitGTK, etc.) lands in the DOM while `input` sync is paused;
    // hide the absolutely-positioned placeholder now so it never overlaps the preedit text.
    // `compositionend` re-syncs and restores it if the composition was cancelled empty.
    setIsEmpty(false);
  }, []);

  const handleCompositionEnd = useCallback(() => {
    composingRef.current = false;
    const pending = pendingExternalPartsRef.current;
    pendingExternalPartsRef.current = null;
    if (pending) replaceDraft(pending);
    else if (editorInstance.current) publish(editorInstance.current);
    requestAnimationFrame(refreshMention);
  }, [publish, refreshMention, replaceDraft]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      // Strictly never interfere with active IME composition (Windows MS Pinyin / Android Gboard).
      const native = event.nativeEvent;
      if (composingRef.current || native.isComposing || native.keyCode === 229) {
        return;
      }

      // Chip buttons handle their own Enter/Space without submitting the message.
      if (event.target !== event.currentTarget) return;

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
        if (event.key === 'Tab' && (event.shiftKey || !totalOptions || atRefLimit || loading)) {
          dismissMention();
          return;
        }
        if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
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
          dismissMention();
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
      dismissMention,
      insertPlainTextAtSelection,
      items,
      loading,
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

      // Keep clipboard HTML out of the draft, including markup resembling a file reference.
      event.preventDefault();
      if (plain) insertPlainTextAtSelection(plain);
    },
    [insertPlainTextAtSelection, onPaste, onPasteImages],
  );

  const handleEditorClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const root = editorDomRef.current;
      const target = event.target as HTMLElement | null;
      if (!root || !target) return;

      if (target.closest('[data-cf-chip="1"]')) dismissMention();
      const removeBtn = target.closest<HTMLElement>('[data-cf-remove="1"]');
      if (removeBtn && root.contains(removeBtn)) {
        event.preventDefault();
        event.stopPropagation();
        const chip = removeBtn.closest<HTMLElement>('[data-cf-chip="1"]');
        if (chip && root.contains(chip)) {
          const editor = editorInstance.current;
          if (!editor) return;
          const from = editor.view.posAtDOM(chip, 0);
          editor.commands.deleteRange({ from, to: from + 1 });
          editor.view.focus();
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

      refreshMention();
    },
    [dismissMention, onClickFile, refreshMention, transport],
  );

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
        inert={disabled}
        aria-haspopup={transport ? 'listbox' : undefined}
        aria-controls={popoverOpen && totalOptions > 0 ? listboxId : undefined}
        aria-activedescendant={popoverOpen && totalOptions > 0 ? `${listboxId}-${clampedActiveIndex}` : undefined}
        aria-autocomplete={popoverOpen ? 'list' : undefined}
        spellCheck
        data-empty={isEmpty ? 'true' : undefined}
        data-placeholder={placeholder ?? ''}
        onKeyDownCapture={handleKeyDown}
        onKeyUp={refreshMention}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onPasteCapture={handlePaste}
        onClick={handleEditorClick}
        onFocus={onFocus}
        onBlur={onBlur}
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
              className="cf-mention-popover composer-popover"
              data-ui-dialog="open"
              data-floating-ui="true"
              style={popoverStyle}
              onMouseDown={event => {
                // Keep caret & selection in editor while clicking popover items.
                event.preventDefault();
              }}
            >
              <div className="cf-mention-head">
                <span>{mention?.query ? t('中心文件', 'Center files') : t('最近上传', 'Recent uploads')}</span>
                {mention?.query && <span className="cf-mention-head-query">@{mention.query}</span>}
                <button
                  type="button"
                  tabIndex={-1}
                  className="ui-icon-btn is-ghost"
                  aria-label={t('关闭文件建议', 'Dismiss file suggestions')}
                  onClick={dismissMention}
                >
                  <X aria-hidden="true" />
                </button>
              </div>

              {atRefLimit ? (
                <div className="cf-mention-limit-note" role="status">
                  {t(`每条消息最多引用 ${CENTER_FILE_MAX_BODY_PARTS_REFS} 个中心文件`, `Up to ${CENTER_FILE_MAX_BODY_PARTS_REFS} file references per message`)}
                </div>
              ) : null}

              {loading && items.length === 0 ? (
                <div className="cf-mention-status" role="status">
                  <Loader2 size={18} className="cf-spin" aria-hidden="true" />
                  <span>{t('正在加载文件…', 'Loading files…')}</span>
                </div>
              ) : searchError ? (
                <div className="cf-mention-status is-error" role="alert">{searchError}</div>
              ) : items.length === 0 ? (
                <div className="cf-mention-status" role="status">
                  {mention?.query
                    ? t(`未找到匹配「${mention.query}」的文件`, `No files matching "${mention.query}"`)
                    : t('文件库为空', 'No files yet.')}
                </div>
              ) : null}
              <div
                className="cf-mention-list"
                id={listboxId}
                role="listbox"
                hidden={totalOptions === 0}
                aria-busy={loading}
                aria-label={t('选择中心文件', 'Choose Center file')}
              >
                {items.map((file, idx) => {
                  const isActive = idx === clampedActiveIndex;
                  return (
                    <button
                      key={file.fileId}
                      ref={el => { optionRefs.current[idx] = el; }}
                      type="button"
                      id={`${listboxId}-${idx}`}
                      role="option"
                      tabIndex={-1}
                      aria-selected={isActive}
                      disabled={atRefLimit}
                      className={`cf-mention-item${isActive ? ' is-active' : ''}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => {
                        if (!atRefLimit) selectMentionFile(file);
                      }}
                    >
                      <span className="cf-mention-item-icon" aria-hidden="true">
                        <FileKindIcon kind={file.kind} size={20} />
                      </span>
                      <span className="cf-mention-item-main">
                        <span className="cf-mention-item-name">{file.name}</span>
                        <span className="cf-mention-item-meta">
                          {getFileBadgeLabel(file)} · {formatFileSize(file.sizeBytes)}
                        </span>
                      </span>
                    </button>
                  );
                })}
                {canUpload && (
                  <div className="cf-mention-footer">
                    <button
                      ref={el => {
                        optionRefs.current[items.length] = el;
                      }}
                      id={`${listboxId}-${items.length}`}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={clampedActiveIndex === items.length}
                      className={`cf-mention-upload-btn${clampedActiveIndex === items.length ? ' is-active' : ''}`}
                      onMouseEnter={() => setActiveIndex(items.length)}
                      onClick={triggerMentionUpload}
                    >
                      <Upload size={18} aria-hidden="true" />
                      <span>{t('上传新文件', 'Upload a file')}</span>
                    </button>
                  </div>
                )}
              </div>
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
