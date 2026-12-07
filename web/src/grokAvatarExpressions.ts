import type { BotAvatarEyeStyle, BotAvatarMouthStyle } from '../../center-contract/index.js';

export type { BotAvatarEyeStyle, BotAvatarMouthStyle };

export interface GrokStyleOption<T extends string> {
  readonly id: T;
  readonly labelZh: string;
  readonly labelEn: string;
}

export const GROK_EYE_STYLE_LIST: ReadonlyArray<GrokStyleOption<BotAvatarEyeStyle>> = [
  { id: 'auto', labelZh: '原生', labelEn: 'Auto' }, // i18n-ok
  { id: 'happy', labelZh: '笑眼', labelEn: 'Happy' }, // i18n-ok
  { id: 'sleepy', labelZh: '满足', labelEn: 'Content' }, // i18n-ok
  { id: 'squinted', labelZh: '眯眼', labelEn: 'Squinted' }, // i18n-ok
  { id: 'surprised', labelZh: '惊喜', labelEn: 'Wide' }, // i18n-ok
  { id: 'inspecting', labelZh: '大小眼', labelEn: 'Curious' }, // i18n-ok
  { id: 'calm', labelZh: '温柔', labelEn: 'Calm' }, // i18n-ok
  { id: 'confused', labelZh: '呆萌', labelEn: 'Confused' }, // i18n-ok
  { id: 'sad', labelZh: '委屈', labelEn: 'Downcast' }, // i18n-ok
  { id: 'wink', labelZh: '眨眼', labelEn: 'Wink' }, // i18n-ok
  { id: 'lashes', labelZh: '睫毛笑眼', labelEn: 'Lashes' }, // i18n-ok
  { id: 'relieved', labelZh: '松口气', labelEn: 'Relieved' }, // i18n-ok
  { id: 'half', labelZh: '半睁眼', labelEn: 'Unamused' }, // i18n-ok
  { id: 'star', labelZh: '星星眼', labelEn: 'Starry' }, // i18n-ok
  { id: 'cyclops', labelZh: '独眼', labelEn: 'Cyclops' }, // i18n-ok
  { id: 'cyclops_up', labelZh: '独眼向上', labelEn: 'Cyclops Up' }, // i18n-ok
];

export const GROK_MOUTH_STYLE_LIST: ReadonlyArray<GrokStyleOption<BotAvatarMouthStyle>> = [
  { id: 'none', labelZh: '无嘴', labelEn: 'None' }, // i18n-ok
  { id: 'smile', labelZh: '浅笑', labelEn: 'Smile' }, // i18n-ok
  { id: 'smirk', labelZh: '坏笑', labelEn: 'Smirk' }, // i18n-ok
  { id: 'oh', labelZh: '小 O 嘴', labelEn: 'Oh' }, // i18n-ok
  { id: 'grin', labelZh: '大笑', labelEn: 'Grin' }, // i18n-ok
  { id: 'flat', labelZh: '淡定', labelEn: 'Flat' }, // i18n-ok
  { id: 'unsure', labelZh: '迟疑', labelEn: 'Unsure' }, // i18n-ok
  { id: 'frown', labelZh: '撇嘴', labelEn: 'Frown' }, // i18n-ok
  { id: 'shock', labelZh: '震惊', labelEn: 'Shock' }, // i18n-ok
  { id: 'tiny', labelZh: '小嘴', labelEn: 'Tiny' }, // i18n-ok
];

const EYE_STYLE_SET = new Set<string>(GROK_EYE_STYLE_LIST.map((item) => item.id));
const MOUTH_STYLE_SET = new Set<string>(GROK_MOUTH_STYLE_LIST.map((item) => item.id));

export function normalizeEyeStyle(value?: string | null): BotAvatarEyeStyle {
  if (typeof value !== 'string') return 'auto';
  const normalized = value.trim().toLowerCase();
  return EYE_STYLE_SET.has(normalized) ? (normalized as BotAvatarEyeStyle) : 'auto';
}

export function normalizeMouthStyle(value?: string | null): BotAvatarMouthStyle {
  if (typeof value !== 'string') return 'none';
  const normalized = value.trim().toLowerCase();
  return MOUTH_STYLE_SET.has(normalized) ? (normalized as BotAvatarMouthStyle) : 'none';
}

export function hasCustomAvatarExpression(
  avatar?: { eyeStyle?: string | null; mouthStyle?: string | null } | null,
): boolean {
  if (!avatar) return false;
  return normalizeEyeStyle(avatar.eyeStyle) !== 'auto' || normalizeMouthStyle(avatar.mouthStyle) !== 'none';
}

/**
 * Un-blinked canonical eye bottom (in face model radians, negative = downward from eye center 0)
 * matching `mi` in grokMascotEngine.ts so the mouth stays rock-steady during blinks and glides
 * smoothly across eye expression transitions.
 */
export const GROK_EYE_BASE_BOTTOM: Readonly<Record<string, number>> = {
  neutral: -0.285,
  happy: -0.141,
  surprised: -0.43,
  inspecting: -0.27,
  sad: -0.236,
  sleepy: -0.143,
  squinted: -0.13,
  calm: -0.247,
  confused: -0.291,
  wink: -0.285,
  lashes: -0.155,
  relieved: -0.185,
  half: -0.235,
  star: -0.205,
  cyclops: -0.275,
  cyclops_up: -0.175,
};

export function getEyeBaseBottom(faceName?: string | null): number {
  if (!faceName) return GROK_EYE_BASE_BOTTOM.neutral;
  const value = GROK_EYE_BASE_BOTTOM[faceName];
  return typeof value === 'number' ? value : GROK_EYE_BASE_BOTTOM.neutral;
}

export interface MouthPoint {
  x: number;
  y: number;
}

export interface BodyMouthCorridor {
  /** Base horizontal mouth scale relative to canonical face space. */
  baseScaleX: number;
  /** Base vertical mouth scale relative to canonical face space. */
  baseScaleY: number;
  /** Vertical center of the eyes in the body's face coordinate space. */
  eyeCenterY: number;
  /** Minimum allowed eye-to-mouth vertical gap in body face space. */
  minGap: number;
  /** Upper bound for resting mouth bottom on non-surprised eyes (prevents mouth hanging low). */
  nonSurprisedCapY: number;
  /** Structural resting chin floor (used for tall surprised eyes and tight chins). */
  structuralChinRestY: number;
  /** Structural max-jaw chin floor (strictly inside wrapY0/chin so wrap clamp never fires). */
  structuralChinOpenY: number;
  /** Anchor offset subtracted when passing points to projectFace with shiftY=0 (plAnchor for wrap). */
  projectOffsetY: number;
  /** Safe half-width available at body face coordinate y. */
  maxHalfWidthAt: (y: number) => number;
}

