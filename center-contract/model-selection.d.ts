import type { ModelSelection } from './index.js';

export function applyBotModelOverridePatch(
  current: Readonly<ModelSelection>,
  patch: Readonly<ModelSelection>,
): ModelSelection;

export function stripLegacyAudioInput(input: readonly string[]): string[];
export function stripLegacyAudioInput<T>(input: T): T;
