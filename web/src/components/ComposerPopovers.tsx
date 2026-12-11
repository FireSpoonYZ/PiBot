import { Camera, Image as ImageIcon, Plus, Trash2 } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useText } from '../ui';
import {
  getViewportSafeBounds,
  useTopLayerClose,
  useViewportInsetEffect,
} from './ui/Overlay';
import { usePopoverMenu } from './ui/usePopoverMenu';

const VIEWPORT_MARGIN = 8;
const POPOVER_GAP = 6;

function computeAnchoredStyle(
  anchorEl: HTMLElement,
  popoverEl: HTMLElement,
  options: { matchWidth?: boolean; preferredSide?: 'top' | 'bottom' } = {},
): { style: CSSProperties; side: 'top' | 'bottom' } {
  const { matchWidth = false, preferredSide = 'top' } = options;
  const anchorRect = anchorEl.getBoundingClientRect();
  const popoverRect = popoverEl.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const bounds = getViewportSafeBounds(VIEWPORT_MARGIN);

  const targetWidth = matchWidth
    ? Math.min(anchorRect.width, Math.max(160, bounds.width))
    : popoverRect.width;

  const spaceAbove = anchorRect.top - bounds.top;
  const spaceBelow = vh - bounds.bottom - anchorRect.bottom;

  let side: 'top' | 'bottom' = preferredSide;
  if (preferredSide === 'top' && popoverRect.height + POPOVER_GAP > spaceAbove && spaceBelow > spaceAbove) {
    side = 'bottom';
  } else if (preferredSide === 'bottom' && popoverRect.height + POPOVER_GAP > spaceBelow && spaceAbove > spaceBelow) {
    side = 'top';
  }

  const maxHeight = Math.max(
    120,
    Math.min(
      320,
      bounds.height - POPOVER_GAP,
      Math.max(120, (side === 'top' ? spaceAbove : spaceBelow) - POPOVER_GAP),
    ),
  );
  const renderedHeight = Math.min(popoverRect.height, maxHeight);

  const rawTop =
    side === 'top'
      ? anchorRect.top - POPOVER_GAP - renderedHeight
      : anchorRect.bottom + POPOVER_GAP;
  const maxTop = Math.max(bounds.top, vh - bounds.bottom - renderedHeight);
  const clampedTop = Math.min(Math.max(bounds.top, rawTop), maxTop);

  const rawLeft = anchorRect.left;
  const maxLeft = Math.max(bounds.left, vw - bounds.right - targetWidth);
  const clampedLeft = Math.min(Math.max(bounds.left, rawLeft), maxLeft);

  const originY = side === 'top' ? 'bottom' : 'top';

  return {
    side,
    style: {
      position: 'fixed',
      top: `${Math.round(clampedTop)}px`,
      left: `${Math.round(clampedLeft)}px`,
      ...(matchWidth ? { width: `${Math.round(targetWidth)}px` } : {}),
      maxHeight: `${Math.round(maxHeight)}px`,
      transformOrigin: `${originY} left`,
      zIndex: 425,
      pointerEvents: 'auto',
      visibility: 'visible',
    },
  };
}

export interface ComposerSlashCommandItem {
  readonly name: string;
  readonly zh: string;
  readonly en: string;
}

export interface ComposerSlashPopoverProps {
  open: boolean;
  query: string;
  listboxId: string;
  matches: readonly ComposerSlashCommandItem[];
  activeIndex: number;
  optionProps: (index: number) => HTMLAttributes<HTMLDivElement>;
  anchorRef?: RefObject<HTMLElement | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
  ariaLabel?: string;
}

