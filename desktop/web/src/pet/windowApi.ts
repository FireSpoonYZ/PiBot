import { invoke } from '@tauri-apps/api/core';
import type {
  DesktopPetDropAction,
  DesktopPetKdeRuleAction,
  DesktopPetKdeRuleStatus,
  DesktopPetWindowAction,
  DesktopPetWindowState,
  PetScreen,
  PetWindowLayoutRequest,
} from './protocol';
import { PET_LAYOUT_CONSTANTS } from './composerLayout.ts';
import { placePetPanels } from './screenPlacement.ts';

let layoutQueue: Promise<unknown> = Promise.resolve();

// Native capabilities are fixed for the lifetime of this WebView. PetApp reads status before layout.
let reserveComposerWidth = false;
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
      return state;
    });
    return action === 'reveal' ? layoutQueue.then(control, control) : control();
  }
  // Keep the screen measurement and its resize ordered with subsequent opens/closes.
  const apply = async () => {
    const expandedSize = layout.width > PET_LAYOUT_CONSTANTS.COLLAPSED_W || layout.height > PET_LAYOUT_CONSTANTS.COLLAPSED_H;
    const surface = { ...layout, width: petSurfaceWidth(layout.width) };
    const screen = reserveComposerWidth || expandedSize ? await invoke<PetScreen | null>('desktop_pet_screen') : null;
    // On close, discard the previous wide panel's alignment. Use the same placement as a fresh open.
    const placementScreen = screen && reserveComposerWidth && !expandedSize
      ? { ...screen, dockSide: undefined, panelSide: undefined } : screen;
    const placement = placementScreen ? await placePetPanels(placementScreen, surface) : undefined;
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
