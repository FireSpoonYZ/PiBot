import type { Model, ModelSelection, ThinkingLevel } from './index.js';

export const PERSISTENT_REASONING_MODEL_ID: 'gpt-6.3-astra';
type ReasoningModel = Pick<Model, 'id' | 'reasoning' | 'api'>;

export function applyBotModelOverridePatch(
  current: Readonly<ModelSelection>,
  patch: Readonly<ModelSelection>,
): ModelSelection;

export function stripLegacyAudioInput(input: readonly string[]): string[];
export function stripLegacyAudioInput<T>(input: T): T;

export function supportsPersistentReasoning(model: ReasoningModel, providerApi?: string): boolean;
export function appendPersistentReasoningLevel(
  levels: ThinkingLevel[], model: ReasoningModel, providerApi?: string,
): ThinkingLevel[];
