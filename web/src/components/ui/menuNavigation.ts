// undefined means leave the key alone; -1 means navigation was requested but no item is enabled.
export function menuIndexForKey(
  items: readonly { disabled?: boolean }[],
  key: string,
  currentIndex = 0,
): number | undefined {
  let index = currentIndex;
  let step = 1;
  switch (key) {
    case 'Home':
      index = -1;
      break;
    case 'End':
      index = items.length;
      step = -1;
      break;
    case 'ArrowUp':
      step = -1;
      break;
    case 'ArrowDown':
      break;
    default:
      return undefined;
  }
  for (let visited = 0; visited < items.length; visited += 1) {
    index = (index + step + items.length) % items.length;
    if (!items[index].disabled) return index;
  }
  return -1;
}
