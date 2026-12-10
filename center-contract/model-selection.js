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
