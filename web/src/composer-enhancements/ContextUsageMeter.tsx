import { Layers, Loader2, Minimize2, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
} from 'react';
import { createPortal } from 'react-dom';
import type { ContextStatus, WorkContextStatus } from '../../../host-core/index.js';
import { Button, IconButton } from '../components/ui';
import {
  getViewportSafeBounds,
  useTopLayerClose,
  useViewportInsetEffect,
} from '../components/ui/Overlay';
import { useText } from '../ui';
import {
  deriveContextMetrics,
  fallbackBreakdownLabel,
  formatCompactTokens,
  type ContextUsageTone,
} from './contextUsageHelpers.ts';
import './composer-enhancements.css';

export { formatCompactTokens, type ContextUsageTone };

export interface ContextUsageMeterProps {
  /** Context status DTO returned by `contextStatus` / `workContextStatus`, or null when unavailable. */
  status: ContextStatus | WorkContextStatus | null | undefined;
  /** Whether a refresh request is currently in flight. */
  loading?: boolean;
  /** Optional error text shown subtly inside the popover when refresh fails. */
  error?: string | null;
  /** When true, keeps a subtle low-noise indicator visible even when status is null/unsupported. */
  showWhenUnavailable?: boolean;
  /** Optional inline percentage text next to the circular progress ring. */
  showPercent?: boolean;
  /** Optional one-click `/compact` action shown in the popover footer. */
  onCompact?: () => void | Promise<unknown>;
  /** Disables the compact button (e.g. offline, busy, archived, or unsupported session). */
  compactDisabled?: boolean;
  /** Shows spinner state on the compact button while compacting. */
  compacting?: boolean;
  /** Lazy refresh hook invoked whenever the popover transitions from closed to open. */
  onOpen?: () => void;
  /** Optional controlled open state (e.g. triggered programmatically by `/context`). */
  open?: boolean;
  /** Controlled open-state change callback. */
  onOpenChange?: (open: boolean) => void;
  align?: 'start' | 'end';
  side?: 'top' | 'bottom';
  className?: string;
  ref?: Ref<HTMLButtonElement>;
}

const VIEWPORT_MARGIN = 10;
const POPOVER_GAP = 8;
const HOVER_OPEN_DELAY_MS = 200;
const HOVER_CLOSE_DELAY_MS = 200;

const RING_VIEWBOX = 24;
const RING_RADIUS = 8.4;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') ref(value);
  else ref.current = value;
}

function isFineHoverDevice(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover: hover) and (pointer: fine)').matches
  );
}

function humanizeBreakdownKey(key: string, t: (zh: string, en: string) => string): string {
  const normalized = key.trim().toLowerCase().replace(/[\s_-]+/g, '');
  switch (normalized) {
    case 'system':
    case 'systemprompt':
    case 'instructions':
      return t('系统提示词', 'System prompt');
    case 'tools':
    case 'tooldefinitions':
    case 'toolschemas':
    case 'tooldefs':
      return t('工具定义', 'Tool definitions');
    case 'toolcalls':
    case 'toolresults':
    case 'toolio':
    case 'tooloutput':
      return t('工具调用与结果', 'Tool calls & results');
    case 'messages':
    case 'conversation':
    case 'history':
    case 'chat':
    case 'turns':
      return t('对话消息', 'Messages');
    case 'user':
    case 'usermessages':
      return t('用户消息', 'User messages');
    case 'assistant':
    case 'assistantmessages':
      return t('助手回复', 'Assistant replies');
    case 'memory':
    case 'memories':
    case 'recall':
    case 'memoryrecall':
      return t('记忆召回', 'Memory recall');
    case 'skills':
    case 'plugins':
    case 'extensions':
      return t('技能与扩展', 'Skills & extensions');
    case 'files':
    case 'attachments':
    case 'images':
    case 'media':
      return t('文件与附件', 'Files & media');
    case 'compressed':
    case 'summaries':
    case 'summary':
    case 'blocks':
    case 'compression':
      return t('压缩摘要块', 'Compressed summaries');
    case 'thinking':
    case 'reasoning':
      return t('思考过程', 'Reasoning');
    case 'other':
    case 'misc':
    case 'overhead':
      return t('其他开销', 'Other');
    default:
      return fallbackBreakdownLabel(key);
  }
}

