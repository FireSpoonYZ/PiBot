// 共享思考强度规则：与固定 Pi SDK 的 getSupportedThinkingLevels / clampThinkingLevel 对齐，
// 统一各页面的可选档位、标签、实际生效值、偏好保留与跟随全局状态；任何界面永不展示 minimal。
import type { ThinkingLevel } from '../../../center-contract/index.js';

export type VisibleThinkingLevel = Exclude<ThinkingLevel, 'minimal'>;
type TranslateFn = (zh: string, en: string) => string;

/** Bot 级控件中表示「跟随全局」的哨兵值。 */
export const INHERIT_THINKING_LEVEL = '__inherit' as const;

/** Center 全局设置中表示「默认（由 SDK/模型决定）」的哨兵值。 */
export const GLOBAL_DEFAULT_THINKING_LEVEL = '' as const;

export type BotThinkingChoiceValue = typeof INHERIT_THINKING_LEVEL | VisibleThinkingLevel;
export type GlobalThinkingChoiceValue = typeof GLOBAL_DEFAULT_THINKING_LEVEL | VisibleThinkingLevel;

/** 与固定 Pi SDK `@earendil-works/pi-ai` 中 `EXTENDED_THINKING_LEVELS` 保持完全一致。 */
const SDK_THINKING_LEVEL_ORDER: readonly Exclude<ThinkingLevel, 'persistent'>[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

/** 全部思考档位顺序：固定 Pi SDK 档位后接独立 persistent 档位。 */
const THINKING_LEVEL_ORDER: readonly ThinkingLevel[] = [
  ...SDK_THINKING_LEVEL_ORDER,
  'persistent',
] as const;

/** 界面允许在模型映射编辑器中配置的固定档位顺序（过滤掉 minimal，不含独立 persistent）。 */
export const VISIBLE_THINKING_LEVELS = [
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly VisibleThinkingLevel[];

const THINKING_LEVEL_SET: ReadonlySet<string> = new Set<string>(THINKING_LEVEL_ORDER);
const VISIBLE_THINKING_LEVEL_SET: ReadonlySet<string> = new Set<string>(VISIBLE_THINKING_LEVELS);

interface ThinkingCapabilityModel {
  reasoning?: boolean;
  supportedThinkingLevels?: readonly string[];
}

interface ModelThinkingCapabilities {
  capabilitiesKnown: boolean;
  supportsReasoning: boolean;
  supportedLevels: readonly ThinkingLevel[];
  visibleLevels: readonly VisibleThinkingLevel[];
  isSingleFixed: boolean;
  fixedLevel: VisibleThinkingLevel | null;
}

export interface ThinkingLevelOption {
  value: VisibleThinkingLevel;
  label: string;
}

export interface FollowGlobalThinkingInfo {
  value: typeof INHERIT_THINKING_LEVEL;
  label: string;
  valueLabel: string;
  detailLabel: string | null;
}

interface BotThinkingLevelInput {
  scope: 'bot';
  model?: ThinkingCapabilityModel | null;
  preference?: string | null;
  globalPreference?: string | null;
  t: TranslateFn;
}

interface GlobalThinkingLevelInput {
  scope: 'global';
  model?: ThinkingCapabilityModel | null;
  preference?: string | null;
  t: TranslateFn;
}

export interface ThinkingLevelStateBase {
  visible: boolean;
  readOnly: boolean;
  fixedLabel: string | null;
  effectiveLevel: VisibleThinkingLevel | null;
  summaryLabel: string;
  options: readonly ThinkingLevelOption[];
  adaptationNotice: string | null;
  readOnlyNotice: string | null;
  notice: string | null;
}

export interface BotThinkingLevelState extends ThinkingLevelStateBase {
  isFollowingGlobal: boolean;
  effectiveLabel: string | null;
  followGlobal: FollowGlobalThinkingInfo;
  storedChoiceValue: BotThinkingChoiceValue | undefined;
  activeChoiceValue: BotThinkingChoiceValue | undefined;
}

export interface GlobalThinkingLevelState extends ThinkingLevelStateBase {
  defaultOption: { value: typeof GLOBAL_DEFAULT_THINKING_LEVEL; label: string };
  storedChoiceValue: GlobalThinkingChoiceValue | undefined;
  activeChoiceValue: GlobalThinkingChoiceValue | undefined;
}

interface EffectiveResolution {
  visibleEffectiveLevel: VisibleThinkingLevel | null;
  adapted: boolean;
  isEffectiveHiddenMinimal: boolean;
}

function normalizeThinkingLevelValue(value: unknown): ThinkingLevel | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || !THINKING_LEVEL_SET.has(trimmed)) return null;
  return trimmed as ThinkingLevel;
}

