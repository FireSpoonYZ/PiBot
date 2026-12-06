import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import type { BotAvatar, BotAvatarEyeStyle, BotAvatarMouthStyle } from '../../center-contract/index.js';
import type { BotLearningLiveState, BotLearningOutcomeSummary } from '../../host-core/index.js';
import { botActivityText, isBotLlmRunningPhase, isBotPreLlmPhase, type BotActivity } from './botActivity';
import { useText } from './ui';
import {
  GROK_EXPRESSIONS,
  GROK_HEAD_CENTER,
  GROK_SHAPES,
  GROK_STAR_GOLD,
  GROK_STAR_PATH,
} from './grokBotData';
import {
  GROK_EYE_STYLE_LIST,
  GROK_MOUTH_STYLE_LIST,
  getEyeGlyphSvgData,
  getMouthGlyphSvgData,
  hasCustomAvatarExpression,
  normalizeEyeStyle,
  normalizeMouthStyle,
} from './grokAvatarExpressions';
import {
  GROK_POKE_TYPES,
  createGrokAppearance,
  createGrokMascotController,
  normalizeGrokBodyShape,
  renderStaticGrokAvatarMarkup,
  type GrokMascotController,
  type GrokMascotState,
  type GrokPokeType,
} from './grokMascotEngine';
import {
  resolveUnifiedMascotState,
  type MascotTransientEvent,
} from './mascotStateMachine';

export {
  GROK_EYE_STYLE_LIST,
  GROK_MOUTH_STYLE_LIST,
  normalizeEyeStyle,
  normalizeMouthStyle,
  hasCustomAvatarExpression,
  getEyeGlyphSvgData,
  getMouthGlyphSvgData,
};
export type {
  BotAvatarEyeStyle,
  BotAvatarMouthStyle,
  GrokMascotState,
  GrokPokeType,
  MascotTransientEvent,
};

export type GrokAvatarPreset = BotAvatar;

export const GROK_COLOR_PALETTE: ReadonlyArray<{ id: string; hex: string; labelZh: string; labelEn: string }> = [
  { id: 'black', hex: '#080808', labelZh: '曜石黑', labelEn: 'Obsidian' }, // i18n-ok
  { id: 'brown', hex: '#7E5738', labelZh: '摩卡棕', labelEn: 'Mocha' }, // i18n-ok
  { id: 'red', hex: '#EA403C', labelZh: '珊瑚红', labelEn: 'Coral Red' }, // i18n-ok
  { id: 'orange', hex: '#E86B26', labelZh: '活力橙', labelEn: 'Tangerine' }, // i18n-ok
  { id: 'amber', hex: '#F09E2B', labelZh: '暖阳黄', labelEn: 'Amber' }, // i18n-ok
  { id: 'green', hex: '#4EBD64', labelZh: '翠竹绿', labelEn: 'Emerald' }, // i18n-ok
  { id: 'teal', hex: '#48AB94', labelZh: '松石青', labelEn: 'Teal' }, // i18n-ok
  { id: 'blue', hex: '#2B70F6', labelZh: '经典蓝', labelEn: 'Classic Blue' }, // i18n-ok
  { id: 'purple', hex: '#795BF2', labelZh: '星云紫', labelEn: 'Violet' }, // i18n-ok
  { id: 'pink', hex: '#DF4191', labelZh: '多巴胺粉', labelEn: 'Magenta' }, // i18n-ok
];

export const GROK_SHAPE_ORDER: ReadonlyArray<{ shape: string; rotation: number; labelZh: string; labelEn: string }> = [
  // Row 1 (4 shapes in 15848.jpg)
  { shape: 'blob', rotation: 0, labelZh: '经典圆', labelEn: 'Circle' }, // i18n-ok
  { shape: 'cloud', rotation: -6, labelZh: '云朵', labelEn: 'Cloud' }, // i18n-ok
  { shape: 'squircle', rotation: -18, labelZh: '方糖', labelEn: 'Squircle' }, // i18n-ok
  { shape: 'gem', rotation: 0, labelZh: '四芒星', labelEn: 'Star' }, // i18n-ok
  // Row 2 (5 shapes in 15848.jpg)
  { shape: 'bean', rotation: -12, labelZh: '四叶草', labelEn: 'Clover' }, // i18n-ok
  { shape: 'arch', rotation: -10, labelZh: '爱心', labelEn: 'Heart' }, // i18n-ok
  { shape: 'crystal', rotation: 0, labelZh: '花朵', labelEn: 'Blossom' }, // i18n-ok
  { shape: 'teardrop', rotation: 10, labelZh: '水滴', labelEn: 'Droplet' }, // i18n-ok
  { shape: 'pebble', rotation: -14, labelZh: '胶囊豆', labelEn: 'Pebble' }, // i18n-ok
  // Row 3 (5 shapes in 15848.jpg)
  { shape: 'wedge', rotation: 14, labelZh: '三角', labelEn: 'Wedge' }, // i18n-ok
  { shape: 'shield', rotation: -12, labelZh: '五边形', labelEn: 'Shield' }, // i18n-ok
  { shape: 'dome', rotation: 0, labelZh: '星芒', labelEn: 'Burst' }, // i18n-ok
  { shape: 'hex', rotation: 10, labelZh: '六边形', labelEn: 'Hexagon' }, // i18n-ok
  { shape: 'leaf', rotation: -8, labelZh: '果实', labelEn: 'Fruit' }, // i18n-ok
  // Extra 4 shapes from GROK_SHAPES
  { shape: 'egg', rotation: -8, labelZh: '卵石', labelEn: 'Egg' }, // i18n-ok
  { shape: 'tablet', rotation: 12, labelZh: '方片', labelEn: 'Tablet' }, // i18n-ok
  { shape: 'capsule', rotation: -15, labelZh: '长胶囊', labelEn: 'Capsule' }, // i18n-ok
  { shape: 'cylinder', rotation: 8, labelZh: '圆柱', labelEn: 'Cylinder' }, // i18n-ok
];

export const GROK_EXPRESSION_LIST: ReadonlyArray<{ index: number; labelZh: string; labelEn: string }> = [
  { index: 0, labelZh: '专注仰视', labelEn: 'Focused' }, // i18n-ok
  { index: 1, labelZh: '灵动平视', labelEn: 'Bright' }, // i18n-ok
  { index: 2, labelZh: '好奇大眼', labelEn: 'Curious' }, // i18n-ok
  { index: 3, labelZh: '俏皮眨眼', labelEn: 'Wink' }, // i18n-ok
  { index: 4, labelZh: '向左张望', labelEn: 'Glance' }, // i18n-ok
  { index: 5, labelZh: '圆润微笑', labelEn: 'Happy' }, // i18n-ok
];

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

const AVATAR_CONFIG_STORE_KEY = 'bot-hub-avatar-config-v2';
const OFFLINE_COLOR = '#6F7072';

// 旧灰色配置只调整显示颜色，保留形状及中心保存的数据。
function onlineAvatarPreset(preset: GrokAvatarPreset): GrokAvatarPreset {
  return preset.color.toUpperCase() === OFFLINE_COLOR
    ? { ...preset, color: '#48AB94', labelZh: '松石青', labelEn: 'Teal' } // i18n-ok
    : preset;
}

export function getSavedAvatarConfigMap(): Record<string, GrokAvatarPreset> {
  try {
    const raw = window.localStorage.getItem(AVATAR_CONFIG_STORE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, GrokAvatarPreset>) : {};
  } catch {
    return {};
  }
}