export interface SvgTreeNode {
  tag: string;
  attrs: Record<string, string | number>;
  children: SvgTreeNode[];
}

export interface MouthAppendDeps {
  svgNode: (tag: string, attrs: Record<string, string | number>, children?: SvgTreeNode[]) => SvgTreeNode;
  rotationMatrix: (quat: number[]) => number[];
  rotateVector: (matrix: number[], vec: [number, number, number]) => [number, number, number];
  visibleSphereLoop: (vectors: [number, number, number][], centerAngle: number) => unknown;
  clipSphereSquash: (loop: unknown, squash: [number, number]) => unknown;
  spherePath: (loop: unknown, project: (pt: [number, number]) => string, radius: number) => string;
  spritePose: (frame: unknown, resolution: number) => unknown;
  bodyModel: (body: string) => unknown;
  projectFace: (
    model: unknown,
    pose: unknown,
    spriteSize: number,
    face: { loops: MouthPoint[][]; shiftY: number },
  ) => number[][];
  polygonPath: (paths: number[][]) => string;
  spriteTransform: (frame: unknown, resolution: number, scaledSprite: number, sprite: number) => [number, number, number, number];
  getCorridor: (body: string) => BodyMouthCorridor | null;
}

const EYE_GLYPH_VIEWBOX = '16 26 68 48';
const MOUTH_GLYPH_VIEWBOX = '16 6 68 40';
const EYE_LON = 0.3209;
const SPEECH_PHRASE_DURATION = 2.55;

const BASE_SPEECH_BEATS: ReadonlyArray<readonly [number, number, number]> = [
  [0.13, 0.8, 0.0062],
  [0.34, 0.62, 0.0058],
  [0.57, 0.96, 0.0064],
  [0.82, 0.58, 0.0056],
  [1.37, 0.7, 0.006],
  [1.59, 1.0, 0.0064],
  [1.84, 0.56, 0.0058],
  [2.12, 0.93, 0.0062],
];

const MOUTH_OPTICAL_DROP: Readonly<Record<BotAvatarMouthStyle, number>> = {
  none: 0,
  flat: 0.016,
  tiny: 0.014,
  frown: 0.004,
  smile: 0.003,
  unsure: 0.002,
  grin: 0,
  shock: 0,
  smirk: 0,
  oh: 0,
};

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function roundCoord(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Natural continuous talking jaw cadence in [0, 1].
 * Cycle 0 (0..2.55s) matches the 2-phrase preview rhythm; subsequent cycles
 * modulate beat timing and amplitude gently so long streaming/TTS feels alive.
 */
export function computeSpeechJaw(timeSeconds: number): number {
  if (!Number.isFinite(timeSeconds) || timeSeconds < 0) return 0;
  const cycle = Math.floor(timeSeconds / SPEECH_PHRASE_DURATION);
  const localT = timeSeconds - cycle * SPEECH_PHRASE_DURATION;
  let jaw = 0;
  for (let i = 0; i < BASE_SPEECH_BEATS.length; i++) {
    const [baseBeat, baseStrength, variance] = BASE_SPEECH_BEATS[i];
    const jitter = cycle === 0 ? 0 : Math.sin(cycle * 2.3 + i * 1.7) * 0.03;
    const gain = cycle === 0 ? 1 : 0.84 + 0.16 * Math.cos(cycle * 1.9 + i * 2.1);
    const dt = localT - (baseBeat + jitter);
    jaw += baseStrength * gain * Math.exp(-(dt * dt) / variance);
  }
  return clamp(jaw, 0, 1);
}

/**
 * Builds a constant-thickness rounded-cap closed contour around a left-to-right spine.
 * `jawOpenAt(s)` drops ONLY the bottom edge downward so talking never raises the upper lip.
 */
function buildRoundedStrokeLoop(
  spine: ReadonlyArray<MouthPoint>,
  halfThickness: number,
  jawOpenAt?: (s: number) => number,
): MouthPoint[] {
  const n = spine.length;
  if (n < 2) return [];
  const normals: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const prev = spine[Math.max(0, i - 1)];
    const next = spine[Math.min(n - 1, i + 1)];
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const len = Math.hypot(dx, dy) || 1;
    // Left-to-right spine (dx > 0) => (-dy/len, dx/len) points upward.
    normals.push([-dy / len, dx / len]);
  }

  const loop: MouthPoint[] = [];
  for (let i = 0; i < n; i++) {
    const p = spine[i];
    const [nx, ny] = normals[i];
    loop.push({ x: p.x + nx * halfThickness, y: p.y + ny * halfThickness });
  }

  // Right semicircular cap: +normal -> +tangent -> -normal
  const last = spine[n - 1];
  const [lnx, lny] = normals[n - 1];
  const rightStart = Math.atan2(lny, lnx);
  const capSteps = 8;
  for (let k = 1; k < capSteps; k++) {
    const ang = rightStart - (k / capSteps) * Math.PI;
    loop.push({
      x: last.x + Math.cos(ang) * halfThickness,
      y: last.y + Math.sin(ang) * halfThickness,
    });
  }

  // Lower contour right -> left (with optional downward jaw drop)
  for (let i = n - 1; i >= 0; i--) {
    const p = spine[i];
    const [nx, ny] = normals[i];
    const s = -1 + (2 * i) / (n - 1);
    const drop = jawOpenAt ? Math.max(0, jawOpenAt(s)) : 0;
    loop.push({
      x: p.x - nx * halfThickness,
      y: p.y - ny * halfThickness - drop,
    });
  }

  // Left semicircular cap: -normal -> -tangent -> +normal
  const first = spine[0];
  const [fnx, fny] = normals[0];
  const leftStart = Math.atan2(fny, fnx) - Math.PI;
  for (let k = 1; k < capSteps; k++) {
    const ang = leftStart - (k / capSteps) * Math.PI;
    loop.push({
      x: first.x + Math.cos(ang) * halfThickness,
      y: first.y + Math.sin(ang) * halfThickness,
    });
  }

  return loop;
}

function normalizeLoopTopToZero(loop: MouthPoint[]): MouthPoint[] {
  if (loop.length === 0) return loop;
  let maxY = -Infinity;
  for (let i = 0; i < loop.length; i++) {
    if (loop[i].y > maxY) maxY = loop[i].y;
  }
  if (!Number.isFinite(maxY) || maxY === 0) return loop;
  return loop.map((pt) => ({ x: pt.x, y: pt.y - maxY }));
}

