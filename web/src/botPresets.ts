import type {
  BotPresetCategory,
  CenterBotPreset,
  CenterBotPresetSkill,
} from '../../center-contract/bot-presets.js';

export type { BotPresetCategory };
export type BotPresetSkillStatus = CenterBotPresetSkill;
export type BotPresetItem = CenterBotPreset;

export type PresetTranslateFn = (zh: string, en: string) => string;

export interface ApplyPresetResult {
  soulApplied: boolean;
  enabledSkillNames: string[];
  warnings: string[];
}

export interface ApplyBotPresetOptions {
  preset: BotPresetItem;
  getSoul: () => Promise<{ revision: string } | null | undefined>;
  setSoul: (expectedRevision: string, text: string) => Promise<unknown>;
  enableSkill: (installationId: string) => Promise<unknown>;
  t?: PresetTranslateFn;
}

const defaultTranslate: PresetTranslateFn = (_zh, en) => en;

function errorSummary(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (err && typeof err === 'object' && 'message' in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  return String(err || 'unknown error');
}

/**
 * Apply a Center bot preset once right after Bot creation:
 * 1. Write preset.soul (if non-empty) via getSoul() -> setSoul(revision, preset.soul).
 * 2. Enable each globally-ready preset skill once on the newly created Bot.
 * Never throws; collects human-readable warnings so callers can display one non-fatal notice.
 */
export async function applyBotPresetAfterCreate({
  preset,
  getSoul,
  setSoul,
  enableSkill,
  t = defaultTranslate,
}: ApplyBotPresetOptions): Promise<ApplyPresetResult> {
  let soulApplied = false;
  const enabledSkillNames: string[] = [];
  const warnings: string[] = [];

  if (preset.soul.trim() !== '') {
    try {
      const current = await getSoul();
      const revision = typeof current?.revision === 'string' ? current.revision.trim() : '';
      if (!revision) {
        warnings.push(
          t('人设写入失败：未能读取当前人设版本', 'Failed to apply SOUL: missing current revision'),
        );
      } else {
        await setSoul(revision, preset.soul);
        soulApplied = true;
      }
    } catch (err) {
      const detail = errorSummary(err);
      warnings.push(t(`人设写入失败：${detail}`, `Failed to apply SOUL: ${detail}`));
    }
  }

  for (const skill of preset.skills) {
    const label = skill.displayName || skill.skillName;
    if (!skill.enabled || !skill.installationId) {
      warnings.push(
        t(
          `技能「${label}」在中心未全局启用，已跳过`,
          `Skill "${label}" is not globally enabled in Center and was skipped`,
        ),
      );
      continue;
    }
    try {
      await enableSkill(skill.installationId);
      enabledSkillNames.push(skill.skillName);
    } catch (err) {
      const detail = errorSummary(err);
      warnings.push(
        t(
          `启用技能「${label}」失败：${detail}`,
          `Failed to enable skill "${label}": ${detail}`,
        ),
      );
    }
  }

  return { soulApplied, enabledSkillNames, warnings };
}

/** Format non-fatal preset initialization warnings into one user-facing notice, or null if all succeeded. */
export function formatPresetApplyWarning(
  result: ApplyPresetResult,
  t: PresetTranslateFn = defaultTranslate,
): string | null {
  if (result.warnings.length === 0) return null;
  const prefix = t(
    'Bot 已创建，但部分模板初始化未完成：',
    'Bot created, but part of the preset setup was skipped or failed: ',
  );
  return `${prefix}${result.warnings.join(t('；', '; '))}`;
}
