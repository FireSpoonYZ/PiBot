// ChatGPT 风格离散思考强度滑块：共享用于聊天快捷弹层、单 Bot 模型设置页、桌面工作台与 Center 全局设置。
// 轨道仅包含当前模型支持的可见档位（永不包含 minimal / 极低 / 极简，也不将「跟随全局/默认」混入轨道）。
import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useText } from '../ui';
import {
  GLOBAL_DEFAULT_THINKING_LEVEL,
  INHERIT_THINKING_LEVEL,
  type BotThinkingChoiceValue,
  type BotThinkingLevelState,
  type GlobalThinkingChoiceValue,
  type GlobalThinkingLevelState,
  type ThinkingLevelOption,
  type VisibleThinkingLevel,
} from './thinkingLevels';
import './thinking-level-slider.css';

export type ThinkingLevelSliderProps = (
  | {
      scope: 'bot';
      state: BotThinkingLevelState;
      onChange(choice: BotThinkingChoiceValue): void;
    }
  | {
      scope: 'global';
      state: GlobalThinkingLevelState;
      onChange(choice: GlobalThinkingChoiceValue): void;
    }
) & {
  label?: string;
  hint?: string | null;
  compact?: boolean;
  disabled?: boolean;
  saving?: boolean;
  className?: string;
};

/** 将水平指针坐标映射为最近的离散档位索引。 */
export function resolveSliderStopIndex(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  count: number,
): number {
  if (count <= 1 || !Number.isFinite(clientX) || !Number.isFinite(rectLeft) || !Number.isFinite(rectWidth) || rectWidth <= 0) {
    return 0;
  }
  const ratio = Math.min(1, Math.max(0, (clientX - rectLeft) / rectWidth));
  return Math.round(ratio * (count - 1));
}

/** 计算轨道上某个离散档位的百分比位置（单档居中显示于 50%）。 */
export function computeStopPercent(index: number, count: number): number {
  if (count <= 1) return 50;
  const clamped = Math.min(count - 1, Math.max(0, index));
  return (clamped / (count - 1)) * 100;
}

/** 计算多档轨道的填充比例（未选中或单档时返回 0）。 */
export function computeFillRatio(displayIndex: number, count: number): number {
  if (displayIndex < 0 || count <= 1) return 0;
  const clamped = Math.min(count - 1, Math.max(0, displayIndex));
  return clamped / (count - 1);
}

/** 计算滑块键盘按键（方向键 / Home / End）对应的目标档位索引；非滑块按键返回 null。 */
export function resolveKeyboardStopIndex(
  key: string,
  currentIndex: number,
  count: number,
): number | null {
  if (count <= 0) return null;
  const last = count - 1;
  switch (key) {
    case 'Home':
      return 0;
    case 'End':
      return last;
    case 'ArrowRight':
    case 'ArrowUp':
      return currentIndex < 0 ? 0 : Math.min(last, currentIndex + 1);
    case 'ArrowLeft':
    case 'ArrowDown':
      return currentIndex < 0 ? 0 : Math.max(0, currentIndex - 1);
    default:
      return null;
  }
}

/**
 * 解析提交目标值并去重：
 * - 若点击/松手落在已保存的同一具体档位上，返回 null 避免重复写入；
 * - 若当前为「跟随全局」（storedChoiceValue === '__inherit'）或发生降级适配（undefined），
 *   即使目标与当前生效档位相同，也返回该具体档位以显式固定覆盖。
 */
export function resolveCommitChoice(
  options: readonly ThinkingLevelOption[],
  index: number,
  storedChoiceValue: BotThinkingChoiceValue | GlobalThinkingChoiceValue | undefined,
): VisibleThinkingLevel | null {
  if (index < 0 || index >= options.length) return null;
  const nextValue = options[index]?.value;
  if (!nextValue || nextValue === storedChoiceValue) return null;
  return nextValue;
}

