import { BOT_PRESET_SKILLS, type BotPresetCategory } from '../../../center-contract/bot-presets.js';

export function botPresetCategoryLabel(
  category: BotPresetCategory | 'all',
  t: (zh: string, en: string) => string,
): string {
  switch (category) {
    case 'all': return t('全部', 'All');
    case 'coding': return t('编码研发', 'Coding');
    case 'releases': return t('版本发布', 'Releases');
    case 'support': return t('支持与反馈', 'Support');
    case 'planning': return t('规划与文档', 'Planning');
    case 'ops': return t('运维与值守', 'Ops');
    case 'personal': return t('个人效率', 'Personal');
  }
}

const PRESET_SKILL_DISPLAY_NAME = new Map<string, string>(
  BOT_PRESET_SKILLS.map((skill) => [skill.packageId, skill.displayName]),
);

export function presetSkillLabel(skill: { packageId: string; skillName: string; displayName: string }): string {
  const display = skill.displayName?.trim();
  if (display && display !== skill.skillName) return display;
  return PRESET_SKILL_DISPLAY_NAME.get(skill.packageId) ?? (display || skill.skillName);
}