function isVisibleThinkingLevel(value: unknown): value is VisibleThinkingLevel {
  return typeof value === 'string' && (VISIBLE_THINKING_LEVEL_SET.has(value) || value === 'persistent');
}

/** 统一界面标签；仅接收可见档位，绝不输出 minimal / 极低 / 极简。 */
export function thinkingLevelLabel(level: VisibleThinkingLevel, t: TranslateFn): string {
  switch (level) {
    case 'off': return t('关闭', 'Off');
    case 'low': return t('低', 'Low');
    case 'medium': return t('中', 'Medium');
    case 'high': return t('高', 'High');
    case 'xhigh': return t('很高', 'X-High');
    case 'max': return t('最高', 'Max');
    case 'persistent': return t('持续', 'Persistent');
    default: return '';
  }
}

/**
 * 与固定 Pi SDK `@earendil-works/pi-ai` `clampThinkingLevel` 对齐：
 * 命中即原样返回；未支持的 `persistent` 按 `max` 降到最高受支持固定档；
 * 固定档仅在 SDK 固定档范围内先升后降回退，不会自动升级到 `persistent`。
 */
function clampThinkingLevelToSupported(
  supportedLevels: readonly ThinkingLevel[],
  requested: ThinkingLevel,
): ThinkingLevel {
  if (supportedLevels.includes(requested)) return requested;
  const requestedIndex = SDK_THINKING_LEVEL_ORDER.indexOf(requested === 'persistent' ? 'max' : requested);
  if (requestedIndex === -1) return supportedLevels[0] ?? 'off';
  for (let i = requestedIndex; i < SDK_THINKING_LEVEL_ORDER.length; i += 1) {
    const candidate = SDK_THINKING_LEVEL_ORDER[i];
    if (candidate && supportedLevels.includes(candidate)) return candidate;
  }
  for (let i = requestedIndex - 1; i >= 0; i -= 1) {
    const candidate = SDK_THINKING_LEVEL_ORDER[i];
    if (candidate && supportedLevels.includes(candidate)) return candidate;
  }
  return supportedLevels[0] ?? 'off';
}

function getModelThinkingCapabilities(
  model?: ThinkingCapabilityModel | null,
): ModelThinkingCapabilities {
  if (!model || model.reasoning === false) {
    return {
      capabilitiesKnown: Boolean(model && Array.isArray(model.supportedThinkingLevels)),
      supportsReasoning: false,
      supportedLevels: model ? ['off'] : [],
      visibleLevels: [],
      isSingleFixed: false,
      fixedLevel: null,
    };
  }

  if (Array.isArray(model.supportedThinkingLevels)) {
    const allowed = new Set<ThinkingLevel>();
    for (const raw of model.supportedThinkingLevels) {
      const normalized = normalizeThinkingLevelValue(raw);
      if (normalized) allowed.add(normalized);
    }
    const supportedLevels = THINKING_LEVEL_ORDER.filter(level => allowed.has(level));
    const hasReasoningTier = supportedLevels.some(level => level !== 'off');
    const visibleLevels = supportedLevels.filter(isVisibleThinkingLevel);
    if (!hasReasoningTier || visibleLevels.length === 0) {
      return {
        capabilitiesKnown: true,
        supportsReasoning: false,
        supportedLevels,
        visibleLevels: [],
        isSingleFixed: false,
        fixedLevel: null,
      };
    }
    const isSingleFixed = supportedLevels.length === 1 && visibleLevels.length === 1;
    return {
      capabilitiesKnown: true,
      supportsReasoning: true,
      supportedLevels,
      visibleLevels,
      isSingleFixed,
      fixedLevel: isSingleFixed ? visibleLevels[0] : null,
    };
  }

  // 旧 Center 未下发 supportedThinkingLevels：按 reasoning 标记兼容回退，隐藏 minimal，保留 xhigh/max 可选性，不伪造 persistent。
  return {
    capabilitiesKnown: false,
    supportsReasoning: true,
    supportedLevels: SDK_THINKING_LEVEL_ORDER,
    visibleLevels: VISIBLE_THINKING_LEVELS,
    isSingleFixed: false,
    fixedLevel: null,
  };
}

