export type BotPresetCategory = 'coding' | 'releases' | 'support' | 'planning' | 'ops' | 'personal';

export interface BotPresetSkillDescriptor {
  readonly packageId: string;
  readonly skillName: string;
  readonly dir: string;
  readonly displayName: string;
}

export interface BotPresetSkillRef {
  readonly packageId: string;
  readonly skillName: string;
}

export interface BotPresetDefinition {
  readonly id: string;
  readonly category: BotPresetCategory;
  readonly role: string;
  readonly description: string;
  readonly soul: string;
  readonly skills: readonly BotPresetSkillRef[];
}

export interface SoulSnippet {
  readonly id: string;
  readonly zh: string;
  readonly en: string;
  readonly content: string;
}

export interface CenterBotPresetSkill {
  packageId: string;
  skillName: string;
  displayName: string;
  installationId: string | null;
  enabled: boolean;
}

export interface CenterBotPreset {
  id: string;
  category: BotPresetCategory;
  role: string;
  description: string;
  soul: string;
  skills: CenterBotPresetSkill[];
}

export interface CenterBotPresetsResponse {
  presets: CenterBotPreset[];
}

export const BOT_PRESET_SKILL_PACKAGE_PREFIX: 'e-launcher.preset-skill.';
export const BOT_PRESET_CATEGORIES: readonly BotPresetCategory[];
export const BOT_PRESET_SKILLS: readonly BotPresetSkillDescriptor[];
export const BOT_PRESETS: readonly BotPresetDefinition[];
export const SOUL_SNIPPETS: readonly SoulSnippet[];