function sampleSpine(steps: number, fn: (s: number) => MouthPoint): MouthPoint[] {
  const pts: MouthPoint[] = [];
  for (let i = 0; i <= steps; i++) {
    pts.push(fn(-1 + (2 * i) / steps));
  }
  return pts;
}

/**
 * Generates a top-anchored (`max(y) === 0`) canonical mouth polygon in face model radians.
 * All 7 visible styles are bold filled single-ink loops that stay crisp at 32px and open
 * strictly downward when `jaw > 0` so talking never pushes the upper lip toward the eyes.
 */
export function buildCanonicalMouthLoop(style: BotAvatarMouthStyle, jawInput = 0): MouthPoint[] {
  const kind = normalizeMouthStyle(style);
  if (kind === 'none') return [];
  const jaw = Number.isFinite(jawInput) ? clamp(jawInput, 0, 1) : 0;

  if (kind === 'oh') {
    const rx = 0.088 + 0.044 * jaw;
    const ry = 0.09 + 0.062 * jaw;
    const loop: MouthPoint[] = [];
    const segs = 48;
    for (let k = 0; k < segs; k++) {
      const ang = Math.PI / 2 - (k / segs) * Math.PI * 2;
      loop.push({
        x: rx * Math.cos(ang),
        y: -ry + ry * Math.sin(ang),
      });
    }
    return loop;
  }

  if (kind === 'grin') {
    const w = 0.222 + 0.014 * jaw;
    const c = 0.038;
    const depth = 0.178 + 0.118 * jaw;
    const loop: MouthPoint[] = [];
    const topSteps = 14;
    for (let k = 0; k <= topSteps; k++) {
      const u = -1 + (2 * k) / topSteps;
      loop.push({ x: (w - c) * u, y: -0.016 * (1 - u * u) });
    }
    const cornerSteps = 6;
    for (let k = 1; k < cornerSteps; k++) {
      const ang = Math.PI / 2 - (k / cornerSteps) * (Math.PI / 2);
      loop.push({ x: w - c + c * Math.cos(ang), y: -c + c * Math.sin(ang) });
    }
    const bellySteps = 20;
    for (let k = 0; k <= bellySteps; k++) {
      const phi = (k / bellySteps) * Math.PI;
      loop.push({
        x: w * Math.cos(phi),
        y: -c - (depth - c) * Math.pow(Math.sin(phi), 1.15),
      });
    }
    for (let k = 1; k < cornerSteps; k++) {
      const ang = Math.PI - (k / cornerSteps) * (Math.PI / 2);
      loop.push({ x: -(w - c) + c * Math.cos(ang), y: -c + c * Math.sin(ang) });
    }
    return normalizeLoopTopToZero(loop);
  }

  if (kind === 'shock') {
    const w = 0.196 + 0.014 * jaw;
    const c = 0.036;
    const depth = 0.168 + 0.114 * jaw;
    const archRy = Math.max(0.04, depth - c);
    const loop: MouthPoint[] = [];
    const archSteps = 22;
    for (let k = 0; k <= archSteps; k++) {
      const ang = Math.PI - (k / archSteps) * Math.PI;
      loop.push({
        x: w * Math.cos(ang),
        y: -archRy + archRy * Math.sin(ang),
      });
    }
    const cornerSteps = 6;
    for (let k = 1; k < cornerSteps; k++) {
      const ang = -(k / cornerSteps) * (Math.PI / 2);
      loop.push({ x: w - c + c * Math.cos(ang), y: -archRy + c * Math.sin(ang) });
    }
    const baseSteps = 14;
    const tuck = 0.014 * (1 - 0.55 * jaw);
    for (let k = 0; k <= baseSteps; k++) {
      const u = 1 - (2 * k) / baseSteps;
      loop.push({ x: (w - c) * u, y: -depth + tuck * (1 - u * u) });
    }
    for (let k = 1; k < cornerSteps; k++) {
      const ang = -Math.PI / 2 - (k / cornerSteps) * (Math.PI / 2);
      loop.push({ x: -(w - c) + c * Math.cos(ang), y: -archRy + c * Math.sin(ang) });
    }
    return normalizeLoopTopToZero(loop);
  }

  const jawBell = (s: number, depth: number) =>
    depth * jaw * Math.pow(Math.max(0, 1 - s * s), 0.72);

  if (kind === 'tiny') {
    const w = 0.058 - 0.008 * jaw;
    const spine = sampleSpine(10, (s) => ({ x: w * s, y: 0 }));
    return normalizeLoopTopToZero(buildRoundedStrokeLoop(spine, 0.046, (s) => jawBell(s, 0.138)));
  }

  if (kind === 'smile') {
    const w = 0.212 - 0.026 * jaw;
    const spine = sampleSpine(16, (s) => ({ x: w * s, y: -0.078 * (1 - s * s) }));
    return normalizeLoopTopToZero(buildRoundedStrokeLoop(spine, 0.048, (s) => jawBell(s, 0.15)));
  }

  if (kind === 'smirk') {
    const w = 0.204 - 0.022 * jaw;
    const spine = sampleSpine(16, (s) => ({
      x: 0.022 + w * s,
      y: -0.036 + 0.092 * Math.pow((s + 1) / 2, 2.05),
    }));
    return normalizeLoopTopToZero(buildRoundedStrokeLoop(spine, 0.048, (s) => jawBell(s, 0.145)));
  }

  if (kind === 'flat') {
    const w = 0.178 - 0.018 * jaw;
    const spine = sampleSpine(14, (s) => ({ x: w * s, y: 0 }));
    return normalizeLoopTopToZero(buildRoundedStrokeLoop(spine, 0.05, (s) => jawBell(s, 0.145)));
  }

  if (kind === 'unsure') {
    const w = 0.174 - 0.016 * jaw;
    const spine = sampleSpine(14, (s) => ({ x: w * s, y: -0.038 * s }));
    return normalizeLoopTopToZero(buildRoundedStrokeLoop(spine, 0.05, (s) => jawBell(s, 0.14)));
  }

  // 'frown'
  const w = 0.198 - 0.02 * jaw;
  const spine = sampleSpine(16, (s) => ({ x: w * s, y: 0.072 * (1 - s * s) }));
  return normalizeLoopTopToZero(
    buildRoundedStrokeLoop(spine, 0.048, (s) => 0.225 * jaw * Math.pow(Math.max(0, 1 - s * s), 0.56)),
  );
}

