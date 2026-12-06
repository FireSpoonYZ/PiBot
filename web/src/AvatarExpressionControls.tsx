import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  GROK_EYE_STYLE_LIST,
  GROK_MOUTH_STYLE_LIST,
  GROK_SHAPE_ORDER,
  GrokBotAnimatedMark,
  GrokBotAvatar,
  getEyeGlyphSvgData,
  getMouthGlyphSvgData,
  normalizeEyeStyle,
  normalizeMouthStyle,
  type BotAvatarEyeStyle,
  type BotAvatarMouthStyle,
  type GrokAvatarPreset,
} from './GrokBotAvatar';
import { useText } from './ui';
import './AvatarExpressionControls.css';

const SPEECH_SECOND_LINE_MS = 1170;
const SPEECH_DURATION_MS = 2550;
const BOUNCE_HINT_MS = 850;
const SPIN_HINT_MS = 1150;

type StageActionSignal = {
  id: number;
  kind: 'bounce' | 'spin' | 'talk';
};

function readPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(readPrefersReducedMotion);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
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

function resolveShapeLabel(
  preset: GrokAvatarPreset,
  t: (zh: string, en: string) => string,
): string {
  const match = GROK_SHAPE_ORDER.find(
    (item) => item.shape === preset.shape || (preset.shape === 'sphere' && item.shape === 'blob'),
  );
  if (match) {
    return t(match.labelZh, match.labelEn);
  }
  return t(preset.labelZh || preset.shape, preset.labelEn || preset.shape);
}

function CompareIcon() {
  return (
    <svg
      className="avatar-expr-icon"
      viewBox="0 0 20 20"
      width={14}
      height={14}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect
        x="3"
        y="4"
        width="14"
        height="12"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.75"
      />
      <path
        d="M10 4v12"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
    </svg>
  );
}

function PausePlayIcon({ playing }: { playing: boolean }) {
  return (
    <svg
      className="avatar-expr-icon"
      viewBox="0 0 20 20"
      width={14}
      height={14}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      {playing ? (
        <path
          d="M7 4.5v11M13 4.5v11"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
      ) : (
        <path d="M6.5 4.5L15 10l-8.5 5.5Z" fill="currentColor" stroke="none" />
      )}
    </svg>
  );
}

function SpeakIcon() {
  return (
    <svg
      className="avatar-expr-icon"
      viewBox="0 0 20 20"
      width={15}
      height={15}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M16.5 9.5a6.6 6.6 0 0 1-7 6.4 8 8 0 0 1-2.4-.4L3 17l1.2-3.8a6 6 0 0 1-1.1-3.7 6.7 6.7 0 0 1 13.4 0Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="7.2" cy="9.6" r="0.95" fill="currentColor" stroke="none" />
      <circle cx="10" cy="9.6" r="0.95" fill="currentColor" stroke="none" />
      <circle cx="12.8" cy="9.6" r="0.95" fill="currentColor" stroke="none" />
    </svg>
  );
}

