import { invoke } from '@tauri-apps/api/core';
import type {
  DesktopPetDropAction,
  DesktopPetKdeRuleAction,
  DesktopPetKdeRuleStatus,
  DesktopPetWindowAction,
  DesktopPetWindowState,
  PetDockSide,
  PetPanelSide,
  PetScreen,
  PetWindowLayoutRequest,
} from './protocol';
import { PET_LAYOUT_CONSTANTS } from './composerLayout.ts';
import { placePetPanels } from './screenPlacement.ts';

export interface ComputedPetPlacement {
  dockSide: PetDockSide;
  panelSide: PetPanelSide;
  composerAbove: boolean;
}

let layoutQueue: Promise<unknown> = Promise.resolve();

// Native capabilities are fixed for the lifetime of this WebView. PetApp reads status before layout.
let reserveComposerWidth = false;
let compositorPositioned = false;
let prePlacementListener: ((placement: ComputedPetPlacement) => void) | null = null;

export function onPetPrePlacement(
  listener: ((placement: ComputedPetPlacement) => void) | null,
): () => void {
  prePlacementListener = listener;
  return () => {
    if (prePlacementListener === listener) {
      prePlacementListener = null;
    }
  };
}

export function petSurfaceWidth(contentWidth: number): number {
  return reserveComposerWidth
    ? Math.max(contentWidth, PET_LAYOUT_CONSTANTS.COMPOSER_PILL_WIDTH + 2 * PET_LAYOUT_CONSTANTS.STAGE_PAD)
    : contentWidth;
}

export function petWindow(
  action: DesktopPetWindowAction,
  expanded?: boolean,
  layout?: PetWindowLayoutRequest,
): Promise<DesktopPetWindowState> {
  if (action !== 'set-layout' || !layout) {
    const control = () => invoke<DesktopPetWindowState>('desktop_pet', { action, expanded, layout });
    if (action === 'status') return control().then(state => {
      reserveComposerWidth = state.reserveComposerWidth === true;
      compositorPositioned = state.compositorPositioned === true;
      return state;
    });
    return action === 'reveal' ? layoutQueue.then(control, control) : control();
  }
  // Keep the screen measurement and its resize ordered with subsequent opens/closes.
  const apply = async () => {
    const expandedSize = layout.width > PET_LAYOUT_CONSTANTS.COLLAPSED_W || layout.height > PET_LAYOUT_CONSTANTS.COLLAPSED_H;
    const surface = { ...layout, width: petSurfaceWidth(layout.width) };
    const screen = reserveComposerWidth || expandedSize
      ? await invoke<PetScreen | null>('desktop_pet_screen').catch(() => null)
      : null;
    // On Windows, close discards the previous wide panel's alignment so the next open re-centers.
    // On compositor-positioned niri, preserve horizontal dockSide across open/close to avoid X moves.
    const placementScreen = screen && reserveComposerWidth && !expandedSize
      ? {
          ...screen,
          dockSide: compositorPositioned ? screen.dockSide : undefined,
          panelSide: undefined,
        }
      : screen;
    const placement = placementScreen ? await placePetPanels(placementScreen, surface) : undefined;
    if (placement && prePlacementListener) {
      prePlacementListener(placement);
    }
    return invoke<DesktopPetWindowState>('desktop_pet', {
      action, expanded: reserveComposerWidth ? expandedSize : undefined, layout: { ...surface, placement },
    });
  };
  const result = layoutQueue.then(apply, apply);
  layoutQueue = result;
  return result;
}

export function petSetDropAction(
  action: DesktopPetDropAction,
): Promise<DesktopPetWindowState> {
  return invoke<DesktopPetWindowState>('desktop_pet_set_drop_action', { action });
}

export function petKdeRule(
  action: DesktopPetKdeRuleAction,
): Promise<DesktopPetKdeRuleStatus> {
  return invoke<DesktopPetKdeRuleStatus>('desktop_pet_kde_rule', { action });
}
