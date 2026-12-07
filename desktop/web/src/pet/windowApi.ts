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
let fixedSurface = false;

type PlacementListener = (placement: ComputedPetPlacement, screen: PetScreen, width: number) => void;
let prePlacementListener: PlacementListener | null = null;

export function onPetPrePlacement(listener: PlacementListener | null): () => void {
  prePlacementListener = listener;
  return () => {
    if (prePlacementListener === listener) {
      prePlacementListener = null;
    }
  };
}

export function petWindow(
  action: DesktopPetWindowAction,
  expanded?: boolean,
  layout?: PetWindowLayoutRequest,
): Promise<DesktopPetWindowState> {
  if (action !== 'set-layout' || !layout) {
    const control = () => invoke<DesktopPetWindowState>('desktop_pet', { action, expanded, layout });
    if (action === 'status') return control().then(state => {
      fixedSurface = state.fixedSurface === true;
      return state;
    });
    return action === 'reveal' ? layoutQueue.then(control, control) : control();
  }
  // Keep the screen measurement and its resize ordered with subsequent opens/closes.
  const apply = async () => {
    const expandedSize = layout.width > PET_LAYOUT_CONSTANTS.COLLAPSED_W || layout.height > PET_LAYOUT_CONSTANTS.COLLAPSED_H;
    const screen = fixedSurface || expandedSize
      ? await invoke<PetScreen | null>('desktop_pet_screen').catch(() => null)
      : null;
    const placement = screen ? await placePetPanels(screen, layout) : undefined;
    if (screen && placement) prePlacementListener?.(placement, screen, layout.width);
    return invoke<DesktopPetWindowState>('desktop_pet', {
      action, expanded: fixedSurface ? expandedSize : undefined, layout: { ...layout, placement },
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