function resolveEffective(
  requested: ThinkingLevel | null,
  caps: ModelThinkingCapabilities,
): EffectiveResolution {
  if (!caps.supportsReasoning) {
    return { visibleEffectiveLevel: null, adapted: false, isEffectiveHiddenMinimal: false };
  }

  if (requested === null) {
    return {
      visibleEffectiveLevel: caps.isSingleFixed ? caps.fixedLevel : null,
      adapted: false,
      isEffectiveHiddenMinimal: false,
    };
  }

  if (caps.capabilitiesKnown) {
    const clamped = clampThinkingLevelToSupported(caps.supportedLevels, requested);
    return {
      visibleEffectiveLevel: isVisibleThinkingLevel(clamped) ? clamped : null,
      adapted: clamped !== requested,
      isEffectiveHiddenMinimal: clamped === 'minimal',
    };
  }

  // 旧 Center 能力未知时不臆测 clamp 结果；若偏好是旧 minimal 则不虚报为 low/off，
  // 若偏好是 persistent 则因未声明该能力而标记为自动适配（不伪造 persistent 或具体固定档）。
  if (requested === 'persistent') {
    return {
      visibleEffectiveLevel: null,
      adapted: true,
      isEffectiveHiddenMinimal: false,
    };
  }
  return {
    visibleEffectiveLevel: isVisibleThinkingLevel(requested) ? requested : null,
    adapted: false,
    isEffectiveHiddenMinimal: requested === 'minimal',
  };
}

function formatSummaryLabel(
  visibleEffectiveLevel: VisibleThinkingLevel | null,
  hasLegacyPreference: boolean,
  isEffectiveHiddenMinimal: boolean,
  adapted: boolean,
  t: TranslateFn,
): string {
  if (visibleEffectiveLevel !== null) {
    return thinkingLevelLabel(visibleEffectiveLevel, t);
  }
  if (isEffectiveHiddenMinimal) {
    return hasLegacyPreference ? t('旧设置', 'Legacy') : t('自动适配', 'Adapted');
  }
  if (adapted) {
    return t('自动适配', 'Adapted');
  }
  return t('默认', 'Default');
}

function buildFollowGlobalDetail(params: {
  visiblePreference: VisibleThinkingLevel | null;
  visibleEffectiveLevel: VisibleThinkingLevel | null;
  adapted: boolean;
  hasLegacyPreference: boolean;
  t: TranslateFn;
}): string | null {
  const {
    visiblePreference,
    visibleEffectiveLevel,
    adapted,
    hasLegacyPreference,
    t,
  } = params;
  if (!adapted) return null;
  if (visiblePreference !== null && visibleEffectiveLevel !== null) {
    const prefLabel = thinkingLevelLabel(visiblePreference, t);
    const effLabel = thinkingLevelLabel(visibleEffectiveLevel, t);
    return t(`全局「${prefLabel}」→ 当前「${effLabel}」`, `Global "${prefLabel}" → "${effLabel}"`);
  }
  if (hasLegacyPreference && visibleEffectiveLevel !== null) {
    const effLabel = thinkingLevelLabel(visibleEffectiveLevel, t);
    return t(`旧版全局偏好 → 当前「${effLabel}」`, `Legacy global → "${effLabel}"`);
  }
  if (visiblePreference !== null) {
    const prefLabel = thinkingLevelLabel(visiblePreference, t);
    return t(`全局「${prefLabel}」→ 当前模型自动适配`, `Global "${prefLabel}" → auto-adapted`);
  }
  return null;
}

