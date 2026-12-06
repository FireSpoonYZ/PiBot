import { useEffect, useRef, type RefObject } from 'react';
import { isCoarsePointer } from '../useCoarsePointer.ts';

export interface UseTypingRedirectOptions {
  /** Whether typing redirect is active (e.g. chat visible, composer editable, not archived/offline). */
  enabled: boolean;
  /** Optional chat container ref; when set, redirect only runs while this container is mounted and visible. */
  containerRef?: RefObject<HTMLElement | null>;
  /** Focuses the composer input/editor and optionally returns the focused element. */
  onFocusComposer: () => HTMLElement | null | void;
}

const INTERACTIVE_OR_OVERLAY_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="menubar"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  'dialog',
  '[data-ui-dialog="open"]',
  '[data-floating-ui="true"]',
  '.ui-popover-menu',
  '.ui-select-listbox',
  '.conn-status-popover',
  '.composer-popover',
].join(', ');

const OPEN_OVERLAY_SELECTOR = [
  '[data-ui-dialog="open"]',
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"][aria-modal="true"]',
  'dialog[open]',
].join(', ');

function isDesktopFinePointer(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  if (isCoarsePointer()) {
    return false;
  }
  return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

function asElement(target: EventTarget | null | undefined): Element | null {
  if (!target || typeof Element === 'undefined') return null;
  if (target instanceof Element) return target;
  if (typeof Node !== 'undefined' && target instanceof Node) {
    return target.parentElement;
  }
  return null;
}

/**
 * Returns true when focus/target is inside an input, editable surface, dialog,
 * popover, or menu where typing must stay local instead of jumping to composer.
 */
export function shouldIgnoreTypingRedirectTarget(target: EventTarget | null | undefined): boolean {
  const el = asElement(target);
  if (!el) return false;
  if (typeof HTMLElement !== 'undefined' && el instanceof HTMLElement && el.isContentEditable) return true;
  if (el.closest(INTERACTIVE_OR_OVERLAY_SELECTOR)) return true;
  return false;
}

function hasBlockingOverlayOpen(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector(OPEN_OVERLAY_SELECTOR));
}

function isContainerVisible(container: HTMLElement | null | undefined): boolean {
  if (!container) return false;
  if (!container.isConnected) return false;
  if (container.hidden || container.hasAttribute('inert') || container.closest('[inert]')) {
    return false;
  }
  return container.getClientRects().length > 0;
}

/**
 * Desktop fine-pointer quality-of-life hook: when no input, dialog, popover, or
 * menu has focus, pressing any printable character focuses the chat composer so
 * the character lands directly in the draft without losing the first keystroke.
 */
export function useTypingRedirect({
  enabled,
  containerRef,
  onFocusComposer,
}: UseTypingRedirectOptions): void {
  const onFocusRef = useRef(onFocusComposer);
  onFocusRef.current = onFocusComposer;

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!isDesktopFinePointer()) return;

      // Ignore IME composition and dead keys.
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        event.key === 'Process' ||
        event.key === 'Dead'
      ) {
        return;
      }

      // Ignore keyboard shortcuts with modifiers.
      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }

      // Only redirect single printable non-space characters (Space scrolls / activates buttons).
      if (event.key.length !== 1 || event.key === ' ') {
        return;
      }

      if (containerRef && !isContainerVisible(containerRef.current)) {
        return;
      }

      if (hasBlockingOverlayOpen()) {
        return;
      }

      if (
        shouldIgnoreTypingRedirectTarget(event.target) ||
        shouldIgnoreTypingRedirectTarget(document.activeElement)
      ) {
        return;
      }

      // Focus synchronously without preventDefault() so the browser inserts
      // this exact keystroke into the newly focused textarea or editor.
      onFocusRef.current();
    };

    window.addEventListener('keydown', handleKeyDown, false);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, false);
    };
  }, [enabled, containerRef]);
}