export function saveBotAvatarConfig(botKey: string, config: GrokAvatarPreset): void {
  try {
    const map = getSavedAvatarConfigMap();
    map[botKey] = config;
    window.localStorage.setItem(AVATAR_CONFIG_STORE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage write errors
  }
}

export function resetBotAvatarConfig(botKey: string): void {
  try {
    const map = getSavedAvatarConfigMap();
    delete map[botKey];
    window.localStorage.setItem(AVATAR_CONFIG_STORE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage write errors
  }
}

export function saveBotAvatarPreset(botKey: string, presetOrId: string | GrokAvatarPreset): void {
  if (typeof presetOrId === 'object') {
    saveBotAvatarConfig(botKey, presetOrId);
    return;
  }
  const found =
    presetOrId === JARVIS_AVATAR_PRESET.id
      ? JARVIS_AVATAR_PRESET
      : GROK_AVATAR_PRESETS.find(p => p.id === presetOrId);
  if (found) {
    saveBotAvatarConfig(botKey, found);
  }
}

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

export function resolveBotAvatarPreset(botKey: string, roleName?: string, isPrimary?: boolean): GrokAvatarPreset {
  const saved = getSavedAvatarConfigMap()[botKey];
  if (saved && saved.shape && saved.color) {
    return onlineAvatarPreset(saved);
  }
  return getDefaultBotAvatarPreset(botKey, roleName, isPrimary);
}

export interface GrokBotAvatarProps {
  preset?: GrokAvatarPreset;
  botKey?: string;
  roleName?: string;
  isPrimary?: boolean;
  starBadge?: boolean;
  platformBadge?: string | ReactNode;
  busy?: boolean;
  reflecting?: boolean;
  offline?: boolean;
  preferProcedural?: boolean;
  size?: number;
  className?: string;
}

type AvatarPlatformKind = 'android' | 'windows' | 'linux' | 'macos' | 'globe';

function normalizeAvatarPlatform(platform?: string): AvatarPlatformKind | null {
  if (!platform || !platform.trim()) return null;
  const p = platform.trim().toLowerCase();
  if (p.includes('android')) return 'android';
  if (p.includes('win')) return 'windows';
  if (p.includes('darwin') || p.includes('mac') || p.includes('ios') || p.includes('apple')) return 'macos';
  if (p.includes('linux') || p.includes('ubuntu') || p.includes('debian') || p.includes('arch')) return 'linux';
  return 'globe';
}

function AvatarPlatformGlyph({ kind }: { kind: AvatarPlatformKind }) {
  if (kind === 'android') {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M17.523 15.341a1.003 1.003 0 0 1-1.002-1.002c0-.553.45-1.002 1.002-1.002.553 0 1.002.45 1.002 1.002 0 .553-.449 1.002-1.002 1.002m-11.046 0a1.003 1.003 0 0 1-1.002-1.002c0-.553.45-1.002 1.002-1.002.553 0 1.002.45 1.002 1.002 0 .553-.449 1.002-1.002 1.002m11.405-6.02 1.997-3.46a.416.416 0 0 0-.152-.567.416.416 0 0 0-.568.152L17.137 8.95c-1.547-.704-3.28-1.097-5.137-1.097-1.857 0-3.59.393-5.137 1.097L4.841 5.446a.416.416 0 0 0-.568-.152.416.416 0 0 0-.152.567l1.997 3.46C2.688 11.186.343 14.658 0 18.761h24c-.343-4.103-2.688-7.575-6.118-9.44" />
      </svg>
    );
  }
  if (kind === 'windows') {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M0 3.449L9.75 2.1v9.451H0m10.949-9.602L24 0v11.4H10.949M0 12.6h9.75v9.451L0 20.699M10.949 12.6H24V24l-12.9-1.801" />
      </svg>
    );
  }
  if (kind === 'linux') {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 2C9.24 2 7 4.24 7 7v4.27c-1.21 1.48-2 3.32-2 5.23 0 2.76 2.24 5.5 7 5.5s7-2.74 7-5.5c0-1.91-.79-3.75-2-5.23V7c0-2.76-2.24-5-5-5zm-2 4.5a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5zm4 0a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5zM12 10c1.38 0 2.5.67 2.5 1.5S13.38 13 12 13s-2.5-.67-2.5-1.5S10.62 10 12 10zm0 4.5c2.21 0 4 1.34 4 3s-1.79 3-4 3-4-1.34-4-3 1.79-3 4-3z" />
      </svg>
    );
  }
  if (kind === 'macos') {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.96 6.33c.67-.81 1.12-1.94 1-3.08-.96.04-2.13.64-2.82 1.45-.61.7-.115 1.85-.99 2.97 1.08.08 2.14-.53 2.81-1.34" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M3.6 9h16.8M3.6 15h16.8M12 3a14.5 14.5 0 0 0 0 18M12 3a14.5 14.5 0 0 1 0 18" />
    </svg>
  );
}

function GrokBotStarBadgeOverlay({ size }: { size: number }) {
  return (
    <svg
      viewBox="-14 -14 256.54 256.54"
      width={size}
      height={size}
      xmlns="http://www.w3.org/2000/svg"
      className="grok-bot-star-badge"
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
      aria-hidden="true"
    >
      <g transform="translate(184 184)">
        <circle cx="0" cy="0" r="34" fill="#ffffff" />
        <circle cx="0" cy="0" r="28" fill={GROK_STAR_GOLD} />
        <path d={GROK_STAR_PATH} fill="#ffffff" transform="scale(15)" />
      </g>
    </svg>
  );
}

function GrokBotPlatformBadgeOverlay({
  platformBadge,
  size,
}: {
  platformBadge?: string | ReactNode;
  size: number;
}) {
  const platformKind = typeof platformBadge === 'string' ? normalizeAvatarPlatform(platformBadge) : null;
  if (!platformKind && (!platformBadge || typeof platformBadge === 'string')) {
    return null;
  }
  const badgeSize = Math.max(15, Math.round(size * 0.27));
  return (
    <span
      className={`grok-bot-platform-badge grok-bot-avatar-platform-badge${platformKind ? ` is-${platformKind}` : ''}`}
      data-platform={platformKind || 'custom'}
      style={{
        position: 'absolute',
        left: -2,
        bottom: -2,
        width: `${badgeSize}px`,
        height: `${badgeSize}px`,
        borderRadius: '50%',
        background: 'var(--color-bg, var(--bg))',
        border: '1.5px solid var(--color-line, var(--line))',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'var(--color-text, var(--text))',
        boxShadow: '0 1px 4px color-mix(in srgb, var(--color-scrim, var(--text)) 16%, transparent)',
        pointerEvents: 'none',
      }}
    >
      {platformKind ? <AvatarPlatformGlyph kind={platformKind} /> : platformBadge}
    </span>
  );
}