export function measureMouthBounds(loop: ReadonlyArray<MouthPoint>): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  height: number;
  halfWidth: number;
} {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < loop.length; i++) {
    const { x, y } = loop[i];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, maxX: 0, minY: 0, maxY: 0, height: 0, halfWidth: 0 };
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    height: Math.max(0, maxY - minY),
    halfWidth: Math.max(Math.abs(minX), Math.abs(maxX)),
  };
}

/**
 * Smooth target eye-to-mouth gap in canonical face radians derived from un-blinked eye bottom:
 * - Short eyes (`happy`/`sleepy`/`squinted`, -0.13..-0.14): ~0.12 -> cohesive ~69-77% face height
 * - Medium eyes (`neutral`/`calm`/`inspecting`/`confused`/`sad`, -0.24..-0.29): ~0.076 -> ~72-80%
 * - Tall eyes (`surprised`, -0.43): ~0.070 -> clean separation with generous chin breathing room
 */
export function computeCanonicalEyeGap(baseEyeBot: number): number {
  const depth = clamp(-baseEyeBot, 0.1, 0.46);
  if (depth <= 0.285) {
    const t = clamp((depth - 0.13) / (0.285 - 0.13), 0, 1);
    return lerp(0.122, 0.076, t);
  }
  const t = clamp((depth - 0.285) / (0.43 - 0.285), 0, 1);
  return lerp(0.076, 0.07, t);
}

const SPHERE_CORRIDOR: BodyMouthCorridor = {
  baseScaleX: 1,
  baseScaleY: 1,
  eyeCenterY: 0,
  minGap: 0.072,
  nonSurprisedCapY: -0.68, // ~81.4% down on sphere
  structuralChinRestY: -0.78, // ~85.2% down on sphere
  structuralChinOpenY: -0.9, // ~89.2% down on sphere
  projectOffsetY: 0,
  maxHalfWidthAt: () => 0.42,
};

/**
 * Fits a mouth loop into a body's safe vertical & horizontal corridor without ever
 * altering the stock eyes. Guarantees:
 * - mouthTop <= eyeBotY - corridor.minGap (never overlaps eyes, even while speaking)
 * - mouthBot >= chinLimit (never clips chin or triggers wrap upward clamp)
 * - mouth half-width fits tapered chins cleanly
 */
export function fitMouthLoopForBody(params: {
  body: string;
  mouthStyle: BotAvatarMouthStyle;
  jaw: number;
  baseEyeBot: number;
  corridor: BodyMouthCorridor;
}): MouthPoint[] {
  const style = normalizeMouthStyle(params.mouthStyle);
  if (style === 'none') return [];
  const jaw = Number.isFinite(params.jaw) ? clamp(params.jaw, 0, 1) : 0;
  const { corridor, baseEyeBot } = params;

  const restLoop = buildCanonicalMouthLoop(style, 0);
  if (restLoop.length === 0) return [];
  const restBounds = measureMouthBounds(restLoop);
  const rawOpenLoop = jaw > 1e-4 ? buildCanonicalMouthLoop(style, jaw) : restLoop;
  const rawOpenBounds = jaw > 1e-4 ? measureMouthBounds(rawOpenLoop) : restBounds;

  const eyeDepth = clamp(-baseEyeBot, 0.1, 0.46);
  const eyeBotY = corridor.eyeCenterY + baseEyeBot * corridor.baseScaleY;
  const desiredGap = computeCanonicalEyeGap(baseEyeBot) * corridor.baseScaleY;

  // Smoothly blend resting chin cap between non-surprised balance (<=85%) and tall surprised eyes.
  const tallFactor = clamp((eyeDepth - 0.3) / (0.43 - 0.3), 0, 1);
  const chinLimitRest = lerp(
    Math.max(corridor.structuralChinRestY, corridor.nonSurprisedCapY),
    corridor.structuralChinRestY,
    tallFactor,
  );
  const chinLimit = lerp(chinLimitRest, corridor.structuralChinOpenY, jaw);

  const rawRestH = restBounds.height * corridor.baseScaleY;
  const maxGapForRest = eyeBotY - chinLimitRest - rawRestH;
  const effectiveGap = Math.max(corridor.minGap, Math.min(desiredGap, Math.max(corridor.minGap, maxGapForRest)));

  const mouthTopBase = eyeBotY - effectiveGap;
  const opticalDrop = MOUTH_OPTICAL_DROP[style] * corridor.baseScaleY;
  const extraRestHeadroom = Math.max(0, mouthTopBase - chinLimitRest - rawRestH);
  const mouthTopY = mouthTopBase - Math.min(opticalDrop, extraRestHeadroom * 0.6);

  // Constant restScaleY across jaw=0..1 keeps mouth stroke weight steady while talking.
  // Protect minimum readable rest height on low-eye shapes (dome/wedge) while still strictly respecting structuralChinRestY.
  const minRestH = Math.min(
    rawRestH,
    Math.max(0.088 * corridor.baseScaleY, rawRestH * 0.58),
    Math.max(0.055 * corridor.baseScaleY, mouthTopY - corridor.structuralChinRestY),
  );
  const availRestH = Math.max(minRestH, mouthTopY - chinLimitRest);
  const availH = Math.max(availRestH, mouthTopY - chinLimit);
  const restScaleY = Math.min(corridor.baseScaleY, availRestH / Math.max(1e-5, restBounds.height));
  const actualRestH = restBounds.height * restScaleY;
  const fullOpenH = rawOpenBounds.height * restScaleY;

  let activeLoop = rawOpenLoop;
  let activeBounds = rawOpenBounds;
  if (jaw > 1e-4 && fullOpenH > availH) {
    let lo = 0;
    let hi = jaw;
    let bestLoop = restLoop;
    let bestBounds = restBounds;
    for (let iter = 0; iter < 7; iter++) {
      const mid = (lo + hi) * 0.5;
      const candLoop = buildCanonicalMouthLoop(style, mid);
      const candBounds = measureMouthBounds(candLoop);
      if (candBounds.height * restScaleY <= availH) {
        lo = mid;
        bestLoop = candLoop;
        bestBounds = candBounds;
      } else {
        hi = mid;
      }
    }
    activeLoop = bestLoop;
    activeBounds = bestBounds;
  }

  const scaleY = Math.min(restScaleY, availH / Math.max(1e-5, activeBounds.height));
  const finalH = activeBounds.height * scaleY;

  const minBodyHalfW = Math.min(
    corridor.maxHalfWidthAt(mouthTopY),
    corridor.maxHalfWidthAt(mouthTopY - finalH * 0.5),
    corridor.maxHalfWidthAt(mouthTopY - finalH),
  );
  const maxScaleXByWidth = minBodyHalfW / Math.max(0.08, activeBounds.halfWidth);
  const aspectRatio = corridor.baseScaleX / Math.max(1e-5, corridor.baseScaleY);
  const scaleX = Math.min(corridor.baseScaleX, maxScaleXByWidth, scaleY * aspectRatio * 1.22);

  const offsetY = mouthTopY - corridor.projectOffsetY;
  return activeLoop.map((pt) => ({
    x: pt.x * scaleX,
    y: offsetY + pt.y * scaleY,
  }));
}

