export interface SelectOptionLike<V extends string = string> {
  value: V;
  disabled?: boolean;
}

export interface SelectActiveTarget<V extends string = string> {
  readonly value: V | null;
  readonly index: number;
}

export const EMPTY_ACTIVE_TARGET: SelectActiveTarget<never> = {
  value: null,
  index: -1,
};

/**
 * Reconciles the highlighted option while the listbox is open:
 * - Preserves the active option by value across identical refreshes, inserts, deletes, and reorders.
 * - Falls back to the nearest enabled option when the active option is removed or disabled.
 * - Initializes to the selected (or first enabled) option when no prior active option existed.
 */
export function resolveActiveIndex<V extends string>(
  options: readonly SelectOptionLike<V>[],
  selectedIndex: number,
  current: SelectActiveTarget<V>,
): number {
  const count = options.length;
  if (count === 0) return -1;

  let anchor = current.index;

  if (current.value !== null) {
    if (current.index >= 0 && current.index < count && options[current.index].value === current.value) {
      if (!options[current.index].disabled) return current.index;
      anchor = current.index;
    } else {
      const byValue = options.findIndex(opt => opt.value === current.value);
      if (byValue >= 0) {
        if (!options[byValue].disabled) return byValue;
        anchor = byValue;
      }
    }
  }

  if (anchor < 0) {
    if (selectedIndex >= 0 && selectedIndex < count && !options[selectedIndex]?.disabled) {
      return selectedIndex;
    }
    return options.findIndex(opt => !opt.disabled);
  }

  const clamped = Math.min(anchor, count - 1);
  for (let i = clamped; i < count; i += 1) {
    if (!options[i].disabled) return i;
  }
  for (let i = clamped - 1; i >= 0; i -= 1) {
    if (!options[i].disabled) return i;
  }
  return -1;
}
