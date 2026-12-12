import type { BotAvatar as GrokAvatarPreset } from '../../center-contract/index.js';

export const JARVIS_AVATAR_PRESET: GrokAvatarPreset = {
  id: 'jarvis-blue',
  shape: 'blob',
  color: '#2B70F6',
  rotation: 0,
  expressionIndex: 0,
  labelZh: '经典蓝', // i18n-ok
  labelEn: 'Classic Blue',
};

export const GROK_AVATAR_PRESETS: ReadonlyArray<GrokAvatarPreset> = [
  { id: 'pink-wedge', shape: 'wedge', color: '#DF4191', rotation: 14, expressionIndex: 0, labelZh: '玫红三角', labelEn: 'Pink Wedge' }, // i18n-ok
  { id: 'slate-cloud', shape: 'cloud', color: '#48AB94', rotation: -6, expressionIndex: 1, labelZh: '松石云朵', labelEn: 'Teal Cloud' }, // i18n-ok
  { id: 'pink-pebble', shape: 'pebble', color: '#DF4191', rotation: -14, expressionIndex: 1, labelZh: '粉红胶囊', labelEn: 'Pink Pebble' }, // i18n-ok
  { id: 'coral-wedge', shape: 'wedge', color: '#EA403C', rotation: 32, expressionIndex: 0, labelZh: '珊瑚三角', labelEn: 'Coral Wedge' }, // i18n-ok
  { id: 'coral-pebble', shape: 'pebble', color: '#EA403C', rotation: -14, expressionIndex: 1, labelZh: '珊瑚胶囊', labelEn: 'Coral Pebble' }, // i18n-ok
  { id: 'mint-gem', shape: 'gem', color: '#48AB94', rotation: 0, expressionIndex: 1, labelZh: '松石四芒星', labelEn: 'Teal Star' }, // i18n-ok
  { id: 'violet-bean', shape: 'bean', color: '#795BF2', rotation: -12, expressionIndex: 3, labelZh: '星云四叶草', labelEn: 'Violet Clover' }, // i18n-ok
  { id: 'solar-teardrop', shape: 'teardrop', color: '#F09E2B', rotation: 12, expressionIndex: 2, labelZh: '暖阳水滴', labelEn: 'Amber Drop' }, // i18n-ok
  { id: 'sky-hex', shape: 'hex', color: '#2B70F6', rotation: 10, expressionIndex: 4, labelZh: '天蓝六边', labelEn: 'Blue Hex' }, // i18n-ok
  { id: 'emerald-leaf', shape: 'leaf', color: '#4EBD64', rotation: -10, expressionIndex: 5, labelZh: '翠绿果实', labelEn: 'Green Fruit' }, // i18n-ok
];

export function getDefaultBotAvatarPreset(botKey: string, _roleName?: string, isPrimary?: boolean): GrokAvatarPreset {
  if (isPrimary) return JARVIS_AVATAR_PRESET;
  const seed = botKey;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  const index = Math.abs(hash) % GROK_AVATAR_PRESETS.length;
  return GROK_AVATAR_PRESETS[index];
}

export function botAvatarKey(bot: { deviceId: string; botId: string }): string {
  return `${bot.deviceId}:${bot.botId}`;
}