export function ContextUsageMeter({
  status,
  loading = false,
  error = null,
  showWhenUnavailable = false,
  showPercent = false,
  onCompact,
  compactDisabled = false,
  compacting = false,
  onOpen,
  open: controlledOpen,
  onOpenChange,
  align = 'end',
  side = 'top',
  className = '',
  ref,
}: ContextUsageMeterProps) {
  const t = useText();
  const popoverId = useId();
  const titleId = useId();

  const isControlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const openModeRef = useRef<'closed' | 'hover' | 'click'>('closed');
  const wasOpenRef = useRef(false);

  const hoverOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({ visibility: 'hidden' });

  const metrics = useMemo(() => deriveContextMetrics(status), [status]);

  const setTriggerNode = useCallback(
    (node: HTMLButtonElement | null) => {
      triggerRef.current = node;
      assignRef(ref, node);
    },
    [ref],
  );

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const setOpenState = useCallback(
    (next: boolean, mode: 'closed' | 'hover' | 'click', restoreFocus = false) => {
      clearHoverTimers();
      openModeRef.current = next ? mode : 'closed';
      if (!isControlled) {
        setUncontrolledOpen(next);
      }
      onOpenChange?.(next);
      if (!next && restoreFocus) {
        requestAnimationFrame(() => {
          triggerRef.current?.focus({ preventScroll: true });
        });
      }
    },
    [clearHoverTimers, isControlled, onOpenChange],
  );

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      if (openModeRef.current === 'closed') {
        openModeRef.current = 'click';
      }
      onOpenRef.current?.();
    } else if (!open) {
      openModeRef.current = 'closed';
    }
    wasOpenRef.current = open;
  }, [open]);

  useEffect(() => () => clearHoverTimers(), [clearHoverTimers]);

  const computePosition = useCallback(() => {
    const triggerEl = triggerRef.current;
    const popoverEl = popoverRef.current;
    if (!triggerEl || !popoverEl || typeof window === 'undefined') return;

    const triggerRect = triggerEl.getBoundingClientRect();
    const popoverRect = popoverEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const bounds = getViewportSafeBounds(VIEWPORT_MARGIN);

    const spaceBelow = vh - bounds.bottom - triggerRect.bottom;
    const spaceAbove = triggerRect.top - bounds.top;

    let resolvedSide: 'top' | 'bottom' = side;
    if (side === 'top' && popoverRect.height + POPOVER_GAP > spaceAbove && spaceBelow > spaceAbove) {
      resolvedSide = 'bottom';
    } else if (side === 'bottom' && popoverRect.height + POPOVER_GAP > spaceBelow && spaceAbove > spaceBelow) {
      resolvedSide = 'top';
    }

    const availableVertical = Math.max(
      140,
      Math.min(bounds.height - POPOVER_GAP, Math.max(spaceAbove, spaceBelow) - POPOVER_GAP),
    );
    const maxHeight = Math.min(440, availableVertical);
    const renderedHeight = Math.min(popoverRect.height, maxHeight);

    const rawTop =
      resolvedSide === 'bottom'
        ? triggerRect.bottom + POPOVER_GAP
        : triggerRect.top - POPOVER_GAP - renderedHeight;
    const maxTop = Math.max(bounds.top, vh - bounds.bottom - renderedHeight);
    const clampedTop = Math.min(Math.max(bounds.top, rawTop), maxTop);

    const rawLeft =
      align === 'end'
        ? triggerRect.right - popoverRect.width
        : triggerRect.left;
    const maxLeft = Math.max(bounds.left, vw - bounds.right - popoverRect.width);
    const clampedLeft = Math.min(Math.max(bounds.left, rawLeft), maxLeft);

    const originY = resolvedSide === 'bottom' ? 'top' : 'bottom';
    const originX = align === 'end' ? 'right' : 'left';

    setPopoverStyle({
      position: 'fixed',
      top: `${Math.round(clampedTop)}px`,
      left: `${Math.round(clampedLeft)}px`,
      maxHeight: `${Math.round(maxHeight)}px`,
      transformOrigin: `${originY} ${originX}`,
      visibility: 'visible',
    });
  }, [align, side]);

  useIsomorphicLayoutEffect(() => {
    if (!open) return;
    computePosition();
    const rafId = requestAnimationFrame(() => {
      computePosition();
    });
    return () => cancelAnimationFrame(rafId);
  }, [open, computePosition, status, loading, error]);

  useTopLayerClose(open, {
    kind: 'floating',
    getElement: () => popoverRef.current,
    onClose: () => setOpenState(false, 'closed', true),
  });

  useViewportInsetEffect(computePosition, open);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      setOpenState(false, 'closed', false);
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    return () => window.removeEventListener('pointerdown', handlePointerDown, true);
  }, [open, setOpenState]);

  const handleTriggerPointerEnter = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.pointerType !== 'mouse' || !isFineHoverDevice()) return;
      if (hoverCloseTimerRef.current !== null) {
        clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }
      if (open) return;
      hoverOpenTimerRef.current = setTimeout(() => {
        hoverOpenTimerRef.current = null;
        setOpenState(true, 'hover');
      }, HOVER_OPEN_DELAY_MS);
    },
    [open, setOpenState],
  );

  const scheduleHoverClose = useCallback(
    (pointerType: string) => {
      if (pointerType !== 'mouse' || !isFineHoverDevice()) return;
      if (hoverOpenTimerRef.current !== null) {
        clearTimeout(hoverOpenTimerRef.current);
        hoverOpenTimerRef.current = null;
      }
      if (openModeRef.current !== 'hover') return;
      hoverCloseTimerRef.current = setTimeout(() => {
        hoverCloseTimerRef.current = null;
        if (openModeRef.current === 'hover') {
          setOpenState(false, 'closed', false);
        }
      }, HOVER_CLOSE_DELAY_MS);
    },
    [setOpenState],
  );

  const handlePopoverPointerEnter = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'mouse') return;
    if (hoverCloseTimerRef.current !== null) {
      clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const handleTriggerClick = useCallback(() => {
    if (open && openModeRef.current === 'click') {
      setOpenState(false, 'closed', false);
      return;
    }
    setOpenState(true, 'click');
  }, [open, setOpenState]);

  const handlePopoverKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpenState(false, 'closed', true);
      }
    },
    [setOpenState],
  );

  if (!metrics.available && !loading && !showWhenUnavailable && !open) {
    return null;
  }

  const clampedRatio = metrics.ratio !== null ? Math.max(0, Math.min(1, metrics.ratio)) : 0;
  const visualRatio = metrics.used && metrics.used > 0 ? Math.max(0.03, clampedRatio) : clampedRatio;
  const dashOffset = RING_CIRCUMFERENCE * (1 - visualRatio);

  const usageCounts = metrics.used !== null && metrics.limit !== null
    ? `${formatCompactTokens(metrics.used)} / ${formatCompactTokens(metrics.limit)}` : '';
  const usageHeadline = [usageCounts, metrics.percent !== null ? `${metrics.percent}%` : ''].filter(Boolean).join(' · ') || '—';

  const triggerAriaLabel = metrics.available
    ? t(`上下文用量 ${usageHeadline}`, `Context usage ${usageHeadline}`)
    : loading
      ? t('正在读取上下文用量', 'Loading context usage')
      : t('上下文用量暂不可用', 'Context usage unavailable');

  const portalTarget = typeof document !== 'undefined' ? document.body : null;

  return (
    <span className={['ce-ctx-anchor', className].filter(Boolean).join(' ')}>
      <button
        ref={setTriggerNode}
        type="button"
        className={`ce-ctx-trigger is-${metrics.tone}${open ? ' is-open' : ''}${showPercent ? ' has-label' : ''}`}
        aria-label={triggerAriaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title={triggerAriaLabel}
        onClick={handleTriggerClick}
        onPointerEnter={handleTriggerPointerEnter}
        onPointerLeave={(e) => scheduleHoverClose(e.pointerType)}
      >
        <span className="ce-ctx-ring-wrap" aria-hidden="true">
          <svg
            className={`ce-ctx-ring${loading && !metrics.available ? ' is-loading' : ''}`}
            viewBox={`0 0 ${RING_VIEWBOX} ${RING_VIEWBOX}`}
            width="20"
            height="20"
          >
            <circle
              className="ce-ctx-ring-track"
              cx={RING_VIEWBOX / 2}
              cy={RING_VIEWBOX / 2}
              r={RING_RADIUS}
              strokeDasharray={metrics.available ? undefined : '2.6 2.6'}
            />
            {metrics.available ? (
              <circle
                className="ce-ctx-ring-fill"
                cx={RING_VIEWBOX / 2}
                cy={RING_VIEWBOX / 2}
                r={RING_RADIUS}
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
              />
            ) : null}
          </svg>
          {!metrics.available ? (
            <span className="ce-ctx-ring-placeholder">
              {loading ? <Loader2 size={9} className="ce-spin" /> : '—'}
            </span>
          ) : null}
        </span>
        {showPercent ? (
          <span className="ce-ctx-trigger-pct tabular-nums">
            {metrics.percent !== null ? `${metrics.percent}%` : '—'}
          </span>
        ) : null}
      </button>

      {open && portalTarget
        ? createPortal(
            <div
              ref={popoverRef}
              id={popoverId}
              role="dialog"
              aria-modal="false"
              aria-labelledby={titleId}
              tabIndex={-1}
              data-ui-dialog="open"
              data-floating-ui="true"
              className={`ce-popover ce-ctx-popover is-${metrics.tone}`}
              style={popoverStyle}
              onKeyDown={handlePopoverKeyDown}
              onPointerEnter={handlePopoverPointerEnter}
              onPointerLeave={(e) => scheduleHoverClose(e.pointerType)}
            >
              <div className="ce-popover-head">
                <span id={titleId} className="ce-popover-title">
                  {t('上下文用量', 'Context usage')}
                </span>
                <div className="ce-popover-head-right">
                  {loading ? (
                    <span className="ce-popover-status-icon" aria-label={t('刷新中', 'Refreshing')}>
                      <Loader2 size={13} className="ce-spin" aria-hidden="true" />
                    </span>
                  ) : null}
                  {metrics.percent !== null ? (
                    <span className={`ce-ctx-badge is-${metrics.tone} tabular-nums`}>
                      {metrics.percent}%
                    </span>
                  ) : null}
                  <IconButton
                    size="sm"
                    variant="ghost"
                    className="ce-popover-close"
                    label={t('关闭', 'Close')}
                    onClick={() => setOpenState(false, 'closed', true)}
                  >
                    <X size={14} aria-hidden="true" />
                  </IconButton>
                </div>
              </div>

              {metrics.available ? (
                <>
                  <div className="ce-ctx-summary">
                    {usageCounts ? (
                      <div className="ce-ctx-summary-row">
                        <span className="ce-ctx-summary-label">{t('已用 / 上限', 'Used / limit')}</span>
                        <span className="ce-ctx-summary-value tabular-nums">{usageCounts}</span>
                      </div>
                    ) : null}
                    <div
                      className="ce-ctx-bar"
                      role="progressbar"
                      aria-valuenow={Math.round(clampedRatio * 100)}
                      aria-valuetext={usageHeadline}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={t('上下文占用比例', 'Context usage ratio')}
                    >
                      <div
                        className={`ce-ctx-bar-fill is-${metrics.tone}`}
                        style={{ width: `${Math.max(0, Math.min(100, clampedRatio * 100))}%` }}
                      />
                    </div>
                  </div>

                  {metrics.breakdown.length > 0 ? (
                    <div className="ce-ctx-section">
                      <div className="ce-ctx-section-title">{t('构成明细', 'Breakdown')}</div>
                      <ul className="ce-ctx-breakdown-list">
                        {metrics.breakdown.map((entry) => (
                          <li key={entry.key} className="ce-ctx-breakdown-row">
                            <span className="ce-ctx-breakdown-name">
                              {humanizeBreakdownKey(entry.key, t)}
                            </span>
                            <span className="ce-ctx-breakdown-meta tabular-nums">
                              <span>{formatCompactTokens(entry.tokens)}</span>
                              <span className="ce-ctx-breakdown-pct">{entry.sharePercent}%</span>
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {metrics.hasCompression ? (
                    <div className="ce-ctx-compression">
                      <div className="ce-ctx-compression-head">
                        <Layers size={13} aria-hidden="true" />
                        <span>{t('上下文压缩摘要', 'Context compression')}</span>
                      </div>
                      <div className="ce-ctx-compression-stats tabular-nums">
                        <span>
                          {t(`活跃块 ${metrics.activeBlocks} / ${metrics.totalBlocks}`, `${metrics.activeBlocks} / ${metrics.totalBlocks} active blocks`)}
                        </span>
                        {metrics.tokensCompressed > 0 ? (
                          <span className="ce-ctx-compression-saved">
                            {t(`已节省 ${formatCompactTokens(metrics.tokensCompressed)}`, `${formatCompactTokens(metrics.tokensCompressed)} saved`)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </>
              ) : (
                <p className="ce-ctx-empty">
                  {loading
                    ? t('正在读取当前会话的上下文统计…', 'Loading context usage for this conversation…')
                    : error
                      ? error
                      : t('暂无上下文用量数据（尚未开始对话或当前运行时未启用上下文统计）。', 'No context usage data yet (conversation has not started or context reporting is unavailable).')}
                </p>
              )}

              {error && metrics.available ? (
                <p className="ce-popover-error" role="alert">{error}</p>
              ) : null}

              {onCompact ? (
                <div className="ce-popover-footer">
                  <Button
                    size="sm"
                    variant="secondary"
                    fullWidth
                    loading={compacting}
                    disabled={compactDisabled || compacting}
                    leadingIcon={<Minimize2 size={14} aria-hidden="true" />}
                    onClick={() => {
                      if (compactDisabled || compacting) return;
                      setOpenState(false, 'closed', false);
                      void onCompact();
                    }}
                  >
                    {t('整理上下文 (/compact)', 'Compact context (/compact)')}
                  </Button>
                </div>
              ) : null}
            </div>,
            portalTarget,
          )
        : null}
    </span>
  );
}
