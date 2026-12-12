import {
  useCallback, useEffect, useId, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type MouseEvent,
} from 'react';
import { menuIndexForKey } from './menuNavigation';
import { useTopLayerClose, useViewportInsetEffect } from './Overlay';

export function usePopoverMenu({ open, onOpenChange, items, positionMenu }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: readonly { disabled?: boolean; onSelect: () => void }[];
  positionMenu: (trigger: HTMLElement, menu: HTMLElement) => void;
}) {
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingFocusKey = useRef<'Home' | 'End'>('Home');
  const [activeIndex, setActiveIndex] = useState(0);

  const toggle = useCallback(() => onOpenChange(!open), [onOpenChange, open]);
  const closeAndRestoreFocus = useCallback(() => {
    onOpenChange(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }, [onOpenChange]);

  const updatePosition = useCallback(() => {
    if (triggerRef.current && menuRef.current && typeof window !== 'undefined') {
      positionMenu(triggerRef.current, menuRef.current);
    }
  }, [positionMenu]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    // Live updates rebuild menu items. Keep the user's keyboard position while it is still valid.
    const focused = itemRefs.current.findIndex(node => node === document.activeElement);
    if (focused >= 0 && items[focused] && !items[focused].disabled) return;
    const index = menuIndexForKey(items, pendingFocusKey.current) ?? -1;
    setActiveIndex(Math.max(0, index));
    const frame = requestAnimationFrame(() => {
      updatePosition();
      pendingFocusKey.current = 'Home';
      const target = index < 0 ? menuRef.current : itemRefs.current[index];
      target?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, items, updatePosition]);

  useTopLayerClose(open, {
    kind: 'floating',
    getElement: () => menuRef.current,
    onClose: closeAndRestoreFocus,
  });
  useViewportInsetEffect(updatePosition, open);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      onOpenChange(false);
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    return () => window.removeEventListener('pointerdown', handlePointerDown, true);
  }, [open, onOpenChange]);

  const setTriggerNode = useCallback((node: HTMLButtonElement | null) => {
    triggerRef.current = node;
  }, []);
  const handleTriggerKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      pendingFocusKey.current = event.key === 'ArrowUp' ? 'End' : 'Home';
      onOpenChange(true);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
    }
  }, [open, onOpenChange, closeAndRestoreFocus]);

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
    } else if (event.key === 'Tab') {
      onOpenChange(false);
    } else {
      const next = menuIndexForKey(items, event.key, activeIndex);
      if (next === undefined) return;
      event.preventDefault();
      if (next >= 0) {
        setActiveIndex(next);
        itemRefs.current[next]?.focus();
      }
    }
  }

  function focusTrigger() {
    const trigger = triggerRef.current;
    if (trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
  }

  function getItemProps(index: number) {
    const item = items[index];
    return {
      ref: (node: HTMLButtonElement | null) => { itemRefs.current[index] = node; },
      disabled: item.disabled,
      tabIndex: !item.disabled && index === activeIndex ? 0 : -1,
      onFocus: () => { if (!item.disabled) setActiveIndex(index); },
      onClick: () => {
        if (item.disabled) return;
        // Give a dialog opened by onSelect the trigger as its return target.
        focusTrigger();
        onOpenChange(false);
        item.onSelect();
        requestAnimationFrame(() => {
          const active = document.activeElement;
          if (!active || active === document.body || !active.isConnected) focusTrigger();
        });
      },
    };
  }

  return {
    toggle,
    triggerRef,
    triggerProps: {
      ref: setTriggerNode,
      'aria-haspopup': 'menu' as const,
      'aria-expanded': open,
      'aria-controls': open ? menuId : undefined,
      onClick: (event: MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation();
        toggle();
      },
      onKeyDown: handleTriggerKeyDown,
    },
    menuProps: { id: menuId, ref: menuRef, onKeyDown: handleMenuKeyDown },
    getItemProps,
  };
}
