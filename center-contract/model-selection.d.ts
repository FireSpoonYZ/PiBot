import type { ModelSelection } from './index.js';

export function applyBotModelOverridePatch(
  current: Readonly<ModelSelection>,
  patch: Readonly<ModelSelection>,
): ModelSelection;