function buildAdaptationNotice(params: {
  fromGlobal: boolean;
  preference: ThinkingLevel | null;
  visiblePreference: VisibleThinkingLevel | null;
  visibleEffectiveLevel: VisibleThinkingLevel | null;
  adapted: boolean;
  hasLegacyPreference: boolean;
  t: TranslateFn;
}): string | null {
  const {
    fromGlobal,
    preference,
    visiblePreference,
    visibleEffectiveLevel,
    adapted,
    hasLegacyPreference,
    t,
  } = params;
  if (preference === null) return null;

  if (hasLegacyPreference) {
    if (visibleEffectiveLevel !== null) {
      const effLabel = thinkingLevelLabel(visibleEffectiveLevel, t);
      return fromGlobal
        ? t(`全局已保留旧版偏好，当前模型使用「${effLabel}」`, `Global keeps a legacy preference; current model uses "${effLabel}".`)
        : t(`已保留旧版偏好，当前模型使用「${effLabel}」`, `Kept legacy preference; current model uses "${effLabel}".`);
    }
    return fromGlobal
      ? t('全局保留了旧版思考强度设置，可在此选择新档位覆盖。', 'Global keeps a legacy thinking level. Choose a level here to override.')
      : t('当前保留了旧版思考强度设置，重新选择档位即可更新。', 'A legacy thinking level is kept. Choose a level to update it.');
  }

  if (!adapted) return null;

  if (visiblePreference !== null && visibleEffectiveLevel !== null) {
    const prefLabel = thinkingLevelLabel(visiblePreference, t);
    const effLabel = thinkingLevelLabel(visibleEffectiveLevel, t);
    return fromGlobal
      ? t(`全局已保留「${prefLabel}」偏好，当前模型使用「${effLabel}」`, `Global keeps "${prefLabel}" preference; current model uses "${effLabel}".`)
      : t(`已保留「${prefLabel}」偏好，当前模型使用「${effLabel}」`, `Kept "${prefLabel}" preference; current model uses "${effLabel}".`);
  }

  if (visiblePreference !== null) {
    const prefLabel = thinkingLevelLabel(visiblePreference, t);
    return fromGlobal
      ? t(`全局已保留「${prefLabel}」偏好，当前模型将按支持范围自动适配。`, `Global keeps "${prefLabel}" preference; this model will adapt to a supported tier.`)
      : t(`已保留「${prefLabel}」偏好，当前模型将按支持范围自动适配。`, `Kept "${prefLabel}" preference; this model will adapt to a supported tier.`);
  }

  return null;
}

function resolveChoiceValue<S extends string>(
  supportsReasoning: boolean,
  isSentinel: boolean,
  sentinel: S,
  level: VisibleThinkingLevel | null,
  visibleLevels: readonly VisibleThinkingLevel[],
): S | VisibleThinkingLevel | undefined {
  if (!supportsReasoning) return undefined;
  if (isSentinel) return sentinel;
  return level !== null && visibleLevels.includes(level) ? level : undefined;
}

