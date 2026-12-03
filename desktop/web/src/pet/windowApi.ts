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
import { PET_LAYOUT_CONSTANTS } from './composerLayout';
import { placePetPanels } from './screenPlacement';

let layoutQueue: Promise<unknown> = Promise.resolve();

export function petWindow(
  action: DesktopPetWindowAction,
  expanded?: boolean,
  layout?: PetWindowLayoutRequest,
): Promise<DesktopPetWindowState> {
  if (action !== 'set-layout' || !layout) {
    return invoke<DesktopPetWindowState>('desktop_pet', { action, expanded, layout });
  }
  // Keep the screen measurement and its resize ordered with subsequent opens/closes.
  const apply = async () => {
    const expandedSize = layout.width > PET_LAYOUT_CONSTANTS.COLLAPSED_W || layout.height > PET_LAYOUT_CONSTANTS.COLLAPSED_H;
    const screen = expandedSize ? await invoke<PetScreen | null>('desktop_pet_screen') : null;
    const placement = screen ? await placePetPanels(screen, layout) : undefined;
    return invoke<DesktopPetWindowState>('desktop_pet', { action, layout: { ...layout, placement } });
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
