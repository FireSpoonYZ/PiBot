import { computePosition, flip, offset, type Placement, type Platform } from '@floating-ui/core';
import type { PetDockSide, PetPanelSide, PetScreen, PetWindowLayoutRequest } from './protocol.ts';

// The WebView is only as big as the pet. Use monitor-local logical pixels, never its DOM viewport.
export async function placePetPanels(screen: PetScreen, layout: PetWindowLayoutRequest) {
  const bounds = { x: 0, y: 0, width: screen.width, height: screen.height };
  const dock = screen.dock;
  const width = Math.min(layout.width, bounds.width);
  const height = Math.min(layout.height, bounds.height);
  const composerHeight = Math.min(layout.composerHeight ?? 0, Math.max(0, height - dock.height));
  const platform: Platform = {
    getElementRects: ({ reference, floating }) => ({ reference, floating }),
    getClippingRect: () => bounds,
    getDimensions: (rect) => rect,
  };

  // Keep the input below the avatar if it fits, independently of a reply on the opposite side.
  const composerAbove = composerHeight > 0 && (await computePosition(dock,
    { x: 0, y: 0, width, height: composerHeight }, {
      platform, placement: 'bottom', middleware: [flip({ crossAxis: false })],
    })).placement === 'top';
  const anchor = { ...dock, y: dock.y - (composerAbove ? composerHeight : 0), height: dock.height + composerHeight };
  const side = screen.panelSide ?? 'top';
  const opposite = side === 'top' ? 'bottom' : 'top';
  const alignment = screen.dockSide === 'left' ? '-start' : screen.dockSide === 'right' ? '-end' : '';
  const alignments = Array.from(new Set<'' | '-start' | '-end'>([alignment, '', '-start', '-end']));
  const preferred: Placement = `${side}${alignment}`;
  const candidates: Placement[] = [
    ...alignments.map((a): Placement => `${side}${a}`),
    ...alignments.map((a): Placement => `${opposite}${a}`),
  ];
  const result = await computePosition(anchor, { x: 0, y: 0, width, height }, {
    platform, placement: preferred,
    // The native window contains the anchor too; its near edge overlaps the whole dock.
    middleware: [offset(-anchor.height), flip({ fallbackPlacements: candidates.filter(p => p !== preferred) })],
  });
  const panelSide: PetPanelSide = result.placement.startsWith('top') ? 'top' : 'bottom';
  const align = result.placement.split('-')[1];
  const dockSide: PetDockSide = align === 'start' ? 'left' : align === 'end' ? 'right' : 'center';
  return { dockSide, panelSide, composerAbove };
}
