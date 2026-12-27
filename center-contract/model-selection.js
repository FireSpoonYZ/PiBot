export const PERSISTENT_REASONING_MODEL_ID = 'gpt-6.3-astra';

// A null in an edit means inherit; an untouched null in stored overrides means explicitly unset.
export function applyBotModelOverridePatch(current, patch) {
  const next = { ...current };
  for (const key of ['modelRef', 'thinkingLevel', 'codemode', 'codemodeOnly']) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (value === null) delete next[key];
    else if (value !== undefined) next[key] = value;
  }
  return next;
}

// Drop legacy 'audio' modality only when 'text' is also present; leave other invalid shapes untouched for validators.
export function stripLegacyAudioInput(input) {
  if (!Array.isArray(input) || !input.includes('text') || !input.includes('audio')) return input;
  return input.filter((kind) => kind !== 'audio');
}

export function supportsPersistentReasoning(model, providerApi) {
  const api = model.api || providerApi;
  return model.id === PERSISTENT_REASONING_MODEL_ID && model.reasoning === true &&
    (api === 'openai-responses' || api === 'openai-codex-responses');
}

// Persistent is a Responses mode, not a fixed effort in the Pi SDK.
export function appendPersistentReasoningLevel(levels, model, providerApi) {
  return supportsPersistentReasoning(model, providerApi) ? [...levels, 'persistent'] : levels;
}