function findNodeWithClipPath(
  node: SvgTreeNode,
): { parent: SvgTreeNode; clipPath: string } | null {
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (child.tag === 'path' && typeof child.attrs['clip-path'] === 'string') {
      return { parent: node, clipPath: child.attrs['clip-path'] };
    }
    const found = findNodeWithClipPath(child);
    if (found) return found;
  }
  return null;
}

function projectSphereMouthPath(
  frame: {
    quat: number[];
    zoom: number;
    squash: [number, number];
    squashAnchor: number;
    offset: [number, number];
  },
  resolution: number,
  loop: readonly MouthPoint[],
  deps: MouthAppendDeps,
): string {
  const matrix = deps.rotationMatrix(frame.quat);
  const vectors: [number, number, number][] = loop.map(({ x, y }) =>
    deps.rotateVector(matrix, [
      Math.sin(x) * Math.cos(y),
      Math.sin(y),
      Math.cos(x) * Math.cos(y),
    ]),
  );
  let centerX = 0;
  let centerY = 0;
  for (let i = 0; i < vectors.length; i++) {
    centerX += vectors[i][0];
    centerY += vectors[i][1];
  }
  const squash: [number, number] = [Math.abs(frame.squash[0]), Math.abs(frame.squash[1])];
  let visibleLoop = deps.visibleSphereLoop(vectors, Math.atan2(centerY, centerX));
  if (visibleLoop && (squash[0] < 1 || squash[1] < 1)) {
    visibleLoop = deps.clipSphereSquash(visibleLoop, squash);
  }
  if (!visibleLoop) return '';
  const r = (frame.zoom * resolution) / 2;
  if (r === 0 || squash[0] === 0 || squash[1] === 0) return '';
  const cx = resolution / 2 + r * frame.offset[0];
  const cy = resolution / 2 - r * (frame.squashAnchor * (1 - frame.squash[1]) + frame.offset[1]);
  return deps.spherePath(
    visibleLoop,
    ([x, y]) => `${roundCoord(cx + x * r)} ${roundCoord(cy - y * r)}`,
    Math.abs(r),
  );
}

/**
 * Appends a single fitted `<path class="grok-bot-mouth" data-role="mouth">` into an already-built
 * stock SVG tree without mutating any eye or body geometry.
 */
export function appendMouthToSvgTree(
  tree: SvgTreeNode,
  frame: {
    body: string;
    quat: number[];
    zoom: number;
    squash: [number, number];
    squashAnchor: number;
    offset: [number, number];
    eyes: unknown;
    glow: unknown;
    bodies: Array<{ body: string; weight: number }>;
    morph: { amount: number } | null;
    baseEyeBottom?: number;
  },
  eyeFill: string | null,
  resolution: number,
  mouthStyle: BotAvatarMouthStyle,
  jaw: number,
  deps: MouthAppendDeps,
): void {
  const style = normalizeMouthStyle(mouthStyle);
  if (style === 'none') return;
  if (eyeFill == null) return;
  if (frame.eyes == null || frame.glow != null) return;
  if (frame.morph != null && frame.morph.amount >= 0.5) return;
  if (!frame.bodies || frame.bodies.length !== 1) return;

  const body = frame.bodies[0].body;
  if (!body || body === 'pumpkin') return;

  const baseEyeBot =
    typeof frame.baseEyeBottom === 'number' && Number.isFinite(frame.baseEyeBottom)
      ? frame.baseEyeBottom
      : GROK_EYE_BASE_BOTTOM.neutral;

  const corridor = body === 'sphere' ? SPHERE_CORRIDOR : deps.getCorridor(body);
  if (!corridor) return;

  const loop = fitMouthLoopForBody({
    body,
    mouthStyle: style,
    jaw,
    baseEyeBot,
    corridor,
  });
  if (loop.length < 3) return;

  // Case 1: Morph transition (0 < morph.amount < 0.5) rendered via Rg/zg tree
  if (frame.morph != null) {
    const target = findNodeWithClipPath(tree);
    if (!target) return;
    let d = '';
    if (body === 'sphere') {
      d = projectSphereMouthPath(frame, resolution, loop, deps);
    } else {
      const scaledSprite = Math.max(8, Math.round((resolution * frame.zoom) / (184 / 256)));
      const sprite = Math.max(scaledSprite, 144);
      const rawPaths = deps.projectFace(deps.bodyModel(body), deps.spritePose(frame, resolution), sprite, {
        loops: [loop],
        shiftY: 0,
      });
      if (rawPaths.length === 0) return;
      const [sx, sy, tx, ty] = deps.spriteTransform(frame, resolution, scaledSprite, sprite);
      const canvasPaths = rawPaths.map((poly) => {
        const mapped: number[] = [];
        for (let i = 0; i + 1 < poly.length; i += 2) {
          mapped.push(sx * poly[i] + tx, sy * poly[i + 1] + ty);
        }
        return mapped;
      });
      d = deps.polygonPath(canvasPaths);
    }
    if (!d) return;
    target.parent.children.push(
      deps.svgNode('path', {
        d,
        fill: eyeFill,
        'clip-path': target.clipPath,
        class: 'grok-bot-mouth',
        'data-role': 'mouth',
      }),
    );
    return;
  }

  // Case 2: Standard sphere tree (lh)
  if (body === 'sphere') {
    const d = projectSphereMouthPath(frame, resolution, loop, deps);
    if (!d) return;
    tree.children.push(
      deps.svgNode('path', {
        d,
        fill: eyeFill,
        class: 'grok-bot-mouth',
        'data-role': 'mouth',
      }),
    );
    return;
  }

  // Case 3: Standard non-sphere tree (Tp)
  const defs = tree.children.find((node) => node.tag === 'defs');
  const mask = defs?.children.find((node) => node.tag === 'mask');
  const group = tree.children.find((node) => node.tag === 'g');
  const eyesLayer = group?.children.find((node) => node.tag === 'g' && node.attrs.mask != null);
  if (!eyesLayer || !mask) return;

  const spriteSize = Number(mask.attrs.width);
  if (!Number.isFinite(spriteSize) || spriteSize <= 0) return;
  const paths = deps.projectFace(deps.bodyModel(body), deps.spritePose(frame, resolution), spriteSize, {
    loops: [loop],
    shiftY: 0,
  });
  const d = deps.polygonPath(paths);
  if (!d) return;
  eyesLayer.children.push(
    deps.svgNode('path', {
      d,
      fill: eyeFill,
      class: 'grok-bot-mouth',
      'data-role': 'mouth',
    }),
  );
}