function SpinIcon() {
  return (
    <svg
      className="avatar-expr-icon"
      viewBox="0 0 20 20"
      width={15}
      height={15}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M14.4 6.4C13 5 10 4.7 7.3 5.3 3.9 6 1.8 8.6 2.5 11c.8 2.7 5.3 3.9 9.4 2.9 4.1-.9 6-3 5.8-5.3"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="m14.1 3.7.7 3.3-3.4.3"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function NoMouthGlyph({ compact }: { compact: boolean }) {
  return (
    <svg
      className="avatar-expr-glyph avatar-expr-glyph--none"
      viewBox="0 0 36 22"
      width={compact ? 30 : 36}
      height={compact ? 18 : 22}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="18" cy="11" r="6.8" stroke="currentColor" strokeWidth="2" />
      <path
        d="M13.2 15.8L22.8 6.2"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface AvatarLivePreviewStageProps {
  preset: GrokAvatarPreset;
  compact?: boolean;
  className?: string;
}

export function AvatarLivePreviewStage({
  preset,
  compact = false,
  className = '',
}: AvatarLivePreviewStageProps) {
  const t = useText();
  const stageId = useId().replace(/:/g, '_');
  const prefersReducedMotion = usePrefersReducedMotion();

  const [playing, setPlaying] = useState<boolean>(() => !readPrefersReducedMotion());
  const [comparing, setComparing] = useState(false);
  const [talking, setTalking] = useState(false);
  const [speechPhase, setSpeechPhase] = useState<0 | 1>(0);
  const [activePoke, setActivePoke] = useState<'bounce' | 'spin' | null>(null);
  const [actionSignal, setActionSignal] = useState<StageActionSignal | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const signalSeqRef = useRef(0);
  const speechMidTimerRef = useRef<number | null>(null);
  const speechEndTimerRef = useRef<number | null>(null);
  const pokeTimerRef = useRef<number | null>(null);
  const prevReducedRef = useRef(prefersReducedMotion);

  const normalizedEye = normalizeEyeStyle(preset.eyeStyle);
  const normalizedMouth = normalizeMouthStyle(preset.mouthStyle);
  const prevExpressionRef = useRef<{ eye: BotAvatarEyeStyle; mouth: BotAvatarMouthStyle }>({
    eye: normalizedEye,
    mouth: normalizedMouth,
  });

  const clearSpeechTimers = useCallback(() => {
    if (speechMidTimerRef.current !== null) {
      window.clearTimeout(speechMidTimerRef.current);
      speechMidTimerRef.current = null;
    }
    if (speechEndTimerRef.current !== null) {
      window.clearTimeout(speechEndTimerRef.current);
      speechEndTimerRef.current = null;
    }
  }, []);

  const clearPokeTimer = useCallback(() => {
    if (pokeTimerRef.current !== null) {
      window.clearTimeout(pokeTimerRef.current);
      pokeTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearSpeechTimers();
      clearPokeTimer();
    };
  }, [clearSpeechTimers, clearPokeTimer]);

  // Automatically pause if OS reduced-motion preference turns on.
  useEffect(() => {
    if (!prevReducedRef.current && prefersReducedMotion) {
      clearSpeechTimers();
      clearPokeTimer();
      setTalking(false);
      setSpeechPhase(0);
      setActivePoke(null);
      setPlaying(false);
    }
    prevReducedRef.current = prefersReducedMotion;
  }, [prefersReducedMotion, clearSpeechTimers, clearPokeTimer]);

  // Exit original comparison automatically when the user picks a new eye or mouth style.
  useEffect(() => {
    if (
      prevExpressionRef.current.eye !== normalizedEye ||
      prevExpressionRef.current.mouth !== normalizedMouth
    ) {
      prevExpressionRef.current = { eye: normalizedEye, mouth: normalizedMouth };
      setComparing(false);
    }
  }, [normalizedEye, normalizedMouth]);

  const effectivePreset = useMemo<GrokAvatarPreset>(
    () =>
      comparing
        ? { ...preset, eyeStyle: 'auto', mouthStyle: 'none' }
        : { ...preset, eyeStyle: normalizedEye, mouthStyle: normalizedMouth },
    [preset, comparing, normalizedEye, normalizedMouth],
  );

  const shapeLabel = resolveShapeLabel(preset, t);
  const markSize = compact ? 136 : 176;

  const emitAction = useCallback((kind: StageActionSignal['kind']) => {
    signalSeqRef.current += 1;
    setActionSignal({ id: signalSeqRef.current, kind });
  }, []);

  const handleToggleCompare = () => {
    setComparing((prev) => {
      const next = !prev;
      setAnnouncement(
        next
          ? t('原版对照：原生眼睛，无嘴', 'Comparing original: default eyes, no mouth')
          : t('已返回自定义预览', 'Returned to custom preview'),
      );
      return next;
    });
  };

  const handleTogglePlaying = () => {
    setPlaying((prev) => {
      const next = !prev;
      if (!next) {
        clearSpeechTimers();
        clearPokeTimer();
        setTalking(false);
        setSpeechPhase(0);
        setActivePoke(null);
      }
      setAnnouncement(next ? t('正在播放动画', 'Animation playing') : t('动画已暂停', 'Animation paused'));
      return next;
    });
  };

  const handleBounce = () => {
    if (!playing) return;
    clearPokeTimer();
    setActivePoke('bounce');
    emitAction('bounce');
    setAnnouncement(t('弹一下', 'Bounced'));
    pokeTimerRef.current = window.setTimeout(() => {
      pokeTimerRef.current = null;
      setActivePoke((current) => (current === 'bounce' ? null : current));
    }, BOUNCE_HINT_MS);
  };

  const handleSpin = () => {
    if (!playing) return;
    clearPokeTimer();
    setActivePoke('spin');
    emitAction('spin');
    setAnnouncement(t('转一圈', 'Spinning once'));
    pokeTimerRef.current = window.setTimeout(() => {
      pokeTimerRef.current = null;
      setActivePoke((current) => (current === 'spin' ? null : current));
    }, SPIN_HINT_MS);
  };

  const handleSpeak = () => {
    if (!playing) return;
    clearSpeechTimers();
    setSpeechPhase(0);
    setTalking(true);
    emitAction('talk');
    setAnnouncement(
      t('说两句：交给我吧。这就出发！', 'Speak preview: Leave it to me. Let’s go!'),
    );
    speechMidTimerRef.current = window.setTimeout(() => {
      speechMidTimerRef.current = null;
      setSpeechPhase(1);
    }, SPEECH_SECOND_LINE_MS);
    speechEndTimerRef.current = window.setTimeout(() => {
      speechEndTimerRef.current = null;
      setTalking(false);
      setSpeechPhase(0);
    }, SPEECH_DURATION_MS);
  };

  const captionText = !talking
    ? ''
    : speechPhase === 0
      ? t('交给我吧。', 'Leave it to me.')
      : t('这就出发！', 'Let’s go!');

  const hintText = !playing
    ? t('已暂停，可继续试装', 'Paused · keep styling')
    : comparing
      ? t('原版对照中', 'Comparing original')
      : talking
        ? t('正在试播说话…', 'Previewing speech…')
        : activePoke === 'spin'
          ? t('转身中…', 'Spinning…')
          : activePoke === 'bounce'
            ? t('弹一下！', 'Bounced!')
            : t('点它，弹一下', 'Tap to bounce');

  return (
    <div
      className={`avatar-expr-stage${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      data-comparing={comparing ? 'true' : 'false'}
      data-playing={playing ? 'true' : 'false'}
    >
      <section
        className="avatar-expr-stage-surface"
        aria-label={t('头像动态试装预览', 'Live avatar preview')}
      >
        <div className="avatar-expr-stage-top">
          <strong className="avatar-expr-stage-title">{shapeLabel}</strong>
          <div className="avatar-expr-stage-controls">
            <button
              type="button"
              className={`avatar-expr-chip-btn avatar-expr-compare-btn${comparing ? ' is-active' : ''}`}
              aria-pressed={comparing}
              onClick={handleToggleCompare}
            >
              <CompareIcon />
              <span>{t('对照原版', 'Compare')}</span>
            </button>
            <button
              type="button"
              className="avatar-expr-chip-btn avatar-expr-playback-btn"
              aria-pressed={!playing}
              aria-label={playing ? t('暂停动画', 'Pause animation') : t('播放动画', 'Play animation')}
              onClick={handleTogglePlaying}
            >
              <PausePlayIcon playing={playing} />
              <span>{playing ? t('暂停', 'Pause') : t('播放', 'Play')}</span>
            </button>
          </div>
        </div>

        <button
          type="button"
          className="avatar-expr-pet-btn"
          disabled={!playing}
          aria-label={t('点一下 PiBot，让它弹一下', 'Tap PiBot to bounce')}
          onClick={handleBounce}
        >
          <GrokBotAnimatedMark
            seedId={`avatar-preview-${stageId}`}
            shape={preset.shape}
            color={preset.color}
            eyeColor="#FAF8F5"
            eyeStyle={normalizedEye}
            mouthStyle={normalizedMouth}
            state={talking ? 'streaming' : 'idle'}
            size={markSize}
            isPlaying={playing}
            isStatic={!playing}
            isTalking={talking}
            isFollowingPointer={playing}
            compareOriginal={comparing}
            actionSignal={actionSignal}
          />
          {talking && captionText ? (
            <span className="avatar-expr-caption" aria-hidden="true">
              {captionText}
            </span>
          ) : null}
        </button>

        <div className="avatar-expr-stage-bottom">
          <span className="avatar-expr-thumb">
            <GrokBotAvatar preset={effectivePreset} size={32} preferProcedural />
            <span className="avatar-expr-thumb-label">
              {compact ? '32px' : t('32px 头像', '32px avatar')}
            </span>
          </span>
          <span className="avatar-expr-hint">{hintText}</span>
        </div>
      </section>

      <div
        className="avatar-expr-action-row"
        role="group"
        aria-label={t('试播动作', 'Preview actions')}
      >
        <button
          type="button"
          className={`avatar-expr-action-btn avatar-expr-action-btn--primary${talking ? ' is-active' : ''}`}
          disabled={!playing}
          onClick={handleSpeak}
        >
          <span className="avatar-expr-btn-icon" aria-hidden="true">
            <SpeakIcon />
          </span>
          <span>{t('说两句', 'Speak')}</span>
        </button>
        <button
          type="button"
          className={`avatar-expr-action-btn${activePoke === 'spin' ? ' is-active' : ''}`}
          disabled={!playing}
          onClick={handleSpin}
        >
          <span className="avatar-expr-btn-icon" aria-hidden="true">
            <SpinIcon />
          </span>
          <span>{t('转一圈', 'Spin')}</span>
        </button>
      </div>

      <div className="avatar-expr-sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
    </div>
  );
}

export interface AvatarEyePickerProps {
  value?: BotAvatarEyeStyle | null;
  onChange: (next: BotAvatarEyeStyle) => void;
  compact?: boolean;
  className?: string;
  disabled?: boolean;
}

export function AvatarEyePicker({
  value,
  onChange,
  compact = false,
  className = '',
  disabled = false,
}: AvatarEyePickerProps) {
  const t = useText();
  const selectedStyle = normalizeEyeStyle(value);
  const eyeItems = useMemo(
    () => GROK_EYE_STYLE_LIST.map((item) => ({ item, glyph: getEyeGlyphSvgData(item.id) })),
    [],
  );

  return (
    <div
      className={`avatar-expr-picker avatar-expr-picker--eyes${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      role="group"
      aria-label={t('选择眼睛样式', 'Choose eye style')}
    >
      {eyeItems.map(({ item, glyph }) => {
        const selected = selectedStyle === item.id;
        const label = t(item.labelZh, item.labelEn);
        return (
          <button
            key={item.id}
            type="button"
            className={`avatar-expr-choice${selected ? ' is-selected' : ''}`}
            aria-pressed={selected}
            aria-label={t(`眼睛：${label}`, `Eyes: ${label}`)}
            title={label}
            data-eye-style={item.id}
            disabled={disabled}
            onClick={() => onChange(item.id)}
          >
            <span className="avatar-expr-choice-glyph" aria-hidden="true">
              <svg
                className="avatar-expr-glyph avatar-expr-glyph--eye"
                viewBox={glyph.viewBox}
                width={compact ? 30 : 36}
                height={compact ? 20 : 24}
                aria-hidden="true"
                focusable="false"
              >
                <path d={glyph.pathD} fill="currentColor" />
              </svg>
            </span>
            <span className="avatar-expr-choice-label">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface AvatarMouthPickerProps {
  value?: BotAvatarMouthStyle | null;
  onChange: (next: BotAvatarMouthStyle) => void;
  compact?: boolean;
  className?: string;
  disabled?: boolean;
}

export function AvatarMouthPicker({
  value,
  onChange,
  compact = false,
  className = '',
  disabled = false,
}: AvatarMouthPickerProps) {
  const t = useText();
  const selectedStyle = normalizeMouthStyle(value);
  const mouthItems = useMemo(
    () => GROK_MOUTH_STYLE_LIST.map((item) => ({ item, glyph: getMouthGlyphSvgData(item.id) })),
    [],
  );

  return (
    <div
      className={`avatar-expr-picker avatar-expr-picker--mouths${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      role="group"
      aria-label={t('选择嘴巴样式', 'Choose mouth style')}
    >
      {mouthItems.map(({ item, glyph }) => {
        const selected = selectedStyle === item.id;
        const pathD = glyph.pathD;
        const isNone = !pathD;
        const label = t(item.labelZh, item.labelEn);
        return (
          <button
            key={item.id}
            type="button"
            className={`avatar-expr-choice${selected ? ' is-selected' : ''}${isNone ? ' is-none' : ''}`}
            aria-pressed={selected}
            aria-label={t(`嘴巴：${label}`, `Mouth: ${label}`)}
            title={label}
            data-mouth-style={item.id}
            disabled={disabled}
            onClick={() => onChange(item.id)}
          >
            <span className="avatar-expr-choice-glyph" aria-hidden="true">
              {isNone ? (
                <NoMouthGlyph compact={compact} />
              ) : (
                <svg
                  className="avatar-expr-glyph avatar-expr-glyph--mouth"
                  viewBox={glyph.viewBox}
                  width={compact ? 30 : 36}
                  height={compact ? 18 : 22}
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d={pathD} fill="currentColor" />
                </svg>
              )}
            </span>
            <span className="avatar-expr-choice-label">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
