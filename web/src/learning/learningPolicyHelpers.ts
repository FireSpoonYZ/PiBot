// Pure helpers for Center global and per-Bot automatic learning policy.
// Type-only imports keep this module directly runnable under Node 26 TS stripping and Vite/tsc.
import type {
  BotLearningSettings,
  BotLearningStatus,
} from '../../../center-contract/index.js';

export type LearningTranslateFn = (zh: string, en: string) => string;

export type BotAutoLearningChoice = 'inherit' | 'on' | 'off';

export interface ResolvedBotAutoLearning {
  /** False when connected to an older Center that does not return status.policy. */
  supported: boolean;
  globalEnabled: boolean;
  globalRevision: number | null;
  /** null = follow Center global default; true = force on; false = force off. */
  overrideEnabled: boolean | null;
  /** Unified effective state controlling automatic review, skill extraction, and curation. */
  effectiveEnabled: boolean;
  choice: BotAutoLearningChoice;
}

export function overrideToChoice(overrideEnabled: boolean | null): BotAutoLearningChoice {
  if (overrideEnabled === true) return 'on';
  if (overrideEnabled === false) return 'off';
  return 'inherit';
}

export function choiceToOverride(choice: BotAutoLearningChoice): boolean | null {
  if (choice === 'on') return true;
  if (choice === 'off') return false;
  return null;
}

export function resolveBotAutoLearning(
  status: BotLearningStatus | null | undefined,
): ResolvedBotAutoLearning | null {
  if (!status) return null;
  const policy = status.policy;
  if (policy && typeof policy === 'object') {
    const overrideEnabled = typeof policy.overrideEnabled === 'boolean' ? policy.overrideEnabled : null;
    const globalEnabled = Boolean(policy.globalEnabled);
    const effectiveEnabled = Boolean(policy.effectiveEnabled);
    return {
      supported: true,
      globalEnabled,
      globalRevision: typeof policy.globalRevision === 'number' && Number.isFinite(policy.globalRevision)
        ? policy.globalRevision
        : null,
      overrideEnabled,
      effectiveEnabled,
      choice: overrideToChoice(overrideEnabled),
    };
  }
  const effectiveEnabled = status.settings.review.enabled !== false;
  return {
    supported: false,
    globalEnabled: effectiveEnabled,
    globalRevision: null,
    overrideEnabled: effectiveEnabled,
    effectiveEnabled,
    choice: effectiveEnabled ? 'on' : 'off',
  };
}

function readErrorFields(err: unknown): { status: number | null; code: string; message: string } {
  if (!err || typeof err !== 'object') {
    return { status: null, code: '', message: typeof err === 'string' ? err : '' };
  }
  const rec = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
  const status =
    typeof rec.status === 'number' && Number.isFinite(rec.status)
      ? rec.status
      : typeof rec.statusCode === 'number' && Number.isFinite(rec.statusCode)
        ? rec.statusCode
        : null;
  const code = typeof rec.code === 'string' ? rec.code.trim().toUpperCase() : '';
  const message = typeof rec.message === 'string' ? rec.message : '';
  return { status, code, message };
}

export function isUnsupportedLearningPolicyError(err: unknown): boolean {
  const { status, code, message } = readErrorFields(err);
  if (status === 404 || status === 501) return true;
  if (code === 'NOT_FOUND' || code === 'NOT_IMPLEMENTED' || code === 'METHOD_NOT_FOUND') {
    return true;
  }
  return /(?:^|\D)\(501\)/.test(message) || /\bnot implemented\b/i.test(message);
}

export function isLearningRevisionConflictError(err: unknown): boolean {
  const { status, code } = readErrorFields(err);
  return status === 409 || code === 'REVISION_CONFLICT';
}

export function formatBotAutoLearningSummary(
  resolved: ResolvedBotAutoLearning,
  t: LearningTranslateFn,
): string {
  if (!resolved.supported) {
    return resolved.effectiveEnabled
      ? t('自动学习已开', 'Auto-learning on')
      : t('自动学习已关', 'Auto-learning off');
  }
  if (resolved.overrideEnabled === null) {
    return resolved.effectiveEnabled
      ? t('已开启 · 跟随全局', 'On · Global')
      : t('已关闭 · 跟随全局', 'Off · Global');
  }
  return resolved.effectiveEnabled
    ? t('已开启 · 仅本 Bot', 'On · Override')
    : t('已关闭 · 仅本 Bot', 'Off · Override');
}

export function formatBotAutoLearningDescription(
  resolved: ResolvedBotAutoLearning,
  settings: BotLearningSettings,
  t: LearningTranslateFn,
): string {
  const { memoryEvery, skillEvery } = settings.review;
  const { intervalHours } = settings.curator;

  if (resolved.effectiveEnabled) {
    const source = !resolved.supported
      ? t('自动学习已开启。', 'Automatic learning is on. ')
      : resolved.overrideEnabled === null
        ? t('跟随中心全局默认（当前开启）。', 'Following Center default (currently on). ')
        : resolved.globalEnabled
          ? t('已为本 Bot 独立开启（关闭全局不会停用本 Bot）。', 'Explicitly enabled for this Bot (unaffected if Center default turns off). ')
          : t('已为本 Bot 独立开启，优先于中心全局关闭。', 'Explicitly enabled for this Bot, overriding the Center off default. ');
    const cadence = t(
      `统一控制自动复盘（每 ${memoryEvery} 轮）、技能提炼（每 ${skillEvery} 步）与定期整理（每 ${intervalHours} 小时）。`,
      `Controls automatic memory review (every ${memoryEvery} turns), skill extraction (every ${skillEvery} steps), and scheduled curation (every ${intervalHours} h).`,
    );
    return `${source}${cadence}`;
  }

  const source = !resolved.supported
    ? t('自动学习已关闭。', 'Automatic learning is off. ')
    : resolved.overrideEnabled === null
      ? t('跟随中心全局默认（当前关闭）。', 'Following Center default (currently off). ')
      : resolved.globalEnabled
        ? t('已为本 Bot 独立关闭，优先于中心全局开启。', 'Explicitly disabled for this Bot, overriding the Center on default. ')
        : t('已为本 Bot 独立关闭（开启全局不会启用本 Bot）。', 'Explicitly disabled for this Bot (unaffected if Center default turns on). ');
  const tail = t(
    '已统一停止自动复盘、技能提炼与定期整理；重新开启后仅学习新对话，手动操作仍可用。',
    'Automatic review, skill extraction, and scheduled curation are off. Re-enabling learns only new chats; manual actions stay available.',
  );
  return `${source}${tail}`;
}

export function formatGlobalLearningScopeNote(
  enabled: boolean,
  t: LearningTranslateFn,
): string {
  if (!enabled) {
    return t(
      '默认关闭。仅影响跟随全局的现有和未来 Bot，已单独设置的 Bot 保持原值；统一控制自动复盘、技能提炼与定期整理，不影响手动操作。',
      'Off by default. Applies only to existing and future Bots following global; per-Bot overrides keep their own setting. Controls automatic review, skill extraction, and curation without affecting manual runs.',
    );
  }
  return t(
    '仅影响跟随全局的现有和未来 Bot，已单独关闭的 Bot 保持关闭；统一控制自动复盘、技能提炼与定期整理，重开仅学习新对话。',
    'Applies only to existing and future Bots following global; explicitly disabled Bots stay off. Controls automatic review, skill extraction, and curation; re-enabling learns only new chats.',
  );
}
