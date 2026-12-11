import { Check } from 'lucide-react';
import {
  cloneElement,
  isValidElement,
  useCallback,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { getViewportSafeBounds } from './Overlay';
import { usePopoverMenu } from './usePopoverMenu';

export interface PopoverMenuItem {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface PopoverMenuTriggerRenderProps {
  open: boolean;
  toggle: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  triggerProps: {
    ref: (node: HTMLButtonElement | null) => void;
    'aria-haspopup': 'menu';
    'aria-expanded': boolean;
    'aria-controls': string | undefined;
    onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
    onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  };
}

export interface PopoverMenuProps {
  trigger: ReactElement | ((props: PopoverMenuTriggerRenderProps) => ReactNode);
  items: readonly PopoverMenuItem[];
  align?: 'start' | 'end';
  side?: 'top' | 'bottom';
  ariaLabel: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  menuClassName?: string;
}

const VIEWPORT_MARGIN = 8;
const MENU_OFFSET = 6;

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else {
    ref.current = value;
  }
}

export function PopoverMenu({
  trigger,
  items,
  align = 'end',
  side = 'bottom',
  ariaLabel,
  open: controlledOpen,
  onOpenChange,
  className = '',
  menuClassName = '',
}: PopoverMenuProps) {
  const isControlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = isControlled ? controlledOpen : uncontrolledOpen;

  const [menuStyle, setMenuStyle] = useState<CSSProperties>({ visibility: 'hidden' });

  const setOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) {
        setUncontrolledOpen(next);
      }
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );

  const positionMenu = useCallback((triggerEl: HTMLElement, menuEl: HTMLElement) => {
    const triggerRect = triggerEl.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const bounds = getViewportSafeBounds(VIEWPORT_MARGIN);

    const spaceBelow = vh - bounds.bottom - triggerRect.bottom;
    const spaceAbove = triggerRect.top - bounds.top;

    let resolvedSide: 'top' | 'bottom' = side;
    if (side === 'bottom' && menuRect.height + MENU_OFFSET > spaceBelow && spaceAbove > spaceBelow) {
      resolvedSide = 'top';
    } else if (side === 'top' && menuRect.height + MENU_OFFSET > spaceAbove && spaceBelow > spaceAbove) {
      resolvedSide = 'bottom';
    }

    const maxHeight = Math.max(
      120,
      Math.min(
        360,
        bounds.height - MENU_OFFSET,
        Math.max(120, (resolvedSide === 'bottom' ? spaceBelow : spaceAbove) - MENU_OFFSET),
      ),
    );
    const renderedHeight = Math.min(menuRect.height, maxHeight);

    const rawTop =
      resolvedSide === 'bottom'
        ? triggerRect.bottom + MENU_OFFSET
        : triggerRect.top - MENU_OFFSET - renderedHeight;
    const maxTop = Math.max(bounds.top, vh - bounds.bottom - renderedHeight);
    const clampedTop = Math.min(Math.max(bounds.top, rawTop), maxTop);

    const rawLeft =
      align === 'end'
        ? triggerRect.right - menuRect.width
        : triggerRect.left;
    const maxLeft = Math.max(bounds.left, vw - bounds.right - menuRect.width);
    const clampedLeft = Math.min(Math.max(bounds.left, rawLeft), maxLeft);

    const originY = resolvedSide === 'bottom' ? 'top' : 'bottom';
    const originX = align === 'end' ? 'right' : 'left';

    setMenuStyle({
      position: 'fixed',
      top: `${Math.round(clampedTop)}px`,
      left: `${Math.round(clampedLeft)}px`,
      maxHeight: `${Math.round(maxHeight)}px`,
      transformOrigin: `${originY} ${originX}`,
      visibility: 'visible',
    });
  }, [align, side]);

  const { toggle, triggerRef, triggerProps, menuProps, getItemProps } = usePopoverMenu({
    open, onOpenChange: setOpen, items, positionMenu,
  });

  let triggerNode: ReactNode = null;
  if (typeof trigger === 'function') {
    triggerNode = trigger({ open, toggle, triggerRef, triggerProps });
  } else if (isValidElement(trigger)) {
    const existingProps = trigger.props as {
      ref?: Ref<HTMLButtonElement>;
      onClick?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
      onKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
    };
    const existingRef = existingProps.ref;
    triggerNode = cloneElement(trigger as ReactElement<Record<string, unknown>>, {
      ...triggerProps,
      ref: (node: HTMLButtonElement | null) => {
        triggerProps.ref(node);
        assignRef(existingRef, node);
      },
      onClick: (event: ReactMouseEvent<HTMLButtonElement>) => {
        existingProps.onClick?.(event);
        if (!event.defaultPrevented) {
          toggle();
        }
      },
      onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
        existingProps.onKeyDown?.(event);
        if (!event.defaultPrevented) {
          triggerProps.onKeyDown(event);
        }
      },
    });
  }

  const portalTarget = typeof document !== 'undefined' ? document.body : null;
  const menuCls = ['ui-popover-menu', menuClassName].filter(Boolean).join(' ');

  return (
    <span className={['ui-popover-anchor', className].filter(Boolean).join(' ')}>
      {triggerNode}
      {open && portalTarget
        ? createPortal(
            <div
              {...menuProps}
              role="menu"
              aria-label={ariaLabel}
              tabIndex={-1}
              data-ui-dialog="open"
              data-floating-ui="true"
              className={menuCls}
              style={menuStyle}
            >
              {items.map((item, index) => (
                <div key={item.key} role="none" className="ui-popover-menu-entry">
                  {item.separatorBefore && index > 0 ? (
                    <div role="separator" className="ui-popover-menu-sep" />
                  ) : null}
                  <button
                    {...getItemProps(index)}
                    type="button"
                    role={item.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
                    aria-checked={item.checked !== undefined ? item.checked : undefined}
                    className={[
                      'ui-popover-menu-item',
                      item.danger ? 'is-danger' : '',
                      item.checked ? 'is-checked' : '',
                    ].filter(Boolean).join(' ')}
                  >
                    {item.icon ? (
                      <span className="ui-popover-menu-icon" aria-hidden="true">
                        {item.icon}
                      </span>
                    ) : null}
                    <span className="ui-popover-menu-label">{item.label}</span>
                    {item.shortcut ? (
                      <span className="ui-popover-menu-shortcut tabular-nums" aria-hidden="true">
                        {item.shortcut}
                      </span>
                    ) : null}
                    {item.checked ? (
                      <span className="ui-popover-menu-check" aria-hidden="true">
                        <Check aria-hidden="true" />
                      </span>
                    ) : null}
                  </button>
                </div>
              ))}
            </div>,
            portalTarget,
          )
        : null}
    </span>
  );
}