export function ComposerSlashPopover({
  open,
  query,
  listboxId,
  matches,
  activeIndex,
  optionProps,
  anchorRef,
  returnFocusRef,
  ariaLabel,
}: ComposerSlashPopoverProps) {
  const t = useText();
  const listboxRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [dismissedQuery, setDismissedQuery] = useState<string | null>(null);
  const [localIndex, setLocalIndex] = useState<number | null>(null);
  const [positioned, setPositioned] = useState<{ style: CSSProperties; side: 'top' | 'bottom' }>({
    style: { visibility: 'hidden' },
    side: 'top',
  });

  useEffect(() => {
    setDismissedQuery(null);
    setLocalIndex(null);
  }, [query]);

  useEffect(() => {
    setLocalIndex(null);
  }, [activeIndex]);

  const effectiveOpen = open && matches.length > 0 && dismissedQuery !== query;
  const resolvedActiveIndex = Math.min(
    localIndex ?? activeIndex,
    Math.max(0, matches.length - 1),
  );

  const dismiss = useCallback(
    (restoreFocus: boolean) => {
      setDismissedQuery(query);
      if (restoreFocus) {
        requestAnimationFrame(() => {
          returnFocusRef?.current?.focus();
        });
      }
    },
    [query, returnFocusRef],
  );

  const updatePosition = useCallback(() => {
    const anchorEl = anchorRef?.current;
    const popoverEl = listboxRef.current;
    if (!anchorEl || !popoverEl || typeof window === 'undefined') return;
    setPositioned(computeAnchoredStyle(anchorEl, popoverEl, { matchWidth: true, preferredSide: 'top' }));
  }, [anchorRef]);

  useLayoutEffect(() => {
    if (!effectiveOpen) return;
    if (anchorRef?.current) {
      updatePosition();
      const rafId = requestAnimationFrame(updatePosition);
      return () => cancelAnimationFrame(rafId);
    }
  }, [effectiveOpen, matches.length, anchorRef, updatePosition]);

  useEffect(() => {
    if (!effectiveOpen) return;
    optionRefs.current[resolvedActiveIndex]?.scrollIntoView({ block: 'nearest' });
  }, [effectiveOpen, resolvedActiveIndex]);

  useTopLayerClose(effectiveOpen, {
    kind: 'floating',
    getElement: () => listboxRef.current,
    onClose: () => dismiss(true),
  });

  useViewportInsetEffect(updatePosition, effectiveOpen);

  useEffect(() => {
    if (!effectiveOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        listboxRef.current?.contains(target) ||
        anchorRef?.current?.contains(target) ||
        returnFocusRef?.current?.contains(target)
      ) {
        return;
      }
      dismiss(false);
    };

    window.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [effectiveOpen, anchorRef, returnFocusRef, dismiss]);

  const handleListboxKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismiss(true);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        setLocalIndex((resolvedActiveIndex + 1) % matches.length);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setLocalIndex((resolvedActiveIndex - 1 + matches.length) % matches.length);
      } else if (event.key === 'Home') {
        event.preventDefault();
        setLocalIndex(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        setLocalIndex(matches.length - 1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        optionRefs.current[resolvedActiveIndex]?.click();
        requestAnimationFrame(() => returnFocusRef?.current?.focus());
      }
    },
    [dismiss, matches.length, resolvedActiveIndex, returnFocusRef],
  );

  if (!effectiveOpen) return null;

  const isPortaled = Boolean(anchorRef?.current && typeof document !== 'undefined');
  const content = (
    <div
      ref={listboxRef}
      id={listboxId}
      className={`bot-slash-popover composer-popover${isPortaled ? ' is-portaled' : ''}`}
      role="listbox"
      tabIndex={-1}
      data-ui-dialog="open"
      data-floating-ui="true"
      data-side={positioned.side}
      aria-label={ariaLabel ?? t('斜杠命令', 'Slash commands')}
      style={isPortaled ? positioned.style : undefined}
      onKeyDown={handleListboxKeyDown}
    >
      {matches.map((command, index) => {
        const props = optionProps(index);
        const isActive = index === resolvedActiveIndex;
        return (
          <div
            key={command.name}
            ref={el => { optionRefs.current[index] = el; }}
            {...props}
            aria-selected={isActive}
            className={`bot-slash-item${isActive ? ' active' : ''}`}
            onMouseEnter={event => {
              setLocalIndex(null);
              props.onMouseEnter?.(event);
            }}
          >
            <code>{command.name}</code>
            <span>{t(command.zh, command.en)}</span>
          </div>
        );
      })}
    </div>
  );

  return isPortaled ? createPortal(content, document.body) : content;
}