export function GrokBotAvatar({
  preset,
  botKey,
  roleName,
  isPrimary = false,
  starBadge = false,
  platformBadge,
  busy = false,
  reflecting = false,
  offline = false,
  preferProcedural = false,
  size = 52,
  className = '',
}: GrokBotAvatarProps) {
  const clipId = useId().replace(/:/g, '_');
  const resolved = preset ? onlineAvatarPreset(preset) : resolveBotAvatarPreset(botKey || roleName || 'bot', roleName, isPrimary);
  const useProceduralSvg = preferProcedural || hasCustomAvatarExpression(resolved);
  const effectiveColor = offline ? OFFLINE_COLOR : resolved.color;
  const customSvgMarkup = useMemo(() => {
    if (!useProceduralSvg) return '';
    return renderStaticGrokAvatarMarkup({
      shape: resolved.shape,
      color: effectiveColor,
      eyeColor: '#FAF8F5',
      eyeStyle: resolved.eyeStyle,
      mouthStyle: resolved.mouthStyle,
      idPrefix: `grok_av_${clipId}`,
      size,
    });
  }, [useProceduralSvg, resolved.shape, effectiveColor, resolved.eyeStyle, resolved.mouthStyle, clipId, size]);
  const shape = GROK_SHAPES[resolved.shape] ?? GROK_SHAPES.blob;
  const exprIdx = Math.min(Math.max(0, resolved.expressionIndex), GROK_EXPRESSIONS.length - 1);
  const [leftPath, rightPath] = GROK_EXPRESSIONS[exprIdx];
  const [leftEye, rightEye] = shape.eyes[exprIdx] ?? shape.eyes[0];
  const c = GROK_HEAD_CENTER;
  const headTransform = resolved.rotation
    ? `translate(${c} ${c}) rotate(${resolved.rotation}) translate(${-c} ${-c})`
    : undefined;
  const leftTransform = `translate(${leftEye.x} ${leftEye.y}) scale(${leftEye.scale} ${leftEye.scale}) translate(${-leftEye.cx} ${-leftEye.cy})`;
  const rightTransform = `translate(${rightEye.x} ${rightEye.y}) scale(${rightEye.scale} ${rightEye.scale}) translate(${-rightEye.cx} ${-rightEye.cy})`;
  const showReflectBadge = reflecting && !busy && !offline;
  const reflectSize = Math.max(14, Math.round(size * 0.3));

  return (
    <span
      className={`grok-bot-avatar${busy && !offline ? ' is-busy' : ''}${showReflectBadge ? ' is-reflecting' : ''}${offline ? ' is-offline' : ''}${isPrimary ? ' is-primary' : ''}${className ? ` ${className}` : ''}`}
      style={{ width: `${size}px`, height: `${size}px` }}
      aria-hidden="true"
    >
      {useProceduralSvg ? (
        <>
          <span
            className="grok-bot-svg grok-bot-custom-svg"
            style={{
              display: 'inline-flex',
              width: `${size}px`,
              height: `${size}px`,
              strokeWidth: 0,
            }}
            dangerouslySetInnerHTML={{ __html: customSvgMarkup }}
          />
          {starBadge && <GrokBotStarBadgeOverlay size={size} />}
        </>
      ) : (
        <svg
          viewBox="-14 -14 256.54 256.54"
          width={size}
          height={size}
          xmlns="http://www.w3.org/2000/svg"
          className="grok-bot-svg"
          aria-hidden="true"
        >
          <defs>
            <clipPath id={clipId}>
              <path d={shape.path} transform={headTransform} />
            </clipPath>
          </defs>
          <g className="grok-bot-body-group">
            <path d={shape.path} fill={effectiveColor} transform={headTransform} />
            <g clipPath={`url(#${clipId})`} className="grok-bot-eyes-group">
              <path d={leftPath} fill="#ffffff" transform={leftTransform} />
              <path d={rightPath} fill="#ffffff" transform={rightTransform} />
            </g>
          </g>
          {starBadge && (
            <g transform="translate(184 184)">
              <circle cx="0" cy="0" r="34" fill="#ffffff" />
              <circle cx="0" cy="0" r="28" fill={GROK_STAR_GOLD} />
              <path d={GROK_STAR_PATH} fill="#ffffff" transform="scale(15)" />
            </g>
          )}
        </svg>
      )}
      {showReflectBadge && (
        <span
          className="grok-bot-reflect-badge"
          style={{
            position: 'absolute',
            right: -3,
            top: -3,
            width: `${reflectSize}px`,
            height: `${reflectSize}px`,
            borderRadius: '50%',
            background: 'var(--color-bg, var(--bg))',
            border: '1.5px solid var(--color-line, var(--line))',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: resolved.color,
            boxShadow: '0 1px 4px color-mix(in srgb, var(--color-scrim, var(--text)) 16%, transparent)',
            pointerEvents: 'none',
          }}
        >
          <svg viewBox="0 0 20 20" fill="currentColor" style={{ width: '72%', height: '72%' }} aria-hidden="true">
            <path d="M10 2.5a6.5 6.5 0 0 0-5.4 10.12c-.2.94-.68 1.87-1.35 2.55a.45.45 0 0 0 .38.76c1.48-.16 2.86-.63 3.92-1.22.78.2 1.6.3 2.45.3a6.5 6.5 0 0 0 0-12.5Zm-2.5 5.75a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm2.5 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm2.5 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z" />
          </svg>
        </span>
      )}
      <GrokBotPlatformBadgeOverlay platformBadge={platformBadge} size={size} />
    </span>
  );
}

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(mql.matches);
    const onChange = (event: MediaQueryListEvent) => {
      setReduced(event.matches);
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, []);

  return reduced;
}

export type GrokAnimatedMarkActionKind = 'bounce' | 'spin' | 'nod' | 'blink' | 'talk';

export type GrokAnimatedMarkActionSignal = {
  id: number;
  kind: GrokAnimatedMarkActionKind;
};

export interface GrokBotAnimatedMarkProps {
  seedId?: string;
  shape?: string;
  color?: string;
  eyeColor?: string;
  eyeStyle?: BotAvatarEyeStyle | null;
  mouthStyle?: BotAvatarMouthStyle | null;
  allowSemanticEyeOverride?: boolean;
  state?: GrokMascotState;
  size?: number;
  maxFrameRate?: number;
  isPlaying?: boolean;
  isStatic?: boolean;
  isEmphasized?: boolean;
  isTalking?: boolean;
  isFollowingPointer?: boolean;
  compareOriginal?: boolean;
  actionSignal?: GrokAnimatedMarkActionSignal | null;
  interactivePoke?: boolean;
  onPoke?: (kind: GrokPokeType) => void;
  className?: string;
}

export function GrokBotAnimatedMark({
  seedId,
  shape = 'cloud',
  color = '#2B70F6',
  eyeColor = '#FAF8F5',
  eyeStyle,
  mouthStyle,
  allowSemanticEyeOverride = true,
  state = 'working',
  size = 36,
  maxFrameRate,
  isPlaying = true,
  isStatic = false,
  isEmphasized = false,
  isTalking = false,
  isFollowingPointer = false,
  compareOriginal = false,
  actionSignal = null,
  interactivePoke = false,
  onPoke,
  className = '',
}: GrokBotAnimatedMarkProps) {
  const t = useText();
  const reducedMotion = useReducedMotion();
  const reactId = useId().replace(/:/g, '_');
  const markId = seedId ? `grok_mark_${seedId.replace(/[^a-zA-Z0-9_-]/g, '_')}_${reactId}` : `grok_mark_${reactId}`;
  const effectiveMaxFrameRate = maxFrameRate ?? (size < 48 ? 30 : 60);
  const effectiveIsStatic = isStatic || reducedMotion;
  const effectiveIsPlaying = isPlaying && !effectiveIsStatic;
  const effectiveEyeStyle: BotAvatarEyeStyle = compareOriginal ? 'auto' : normalizeEyeStyle(eyeStyle);
  const effectiveMouthStyle: BotAvatarMouthStyle = compareOriginal ? 'none' : normalizeMouthStyle(mouthStyle);
  const effectiveIsTalking = Boolean(isTalking) && !compareOriginal && effectiveIsPlaying;
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const canvasRef = useRef<HTMLSpanElement | null>(null);
  const controllerRef = useRef<GrokMascotController | null>(null);
  const pokeIndexRef = useRef(0);
  const lastActionSignalIdRef = useRef(0);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;
    const ctrl = createGrokMascotController({
      id: markId,
      body: normalizeGrokBodyShape(shape),
      inkColor: color,
      eyeColor,
      eyeStyle: effectiveEyeStyle,
      mouthStyle: effectiveMouthStyle,
      isTalking: effectiveIsTalking,
      allowSemanticEyeOverride,
      state,
      size,
      maxFrameRate: effectiveMaxFrameRate,
      isStatic: effectiveIsStatic,
      isPlaying: effectiveIsPlaying,
      isEmphasized,
      isFollowingPointer: false,
      seed: seedId || markId,
    });
    controllerRef.current = ctrl;
    const detach = ctrl.attach({ host, canvas });
    return () => {
      detach();
      controllerRef.current = null;
    };
    // Recreate controller when system reduced-motion toggles so the engine's cached media-query flag refreshes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markId, seedId, reducedMotion]);

  useEffect(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    ctrl.update({
      body: normalizeGrokBodyShape(shape),
      appearance: createGrokAppearance(color, eyeColor),
      eyeStyle: effectiveEyeStyle,
      mouthStyle: effectiveMouthStyle,
      isTalking: effectiveIsTalking,
      allowSemanticEyeOverride,
      state,
      size,
      maxFrameRate: effectiveMaxFrameRate,
      isStatic: effectiveIsStatic,
      isPlaying: effectiveIsPlaying,
      isEmphasized,
    });
  }, [
    shape,
    color,
    eyeColor,
    effectiveEyeStyle,
    effectiveMouthStyle,
    effectiveIsTalking,
    allowSemanticEyeOverride,
    state,
    size,
    effectiveMaxFrameRate,
    effectiveIsStatic,
    effectiveIsPlaying,
    isEmphasized,
  ]);

  useEffect(() => {
    const ctrl = controllerRef.current;
    const host = hostRef.current;
    if (!ctrl || !host) return undefined;
    const active = Boolean(isFollowingPointer) && effectiveIsPlaying;
    ctrl.setGazeAlways(active);
    if (!active) {
      ctrl.setGaze(null);
      return undefined;
    }
    const target: HTMLElement = host.parentElement ?? host;
    const onPointerMove = (ev: PointerEvent) => {
      if (ev.pointerType !== 'mouse') return;
      const rect = target.getBoundingClientRect();
      const width = Math.max(rect.width, 1);
      const height = Math.max(rect.height, 1);
      const gx = Math.max(-1, Math.min(1, ((ev.clientX - rect.left) / width) * 2 - 1));
      const gy = Math.max(-1, Math.min(1, -(((ev.clientY - rect.top) / height) * 2 - 1)));
      ctrl.setGaze([gx, gy]);
    };
    const onPointerLeave = () => {
      ctrl.setGaze(null);
    };
    target.addEventListener('pointermove', onPointerMove, { passive: true });
    target.addEventListener('pointerleave', onPointerLeave, { passive: true });
    return () => {
      target.removeEventListener('pointermove', onPointerMove);
      target.removeEventListener('pointerleave', onPointerLeave);
      ctrl.setGaze(null);
    };
  }, [isFollowingPointer, effectiveIsPlaying, markId, seedId, reducedMotion]);

  useEffect(() => {
    if (!actionSignal || actionSignal.id === lastActionSignalIdRef.current) return;
    lastActionSignalIdRef.current = actionSignal.id;
    const ctrl = controllerRef.current;
    if (!ctrl || !effectiveIsPlaying) return;
    if (actionSignal.kind === 'bounce') {
      ctrl.poke('bounce', { turns: 1 });
      ctrl.blink();
    } else if (actionSignal.kind === 'spin') {
      ctrl.poke('spin', { turns: 1 });
    } else if (actionSignal.kind === 'nod') {
      ctrl.poke('nod', { turns: 1 });
    } else if (actionSignal.kind === 'blink') {
      ctrl.blink();
    } else if (actionSignal.kind === 'talk' && !compareOriginal) {
      ctrl.setTalking(true);
    }
  }, [actionSignal, effectiveIsPlaying, compareOriginal]);

  const handlePoke = () => {
    if (!interactivePoke || effectiveIsStatic || !controllerRef.current) return;
    const kind = GROK_POKE_TYPES[pokeIndexRef.current % GROK_POKE_TYPES.length] ?? 'spin';
    pokeIndexRef.current += 1;
    controllerRef.current.poke(kind, undefined);
    onPoke?.(kind);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (!interactivePoke) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      handlePoke();
    }
  };

  return (
    <span
      ref={hostRef}
      className={`sand-grok-bot-mark${interactivePoke ? ' is-interactive' : ''}${className ? ` ${className}` : ''}`}
      data-grok-state={state}
      style={{ width: `${size}px`, height: `${size}px` }}
      onClick={interactivePoke ? handlePoke : undefined}
      onKeyDown={interactivePoke ? handleKeyDown : undefined}
      role={interactivePoke ? 'button' : undefined}
      tabIndex={interactivePoke ? 0 : undefined}
      aria-hidden={interactivePoke ? undefined : 'true'}
      aria-label={interactivePoke ? t('戳一戳 Bot', 'Poke Bot') : undefined}
    >
      <span ref={canvasRef} className="sand-grok-bot-mark-canvas" aria-hidden="true" />
    </span>
  );
}