export function resolveThinkingLevelState(input: BotThinkingLevelInput): BotThinkingLevelState;
export function resolveThinkingLevelState(input: GlobalThinkingLevelInput): GlobalThinkingLevelState;
export function resolveThinkingLevelState(
  input: BotThinkingLevelInput | GlobalThinkingLevelInput,
): BotThinkingLevelState | GlobalThinkingLevelState {
  const { model, t } = input;
  const caps = getModelThinkingCapabilities(model);
  const storedPreference = normalizeThinkingLevelValue(input.preference);
  const visibleStoredPreference = isVisibleThinkingLevel(storedPreference) ? storedPreference : null;
  const options: readonly ThinkingLevelOption[] = caps.visibleLevels.map(level => ({
    value: level,
    label: thinkingLevelLabel(level, t),
  }));
  const fixedLabel = caps.fixedLevel ? thinkingLevelLabel(caps.fixedLevel, t) : null;
  const readOnlyNotice = caps.supportsReasoning && caps.isSingleFixed && fixedLabel
    ? t(`当前模型仅支持「${fixedLabel}」档位`, `This model only supports the "${fixedLabel}" level.`)
    : null;

  const globalPreference = input.scope === 'bot' ? normalizeThinkingLevelValue(input.globalPreference) : null;
  const globalEff = input.scope === 'bot' ? resolveEffective(globalPreference, caps) : null;
  const isFollowingGlobal = input.scope === 'bot' && storedPreference === null;
  const activePreference = isFollowingGlobal ? globalPreference : storedPreference;
  const visibleActivePreference = isVisibleThinkingLevel(activePreference) ? activePreference : null;
  const hasLegacyPreference = activePreference === 'minimal';
  const activeEff = isFollowingGlobal && globalEff ? globalEff : resolveEffective(storedPreference, caps);

  const adaptationNotice = caps.supportsReasoning
    ? buildAdaptationNotice({
        fromGlobal: isFollowingGlobal,
        preference: activePreference,
        visiblePreference: visibleActivePreference,
        visibleEffectiveLevel: activeEff.visibleEffectiveLevel,
        adapted: activeEff.adapted,
        hasLegacyPreference,
        t,
      })
    : null;

  const base: ThinkingLevelStateBase = {
    visible: caps.supportsReasoning,
    readOnly: caps.isSingleFixed,
    fixedLabel,
    effectiveLevel: caps.supportsReasoning ? activeEff.visibleEffectiveLevel : null,
    summaryLabel: caps.supportsReasoning
      ? formatSummaryLabel(activeEff.visibleEffectiveLevel, hasLegacyPreference, activeEff.isEffectiveHiddenMinimal, activeEff.adapted, t)
      : (model?.reasoning === false ? t('关闭', 'Off') : t('默认', 'Default')),
    options,
    adaptationNotice,
    readOnlyNotice,
    notice: adaptationNotice ?? readOnlyNotice,
  };

  if (input.scope === 'bot' && globalEff) {
    const visibleGlobalPreference = isVisibleThinkingLevel(globalPreference) ? globalPreference : null;
    const globalLegacy = globalPreference === 'minimal';
    return {
      ...base,
      isFollowingGlobal,
      effectiveLabel: activeEff.visibleEffectiveLevel
        ? thinkingLevelLabel(activeEff.visibleEffectiveLevel, t)
        : null,
      followGlobal: {
        value: INHERIT_THINKING_LEVEL,
        label: t('跟随全局', 'Follow global'),
        valueLabel: caps.supportsReasoning
          ? formatSummaryLabel(globalEff.visibleEffectiveLevel, globalLegacy, globalEff.isEffectiveHiddenMinimal, globalEff.adapted, t)
          : t('默认', 'Default'),
        detailLabel: caps.supportsReasoning
          ? buildFollowGlobalDetail({
              visiblePreference: visibleGlobalPreference,
              visibleEffectiveLevel: globalEff.visibleEffectiveLevel,
              adapted: globalEff.adapted,
              hasLegacyPreference: globalLegacy,
              t,
            })
          : null,
      },
      storedChoiceValue: resolveChoiceValue(
        caps.supportsReasoning,
        isFollowingGlobal,
        INHERIT_THINKING_LEVEL,
        visibleStoredPreference,
        caps.visibleLevels,
      ),
      activeChoiceValue: resolveChoiceValue(
        caps.supportsReasoning,
        isFollowingGlobal,
        INHERIT_THINKING_LEVEL,
        activeEff.visibleEffectiveLevel,
        caps.visibleLevels,
      ),
    };
  }

  return {
    ...base,
    defaultOption: { value: GLOBAL_DEFAULT_THINKING_LEVEL, label: t('默认', 'Default') },
    storedChoiceValue: resolveChoiceValue(
      caps.supportsReasoning,
      storedPreference === null,
      GLOBAL_DEFAULT_THINKING_LEVEL,
      visibleStoredPreference,
      caps.visibleLevels,
    ),
    activeChoiceValue: resolveChoiceValue(
      caps.supportsReasoning,
      storedPreference === null,
      GLOBAL_DEFAULT_THINKING_LEVEL,
      activeEff.visibleEffectiveLevel,
      caps.visibleLevels,
    ),
  };
}