// ---------------------------------------------------------------------------
// Isolated Crisp Picker Glyphs (Zero circular engine dependency)
// ---------------------------------------------------------------------------

function makeCapsuleLoop(halfW: number, halfStraight: number, horizontal: boolean): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  const capSegs = 16;
  if (!horizontal) {
    // Top cap: 0 -> PI
    for (let i = 0; i <= capSegs; i++) {
      const a = (i / capSegs) * Math.PI;
      pts.push([halfW * Math.cos(a), halfStraight + halfW * Math.sin(a)]);
    }
    // Bottom cap: PI -> 2*PI
    for (let i = 0; i <= capSegs; i++) {
      const a = Math.PI + (i / capSegs) * Math.PI;
      pts.push([halfW * Math.cos(a), -halfStraight + halfW * Math.sin(a)]);
    }
  } else {
    // Right cap: -PI/2 -> +PI/2
    for (let i = 0; i <= capSegs; i++) {
      const a = -Math.PI / 2 + (i / capSegs) * Math.PI;
      pts.push([halfStraight + halfW * Math.cos(a), halfW * Math.sin(a)]);
    }
    // Left cap: +PI/2 -> +3*PI/2
    for (let i = 0; i <= capSegs; i++) {
      const a = Math.PI / 2 + (i / capSegs) * Math.PI;
      pts.push([-halfStraight + halfW * Math.cos(a), halfW * Math.sin(a)]);
    }
  }
  return pts;
}

function makeEllipseLoop(rx: number, ry: number, segs = 40): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    pts.push([rx * Math.cos(a), ry * Math.sin(a)]);
  }
  return pts;
}

function makeHappyArcLoop(): Array<[number, number]> {
  // Exact match to mi.happy: center (0, -0.04), R = 0.16, upper semicircle 0..PI, half-width 0.1305
  const cy = -0.04;
  const r = 0.16;
  const w = 0.1305;
  const pts: Array<[number, number]> = [];
  const arcSegs = 20;
  const capSegs = 10;
  for (let i = 0; i <= arcSegs; i++) {
    const a = (i / arcSegs) * Math.PI;
    pts.push([(r + w) * Math.cos(a), cy + (r + w) * Math.sin(a)]);
  }
  for (let i = 1; i < capSegs; i++) {
    const a = Math.PI + (i / capSegs) * Math.PI;
    pts.push([-r + w * Math.cos(a), cy + w * Math.sin(a)]);
  }
  for (let i = arcSegs; i >= 0; i--) {
    const a = (i / arcSegs) * Math.PI;
    pts.push([(r - w) * Math.cos(a), cy + (r - w) * Math.sin(a)]);
  }
  for (let i = 1; i < capSegs; i++) {
    const a = -Math.PI + (i / capSegs) * Math.PI;
    pts.push([r + w * Math.cos(a), cy + w * Math.sin(a)]);
  }
  return pts;
}

function makeQuadStrokeLoop(
  p0: [number, number],
  p1: [number, number],
  p2: [number, number],
  halfWidth: number,
): Array<[number, number]> {
  const steps = 18;
  const spine: Array<[number, number]> = [];
  const tangents: Array<[number, number]> = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const x = u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0];
    const y = u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1];
    const dx = 2 * u * (p1[0] - p0[0]) + 2 * t * (p2[0] - p1[0]);
    const dy = 2 * u * (p1[1] - p0[1]) + 2 * t * (p2[1] - p1[1]);
    const len = Math.hypot(dx, dy) || 1;
    spine.push([x, y]);
    tangents.push([dx / len, dy / len]);
  }
  const pts: Array<[number, number]> = [];
  for (let i = 0; i <= steps; i++) {
    const [x, y] = spine[i];
    const [tx, ty] = tangents[i];
    pts.push([x - ty * halfWidth, y + tx * halfWidth]);
  }
  const capSegs = 8;
  const end = spine[steps];
  const [etx, ety] = tangents[steps];
  const endStart = Math.atan2(etx, -ety);
  for (let k = 1; k < capSegs; k++) {
    const a = endStart - (k / capSegs) * Math.PI;
    pts.push([end[0] + Math.cos(a) * halfWidth, end[1] + Math.sin(a) * halfWidth]);
  }
  for (let i = steps; i >= 0; i--) {
    const [x, y] = spine[i];
    const [tx, ty] = tangents[i];
    pts.push([x + ty * halfWidth, y - tx * halfWidth]);
  }
  const start = spine[0];
  const [stx, sty] = tangents[0];
  const startStart = Math.atan2(-stx, sty);
  for (let k = 1; k < capSegs; k++) {
    const a = startStart - (k / capSegs) * Math.PI;
    pts.push([start[0] + Math.cos(a) * halfWidth, start[1] + Math.sin(a) * halfWidth]);
  }
  return pts;
}

function ensureCcwLoop(pts: ReadonlyArray<[number, number]>): Array<[number, number]> {
  let area2 = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % n];
    area2 += x0 * y1 - x1 * y0;
  }
  return area2 >= 0 ? [...pts] : [...pts].reverse();
}

function rotateLoopPoints(
  pts: ReadonlyArray<[number, number]>,
  rad: number,
): Array<[number, number]> {
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  return pts.map(([x, y]) => [x * cosA - y * sinA, x * sinA + y * cosA]);
}