interface PlusMenuEntry {
  key: string;
  label: string;
  icon: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  unsupported?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface ComposerPlusMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  inTauriUi: boolean;
  imageDisabled?: boolean;
  imageUnsupported?: boolean;
  onPickPhotos: () => void;
  onPickCamera?: () => void;
  onUnsupportedImage?: () => void;
  clearDisabled?: boolean;
  onRequestClear: () => void;
  ariaLabel?: string;
}

export function ComposerPlusMenu({
  open,
  onOpenChange,
  inTauriUi,
  imageDisabled = false,
  imageUnsupported = false,
  onPickPhotos,
  onPickCamera,
  onUnsupportedImage,
  clearDisabled = false,
  onRequestClear,
  ariaLabel,
}: ComposerPlusMenuProps) {
  const t = useText();
  const [positioned, setPositioned] = useState<{ style: CSSProperties; side: 'top' | 'bottom' }>({
    style: { visibility: 'hidden' },
    side: 'top',
  });

  const items = useMemo<PlusMenuEntry[]>(() => {
    const list: PlusMenuEntry[] = [
      {
        key: 'photos',
        label: t('选择图片', 'Choose image'),
        icon: <ImageIcon size={18} aria-hidden="true" />,
        disabled: !imageUnsupported && imageDisabled,
        unsupported: imageUnsupported,
        onSelect: () => {
          if (imageUnsupported) {
            onUnsupportedImage?.();
            return;
          }
          onPickPhotos();
        },
      },
    ];
    if (inTauriUi && onPickCamera) {
      list.push({
        key: 'camera',
        label: t('拍照', 'Camera'),
        icon: <Camera size={18} aria-hidden="true" />,
        disabled: !imageUnsupported && imageDisabled,
        unsupported: imageUnsupported,
        onSelect: () => {
          if (imageUnsupported) {
            onUnsupportedImage?.();
            return;
          }
          onPickCamera();
        },
      });
    }
    list.push({
      key: 'clear',
      label: t('清空当前对话历史 (/clear)', 'Clear conversation history (/clear)'),
      icon: <Trash2 size={18} aria-hidden="true" />,
      danger: true,
      disabled: clearDisabled,
      separatorBefore: true,
      onSelect: onRequestClear,
    });
    return list;
  }, [
    t,
    inTauriUi,
    imageDisabled,
    imageUnsupported,
    onPickPhotos,
    onPickCamera,
    onUnsupportedImage,
    clearDisabled,
    onRequestClear,
  ]);

  const positionMenu = useCallback((triggerEl: HTMLElement, menuEl: HTMLElement) => {
    setPositioned(computeAnchoredStyle(triggerEl, menuEl, { matchWidth: false, preferredSide: 'top' }));
  }, []);
  const { triggerProps, menuProps, getItemProps } = usePopoverMenu({ open, onOpenChange, items, positionMenu });

  const portalTarget = typeof document !== 'undefined' ? document.body : null;
  const triggerLabel = ariaLabel ?? t('更多操作', 'More actions');

  return (
    <>
      <button
        {...triggerProps}
        type="button"
        className={`grok-composer-plus-circle${open ? ' active' : ''}`}
        aria-label={triggerLabel}
      >
        <Plus size={22} aria-hidden="true" />
      </button>

      {open && portalTarget
        ? createPortal(
            <div
              {...menuProps}
              className="bot-plus-popover composer-popover is-portaled"
              role="menu"
              aria-label={triggerLabel}
              tabIndex={-1}
              data-ui-dialog="open"
              data-floating-ui="true"
              data-side={positioned.side}
              style={positioned.style}
            >
              {items.map((item, index) => (
                <div key={item.key} role="none" className="composer-menu-entry">
                  {item.separatorBefore && index > 0 ? (
                    <div className="composer-menu-separator" role="separator" aria-hidden="true" />
                  ) : null}
                  <button
                    {...getItemProps(index)}
                    type="button"
                    role="menuitem"
                    aria-disabled={item.unsupported ? 'true' : undefined}
                    className={[
                      item.danger ? 'danger' : '',
                      item.unsupported ? 'is-unsupported' : '',
                    ].filter(Boolean).join(' ') || undefined}
                  >
                    {item.icon}
                    <span>{item.label}</span>
                  </button>
                </div>
              ))}
            </div>,
            portalTarget,
          )
        : null}
    </>
  );
}