function computeMiddleLabelLeft(index: number, count: number): string {
  const ratio = index / (count - 1);
  const pct = +(ratio * 100).toFixed(4);
  const halfFactor = +(1 - 2 * ratio).toFixed(4);
  if (halfFactor === 0) return `${pct}%`;
  return halfFactor > 0
    ? `calc(${pct}% + ${halfFactor} * var(--tls-inset))`
    : `calc(${pct}% - ${Math.abs(halfFactor)} * var(--tls-inset))`;
}

export function ThinkingLevelSlider(props: ThinkingLevelSliderProps) {
  const {
    state,
    label,
    hint,
    compact = false,
    disabled = false,
    saving = false,
    className,
  } = props;

  const t = useText();
  const labelId = useId();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const previewIndexRef = useRef<number | null>(null);

  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [instantMove, setInstantMove] = useState(false);

  const options = state.options;

  useEffect(() => {
    if (disabled || (previewIndexRef.current !== null && previewIndexRef.current >= options.length)) {
      activePointerIdRef.current = null;
      previewIndexRef.current = null;
      setPreviewIndex(null);
      setIsDragging(false);
    }
  }, [disabled, options.length]);

  if (!state.visible) return null;

  const resolvedLabel = label ?? t('思考强度', 'Thinking level');

  if (state.readOnly) {
    const readOnlyNotices =
      state.readOnlyNotice && state.adaptationNotice
        ? [state.readOnlyNotice, state.adaptationNotice]
        : state.notice
          ? [state.notice]
          : [];
    const readOnlyClass = [
      'tls-root',
      'is-readonly',
      compact ? 'is-compact' : '',
      className ?? '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div className={readOnlyClass} role="status" aria-label={resolvedLabel}>
        <div className="tls-header">
          <span className="tls-heading">
            <span className="tls-label">{resolvedLabel}</span>
            <span className="tls-value">{state.fixedLabel ?? state.summaryLabel}</span>
          </span>
          <div className="tls-header-right">
            <span className="tls-fixed-pill">{t('固定', 'Fixed')}</span>
          </div>
        </div>
        {readOnlyNotices.map((text, idx) => (
          <p key={idx} className="tls-notice">
            {text}
          </p>
        ))}
      </div>
    );
  }

  const isAuto =
    props.scope === 'bot'
      ? props.state.isFollowingGlobal
      : props.state.storedChoiceValue === GLOBAL_DEFAULT_THINKING_LEVEL;

  const committedIndex = state.effectiveLevel
    ? options.findIndex(option => option.value === state.effectiveLevel)
    : -1;
  const displayIndex = previewIndex !== null ? previewIndex : committedIndex;
  const hasActiveThumb = displayIndex >= 0 && displayIndex < options.length;
  const previewOption = previewIndex !== null ? options[previewIndex] : undefined;

  const autoButtonLabel =
    props.scope === 'bot' ? t('跟随全局', 'Follow global') : t('默认', 'Default');
  const autoActive = isAuto && previewIndex === null;

  const displayValueText = previewOption ? previewOption.label : state.summaryLabel;
  // 全局「默认」时按钮与数值文字相同，只保留按钮避免重复显示。
  const showValueText = !(autoActive && displayValueText === autoButtonLabel);
  const ariaValueText = previewOption
    ? previewOption.label
    : props.scope === 'bot' && props.state.isFollowingGlobal
      ? `${autoButtonLabel} · ${state.summaryLabel}`
      : state.summaryLabel;

  const thumbPercent = hasActiveThumb ? computeStopPercent(displayIndex, options.length) : 0;
  // 填充胶囊包住滑钮：多档时等于 computeFillRatio，单档时跟随居中的滑钮。
  const fillStyle = { '--tls-fill': (thumbPercent / 100).toFixed(4) } as CSSProperties;

  const commitIndex = (idx: number) => {
    if (disabled) return;
    const nextValue = resolveCommitChoice(options, idx, state.storedChoiceValue);
    if (!nextValue) return;
    if (props.scope === 'bot') {
      props.onChange(nextValue);
    } else {
      props.onChange(nextValue);
    }
  };

  const resolveIndexFromClientX = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return resolveSliderStopIndex(clientX, rect.left, rect.width, options.length);
  };

  const clearActiveDrag = () => {
    activePointerIdRef.current = null;
    previewIndexRef.current = null;
    setPreviewIndex(null);
    setIsDragging(false);
  };

  const releasePointerQuietly = (target: HTMLDivElement, pointerId: number) => {
    try {
      if (target.hasPointerCapture?.(pointerId)) {
        target.releasePointerCapture(pointerId);
      }
    } catch {
      // Synthetic test environments may not implement pointer capture.
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || options.length === 0) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (activePointerIdRef.current !== null) return;

    activePointerIdRef.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic test environments may not implement pointer capture.
    }
    event.currentTarget.focus?.({ preventScroll: true });

    const nextIndex = resolveIndexFromClientX(event.clientX);
    setInstantMove(false);
    previewIndexRef.current = nextIndex;
    setPreviewIndex(nextIndex);
    setIsDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== event.pointerId || disabled) return;
    const nextIndex = resolveIndexFromClientX(event.clientX);
    if (nextIndex !== previewIndexRef.current) {
      previewIndexRef.current = nextIndex;
      setPreviewIndex(nextIndex);
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== event.pointerId) return;

    const rect = trackRef.current?.getBoundingClientRect();
    const finalIndex =
      rect && rect.width > 0
        ? resolveSliderStopIndex(event.clientX, rect.left, rect.width, options.length)
        : (previewIndexRef.current ?? -1);

    releasePointerQuietly(event.currentTarget, event.pointerId);
    clearActiveDrag();
    if (!disabled && finalIndex >= 0) {
      commitIndex(finalIndex);
    }
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== event.pointerId) return;
    releasePointerQuietly(event.currentTarget, event.pointerId);
    clearActiveDrag();
  };

  const handleLostPointerCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== event.pointerId) return;
    clearActiveDrag();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled || options.length === 0) return;
    const nextIndex = resolveKeyboardStopIndex(event.key, displayIndex, options.length);
    if (nextIndex === null) return;
    event.preventDefault();
    event.stopPropagation();
    setInstantMove(true);
    commitIndex(nextIndex);
  };

  const handleAutoClick = () => {
    if (disabled || isAuto) return;
    clearActiveDrag();
    setInstantMove(false);
    if (props.scope === 'bot') {
      props.onChange(INHERIT_THINKING_LEVEL);
    } else {
      props.onChange(GLOBAL_DEFAULT_THINKING_LEVEL);
    }
  };

  const handleScaleClick = (idx: number) => {
    if (disabled) return;
    setInstantMove(false);
    commitIndex(idx);
  };

  const useEdgeScaleOnly = options.length >= 2 && (compact || options.length >= 6);
  const scaleClassName =
    options.length === 1
      ? 'tls-scale is-single'
      : useEdgeScaleOnly
        ? 'tls-scale is-edges'
        : `tls-scale is-full${options.length === 5 ? ' is-five' : ''}`;

  const statusNotice = state.notice
    ? state.notice
    : props.scope === 'bot' &&
        props.state.isFollowingGlobal &&
        props.state.followGlobal.detailLabel &&
        !props.state.adaptationNotice
      ? props.state.followGlobal.detailLabel
      : null;

  const rootClassName = [
    'tls-root',
    compact ? 'is-compact' : '',
    autoActive ? 'is-auto' : '',
    !hasActiveThumb ? 'is-unset' : '',
    isDragging ? 'is-dragging' : '',
    instantMove ? 'is-instant' : '',
    disabled ? 'is-disabled' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={rootClassName}>
      <div className="tls-header">
        <span className="tls-heading">
          <span id={labelId} className="tls-label">
            {resolvedLabel}
          </span>
          {showValueText ? <span className="tls-value">{displayValueText}</span> : null}
        </span>
        <div className="tls-header-right">
          {saving && !compact ? (
            <span className="tls-saving" role="status">
              {t('保存中…', 'Saving…')}
            </span>
          ) : null}
          <button
            type="button"
            className={`tls-auto-btn${autoActive ? ' is-active' : ''}`}
            aria-pressed={autoActive}
            disabled={disabled}
            onClick={handleAutoClick}
          >
            {autoButtonLabel}
          </button>
        </div>
      </div>

      <div
        className="tls-track-hit"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-labelledby={labelId}
        aria-valuemin={0}
        aria-valuemax={Math.max(0, options.length - 1)}
        aria-valuenow={hasActiveThumb ? displayIndex : undefined}
        aria-valuetext={ariaValueText}
        aria-disabled={disabled || undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handleLostPointerCapture}
        onKeyDown={handleKeyDown}
      >
        <div ref={trackRef} className="tls-rail" aria-hidden="true">
          <span className="tls-rail-clip">
            <span className="tls-fill" style={fillStyle} />
          </span>
          {options.map((option, idx) => {
            const pct = computeStopPercent(idx, options.length);
            const isCurrent = hasActiveThumb && idx === displayIndex;
            const isPassed = hasActiveThumb && options.length > 1 && idx < displayIndex;
            const tickClass = [
              'tls-tick',
              isPassed ? 'is-passed' : '',
              isCurrent ? 'is-current' : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <span
                key={option.value}
                className={tickClass}
                data-level={option.value}
                style={{ left: `${pct}%` }}
              />
            );
          })}
          {hasActiveThumb ? (
            <span
              className="tls-thumb"
              style={{ left: `${thumbPercent}%` }}
            />
          ) : null}
        </div>
      </div>

      {options.length > 0 ? (
        <div className={scaleClassName}>
          {options.length === 1 ? (
            <button
              type="button"
              tabIndex={-1}
              disabled={disabled}
              className={`tls-scale-btn is-single${hasActiveThumb && displayIndex === 0 ? ' is-active' : ''}`}
              onClick={() => handleScaleClick(0)}
            >
              {options[0].label}
            </button>
          ) : useEdgeScaleOnly ? (
            <>
              <button
                type="button"
                tabIndex={-1}
                disabled={disabled}
                className={`tls-scale-btn is-start${hasActiveThumb && displayIndex === 0 ? ' is-active' : ''}`}
                onClick={() => handleScaleClick(0)}
              >
                {options[0].label}
              </button>
              <button
                type="button"
                tabIndex={-1}
                disabled={disabled}
                className={`tls-scale-btn is-end${hasActiveThumb && displayIndex === options.length - 1 ? ' is-active' : ''}`}
                onClick={() => handleScaleClick(options.length - 1)}
              >
                {options[options.length - 1].label}
              </button>
            </>
          ) : (
            options.map((option, idx) => {
              const isStart = idx === 0;
              const isEnd = idx === options.length - 1;
              const isMiddle = !isStart && !isEnd;
              const btnClass = [
                'tls-scale-btn',
                isStart ? 'is-start' : isEnd ? 'is-end' : 'is-middle',
                hasActiveThumb && displayIndex === idx ? 'is-active' : '',
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <button
                  key={option.value}
                  type="button"
                  tabIndex={-1}
                  disabled={disabled}
                  className={btnClass}
                  style={isMiddle ? { left: computeMiddleLabelLeft(idx, options.length) } : undefined}
                  onClick={() => handleScaleClick(idx)}
                >
                  {option.label}
                </button>
              );
            })
          )}
        </div>
      ) : null}

      {statusNotice ? (
        <p className="tls-notice" role="status">
          {statusNotice}
        </p>
      ) : hint ? (
        <p className="tls-hint">{hint}</p>
      ) : null}
    </div>
  );
}