function makeLashesArcLoop(): Array<[number, number]> {
  const cy = -0.05;
  const r = 0.15;
  const w = 0.094;
  const pts: Array<[number, number]> = [];
  const arcSegs = 44;
  const capSegs = 10;
  for (let i = 0; i <= arcSegs; i++) {
    const a = (i / arcSegs) * Math.PI;
    const lash1 = 0.088 * Math.exp(-Math.pow((a - 0.2) / 0.135, 2));
    const lash2 = 0.082 * Math.exp(-Math.pow((a - 0.66) / 0.135, 2));
    const rOut = r + w + lash1 + lash2;
    pts.push([rOut * Math.cos(a), cy + rOut * Math.sin(a)]);
  }
  for (let i = 1; i < capSegs; i++) {
    const a = Math.PI + (i / capSegs) * Math.PI;
    pts.push([-r + w * Math.cos(a), cy + w * Math.sin(a)]);
  }
  for (let i = arcSegs; i >= 0; i--) {
    const a = (i / arcSegs) * Math.PI;
    pts.push([(r - w) * Math.cos(a), cy + (r - w) * Math.sin(a)]);
  }
  const outerBaseR = r + 0.088 * Math.exp(-Math.pow(0.2 / 0.135, 2));
  const outerMid = (outerBaseR + w + (r - w)) * 0.5;
  const outerCapW = (outerBaseR + w - (r - w)) * 0.5;
  for (let i = 1; i < capSegs; i++) {
    const a = -Math.PI + (i / capSegs) * Math.PI;
    pts.push([outerMid + outerCapW * Math.cos(a), cy + outerCapW * Math.sin(a)]);
  }
  return ensureCcwLoop(pts);
}

function makeRelievedEyeLoops(): Array<Array<[number, number]>> {
  const closedLid = ensureCcwLoop(
    makeQuadStrokeLoop([-0.13, -0.025], [0, -0.105], [0.13, -0.025], 0.072),
  );
  const slantedBrow = ensureCcwLoop(
    makeQuadStrokeLoop([-0.105, 0.205], [0.015, 0.16], [0.145, 0.13], 0.056),
  );
  return [closedLid, slantedBrow];
}

