// Signature 3-segment tactile sliding-thumb selector ('off' | 'file' | 'hindsight').
// Shared across Center Global Memory config and Per-Bot independent Memory config.
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Ban, Database, FileText } from 'lucide-react';
import { useText } from '../ui';
import { formatMemoryModeLabel } from './memoryHelpers';
import type { MemoryMode } from './types';
import './memory-ui.css';

const MEMORY_MODES: readonly MemoryMode[] = ['off', 'file', 'hindsight'] as const;

export interface MemorySegmentedControlProps {
  value: MemoryMode;
  onChange: (mode: MemoryMode) => void;
  inherited?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  idPrefix?: string;
  compact?: boolean;
}

function renderModeIcon(mode: MemoryMode) {
  switch (mode) {
    case 'off':
      return <Ban size={15} className="mem-seg-icon" aria-hidden="true" />;
    case 'file':
      return <FileText size={15} className="mem-seg-icon" aria-hidden="true" />;
    case 'hindsight':
      return <Database size={15} className="mem-seg-icon" aria-hidden="true" />;
  }
}

export function MemorySegmentedControl({
  value,
  onChange,
  inherited = false,
  disabled = false,
  ariaLabel,
  idPrefix,
  compact = false,
}: MemorySegmentedControlProps) {
  const t = useText();
  const autoId = useId();
  const prefix = idPrefix ?? autoId;
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const rafRef = useRef<number | null>(null);
  const [instant, setInstant] = useState(false);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  const activeIndex = Math.max(0, MEMORY_MODES.indexOf(value));

  const triggerSelect = (nextMode: MemoryMode, fromKeyboard: boolean) => {
    if (disabled) return;
    if (nextMode === value && !inherited) return;

    if (fromKeyboard) {
      setInstant(true);
      if (typeof window !== 'undefined') {
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
        }
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null;
          setInstant(false);
        });
      }
    } else if (instant) {
      setInstant(false);
    }

    onChange(nextMode);
  };

  const handleKeyDown = (idx: number, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIdx = (idx + 1) % MEMORY_MODES.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIdx = (idx - 1 + MEMORY_MODES.length) % MEMORY_MODES.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = MEMORY_MODES.length - 1;
    }

    if (nextIdx >= 0) {
      event.preventDefault();
      buttonRefs.current[nextIdx]?.focus();
      triggerSelect(MEMORY_MODES[nextIdx], true);
    }
  };

  const groupClass = [
    'mem-seg',
    inherited ? 'is-inherited' : '',
    compact ? 'is-compact' : '',
    disabled ? 'is-disabled' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className="mem-seg-wrap">
      <div
        id={`${prefix}-group`}
        className={groupClass}
        role="radiogroup"
        aria-label={ariaLabel}
        aria-disabled={disabled || undefined}
      >
        <div
          className={`mem-seg-divider is-d1${activeIndex === 2 ? ' is-visible' : ''}`}
          aria-hidden="true"
        />
        <div
          className={`mem-seg-divider is-d2${activeIndex === 0 ? ' is-visible' : ''}`}
          aria-hidden="true"
        />
        <div
          className={`mem-seg-thumb${instant ? ' is-instant' : ''}`}
          style={{ transform: `translate3d(${activeIndex * 100}%, 0, 0)` }}
          aria-hidden="true"
        />

        {MEMORY_MODES.map((mode, idx) => {
          const isSelected = idx === activeIndex;
          const label = formatMemoryModeLabel(mode, t);
          return (
            <button
              key={mode}
              id={`${prefix}-${mode}`}
              ref={el => {
                buttonRefs.current[idx] = el;
              }}
              type="button"
              role="radio"
              data-mode={mode}
              aria-checked={isSelected}
              tabIndex={disabled ? -1 : isSelected ? 0 : -1}
              disabled={disabled}
              className={`mem-seg-btn${isSelected ? ' is-active' : ''}`}
              onClick={() => triggerSelect(mode, false)}
              onKeyDown={event => handleKeyDown(idx, event)}
            >
              <span className="mem-seg-btn-inner">
                {renderModeIcon(mode)}
                <span className="mem-seg-label">{label}</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