const EMPTY_HERO_LOGO_MS = 1800;
const EMPTY_HERO_MOOD_MS = 1800;
const EMPTY_HERO_POKE_CYCLE: readonly GrokPokeType[] = ['bounce', 'spin', 'nod'];

export interface GrokBotEmptyHeroProps {
  preset?: GrokAvatarPreset;
  botKey?: string;
  roleName?: string;
  isPrimary?: boolean;
  starBadge?: boolean;
  platformBadge?: string | ReactNode;
  offline?: boolean;
  size?: number;
  isActive?: boolean;
  tabIndex?: number;
  ariaLabel?: string;
  onPoke?: (kind: GrokPokeType) => void;
  className?: string;
}

export function GrokBotEmptyHero({
  preset,
  botKey,
  roleName,
  isPrimary = false,
  starBadge = false,
  platformBadge,
  offline = false,
  size = 84,
  isActive = true,
  tabIndex,
  ariaLabel,
  onPoke,
  className = '',
}: GrokBotEmptyHeroProps) {
  const t = useText();
  const reducedMotion = useReducedMotion();
  const resolved = preset
    ? onlineAvatarPreset(preset)
    : resolveBotAvatarPreset(botKey || roleName || 'bot', roleName, isPrimary);
  const canAnimate = !offline && !reducedMotion;
  const [entranceActive, setEntranceActive] = useState<boolean>(() => canAnimate && isActive);
  const [pokeMood, setPokeMood] = useState<'happy' | 'playful' | null>(null);
  const [emphasized, setEmphasized] = useState(false);
  const [actionSignal, setActionSignal] = useState<GrokAnimatedMarkActionSignal | null>(null);
  const pokeCountRef = useRef(0);
  const signalIdRef = useRef(0);
  const moodTimerRef = useRef<number | null>(null);

  useEffect(() => {
    pokeCountRef.current = 0;
    setPokeMood(null);
    if (moodTimerRef.current !== null) {
      window.clearTimeout(moodTimerRef.current);
      moodTimerRef.current = null;
    }
    if (!canAnimate || !isActive) {
      setEntranceActive(false);
      setEmphasized(false);
      return undefined;
    }
    setEntranceActive(true);
    const timer = window.setTimeout(() => {
      setEntranceActive(false);
    }, EMPTY_HERO_LOGO_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [botKey, canAnimate, isActive]);

  useEffect(() => {
    return () => {
      if (moodTimerRef.current !== null) {
        window.clearTimeout(moodTimerRef.current);
        moodTimerRef.current = null;
      }
    };
  }, []);

  if (!canAnimate) {
    return (
      <span
        className={`grok-bot-empty-hero is-static${offline ? ' is-offline' : ''}${isPrimary ? ' is-primary' : ''}${className ? ` ${className}` : ''}`}
        data-grok-state="idle"
      >
        <GrokBotAvatar
          preset={resolved}
          botKey={botKey}
          roleName={roleName}
          isPrimary={isPrimary}
          starBadge={starBadge}
          platformBadge={platformBadge}
          offline={offline}
          size={size}
        />
      </span>
    );
  }

  const mascotState: GrokMascotState = pokeMood ?? (entranceActive ? 'logo' : 'idle');
  const heroLabel =
    ariaLabel ||
    (roleName ? t(`戳一戳 ${roleName}`, `Poke ${roleName}`) : t('戳一戳 Bot', 'Poke Bot'));

  const handlePoke = () => {
    if (!isActive) return;
    const nextCount = pokeCountRef.current + 1;
    pokeCountRef.current = nextCount;
    const kind = EMPTY_HERO_POKE_CYCLE[(nextCount - 1) % EMPTY_HERO_POKE_CYCLE.length] ?? 'bounce';
    signalIdRef.current += 1;
    setActionSignal({ id: signalIdRef.current, kind });
    setEntranceActive(false);
    if (nextCount >= 2 && nextCount % 2 === 0) {
      const nextMood: 'happy' | 'playful' = (nextCount / 2) % 2 === 1 ? 'happy' : 'playful';
      setPokeMood(nextMood);
      if (moodTimerRef.current !== null) {
        window.clearTimeout(moodTimerRef.current);
      }
      moodTimerRef.current = window.setTimeout(() => {
        moodTimerRef.current = null;
        setPokeMood(null);
      }, EMPTY_HERO_MOOD_MS);
    }
    onPoke?.(kind);
  };

  return (
    <button
      type="button"
      className={`grok-bot-empty-hero${isPrimary ? ' is-primary' : ''}${className ? ` ${className}` : ''}`}
      style={{ width: `${size}px`, height: `${size}px` }}
      tabIndex={tabIndex}
      data-grok-state={mascotState}
      aria-label={heroLabel}
      onClick={handlePoke}
      onPointerEnter={() => setEmphasized(true)}
      onPointerLeave={() => setEmphasized(false)}
    >
      <GrokBotAnimatedMark
        seedId={botKey || roleName || 'empty-hero'}
        shape={resolved.shape}
        color={resolved.color}
        eyeColor="#FAF8F5"
        eyeStyle={resolved.eyeStyle}
        mouthStyle={resolved.mouthStyle}
        allowSemanticEyeOverride={true}
        state={mascotState}
        size={size}
        isPlaying={isActive}
        isStatic={false}
        isEmphasized={emphasized}
        isFollowingPointer={isActive}
        actionSignal={actionSignal}
        interactivePoke={false}
      />
      {starBadge && <GrokBotStarBadgeOverlay size={size} />}
      <GrokBotPlatformBadgeOverlay platformBadge={platformBadge} size={size} />
    </button>
  );
}

const workingStartMsByBotKey = new Map<string, number>();
const seenLearningOutcomeSeqByBotKey = new Map<string, number>();

export function formatWorkingElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins < 60) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, '0')}m`;
}

function hasMeaningfulLearningSave(outcome: BotLearningOutcomeSummary | null | undefined): outcome is BotLearningOutcomeSummary {
  if (!outcome || outcome.status !== 'completed') return false;
  return (
    (outcome.updatedSkills?.length ?? 0) > 0 ||
    (outcome.archivedSkills?.length ?? 0) > 0 ||
    outcome.memoryUpdated === true
  );
}

export type GrokWorkingFailure = {
  summary?: string;
  detail?: string | null;
};

export interface GrokWorkingSlotNoticeAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  tone?: 'default' | 'danger';
}

export interface GrokWorkingSlotNotice {
  id?: string;
  tone?: 'info' | 'warning' | 'danger';
  text: string;
  actions?: readonly GrokWorkingSlotNoticeAction[];
}

export interface GrokBotWorkingSlotProps {
  botKey: string;
  preset: GrokAvatarPreset;
  isBusy: boolean;
  isStreaming: boolean;
  activeToolName?: string | null;
  hasThinking?: boolean;
  queuedCount?: number;
  hasError?: boolean;
  isSending?: boolean;
  isRecovering?: boolean;
  isUploading?: boolean;
  isVoiceListening?: boolean;
  voiceLevel?: number;
  isTranscribing?: boolean;
  awaitingResponse?: boolean;
  awaitingSecurityApproval?: boolean;
  isLoadingHistory?: boolean;
  toolCount?: number;
  transientEvent?: MascotTransientEvent | null;
  startedAt?: number | null;
  activity?: BotActivity;
  learning?: BotLearningLiveState | null;
  onOpenLearnedSkills?: () => void;
  failure?: GrokWorkingFailure | null;
  /** C7：在 D2 固定 44px 状态槽内就地展示 admission 失败或 clear 提示，避免往消息流插拔节点。 */
  slotNotice?: GrokWorkingSlotNotice | null;
  /** D2：空闲时保留固定 44px 占位槽，防止每轮结束时列表内容下跳 50-60px（默认 true）。 */
  reserveSlot?: boolean;
  t: (zh: string, en: string) => string;
}

const PERMANENT_SLOT_STYLE = {
  minHeight: 44,
  padding: '4px 2px',
  boxSizing: 'border-box' as const,
  justifyContent: 'center' as const,
  animation: 'none',
};

const FAILURE_PLAYBACK_MS = 3200;
const SECURITY_ALERT_PULSE_MS = 2500;
const DANGER_NOTICE_ALERT_MS = 2200;
const LEARNING_CELEBRATE_MS = 2500;
const TRANSIENT_EVENT_MS = 1600;

function formatTransientEventLabel(
  event: MascotTransientEvent,
  t: (zh: string, en: string) => string,
): string {
  switch (event) {
    case 'approving':
      return t('已确认', 'Confirmed');
    case 'confused':
      return t('没太理解这个指令', 'Didn’t catch that');
    case 'celebrate':
      return t('太棒了！', 'Awesome!');
    case 'excited':
      return t('搞定啦！', 'All done!');
    case 'finished':
      return t('已完成', 'Done');
    case 'failed':
      return t('回复未完成', 'Reply incomplete');
    case 'notifying':
      return t('有新提醒', 'New notice');
    case 'alerting':
      return t('需要注意', 'Attention needed');
    case 'happy':
      return t('好心情', 'Happy');
    case 'playful':
      return t('互动中', 'Playful');
    case 'laughing':
      return t('哈哈', 'Haha');
    case 'angry':
      return t('有点小脾气', 'Hmph');
    case 'shy':
      return t('害羞了', 'Shy');
    case 'scared':
      return t('吓了一跳', 'Startled');
    case 'waking':
      return t('醒来啦', 'Waking up');
    case 'logo':
      return t('准备就绪', 'Ready');
    default:
      return '';
  }
}

export interface GrokBotFailureRowProps {
  botKey: string;
  preset: GrokAvatarPreset;
  summary?: string;
  detail?: string | null;
  inline?: boolean;
  t: (zh: string, en: string) => string;
}

export function GrokBotFailureRow({
  botKey,
  preset,
  summary,
  detail,
  inline = false,
  t,
}: GrokBotFailureRowProps) {
  const reducedMotion = useReducedMotion();
  const [emphasized, setEmphasized] = useState(false);
  const [showDetail, setShowDetail] = useState(false);
  const [playingFailure, setPlayingFailure] = useState<boolean>(() => !reducedMotion);
  const detailId = useId();
  const cleanDetail = detail?.trim() || '';
  const statusText = summary?.trim() || t('回复未完成', 'Reply incomplete');

  useEffect(() => {
    if (reducedMotion) {
      setPlayingFailure(false);
      return undefined;
    }
    setPlayingFailure(true);
    const timer = window.setTimeout(() => {
      setPlayingFailure(false);
    }, FAILURE_PLAYBACK_MS);
    return () => window.clearTimeout(timer);
  }, [botKey, summary, detail, reducedMotion]);

  return (
    <div
      className={`sand-activity-slot is-failed${inline ? ' is-inline' : ''}`}
      style={inline ? undefined : PERMANENT_SLOT_STYLE}
      aria-live={inline ? undefined : 'polite'}
      data-role="assistant"
      data-grok-state="failed"
      onPointerEnter={() => setEmphasized(true)}
      onPointerLeave={() => setEmphasized(false)}
    >
      <div className="sand-activity-mark">
        <GrokBotAnimatedMark
          seedId={botKey}
          shape={preset.shape}
          color={preset.color}
          eyeColor="#FAF8F5"
          eyeStyle={preset.eyeStyle}
          mouthStyle={preset.mouthStyle}
          allowSemanticEyeOverride={true}
          state="failed"
          size={36}
          isStatic={reducedMotion}
          isPlaying={!reducedMotion && playingFailure}
          isEmphasized={emphasized}
          interactivePoke={true}
        />
        <span className="sand-activity-mark-label">
          <span className="sand-activity-label-text">{statusText}</span>
          {cleanDetail ? (
            <button
              type="button"
              className="sand-activity-detail-toggle"
              aria-expanded={showDetail}
              aria-controls={detailId}
              onClick={() => setShowDetail((v) => !v)}
            >
              <span>{t('详情', 'Details')}</span>
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          ) : null}
        </span>
      </div>
      {cleanDetail && showDetail ? (
        <pre id={detailId} className="sand-activity-failure-detail">
          {cleanDetail}
        </pre>
      ) : null}
    </div>
  );
}

export function GrokBotWorkingSlot({
  botKey,
  preset,
  isBusy,
  isStreaming,
  activeToolName,
  hasThinking,
  queuedCount = 0,
  hasError = false,
  isSending = false,
  isRecovering = false,
  isUploading = false,
  isVoiceListening = false,
  voiceLevel,
  isTranscribing = false,
  awaitingResponse = false,
  awaitingSecurityApproval = false,
  isLoadingHistory = false,
  toolCount = 0,
  transientEvent = null,
  startedAt,
  activity,
  learning,
  onOpenLearnedSkills,
  failure = null,
  slotNotice = null,
  reserveSlot = true,
  t,
}: GrokBotWorkingSlotProps) {
  const reducedMotion = useReducedMotion();
  const isPreLlmWaiting =
    isBusy &&
    (isBotPreLlmPhase(activity?.phase) ||
      (Boolean(isSending) && !isBotLlmRunningPhase(activity?.phase) && activity?.phase !== 'stopping'));
  const activeBusy = isBusy && !isPreLlmWaiting;
  const normalizedToolCount =
    typeof toolCount === 'number' && Number.isFinite(toolCount) ? Math.max(0, Math.floor(toolCount)) : 0;

  const resolveStartMs = () => {
    if (typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0) {
      const clamped = Math.min(startedAt, Date.now());
      workingStartMsByBotKey.set(botKey, clamped);
      return clamped;
    }
    const cached = workingStartMsByBotKey.get(botKey);
    if (typeof cached === 'number' && Number.isFinite(cached) && cached > 0) {
      return cached;
    }
    const now = Date.now();
    if (activeBusy) workingStartMsByBotKey.set(botKey, now);
    return now;
  };

  const elapsedRef = useRef<HTMLSpanElement | null>(null);
  const elapsedSecRef = useRef<number>(
    activeBusy ? Math.max(0, Math.floor((Date.now() - resolveStartMs()) / 1000)) : 0,
  );
  const [finalElapsedSec, setFinalElapsedSec] = useState(0);
  const [finalToolCount, setFinalToolCount] = useState(0);
  const [settlementOutcome, setSettlementOutcome] = useState<'success' | 'stopped' | null>(null);
  const [settlementSeq, setSettlementSeq] = useState(0);
  const [settlingFadingOut, setSettlingFadingOut] = useState(false);
  const [learningOutcome, setLearningOutcome] = useState<BotLearningOutcomeSummary | null>(null);
  const [learningCelebrateActive, setLearningCelebrateActive] = useState(false);
  const [reflectionReadingPhase, setReflectionReadingPhase] = useState(false);
  const [emphasized, setEmphasized] = useState(false);
  const [pulseThinkingMorph, setPulseThinkingMorph] = useState(false);
  const [securityAlertPulse, setSecurityAlertPulse] = useState<boolean>(() => Boolean(awaitingSecurityApproval));
  const [prevSecurityApproval, setPrevSecurityApproval] = useState<{ botKey: string; active: boolean }>(() => ({
    botKey,
    active: Boolean(awaitingSecurityApproval),
  }));
  const incomingTransient: MascotTransientEvent | null =
    transientEvent && transientEvent !== 'none' ? transientEvent : null;
  const [transientExpired, setTransientExpired] = useState(false);
  const [prevTransientTrack, setPrevTransientTrack] = useState<{
    botKey: string;
    event: MascotTransientEvent | null;
  }>(() => ({
    botKey,
    event: incomingTransient,
  }));
  const [prevTrack, setPrevTrack] = useState<{
    botKey: string;
    wasActiveBusy: boolean;
    peakToolCount: number;
  }>(() => ({
    botKey,
    wasActiveBusy: activeBusy,
    peakToolCount: activeBusy ? normalizedToolCount : 0,
  }));

  const hasForegroundInteraction = Boolean(
    isBusy || isStreaming || isUploading || isVoiceListening || isTranscribing || awaitingSecurityApproval,
  );
  const activeFailure = !hasForegroundInteraction && failure ? failure : null;
  const hasActiveFailure = Boolean(activeFailure);
  const cleanNoticeText = slotNotice?.text?.trim() ?? '';
  const showSlotNotice = !hasForegroundInteraction && !activeFailure && cleanNoticeText.length > 0;
  const dangerNoticeKey =
    showSlotNotice && slotNotice?.tone === 'danger' ? `${botKey}:${slotNotice.id ?? cleanNoticeText}` : '';
  const [dangerAlertBurst, setDangerAlertBurst] = useState<boolean>(() => Boolean(dangerNoticeKey));
  const [prevDangerNoticeKey, setPrevDangerNoticeKey] = useState(dangerNoticeKey);

  // C2：在渲染期同步比较上一帧状态，彻底消除切换瞬间的一帧空白或错态闪烁。
  if (prevSecurityApproval.botKey !== botKey || prevSecurityApproval.active !== Boolean(awaitingSecurityApproval)) {
    const nextActive = Boolean(awaitingSecurityApproval);
    setPrevSecurityApproval({ botKey, active: nextActive });
    setSecurityAlertPulse(nextActive);
  }

  if (prevTransientTrack.botKey !== botKey || prevTransientTrack.event !== incomingTransient) {
    setPrevTransientTrack({ botKey, event: incomingTransient });
    setTransientExpired(false);
  }

  if (prevDangerNoticeKey !== dangerNoticeKey) {
    setPrevDangerNoticeKey(dangerNoticeKey);
    setDangerAlertBurst(Boolean(dangerNoticeKey));
  }

  if (prevTrack.botKey !== botKey) {
    setPrevTrack({ botKey, wasActiveBusy: activeBusy, peakToolCount: activeBusy ? normalizedToolCount : 0 });
    setSettlementOutcome(null);
    setFinalElapsedSec(0);
    setFinalToolCount(0);
    setSettlingFadingOut(false);
    setLearningOutcome(null);
    setLearningCelebrateActive(false);
  } else if (prevTrack.wasActiveBusy !== activeBusy) {
    if (activeBusy) {
      setPrevTrack({ botKey, wasActiveBusy: true, peakToolCount: normalizedToolCount });
      setSettlementOutcome(null);
      setFinalElapsedSec(0);
      setFinalToolCount(0);
      setSettlingFadingOut(false);
      setLearningOutcome(null);
      setLearningCelebrateActive(false);
    } else if (
      !isPreLlmWaiting &&
      !isRecovering &&
      !hasActiveFailure &&
      !hasError &&
      activity?.phase !== 'failed'
    ) {
      const finalStartMs = workingStartMsByBotKey.get(botKey);
      const finalSec =
        typeof finalStartMs === 'number' && Number.isFinite(finalStartMs) && finalStartMs > 0
          ? Math.max(0, Math.floor((Date.now() - finalStartMs) / 1000))
          : elapsedSecRef.current;
      const settledTools = Math.max(prevTrack.peakToolCount, normalizedToolCount);
      setPrevTrack({ botKey, wasActiveBusy: false, peakToolCount: 0 });
      setFinalElapsedSec(finalSec);
      setFinalToolCount(settledTools);
      setSettlementOutcome(activity?.phase === 'stopped' ? 'stopped' : 'success');
      setSettlingFadingOut(false);
      setSettlementSeq((seq) => seq + 1);
    } else {
      setPrevTrack({ botKey, wasActiveBusy: false, peakToolCount: 0 });
      setSettlementOutcome(null);
      setFinalElapsedSec(0);
      setFinalToolCount(0);
      setSettlingFadingOut(false);
    }
  } else if (activeBusy && normalizedToolCount > prevTrack.peakToolCount) {
    setPrevTrack({ botKey, wasActiveBusy: true, peakToolCount: normalizedToolCount });
  } else if (
    settlementOutcome !== null &&
    (isPreLlmWaiting || isRecovering || hasActiveFailure || hasError || activity?.phase === 'failed')
  ) {
    setSettlementOutcome(null);
    setFinalElapsedSec(0);
    setFinalToolCount(0);
    setSettlingFadingOut(false);
  }

  const activeTransientEvent: MascotTransientEvent | null =
    incomingTransient && !transientExpired ? incomingTransient : null;

  useEffect(() => {
    if (isPreLlmWaiting) {
      workingStartMsByBotKey.delete(botKey);
      elapsedSecRef.current = 0;
      return undefined;
    }
    if (isBusy) {
      const startMs = resolveStartMs();
      const update = () => {
        const nextSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
        elapsedSecRef.current = nextSec;
        const nextText = formatWorkingElapsed(nextSec);
        if (elapsedRef.current && elapsedRef.current.textContent !== nextText) {
          elapsedRef.current.textContent = nextText;
        }
      };
      update();
      const timer = window.setInterval(update, 250);
      return () => window.clearInterval(timer);
    }
    workingStartMsByBotKey.delete(botKey);
    if (!settlementOutcome) {
      elapsedSecRef.current = 0;
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isBusy, isPreLlmWaiting, startedAt, botKey, settlementOutcome]);

  useEffect(() => {
    if (!settlementOutcome) return undefined;
    const fadeTimer = reducedMotion
      ? undefined
      : window.setTimeout(() => {
          setSettlingFadingOut(true);
        }, 1200);
    const settleTimer = window.setTimeout(() => {
      elapsedSecRef.current = 0;
      setSettlementOutcome(null);
      setFinalElapsedSec(0);
      setFinalToolCount(0);
      setSettlingFadingOut(false);
    }, 1450);
    return () => {
      if (fadeTimer !== undefined) window.clearTimeout(fadeTimer);
      window.clearTimeout(settleTimer);
    };
  }, [settlementOutcome, settlementSeq, reducedMotion]);

  // 跟踪静默自学习结果：仅在真正保存了新技能、归档了过期技能或更新记忆时短暂展示 celebrate/proud 气泡，
  // "Nothing to save" 或被抢占/取消则静默收起，绝不打扰前台用户。
  useEffect(() => {
    const outcome = learning?.lastOutcome ?? null;
    if (!outcome) return undefined;
    const prevSeq = seenLearningOutcomeSeqByBotKey.get(botKey);
    if (prevSeq === outcome.seq) return undefined;
    seenLearningOutcomeSeqByBotKey.set(botKey, outcome.seq);
    const finishedMs = Date.parse(outcome.finishedAt);
    const isFresh = Number.isFinite(finishedMs) ? Date.now() - finishedMs <= 12_000 : true;
    if (!isBusy && isFresh && hasMeaningfulLearningSave(outcome)) {
      setLearningOutcome(outcome);
      setLearningCelebrateActive((outcome.updatedSkills?.length ?? 0) > 0);
      return undefined;
    }
    setLearningOutcome(null);
    setLearningCelebrateActive(false);
    return undefined;
  }, [botKey, isBusy, learning?.lastOutcome]);

  useEffect(() => {
    if (!learningOutcome) return undefined;
    const outcomeSeq = learningOutcome.seq;
    const hasNewOrUpdatedSkills = (learningOutcome.updatedSkills?.length ?? 0) > 0;
    const celebrateTimer = hasNewOrUpdatedSkills
      ? window.setTimeout(() => {
          setLearningCelebrateActive(false);
        }, LEARNING_CELEBRATE_MS)
      : undefined;
    const clearTimer = window.setTimeout(() => {
      setLearningOutcome((current) => (current?.seq === outcomeSeq ? null : current));
      setLearningCelebrateActive(false);
    }, 8000);
    return () => {
      if (celebrateTimer !== undefined) window.clearTimeout(celebrateTimer);
      window.clearTimeout(clearTimer);
    };
  }, [learningOutcome]);

  useEffect(() => {
    if (!securityAlertPulse) return undefined;
    const timer = window.setTimeout(() => {
      setSecurityAlertPulse(false);
    }, SECURITY_ALERT_PULSE_MS);
    return () => window.clearTimeout(timer);
  }, [securityAlertPulse, botKey]);

  useEffect(() => {
    if (!incomingTransient) return undefined;
    const timer = window.setTimeout(() => {
      setTransientExpired(true);
    }, TRANSIENT_EVENT_MS);
    return () => window.clearTimeout(timer);
  }, [incomingTransient, botKey]);

  useEffect(() => {
    if (!dangerAlertBurst) return undefined;
    const timer = window.setTimeout(() => {
      setDangerAlertBurst(false);
    }, DANGER_NOTICE_ALERT_MS);
    return () => window.clearTimeout(timer);
  }, [dangerAlertBurst, dangerNoticeKey]);

  const isPhaseLed =
    isBusy &&
    (isPreLlmWaiting ||
      activity?.phase === 'queued' ||
      activity?.phase === 'preparing' ||
      activity?.phase === 'compacting' ||
      activity?.phase === 'interrupting' ||
      activity?.phase === 'stopping');
  // Settled stops and pending Webhook stop sync stay visible without a spinner;
  // failures render via activeFailure or the failed turn's inline GrokBotFailureRow.
  const settledActivity =
    !isBusy && (activity?.phase === 'stopped' || (activity?.webhookStopPending && activity?.phase !== 'failed'))
      ? activity : null;

  const hasHigherPriorityLiveState = Boolean(
    hasForegroundInteraction ||
      isRecovering ||
      isLoadingHistory ||
      awaitingResponse ||
      activeTransientEvent ||
      showSlotNotice ||
      settlementOutcome ||
      settledActivity ||
      activeFailure,
  );

  const isReflecting = !hasHigherPriorityLiveState && Boolean(learning?.active);
  const showLearningOutcome = !hasHigherPriorityLiveState && !isReflecting && Boolean(learningOutcome);

  useEffect(() => {
    if (!isReflecting || learning?.phase === 'writing') {
      setReflectionReadingPhase(false);
      return undefined;
    }
    const timer = window.setInterval(() => {
      setReflectionReadingPhase(prev => !prev);
    }, 4500);
    return () => window.clearInterval(timer);
  }, [isReflecting, learning?.phase]);

  useEffect(() => {
    if (!isBusy || isStreaming || activeToolName || isPhaseLed || awaitingResponse) {
      setPulseThinkingMorph(false);
      return undefined;
    }
    // Animate the selected avatar, with periodic thinking-dot morphs during long reasoning pauses.
    const cycle = window.setInterval(() => {
      setPulseThinkingMorph(prev => !prev);
    }, 4200);
    return () => window.clearInterval(cycle);
  }, [isBusy, isStreaming, activeToolName, isPhaseLed, awaitingResponse]);

  if (activeFailure) {
    return <GrokBotFailureRow botKey={botKey} preset={preset} {...activeFailure} t={t} />;
  }

  if (showSlotNotice && slotNotice) {
    const isDangerNotice = slotNotice.tone === 'danger';
    const noticeMascotState: GrokMascotState = isDangerNotice
      ? resolveUnifiedMascotState({ dangerAlertActive: dangerAlertBurst })
      : 'idle';
    return (
      <div
        className="sand-activity-slot is-notice"
        style={{
          ...PERMANENT_SLOT_STYLE,
          transition: reducedMotion ? 'none' : 'opacity 200ms ease',
        }}
        data-role="assistant"
        data-grok-state={noticeMascotState}
        data-slot-notice-id={slotNotice.id}
      >
        <div className="sand-activity-notice-row">
          {isDangerNotice ? (
            <GrokBotAnimatedMark
              seedId={`${botKey}_notice`}
              shape={preset.shape}
              color={preset.color}
              eyeColor="#FAF8F5"
              eyeStyle={preset.eyeStyle}
              mouthStyle={preset.mouthStyle}
              allowSemanticEyeOverride={true}
              state={noticeMascotState}
              size={28}
              isStatic={reducedMotion}
              isPlaying={!reducedMotion && dangerAlertBurst}
              interactivePoke={false}
            />
          ) : null}
          <div
            className="bot-chat-system-notice"
            role={isDangerNotice ? 'alert' : 'status'}
            style={{
              alignSelf: 'flex-start',
              minHeight: 34,
              padding: '4px 12px',
              ...(isDangerNotice
                ? {
                    borderColor: 'color-mix(in srgb, var(--color-danger, var(--danger)) 36%, var(--color-line, var(--line)))',
                    color: 'var(--color-danger, var(--danger))',
                  }
                : {}),
            }}
          >
            <span>{cleanNoticeText}</span>
            {slotNotice.actions?.map((action, idx) => (
              <button
                key={`${action.label}-${idx}`}
                type="button"
                className={`hub-outline-btn${action.tone === 'danger' ? ' danger' : ''}`}
                disabled={action.disabled}
                onClick={action.onClick}
              >
                {action.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const isIdle =
    !hasForegroundInteraction &&
    !isRecovering &&
    !isLoadingHistory &&
    !awaitingResponse &&
    !activeTransientEvent &&
    !settlementOutcome &&
    !settledActivity &&
    !isReflecting &&
    !showLearningOutcome;

  if (isIdle) {
    if (!reserveSlot) return null;
    return (
      <div
        className="sand-activity-slot is-idle"
        style={{
          ...PERMANENT_SLOT_STYLE,
          height: 44,
          opacity: 0,
          pointerEvents: 'none',
          transition: reducedMotion ? 'none' : 'opacity 200ms ease',
        }}
        data-role="assistant"
        data-grok-state="idle"
        aria-hidden="true"
      />
    );
  }

  const isStopping = activity?.phase === 'stopping';
  const isAwaitingUserAnswer =
    Boolean(awaitingResponse) &&
    !isStopping &&
    !awaitingSecurityApproval &&
    !isUploading &&
    !isTranscribing &&
    !isVoiceListening;
  const isSettledOnly =
    Boolean(settledActivity) &&
    !hasForegroundInteraction &&
    !isRecovering &&
    !isLoadingHistory &&
    !awaitingResponse &&
    !activeTransientEvent;

  const mascotState: GrokMascotState = isSettledOnly
    ? 'idle'
    : resolveUnifiedMascotState({
        isStopping,
        activityPhase: activity?.phase ?? null,
        awaitingSecurityApproval: Boolean(awaitingSecurityApproval),
        alertPulseActive: securityAlertPulse,
        dangerAlertActive: false,
        isUploading: Boolean(isUploading),
        isTranscribing: Boolean(isTranscribing),
        isVoiceListening: Boolean(isVoiceListening),
        voiceLevel,
        isSpeakingTts: false,
        hasCustomMouth: normalizeMouthStyle(preset.mouthStyle) !== 'none',
        isStreaming: Boolean(isStreaming),
        isBusy: Boolean(isBusy),
        isPreLlmWaiting,
        activeToolName: isPhaseLed ? null : activeToolName,
        isSpawning: false,
        pulseThinkingMorph: pulseThinkingMorph && !activeToolName && !isStreaming && !isPhaseLed,
        isLoadingHistory: Boolean(isLoadingHistory),
        isRecovering: Boolean(isRecovering),
        awaitingResponse: Boolean(awaitingResponse),
        transientEvent: activeTransientEvent,
        settlementOutcome,
        elapsedSeconds: finalElapsedSec,
        toolCount: settlementOutcome ? Math.max(finalToolCount, normalizedToolCount) : normalizedToolCount,
        learningActive: isReflecting,
        learningPhase: learning?.phase ?? null,
        learningMode: learning?.mode ?? null,
        reflectionReadingPhase,
        learningSavedOutcome: showLearningOutcome,
        learningSavedNewSkill: learningCelebrateActive,
      });

  const statusText = (() => {
    if (isStopping && activity) return botActivityText(activity, t);
    if (awaitingSecurityApproval) return t('等待安全确认…', 'Awaiting security approval…');
    if (isUploading) return t('正在上传文件…', 'Uploading…');
    if (isTranscribing) return t('正在识别语音…', 'Transcribing…');
    if (isVoiceListening) return t('正在聆听…', 'Listening…');
    if (awaitingResponse) return t('等待你的选择…', 'Waiting for your answer…');
    if (isStreaming) return t('正在回复…', 'Replying…');

    if (isBusy) {
      if (isSending) return t('发送中', 'Sending');
      if (isPhaseLed && activity) return botActivityText(activity, t);
      const tool = (activeToolName || '').trim();
      if (tool) {
        const lower = tool.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
        if (/upload|center_file_upload|attach/.test(lower)) {
          return `${t('正在上传', 'Uploading')} · ${tool}`;
        }
        if (/search|grep|glob|find|web_search|query|recall|lookup/.test(lower)) {
          return `${t('正在搜索', 'Searching')} · ${tool}`;
        }
        if (/write|edit|patch|create|save|update|append|format/.test(lower)) {
          return `${t('正在编写', 'Writing')} · ${tool}`;
        }
        if (/send|message|notify|post|reply|mail_send|dispatch/.test(lower)) {
          return `${t('正在发送', 'Sending')} · ${tool}`;
        }
        if (/receive|fetch|download|pull|sync|get_mail|list_mail|calendar_list|gmail_get|gmail_list|read_mail|inbox|mail/.test(lower)) {
          return `${t('正在获取', 'Receiving')} · ${tool}`;
        }
        if (/subagent|spawn|delegate|invoke_subagent|swarm/.test(lower)) {
          return `${t('正在协同处理', 'Delegating')} · ${tool}`;
        }
        if (/shower|android_apps/.test(lower)) {
          return `${t('正在操作屏幕', 'Controlling screen')} · ${tool}`;
        }
        if (/bash|exec|shell|cmd|(?:^|[^a-z])run(?:$|[^a-z]|ning|ner|s)|terminal|script|build|install|test|compile/.test(lower)) {
          return `${t('正在执行命令', 'Running command')} · ${tool}`;
        }
        if (/wait|sleep|poll|watch/.test(lower)) {
          return `${t('正在等待', 'Waiting')} · ${tool}`;
        }
        if (/read|view|(?:^|[^a-z])(?:cat|ls)(?:$|[^a-z])|browse|open|inspect/.test(lower)) {
          return `${t('正在读取', 'Reading')} · ${tool}`;
        }
        return `${t('正在调用工具', 'Using tool')} · ${tool}`;
      }
      if (hasThinking) {
        return t('正在深入思考…', 'Thinking…');
      }
      if (!activity && queuedCount > 0) {
        return t('正在等待…', 'Waiting…');
      }
      return t('正在思考…', 'Working…');
    }

    if (isRecovering) return t('正在恢复连接…', 'Reconnecting…');
    if (isLoadingHistory) return t('正在加载历史消息…', 'Loading history…');
    if (activeTransientEvent) return formatTransientEventLabel(activeTransientEvent, t);
    if (settledActivity) return botActivityText(settledActivity, t);
    if (settlementOutcome === 'stopped') return t('已停止', 'Stopped');
    if (settlementOutcome) return t('已完成', 'Done');
    if (isReflecting) {
      if (learning?.phase === 'writing') {
        if (learning.toolName === 'memory') {
          return t('正在沉淀长期记忆…', 'Saving memory…');
        }
        if (learning.mode === 'curate') {
          return t('正在归档与精简技能…', 'Consolidating skills…');
        }
        return t('正在提炼新技能…', 'Writing learned skill…');
      }
      if (learning?.mode === 'curate') {
        return t('正在静默整理技能库…', 'Curating skills…');
      }
      if (learning?.mode === 'learn') {
        return t('正在总结学习经验…', 'Synthesizing skill…');
      }
      return t('空闲静默复盘中…', 'Reflecting while idle…');
    }
    if (showLearningOutcome && learningOutcome) {
      const updated = learningOutcome.updatedSkills ?? [];
      const archived = learningOutcome.archivedSkills ?? [];
      if (updated.length > 0) {
        const preview = updated.slice(0, 2).join(t('、', ', '));
        const suffix = updated.length > 2 ? t(` 等 ${updated.length} 项`, ` +${updated.length - 2}`) : '';
        return t(`✨ 已习得/更新技能 ${preview}${suffix}`, `✨ Learned/updated skill ${preview}${suffix}`);
      }
      if (archived.length > 0) {
        return t(`✨ 已整理归档 ${archived.length} 项过期技能`, `✨ Archived ${archived.length} stale skill(s)`);
      }
      return t('✨ 已沉淀新的长期记忆', '✨ Saved long-term memory');
    }
    return t('已完成', 'Done');
  })();

  const canInspectSkills =
    showLearningOutcome &&
    Boolean(onOpenLearnedSkills) &&
    ((learningOutcome?.updatedSkills?.length ?? 0) > 0 || (learningOutcome?.archivedSkills?.length ?? 0) > 0);

  const isShowingSettlement =
    Boolean(settlementOutcome) &&
    !hasForegroundInteraction &&
    !isRecovering &&
    !isLoadingHistory &&
    !awaitingResponse &&
    !activeTransientEvent;

  const isShimmeringLabel = Boolean(
    !isAwaitingUserAnswer &&
      !awaitingSecurityApproval &&
      (isBusy ||
        isStreaming ||
        isUploading ||
        isVoiceListening ||
        isTranscribing ||
        isRecovering ||
        isLoadingHistory ||
        isReflecting),
  );

  const shouldPlayMark =
    !reducedMotion &&
    (hasForegroundInteraction ||
      isRecovering ||
      isLoadingHistory ||
      awaitingResponse ||
      Boolean(activeTransientEvent) ||
      (Boolean(settlementOutcome) && settlementOutcome !== 'stopped') ||
      isReflecting ||
      showLearningOutcome);

  return (
    <div
      className={`sand-activity-slot${isShowingSettlement || isSettledOnly ? ' is-settling' : ''}${isReflecting || showLearningOutcome ? ' is-reflecting' : ''}`}
      style={{
        ...PERMANENT_SLOT_STYLE,
        height: 44,
        opacity: isShowingSettlement && settlingFadingOut ? 0 : 1,
        transition: reducedMotion ? 'none' : 'opacity 220ms ease',
      }}
      data-role="assistant"
      data-grok-state={mascotState}
      aria-live="polite"
      onPointerEnter={() => setEmphasized(true)}
      onPointerLeave={() => setEmphasized(false)}
    >
      <div className="sand-activity-mark">
        <GrokBotAnimatedMark
          seedId={botKey}
          shape={preset.shape}
          color={preset.color}
          eyeColor="#FAF8F5"
          eyeStyle={preset.eyeStyle}
          mouthStyle={preset.mouthStyle}
          allowSemanticEyeOverride={true}
          state={mascotState}
          size={36}
          isStatic={reducedMotion}
          isPlaying={shouldPlayMark}
          isEmphasized={emphasized}
          isTalking={mascotState === 'streaming' && normalizeMouthStyle(preset.mouthStyle) !== 'none'}
          interactivePoke={true}
        />
        <span className="sand-activity-mark-label">
          <span className={`sand-activity-label-text${isShimmeringLabel ? ' is-shimmering' : ''}`}>
            {statusText}
            {activity?.webhookStopPending && !isPhaseLed && !settledActivity
              ? t(' · Webhook停止待同步', ' · Webhook stop awaiting sync') : null}
          </span>
          {canInspectSkills ? (
            <button
              type="button"
              className="sand-activity-learn-link"
              onClick={() => {
                setLearningOutcome(null);
                setLearningCelebrateActive(false);
                onOpenLearnedSkills?.();
              }}
            >
              {t('查看', 'View')}
            </button>
          ) : null}
          {!isPreLlmWaiting && !isAwaitingUserAnswer && !awaitingSecurityApproval && (isBusy || ((isShowingSettlement || isSettledOnly) && finalElapsedSec > 0)) && (
            <span ref={elapsedRef} className="sand-activity-elapsed">
              {formatWorkingElapsed(isBusy ? elapsedSecRef.current : finalElapsedSec)}
            </span>
          )}
        </span>
      </div>
    </div>
  );
}