function makeHalfLiddedEyeLoop(): Array<[number, number]> {
  const w = 0.245;
  const yTop = 0.085;
  const yBot = -0.235;
  const c = 0.048;
  const cy = yTop - c;
  const ry = cy - yBot;
  const pts: Array<[number, number]> = [];
  const cornerSteps = 6;
  for (let k = 0; k <= cornerSteps; k++) {
    const a = (k / cornerSteps) * (Math.PI / 2);
    pts.push([w - c + c * Math.cos(a), cy + c * Math.sin(a)]);
  }
  for (let k = 1; k < cornerSteps; k++) {
    const a = Math.PI / 2 + (k / cornerSteps) * (Math.PI / 2);
    pts.push([-(w - c) + c * Math.cos(a), cy + c * Math.sin(a)]);
  }
  const bellySteps = 24;
  for (let k = 0; k <= bellySteps; k++) {
    const a = Math.PI + (k / bellySteps) * Math.PI;
    pts.push([w * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return ensureCcwLoop(pts);
}

function makeStarEyeLoop(): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  const segs = 60;
  for (let i = 0; i < segs; i++) {
    const a = Math.PI / 2 + (i / segs) * Math.PI * 2;
    const wave = Math.cos(5 * (a - Math.PI / 2));
    const r = 0.192 + 0.074 * wave;
    pts.push([r * Math.cos(a), r * Math.sin(a)]);
  }
  return ensureCcwLoop(pts);
}

function makeCyclopsUpLoop(): Array<[number, number]> {
  const w = 0.295;
  const yBot = -0.175;
  const yTop = 0.275;
  const c = 0.055;
  const cy = yBot + c;
  const ry = yTop - cy;
  const pts: Array<[number, number]> = [];
  const archSteps = 26;
  for (let k = 0; k <= archSteps; k++) {
    const a = (k / archSteps) * Math.PI;
    pts.push([w * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  const cornerSteps = 6;
  for (let k = 1; k <= cornerSteps; k++) {
    const a = Math.PI + (k / cornerSteps) * (Math.PI / 2);
    pts.push([-(w - c) + c * Math.cos(a), cy + c * Math.sin(a)]);
  }
  for (let k = 0; k < cornerSteps; k++) {
    const a = -Math.PI / 2 + (k / cornerSteps) * (Math.PI / 2);
    pts.push([w - c + c * Math.cos(a), cy + c * Math.sin(a)]);
  }
  return ensureCcwLoop(pts);
}

export interface CustomEyeSlotSpec {
  readonly off: [number, number];
  readonly loops: ReadonlyArray<ReadonlyArray<[number, number]>>;
  readonly centered?: boolean;
}

export const CUSTOM_EYE_STYLE_RIG_DEFS: Readonly<
  Record<
    'lashes' | 'relieved' | 'half' | 'star' | 'cyclops' | 'cyclops_up',
    readonly [CustomEyeSlotSpec, CustomEyeSlotSpec | null]
  >
> = (() => {
  const lashesLoop = makeLashesArcLoop();
  const relievedLoops = makeRelievedEyeLoops();
  const halfLoop = makeHalfLiddedEyeLoop();
  const starLoop = makeStarEyeLoop();
  const cyclopsLoop = ensureCcwLoop(makeEllipseLoop(0.3, 0.3, 44));
  const cyclopsUpLoop = makeCyclopsUpLoop();
  return {
    lashes: [
      { off: [-0.01, 0.02], loops: [lashesLoop] },
      { off: [-0.01, 0.02], loops: [lashesLoop] },
    ],
    relieved: [
      { off: [0.01, -0.01], loops: relievedLoops },
      { off: [0.01, -0.01], loops: relievedLoops },
    ],
    half: [
      { off: [0.02, 0.01], loops: [halfLoop] },
      { off: [0.02, 0.01], loops: [halfLoop] },
    ],
    star: [
      { off: [0.02, 0.02], loops: [starLoop] },
      { off: [0.02, 0.02], loops: [starLoop] },
    ],
    cyclops: [{ off: [0, 0.025], loops: [cyclopsLoop], centered: true }, null],
    cyclops_up: [{ off: [0, 0.01], loops: [cyclopsUpLoop], centered: true }, null],
  };
})();

function projectEyeTangentLoopToSvgPath(
  localLoop: ReadonlyArray<[number, number]>,
  side: -1 | 0 | 1,
  off: [number, number],
  radius = 50,
  cx = 50,
  cy = 50,
): string {
  const sinL = side === 0 ? 0 : Math.sin(EYE_LON);
  const cosL = side === 0 ? 1 : Math.cos(EYE_LON);
  const mx = side * sinL;
  const cxAxis = side === 0 ? 1 : side * cosL;
  let d = '';
  for (let k = 0; k < localLoop.length; k++) {
    const i = off[0] + localLoop[k][0];
    const a = off[1] + localLoop[k][1];
    const len = Math.hypot(i, a);
    const scale = len > 1e-12 ? Math.sin(len) / len : 1;
    const h = Math.cos(len);
    const vx = h * mx + scale * (i * cxAxis);
    const vy = scale * a;
    const px = roundCoord(cx + vx * radius);
    const py = roundCoord(cy - vy * radius);
    d += `${k === 0 ? 'M' : 'L'}${px} ${py}`;
  }
  return `${d}Z`;
}

function projectCustomEyeSpecToSvgPath(spec: readonly [CustomEyeSlotSpec, CustomEyeSlotSpec | null]): string {
  let d = '';
  const [first, second] = spec;
  const firstSide: -1 | 0 | 1 = first.centered ? 0 : -1;
  for (const loop of first.loops) {
    d += projectEyeTangentLoopToSvgPath(loop, firstSide, first.off);
  }
  if (second) {
    const secondSide: -1 | 0 | 1 = second.centered ? 0 : 1;
    for (const loop of second.loops) {
      d += projectEyeTangentLoopToSvgPath(loop, secondSide, second.off);
    }
  }
  return d;
}

const eyeGlyphCache = new Map<BotAvatarEyeStyle, { viewBox: string; pathD: string }>();
const mouthGlyphCache = new Map<BotAvatarMouthStyle, { viewBox: string; pathD: string | null }>();

export function getEyeGlyphSvgData(style: BotAvatarEyeStyle): { viewBox: string; pathD: string } {
  const key = normalizeEyeStyle(style);
  const cached = eyeGlyphCache.get(key);
  if (cached) return cached;

  if (
    key === 'lashes' ||
    key === 'relieved' ||
    key === 'half' ||
    key === 'star' ||
    key === 'cyclops' ||
    key === 'cyclops_up'
  ) {
    const result = {
      viewBox: EYE_GLYPH_VIEWBOX,
      pathD: projectCustomEyeSpecToSvgPath(CUSTOM_EYE_STYLE_RIG_DEFS[key]),
    };
    eyeGlyphCache.set(key, result);
    return result;
  }

  let leftLoop: Array<[number, number]>;
  let rightLoop: Array<[number, number]>;
  let leftOff: [number, number] = [0, 0];
  let rightOff: [number, number] = [0, 0];

  switch (key) {
    case 'happy': {
      const loop = makeHappyArcLoop();
      leftLoop = loop;
      rightLoop = loop;
      leftOff = [0.03, 0.03];
      rightOff = [0.03, 0.03];
      break;
    }
    case 'sleepy': {
      const loop = makeQuadStrokeLoop([-0.11, 0.025], [0, -0.05], [0.11, 0.025], 0.13);
      leftLoop = loop;
      rightLoop = loop;
      leftOff = [0.01, 0];
      rightOff = [0.01, 0];
      break;
    }
    case 'squinted': {
      const loop = makeCapsuleLoop(0.13, 0.12, true);
      leftLoop = loop;
      rightLoop = loop;
      leftOff = [0.01, 0];
      rightOff = [0.01, 0];
      break;
    }
    case 'surprised': {
      const loop = makeCapsuleLoop(0.21, 0.22, false);
      leftLoop = loop;
      rightLoop = loop;
      leftOff = [0.03, 0];
      rightOff = [0.03, 0];
      break;
    }
    case 'inspecting': {
      leftLoop = makeEllipseLoop(0.27, 0.27, 40);
      rightLoop = makeEllipseLoop(0.18, 0.18, 36);
      leftOff = [0.04, 0];
      rightOff = [0.04, 0];
      break;
    }
    case 'calm': {
      const loop = makeEllipseLoop(0.296, 0.247, 40);
      leftLoop = loop;
      rightLoop = loop;
      leftOff = [0.05, 0];
      rightOff = [0.05, 0];
      break;
    }
    case 'confused': {
      const loop = makeQuadStrokeLoop([0.01, 0.16], [-0.17, 0], [0.01, -0.16], 0.1305);
      leftLoop = loop;
      rightLoop = loop;
      leftOff = [-0.1, 0];
      rightOff = [-0.1, 0];
      break;
    }
    case 'sad': {
      const loop = rotateLoopPoints(makeCapsuleLoop(0.13, 0.12, false), (28 * Math.PI) / 180);
      leftLoop = loop;
      rightLoop = loop;
      leftOff = [-0.05, 0];
      rightOff = [-0.05, 0];
      break;
    }
    case 'wink': {
      leftLoop = makeCapsuleLoop(0.13, 0.155, false);
      rightLoop = makeHappyArcLoop();
      leftOff = [0, 0];
      rightOff = [0.03, 0.03];
      break;
    }
    case 'auto':
    default: {
      const loop = makeCapsuleLoop(0.13, 0.155, false);
      leftLoop = loop;
      rightLoop = loop;
      leftOff = [0, 0];
      rightOff = [0, 0];
      break;
    }
  }

  const pathD =
    projectEyeTangentLoopToSvgPath(leftLoop, -1, leftOff) +
    projectEyeTangentLoopToSvgPath(rightLoop, 1, rightOff);
  const result = { viewBox: EYE_GLYPH_VIEWBOX, pathD };
  eyeGlyphCache.set(key, result);
  return result;
}

export function getMouthGlyphSvgData(
  style: BotAvatarMouthStyle,
): { viewBox: string; pathD: string | null } {
  const key = normalizeMouthStyle(style);
  const cached = mouthGlyphCache.get(key);
  if (cached) return cached;

  if (key === 'none') {
    const empty = { viewBox: MOUTH_GLYPH_VIEWBOX, pathD: null };
    mouthGlyphCache.set(key, empty);
    return empty;
  }

  const loop = buildCanonicalMouthLoop(key, 0);
  const bounds = measureMouthBounds(loop);
  const midY = (bounds.minY + bounds.maxY) / 2;
  const scale = 104;
  let d = '';
  for (let i = 0; i < loop.length; i++) {
    const px = roundCoord(50 + loop[i].x * scale);
    const py = roundCoord(26 - (loop[i].y - midY) * scale);
    d += `${i === 0 ? 'M' : 'L'}${px} ${py}`;
  }
  const result = { viewBox: MOUTH_GLYPH_VIEWBOX, pathD: `${d}Z` };
  mouthGlyphCache.set(key, result);
  return result;
}
