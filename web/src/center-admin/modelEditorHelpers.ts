import { VISIBLE_THINKING_LEVELS, type VisibleThinkingLevel } from '../bot-settings/thinkingLevels.ts';

export type RememberedThinkingValues = Partial<Record<VisibleThinkingLevel, string>>;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isExtended(level: VisibleThinkingLevel) {
  return level === 'xhigh' || level === 'max';
}

export function parseModelExtraThinkingState(extraJson: string) {
  let extra: unknown;
  try {
    extra = JSON.parse(extraJson.trim() || '{}');
  } catch {
    return { valid: false } as const;
  }
  if (!isObject(extra)) return { valid: false } as const;
  const map = extra.thinkingLevelMap === undefined ? {} : extra.thinkingLevelMap;
  if (!isObject(map) || Object.entries(map).some(([level, value]) =>
    (level !== 'minimal' && !VISIBLE_THINKING_LEVELS.some(l => l === level)) ||
    (value !== null && (typeof value !== 'string' || !value.trim()))
  )) return { valid: false } as const;

  const checked = Object.fromEntries(VISIBLE_THINKING_LEVELS.map(level => [
    level, map[level] !== null && (!isExtended(level) || map[level] !== undefined),
  ]));
  const hasReasoningLevel = VISIBLE_THINKING_LEVELS.some(level => level !== 'off' && checked[level]);
  return { valid: true, extra, map, checked, hasReasoningLevel } as const;
}

export function toggleThinkingLevelInExtraJson(
  extraJson: string,
  level: VisibleThinkingLevel,
  nextChecked: boolean,
  remembered: RememberedThinkingValues,
) {
  const state = parseModelExtraThinkingState(extraJson);
  if (!state.valid) return null;
  const { extra, map } = state;
  const previous = map[level];
  const nextRemembered = { ...remembered };
  if (!nextChecked) {
    if (typeof previous === 'string') nextRemembered[level] = previous;
    else delete nextRemembered[level];
    if (isExtended(level)) delete map[level];
    else map[level] = null;
  } else if (remembered[level] || isExtended(level)) {
    map[level] = remembered[level] ?? level;
  } else {
    // Restore the SDK default: the wire value for off depends on the protocol.
    delete map[level];
  }
  if (Object.keys(map).length) extra.thinkingLevelMap = map;
  else delete extra.thinkingLevelMap;
  return { extraJson: JSON.stringify(extra, null, 2), remembered: nextRemembered };
}

export function normalizeModelInputForSave(input: readonly string[]): string[] {
  return input.includes('image') ? ['text', 'image'] : ['text'];
}
